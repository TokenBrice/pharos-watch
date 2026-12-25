import { describe, expect, it } from "vitest";
import { computePYS, yieldStabilityToApyVarianceScore } from "@shared/lib/yield-scoring";
import { MORPHO_NET_YIELD_SOURCES, OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import {
  SOURCE_RISK_GOLDEN_ROWS,
  type YieldSourceRiskGoldenCaseId,
} from "@shared/test-utils/yield-source-risk-golden-fixtures";
import {
  buildHardcodedUsdBenchmark,
  withYieldBenchmarkStaticMeta,
  type ParsedYieldBenchmarkMeta,
} from "../yield-sync/benchmarks";
import { buildHistoryKey, pickHistoryRowsForSource } from "../yield-sync/history-evidence";
import type { YieldHistorySnapshotRow } from "../yield-sync/history-repository";
import { buildYieldSourceRisk } from "../yield-sync/source-risk";
import { computeTvlWeightedMedianApy, computeYieldCandidateStatistics } from "../yield-sync/candidate-statistics";
import { computeApyFromRate } from "../yield-helpers";
import { RATE_DERIVED_CONFIGS } from "../../lib/yield-config/yield-config-rate-sources";
import { evaluateYieldSourcesCooperative } from "../yield-sync/evaluation";
import type { EvaluatedYieldSource } from "../yield-sync/evaluation";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import type { EvaluateYieldSourcesInput } from "../yield-sync/evaluation";
import { compareCandidates } from "../yield-sync/candidate-selection";
import { buildYieldPublicationViews } from "../yield-sync/publication-decisions";
import { buildYieldRankingsPayloadFromEvaluatedSources } from "../yield-sync/publication-rankings";
import type { ResolvedYield } from "../yield-sync/types";
import {
  baseEvaluationInput,
  FRESH_BENCHMARK_RECORD_DATE,
  freshUsdBenchmark,
  resolvedYield,
} from "./yield-evaluation.test-support";

const PACED = { yieldToEventLoop: () => Promise.resolve() };

function coinA(yieldSource: ResolvedYield) {
  return { id: "coin-a", symbol: "A", yield: yieldSource };
}

function marketBenchmark(
  key: "GBP" | "USD_EFFR" | "EUR",
  source: string,
  rate: number,
  fetchedAt: number,
  ageSeconds = 0,
) {
  const recordDate = FRESH_BENCHMARK_RECORD_DATE;
  return {
    ...withYieldBenchmarkStaticMeta(key, { rate, recordDate, fetchedAt, ageSeconds, source, isFallback: false, fallbackMode: null }),
    lastMarketRate: rate,
    lastMarketRecordDate: recordDate,
    lastMarketFetchedAt: fetchedAt,
    lastMarketSource: source,
  };
}

function gbpBenchmark(observedAt: number, ageSeconds: number, rate = 4.5) {
  return marketBenchmark("GBP", "fred-sonia-compounded-index-test", rate, observedAt, ageSeconds);
}

function benchmarkMeta(key: "USD_EFFR", rate: number) {
  return marketBenchmark(key, `${key.toLowerCase()}-test`, rate, 1774479600);
}

function usdBenchmark(overrides: {
  rate?: number;
  ageSeconds?: number | null;
  isFallback?: boolean;
  fallbackMode?: string | null;
  recordDate?: string | null;
} = {}): ParsedYieldBenchmarkMeta {
  const benchmark = freshUsdBenchmark(1776729600, overrides.rate ?? 4.2);
  const recordDate = overrides.recordDate ?? FRESH_BENCHMARK_RECORD_DATE;
  return {
    ...benchmark,
    recordDate,
    lastMarketRecordDate: recordDate,
    ageSeconds: overrides.ageSeconds ?? 0,
    isFallback: overrides.isFallback ?? false,
    fallbackMode: overrides.fallbackMode ?? null,
  };
}

function eurBenchmark(rate = 2.17) {
  return marketBenchmark("EUR", "ecb-estr-test", rate, 1776729600);
}

function eurcYield(sourceObservedAt: number) {
  return {
    id: "eurc-circle",
    symbol: "EURC",
    yield: resolvedYield({ sourceKey: "defillama:eurc-circle:main", sourceObservedAt }),
  };
}

function poolCacheMeta(startSec: number, ageSeconds = 0) {
  return { mode: "dex-cache" as const, updatedAt: startSec - ageSeconds, ageSeconds, poolCount: 1, fallbackMode: null };
}

function sourceHistoryFor(sourceKey: string, startSec: number, count = 9, apy = 5, coinId = "coin-a", stepSec = 86400, sourceTvlUsd = 1_000_000) {
  const rows = Array.from({ length: count }, (_, index) => ({
    stablecoin_id: "coin-a",
    source_key: sourceKey,
    recorded_at: startSec - (index + 1) * stepSec,
    source_observed_at: startSec - (index + 1) * stepSec,
    source_observation_verified: 1,
    is_best: 1,
    apy,
    source_tvl_usd: sourceTvlUsd,
    data_source: "defillama",
    yield_source: "Fixture source",
    yield_type: "lending-vault" as const,
  }));
  return new Map([[buildHistoryKey(coinId, sourceKey), rows]]);
}

const hourlyHistory = (startSec: number, count: number) =>
  sourceHistoryFor("defillama:coin-a:base", startSec, count, 4.8, "coin-a", 3600, 2_400_000);

type SourceRiskEvaluationScenario = {
  yield: Partial<ResolvedYield>;
  /** Additional candidates resolved for the same coin, after the primary source. */
  extraResolved?: Partial<ResolvedYield>[];
  historyCount: number;
  input?: Partial<EvaluateYieldSourcesInput>;
  expectedSourceSwitchCount30d?: number;
  expectedAnomaly?: string;
  expectedPys?: number | null;
  expectedUsedDefaultSafety?: boolean;
};

const SOURCE_RISK_EVALUATION_SCENARIOS: Record<YieldSourceRiskGoldenCaseId, SourceRiskEvaluationScenario> = {
  "reward-heavy": {
    yield: { sourceKey: "protocol-api:coin-a:reward-heavy", dataSource: "protocol-api", currentApy: 10, apyBase: 1, apyReward: 9 },
    historyCount: 9,
  },
  "stale-source-age": { yield: { sourceKey: "defillama:coin-a:stale", sourceObservedAt: 1776729600 - 7 * 60 * 60 }, historyCount: 9 },
  "low-source-depth": { yield: { sourceKey: "defillama:coin-a:thin", sourceTvlUsd: 1_000 }, historyCount: 9 },
  "source-switch-churn": {
    yield: { sourceKey: "defillama:coin-a:switch" },
    // B2: the switch only counts while the previous winner is still a candidate,
    // so the fixture now resolves the prior source instead of relying on its
    // absence to manufacture the increment.
    extraResolved: [{ sourceKey: "defillama:coin-a:prior", currentApy: 3 }],
    historyCount: 9,
    input: {
      prevBestSourceKeyByCoin: new Map([["coin-a", "defillama:coin-a:prior"]]),
      sourceSwitchCount30dByCoin: new Map([["coin-a", 2]]),
    },
    expectedSourceSwitchCount30d: 3,
  },
  "bootstrap-observation-count": { yield: { sourceKey: "defillama:coin-a:bootstrap" }, historyCount: 0 },
  "zero-apy": { yield: { sourceKey: "defillama:coin-a:zero", currentApy: 0, apyBase: 0, apyReward: 0 }, historyCount: 0, expectedPys: null },
  "negative-apy": { yield: { sourceKey: "defillama:coin-a:negative", currentApy: -1, apyBase: -1, apyReward: null }, historyCount: 0, expectedPys: null },
  "missing-safety": {
    yield: { sourceKey: "defillama:coin-a:missing-safety" }, historyCount: 9,
    input: { safetyScores: new Map() }, expectedUsedDefaultSafety: true,
  },
};

/** The cooperative evaluator over the shared base input with `overrides` applied (paced by default). */
const evaluate = (overrides: Parameters<typeof baseEvaluationInput>[0] = {}, options: Parameters<typeof evaluateYieldSourcesCooperative>[1] = PACED) =>
  evaluateYieldSourcesCooperative(baseEvaluationInput(overrides), options);

const coinYield = (overrides: Partial<ResolvedYield>) => coinA(resolvedYield(overrides));

function protocolYield(label: string, currentApy: number, overrides: Partial<ResolvedYield> = {}) {
  return coinYield({ sourceKey: `protocol-api:coin-a:${label}`, dataSource: "protocol-api", currentApy, ...overrides });
}

function defillamaYield(label: string, currentApy: number, overrides: Partial<ResolvedYield> = {}) {
  return coinYield({ sourceKey: `defillama:coin-a:${label}`, dataSource: "defillama", currentApy, ...overrides });
}

const evaluated = (result: Awaited<ReturnType<typeof evaluate>>, key: string) =>
  result.evaluatedSources.find(source => source.sourceKey === key);

describe("evaluateYieldSourcesCooperative", () => {
  const startSec = 1776729600;

  it("evaluates linked iTRY with the same TRY product and fixing window as wiTRY", async () => {
    const startSec = Math.floor(Date.now() / 1000);
    const fixingAt = startSec - 60 * 3600;
    const fixingDate = new Date(fixingAt * 1000).toISOString().slice(0, 10);
    const input = baseEvaluationInput({ startSec });
    input.riskFreeRates.TRY = {
      ...freshUsdBenchmark(startSec, 40), key: "TRY", currency: "TRY", recordDate: fixingDate,
      lastMarketRecordDate: fixingDate, source: "bist-tlref",
    };
    input.resolved = ["witry-brix", "itry-brix"].map((id) => ({
      id, symbol: "TRY", yield: resolvedYield({
        sourceKey: id === "witry-brix" ? "rate-derived" : "linked-variant:witry-brix:rate-derived",
        dataSource: "rate-derived", yieldType: id === "witry-brix" ? "nav-appreciation" : "lending-opportunity",
        sourceObservedAt: fixingAt, sourceFetchedAt: startSec,
      }),
    }));
    const synthetic = { stablecoinId: "witry-brix", spreadBps: 0, label: "TRY proxy", benchmarkCurrency: "TRY" as const };
    RATE_DERIVED_CONFIGS.push(synthetic);
    let evaluatedSources: EvaluatedYieldSource[];
    try {
      ({ evaluatedSources } = await evaluateYieldSourcesCooperative(input));
    } finally {
      const idx = RATE_DERIVED_CONFIGS.indexOf(synthetic);
      if (idx >= 0) RATE_DERIVED_CONFIGS.splice(idx, 1);
    }
    expect(evaluatedSources).toHaveLength(2);
    for (const row of evaluatedSources) {
      expect(row).toMatchObject({ sourceFreshness: "fresh", rejected: false, sourceMaxAgeSeconds: 10 * DAY_SECONDS });
    }
  });

  it("reports coin progress before each paced yield and finalizes warnings last", async () => {
    const trace: string[] = [];
    const result = await evaluate({
      resolved: ["coin-a", "coin-b", "coin-c"].map((id) => ({
        id, symbol: id, yield: resolvedYield({ sourceKey: `defillama:${id}` }),
      })),
    }, {
      yieldEveryCoins: 2,
      onProgress: ({ phase, coinsDone, evaluatedSources }) => {
        trace.push(`${phase}:${coinsDone}:${evaluatedSources}`);
      },
      yieldToEventLoop: async () => { trace.push("yield"); },
    });
    expect(trace).toEqual([
      "coin-evaluation:0:0", "coin-evaluation:2:2", "yield",
      "coin-evaluation:3:3", "yield", "warning-finalization:3:3", "yield",
    ]);
    expect(result.evaluatedSources.map((source) => source.id)).toEqual(["coin-a", "coin-b", "coin-c"]);
    expect(result.bestSourceKeyByCoin.size).toBe(3);
  });

  it("aborts after a cooperative yield without evaluating the next coin or finalizing warnings", async () => {
    const controller = new AbortController();
    const trace: string[] = [];
    await expect(evaluate({
      resolved: ["coin-a", "coin-b"].map((id) => ({
        id, symbol: id, yield: resolvedYield({ sourceKey: `defillama:${id}` }),
      })),
    }, {
      signal: controller.signal,
      yieldEveryCoins: 1,
      onProgress: ({ phase, coinsDone }) => { trace.push(`${phase}:${coinsDone}`); },
      yieldToEventLoop: async () => { trace.push("yield"); controller.abort(); },
    })).rejects.toThrow();
    expect(trace).toEqual(["coin-evaluation:0", "coin-evaluation:1", "yield"]);
  });

  it("covers source-risk golden rows from evaluation inputs", async () => {
    for (const row of SOURCE_RISK_GOLDEN_ROWS) {
      const scenario = SOURCE_RISK_EVALUATION_SCENARIOS[row.label];
      const source = resolvedYield(scenario.yield);
      const sourceHistory = scenario.historyCount > 0
        ? sourceHistoryFor(source.sourceKey, startSec, scenario.historyCount)
        : new Map();
      const result = await evaluate({
        startSec,
        resolved: [
          coinA(source),
          ...(scenario.extraResolved ?? []).map((extra) => (coinA(resolvedYield(extra)))),
        ],
        sourceHistory,
        ...(scenario.input ?? {}),
      });
      const evaluated = result.evaluatedSources[0];

      expect(evaluated?.sourceRiskPenalty, row.label).toBeCloseTo(
        row.expectedEvaluationPenalty ?? row.expectedDerivedPenalty,
        6,
      );
      if (scenario.expectedSourceSwitchCount30d != null) {
        expect(evaluated?.sourceSwitchCount30d, row.label).toBe(scenario.expectedSourceSwitchCount30d);
      }
      if (scenario.expectedAnomaly != null) {
        expect(evaluated?.anomalies, row.label).toContain(scenario.expectedAnomaly);
      }
      if (scenario.expectedPys !== undefined) {
        expect(evaluated?.pharosYieldScore, row.label).toBe(scenario.expectedPys);
      }
      if (scenario.expectedUsedDefaultSafety != null) {
        expect(evaluated?.usedDefaultSafety, row.label).toBe(scenario.expectedUsedDefaultSafety);
      }
    }
  });

  it("excludes non-finite history APY from trailing averages", async () => {
    const source = resolvedYield({ currentApy: 4.5 });
    const result = await evaluate({
      startSec,
      resolved: [coinA(source)],
      sourceHistory: sourceHistoryFor(source.sourceKey, startSec, 1, Number.NaN),
    });

    expect(result.evaluatedSources[0]?.apy7d).toBe(source.currentApy);
    expect(result.evaluatedSources[0]?.apy30d).toBe(source.currentApy);
  });

  it.each([
    ["report-card-score-missing", true, new Map()],
    ["report-card-grade-not-rated", false, new Map([["coin-a", { score: 40, grade: "NR" }]])],
  ])("explains unrated safety input: %s", async (safetyReason, usedDefaultSafety, safetyScores) => {
    // Constant trailing history: measured zero variance keeps the full stability credit.
    const [row] = (await evaluate({
      resolved: [coinYield({})], safetyScores, sourceHistory: sourceHistoryFor("defillama:coin-a:base", startSec),
    })).evaluatedSources;
    expect(row).toMatchObject({ safetyGrade: "NR", usedDefaultSafety, safetyReason, scoreQualification: "estimated", pysNullReason: null });
    expect(row?.pharosYieldScore).toBeGreaterThan(0);
    expect(row?.warnings).toContain("safety-unrated");
  });

  it("keeps rows explicit NR when the identified compact safety snapshot is unavailable", async () => {
    const unavailable = (await evaluate({
      resolved: [coinYield({
        sourceRisk: {
          venueProtocol: "aave-v3",
          underlyingSafetyScore: 80,
          trancheSafetyScore: 72,
          trancheSafetyPenalty: 8,
          opportunityRisk: {
            opportunityClass: "lending",
            underlyingSafetyScore: 80,
            opportunitySafetyScore: 72,
            opportunitySafetyPenalty: 8,
            venueReviewed: true,
            missingCriticalEvidence: [],
          },
        },
      })],
      safetySnapshotAvailable: false,
      safetyScores: new Map([["coin-a", { score: 80, grade: "B+" }]]),
    })).evaluatedSources[0];

    expect(unavailable).toMatchObject({
      safetyScore: 40,
      safetyGrade: "NR",
      safetyProvenance: "safety-snapshot-unavailable",
      safetyReason: "safety-snapshot-unavailable",
      pharosYieldScore: null,
      pysNullReason: "safety-unrated",
      yieldToRisk: null,
      scoreQualification: "NR",
      scoreQualified: false,
    });
    expect(unavailable?.warnings).toContain("safety-unrated");
    expect(unavailable?.sourceRisk).toMatchObject({
      venueProtocol: "aave-v3",
      underlyingSafetyScore: null,
      trancheSafetyScore: null,
      trancheSafetyPenalty: null,
    });
    expect(unavailable?.sourceRisk?.opportunityRisk).toBeUndefined();
  });

  it("uses risk-adjusted utility for same-tier arbitration when a source-risk penalty is present", async () => {
    const result = await evaluate({
      resolved: [
        defillamaYield("fragile", 10, { sourceRisk: { sourceRiskPenalty: 2.5 } }),
        protocolYield("clean", 8, { sourceRisk: null }),
      ],
    });

    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe("protocol-api:coin-a:clean");
    const fragile = evaluated(result, "defillama:coin-a:fragile");
    const clean = evaluated(result, "protocol-api:coin-a:clean");
    expect(fragile?.sourceRisk).toMatchObject({ sourceRiskPenalty: 2.5 });
    expect(fragile?.sourceRiskPenalty).toBe(2.5);
    expect(clean?.sourceRiskPenalty).toBe(1.2);
    expect(clean?.sourceRiskPenaltyReason).toBe("provided");
    expect(clean?.sourceRiskAdjustedUtility).toBeGreaterThan(fragile?.sourceRiskAdjustedUtility ?? 0);
  });
  it("rejects discovered source that diverges >35% from canonical reference", async () => {
    const sourceKey = "defillama-auto:coin-a:divergent";
    const result = await evaluate({
      resolved: [defillamaYield("native", 5), coinYield({ sourceKey, currentApy: 15, dataSource: "defillama-auto" })],
    });

    expect(result.divergenceFlags).toBe(1);
    expect(evaluated(result, sourceKey)).toMatchObject({ rejected: true, anomalies: expect.arrayContaining(["diverges-from-canonical"]) });
  });
  it("computes excessYield = apy30d - riskFreeRate for each source", async () => {
    const result = await evaluate({
      resolved: [coinYield({ currentApy: 6 })],
    });

    expect(result.evaluatedSources[0]?.excessYield).toBeCloseTo(1.8, 6);
  });

  it.each([
    ["a holder yield over a fixed-yield PT",
      coinYield({ sourceKey: "rate-derived", dataSource: "rate-derived", currentApy: 4, yieldType: "governance-set" }),
      coinYield({ sourceKey: "protocol-api:pendle:ethereum:0xpt", dataSource: "protocol-api", currentApy: 8, yieldType: "fixed-yield" }),
      { yieldType: "fixed-yield", currentApy: 8 }],
    ["a same-tier holder yield over a fixed-yield PT", protocolYield("holder", 5, { yieldType: "lending-vault" }),
      coinYield({ sourceKey: "protocol-api:pendle:ethereum:0xpool", dataSource: "protocol-api", currentApy: 12, yieldType: "fixed-yield" }),
      { yieldType: "fixed-yield", currentApy: 12 }],
    ["the higher APY when source risk is missing", protocolYield("higher", 8), defillamaYield("lower", 7), {}],
    ["a curated native row over a lending opportunity", defillamaYield("native", 4.5, { yieldType: "lending-vault" }),
      protocolYield("opportunity", 2.2, { yieldType: "lending-opportunity" }), { evidenceClass: "discovered-observation", confidenceTier: "discovered" }],
    ["a direct observation over a modeled proxy", defillamaYield("high", 20),
      coinYield({ sourceKey: "rate-derived:coin-a", currentApy: 5, dataSource: "rate-derived", sourceRisk: { sourceRiskPenalty: 2.5 } }),
      { calculationMode: "benchmark-model", evidenceClass: "modeled-proxy", scoreQualification: "estimated" }],
  ])("selects %s", async (_case, winner, alternate, alternateEvidence) => {
    const result = await evaluate({ resolved: [alternate, winner] });
    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe(winner.yield.sourceKey);
    expect(evaluated(result, alternate.yield.sourceKey)).toMatchObject(alternateEvidence);
  });

  it("derives source-risk penalties from measured fields before same-tier arbitration", async () => {
    const result = await evaluate({
      startSec,
      resolved: [
        protocolYield("fragile", 10, { apyReward: 9, sourceTvlUsd: 1_000, sourceObservedAt: startSec - 7 * 60 * 60 }),
        protocolYield("clean", 8, { sourceTvlUsd: 10_000_000 }),
      ],
      stablecoinSupplyById: new Map([["coin-a", 10_000_000]]),
    });

    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe("protocol-api:coin-a:clean");
    const fragile = evaluated(result, "protocol-api:coin-a:fragile");
    const clean = evaluated(result, "protocol-api:coin-a:clean");
    expect(fragile?.sourceRiskPenalty).toBeGreaterThan(clean?.sourceRiskPenalty ?? 0);
    expect(clean?.sourceRiskAdjustedUtility).toBeGreaterThan(fragile?.sourceRiskAdjustedUtility ?? 0);
  });

  it("uses stale DeFiLlama batch age for delivery while preserving an unknown observation clock", async () => {
    const { evaluatedSources: [stale] } = await evaluate({
      startSec, dlPoolsMeta: poolCacheMeta(startSec, 8 * 60 * 60), resolved: [coinYield({ sourceObservedAt: undefined })],
    });
    expect(stale).toMatchObject({
      sourceObservedAt: null, sourceFreshness: "stale", rejected: true, pharosYieldScore: null, pysNullReason: "source-stale",
    });
  });

  it("uses DeFiLlama row-level observed timestamps before input metadata age", async () => {
    const sourceObservedAt = startSec - 8 * 60 * 60;
    const { evaluatedSources: [stale] } = await evaluate({
      startSec, dlPoolsMeta: poolCacheMeta(startSec, 60), resolved: [coinYield({ sourceObservedAt })],
    });
    expect(stale?.sourceObservedAt).toBe(sourceObservedAt);
    expect(stale?.sourceRiskPenalty).toBeGreaterThan(1);
  });

  it("marks derived rows with materially stale comparison anchors", async () => {
    const { evaluatedSources: [source] } = await evaluate({ startSec, resolved: [
      coinYield({ sourceKey: "onchain:coin-a", dataSource: "onchain", comparisonAnchorObservedAt: startSec - 15 * 86400 }),
    ] });
    expect(source?.sourceObservedAt).toBe(startSec);
    expect(source?.anomalies).toContain("anchor-stale");
  });

  it("penalizes reward-heavy rows when reward APY exceeds current APY", async () => {
    const { evaluatedSources: [source] } = await evaluate({ resolved: [protocolYield("reward-heavy", 8, { apyBase: -4, apyReward: 12 })] });
    expect(source?.sourceRiskPenalty).toBeGreaterThanOrEqual(1.5);
  });

  it("derives depth, switch count and distinct UTC history days from existing cache and history", async () => {
    const run = async (hours: number) => (await evaluate({
      startSec,
      resolved: [coinYield({ sourceTvlUsd: 2_500_000 })],
      sourceHistory: hourlyHistory(startSec, hours),
      sourceSwitchCount30dByCoin: new Map([["coin-a", 2]]),
    })).evaluatedSources[0];

    expect(await run(1)).toMatchObject({ sourceDepthRatio: 0.25, observationCount30d: 2, sourceSwitchCount30d: 2 });
    // Hourly samples of one day add no maturity.
    const hourly = await run(8);
    expect(hourly?.observationCount30d).toBe(2);
    expect(hourly?.sourceRiskPenalty).toBeGreaterThan(1);
  });

  it.each([
    ["behind a fresh curated source", [defillamaYield("fresh", 5, { sourceObservedAt: startSec - 60 })], "defillama:coin-a:fresh"],
    ["as last-known context without an alternative", [], "rate-derived:coin-a"],
  ])("retains an expired deterministic source unscored %s", async (_case, alternates, winner) => {
    const result = await evaluate({ startSec, resolved: [
      coinYield({ sourceKey: "rate-derived:coin-a", dataSource: "rate-derived", currentApy: 12, sourceObservedAt: startSec - 49 * 60 * 60 }),
      ...alternates,
    ] });
    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe(winner);
    expect(evaluated(result, "rate-derived:coin-a")).toMatchObject({
      rejected: true, sourceFreshness: "stale", scoreQualified: false, pharosYieldScore: null,
      pysNullReason: "source-stale", warnings: expect.arrayContaining(["data-stale"]),
    });
  });

  it("marks a fresh GBP source unscored when its native benchmark is stale", async () => {
    const staleAgeSeconds = 49 * 60 * 60;
    const input = baseEvaluationInput({
      startSec,
      resolved: [{
        id: "tgbp-tokenised",
        symbol: "TGBP",
        yield: resolvedYield({
          sourceKey: "defillama:tgbp:fresh",
          sourceObservedAt: startSec - 60,
        }),
      }],
      safetyScores: new Map([["tgbp-tokenised", { score: 75, grade: "B" }]]),
    });
    input.riskFreeRates.GBP = gbpBenchmark(startSec - staleAgeSeconds, staleAgeSeconds);

    const result = await evaluateYieldSourcesCooperative(input, PACED);
    const [source] = result.evaluatedSources;
    expect(source).toMatchObject({
      benchmarkKey: "GBP",
      sourceFreshness: "fresh",
      benchmarkFreshness: "stale",
      // A stale hurdle withholds PYS; it does not withdraw the fresh row.
      rejected: false,
      scoreQualified: false,
      pharosYieldScore: null,
      pysNullReason: "benchmark-stale",
      warnings: expect.arrayContaining(["benchmark-stale"]),
    });

    const { viewsByCoinId } = buildYieldPublicationViews({
      evaluatedSources: result.evaluatedSources,
      bestSourceKeyByCoin: result.bestSourceKeyByCoin,
      startSec,
      dlPoolsMeta: poolCacheMeta(startSec),
    });
    expect(viewsByCoinId.get("tgbp-tokenised")?.selected.sourceKey).toBe("defillama:tgbp:fresh");
  });

  it("publishes a fresh non-USD row unscored when the USD normalization reference is stale", async () => {
    const staleAgeSeconds = 49 * 60 * 60;
    const input = baseEvaluationInput({
      startSec,
      resolved: [eurcYield(startSec - 60)],
      safetyScores: new Map([["eurc-circle", { score: 75, grade: "B" }]]),
    });
    input.riskFreeRates.USD = { ...freshUsdBenchmark(startSec), ageSeconds: staleAgeSeconds };
    input.riskFreeRates.EUR = eurBenchmark();

    const result = await evaluateYieldSourcesCooperative(input, PACED);
    const source = result.evaluatedSources[0];
    expect(source).toMatchObject({
      benchmarkKey: "EUR",
      sourceFreshness: "fresh",
      benchmarkFreshness: "healthy",
      usdBenchmarkRate: null,
      rejected: false,
      pharosYieldScore: null,
      pysNullReason: "benchmark-stale",
    });
    expect(source?.warnings).toContain("reference-benchmark-degraded");

    const dlPoolsMeta = poolCacheMeta(startSec);
    const { viewsByCoinId, provenanceByKey } = buildYieldPublicationViews({
      evaluatedSources: result.evaluatedSources,
      bestSourceKeyByCoin: result.bestSourceKeyByCoin,
      startSec,
      dlPoolsMeta,
    });
    const payload = buildYieldRankingsPayloadFromEvaluatedSources({
      evaluatedSources: result.evaluatedSources,
      publicationViews: viewsByCoinId,
      rankingProvenanceByKey: provenanceByKey,
      riskFreeRate: input.riskFreeRates.USD.rate,
      riskFreeRateMeta: input.riskFreeRates.USD,
      riskFreeRateRegistry: input.riskFreeRates,
      dlPoolsMeta,
      safetySnapshot: { kind: "ok", coverageRatio: 1, coveredCount: 1, trackedCount: 1, reason: null },
      medianApy: result.medianApy,
      startSec,
    });
    expect(payload.rankings).toEqual([
      expect.objectContaining({
        id: "eurc-circle",
        pharosYieldScore: null,
        pysNullReason: "benchmark-stale",
      }),
    ]);
  });

  it("does not carry old scrvUSD trailing-delta history into the current-rate source", async () => {
    const startSec = 1775891171;
    const result = await evaluate({
      resolved: [
        {
          id: "scrvusd-curve",
          symbol: "scrvUSD",
          yield: resolvedYield({
            currentApy: 4.2747, apyBase: 4.2747, sourceTvlUsd: 30_158_843, dataSource: "onchain", sourceObservedAt: startSec,
            sourceKey: "onchain:scrvusd-curve:scrvusd-current-rate", yieldType: "governance-set",
          }),
        },
      ],
      startSec,
      safetyScores: new Map([["scrvusd-curve", { score: 86, grade: "A-" }]]),
      riskFreeRates: {
        ...baseEvaluationInput().riskFreeRates,
        USD: buildHardcodedUsdBenchmark("test"),
      },
      legacyHistoryById: new Map([
        ["scrvusd-curve", [historyLegacyRow(startSec - 2 * 86400, {
          stablecoin_id: "scrvusd-curve", source_key: "onchain:scrvusd-curve", apy: 3.06, source_tvl_usd: null,
          data_source: "onchain", yield_type: "governance-set", exchange_rate: 1.097,
        })]],
      ]),
      prevBestSourceKeyByCoin: new Map([["scrvusd-curve", "onchain:scrvusd-curve"]]),
      stablecoinSupplyById: new Map([["scrvusd-curve", 100_000_000]]),
    });

    const [source] = result.evaluatedSources;
    expect(source?.currentApy).toBeCloseTo(4.2747, 4);
    expect(source?.apy30d).toBeCloseTo(4.2747, 4);
    expect(source?.usedLegacyHistory).toBe(false);
  });

  it.each(["onchain", "protocol-api"] as const)("excludes %s seed rows from rolling APY stats", async (dataSource) => {
    const onchain = dataSource === "onchain";
    const id = onchain ? "iusd-infinifi" : "usyc-hashnote";
    const symbol = onchain ? "iUSD" : "USYC";
    const sourceKey = onchain ? "onchain:iusd-infinifi" : "protocol-api:hashnote-usyc";
    const yieldSource = onchain ? "infiniFi savings (siUSD)" : "Hashnote USYC";
    const yieldType = onchain ? "lending-vault" : "nav-appreciation";
    const sourceInput = {
      currentApy: 6, apyBase: 6, apyReward: null, sourcePool: null, sourceTvlUsd: null,
      dataSource, exchangeRate: 1.06, sourceKey, sourceObservedAt: startSec,
      comparisonAnchorObservedAt: startSec - 7 * 86400, yieldSource, yieldType,
    } as const;
    const history = ([[6, 0, 1.01], [5, 0, 1.02], [1, 5, 1.05]] as const).map(([days, apy, exchange_rate]): YieldHistorySnapshotRow => {
      const recorded_at = startSec - days * 86400;
      return {
        stablecoin_id: id, source_key: sourceKey, recorded_at,
        ...(!onchain && { source_observed_at: recorded_at - (apy ? 3600 : 0) }),
        is_best: apy ? 1 : 0, apy, apy_base: apy || null, source_tvl_usd: null,
        data_source: dataSource, yield_source: yieldSource, yield_type: yieldType, exchange_rate,
      };
    });
    const result = await evaluate({
      resolved: [{ id, symbol, yield: onchain ? sourceInput : resolvedYield(sourceInput) }],
      startSec,
      safetyScores: new Map([[id, { score: onchain ? 72 : 74, grade: "B" }]]),
      ...(onchain && { riskFreeRates: { ...baseEvaluationInput().riskFreeRates, USD: buildHardcodedUsdBenchmark("test") } }),
      sourceHistory: new Map([[buildHistoryKey(id, sourceKey), history]]),
      stablecoinSupplyById: new Map([[id, 100_000_000]]),
    });

    const [source] = result.evaluatedSources;
    // Both seeds are inside the 7d window, but only the anchored observation counts.
    expect(source?.apy30d).toBeCloseTo(5.5, 4);
    // The on-chain figure is already the 7-day share-price return, so it is not averaged again.
    expect(source?.apy7d).toBeCloseTo(onchain ? 6 : 5.5, 4);
    expect(source?.apyMin30d).toBe(5);
  });

  it("uses a source-level benchmark override for PYS provenance without changing resolved APY", async () => {
    const input = baseEvaluationInput({
      resolved: [{
        id: "usdc-circle",
        symbol: "USDC",
        yield: resolvedYield({ currentApy: 4.2, dataSource: "rate-derived", sourceKey: "rate-derived", benchmarkOverrideKey: "USD_EFFR" }),
      }],
      safetyScores: new Map([["usdc-circle", { score: 80, grade: "B+" }]]),
      riskFreeRates: {
        ...baseEvaluationInput().riskFreeRates,
        USD_EFFR: benchmarkMeta("USD_EFFR", 3.9),
      },
    });

    const [source] = (await evaluateYieldSourcesCooperative(input, PACED)).evaluatedSources;
    expect(source).toMatchObject({ currentApy: 4.2, benchmarkKey: "USD_EFFR", benchmarkRate: 3.9, benchmarkSelectionMode: "manual-override" });
  });

  // Published against full supply, 2026-12-24. Each stored week-ago figure is the venue's own.
  it.each([
    ["TBILL's one-chain pool", "tbill-openeden", { sourceTvlUsd: 19_080_000 }, 285_180_000, 281_000_000, 285_180_000, false],
    ["sFRAX's larger vault read", "sfrax-frax", { sourceTvlUsd: 64_870_000, dataSource: "onchain" }, 37_830_000, undefined, 37_830_000, false],
    ["a real sparkUSDC outflow", "sparkusdc-spark", { sourceTvlUsd: 3_140_000 }, 3_140_000, 28_140_000, 3_140_000, true],
    ["sAID without a supply", "said-gaib", { sourceTvlUsd: 13_880_000 }, undefined, undefined, null, false],
  ] as const)("sizes a coin that earns its own yield by its whole supply: %s", async (_label, id, source, supply, prevWeek, expected, outflow) => {
    const yieldSource = resolvedYield({ sourceKey: "holder", yieldType: "nav-appreciation", ...source });
    const { evaluatedSources: [row] } = await evaluate({
      resolved: [{ id, symbol: id, yield: yieldSource }],
      prevTvlBySource: new Map([[buildHistoryKey(id, "holder"), 400_000_000]]),
      stablecoinSupplyById: new Map(supply == null ? [] : [[id, supply]]),
      stablecoinPrevWeekSupplyById: new Map(prevWeek == null ? [] : [[id, prevWeek]]),
    });
    expect(row).toMatchObject({ sourceTvlUsd: expected, sourceTvlBasis: "coin-supply", sourceDepthRatio: expected && 1 });
    expect(row?.warnings.includes("tvl-outflow")).toBe(outflow);
  });

  it.each([
    ["a lending pool", "usdc-circle", { yieldType: "lending-opportunity" }],
    ["a stability pool", "lusd-liquity", {}],
    ["a price-derived proxy", "jaaa-janus-henderson-anemoy", { dataSource: "price-derived", sourceTvlUsd: null }],
    ["the staked yBOLD rate", "ybold-yearn", { sourceKey: OPTIONAL_YIELD_SOURCES.ybold.sourceKey }],
    ["the HBD savings rate", "hbd-hive", { sourceKey: OPTIONAL_YIELD_SOURCES.hbd.sourceKey, sourceTvlUsd: null }],
  ] as const)("keeps the venue's own size for %s", async (_label, id, source) => {
    const yieldSource = resolvedYield(source);
    const { evaluatedSources: [row] } = await evaluate({
      resolved: [{ id, symbol: id, yield: yieldSource }], stablecoinSupplyById: new Map([[id, 90_000_000]]),
    });
    expect(row?.sourceTvlUsd).toBe(yieldSource.sourceTvlUsd);
    expect(row?.sourceTvlBasis).toBeUndefined();
  });

  it("records a transiently missing previous winner instead of a switch", async () => {
    const result = await evaluate({
      startSec,
      resolved: [defillamaYield("now", 5)],
      prevBestSourceKeyByCoin: new Map([["coin-a", "defillama:coin-a:gone"]]),
      sourceSwitchCount30dByCoin: new Map([["coin-a", 4]]),
    });

    expect(result.sourceSwitches).toBe(0);
    const [source] = result.evaluatedSources;
    expect(source).toMatchObject({
      sourceKey: "defillama:coin-a:now",
      sourceSwitchCount30d: 4,
      anomalies: expect.arrayContaining(["previous-source-transiently-missing"]),
      // The unpublished gap is not charged, so the penalty keeps the true 4-switch term.
      sourceRiskPenalty: 1.5,
    });
  });

  it("keeps the incumbent when the churn penalty has already saturated (B3 ratchet)", async () => {
    for (const prior of [0, 3]) {
      const result = await evaluate({
        startSec,
        resolved: [
          ...([["0xa", 5], ["0xb", 5.02]] as const).map(([pool, currentApy]) =>
            coinYield({ sourceKey: `protocol-api:venue:ethereum:${pool}`, dataSource: "protocol-api", currentApy })),
        ],
        prevBestSourceKeyByCoin: new Map([["coin-a", "protocol-api:venue:ethereum:0xa"]]),
        sourceSwitchCount30dByCoin: new Map([["coin-a", prior]]),
      });

      const label = `prior ${prior}`;
      expect(result.bestSourceKeyByCoin.get("coin-a"), label).toBe("protocol-api:venue:ethereum:0xa");
      const incumbent = result.evaluatedSources.find((source) => source.sourceKey.endsWith("0xa"));
      const challenger = result.evaluatedSources.find((source) => source.sourceKey.endsWith("0xb"));
      expect(incumbent?.sourceSwitchCount30d, label).toBe(prior);
      expect(challenger?.sourceSwitchCount30d, label).toBeNull();
      expect(incumbent?.sourceRiskPenalty, label).toBeCloseTo(1.2 + Math.min(0.3, prior * 0.1), 6);
      // B42: the alternate drops the switch term it publishes no count for, so the
      // published alternate utility is not the arbitration utility.
      expect(challenger?.sourceRiskPenalty, label).toBeCloseTo(1.2, 6);
    }
  });

  it("breaks exact arbitration ties deterministically and antisymmetrically", async () => {
    const run = async (keys: [string, string]) =>
      await evaluate({
        resolved: keys.map((sourceKey) => (coinYield({ sourceKey, currentApy: 5, sourceTvlUsd: 1_000_000 }))),
      });

    const forward = await run(["defillama:coin-a:alpha", "defillama:coin-a:beta"]);
    const reversed = await run(["defillama:coin-a:beta", "defillama:coin-a:alpha"]);
    expect(forward.bestSourceKeyByCoin.get("coin-a")).toBe("defillama:coin-a:alpha");
    expect(reversed.bestSourceKeyByCoin.get("coin-a")).toBe("defillama:coin-a:alpha");

    const [alpha, beta] = forward.evaluatedSources;
    expect(compareCandidates(alpha!, beta!)).toBe(-compareCandidates(beta!, alpha!));
    expect(compareCandidates(alpha!, beta!)).toBeLessThan(0);
  });

  it("does not re-base non-USD rows on a degraded or stale USD reference", async () => {
    const run = async (usd: ParsedYieldBenchmarkMeta) =>
      (await evaluate({
        startSec,
        resolved: [eurcYield(startSec)],
        riskFreeRates: {
          ...baseEvaluationInput().riskFreeRates,
          USD: usd,
          EUR: eurBenchmark(),
        },
        safetyScores: new Map([["eurc-circle", { score: 80, grade: "B+" }]]),
        sourceHistory: sourceHistoryFor("defillama:eurc-circle:main", startSec, 9, 5, "eurc-circle"),
      })).evaluatedSources[0];

    const healthy = await run(usdBenchmark());
    expect(healthy).toMatchObject({
      benchmarkKey: "EUR",
      benchmarkFreshness: "healthy",
      usdBenchmarkRate: 4.2,
    });
    expect(healthy?.scoreQualification).not.toBe("NR");

    const degraded = await run(usdBenchmark({ isFallback: true, fallbackMode: "retained" }));
    expect(degraded).toMatchObject({
      benchmarkFreshness: "healthy",
      scoreQualification: "estimated",
      usdBenchmarkRate: null,
      hurdleRebase: 0,
    });
    expect(degraded?.warnings).toContain("reference-benchmark-degraded");
    expect(degraded?.pharosYieldScore).not.toBeNull();
    expect(degraded?.pharosYieldScore ?? 0).toBeLessThan(healthy?.pharosYieldScore ?? 0);

    const stale = await run(usdBenchmark({ ageSeconds: 49 * 60 * 60 }));
    expect(stale).toMatchObject({
      scoreQualification: "NR",
      pharosYieldScore: null,
      pysNullReason: "benchmark-stale",
      usdBenchmarkRate: null,
      hurdleRebase: 0,
    });
    expect(stale?.warnings).toContain("reference-benchmark-degraded");
  });

  it("gates on the benchmark's own observation age, not just the fetch age (A2)", async () => {
    const nineDaysAgo = new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10);
    // A fresh fetch carrying a nine-day-old observation is a rewound upstream:
    // the fetch-age TTL alone would stamp it as current market data.
    const rewoundUsd = usdBenchmark({ recordDate: nineDaysAgo });
    const run = async (resolved: EvaluateYieldSourcesInput["resolved"]) =>
      (await evaluate({
        startSec,
        resolved,
        riskFreeRates: { ...baseEvaluationInput().riskFreeRates, USD: rewoundUsd, EUR: eurBenchmark() },
      })).evaluatedSources[0];

    const eurRow = await run([eurcYield(startSec)]);
    // Non-USD rows lose the reference re-base and cannot be scored at all.
    expect(eurRow).toMatchObject({
      benchmarkKey: "EUR",
      benchmarkFreshness: "healthy",
      scoreQualification: "NR",
      pharosYieldScore: null,
      pysNullReason: "benchmark-stale",
      usdBenchmarkRate: null,
      hurdleRebase: 0,
    });
    expect(eurRow?.warnings).toContain("reference-benchmark-degraded");

    const usdRow = await run([defillamaYield("main", 5)]);
    // The row's own benchmark is judged against its own key's record bound.
    expect(usdRow).toMatchObject({
      benchmarkKey: "USD",
      benchmarkFreshness: "stale",
      scoreQualification: "NR",
      pharosYieldScore: null,
      pysNullReason: "benchmark-stale",
    });
    expect(usdRow?.warnings).toContain("benchmark-stale");
  });
});

