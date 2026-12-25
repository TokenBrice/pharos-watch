import { SAFETY_SCORE_PUBLICATION_AGE_REASON } from "@pharos/contracts/api-meta";
import { parseDexVolumeAvailabilityRecord, readStoredDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { TOKENIZED_FUND_NOT_GRADED_REASON_CODE } from "@shared/lib/safety-score-v9/public";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import type { WorkerRuntimeStablecoinMeta } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DdrV2ResponseRow } from "@shared/types/depeg-resolver";
import type { PegSummaryCoin } from "@shared/types/peg";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { RiskCheckAsset } from "@shared/types/risk-check";
import { pickV9GradeQualifiers } from "@shared/types/safety-score-v9-public";
import { BLACKLIST_TRACKED_STABLECOIN_IDS } from "../lib/blacklist-contracts";
import { rowToPublicDepegEvent } from "../lib/depeg-event-projection";
import type { DepegRow } from "../lib/depeg-helpers";
import { normalizeDexLiquidityEvidence } from "../lib/dex-liquidity";
import { admitDexPriceRow } from "../lib/dex-liquidity-response";
import { mentoFpmmIds, nextMentoHour } from "../lib/redemption-backstop-capacity/mento-phase";
import type { ActiveSafetyScoreIndex, SafetyScoreGradeSnapshot } from "../lib/safety-score-index";
import { isSafetyScoreV9SnapshotFresh } from "../lib/safety-score-v9/consumer-freshness";
import { resolveMentoFxMarketReopen } from "../lib/stablecoin-publication-coverage";
import type { StablecoinsCachePayload } from "../lib/stablecoins-cache";
import type { RawComplianceRecord } from "./compliance";

/** Per-asset block assembly for `/api/risk-check`: each block withholds only its own slice (R8). */

export type SafetyPublicationStatus = "current" | "held" | "stale" | "unavailable";

export interface SlimDexLiquidityRow {
  stablecoin_id: string;
  total_tvl_usd: number;
  total_volume_24h_usd: number;
  volume_availability_json: string | null;
  pool_count: number;
  liquidity_score: number | null;
  updated_at: number;
  coverage_class: string | null;
  coverage_confidence: number | null;
  effective_tvl_usd: number | null;
  balance_measured_tvl_usd: number | null;
  organic_measured_tvl_usd: number | null;
  publication_generation_id: string | null;
  dex_price_stablecoin_id: string | null;
  dex_price_usd: number | null;
  dex_price_updated_at: number | null;
  dex_price_sources_json: string | null;
}

type ActiveDepegSummary = NonNullable<RiskCheckAsset["peg"]["activeDepeg"]>;
type SafetyCard = SafetyScoreGradeSnapshot["cards"][number];

export function resolveSafetyPublicationStatus(safetyIndex: ActiveSafetyScoreIndex, nowSec: number): SafetyPublicationStatus {
  return safetyIndex.kind === "error"
    ? "unavailable"
    : safetyIndex.kind === "held"
      ? "held"
      : isSafetyScoreV9SnapshotFresh(safetyIndex.snapshot, nowSec)
        ? "current"
        : "stale";
}

/** Per-row quarantine: an unreadable row withholds its coin's verdict, never the request. */
export function selectActiveDepegs(
  rows: readonly DepegRow[],
  projections: Parameters<typeof rowToPublicDepegEvent>[1] | null,
): { byId: Map<string, ActiveDepegSummary>; unreadableIds: Set<string> } {
  const byId = new Map<string, ActiveDepegSummary>();
  const unreadableIds = new Set<string>();
  if (!projections) return { byId, unreadableIds };
  for (const row of rows) {
    let projected: ReturnType<typeof rowToPublicDepegEvent>;
    try {
      projected = rowToPublicDepegEvent(row, projections);
    } catch {
      unreadableIds.add(row.stablecoin_id);
      continue;
    }
    if (projected.provenance?.pegScoreEligible === false) continue;
    const candidate = {
      eventId: projected.id,
      startedAt: projected.startedAt,
      direction: projected.direction,
      peakDeviationBps: projected.peakDeviationBps,
    };
    const existing = byId.get(projected.stablecoinId);
    if (!existing || Math.abs(candidate.peakDeviationBps) > Math.abs(existing.peakDeviationBps)) {
      byId.set(projected.stablecoinId, candidate);
    }
  }
  for (const id of unreadableIds) byId.delete(id);
  return { byId, unreadableIds };
}

