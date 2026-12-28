import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_STABLECOINS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { clamp, clampScore } from "@shared/lib/math";
import {
  DURABILITY_COMPONENT_WEIGHTS,
  LIQUIDITY_TVL_DEPTH_ANCHOR_RATIO,
  LIQUIDITY_TVL_DEPTH_SLOPE,
} from "@shared/lib/liquidity-score-weights";
import { composeLiquidityScore, resolveVolumeActivityComponent } from "@shared/lib/dex-volume-availability";
import {
  canonicalExitRouteAssetKey,
  canonicalExitRouteChain,
} from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiquidityScoreUnavailableReason } from "@shared/types/dex-liquidity";
import {
  QUALITY_MULTIPLIERS,
  COMPOSITE_POOL_NAMES,
  normalizeDexSymbol,
} from "../../lib/dex-cron-constants";
import type { LiquidityFallbackCounters, LiquidityMetrics, SourcePoolGraph, ScoreComponents, SymbolLookups } from "./types";
import { VOLATILE_PAIR_QUALITY, SYMBOL_PAIR_QUALITY, governancePairQuality } from "./constants";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";
export {
  buildPoolFingerprint,
  getGtDexQuality,
} from "./pool-normalization";
export { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";

/**
 * Pool Quality scoring thresholds (methodology v5.0+).
 * Quality retention = qualityAdjustedTvl / totalTvlUsd, linearly rescaled
 * from [15%, 80%] to [0, 100]. See docs/dex-liquidity.md#pool-quality-formula.
 */
const POOL_QUALITY_FLOOR_RATIO = 0.15;
const POOL_QUALITY_WINDOW = 0.65; // 0.80 - 0.15
const TVL_DEPTH_SLOPE = LIQUIDITY_TVL_DEPTH_SLOPE;
const TVL_DEPTH_ANCHOR_RATIO = LIQUIDITY_TVL_DEPTH_ANCHOR_RATIO;
const TVL_DEPTH_FALLBACK_MCAP_USD = 1_000_000_000;

function computeTvlDepthScore(depthRatio: number): number {
  return clampScore(TVL_DEPTH_SLOPE * Math.log10(depthRatio / TVL_DEPTH_ANCHOR_RATIO));
}

/** Permanent report-only fallback/default counters, introduced in Liquidity v6 Phase 0.2. */
export function initLiquidityFallbackCounters(): LiquidityFallbackCounters {
  return {
    unmeasuredBalanceOptimistic: 0,
    stagedOrganicFractionDefault: 0,
    stagedBalanceRatioFallback: 0,
    fluidVolumeUnmeasured: 0,
    fluidFeeRateUnmeasured: 0,
    fluidBalancesUnmeasured: 0,
    directApiMaturityDefaulted: 0,
    directApiBalanceUnmeasured: 0,
    directApiPriceUnmeasured: 0,
    durabilityOrganicFractionDefault: 0,
    durabilityTvlStabilityDefault: 0,
    durabilityVolumeConsistencyDefault: 0,
    tvlDepthMcapFallback: 0,
    tvlDepthRelative: 0,
    rebuildQualityAdjustedTvlFallback: 0,
    rebuildEffectiveTvlFallback: 0,
    retainedExclusionBlockedDex: 0,
    retainedExclusionVolTvlRatio: 0,
    retainedExclusionLargePoolLowVolume: 0,
    stagedLiveVolumeBackfill: 0,
    stagedDeadPoolPriceObservationExcluded: 0,
  };
}

export function parsePoolSymbols(symbol: string): string[] {
  for (const [name, symbols] of Object.entries(COMPOSITE_POOL_NAMES)) {
    if (symbol === name || symbol.startsWith(`${name}-`)) {
      return symbols.map((sym) => normalizeDexSymbol(sym));
    }
  }
  return symbol
    .split(/[-/+ ]+/)
    .map((s) => normalizeDexSymbol(s))
    .filter(Boolean);
}

/** Classify a DeFiLlama pool into a pool type for quality weighting */
export function classifyPoolType(project: string, poolMeta?: string | null): string {
  const proj = project.toLowerCase();
  if (proj.includes("aerodrome-slipstream")) return "aerodrome-slipstream-5bp";
  if (proj.includes("velodrome-slipstream")) return "velodrome-slipstream-5bp";
  // poolMeta names only a tick spacing ("CL100 - dynamic fee"), never a fee tier (checked 2026-12-28).
  if (proj.startsWith("aero-slipstream")) return "aero-slipstream-5bp";
  if (proj.startsWith("aero-basic")) return "aero-volatile"; // no stable/volatile label upstream, as for Aerodrome classic
  if (proj.trim() === "aero-arc") { // one slug for both families; only a concentrated pool names a tick spacing
    const meta = (typeof poolMeta === "string" ? poolMeta.trim() : "").toLowerCase();
    return /^cl\d/.test(meta) || meta.includes("concentrated") || meta.includes("slipstream") ? "aero-slipstream-5bp" : "aero-volatile";
  }
  if (proj.includes("curve")) return "curve-stableswap"; // refined later via registryId
  if (proj.includes("fluid")) return "fluid-dex";
  if (proj.includes("meteora")) return "meteora-dlmm";
  if (proj.includes("aerodrome")) return "aerodrome-volatile"; // no sAMM/vAMM label upstream; classic rows stay volatile
  if (proj.includes("balancer") && proj.includes("stable")) return "balancer-stable";
  if (proj.includes("balancer")) return "balancer-weighted";
  // DL lists every Raydium pool under the raydium-amm slug; the CLMM signal
  // lives in poolMeta ("Concentrated - 0.01%" vs "Standard - 0.25%").
  // Collapsing CLMM rows to raydium-amm diverges the pool-shape identity from
  // the direct fetcher's raydium-clmm classification, so the cross-source
  // dedupe never fires and the same physical pool is admitted twice.
  if (proj.includes("raydium")) {
    const meta = (typeof poolMeta === "string" ? poolMeta : "").toLowerCase();
    return proj.includes("clmm") || meta.includes("concentrated") ? "raydium-clmm" : "raydium-amm";
  }
  if (proj.includes("orca")) return "orca-whirlpool";
  if (proj.includes("pancakeswap")) return "pancakeswap-v3-5bp";
  if (proj.includes("uniswap-v3") || proj === "uniswap-v3") return "uniswap-v3-5bp";
  return "generic";
}

export function classifyCurveStableSwapQuality(curveA: number) {
  const resolvedPoolType = curveA >= 500 ? "curve-stableswap-high-a" : "curve-stableswap";
  return { resolvedPoolType, qualityMultiplier: QUALITY_MULTIPLIERS[resolvedPoolType]! };
}

/** Get quality multiplier for a pool type, with Curve A-factor override */
export function getQualityMultiplier(poolType: string, curveA?: number): number {
  if (poolType === "curve-stableswap" && curveA != null) {
    return classifyCurveStableSwapQuality(curveA).qualityMultiplier;
  }
  return QUALITY_MULTIPLIERS[poolType] ?? QUALITY_MULTIPLIERS["generic"]!;
}

export interface PoolQualityContributionInput {
  qualityTvlUsd: number;
  effectiveTvlUsd: number;
  qualityMultiplier: number;
  balanceRatio: number;
  pairQuality: number;
  hasMeasuredBalance?: boolean;
}

export interface PoolQualityContribution {
  balanceHealth: number;
  combinedQuality: number;
  qualityAdjustedTvl: number;
  effectiveTvl: number;
}

export function computePoolQualityContribution({
  qualityTvlUsd,
  effectiveTvlUsd,
  qualityMultiplier,
  balanceRatio,
  pairQuality,
  hasMeasuredBalance = true,
}: PoolQualityContributionInput): PoolQualityContribution {
  // Clamp to [0,1] so a stray NaN/negative balanceRatio can't propagate NaN into the score.
  const balanceHealth = hasMeasuredBalance ? Math.pow(clamp(balanceRatio, 0, 1), 1.5) : 1;
  const combinedQuality = qualityMultiplier * balanceHealth * pairQuality;
  return {
    balanceHealth,
    combinedQuality,
    qualityAdjustedTvl: qualityTvlUsd * qualityMultiplier * balanceHealth,
    effectiveTvl: effectiveTvlUsd * combinedQuality,
  };
}

/**
 * Compute durability score for a stablecoin (0-100).
 * 15% organic fraction (sqrt curve), 35% TVL stability, 25% volume consistency, 25% maturity.
 */
export function computeDurabilityScore(
  m: LiquidityMetrics,
  tvlStability: number | null,
  volumeStability: number | null,
  counters?: LiquidityFallbackCounters,
): number {
  // Organic fraction sub-score (sqrt curve — less punishing at low end)
  if (counters && !(m.totalTvlForOrganic > 0)) counters.durabilityOrganicFractionDefault++;
  const organicFraction = m.totalTvlForOrganic > 0 ? m.organicTvlWeightedSum / m.totalTvlForOrganic : 0.5;
  const organicScore = Math.min(100, Math.sqrt(organicFraction) * 100);

  // TVL stability sub-score (from depth_stability, 0-1)
  if (counters && tvlStability == null) counters.durabilityTvlStabilityDefault++;
  const tvlStabilityScore = tvlStability != null ? tvlStability * 100 : 50;

  if (counters && volumeStability == null) counters.durabilityVolumeConsistencyDefault++;
  const volumeConsistencyScore = volumeStability != null ? volumeStability * 100 : 50;

  const maturityScore = Math.min(100, (m.oldestPoolDays / 365) * 100);

  return clampScore(
    Math.round(
      organicScore * DURABILITY_COMPONENT_WEIGHTS.organicFraction +
        tvlStabilityScore * DURABILITY_COMPONENT_WEIGHTS.tvlStability +
        volumeConsistencyScore * DURABILITY_COMPONENT_WEIGHTS.volumeConsistency +
        maturityScore * DURABILITY_COMPONENT_WEIGHTS.maturity,
    ),
  );
}

/**
 * LiquidityScore per DEC-19, coverage-gated since methodology 6.9. Volume
 * activity is admitted 24h volume / admitted TVL, rated when the retained
 * window is complete (a measured zero scores 0 under the full weights) or its
 * admitted TVL covers at least DEX_VOLUME_COVERAGE_MIN of the retained scoring
 * TVL. Below the floor — or for a metric whose retained set was never
 * summarized — the component is unavailable and the composite NR
 * (`score: null`): no renormalization, no estimate for excluded pools. The
 * other components stay displayable. A metric with no retained pool or TVL is
 * likewise NR (`no-retained-pools`), never rated from default components.
 */
export function computeLiquidityScore(
  m: LiquidityMetrics,
  durabilityScore: number,
  circulatingUsd?: number,
  counters?: LiquidityFallbackCounters,
): { score: number | null; unavailableReason: LiquidityScoreUnavailableReason | null; components: ScoreComponents } {
  // Component 1: TVL depth (30%) — uses effectiveTvl
  const tvlInput = m.effectiveTvl;
  let tvlDepth: number;
  if (circulatingUsd != null && circulatingUsd > 0) {
    if (counters) counters.tvlDepthRelative++;
    const depthRatio = tvlInput / circulatingUsd;
    tvlDepth = computeTvlDepthScore(depthRatio);
  } else {
    if (counters) counters.tvlDepthMcapFallback++;
    // v5.5 absolute fallback: uses a $1B implied reference mcap to reuse the
    // ratio formula's anchor (0.07% depth = score 0). Equivalent to running
    // the ratio branch with depthRatio = tvl / 1_000_000_000.
    // Yields: $700K → 0, $5M → 30, $140M → 80, ~$500M → clamps at 100.
    tvlDepth = computeTvlDepthScore(Math.max(tvlInput, 1) / TVL_DEPTH_FALLBACK_MCAP_USD);
  }

  // Component 2: Volume activity (20%) — log-scale over the admitted pools of a coverage-qualified 24h window.
  const volumeActivity = resolveVolumeActivityComponent(m.volumeAvailability?.["24h"]);

  // Component 3: Pool quality (20%) — quality retention ratio
  const qualityRetention = m.totalTvlUsd > 0 ? m.qualityAdjustedTvl / m.totalTvlUsd : 0;
  const poolQuality = clampScore(((qualityRetention - POOL_QUALITY_FLOOR_RATIO) / POOL_QUALITY_WINDOW) * 100);

  // Component 4: Durability (20%) — passed in from durability computation.
  // Component 5: Pair diversity (10%).
  const composite = composeLiquidityScore({
    tvlDepth,
    volumeActivity,
    poolQuality,
    durability: durabilityScore,
    pairDiversity: Math.min(100, m.poolCount * 5),
  });
  // A metric that retained no pool (or no TVL) has no observable liquidity:
  // the vacuous complete-zero volume window must not turn neutral durability
  // defaults into a rated score. The components stay displayable; the score is NR.
  const noRetainedPools = m.poolCount <= 0 || !(m.totalTvlUsd > 0);
  return {
    score: noRetainedPools ? null : composite.score,
    unavailableReason: noRetainedPools
      ? "no-retained-pools"
      : composite.status === "not-rated" ? composite.activityReason : null,
    components: composite.components,
  };
}

export function initSourcePoolGraph(id: string, symbol: string): SourcePoolGraph {
  return { stablecoinId: id, symbol, pools: [] };
}

function getCompositePoolSymbols(symbol: string): string[] | null {
  const normalized = normalizeDexSymbol(symbol);
  for (const [name, symbols] of Object.entries(COMPOSITE_POOL_NAMES)) {
    if (normalizeDexSymbol(name) === normalized) return symbols;
  }
  return null;
}

/**
 * Get pairing quality score for a token symbol.
 * Uses Pharos classification for tracked stablecoins, static map for known volatile assets.
 */
export function getPairQuality(symbol: string): number {
  const normalized = normalizeDexSymbol(symbol);
  const compositeSymbols = getCompositePoolSymbols(normalized);
  if (compositeSymbols) {
    return Math.max(...compositeSymbols.map((sym) => getPairQuality(sym)));
  }
  return SYMBOL_PAIR_QUALITY.get(normalized) ?? VOLATILE_PAIR_QUALITY[normalized] ?? 0.3;
}

/**
 * Compute pair quality for a stablecoin in a multi-asset pool.
 * Returns the best quality among co-tokens (one good exit route suffices).
 * `tokenIds` are the pool's tracked coins resolved by address: each is valued
 * as that coin, and only the remaining symbols are looked up by name.
 */
export function computePoolPairQuality(
  poolSymbols: string[],
  stablecoinSymbol: string,
  stablecoinId?: string,
  tokenIds: Iterable<string | null | undefined> = [],
): number {
  const settledSymbols = new Set([normalizeDexSymbol(stablecoinSymbol)]);
  let best = 0;
  for (const id of tokenIds) {
    const meta = id && id !== stablecoinId ? WORKER_TRACKED_META_BY_ID.get(id) : undefined;
    if (!meta) continue;
    settledSymbols.add(normalizeDexSymbol(meta.symbol));
    best = Math.max(best, governancePairQuality(meta.governance));
  }
  for (const sym of poolSymbols) {
    if (settledSymbols.has(normalizeDexSymbol(sym))) continue;
    best = Math.max(best, getPairQuality(sym));
  }
  return best || 0.3;
}

export function getTrackedContracts(meta: Pick<StablecoinMeta, "contracts" | "tradedContracts">): ContractDeployment[] {
  const result: ContractDeployment[] = [];
  const seen = new Set<string>();
  for (const contract of [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])]) {
    const key = canonicalExitRouteAssetKey(contract.chain, contract.address);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(contract);
  }
  return result;
}