describe("opportunity-level risk (yield v8.32)", () => {
  const startSec = 1776729600;

  function lendingOpportunity(venue: string, project: string, overrides: Partial<ResolvedYield> = {}) {
    return coinYield({ sourceKey: `defillama:coin-a:${venue}`, project, yieldType: "lending-opportunity", ...overrides });
  }

  it("scores a reviewed blue-chip lending opportunity at the underlying safety", async () => {
    const [source] = (await evaluate({
      startSec,
      resolved: [lendingOpportunity("aave", "aave-v3")],
      sourceHistory: sourceHistoryFor("defillama:coin-a:aave", startSec),
    })).evaluatedSources;

    // A1: `fallback-usd` selection is a per-row methodology decision (coin-a has
    // no native benchmark feed), not a degraded feed, so the fresh USD benchmark
    // keeps `benchmarkFreshness` healthy and the row is no longer capped at
    // `estimated`: with safety observed and the opportunity evidence complete it
    // now qualifies as `rated`.
    expect(source).toMatchObject({
      benchmarkSelectionMode: "fallback-usd",
      benchmarkFreshness: "healthy",
      safetyScore: 80,
      safetyProvenance: "opportunity-safety",
      scoreQualification: "rated",
      pysNullReason: null,
    });
    expect(source?.pharosYieldScore).toBeGreaterThan(0);
    expect(source?.sourceRisk?.opportunityRisk).toEqual({
      opportunityClass: "lending",
      underlyingSafetyScore: 80,
      opportunitySafetyScore: 80,
      opportunitySafetyPenalty: 0,
      venueReviewed: true,
      missingCriticalEvidence: [],
    });
  });

  it("deducts opportunity safety for a reviewed higher-risk venue without touching the underlying input", async () => {
    const [source] = (await evaluate({
      resolved: [lendingOpportunity("clearpool", "clearpool")],
    })).evaluatedSources;

    expect(source?.safetyProvenance).toBe("opportunity-safety");
    expect(source?.safetyScore).toBeLessThan(80);
    expect(source?.sourceRisk?.opportunityRisk).toMatchObject({
      opportunityClass: "lending",
      underlyingSafetyScore: 80,
      venueReviewed: true,
      missingCriticalEvidence: [],
    });
    expect(source?.sourceRisk?.opportunityRisk?.opportunitySafetyScore).toBe(source?.safetyScore);
  });

  it.each([
    ["venue-review", lendingOpportunity("obscure", "obscure-unreviewed-venue"), { opportunitySafetyScore: null, venueReviewed: false }],
    ["market-size", lendingOpportunity("aave", "aave-v3", { sourceTvlUsd: null }), {}],
  ])("keeps an opportunity without %s published as NR", async (missing, opportunity, opportunityRisk) => {
    const [source] = (await evaluate({ resolved: [opportunity] })).evaluatedSources;
    expect(source).toMatchObject({
      safetyScore: 80, safetyProvenance: "cached-publish", scoreQualification: "NR",
      pysNullReason: "opportunity-evidence-missing", rejected: false, pharosYieldScore: null,
    });
    expect(source?.warnings).toContain("opportunity-evidence-missing");
    expect(source?.sourceRisk?.opportunityRisk).toMatchObject({ ...opportunityRisk, missingCriticalEvidence: [missing] });
  });

  it("leaves holder yield untouched by opportunity evidence requirements", async () => {
    const [source] = (await evaluate({
      startSec,
      resolved: [defillamaYield("holder", 5, { project: "obscure-unreviewed-venue", yieldType: "lending-vault" })],
      sourceHistory: sourceHistoryFor("defillama:coin-a:holder", startSec),
    })).evaluatedSources;

    expect(source?.pharosYieldScore).toBeGreaterThan(0);
    expect(source?.safetyProvenance).toBe("cached-publish");
    expect(source?.sourceRisk?.opportunityRisk).toBeUndefined();
  });

  it("publishes the opportunity contract for Royco Dawn tranches from the bespoke tranche model", async () => {
    const [source] = (await evaluate({
      resolved: [coinA(resolvedYield({
        sourceKey: "royco-dawn:ethereum:0xmarket:junior",
        dataSource: "protocol-api",
        yieldType: "structured-tranche",
        sourceRisk: {
          trancheSide: "junior",
          venueProtocol: "royco-dawn",
          // Venue review is the weighted score; the tier is derived from it
          // (yield v8.33), so a reviewed venue must publish the weighted value.
          venueRiskTier: "medium",
          venueRiskWeighted: 3,
          marketStatus: "normal",
          marketTvlUsd: 2_000_000,
        },
      }))],
    })).evaluatedSources;

    expect(source?.safetyProvenance).toBe("opportunity-safety");
    expect(source?.safetyScore).toBeLessThan(80);
    expect(source?.sourceRisk?.trancheSafetyScore).toBe(source?.safetyScore);
    expect(source?.sourceRisk?.opportunityRisk).toMatchObject({
      opportunityClass: "structured-tranche",
      underlyingSafetyScore: 80,
      opportunitySafetyScore: source?.safetyScore,
      opportunitySafetyPenalty: source?.sourceRisk?.trancheSafetyPenalty,
      venueReviewed: true,
      missingCriticalEvidence: [],
    });
  });

  it.each([null, undefined])("retains Royco APY but withholds PYS when market status is %s", async (marketStatus) => {
    const sourceKey = "royco-dawn:ethereum:0xmarket:junior";
    const [source] = (await evaluate({
      startSec,
      resolved: [coinYield({
      sourceKey, currentApy: 9, apyBase: 9, sourceObservedAt: startSec,
      dataSource: "protocol-api", yieldType: "structured-tranche",
      sourceRisk: {
        trancheSide: "junior", venueProtocol: "royco-dawn",
        venueRiskWeighted: 3, marketStatus, marketTvlUsd: 2_000_000,
      },
      })],
      sourceHistory: sourceHistoryFor(sourceKey, startSec),
    })).evaluatedSources;
    expect(source).toMatchObject({
      currentApy: 9, scoreQualification: "NR", rejected: false,
      pharosYieldScore: null, pysNullReason: "opportunity-evidence-missing",
    });
    expect(source?.sourceRisk?.opportunityRisk).toMatchObject({
      opportunitySafetyScore: null, missingCriticalEvidence: ["market-status"],
    });
    expect(source?.warnings).toContain("opportunity-evidence-missing");
  });
});

