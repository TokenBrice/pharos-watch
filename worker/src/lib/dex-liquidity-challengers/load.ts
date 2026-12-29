import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { logWorkerEvent } from "../structured-log";
import { readDexPriceLineage, type DexPriceLineage } from "../dex-liquidity-price-lineage";
import {
  isFreshDexPoolObservation,
  validateClockedCurveNavCaptureRecord,
} from "../depeg-trust-policy";
import { CHALLENGER_LINEAGE_PRICE, hasValidChallengerClocks } from "./types";
import {
  CURVE_NAV_SPOT_QUOTE_POLICY,
  isCurveNavSpotQuoteEvidenceShape,
  type CurveNavSpotQuoteEvidence,
} from "../dex-liquidity-curve-policy";
import type { DexPriceChallengerLoadRow, DexPriceChallengerLoadResult } from "./types";

export type { DexPriceChallengerLoadRow };

function isChallengerObservationFresh(row: DexPriceChallengerLoadRow, nowSec: number): boolean {
  if (
    row.curveNavSpotQuote !== undefined ||
    row.quotePublishedAtSec !== undefined ||
    row.quoteExpiresAtSec !== undefined
  ) {
    if (
      !isCurveNavSpotQuoteEvidenceShape(row.curveNavSpotQuote) ||
      row.priceObservedAt == null ||
      !Number.isSafeInteger(row.priceObservedAt) ||
      row.priceObservedAt <= 0 ||
      row.priceObservedAt > nowSec
    ) {
      return false;
    }
    if (
      row.quoteExpiresAtSec !== undefined &&
      (!Number.isSafeInteger(row.quoteExpiresAtSec) || nowSec >= row.quoteExpiresAtSec)
    ) {
      return false;
    }
    const maxAgeSec = CURVE_NAV_SPOT_QUOTE_POLICY.quoteMaxAgeSec;
    if (
      nowSec - row.snapshotAt >= maxAgeSec ||
      nowSec - row.publishedAt >= maxAgeSec
    ) {
      return false;
    }
    const effectivePublishedAtSec = row.quotePublishedAtSec ?? row.publishedAt;
    if (
      !Number.isSafeInteger(effectivePublishedAtSec) ||
      effectivePublishedAtSec <= 0 ||
      effectivePublishedAtSec > nowSec ||
      nowSec - effectivePublishedAtSec >= maxAgeSec
    ) {
      return false;
    }
    return validateClockedCurveNavCaptureRecord(row.curveNavSpotQuote, {
      nowSec,
      effectivePublishedAtSec,
      publicationUpdatedAt: row.snapshotAt,
      aggregateObservedAt: row.priceObservedAt,
    }).reason == null;
  }
  return (row.priceObservedAt == null && row.upstreamKeys === undefined) ||
    isFreshDexPoolObservation(row.priceObservedAt, nowSec);
}

function isValidPoolTvl(tvl: unknown): tvl is number {
  return typeof tvl === "number" && Number.isFinite(tvl) && tvl >= 0;
}

/** Too old to challenge, yet dated inside the hourly publication budget. Curve NAV quotes carry their own expiry instead. */
function isAgedChallengerObservation(row: DexPriceChallengerLoadRow, nowSec: number): boolean {
  const observedAt = row.priceObservedAt;
  return row.curveNavSpotQuote === undefined && row.quotePublishedAtSec === undefined && row.quoteExpiresAtSec === undefined &&
    Number.isFinite(row.priceUsd) && row.priceUsd > 0 && isValidPoolTvl(row.tvlUsd) &&
    observedAt != null && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= nowSec &&
    !isFreshDexPoolObservation(observedAt, nowSec) && nowSec - observedAt <= DEX_FRESHNESS_SEC;
}

