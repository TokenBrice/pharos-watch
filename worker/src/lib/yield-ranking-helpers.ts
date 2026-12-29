import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { computePYSFromComponents, computePysComponents, PYS_APY_SANITY_MAX, type PysComponents } from "@shared/lib/yield-scoring";
import type { YieldEvidenceClass, YieldPysNullReason } from "@shared/types/yield";
import type { YieldBenchmarkFreshness } from "@shared/lib/yield-benchmark-freshness";
import { assessYieldEvidence } from "@shared/lib/yield-evidence";
import { isFiniteNumber } from "@shared/lib/type-guards";
import {
  CHAINLINK_NAV_BUSINESS_DAY_SOURCE_KEYS,
  CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS,
  isMonthlyEpochYieldSource,
  MONTHLY_EPOCH_MAX_SPACING_SEC,
  MONTHLY_EPOCH_MIN_SPACING_SEC,
  PENDLE_SUPPLEMENTAL_FETCH_CADENCE_MS,
  OPTIONAL_YIELD_SOURCES,
  getUsycNavFreshness,
  SLOW_NAV_SOURCE_KEYS,
  getYieldSourceAgingThresholdMs,
  isSupplementalOnchainSource,
} from "@shared/lib/yield-source-cadence";
import type { YieldRowSafetyResolution } from "@shared/lib/yield-opportunity-risk";
import { isMorphoNetYieldSourceKey, unwrapLinkedVariantSourceKey } from "@shared/lib/yield-source-history";
import { BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const YIELD_STALE_THRESHOLD_SYNC_CYCLES = 3;
export const STALE_THRESHOLD_MS = CRON_INTERVALS["sync-yield-data"] * YIELD_STALE_THRESHOLD_SYNC_CYCLES * 1000;
const SUPPLEMENTAL_STALE_THRESHOLD_CYCLES = 1.5;
export const SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS =
  CRON_INTERVALS["sync-yield-supplemental"] * SUPPLEMENTAL_STALE_THRESHOLD_CYCLES * 1000;
const MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_CYCLES = 2;
export const MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS =
  CRON_INTERVALS["sync-yield-supplemental"] * MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_CYCLES * 1000;
export const PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC = PENDLE_SUPPLEMENTAL_FETCH_CADENCE_MS / 1000;
export const PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS = PENDLE_SUPPLEMENTAL_FETCH_CADENCE_MS * 2;
export const SLOW_NAV_SOURCE_STALE_THRESHOLD_MS = 3 * DAY_MS;
/**
 * A supplemental family's post-dedupe candidate count below this share of its
 * last accepted count is a count-drop strike. The first strike retains the
 * published family row; the second consecutive strike names the family
 * degraded. Retention never outlives the family's own freshness budget: once
 * the confirmation window closes (or the retained row would read stale) the
 * smaller snapshot publishes with its real clock while the family stays
 * degraded. A family whose previous published count is zero has no baseline.
 */
export const SUPPLEMENTAL_FAMILY_COUNT_DROP_RATIO = 0.5;
export const SUPPLEMENTAL_FAMILY_COUNT_DROP_CONFIRM_RUNS = 2;
/**
 * Consecutive runs holding the new lower level before it is accepted as the
 * new baseline. Until then the run stays degraded and the operator watch stays
 * raised; a recovery to the old level clears it immediately.
 */
export const SUPPLEMENTAL_FAMILY_COUNT_DROP_ACCEPT_RUNS = 6;
/**
 * Freshness tiers are anchored on the cadence at which each source class
 * actually receives a new observation (B21; measured on the live payload
 * 2026-09-12, n=157):
 *
 * | class                             | cadence | aging | stale |
 * |-----------------------------------|---------|-------|-------|
 * | core families (`sync-yield-data`) | 2h      | 4h    | 6h    |
 * | supplemental families             | 4h      | 5h    | 6h    |
 * | Morpho supplemental vaults        | 4h      | 6h    | 8h    |
 * | Pendle daily lane                 | 24h     | 36h   | 48h   |
 * | price-derived daily snapshot      | 24h     | 27h   | 30h   |
 * | rate-derived daily benchmark      | 24h     | 30h   | 36h   |
 * | slow NAV oracles                  | 24h     | 48h   | 72h   |
 * | JLTXX business-day distribution   | 24h     | 84h   | 144h  |
 *
 * `aging` is the midpoint between a class cadence and its stale bound
 * ("missed its refresh slot, not yet stale"), which is exactly 2x the producer
 * cadence for the default core class (publication moved hourly -> 2h on
 * 2026-10-23; both bounds scale with `CRON_INTERVALS`). Measured before this change: all 30
 * price-derived rows sat at 23.9h and every rate-derived row at 15.9h while all
 * read `fresh`, so a dead daily feed stayed silently fresh for up to 36-48h.
 * Narrowed 2026-09-12: price-derived 36h -> 30h (1.25 daily cadences),
 * rate-derived 48h -> 36h (1.5 daily cadences).
 */
export const PRICE_DERIVED_STALE_THRESHOLD_MS = 30 * HOUR_MS;
export const RATE_DERIVED_STALE_THRESHOLD_MS = 36 * HOUR_MS;
const COMPARISON_ANCHOR_STALE_THRESHOLD_MS = 14 * DAY_MS;
const LONG_HORIZON_COMPARISON_ANCHOR_STALE_THRESHOLD_MS = 45 * DAY_MS;
// Monthly-epoch feeds settle every 15-45d and stay fresh up to 45d post-settlement,
// so the prior-epoch comparison anchor can legitimately be up to 45d + 45d = 90d old.
const MONTHLY_EPOCH_COMPARISON_ANCHOR_STALE_THRESHOLD_MS = 90 * DAY_MS;

export function resolveEvidenceNullReason(params: {
  sourceFreshness: YieldSourceFreshness;
  deliveryFresh?: boolean;
  benchmarkFreshness: YieldBenchmarkFreshness;
  referenceBenchmarkFreshness: YieldBenchmarkFreshness;
  opportunityEvidenceComplete?: boolean;
}): YieldPysNullReason | null {
  if (params.sourceFreshness === "stale") return "source-stale";
  if (params.sourceFreshness === "unknown" && !params.deliveryFresh) return "source-freshness-unknown";
  if (params.benchmarkFreshness === "stale") return "benchmark-stale";
  if (params.referenceBenchmarkFreshness === "stale") return "benchmark-stale";
  if (params.opportunityEvidenceComplete === false) return "opportunity-evidence-missing";
  return null;
}

interface PysNullReasonInput {
  apy30d: number;
  safetyScore: number | null;
  apyVarianceScore: number | null;
  scalingFactor: number;
  benchmarkRate?: number | null;
  /** Currency the row's benchmark is quoted in — see `computePysComponents` (B24). */
  benchmarkCurrency?: string | null;
  /** Reference (USD) risk-free rate — see `computePysComponents`. */
  usdBenchmarkRate?: number | null;
  sourceRiskPenalty?: number | null;
}

// Raw apy30d/scalingFactor accompany the components because computePysComponents
// folds a non-finite apy30d to 0, hiding it from this ladder. An above-envelope
// APY or non-finite effective yield is failed source math; an unavailable
// sustainability multiplier is unmeasured variance. Both withhold the score.
function derivePysNullReasonFromComponents(
  apy30d: number,
  scalingFactor: number,
  components: Pick<PysComponents, "effectiveYield" | "sustainabilityMultiplier">,
): YieldPysNullReason | null {
  const { effectiveYield } = components;
  if (!Number.isFinite(apy30d) || apy30d > PYS_APY_SANITY_MAX || !Number.isFinite(effectiveYield)) return "missing-inputs";
  if (apy30d <= 0) return "apy-non-positive";
  if (!Number.isFinite(scalingFactor) || scalingFactor <= 0) return "scaling-invalid";
  if (effectiveYield <= 0) return "effective-yield-non-positive";
  if (components.sustainabilityMultiplier == null) return "missing-inputs";
  return null;
}

/** Callers own freshness acquisition and provenance preference; this consumes normalized evidence. */
export function qualifyYieldEvidence(input: {
  safety: Pick<YieldRowSafetyResolution, "safetyEvidenceObserved" | "opportunityEvidenceComplete" | "venueRiskTier">;
  evidenceClass: YieldEvidenceClass;
  sourceFreshness: YieldSourceFreshness;
  deliveryFresh?: boolean;
  benchmarkFreshness: YieldBenchmarkFreshness;
  referenceBenchmarkFreshness: YieldBenchmarkFreshness;
  sourceDepthRatio: number | null;
  observationCount30d: number | null;
  apyBase: number | null;
  apyReward: number | null;
  warnings: string[];
}) {
  const { safetyEvidenceObserved: safetyObserved, opportunityEvidenceComplete, venueRiskTier } = input.safety;
  const assessment = assessYieldEvidence({
    ...input,
    safetyObserved,
    opportunityEvidenceComplete,
    hasSourceDepth: input.sourceDepthRatio != null,
    hasVenueRisk: venueRiskTier !== "unknown",
    hasHistory: (input.observationCount30d ?? 0) > 1,
    hasYieldDecomposition: input.apyBase != null || input.apyReward != null,
  });
  const warnings = input.warnings.filter(signal =>
    (signal !== "safety-unrated" || !safetyObserved) &&
    (signal !== "opportunity-evidence-missing" || !opportunityEvidenceComplete));
  if (!safetyObserved && !warnings.includes("safety-unrated")) warnings.push("safety-unrated");
  if (!opportunityEvidenceComplete && !warnings.includes("opportunity-evidence-missing")) warnings.push("opportunity-evidence-missing");
  return {
    ...assessment,
    warnings,
    evidenceNullReason: resolveEvidenceNullReason({ ...input, opportunityEvidenceComplete }),
  };
}

/** An admitted evidence/safety reason takes precedence over the shared numeric ladder. */
export function scoreYieldPys(input: PysNullReasonInput & { nullReason: YieldPysNullReason | null }) {
  const components = computePysComponents(input);
  const computedScore = computePYSFromComponents(input.apy30d, input.scalingFactor, components);
  const pysNullReason = input.nullReason ??
    derivePysNullReasonFromComponents(input.apy30d, input.scalingFactor, components);
  return {
    components,
    pharosYieldScore: pysNullReason == null && Number.isFinite(computedScore) ? computedScore : null,
    pysNullReason,
  };
}

export function isDefiLlamaDataSource(dataSource: string): boolean {
  return dataSource === "defillama" || dataSource === "defillama-auto";
}

export function readDefiLlamaBatchTimestamp(value: unknown, nowSec = Infinity): number | null {
  return isFiniteNumber(value) && value > 0 && value <= nowSec ? value : null;
}

export function getRankingStaleThresholdMs(dataSource: string, sourceKey?: string | null): number {
  const baseKey = unwrapLinkedVariantSourceKey(sourceKey);
  if (dataSource === "price-derived") return PRICE_DERIVED_STALE_THRESHOLD_MS;
  if (dataSource === "rate-derived") return RATE_DERIVED_STALE_THRESHOLD_MS;
  if (dataSource === "onchain" && baseKey != null) {
    if (CHAINLINK_NAV_MONTHLY_EPOCH_SOURCE_KEYS.has(baseKey)) {
      return LONG_HORIZON_COMPARISON_ANCHOR_STALE_THRESHOLD_MS;
    }
    if (CHAINLINK_NAV_BUSINESS_DAY_SOURCE_KEYS.has(baseKey)) {
      return BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000;
    }
  }
  if (dataSource === "protocol-api" && baseKey === OPTIONAL_YIELD_SOURCES.jltxx.sourceKey) {
    return BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000;
  }
  if (
    (dataSource === "protocol-api" || dataSource === "onchain")
    && baseKey != null
    && SLOW_NAV_SOURCE_KEYS.has(baseKey)
  ) {
    return SLOW_NAV_SOURCE_STALE_THRESHOLD_MS;
  }
  if (dataSource === "protocol-api" && baseKey?.startsWith("protocol-api:pendle:") === true) {
    return PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS;
  }
  if (dataSource === "protocol-api" && baseKey?.startsWith("protocol-api:morpho-vault:") === true) {
    return MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS;
  }
  if ((dataSource === "protocol-api" && !isMorphoNetYieldSourceKey(baseKey))
    || (dataSource === "onchain" && isSupplementalOnchainSource(baseKey))) {
    return SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS;
  }
  return STALE_THRESHOLD_MS;
}

export type YieldSourceFreshness = "fresh" | "stale" | "unknown";

/** `aging` boundary: the midpoint between a class cadence and its stale bound. */
export function getRankingAgingThresholdMs(dataSource: string, sourceKey?: string | null): number {
  return getYieldSourceAgingThresholdMs(dataSource, sourceKey, getRankingStaleThresholdMs(dataSource, sourceKey));
}

export type YieldSourceAgeTier = "fresh" | "aging" | "stale" | "unknown";

/**
 * Observation-age tier for a ranking row (B21). Unlike the provenance freshness
 * contract it ignores the published label and the comparison anchor, so the read
 * path can emit the second-tier `aging` signal for an observation that missed its
 * refresh slot without re-deriving that contract.
 */
export function classifyYieldSourceAgeTier(input: {
  dataSource: string;
  sourceKey?: string | null;
  sourceAgeSeconds: number | null;
  sourceObservedAt?: number | null;
  nowSec?: number;
  productFreshness?: YieldBenchmarkFreshness;
}): YieldSourceAgeTier {
  if (unwrapLinkedVariantSourceKey(input.sourceKey) === OPTIONAL_YIELD_SOURCES.hashnote.sourceKey && input.nowSec != null) {
    return getUsycNavFreshness(input.sourceObservedAt, input.nowSec);
  }
  if (input.productFreshness === "stale") return "stale";
  if (input.sourceAgeSeconds == null || !Number.isFinite(input.sourceAgeSeconds)) return "unknown";
  if (input.productFreshness != null) return "fresh";
  const ageMs = input.sourceAgeSeconds * 1000;
  if (ageMs > getRankingStaleThresholdMs(input.dataSource, input.sourceKey)) return "stale";
  return ageMs > getRankingAgingThresholdMs(input.dataSource, input.sourceKey) ? "aging" : "fresh";
}

export function getComparisonAnchorStaleThresholdMs(
  dataSource: string,
  sourceKey?: string | null,
): number {
  if (isMonthlyEpochYieldSource(dataSource, sourceKey)) {
    return MONTHLY_EPOCH_COMPARISON_ANCHOR_STALE_THRESHOLD_MS;
  }
  const baseKey = unwrapLinkedVariantSourceKey(sourceKey);
  if (
    dataSource === "price-derived"
    || (dataSource === "onchain" && baseKey === "onchain:susdat-saturn")
  ) {
    return LONG_HORIZON_COMPARISON_ANCHOR_STALE_THRESHOLD_MS;
  }
  return COMPARISON_ANCHOR_STALE_THRESHOLD_MS;
}

/**
 * Single authority for comparison-anchor freshness across evaluation, publication,
 * API hydration, and coverage audits. For monthly-epoch feeds, enforces BOTH the
 * 90-day wall-clock age cap (45d latest-settlement age + 45d epoch spacing) AND
 * the 15-45 day spacing between the latest settlement and the prior epoch anchor.
 */
export function isComparisonAnchorStale(input: {
  dataSource: string;
  sourceKey?: string | null;
  comparisonAnchorAgeSeconds: number | null;
  sourceObservedAt?: number | null;
  comparisonAnchorObservedAt?: number | null;
  observationKind?: "full" | "anchor-only" | null;
}): boolean {
  const {
    dataSource,
    sourceKey,
    comparisonAnchorAgeSeconds,
    sourceObservedAt,
    comparisonAnchorObservedAt,
    observationKind,
  } = input;
  if (
    comparisonAnchorAgeSeconds != null
    && comparisonAnchorAgeSeconds * 1000 > getComparisonAnchorStaleThresholdMs(dataSource, sourceKey)
  ) {
    return true;
  }
  if (isMonthlyEpochYieldSource(dataSource, sourceKey) && observationKind !== "anchor-only") {
    if (
      sourceObservedAt == null
      || !Number.isFinite(sourceObservedAt)
      || comparisonAnchorObservedAt == null
      || !Number.isFinite(comparisonAnchorObservedAt)
    ) {
      return true;
    }
    const spacingSec = sourceObservedAt - comparisonAnchorObservedAt;
    if (spacingSec < MONTHLY_EPOCH_MIN_SPACING_SEC || spacingSec > MONTHLY_EPOCH_MAX_SPACING_SEC) {
      return true;
    }
  }
  return false;
}