describe("source eligibility and unavailable score inputs", () => {
  it.each(["stale", "unknown", "fresh"] as const)("only an eligible canonical source vetoes divergent discovery (%s)", async (freshness) => {
    const input = baseEvaluationInput();
    const canonicalKey = "canonical";
    const discoveredKey = "discovered";
    const result = await evaluate({
      resolved: [
        coinYield({ sourceKey: canonicalKey, sourceObservedAt: freshness === "unknown" ? null : input.startSec - (freshness === "stale" ? 86400 : 0) }),
        coinYield({ sourceKey: discoveredKey, dataSource: "defillama-auto", yieldType: "lending-opportunity", project: "aave-v3", currentApy: 12 }),
      ],
    });
    const discovered = result.evaluatedSources.find((row) => row.sourceKey === discoveredKey);
    expect(discovered?.rejected).toBe(freshness === "fresh");
    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe(freshness === "fresh" ? canonicalKey : discoveredKey);
    expect(discovered?.anomalies.includes("diverges-from-canonical")).toBe(freshness === "fresh");
  });

  it("scores the same two-decimal stability published for read-time scoring", async () => {
    const startSec = 1776729600;
    const sourceKey = "defillama:coin-a:base";
    const result = await evaluate({
      resolved: [coinYield({ currentApy: 5 })],
      sourceHistory: sourceHistoryFor(sourceKey, startSec, 1, 4),
    });
    const row = result.evaluatedSources[0];
    expect(row.yieldStability).toBe(0.89);
    expect(row.apyVarianceScore).toBeCloseTo(0.11, 12);
    expect(row.apyVarianceScore).toBe(yieldStabilityToApyVarianceScore(row.yieldStability));
    expect(row.pharosYieldScore).toBe(computePYS({
      apy30d: row.apy30d,
      safetyScore: row.safetyScore,
      apyVarianceScore: yieldStabilityToApyVarianceScore(row.yieldStability),
      benchmarkRate: row.benchmarkRate,
      benchmarkCurrency: row.benchmarkCurrency,
      usdBenchmarkRate: row.usdBenchmarkRate,
      sourceRiskPenalty: row.sourceRiskPenalty,
      scalingFactor: 8,
    }));
  });

  it("keeps a source without measured variance published but unscored", async () => {
    const result = await evaluate({
      resolved: [coinYield({})],
    });
    expect(result.evaluatedSources[0]).toMatchObject({
      rejected: false,
      yieldStability: null,
      apyVarianceScore: null,
      pharosYieldScore: null,
      pysNullReason: "missing-inputs",
    });
    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe("defillama:coin-a:base");
  });
});

