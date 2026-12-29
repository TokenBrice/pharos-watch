import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { parseTrailingFeePips } from "../../lib/dex-liquidity-pool-identity/pool-identity";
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
  fallbackCounters?: LiquidityFallbackCounters,
  native?: NativeScoringPool,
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
    volumeObservedAtSec,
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

  // Keep a matched Curve mark on its Yields pool without promoting it to a direct quote.
  const poolPrice = curveData?.tokenPrices[stablecoinId] ?? native?.pricesById?.[stablecoinId];
  // Preserve the native physical identity after a proven address/unique-token join.
  // A two-token discovery row cannot dedupe a three-token Curve fingerprint.
  const exactCurveAddress = enrichment.curveAddressMatch ? curveData?.poolAddress : undefined;
  // A reviewed lock is a claim about one exact pool: it needs an address-grade
  // join, and a row that names another pool address never inherits it from a
  // shared coin-set fingerprint.
  const rowPoolAddress = canonicalEvmAddress(pool.pool);
  const exactReviewedCurveJoin =
    exactCurveAddress != null && (rowPoolAddress == null || rowPoolAddress === canonicalEvmAddress(exactCurveAddress));
  const reviewedLock = exactReviewedCurveJoin ? curveData?.permanentLiquidity : undefined;
  const curveBasePoolOverlap = exactReviewedCurveJoin ? curveData?.curveBasePoolOverlap : undefined;
  const reserves = exactReviewedCurveJoin && enrichment.hasMeasuredBalance && curveData?.censusReservesConfirmed
    ? curveData.executionCoins : undefined;
  const reserveUsd = reserves && reserves.length >= 2 &&
    reserves.every(({ balance, usdPrice }) => Number.isFinite(balance) && balance >= 0 && Number.isFinite(usdPrice) && usdPrice > 0)
    ? reserves.reduce((sum, coin) => sum + coin.balance * coin.usdPrice, 0) : null;
  const feeTierPips = native?.feePips ?? parseTrailingFeePips(pool.poolMeta);
  metric.pools.push({
    poolId,
    candidateFingerprint: buildPoolFingerprint(chainNorm, pool.project, pool.underlyingTokens ?? []) ?? undefined,
    project: protocol,
    chain: chainNorm,
    tvlUsd: rawContribTvl,
    ...(native?.reserveVerified || reserveUsd != null && Number.isFinite(reserveUsd) && rawContribTvl > 0 && rawContribTvl <= reserveUsd
      ? { reserveVerified: true as const } : {}),
    ...(feeTierPips != null ? { feeTierPips } : {}),
    ...(native?.protocol === "uniswap-v3"
      ? { nativeV3Tokens: [native.tokens[0]!.address, native.tokens[1]!.address] as const } : {}),
    ...(curveBasePoolOverlap ? { curveBasePoolOverlap } : {}),
    symbol: pool.symbol,
    volumeUsd1d,
    volumeUsd7d,
    volumeReading: native?.volumeReading ?? { volume24hUsd: volumeUsd1d, volume7dUsd: volumeUsd7d, observedAtSec: volumeObservedAtSec },
    poolType: resolvedPoolType,
    source: native ? "direct_api" : "dl",
    ...(poolPrice != null ? {
      price: poolPrice,
      priceObservedAt: curveData?.priceObservedAt ?? native?.indexedAtSec ?? null,
      ...(native ? { priceSource: "direct_api" as const } : {}),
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