/**
 * Compute pool stress index (0-100, higher = more stressed).
 */
export function computePoolStress(
  balanceRatio: number,
  organicFraction: number,
  maturityDays: number,
  pairQuality: number,
): number {
  const immaturityPenalty = Math.max(0, 1 - maturityDays / 365);
  const raw = 35 * (1 - balanceRatio) + 25 * (1 - organicFraction) + 20 * immaturityPenalty + 20 * (1 - pairQuality);
  return clampScore(Math.round(raw));
}

/** Check if a Curve registryId indicates a CryptoSwap pool */
export function isCryptoSwap(registryId: string): boolean {
  const r = registryId.toLowerCase();
  return r.includes("crypto") || r.includes("twocrypto") || r.includes("tricrypto");
}

/** Build symbol → stablecoinId and address → stablecoinId lookup maps. */
export function buildSymbolLookups(): SymbolLookups {
  const symbolToIds = new Map<string, string[]>();
  const symbolToChainScopedIds = new Map<string, Map<string, string[]>>();
  const collidingSymbols = new Set<string>();
  for (const meta of WORKER_ACTIVE_STABLECOINS) {
    const key = normalizeDexSymbol(meta.symbol);
    const existing = symbolToIds.get(key) ?? [];
    existing.push(meta.id);
    symbolToIds.set(key, existing);
    if (existing.length > 1) collidingSymbols.add(key);

    for (const contract of getTrackedContracts(meta)) {
      const chain = canonicalExitRouteChain(contract.chain);
      const scopedByChain = symbolToChainScopedIds.get(key) ?? new Map<string, string[]>();
      const scopedIds = scopedByChain.get(chain) ?? [];
      if (!scopedIds.includes(meta.id)) {
        scopedIds.push(meta.id);
      }
      scopedByChain.set(chain, scopedIds);
      symbolToChainScopedIds.set(key, scopedByChain);
    }
  }
  if (collidingSymbols.size > 0) {
    logWorkerEventArgs("handler", "info", `[dex-liquidity] Symbol collisions detected: ${[...collidingSymbols].join(", ")}`);
  }

  const chainAddressToId = new Map<string, string>();
  const contractMetaByChainAddress = new Map<
    string,
    {
      stablecoinId: string;
      symbol: string;
      decimals: number | null;
      source: "contract" | "tradedContract";
    }
  >();
  for (const meta of WORKER_ACTIVE_STABLECOINS) {
    for (const contract of meta.contracts ?? []) {
      const key = buildChainAddressKey(contract.chain, contract.address);
      chainAddressToId.set(key, meta.id);
      contractMetaByChainAddress.set(key, {
        stablecoinId: meta.id,
        symbol: meta.symbol,
        decimals:
          typeof contract.decimals === "number" && Number.isFinite(contract.decimals) ? contract.decimals : null,
        source: "contract",
      });
    }
    for (const contract of meta.tradedContracts ?? []) {
      const key = buildChainAddressKey(contract.chain, contract.address);
      if (!chainAddressToId.has(key)) chainAddressToId.set(key, meta.id);
      if (!contractMetaByChainAddress.has(key)) {
        contractMetaByChainAddress.set(key, {
          stablecoinId: meta.id,
          symbol: meta.symbol,
          decimals:
            typeof contract.decimals === "number" && Number.isFinite(contract.decimals) ? contract.decimals : null,
          source: "tradedContract",
        });
      }
    }
  }


  return {
    symbolToIds,
    symbolToChainScopedIds,
    chainAddressToId,
    contractMetaByChainAddress,
  };
}