// Legacy carry-forward decides whether a switched row inherits or empties its
// loaded 30-day window, so the acceptance and semantic rejection guards stay
// pinned here.
const HISTORY_COIN_ID = "test-coin";
const HISTORY_CURRENT_SOURCE_KEY = "defillama:new-source";
const HISTORY_CURRENT_DATA_SOURCE = "defillama";
const HISTORY_START_SEC = 1_774_000_000;

function historyLegacyRow(
  recordedAt: number,
  overrides: Partial<YieldHistorySnapshotRow> = {},
): YieldHistorySnapshotRow {
  return {
    stablecoin_id: HISTORY_COIN_ID,
    source_key: "legacy-best",
    recorded_at: recordedAt,
    is_best: 1,
    apy: 4.6,
    apy_base: null,
    source_tvl_usd: 1_000_000,
    data_source: HISTORY_CURRENT_DATA_SOURCE,
    yield_source: "Legacy Source",
    yield_type: "lending-vault",
    exchange_rate: null,
    ...overrides,
  };
}

function pickLegacyHistory(params: {
  legacyRows?: YieldHistorySnapshotRow[];
  resolvedCount?: number;
  dataSource?: string;
} = {}) {
  return pickHistoryRowsForSource(
    HISTORY_COIN_ID,
    HISTORY_CURRENT_SOURCE_KEY,
    params.dataSource ?? HISTORY_CURRENT_DATA_SOURCE,
    new Map(),
    new Map(),
    new Map(),
    params.legacyRows ? new Map([[HISTORY_COIN_ID, params.legacyRows]]) : new Map(),
    params.resolvedCount == null ? new Map() : new Map([[HISTORY_COIN_ID, params.resolvedCount]]),
  );
}