export function buildSafetyBlock(
  id: string,
  safetyCard: SafetyCard | undefined,
  safetyIndex: ActiveSafetyScoreIndex,
  publicationStatus: SafetyPublicationStatus,
): RiskCheckAsset["safety"] {
  const snapshot = safetyIndex.snapshot;
  const rawPillars = snapshot?.scorecardPillarsById?.[id];
  const isUngradedFund = safetyCard !== undefined
    && safetyCard.ratingStatus !== "pipeline-gap"
    && (isTokenizedFundId(id) || safetyCard.notRatedReason === TOKENIZED_FUND_NOT_GRADED_REASON_CODE);
  const pillars = !isUngradedFund && safetyCard?.ratingStatus === "rated" && rawPillars
    ? {
        backing: rawPillars.backing?.score ?? null,
        exit: rawPillars.exit?.score ?? null,
        control: rawPillars.control?.score ?? null,
      }
    : null;
  let unavailableReason: string | null = null;
  if (safetyIndex.kind === "error") {
    unavailableReason = safetyIndex.reason;
  } else if (!safetyCard) {
    unavailableReason = "not-in-safety-index";
  } else if (publicationStatus === "held") {
    unavailableReason = "v9-publication-held";
  } else if (publicationStatus === "stale") {
    unavailableReason = SAFETY_SCORE_PUBLICATION_AGE_REASON;
  } else if (safetyCard.ratingStatus === "pipeline-gap") {
    unavailableReason = "pipeline-gap";
  } else if (isUngradedFund) {
    unavailableReason = TOKENIZED_FUND_NOT_GRADED_REASON_CODE;
  } else if (safetyCard.ratingStatus === "not-rated") {
    unavailableReason = safetyCard.notRatedReason ?? "not-rated";
  } else if (!pillars || pillars.backing == null || pillars.exit == null || pillars.control == null) {
    unavailableReason = "scorecard-pillars-unavailable";
  }
  return {
    ratingStatus: isUngradedFund ? "not-rated" : (safetyCard?.ratingStatus ?? null),
    score: isUngradedFund ? null : (safetyCard?.score ?? null),
    grade: isUngradedFund ? "NR" : (safetyCard?.grade ?? null),
    ...(isUngradedFund || !safetyCard ? {} : pickV9GradeQualifiers(safetyCard)),
    pillars,
    publicationStatus,
    heldSinceSec: publicationStatus === "held" ? (snapshot?.publicationHealth.heldSinceSec ?? null) : null,
    methodologyVersion: snapshot?.methodology.version ?? null,
    unavailableReason,
  };
}

/**
 * Peg slice: every price field comes from one producer per asset (the live
 * stablecoins publication, else the peg-analytics row), never a field mix.
 */