function readStoredChallengerLineage(
  json: string | null | undefined,
): DexPriceLineage & {
  priceUsd?: number;
  curveNavSpotQuote?: CurveNavSpotQuoteEvidence;
  quotePublishedAtSec?: number;
  quoteExpiresAtSec?: number;
} {
  if (json == null) return {};
  try {
    const receipt: unknown = JSON.parse(json);
    if (isRecord(receipt)) {
      if (Object.keys(receipt).length === 0) return {};
      const hasLineageKeys = "pricePoolKeys" in receipt && "upstreamKeys" in receipt;
      const hasCurveNav = "curveNavSpotQuote" in receipt;
      if (hasLineageKeys || hasCurveNav) {
        const lineage = hasLineageKeys ? readDexPriceLineage(receipt) : {};
        if (hasCurveNav && !isCurveNavSpotQuoteEvidenceShape(receipt.curveNavSpotQuote)) {
          return { pricePoolKeys: [], upstreamKeys: [] };
        }
        const lineageOk = !hasLineageKeys || Boolean(lineage.upstreamKeys?.length && lineage.pricePoolKeys?.length);
        const quotePublishedAtSec =
          typeof receipt.quotePublishedAtSec === "number" && Number.isSafeInteger(receipt.quotePublishedAtSec) && receipt.quotePublishedAtSec > 0
            ? receipt.quotePublishedAtSec
            : undefined;
        const quoteExpiresAtSec =
          typeof receipt.quoteExpiresAtSec === "number" && Number.isSafeInteger(receipt.quoteExpiresAtSec) && receipt.quoteExpiresAtSec > 0
            ? receipt.quoteExpiresAtSec
            : undefined;
        return {
          ...lineage,
          ...(lineageOk && typeof receipt.priceUsd === "number" && { priceUsd: receipt.priceUsd }),
          ...(hasCurveNav ? { curveNavSpotQuote: receipt.curveNavSpotQuote as CurveNavSpotQuoteEvidence } : {}),
          ...(quotePublishedAtSec !== undefined ? { quotePublishedAtSec } : {}),
          ...(quoteExpiresAtSec !== undefined ? { quoteExpiresAtSec } : {}),
        };
      }
    }
  } catch { /* Malformed receipts cannot establish independence. */ }
  return { pricePoolKeys: [], upstreamKeys: [] };
}