describe("pickHistoryRowsForSource legacy carry-forward", () => {
  it("requires keyed history even for a sole linked Morpho net quote", () => {
    const { stablecoinId, sourceKey } = MORPHO_NET_YIELD_SOURCES.gtusdcMorpho;
    const id = "usdc-circle";
    const legacy = historyLegacyRow(HISTORY_START_SEC - DAY_SECONDS, { stablecoin_id: id, data_source: "protocol-api" });
    expect(pickHistoryRowsForSource(id, `linked-variant:${stablecoinId}:${sourceKey}`, "protocol-api",
      new Map(), new Map(), new Map(), new Map([[id, [legacy]]]), new Map([[id, 1]])))
      .toEqual({ rows: [], usedLegacyHistory: false });
  });

  it("carries same-family legacy history into a switched row", () => {
    const fresh = historyLegacyRow(HISTORY_START_SEC - 2 * DAY_SECONDS);

    const result = pickLegacyHistory({ legacyRows: [fresh] });

    expect(result).toEqual({ rows: [fresh], usedLegacyHistory: true });
  });

  it.each([
    ["more than one candidate resolved for the coin", [{}], 2],
    ["it belongs to another data-source family", [{ data_source: "onchain" }], 1],
    ["its rows mix data-source families", [{}, { data_source: "onchain" }], 1],
  ])("rejects legacy history when %s", (_case, rows, resolvedCount) => {
    const legacyRows = rows.map((row, index) => historyLegacyRow(HISTORY_START_SEC - (index + 1) * DAY_SECONDS, row));
    expect(pickLegacyHistory({ legacyRows, resolvedCount })).toEqual({ rows: [], usedLegacyHistory: false });
  });

  it("prefers keyed source history over the legacy window", () => {
    const keyed = historyLegacyRow(HISTORY_START_SEC - DAY_SECONDS, { source_key: HISTORY_CURRENT_SOURCE_KEY, apy: 5.1 });
    const result = pickHistoryRowsForSource(
      HISTORY_COIN_ID,
      HISTORY_CURRENT_SOURCE_KEY,
      HISTORY_CURRENT_DATA_SOURCE,
      new Map([[buildHistoryKey(HISTORY_COIN_ID, HISTORY_CURRENT_SOURCE_KEY), [keyed]]]),
      new Map(),
      new Map(),
      new Map([[HISTORY_COIN_ID, [historyLegacyRow(HISTORY_START_SEC - DAY_SECONDS, { apy: 4.2 })]]]),
      new Map(),
    );

    expect(result).toEqual({ rows: [keyed], usedLegacyHistory: false });
  });
});