export function buildPegBlock(input: {
  scAsset: StablecoinsCachePayload["peggedAssets"][number] | undefined;
  pegCoin: PegSummaryCoin | undefined;
  /** Null when the stablecoins publication is usable. */
  stablecoinsUnavailableReason: string | null;
  /** Null when the peg-analytics cache decoded. */
  pegAnalyticsUnavailableReason: string | null;
  activeDepeg: ActiveDepegSummary | null;
  activeDepegsUnavailableReason: string | null;
  activeDepegRowUnreadable: boolean;
}): RiskCheckAsset["peg"] {
  const { scAsset, pegCoin } = input;
  const priceFields = scAsset
    ? {
        price: scAsset.price ?? null,
        priceSource: scAsset.priceSource ?? null,
        priceConfidence: scAsset.priceConfidence ?? null,
        priceObservedAt: scAsset.priceObservedAt ?? null,
        currentDeviationBps: scAsset.currentPeg?.currentDeviationBps ?? null,
        pegReferenceUnavailable: scAsset.currentPeg?.pegReferenceUnavailable === true,
      }
    : pegCoin
      ? {
          price: pegCoin.price ?? null,
          priceSource: pegCoin.priceSource ?? null,
          priceConfidence: pegCoin.priceConfidence ?? null,
          priceObservedAt: pegCoin.priceObservedAt ?? null,
          currentDeviationBps: pegCoin.currentDeviationBps,
          pegReferenceUnavailable: pegCoin.pegReferenceUnavailable === true,
        }
      : null;
  const pegScore = pegCoin?.pegScore ?? null;
  const pegPct = pegCoin?.pegPct ?? null;
  let unavailableReason: string | null = null;
  if (input.activeDepegsUnavailableReason) {
    unavailableReason = input.activeDepegsUnavailableReason;
  } else if (input.activeDepegRowUnreadable) {
    unavailableReason = "active-depeg-row-unreadable";
  } else if (!priceFields) {
    unavailableReason = input.stablecoinsUnavailableReason ?? "price-row-not-published";
  } else if (priceFields.price == null) {
    unavailableReason = "price-unavailable";
  } else if (priceFields.currentDeviationBps == null) {
    unavailableReason = priceFields.pegReferenceUnavailable ? "peg-reference-unavailable" : "deviation-unavailable";
  } else if (input.pegAnalyticsUnavailableReason) {
    unavailableReason = input.pegAnalyticsUnavailableReason;
  } else if (!pegCoin) {
    unavailableReason = "peg-analytics-row-not-published";
  } else if (pegScore == null || pegPct == null) {
    unavailableReason = "peg-score-unavailable";
  }
  return {
    price: priceFields?.price ?? null,
    priceSource: priceFields?.priceSource ?? null,
    priceConfidence: priceFields?.priceConfidence ?? null,
    priceObservedAt: priceFields?.priceObservedAt ?? null,
    currentDeviationBps: priceFields?.currentDeviationBps ?? null,
    pegScore,
    pegPct,
    activeDepeg: input.activeDepeg,
    unavailableReason,
  };
}

function unavailableDdrBlock(reason: string, stale: boolean | null = null): RiskCheckAsset["ddr"] {
  return {
    outlook: null,
    recoveryProbability24h: null,
    recoveryProbability7d: null,
    medianHours: null,
    stale,
    unavailableReason: reason,
  };
}

export function buildDdrBlock(
  ddrRow: DdrV2ResponseRow | undefined,
  ddrUnavailableReason: string | null,
  overlayFailures: ReadonlySet<string>,
): RiskCheckAsset["ddr"] {
  if (ddrUnavailableReason) return unavailableDdrBlock(ddrUnavailableReason);
  if (!ddrRow) {
    return unavailableDdrBlock(
      overlayFailures.has("lock-deferral-overlay-read-failed") ? "lock-deferral-overlay-read-failed" : "no-ddr-row",
    );
  }
  if (overlayFailures.has("errata-overlay-read-failed") && (ddrRow.kind === "prediction" || ddrRow.kind === "no_call")) {
    return unavailableDdrBlock("errata-overlay-read-failed", ddrRow.live.stale);
  }
  if (ddrRow.kind === "invalidated_prediction") return unavailableDdrBlock("prediction-invalidated", ddrRow.live.stale);
  if (ddrRow.kind === "pending") return unavailableDdrBlock("prediction-pending", ddrRow.live.stale);
  if (ddrRow.kind === "no_call") return unavailableDdrBlock("no-call", ddrRow.live.stale);
  const horizon24h = ddrRow.frozen?.duration.horizons.find((h) => h.horizon === "24h")?.probability ?? null;
  const horizon7d = ddrRow.frozen?.duration.horizons.find((h) => h.horizon === "7d")?.probability ?? null;
  const medianSec = ddrRow.frozen?.duration.suppressed ? null : (ddrRow.frozen?.duration.medianSec ?? null);
  return {
    outlook: ddrRow.frozen?.resolution.tier ?? null,
    recoveryProbability24h: horizon24h,
    recoveryProbability7d: horizon7d,
    medianHours: medianSec != null ? Math.round((medianSec / 3600) * 10) / 10 : null,
    stale: ddrRow.live.stale,
    unavailableReason: ddrRow.live.stale ? (ddrRow.live.degradedReason ?? "duration-exceeded") : null,
  };
}

