import type { ResolvedYield, YieldEnvelopeRejection } from "./types";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { benchmarkRecordObservedAtSeconds, getYieldBenchmarkComparisonApy } from "@shared/lib/yield-benchmark-freshness";
import type { YieldBenchmarkKey } from "@shared/types/yield";
import { computeApyFromRate, isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { buildOnChainSourceKey } from "../../lib/yield-utils";
import type { RateDerivedConfig } from "../../lib/yield-config/yield-config-registry";
import type { ParsedYieldBenchmarkMeta } from "../../lib/yield-config/benchmarks";

export function deriveOnChainRateObservation(params: {
  id: string;
  symbol: string;
  rate: number;
  previousRate: { exchangeRate: number | null; recordedAt: number } | undefined;
  sourceObservedAt: number;
  nativePoolId: string | null;
  sourceTvlUsd: number | null;
  returnDenomination?: string;
}): { source: ResolvedYield | null; rejection: YieldEnvelopeRejection | null } {
  const { id, symbol, rate, previousRate: prevRow, nativePoolId, sourceTvlUsd } = params;
  if (prevRow?.exchangeRate && prevRow.exchangeRate > 0) {
    const actualDays = (params.sourceObservedAt - prevRow.recordedAt) / DAY_SECONDS;
    const apy = computeApyFromRate(rate, prevRow.exchangeRate, actualDays);
    const sourceKey = buildOnChainSourceKey(id);
    if (typeof apy === "number" && isDeterministicApyWithinSanityBounds(apy)) {
      return {
        source: {
          currentApy: apy,
          apyBase: apy,
          apyReward: null,
          sourcePool: nativePoolId,
          sourceTvlUsd,
          dataSource: "onchain",
          exchangeRate: rate,
          sourceKey,
          ...(params.returnDenomination ? { returnDenomination: params.returnDenomination } : {}),
          sourceObservedAt: params.sourceObservedAt,
          comparisonAnchorObservedAt: prevRow.recordedAt,
        },
        rejection: null,
      };
    }
    return {
      source: null,
      rejection: {
        stablecoinId: id,
        symbol,
        sourceKey,
        computedApy: typeof apy === "number" ? Number(apy.toFixed(6)) : null,
        rejectionReason: typeof apy === "number" ? "apy-sanity-envelope" : apy.reason,
        exchangeRate: rate,
        previousExchangeRate: prevRow.exchangeRate,
        anchorObservedAt: prevRow.recordedAt,
        actualDays: Number(actualDays.toFixed(4)),
      },
    };
  }
  return {
    source: {
      observationKind: "anchor-only",
      currentApy: 0,
      apyBase: null,
      apyReward: null,
      sourcePool: nativePoolId,
      sourceTvlUsd,
      dataSource: "onchain",
      exchangeRate: rate,
      sourceKey: buildOnChainSourceKey(id),
      sourceObservedAt: params.sourceObservedAt,
      comparisonAnchorObservedAt: null,
    },
    rejection: null,
  };
}

export function deriveBenchmarkRateYield(
  rateDerivedConfig: RateDerivedConfig,
  key: YieldBenchmarkKey,
  benchmarkMeta: ParsedYieldBenchmarkMeta,
): ResolvedYield | null {
  if (benchmarkMeta.source === "hardcoded-fallback" || (benchmarkMeta.isFallback && benchmarkMeta.lastMarketRate == null)) return null;
  const apy = Math.max(0, getYieldBenchmarkComparisonApy({ ...benchmarkMeta, key }) - rateDerivedConfig.spreadBps / 100);
  return {
    currentApy: apy,
    apyBase: apy,
    apyReward: null,
    sourcePool: null,
    sourceTvlUsd: null,
    dataSource: "rate-derived",
    exchangeRate: null,
    sourceKey: "rate-derived",
    yieldSource: rateDerivedConfig.label,
    sourceObservedAt: benchmarkRecordObservedAtSeconds(benchmarkMeta.recordDate),
    sourceFetchedAt: benchmarkMeta.lastMarketFetchedAt ?? benchmarkMeta.fetchedAt,
    comparisonAnchorObservedAt: null,
    benchmarkOverrideKey: rateDerivedConfig.benchmarkOverrideKey ?? null,
  };
}