export async function loadPublishedDexPoolChallengers(
  db: D1Database,
  minPoolTvlUsd: number,
  maxAgeSec: number,
  nowSec: number,
): Promise<DexPriceChallengerLoadResult> {
  const challengersByStablecoin = new Map<string, DexPriceChallengerLoadRow[]>();
  const emptyPublishedCoins: string[] = [];
  const incompletePublishedCoins: string[] = [];
  const staleSnapshotCoins: string[] = [];
  // Read the visibility pointer and its exact generation in one SQLite snapshot.
  // LEFT JOIN preserves authoritative empty pointers during publication cleanup.
  const readSnapshot = async (storeLineage: boolean) => db.prepare(
    `SELECT heads.stablecoin_id, publication.snapshot_at, publication.published_at,
            heads.has_rows, heads.source_coverage_complete,
            payload.pool_id, payload.chain, payload.protocol, payload.source_family,
            payload.price_usd, payload.tvl_usd, payload.price_observed_at, ${storeLineage ? "payload.price_lineage_json" : "NULL"} AS price_lineage_json
       FROM dex_price_challenger_heads_v2 heads
       JOIN dex_price_challenger_publications_v2 publication
         ON publication.publication_id = heads.publication_id AND publication.sealed = 1
       LEFT JOIN dex_price_challenger_payloads_v2 payload
         ON payload.stablecoin_id = heads.stablecoin_id
        AND payload.publication_id = heads.publication_id
      WHERE heads.stablecoin_id != '__global__'`,
  ).all<{
    stablecoin_id: string;
    snapshot_at: number;
    published_at: number;
    has_rows: number;
    source_coverage_complete: number;
    pool_id: string | null;
    chain: string;
    protocol: string;
    source_family: string;
    price_usd: number | typeof CHALLENGER_LINEAGE_PRICE;
    tvl_usd: number;
    price_observed_at: number | null;
    price_lineage_json?: string | null;
  }>();
  const joined = await readSnapshot(true).catch((error: unknown) => {
    if (!/no such column: (?:payload\.)?price_lineage_json\b/i.test(toErrorMessage(error))) throw error;
    return readSnapshot(false);
  });
  const snapshotByCoin = new Map<string, (NonNullable<typeof joined.results>)[number]>();
  const rowsByCoinAndSnapshot = new Map<string, DexPriceChallengerLoadRow[]>();
  const malformedAtMinTvlKeys = new Set<string>();
  for (const row of joined.results ?? []) {
    snapshotByCoin.set(row.stablecoin_id, row);
    if (row.pool_id == null) continue;
    const key = `${row.stablecoin_id}:${row.snapshot_at}`;
    const existing = rowsByCoinAndSnapshot.get(key) ?? [];
    const { priceUsd: lineagePrice, ...lineage } = readStoredChallengerLineage(row.price_lineage_json);
    const priceUsd = row.price_usd === CHALLENGER_LINEAGE_PRICE ? lineagePrice : row.price_usd;
    // Preserve authoritative membership even when the only receipt is unusable.
    rowsByCoinAndSnapshot.set(key, existing);
    if (typeof priceUsd !== "number") {
      if (!isValidPoolTvl(row.tvl_usd) || row.tvl_usd >= minPoolTvlUsd) malformedAtMinTvlKeys.add(key);
      continue;
    }
    existing.push({
      ...lineage,
      stablecoinId: row.stablecoin_id,
      poolId: row.pool_id,
      chain: row.chain,
      protocol: row.protocol,
      sourceFamily: row.source_family,
      priceUsd,
      tvlUsd: row.tvl_usd,
      snapshotAt: row.snapshot_at,
      publishedAt: row.published_at,
      priceObservedAt: row.price_observed_at,
    });
  }

  // The publisher writes one head per active coin, including authoritative empties.
  // An absent or unsealed head cannot clear a depeg veto.
  const missingHeads = [...WORKER_ACTIVE_IDS].filter((id) => !snapshotByCoin.has(id));
  const unreadableAtMinTvlCoins = new Set(missingHeads);
  const agedAtMinTvlRows: DexPriceChallengerLoadRow[] = [];
  for (const snapshot of snapshotByCoin.values()) {
    // Validate heads before considering any payload or accepting an authoritative empty.
    if (!hasValidChallengerClocks(snapshot.snapshot_at, snapshot.published_at, nowSec) ||
        nowSec - snapshot.snapshot_at > maxAgeSec) {
      staleSnapshotCoins.push(snapshot.stablecoin_id);
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      continue;
    }
    const key = `${snapshot.stablecoin_id}:${snapshot.snapshot_at}`;
    const rows = rowsByCoinAndSnapshot.get(key) ?? [];
    const freshRows = rows.filter((row) => isChallengerObservationFresh(row, nowSec));
    const hasUnreadableAtMinTvl = malformedAtMinTvlKeys.has(key) || rows.some((row) =>
      !isValidPoolTvl(row.tvlUsd) ||
      (row.tvlUsd >= minPoolTvlUsd &&
        ((!isChallengerObservationFresh(row, nowSec) && !isAgedChallengerObservation(row, nowSec)) || !Number.isFinite(row.priceUsd) || row.priceUsd <= 0)));

    if (!snapshot.source_coverage_complete) {
      incompletePublishedCoins.push(snapshot.stablecoin_id);
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      continue;
    }

    if (snapshot.has_rows === 0) {
      challengersByStablecoin.set(snapshot.stablecoin_id, []);
      emptyPublishedCoins.push(snapshot.stablecoin_id);
      continue;
    }

    if (rowsByCoinAndSnapshot.has(key)) {
      if (hasUnreadableAtMinTvl) unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      agedAtMinTvlRows.push(...rows.filter((row) => isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd && isAgedChallengerObservation(row, nowSec)));
      challengersByStablecoin.set(
        snapshot.stablecoin_id,
        freshRows
          .filter((row) => Number.isFinite(row.priceUsd) && row.priceUsd > 0 && isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd)
          .sort((a, b) => b.tvlUsd - a.tvlUsd || a.poolId.localeCompare(b.poolId)),
      );
    } else {
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
    }
  }

  const staleHeads = staleSnapshotCoins.filter((id) => WORKER_ACTIVE_IDS.has(id));
  if (missingHeads.length || staleHeads.length) {
    logWorkerEvent({
      scope: "lib", level: "warn", event: "dex_challengers.unreadable_heads",
      message: "Missing or stale active DEX challenger heads",
      metadata: { nowSec, maxAgeSec, missingCount: missingHeads.length, staleCount: staleHeads.length,
        missingExamples: missingHeads.slice(0, 10), staleExamples: staleHeads.slice(0, 10) },
    });
  }
  return {
    challengersByStablecoin,
    diagnostics: {
      mode: challengersByStablecoin.size > 0 ? "published" : "absent",
      emptyPublishedCoins,
      incompletePublishedCoins,
      staleSnapshotCoins,
      ...(unreadableAtMinTvlCoins.size > 0 ? { unreadableAtMinTvlCoins: [...unreadableAtMinTvlCoins] } : {}),
      ...(agedAtMinTvlRows.length > 0 ? { agedAtMinTvlRows } : {}),
    },
  };
}