function unavailableLiquidityBlock(reason: string, updatedAt: number | null = null): RiskCheckAsset["liquidity"] {
  return {
    liquidityScore: null,
    totalTvlUsd: null,
    volume24hUsd: null,
    poolCount: null,
    dexPriceUsd: null,
    updatedAt,
    warning: null,
    unavailableReason: reason,
  };
}

/**
 * DEX liquidity slice: the dex-liquidity route's evidence quarantine, price
 * admission and stored-volume read contract (R1/R7/R8). `validUntilSec` is the
 * admitted clocked Curve NAV quote expiry, else Infinity.
 */
export function buildLiquidityBlock(
  id: string,
  dexReadOk: boolean,
  dexRow: SlimDexLiquidityRow | undefined,
  nowSec: number,
): { block: RiskCheckAsset["liquidity"]; validUntilSec: number } {
  if (!dexReadOk) return { block: unavailableLiquidityBlock("dex-liquidity-read-failed"), validUntilSec: Infinity };
  if (!dexRow) return { block: unavailableLiquidityBlock("row-not-published"), validUntilSec: Infinity };
  let evidenceWarning: string | null = null;
  try {
    const evidence = normalizeDexLiquidityEvidence(dexRow);
    if (!evidence.hasMeasuredLiquidityEvidence) {
      evidenceWarning = "unmeasured-liquidity-evidence";
    }
  } catch {
    return { block: unavailableLiquidityBlock("invalid-coverage-evidence", dexRow.updated_at), validUntilSec: Infinity };
  }
  const priceAdmission = admitDexPriceRow(
    dexRow.dex_price_stablecoin_id == null
      ? undefined
      : {
          updated_at: dexRow.dex_price_updated_at as number,
          price_sources_json: dexRow.dex_price_sources_json,
        },
    dexRow.updated_at,
    nowSec,
    `risk-check:${id}:price_sources_json`,
  );
  const volume24h = readStoredDexVolumeWindow(
    dexRow.total_volume_24h_usd,
    parseDexVolumeAvailabilityRecord(dexRow.volume_availability_json),
    "24h",
  );
  const dexPriceUsd = priceAdmission.unavailableReason == null ? dexRow.dex_price_usd : null;
  const validUntilSec = priceAdmission.clockedCurveNav
    && priceAdmission.unavailableReason == null
    && dexPriceUsd != null
    && priceAdmission.priceRemainingSec != null
    ? nowSec + priceAdmission.priceRemainingSec
    : Infinity;
  return {
    block: {
      liquidityScore: dexRow.liquidity_score,
      totalTvlUsd: dexRow.total_tvl_usd,
      volume24hUsd: volume24h.measuredUsd,
      poolCount: dexRow.pool_count,
      dexPriceUsd,
      updatedAt: dexRow.updated_at,
      warning: evidenceWarning,
      unavailableReason: dexRow.liquidity_score == null
        ? "liquidity-score-unavailable"
        : volume24h.measuredUsd == null
          ? `volume-24h-${volume24h.availability?.reason ?? "unavailable"}`
          : priceAdmission.unavailableReason != null
            ? `dex-price-${priceAdmission.unavailableReason}`
            : dexPriceUsd == null ? "dex-price-unavailable" : null,
    },
    validUntilSec,
  };
}

