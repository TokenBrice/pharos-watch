import { withYieldBenchmarkStaticMeta } from "../../lib/yield-config/benchmarks";
import type { EvaluateYieldSourcesInput } from "../yield-sync/evaluation";
import type { ResolvedYield } from "../yield-sync/types";

export function baseEvaluationInput(overrides: Partial<EvaluateYieldSourcesInput> = {}): EvaluateYieldSourcesInput {
  const startSec = overrides.startSec ?? 1776729600;
  return {
    resolved: [],
    startSec,
    sevenDaysAgoSec: startSec - 7 * 86400,
    safetyScores: new Map([["coin-a", { score: 80, grade: "B+" }]]),
    riskFreeRates: {
      USD: freshUsdBenchmark(startSec),
      EUR: null,
      CHF: null,
      GBP: null,
      JPY: null,
      MXN: null,
      BRL: null,
      AUD: null,
      CAD: null,
      RUB: null,
      TRY: null,
      SGD: null,
    },
    tier1PrevRates: new Map(),
    sourceHistory: new Map(),
    onChainCompatibilityHistoryById: new Map(),
    legacyDeterministicOnChainHistoryById: new Map(),
    legacyHistoryById: new Map(),
    prevTvlBySource: new Map(),
    legacyPrevTvlById: new Map(),
    prevBestSourceKeyByCoin: new Map(),
    sourceSwitchCount30dByCoin: new Map(),
    stablecoinSupplyById: new Map([["coin-a", 10_000_000]]),
    stablecoinPrevWeekSupplyById: new Map(),
    stablecoinSupplyMapState: "ok",
    ...overrides,
  };
}

/**
 * Observation date for fixture benchmarks that are meant to read as current.
 * The classifiers apply each key's record-age bound against the real clock
 * (`YIELD_BENCHMARK_RECORD_MAX_AGE_SEC`), so a hard-coded 2026-04 stamp reads as
 * a rewound upstream months later. One day back of the fixture's own clock
 * leaves a full day of headroom inside the 5-day daily bound; a fixture that
 * wants a *stale* observation passes its own old date instead.
 */
const FIXTURE_NOW_MS = Date.now() - 86_400_000;
export const FRESH_BENCHMARK_RECORD_DATE = new Date(FIXTURE_NOW_MS).toISOString().slice(0, 10);

export function freshUsdBenchmark(observedAt: number, rate = 4.2) {
  const recordDate = FRESH_BENCHMARK_RECORD_DATE;
  return {
    ...withYieldBenchmarkStaticMeta("USD", {
      rate,
      recordDate,
      fetchedAt: observedAt,
      ageSeconds: 0,
      source: "fred-dgs3mo-test",
      isFallback: false,
      fallbackMode: null,
    }),
    lastMarketRate: rate,
    lastMarketRecordDate: recordDate,
    lastMarketFetchedAt: observedAt,
    lastMarketSource: "fred-dgs3mo-test",
  };
}

export function resolvedYield(overrides: Partial<ResolvedYield>): ResolvedYield {
  return {
    currentApy: 5,
    apyBase: 5,
    apyReward: null,
    sourcePool: null,
    sourceTvlUsd: 1_000_000,
    dataSource: "defillama",
    exchangeRate: null,
    sourceKey: "defillama:coin-a:base",
    sourceObservedAt: 1776729600,
    comparisonAnchorObservedAt: null,
    yieldSource: "Fixture source",
    yieldType: "lending-vault",
    ...overrides,
  };
}

export function morphoVaultResponses(
  address: string, usdc: string, timestamp: number,
  overrides: { vault?: unknown; state?: unknown; history?: unknown; price?: unknown },
) {
  const base = "https://api.morpho.org/v0";
  const vault = `${base}/vaults-v1/1:${address}`;
  const bodies = new Map<string, unknown>([
    [vault, overrides.vault ?? {
      data: { chain_id: 1, address: address.toUpperCase().replace("0X", "0x"), fee_wad: "50000000000000000", asset: { address: usdc, decimals: 6 } },
    }],
    [`${vault}/state`, overrides.state ?? { data: { chain_id: 1, address, total_assets: "16733458593643" } }],
    [`${vault}/apy/history?lookback=seven_days`, overrides.history ?? {
      params: { chain_id: "1", vault_address: address },
      data: [{ timestamp: timestamp - 3600, apy: 0.025 }, { timestamp, apy: 0.03 }],
    }],
    [`${base}/tokens/1:${usdc.toLowerCase()}/price`, overrides.price ?? {
      data: { chain_id: 1, address: usdc, price: 0.99993280325, timestamp: String(timestamp) },
    }],
  ]);
  return async (url: string) => {
    if (!bodies.has(url)) throw new Error(`Unexpected Morpho URL: ${url}`);
    return { response: new Response("{}"), body: bodies.get(url) };
  };
}