describe("current anchor-only resolution", () => {
  it.each(["onchain", "protocol-api"] as const)("excludes %s re-anchor seeds before statistics and arbitration", async (dataSource) => {
    const input = baseEvaluationInput();
    const sourceKey = `${dataSource}:coin-a:nav`;
    const seed = coinYield({
    observationKind: "anchor-only", dataSource, sourceKey,
    currentApy: 0, apyBase: null, exchangeRate: 1.1,
    });
    input.resolved = [seed];
    input.sourceHistory.set(buildHistoryKey("coin-a", sourceKey), [
      { ...historyLegacyRow(input.startSec - DAY_SECONDS), stablecoin_id: "coin-a", source_key: sourceKey, apy: 6 },
    ]);
    const anchorOnly = await evaluateYieldSourcesCooperative(input, PACED);
    expect(anchorOnly.evaluatedSources).toEqual([]);
    expect(anchorOnly.bestSourceKeyByCoin.size).toBe(0);
    expect(anchorOnly.medianApy).toBeNull();
    expect(anchorOnly.rowsRejected).toBe(0);

    const measured = coinYield({ currentApy: 4, apyBase: 4 });
    input.resolved = [seed, measured];
    const withAlternative = await evaluateYieldSourcesCooperative(input, PACED);
    expect(withAlternative.evaluatedSources).toHaveLength(1);
    expect(withAlternative.bestSourceKeyByCoin.get("coin-a")).toBe(measured.yield.sourceKey);
    expect(withAlternative.evaluatedSources[0]).toMatchObject({ currentApy: 4, apy7d: 4, apy30d: 4 });
  });

  it.each([0, -2])("keeps a genuinely measured %s%% return after an anchor-only observation", async (apy) => {
    const input = baseEvaluationInput();
    const sourceKey = "onchain:coin-a";
    input.resolved = [coinA(resolvedYield({
    sourceKey, dataSource: "onchain", currentApy: apy, apyBase: apy, exchangeRate: (1 + apy / 100) ** (7 / 365.25),
    }))];
    input.sourceHistory.set(buildHistoryKey("coin-a", sourceKey), [{
      ...historyLegacyRow(input.startSec - 7 * DAY_SECONDS), stablecoin_id: "coin-a", source_key: sourceKey,
      data_source: "onchain", apy: 0, apy_base: null, exchange_rate: 1,
    }]);
    const result = await evaluateYieldSourcesCooperative(input, PACED);
    expect(result.evaluatedSources[0]).toMatchObject({ currentApy: apy, apy7d: apy, apy30d: expect.closeTo(apy, 10) });
    expect(result.bestSourceKeyByCoin.get("coin-a")).toBe(sourceKey);
  });
});

