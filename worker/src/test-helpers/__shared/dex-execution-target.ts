import type { PoolProcessingContext, PoolProtocolEnrichment, ResolvedPoolIdentity } from "../../cron/dex-liquidity/process-pool-types";

export function makeDexExecutionTargetFactoryInput(
  chainNorm: string,
  protocol: string,
  poolType = "",
): { context: PoolProcessingContext; identity: ResolvedPoolIdentity; enrichment: PoolProtocolEnrichment; stablecoinId: string } {
  return {
    stablecoinId: "usdc-circle",
    context: {
      symbolToChainScopedIds: new Map(),
      chainAddressToId: new Map(),
      uniV3ExecutionCandidates: new Map(),
      stablecoinPriceById: new Map(),
      measuredTargetCapturedAt: 1_785_000_000,
      uniswapV4ExecutionCandidates: new Map(),
    },
    identity: {
      chainNorm,
      protocol,
      poolType,
      matchedIds: new Set(["usdc-circle"]),
      poolSymbols: [],
      pool: {
        pool: "",
        chain: chainNorm,
        project: protocol,
        symbol: "",
        tvlUsd: 0,
        volumeUsd1d: null,
        volumeUsd7d: null,
        underlyingTokens: [],
      },
    },
    enrichment: {
      curveData: undefined,
      curveMeasuredRouteData: undefined,
      curveAddressMatch: false,
      resolvedPoolType: poolType,
      qualityMultiplier: 1,
      feeTierForExtra: undefined,
      balanceRatio: 1,
      hasMeasuredBalance: false,
      poolMaturityDays: 0,
      organicFraction: 0.5,
      hasMeasuredOrganicFraction: false,
      effectivePoolTvl: 0,
      rawContribTvl: 0,
      balanceDetails: undefined,
      volumeUsd1d: null,
      volumeUsd7d: null,
    },
  };
}
