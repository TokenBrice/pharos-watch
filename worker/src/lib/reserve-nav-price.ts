import { isPinnedNativeSharesWorkflow } from "@shared/lib/onchain-supply-probe";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { LIVE_RESERVE_FRESHNESS_SEC } from "./live-reserve-policy";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { NavTelemetryQuote } from "./primary-price-collector";
import { parsePositiveNumber } from "./number-utils";
import { validatePricingSourceFreshness } from "./pricing-source-freshness";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { logWorkerEventArgs } from "./structured-log";
import { toErrorMessage } from "@shared/lib/error-utils";
import { computeLiveReserveConfigFingerprint, parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { chainlinkNavMaxOracleAgeSec } from "./chainlink-nav-freshness";
import { PinnedNativeShareObservationSchema, ReserveNavSupplyAdmissionReviewSchema, type PinnedNativeShareObservation, type ReserveNavSupplyScopeReason } from "@shared/types/reserve-nav-supply";
import { hasConsistentSnapshotState } from "./live-reserves/store-snapshot-state";

export const RESERVE_NAV_PRICE_SOURCES = ["chainlink-nav", "superstate-liquidity", "jpmorgan-nav"] as const satisfies readonly NavTelemetryQuote["source"][];
export function isReserveNavPriceSource(source: string | null | undefined): source is NavTelemetryQuote["source"] {
  return RESERVE_NAV_PRICE_SOURCES.some((candidate) => candidate === source);
}

export interface ReserveNavPriceRow {
  source: string;
  fetched_at: number;
  metadata?: string | null;
}

export interface ReserveNavSnapshotRow extends ReserveNavPriceRow {
  config_fingerprint: string | null;
  attempt_id: string | null;
  last_success_at: number | null;
  last_success_attempt_id: string | null;
  state_config_fingerprint: string | null;
  last_attempt_id: string | null;
  pending_attempt_id: string | null;
}

/** Both price consensus and supplemental supply consume the same bound success. */
type ReserveNavPriceQuote = NavTelemetryQuote & { maxAgeSec?: number };

export function decodeCurrentReserveNavPrice(
  row: ReserveNavSnapshotRow,
  meta: Pick<WorkerStablecoinMetaView, "liveReservesConfig">,
  nowSec = Math.floor(Date.now() / 1000),
): ReserveNavPriceQuote | null {
  const config = meta.liveReservesConfig;
  if (!config || config.suspended || row.source !== config.adapter ||
      row.config_fingerprint !== computeLiveReserveConfigFingerprint(config) ||
      !hasConsistentSnapshotState(
        { lastSuccessAt: row.last_success_at, lastSuccessAttemptId: row.last_success_attempt_id },
        { fetchedAt: row.fetched_at, attemptId: row.attempt_id },
      )) return null;
  // JLTXX supply admission retains its stricter issuer-class latest-attempt gate.
  if (config.adapter === "jpmorgan-nav" &&
      (!row.attempt_id || row.state_config_fingerprint !== row.config_fingerprint ||
       row.last_attempt_id !== row.attempt_id || row.pending_attempt_id != null)) return null;
  if (config.adapter !== "chainlink-nav") return decodeReserveNavPrice(row, nowSec);
  try {
    const params = parseLiveReserveAdapterParams("chainlink-nav", config.params);
    return decodeReserveNavPrice(row, nowSec, chainlinkNavMaxOracleAgeSec(params));
  } catch {
    return null;
  }
}

// Allows rounded issuer assets and modest cross-observation drift, not a missing funded leg.
const JPMORGAN_CLASS_ASSETS_SUPPLY_TOLERANCE = 0.005;

/** A successful fetch does not refresh the issuer/oracle evidence clock. */
export function decodeReserveNavPrice(
  row: ReserveNavPriceRow, nowSec = Math.floor(Date.now() / 1000), maxAgeSec?: number,
): ReserveNavPriceQuote | null {
  if (!isReserveNavPriceSource(row.source) || !Number.isFinite(row.fetched_at) || row.fetched_at <= 0 ||
      row.fetched_at > nowSec || nowSec - row.fetched_at > LIVE_RESERVE_FRESHNESS_SEC) return null;
  if (typeof row.metadata !== "string") return null;
  let metadata: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    if (typeof parsed !== "object" || parsed == null || Array.isArray(parsed)) return null;
    metadata = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const navPerToken = parsePositiveNumber(metadata.navPerToken);
  const details = metadata.details as Record<string, unknown> | null | undefined;
  const jltxx = row.source === "jpmorgan-nav";
  let sourceTimestamp = parsePositiveNumber(metadata.sourceTimestamp) ?? (jltxx ? null : parsePositiveNumber(metadata.oracleUpdatedAt));
  if (jltxx && metadata.navObservedAt != null) {
    const nav = metadata.navObservedAt;
    if (typeof nav !== "number" || sourceTimestamp == null || sourceTimestamp > nav || nav > row.fetched_at
        || !isValidIsoDateOnly(details?.dealingDate) || Date.parse(details.dealingDate) / 1000 !== nav
        || ((sourceTimestamp !== nav || metadata.newestSourceTimestamp != null) && metadata.newestSourceTimestamp !== nav)) return null;
    sourceTimestamp = nav;
  }
  if (navPerToken == null || sourceTimestamp == null) return null;
  const freshness = validatePricingSourceFreshness({
    source: row.source, observedAt: sourceTimestamp, observedAtMode: "upstream", nowSec, maxAgeSec,
    ...(maxAgeSec !== undefined ? { maxFutureSkewSec: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } : {}),
  });
  if (!freshness.accepted) return null;
  const classAssetsUsd = row.source === "jpmorgan-nav" && metadata.freshnessMode === "verified" &&
    details?.cusip === "46655R119" && details.shareClassNumber === "4397" && details.ticker === "JLTXX" &&
    typeof details.dealingDate === "string" &&
    Date.parse(`${details.dealingDate}T00:00:00Z`) / 1000 === sourceTimestamp
    ? parsePositiveNumber(details.classAssetsUsd) : null;
  return {
    source: row.source, price: navPerToken, observedAt: freshness.observedAt!, observedAtMode: "upstream",
    ...(maxAgeSec !== undefined ? { maxAgeSec } : {}),
    metadata: {
      reserveFetchedAt: row.fetched_at, navPerToken,
      ...(classAssetsUsd != null ? { classAssetsUsd } : {}),
      ...(details?.supplyAdmissionReview ? { supplyAdmissionReview: details.supplyAdmissionReview } : {}),
    },
  };
}

/** Class assets constrain on-chain scope; they never substitute for observed supply. */
export function reserveNavSupplyScopeReason(
  quote: NavTelemetryQuote | null,
  native: PinnedNativeShareObservation | null,
  nowSec = Math.floor(Date.now() / 1000),
): ReserveNavSupplyScopeReason | null {
  const classAssetsUsd = parsePositiveNumber(quote?.metadata?.classAssetsUsd);
  const reserveFetchedAt = parsePositiveNumber(quote?.metadata?.reserveFetchedAt);
  if (
    quote?.source !== "jpmorgan-nav"
    || classAssetsUsd == null
    || reserveFetchedAt == null
    || reserveFetchedAt > nowSec
    || nowSec - reserveFetchedAt > LIVE_RESERVE_FRESHNESS_SEC
    || quote.observedAt == null
    || !validatePricingSourceFreshness({
      source: quote.source,
      observedAt: quote.observedAt,
      observedAtMode: quote.observedAtMode ?? "upstream",
      nowSec,
    }).accepted
  ) return "class-assets-unavailable";
  const parsed = PinnedNativeShareObservationSchema.safeParse(native);
  if (!parsed.success) return "native-share-observation-unavailable";
  const shares = parsed.data;
  const totalRaw = shares.legs.reduce((acc, leg) => acc + BigInt(leg.rawShares), 0n);
  if (totalRaw !== BigInt(shares.rawShares)) return "native-share-observation-unavailable";
  if (totalRaw > BigInt(Number.MAX_SAFE_INTEGER)) return "native-share-precision-unsupported";
  if (shares.legs.some((leg) => leg.observedAt > nowSec || nowSec - leg.observedAt > LIVE_RESERVE_FRESHNESS_SEC)) {
    return "native-share-observation-stale";
  }
  const review = ReserveNavSupplyAdmissionReviewSchema.safeParse(quote.metadata?.supplyAdmissionReview);
  if (!review.success || Date.parse(`${review.data.reviewedAt}T00:00:00Z`) / 1000 > nowSec) return "native-class-temporal-review-unavailable";
  if (
    quote.observedAt == null
    || shares.legs.some((leg) => Math.abs(leg.observedAt - quote.observedAt!) > review.data.maxNavSupplySkewSec)
  ) {
    return "nav-supply-time-skew";
  }
  const onchainNavValuationUsd = Number(totalRaw) / 10 ** shares.decimals * quote.price;
  if (!Number.isFinite(onchainNavValuationUsd) || onchainNavValuationUsd <= 0) return "invalid-onchain-valuation";
  return Math.abs(onchainNavValuationUsd - classAssetsUsd) / classAssetsUsd <= JPMORGAN_CLASS_ASSETS_SUPPLY_TOLERANCE
    ? null : "class-assets-supply-divergence";
}

/** Supply admission can use reserve NAV before the new asset is in the cache. */
export async function loadReserveNavSupplyPrice(meta: WorkerStablecoinMetaView, db?: D1Database, nowSec = Math.floor(Date.now() / 1000)): Promise<NavTelemetryQuote | null> {
  const adapter = meta.liveReservesConfig?.adapter;
  if (!db || (!meta.flags.navToken && !isPinnedNativeSharesWorkflow(meta)) || !isReserveNavPriceSource(adapter)) return null;
  try {
    const row = await runWithOverloadRetry(() => db.prepare(
      `SELECT c.source, c.fetched_at, c.metadata, c.config_fingerprint, c.attempt_id,
              s.last_success_at, s.last_success_attempt_id,
              s.config_fingerprint AS state_config_fingerprint, s.last_attempt_id, s.pending_attempt_id
         FROM reserve_composition c JOIN reserve_sync_state s ON s.stablecoin_id = c.stablecoin_id
        WHERE c.stablecoin_id = ? AND c.source = ?`,
    ).bind(meta.id, adapter).first<ReserveNavSnapshotRow>());
    return row ? decodeCurrentReserveNavPrice(row, meta, nowSec) : null;
  } catch (error) {
    logWorkerEventArgs("handler", "warn", `[reserve-nav] ${meta.id} NAV unavailable: ${toErrorMessage(error)}`);
    return null;
  }
}