/**
 * Redemption slice (store admission + Mento market phase). `validUntilSec` is
 * the next Mento FPMM phase boundary, else Infinity.
 */
export function buildRedemptionBlock(
  id: string,
  admissionOk: boolean,
  entry: RedemptionBackstopEntry | undefined,
  nowSec: number,
): { block: RiskCheckAsset["redemption"]; validUntilSec: number } {
  const isMentoFpmm = mentoFpmmIds.has(id);
  const mentoReopenSec = isMentoFpmm ? resolveMentoFxMarketReopen(nowSec) : null;
  const validUntilSec = isMentoFpmm ? (mentoReopenSec ?? nextMentoHour(nowSec)) : Infinity;
  const marketPhase = isMentoFpmm ? (mentoReopenSec != null ? "closed" : "open") : null;
  if (!admissionOk || !entry) {
    return {
      block: {
        score: null,
        routeFamily: null,
        accessModel: null,
        immediateCapacityUsd: null,
        feeBps: null,
        marketPhase,
        capacitySemantics: null,
        eventualRedeemabilityScore: null,
        unavailableReason: !admissionOk ? "redemption-snapshot-unavailable" : "row-not-published",
      },
      validUntilSec,
    };
  }
  return {
    block: {
      score: entry.score,
      routeFamily: entry.routeFamily,
      accessModel: entry.accessModel,
      immediateCapacityUsd: entry.immediateCapacityUsd,
      feeBps: entry.feeBps,
      marketPhase,
      capacitySemantics: entry.capacitySemantics ?? null,
      eventualRedeemabilityScore: entry.eventualRedeemabilityScore ?? null,
      unavailableReason: entry.resolutionState !== "resolved"
        ? entry.resolutionState
        : entry.score === null
          ? entry.capacitySemantics === "eventual-only"
            ? "eventual-only"
            : "score-unavailable"
          : null,
    },
    validUntilSec,
  };
}

/** In-memory identity, controls and compliance slices: registry and reviewed sidecars only. */
export function buildRegistryBlocks(
  meta: WorkerRuntimeStablecoinMeta,
  compRecord: RawComplianceRecord | undefined,
  geniusRegimeEffective: RiskCheckAsset["compliance"]["geniusRegimeEffective"],
): Pick<RiskCheckAsset, "identity" | "controls" | "compliance"> {
  const freezeable = meta.blacklistabilityReview?.reviewedStatus ?? null;
  return {
    identity: {
      id: meta.id,
      symbol: meta.symbol,
      name: meta.name,
      status: meta.status ?? "active",
      pegCurrency: meta.pegCurrency,
      governance: meta.governance,
      backing: meta.flags.backing ?? null,
      navToken: meta.flags.navToken === true,
      yieldBearing: meta.flags.yieldBearing === true,
    },
    controls: {
      freezeable,
      blacklistabilityStatus: freezeable == null ? "unreviewed" : String(freezeable),
      liveFreezeTrackerCovered: BLACKLIST_TRACKED_STABLECOIN_IDS.has(meta.id),
    },
    compliance: {
      micaStatus: compRecord?.mica?.status ?? null,
      micaTokenType: compRecord?.mica?.tokenType ?? null,
      geniusStatus: compRecord?.genius?.authorizationStatus ?? null,
      geniusPathway: compRecord?.genius?.issuerPathway ?? null,
      geniusRegimeEffective,
      ...(compRecord?.mica?.reviewedAt ? { micaReviewedAt: compRecord.mica.reviewedAt } : {}),
      reviewedAt: compRecord?.genius?.reviewedAt ?? null,
      unavailableReason: compRecord?.mica || compRecord?.genius ? null : "not-reviewed",
    },
  };
}