function makeRiskSource(overrides: Partial<EvaluatedYieldSource> = {}): EvaluatedYieldSource {
  return {
    sourceKey: "aave-v3-onchain:ethereum:0xasset",
    dataSource: "onchain",
    yieldType: "lending-vault",
    currentApy: 5,
    apyReward: null,
    sourceRisk: null,
    sourceRiskPenalty: 1,
    sourceDepthRatio: null,
    observationCount30d: null,
    sourceSwitchCount30d: null,
    venueProtocol: null,
    venueChain: null,
    ...overrides,
  } as EvaluatedYieldSource;
}

function bestSourceRisk(overrides: Partial<EvaluatedYieldSource> = {}) {
  const source = makeRiskSource(overrides);
  return buildYieldSourceRisk({ source, provenance: { sourceAgeSeconds: 300 }, isBest: true });
}

describe("yield source-risk registry", () => {
  it("publishes the reviewed venue tier on built source-risk evidence", () => {
    const sourceRisk = bestSourceRisk();

    expect(sourceRisk).toMatchObject({
      sourceRiskPenalty: 1,
      venueProtocol: "aave-v3",
      venueChain: "ethereum",
      venueRiskTier: "low",
      venueRiskScores: { audits: 1, centralization: 2, fundsManagement: 1, liquidity: 1, operational: 1 },
    });
    expect(sourceRisk.venueRiskWeighted).toBeCloseTo(1.3, 5);
  });

  it("treats fixed-yield Pendle rows as lending-market opportunities with reviewed venue risk", () => {
    const sourceRisk = bestSourceRisk({
      sourceKey: "protocol-api:pendle:ethereum:0xpool",
      dataSource: "protocol-api",
      yieldType: "fixed-yield",
    });

    expect(sourceRisk).toMatchObject({
      deploymentPlace: "lending-market",
      venueProtocol: "pendle",
      venueChain: "ethereum",
      venueRiskTier: "low",
    });
  });

  it("normalizes sourceRiskScore from the resolved sourceRiskPenalty", () => {
    const neutralSource = bestSourceRisk({ sourceRiskPenalty: 1 });
    expect(neutralSource.sourceRiskScore).toBe(0);

    const elevatedSource = bestSourceRisk({ sourceRiskPenalty: 1.75 });
    expect(elevatedSource.sourceRiskScore).toBe(50);

    const maxedSource = bestSourceRisk({ sourceRiskPenalty: 2.5 });
    expect(maxedSource.sourceRiskScore).toBe(100);
  });

  it("emits rewardShare 0 for a base-only payload and never a stored value (A9)", () => {
    const baseOnly = bestSourceRisk({ apyBase: 5, apyReward: null, currentApy: 5 });
    expect(baseOnly.rewardShare).toBe(0);

    // The same row on a previous publication stored a reward-heavy share. The
    // payload proves reward = 0, so the stored value must not be republished —
    // it would price a reward driver the row does not pay.
    const withStoredShare = bestSourceRisk({
      apyBase: 5,
      apyReward: null,
      currentApy: 5,
      sourceRisk: { rewardShare: 0.83 } as EvaluatedYieldSource["sourceRisk"],
    });
    expect(withStoredShare.rewardShare).toBe(0);

    // A genuine split still resolves to the derived share.
    const rewardHeavy = bestSourceRisk({ apyBase: 1, apyReward: 4, currentApy: 5 });
    expect(rewardHeavy.rewardShare).toBeCloseTo(0.8, 5);

    // No split and no base-only proof stays unknown rather than defaulting to 0.
    const unknownSplit = bestSourceRisk({ apyBase: 3, apyReward: null, currentApy: 5 });
    expect(unknownSplit.rewardShare).toBeNull();
  });

  it("omits investabilityFlags when no producer reported them (R1)", () => {
    const plainDefillama = bestSourceRisk({ sourceKey: "defillama:pool-1", dataSource: "defillama", yieldType: "lending-vault" });
    expect(plainDefillama.investabilityFlags).toBeUndefined();

    const onchainWithoutFlags = bestSourceRisk({
      sourceRisk: { venueProtocol: "aave-v3", venueChain: "ethereum" },
    });
    expect(onchainWithoutFlags.investabilityFlags).toBeUndefined();

    const reportedFlags = ["listing-verified", "senior-protected-by-junior-coverage"];
    const withFlags = bestSourceRisk({
      sourceKey: "protocol-api:royco-dawn:ethereum:0xmarket",
      dataSource: "protocol-api",
      yieldType: "structured-tranche",
      sourceRisk: { venueProtocol: "royco-dawn", investabilityFlags: reportedFlags },
    });
    expect(withFlags.investabilityFlags).toEqual(reportedFlags);
  });

  it("resolves the wrapper venue of tracked variant children (A8)", () => {
    const resolved = bestSourceRisk({ id: "susds-sky", sourceKey: "onchain:susds-sky", dataSource: "onchain" });
    expect(resolved.venueProtocol).toBe("spark-savings");
    expect(resolved.venueRiskTier).toBe("low");

    // Wrapper tiers follow their independent venue reviews.
    for (const [id, venue, tier] of [
      ["susde-ethena", "ethena", "medium"],
      ["sfrxusd-frax", "frax", "medium"],
      ["wsrusd-reservoir", "reservoir-protocol", "medium"],
    ] as const) {
      const sourceRisk = bestSourceRisk({ id, sourceKey: `onchain:${id}`, dataSource: "onchain" });
      expect(sourceRisk.venueProtocol, id).toBe(venue);
      expect(sourceRisk.venueRiskTier, id).toBe(tier);
    }
  });

  it("resolves a parent override before the child-id map for projected wrapper rows (A8)", () => {
    const projected = bestSourceRisk({
      id: "usds-sky",
      sourceKey: "linked-variant:susds-sky:onchain:susds-sky",
      dataSource: "onchain",
      venueProtocol: "spark-savings",
    });
    expect(projected.venueProtocol).toBe("spark-savings");
    expect(projected.venueRiskTier).toBe("low");
  });
});

