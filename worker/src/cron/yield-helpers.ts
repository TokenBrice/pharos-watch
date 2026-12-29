import { isReviewedYieldSourceExcluded } from "../lib/yield-config/yield-opportunity-exclusions";

/**
 * Yield Pipeline — Pure Computation Functions
 *
 * Contains all math/scoring functions for yield intelligence. No I/O.
 *
 * Functions by pipeline stage:
 * - APY computation:    computeApyFromRate(), computeApyFromPrice()
 * - Scoring:            computePYS() (Pharos Yield Score)
 * - Variance analysis:  computeYieldStability()
 * - Warning detection:  detectWarningSignals()
 *
 * I/O counterparts live in yield-sync/: resolve.ts (APY resolution),
 * cache.ts (D1 cache serialization), publication.ts (DB row mapping).
 */

import { DETERMINISTIC_APY_SANITY_MAX } from "../lib/yield-config/policy";
export { DETERMINISTIC_APY_SANITY_MAX };

export {
  computePYS,
  PYS_RISK_PENALTY_FLOOR,
  PYS_RISK_PENALTY_EXPONENT,
  PYS_SUSTAINABILITY_FLOOR,
  PYS_MAX_SOURCE_RISK_PENALTY,
  resolvePysSourceRiskPenalty,
} from "@shared/lib/yield-scoring";
import type { YieldWarningSignalKey } from "@shared/types/yield";

const YIELD_SPIKE_THRESHOLD = 2.0;
const YIELD_DIVERGENCE_THRESHOLD = 3.0;
const NEGATIVE_TREND_THRESHOLD = 0.7;
const REWARD_HEAVY_THRESHOLD = 0.8;
const TVL_OUTFLOW_THRESHOLD = -0.2;
const YIELD_SPIKE_MIN_APY = 2.0; // only flag spike if currentApy > 2%
const NEGATIVE_TREND_MIN_APY = 1.0; // only flag negative trend if apy30d > 1%
const ZERO_YIELD_HISTORY_THRESHOLD = 0.5; // flag when current=0 but 30d avg > 0.5%
const BLOCKED_YIELD_OPPORTUNITY_PATTERNS = [
  /\bresolv\b/i,
  /\b(?:usr|stusr|wstusr)\b/i,
];

export type AnnualizedYieldResult = number | {
  reason: "invalid-input" | "invalid-window" | "non-finite-annualization";
};

export function computeApyFromRate(rateNow: number, ratePrev: number, days: number): AnnualizedYieldResult {
  if (!Number.isFinite(rateNow) || !Number.isFinite(ratePrev) || ratePrev <= 0 || rateNow <= 0) {
    return { reason: "invalid-input" };
  }
  if (!Number.isFinite(days) || days <= 0) return { reason: "invalid-window" };
  const ratio = rateNow / ratePrev;
  if (!Number.isFinite(ratio) || ratio <= 0) return { reason: "non-finite-annualization" };
  if (ratio === 1) return 0;
  const apy = (Math.pow(ratio, 365.25 / days) - 1) * 100;
  return Number.isFinite(apy) ? apy : { reason: "non-finite-annualization" };
}

/**
 * Naming-only alias for {@link computeApyFromRate} used when inputs are token prices
 * rather than exchange rates. No additional transformation is applied.
 */
export function computeApyFromPrice(priceNow: number, pricePrev: number, days: number): AnnualizedYieldResult {
  return computeApyFromRate(priceNow, pricePrev, days);
}

export function isDeterministicApyWithinSanityBounds(apy: number): boolean {
  return Number.isFinite(apy) && apy <= DETERMINISTIC_APY_SANITY_MAX;
}

export function computeYieldStability(apySamples: number[]): number | null {
  if (apySamples.length < 2) return null;
  const mean = apySamples.reduce((s, v) => s + v, 0) / apySamples.length;
  if (Math.abs(mean) < 1e-10) return null;
  const variance = apySamples.reduce((s, v) => s + (v - mean) ** 2, 0) / apySamples.length;
  const cv = Math.sqrt(variance) / Math.abs(mean);
  if (!Number.isFinite(cv)) return null;
  return Math.max(0, Math.min(1, Math.round((1 - cv) * 100) / 100));
}

interface WarningInput {
  currentApy: number;
  apy30d: number;
  apyReward: number | null;
  medianApy: number | null;
  sourceTvlUsd: number | null;
  prevTvlUsd: number | null;
}

/**
 * The emitted vocabulary is `YIELD_WARNING_SIGNAL_KEYS` (`@shared/types/yield`),
 * the single authority DEWS pins its `YIELD_WARNING_SCORES` table against: the
 * return type below makes the compiler reject any key outside it (R5).
 */
export function detectWarningSignals(input: WarningInput): YieldWarningSignalKey[] {
  const signals: YieldWarningSignalKey[] = [];
  if (input.apy30d > 0 && input.currentApy > YIELD_SPIKE_MIN_APY && input.currentApy / input.apy30d > YIELD_SPIKE_THRESHOLD) signals.push("yield-spike");
  if (input.medianApy != null && input.medianApy > 0 && input.currentApy > input.medianApy * YIELD_DIVERGENCE_THRESHOLD) signals.push("yield-divergence");
  if (input.apy30d > NEGATIVE_TREND_MIN_APY && input.currentApy < input.apy30d * NEGATIVE_TREND_THRESHOLD) signals.push("negative-trend");
  if (input.apyReward != null && input.currentApy > 0 && input.apyReward / input.currentApy > REWARD_HEAVY_THRESHOLD) signals.push("reward-heavy");
  if (input.sourceTvlUsd != null && input.prevTvlUsd != null && input.prevTvlUsd > 0) {
    const change = (input.sourceTvlUsd - input.prevTvlUsd) / input.prevTvlUsd;
    if (change < TVL_OUTFLOW_THRESHOLD) signals.push("tvl-outflow");
  }
  if (input.currentApy === 0 && input.apy30d > ZERO_YIELD_HISTORY_THRESHOLD) signals.push("zero-yield");
  return signals;
}

export function isBlockedYieldOpportunitySource(params: {
  stablecoinId?: string;
  sourceKey?: string | null;
  project?: string | null;
  pool?: string | null;
  yieldSource?: string | null;
  poolMeta?: string | null;
  symbol?: string | null;
}): boolean {
  if (isReviewedYieldSourceExcluded(params)) return true;

  const searchText = [params.yieldSource, params.poolMeta, params.symbol]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");

  if (!searchText) return false;
  return BLOCKED_YIELD_OPPORTUNITY_PATTERNS.some((pattern) => pattern.test(searchText));
}
