export const LIQUIDITY_STRONG_HISTORY_CONFIDENCE_MIN = 0.75;

export type LiquidityEvidenceClassification = {
  liquidityEvidenceClass: "unobserved" | "measured" | "partial_measured" | "observed_unmeasured";
  hasMeasuredLiquidityEvidence: boolean;
  trendworthy: boolean;
};

/**
 * Two DEX liquidity rows are a comparable pair only when they were scored under
 * the same liquidity methodology version (rows without a recorded version compare
 * only with each other). A methodology step is a recompute, not a market move,
 * so the digest rejects such a pair as `methodology-basis-change`.
 */
export function hasSameLiquidityMethodologyBasis(
  current: string | null | undefined,
  baseline: string | null | undefined,
): boolean {
  return (current ?? null) === (baseline ?? null);
}

/**
 * Liquidity methodology versions whose release changed how retained DEX TVL is
 * measured, as a one-step change with no market move behind it: 6.91 stopped
 * counting NEAR Intents custody as pool reserve (global TVL -8.0%, FRAX -29.7%),
 * and 6.92 stopped counting zero-trade single-sided pools against untracked
 * tokens (global -4.9%, eleven coins -40% to -98%). Version 6.93 removes
 * volume-derived CoinGecko ticker TVL, including legacy registry rows. Version
 * 6.96 removes the second global protocol clamp so all global TVL and volume
 * denominators describe the retained deduped population.
 * Version 6.97 retains distinct provider deployments instead of aggregating
 * token-pair fingerprints, quarantines conflicting exact observations and
 * replaces fallback TVL scaling with named source admission.
 * Version 6.98 groups Aero provider ids into one protocol (so previously
 * separate DefiLlama/DexScreener rows of one pool now dedupe) and adds direct
 * Aero factory sources.
 * Version 7.1 counts the base-pool LP leg of Curve metapools in retained TVL.
 * Version 7.51 adds exact physical identities for two reviewed Ethereum Curve
 * USDC/sUSDat pools, and version 7.56 generalizes exact Curve pool-address
 * resolution across DeFiLlama Curve pools with fail-closed below-floor twin
 * disambiguation (also reclassifying legacy Tricrypto v1 and CryptoSwap rows).
 * Version 7.57 admits exact Curve Lite valuations for Monad pools.
 * Version 7.62 retires the offline Balancer API and blocks paused Balancer v3 venues.
 * Version 7.64 adds Solidly stable-curve single-sided valuation for direct Aero
 * basic pools and normalizes aero-stable/aero-volatile slugs to aero.
 * Version 7.65 stops retaining a staged concentrated pool beside its DefiLlama
 * observation of the same fee tier.
 * Version 7.66 onboards direct Elysium Aero Slipstream and basic factories
 * alongside Circle's canonical Orbit-bridged USDC deployment.
 * Version 7.67 removes staged pools whose blocked venue was lost during normalization.
 * Version 7.68 bounds direct-API and large CoinGecko pools at independent token prices
 * and stops counting one pool from two sources.
 * Version 7.70 bounds untraded CoinGecko pools at the balances their contracts hold.
 * Version 7.76 replaces the aggregated pool inventory with native reserves and discovery.
 * Versions that only reweight pools, change volume admission, or tighten discovery
 * admission (whose TVL effect ages in over the 14-day registry horizon) are not breaks. Ascending and
 * append-only: any future liquidity version that changes how retained TVL is
 * measured must be appended here in the same change that bumps
 * LIQUIDITY_METHODOLOGY_VERSION, or the 30-day stability series will mix bases.
 */
const LIQUIDITY_TVL_BASIS_BREAK_VERSIONS: readonly string[] = ["6.91", "6.92", "6.93", "6.96", "6.97", "6.98", "7.1", "7.51", "7.56", "7.57", "7.62", "7.64", "7.65", "7.66", "7.67", "7.68", "7.70", "7.76"];

/**
 * TVL-measurement epoch of a persisted liquidity methodology version: the number
 * of LIQUIDITY_TVL_BASIS_BREAK_VERSIONS at or below it. Versions compare
 * numerically (ADR-3 decimal versions). A missing or unparseable version is a
 * legacy row and belongs to the earliest epoch (0).
 */
export function liquidityTvlBasisEpoch(methodologyVersion: string | null | undefined): number {
  const version = methodologyVersion == null ? Number.NaN : Number(methodologyVersion);
  if (!Number.isFinite(version)) return 0;
  return LIQUIDITY_TVL_BASIS_BREAK_VERSIONS.filter((breakVersion) => version >= Number(breakVersion)).length;
}

export function isTrendworthyLiquiditySnapshot(
  totalTvlUsd: number,
  coverageClass: string | null,
  coverageConfidence: number | null,
): boolean {
  if (totalTvlUsd <= 0) return false;
  if ((coverageConfidence ?? 0) < LIQUIDITY_STRONG_HISTORY_CONFIDENCE_MIN) return false;
  return coverageClass === "primary" || coverageClass === "mixed";
}

export function classifyLiquidityEvidence(
  totalTvlUsd: number,
  coverageClass: string | null,
  coverageConfidence: number | null,
): LiquidityEvidenceClassification {
  if (totalTvlUsd <= 0) {
    return {
      liquidityEvidenceClass: "unobserved",
      hasMeasuredLiquidityEvidence: false,
      trendworthy: false,
    };
  }
  const trendworthy = isTrendworthyLiquiditySnapshot(totalTvlUsd, coverageClass, coverageConfidence);
  if (trendworthy && coverageClass === "primary") {
    return {
      liquidityEvidenceClass: "measured",
      hasMeasuredLiquidityEvidence: true,
      trendworthy,
    };
  }
  if (trendworthy) {
    return {
      liquidityEvidenceClass: "partial_measured",
      hasMeasuredLiquidityEvidence: true,
      trendworthy,
    };
  }
  return {
    liquidityEvidenceClass: "observed_unmeasured",
    hasMeasuredLiquidityEvidence: false,
    trendworthy,
  };
}