describe("computeYieldCandidateStatistics", () => {
  const startSec = 1776729600;
  const row = (daysAgo: number, apy: number, rate: number, source_key = "onchain:a") => historyLegacyRow(
    startSec - daysAgo * DAY_SECONDS, { source_key, data_source: "onchain", apy, exchange_rate: rate });
  const rows = [row(20, 6, 1.01), row(31, 0, 2), row(29, 0, 1), row(29.5, 9, 0.5, "b"), row(3, 8, 1.03)];
  const onchain = resolvedYield({ dataSource: "onchain", sourceKey: "onchain:a", exchangeRate: 0.99, currentApy: 0 });

  it("on-chain apy30d uses the oldest own rate; warnings keep the sample mean", async () => {
    const input = baseEvaluationInput({ resolved: [coinA(onchain)] });
    input.sourceHistory.set(buildHistoryKey("coin-a", "onchain:a"), rows);
    const { evaluatedSources: [source] } = await evaluateYieldSourcesCooperative(input);
    expect(source.apy30d).toBe(computeApyFromRate(0.99, 1, 29));
    expect(source).toMatchObject({ apy30dSampleMean: 5.75, apy30dAnchorObservedAt: startSec - 29 * DAY_SECONDS,
      anomalies: expect.arrayContaining(["source-zero-vs-history"]), warnings: expect.arrayContaining(["zero-yield"]) });
    expect(source.stdDev30d).toBeCloseTo(Math.sqrt((3.25 ** 2 + 0.25 ** 2 + 2.25 ** 2 + 5.75 ** 2) / 4), 10);
  });

  it("publishes the last 7 days as apy7d where the current APY already is that return", () => {
    // thBILL on 2026-12-22: 1.81% over the last 7 days; its 7-day samples averaged 39.18%.
    const thbill = { ...onchain, currentApy: 1.81 };
    for (const [y, expected] of [
      [thbill, 1.81],
      [{ ...thbill, dataSource: "protocol-api", sourceKey: "linked-variant:ybold-yearn:protocol-api:yearn:ybold" }, 1.81],
      [{ ...thbill, apyReward: 1 }, 39.18],
      [{ ...thbill, exchangeRate: null }, 39.18],
    ] as const) {
      expect(computeYieldCandidateStatistics(y, [row(6, 40, 1), row(1, 75.73, 1)], false, startSec, startSec - 7 * DAY_SECONDS, "fresh").apy7d)
        .toBeCloseTo(expected, 8);
    }
  });

  it.each([
    ["a young anchor", onchain, [row(6, 6, 1)], false],
    ["legacy history", onchain, rows, true],
    ["another lane", { ...onchain, dataSource: "defillama" as const }, rows, false],
    ["a reward leg", { ...onchain, apyReward: 1 }, rows, false],
    ["an out-of-bound result", { ...onchain, exchangeRate: 5 }, rows, false],
  ])("keeps the sample mean with %s", (_name, y, history, legacy) => {
    const result = computeYieldCandidateStatistics(y, history, legacy, startSec, startSec - 7 * DAY_SECONDS, "fresh");
    expect(result.apy30d).toBe(result.apy30dSampleMean);
    expect(result.apy30dAnchorObservedAt).toBeNull();
  });
});

describe("computeTvlWeightedMedianApy", () => {
  const row = (apy_30d: number, source_tvl_usd: number | null) => ({ apy_30d, source_tvl_usd });
  it.each([
    ["returns null for empty input", [], null],
    ["returns null when all rows have null TVL", [row(5, null), row(3, null)], null],
    ["returns null when all rows have zero TVL", [row(5, 0)], null],
    ["returns the APY of a single valid row", [row(5, 1_000_000)], 5],
    ["returns TVL-weighted median, not simple median", [row(10, 100_000), row(3, 10_000_000)], 3],
    ["filters out rows with zero or negative APY", [row(0, 100_000_000), row(5, 1_000_000)], 5],
    ["picks median from sorted valid rows for balanced TVL", [row(2, 1_000_000), row(5, 1_000_000), row(8, 1_000_000)], 5],
  ])("%s", (_name, rows, expected) => {
    expect(computeTvlWeightedMedianApy(rows)).toBe(expected);
  });
});
