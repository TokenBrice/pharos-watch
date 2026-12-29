import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  computePoolPairQuality,
  computePoolQualityContribution,
  computePoolStress,
  initSourcePoolGraph,
} from "./pool-helpers";
import { buildPoolFingerprint } from "../../lib/dex-market-primitives/pool-normalization";
import type { CurvePoolEntry, LiquidityFallbackCounters, SourcePoolGraph } from "./types";
import type { NativeScoringPool } from "./native-scoring-pools";
import type { CurveBasePoolOverlapEvidence } from "./process-pool-protocol-enrichment";
import type {
  PoolExecutionCapability,
  PoolProtocolEnrichment,
  ResolvedPoolIdentity,
} from "./process-pool-types";

export function accumulatePoolMetrics(
  metrics: Map<string, SourcePoolGraph>,
  poolId: string,
  identity: ResolvedPoolIdentity,
  enrichment: PoolProtocolEnrichment,
  capability: PoolExecutionCapability,
  stablecoinId: string,
  native: NativeScoringPool,
  fallbackCounters?: LiquidityFallbackCounters,
): boolean {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!meta) return false;
  const { pool, poolSymbols, protocol, chainNorm } = identity;
  const curveData: (CurvePoolEntry & CurveBasePoolOverlapEvidence) | undefined = enrichment.curveData;
  const {
    resolvedPoolType,
    qualityMultiplier,
    organicFraction,
    hasMeasuredOrganicFraction,
    poolMaturityDays,
    rawContribTvl,
    volumeUsd1d,
    volumeUsd7d,
  } = enrichment;
  let metric = metrics.get(stablecoinId);
  if (!metric) {
    metric = initSourcePoolGraph(stablecoinId, meta.symbol);
    metrics.set(stablecoinId, metric);
  }

  // v7.2: this coin's own side of the pool; the worst side when it is not located.
  const balanceRatio =
    (enrichment.hasMeasuredBalance ? curveData?.balanceRatioById?.[stablecoinId] : undefined) ??
    enrichment.balanceRatio;
  const pairQuality = computePoolPairQuality(poolSymbols, meta.symbol, stablecoinId, identity.matchedIds);
  // computePoolQualityContribution runs its optimistic balanceHealth=1 path when
  // no measured Curve balance data exists for this pool.
  if (fallbackCounters && !enrichment.hasMeasuredBalance) fallbackCounters.unmeasuredBalanceOptimistic++;
  const {
    qualityAdjustedTvl: poolQualityAdjustedTvl,
    effectiveTvl: poolEffectiveTvl,
  } = computePoolQualityContribution({
    qualityTvlUsd: rawContribTvl,
    effectiveTvlUsd: enrichment.effectivePoolTvl,
    qualityMultiplier,
    balanceRatio,
    pairQuality,
    hasMeasuredBalance: enrichment.hasMeasuredBalance,
  });
  const stressIndex = computePoolStress(
    balanceRatio,
    organicFraction,
    poolMaturityDays,
    pairQuality,
  );

  const poolPrice = curveData?.tokenPrices[stablecoinId] ?? native.pricesById?.[stablecoinId];
  const poolAddress = canonicalEvmAddress(pool.pool);
  const exactReviewedCurveJoin = poolAddress != null && poolAddress === canonicalEvmAddress(curveData?.poolAddress);
  const reviewedLock = exactReviewedCurveJoin ? curveData?.permanentLiquidity : undefined;
  const curveBasePoolOverlap = exactReviewedCurveJoin ? curveData?.curveBasePoolOverlap : undefined;
  const feeTierPips = native.feePips;
  metric.pools.push({
    poolId,
    candidateFingerprint: buildPoolFingerprint(chainNorm, pool.project, pool.underlyingTokens ?? []) ?? undefined,
    project: protocol,
    chain: chainNorm,
    tvlUsd: rawContribTvl,
    reserveVerified: native.reserveVerified,
    ...(feeTierPips != null ? { feeTierPips } : {}),
    ...(native.protocol === "uniswap-v3"
      ? { nativeV3Tokens: [native.tokens[0]!.address, native.tokens[1]!.address] as const } : {}),
    ...(curveBasePoolOverlap ? { curveBasePoolOverlap } : {}),
    symbol: pool.symbol,
    volumeUsd1d,
    volumeUsd7d,
    volumeReading: native.volumeReading,
    poolType: resolvedPoolType,
    source: "direct_api",
    ...(poolPrice != null ? {
      price: poolPrice,
      priceObservedAt: curveData?.priceObservedAt ?? native.indexedAtSec ?? null,
      priceSource: "direct_api" as const,
    } : {}),
    extra: {
      ...(curveData
        ? {
            amplificationCoefficient: curveData.A,
            ...(enrichment.hasMeasuredBalance ? { balanceRatio: Math.round(balanceRatio * 100) / 100 } : {}),
            registryId: curveData.registryId,
            isMetaPool: curveData.isMetaPool,
            balanceDetails: enrichment.balanceDetails,
            ...(reviewedLock ? { permanentLiquidity: reviewedLock } : {}),
          }
        : enrichment.feeTierForExtra != null
          ? { feeTier: Math.round(enrichment.feeTierForExtra / 100) }
          : {}),
      ...capability,
      qualityAdjustedTvl: Math.round(poolQualityAdjustedTvl),
      effectiveTvl: Math.round(poolEffectiveTvl),
      organicFraction: Math.round(organicFraction * 100) / 100,
      hasMeasuredOrganicFraction,
      pairQuality: Math.round(pairQuality * 100) / 100,
      stressIndex,
      maturityDays: poolMaturityDays,
      measurement: {
        tvlMeasured: true,
        volumeMeasured: volumeUsd1d != null,
        balanceMeasured: enrichment.hasMeasuredBalance,
        maturityMeasured: poolMaturityDays > 0,
        priceMeasured: poolPrice != null && poolPrice > 0,
        synthetic: false,
      },
    },
  });
  return true;
}
