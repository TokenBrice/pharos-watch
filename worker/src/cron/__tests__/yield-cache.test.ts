import { describe, it, expect } from "vitest";
import {
  parseRiskFreeRateCache,
  parseRiskFreeRatesCache,
  buildRiskFreeRateCachePayload,
  buildRiskFreeRatesCachePayload,
  serializeRiskFreeRateCache,
  buildYieldSupplementalFamilyCache,
  parseYieldSupplementalSourcesCache,
  getDefaultDeterministicOnChainHealthState,
  parseDeterministicOnChainHealthState,
  type DeterministicOnChainHealthState,
} from "../yield-sync/cache";
import {
  buildDlStablecoinPoolsCache,
  createYieldRelevantDlPoolPredicate,
  parseDlStablecoinPoolsCache,
} from "../../lib/dl-yield-pools-cache";
import { buildNextDeterministicOnChainHealthState as nextHealthState } from "../yield-sync/state";
import { resolvedYield } from "./yield-evaluation.test-support";
import { makeDlYieldPool } from "./yield-resolve.test-support";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../../lib/yield-config/yield-config-explicit-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { getSupplementalFamilyStaleThresholdSec } from "../../lib/yield-config/family-registry";

describe("parseRiskFreeRateCache", () => {
  const nowSec = 1710500000;

  it("parses a valid structured payload", () => {
    const payload = serializeRiskFreeRateCache(
      buildRiskFreeRateCachePayload({ rate: 4.25, source: "fred", recordDate: "2026-03-14", fetchedAt: nowSec - 3600 }),
    );
    const result = parseRiskFreeRateCache(payload, nowSec - 7200, nowSec);
    expect(result).toMatchObject({ rate: 4.25, source: "fred", ageSeconds: 3600, lastMarketRate: 4.25, lastMarketSource: "fred" });
  });

  it("does not turn a future fetchedAt into age zero", () => {
    const payload = serializeRiskFreeRateCache(
      buildRiskFreeRateCachePayload({ rate: 4.25, source: "fred", fetchedAt: nowSec + 86400 }),
    );
    expect(parseRiskFreeRateCache(payload, nowSec, nowSec)?.ageSeconds).toBe(-86400);
  });

  it("returns null for malformed JSON or an empty string", () => {
    expect(parseRiskFreeRateCache("{bad json", nowSec, nowSec)).toBeNull();
    expect(parseRiskFreeRateCache("", nowSec, nowSec)).toBeNull();
  });

  it("falls back to legacy scalar format", () => {
    expect(parseRiskFreeRateCache("3.75", nowSec - 86400, nowSec)).toMatchObject({ rate: 3.75, source: "legacy-scalar" });
  });

  it("accepts negative rates for non-USD benchmark support", () => {
    expect(parseRiskFreeRateCache("-1.5", nowSec, nowSec, { key: "CHF" })).toMatchObject({ rate: -1.5, key: "CHF" });
  });
});

describe("parseRiskFreeRatesCache", () => {
  const nowSec = 1710500000;

  it("parses bundled benchmark records without reserializing nested payloads", () => {
    const raw = JSON.stringify(buildRiskFreeRatesCachePayload({
      USD: buildRiskFreeRateCachePayload({
        key: "USD",
        rate: 4.25,
        source: "fred",
        recordDate: "2026-03-14",
        fetchedAt: nowSec - 3600,
      }),
      USD_EFFR: null,
      EUR: buildRiskFreeRateCachePayload({
        key: "EUR",
        rate: 2.5,
        source: "ecb",
        recordDate: "2026-03-14",
        fetchedAt: nowSec - 7200,
      }),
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
    }));

    const result = parseRiskFreeRatesCache(raw, nowSec - 10_000, nowSec);

    expect(result?.USD.rate).toBe(4.25);
    expect(result?.USD.source).toBe("fred");
    expect(result?.EUR?.rate).toBe(2.5);
    expect(result?.EUR?.key).toBe("EUR");
    expect(result?.EUR?.source).toBe("ecb");
  });

  it("keeps legacy scalar behavior for unusual bundled scalar values", () => {
    const raw = JSON.stringify({
      version: 1,
      benchmarks: {
        USD: 3.75,
        EUR: "2.5",
      },
    });

    const result = parseRiskFreeRatesCache(raw, nowSec - 86400, nowSec);

    expect(result?.USD.rate).toBe(3.75);
    expect(result?.USD.source).toBe("legacy-scalar");
    expect(result?.EUR).toBeNull();
  });
});

describe("parseDlStablecoinPoolsCache", () => {
  const nowSec = 1710500000;
  const steak = YIELD_POOL_MAP["steakusdg-steakhouse"]!;

  it("parses structured payload with data array", () => {
    const pools = [makeDlYieldPool({ pool: "abc", project: "sdai", tvlUsd: 1e8 })];
    const raw = buildDlStablecoinPoolsCache(pools, nowSec - 1800);
    const result = parseDlStablecoinPoolsCache(raw, nowSec);
    expect(result?.pools).toHaveLength(1);
    expect(result?.meta.ageSeconds).toBe(1800);
  });

  it("returns null for legacy arrays and malformed or non-object JSON", () => {
    expect(parseDlStablecoinPoolsCache(JSON.stringify([makeDlYieldPool({ pool: "abc", project: "sdai", tvlUsd: 1e8 })]), nowSec)).toBeNull();
    expect(parseDlStablecoinPoolsCache("{bad", nowSec)).toBeNull();
    expect(parseDlStablecoinPoolsCache('"just a string"', nowSec)).toBeNull();
  });

  it("drops malformed cached DL rows while keeping valid rows", () => {
    const valid = makeDlYieldPool({ pool: "valid", apyBase: 4, apyReward: 1 });
    const baseOnly = makeDlYieldPool({ pool: steak.toUpperCase(), apy: 403.8, apyBase: 3.8, apyReward: 400 });
    const parse = (...rows: typeof valid[]) => parseDlStablecoinPoolsCache(
      buildDlStablecoinPoolsCache([makeDlYieldPool({ pool: "bad-apy", apy: NaN }), valid, baseOnly, ...rows], nowSec), nowSec);
    const conflict = parse(...[400, null].map(apyBase => makeDlYieldPool({ pool: steak, apy: 7, apyBase })));
    expect(conflict).toMatchObject({ pools: [valid], rejectedPoolIds: ["bad-apy", steak], envelopeRejectedCount: 2 });
    const result = parse({ ...baseOnly, pool: steak });
    expect(result?.pools.map(({ pool, apy, apyBase, apyReward }) => [pool, apy, apyBase, apyReward])).toEqual([["valid", 5, 4, 1], [steak, 3.8, 3.8, null]]);
    expect(result?.meta.poolCount).toBe(2);
  });

  it.each([nowSec + 1, null, undefined, "bad"])("rejects structured DL cache payloads with batch clock %s", (updatedAt) => {
    const raw = JSON.stringify({ updatedAt, data: [makeDlYieldPool()] });
    expect(parseDlStablecoinPoolsCache(raw, nowSec)).toBeNull();
  });
});

describe("parseYieldSupplementalSourcesCache", () => {
  const nowSec = 1710500000;

  it("preserves vault evidence while limiting what rollback can admit", () => {
    const maxAge = getSupplementalFamilyStaleThresholdSec("yearnKong");
    for (const [observedAt, rollbackUpdatedAt, rollbackApy] of [
      [null, nowSec, 5],
      [nowSec - 300, nowSec - 300, 5],
      [nowSec - maxAge, nowSec - maxAge, 5],
      [nowSec - 7 * 86400, nowSec, null],
    ] as const) {
      const candidate = { symbol: "USDC", address: null, chain: "ethereum", yield: resolvedYield({
        dataSource: "protocol-api", sourceKey: "protocol-api:yearn:ethereum:usdc",
        sourceFetchedAt: nowSec, sourceObservedAt: observedAt,
      }) };
      const raw = buildYieldSupplementalFamilyCache([candidate], nowSec);
      expect(JSON.parse(raw)).toMatchObject({ version: 1, updatedAt: rollbackUpdatedAt, data: [
        { yield: { currentApy: rollbackApy, sourceObservedAt: observedAt ?? nowSec, sourceObservedAtV2: observedAt } },
      ] });
      expect(parseYieldSupplementalSourcesCache(raw, nowSec, nowSec)).toMatchObject({
        candidates: [candidate], updatedAt: nowSec, ageSeconds: 0, rejectedCount: 0,
      });
    }
  });

  it("keeps the independent USDC vault on rollback when the USDT vault expires", () => {
    const maxAge = getSupplementalFamilyStaleThresholdSec("yearnKong");
    const [usdc, usdt] = [
      { symbol: "USDC", currentApy: 4, sourceObservedAt: null },
      { symbol: "USDT", currentApy: 5, sourceObservedAt: nowSec - maxAge + 1 },
    ].map(({ symbol, ...quote }) => ({
      symbol,
      yield: resolvedYield({
        ...quote, dataSource: "protocol-api", sourceKey: `protocol-api:yearn:ethereum:${symbol.toLowerCase()}`,
        sourceFetchedAt: nowSec,
      }),
    }));
    const raw = buildYieldSupplementalFamilyCache([usdc, usdt], nowSec);
    expect(JSON.parse(raw)).toMatchObject({ updatedAt: nowSec, data: [
      { symbol: "USDC", yield: { currentApy: 4 } },
      { symbol: "USDT", yield: { currentApy: null, currentApyV2: 5 } },
    ] });
    expect(parseYieldSupplementalSourcesCache(raw, nowSec, nowSec + 2)).toMatchObject({
      candidates: [usdc, usdt], ageSeconds: 2, rejectedCount: 0,
    });
  });

  function supplementalYield(sourceKey: string, sourceObservedAt = nowSec, apy = 4.2) {
    return {
      currentApy: apy, apyBase: apy, apyReward: null, sourcePool: null, sourceTvlUsd: null,
      dataSource: "protocol-api" as const, exchangeRate: null, sourceKey,
      sourceObservedAt, comparisonAnchorObservedAt: null,
    };
  }

  it("rejects legacy array format", () => {
    const raw = JSON.stringify([{
      symbol: "sDAI",
      yield: supplementalYield("protocol-api:test:ethereum:0x1"),
    }]);

    expect(parseYieldSupplementalSourcesCache(raw, nowSec, nowSec)).toBeNull();
  });

  it("accepts nullable reward and source TVL fields for otherwise valid supplemental candidates", () => {
    const raw = buildYieldSupplementalFamilyCache([
      {
        symbol: "sDAI",
        chain: "ethereum",
        address: null,
        yield: { ...supplementalYield("protocol-api:test:ethereum:0x1"), yieldSource: "Test Source", yieldType: "lending-opportunity" },
      },
    ], nowSec);

    const result = parseYieldSupplementalSourcesCache(raw, nowSec, nowSec);

    expect(result?.candidates).toHaveLength(1);
  });

  it("drops supplemental candidates with future observations, non-finite APY, or APY above 300%", () => {
    const raw = JSON.stringify({
      version: 1,
      updatedAt: nowSec,
      source: "sync-yield-supplemental",
      sourceCount: 4,
      data: [
        {
          symbol: "sDAI",
          yield: supplementalYield("valid"),
        },
        {
          symbol: "sDAI",
          yield: {
            currentApy: "bad",
            sourceKey: "bad-apy",
          },
        },
        {
          symbol: "sDAI",
          yield: supplementalYield("future", nowSec + 1),
        },
        {
          symbol: "sDAI",
          yield: supplementalYield("over-envelope", nowSec, 5000),
        },
      ],
    });

    const result = parseYieldSupplementalSourcesCache(raw, nowSec, nowSec);

    expect(result?.candidates.map((candidate) => candidate.yield.sourceKey)).toEqual(["valid"]);
    expect(result?.sourceCount).toBe(4);
  });

  it("rejects supplemental cache payloads with future updatedAt", () => {
    const raw = buildYieldSupplementalFamilyCache([
      {
        symbol: "sDAI",
        yield: supplementalYield("valid"),
      },
    ], nowSec + 1);

    expect(parseYieldSupplementalSourcesCache(raw, nowSec, nowSec)).toBeNull();
  });

  it("rejects nonempty snapshots with zero surviving Compound V3 candidates while preserving valid siblings", () => {
    const retiredComet = "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA";
    const nativeComet = "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf";
    const nativeArbUsdc = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const retiredRow = {
      symbol: "USDC",
      chain: "arbitrum",
      address: nativeArbUsdc,
      yield: {
        ...supplementalYield(`protocol-api:compound-v3-supply:arbitrum:${retiredComet.toLowerCase()}`),
        sourcePool: retiredComet,
      },
    };
    const nativeRow = {
      symbol: "USDC",
      chain: "arbitrum",
      address: nativeArbUsdc,
      yield: {
        ...supplementalYield(`protocol-api:compound-v3-supply:arbitrum:${nativeComet.toLowerCase()}`),
        sourcePool: nativeComet,
      },
    };

    const retiredOnlyRaw = JSON.stringify({
      version: 1,
      updatedAt: nowSec,
      source: "sync-yield-supplemental",
      sourceCount: 1,
      data: [retiredRow],
    });
    expect(parseYieldSupplementalSourcesCache(retiredOnlyRaw, nowSec, nowSec, "compoundV3")).toBeNull();

    const mixedRaw = JSON.stringify({
      version: 1,
      updatedAt: nowSec,
      source: "sync-yield-supplemental",
      sourceCount: 2,
      data: [retiredRow, nativeRow],
    });
    const parsedMixed = parseYieldSupplementalSourcesCache(mixedRaw, nowSec, nowSec, "compoundV3");
    expect(parsedMixed?.candidates.map((candidate) => candidate.yield.sourceKey)).toEqual([nativeRow.yield.sourceKey]);
    expect(parsedMixed?.rejectedCount).toBe(1);
    expect(parsedMixed?.sourceCount).toBe(2);

    const emptyRaw = JSON.stringify({
      version: 1,
      updatedAt: nowSec,
      source: "sync-yield-supplemental",
      sourceCount: 0,
      data: [],
    });
    expect(parseYieldSupplementalSourcesCache(emptyRaw, nowSec, nowSec, "compoundV3")).toMatchObject({
      candidates: [],
      sourceCount: 0,
      rejectedCount: 0,
    });
  });
});

// Mirrors the module-private constants in state.ts.
const COOLDOWN_THRESHOLD = 2;
const COOLDOWN_SEC = 6 * 3600;
const START = 1_000_000;

const DEFAULT = getDefaultDeterministicOnChainHealthState();

type Params = Parameters<typeof nextHealthState>[0];

function baseParams(overrides: Partial<Params> = {}): Params {
  return {
    deterministicConfigCount: 4,
    previous: DEFAULT,
    startSec: START,
    onChainAttemptedCount: 4,
    onChainRatesResolved: 0,
    allDeterministicFailed: false,
    maskedAllDeterministicFailure: false,
    onChainAlternativeCoverageMissingIds: [],
    onChainSkippedDueToCooldown: false,
    ...overrides,
  };
}

function previousWith(overrides: Partial<DeterministicOnChainHealthState>): DeterministicOnChainHealthState {
  return { ...DEFAULT, ...overrides };
}

describe("parseDeterministicOnChainHealthState", () => {
  it("resets a far-future cooldown instead of suppressing on-chain reads indefinitely", () => {
    const parsed = parseDeterministicOnChainHealthState(JSON.stringify({
      consecutiveAllFailRuns: 9,
      consecutiveMaskedAllFailRuns: 9,
      cooldownUntil: START + 10 * 365 * 24 * 3600,
      lastAttemptedAt: START - 10,
      lastFailureMissingIds: ["coin-a"],
    }), START);

    expect(parsed).toEqual(DEFAULT);
  });
});

describe("buildNextDeterministicOnChainHealthState", () => {
  it("resets to default when there are no deterministic configs", () => {
    const result = nextHealthState(
      baseParams({
        deterministicConfigCount: 0,
        previous: previousWith({ consecutiveAllFailRuns: 3, cooldownUntil: START + COOLDOWN_SEC }),
      }),
    );
    expect(result).toEqual(DEFAULT);
  });

  describe("skipped due to cooldown", () => {
    it("preserves prior state and stamps lastSkippedAt when alternative coverage is complete", () => {
      const previous = previousWith({
        consecutiveAllFailRuns: 2,
        consecutiveMaskedAllFailRuns: 2,
        cooldownUntil: START + COOLDOWN_SEC,
        lastSuccessAt: 500,
      });
      const result = nextHealthState(
        baseParams({ previous, onChainSkippedDueToCooldown: true }),
      );
      expect(result).toEqual({ ...previous, lastSkippedAt: START });
    });

    it("resets accumulators but records the missing ids when alternative coverage has gaps", () => {
      const previous = previousWith({ consecutiveAllFailRuns: 2, consecutiveMaskedAllFailRuns: 2 });
      const result = nextHealthState(
        baseParams({
          previous,
          onChainSkippedDueToCooldown: true,
          onChainAlternativeCoverageMissingIds: ["aave-usdc", "morpho-usdt"],
        }),
      );
      expect(result).toEqual({
        ...DEFAULT,
        lastSkippedAt: START,
        lastFailureMissingIds: ["aave-usdc", "morpho-usdt"],
      });
    });
  });

  describe("nothing attempted", () => {
    it("keeps an active future cooldown", () => {
      const previous = previousWith({
        consecutiveAllFailRuns: 2,
        consecutiveMaskedAllFailRuns: 2,
        cooldownUntil: START + 100,
      });
      const result = nextHealthState(
        baseParams({ previous, onChainAttemptedCount: 0 }),
      );
      expect(result).toEqual({ ...previous, cooldownUntil: START + 100 });
    });

    it("clears an expired cooldown", () => {
      const previous = previousWith({ cooldownUntil: START - 100 });
      const result = nextHealthState(
        baseParams({ previous, onChainAttemptedCount: 0 }),
      );
      expect(result).toEqual({ ...previous, cooldownUntil: null });
    });
  });

  it("resets to a fresh success state when any on-chain rate resolves", () => {
    const previous = previousWith({ consecutiveAllFailRuns: 5, consecutiveMaskedAllFailRuns: 5 });
    const result = nextHealthState(
      baseParams({ previous, onChainRatesResolved: 3, allDeterministicFailed: true }),
    );
    expect(result).toEqual({
      ...DEFAULT,
      lastAttemptedAt: START,
      lastSuccessAt: START,
    });
  });

  describe("all deterministic sources failed", () => {
    it("increments unmasked all-fail runs but never triggers cooldown and resets the masked counter", () => {
      const previous = previousWith({ consecutiveAllFailRuns: 1, consecutiveMaskedAllFailRuns: 5, lastSuccessAt: 42 });
      const result = nextHealthState(
        baseParams({
          previous,
          allDeterministicFailed: true,
          maskedAllDeterministicFailure: false,
          onChainAlternativeCoverageMissingIds: ["x"],
        }),
      );
      expect(result.consecutiveAllFailRuns).toBe(2);
      expect(result.consecutiveMaskedAllFailRuns).toBe(0);
      expect(result.cooldownUntil).toBeNull();
      expect(result.lastAttemptedAt).toBe(START);
      expect(result.lastAllFailedAt).toBe(START);
      expect(result.lastSuccessAt).toBe(42);
      expect(result.lastFailureMissingIds).toEqual(["x"]);
    });

    it("accumulates masked all-fail runs below the threshold without cooldown", () => {
      const previous = previousWith({ consecutiveAllFailRuns: 0, consecutiveMaskedAllFailRuns: COOLDOWN_THRESHOLD - 2 });
      const result = nextHealthState(
        baseParams({ previous, allDeterministicFailed: true, maskedAllDeterministicFailure: true }),
      );
      expect(result.consecutiveMaskedAllFailRuns).toBe(COOLDOWN_THRESHOLD - 1);
      expect(result.cooldownUntil).toBeNull();
    });

    it("triggers cooldown once masked all-fail runs reach the threshold", () => {
      const previous = previousWith({ consecutiveAllFailRuns: 1, consecutiveMaskedAllFailRuns: COOLDOWN_THRESHOLD - 1 });
      const result = nextHealthState(
        baseParams({ previous, allDeterministicFailed: true, maskedAllDeterministicFailure: true }),
      );
      expect(result.consecutiveMaskedAllFailRuns).toBe(COOLDOWN_THRESHOLD);
      expect(result.cooldownUntil).toBe(START + COOLDOWN_SEC);
    });
  });

  it("records the attempt and resets accumulators for a partial (non-total) failure", () => {
    const previous = previousWith({ consecutiveAllFailRuns: 4, consecutiveMaskedAllFailRuns: 4 });
    const result = nextHealthState(
      baseParams({ previous, allDeterministicFailed: false, onChainRatesResolved: 0 }),
    );
    expect(result).toEqual({ ...DEFAULT, lastAttemptedAt: START });
  });
});

describe("isYieldRelevantDlPool", () => {
  const isYieldRelevantDlPool: ReturnType<typeof createYieldRelevantDlPoolPredicate> = (pool) =>
    createYieldRelevantDlPoolPredicate()(pool);
  // A decoy outside YIELD_VARIANT_MAP: only the pool-id branches can retain these rows.
  const nonVariantSymbol = "untracked-pool";

  it.each([
    ["retains stablecoin single-exposure pools", true, "pool-usdc", "USDC", true, "single", undefined],
    ["retains configured YIELD_POOL_MAP pool ids even when DeFiLlama marks them non-stablecoin", true, Object.values(YIELD_POOL_MAP)[0].toUpperCase(), nonVariantSymbol, false, "single", undefined],
    ["retains exact curated EXPLICIT_YIELD_SOURCE_POOL_MAP pool ids even when DeFiLlama marks them non-stablecoin", true, Object.values(EXPLICIT_YIELD_SOURCE_POOL_MAP).flat()[0].poolId, nonVariantSymbol, false, "single", undefined],
    ["retains YIELD_VARIANT_MAP wrapper symbols on an unknown pool id", true, "variant-only-pool", Object.values(YIELD_VARIANT_MAP)[0].variantSymbol, false, "single", undefined],
    ["filters unrelated non-stablecoin pools", false, "random-wrapper", "sETH", false, "single", undefined],
    ["filters multi-exposure pools even if stablecoin", false, "lp-usdc-usdt", "USDC-USDT", true, "multi", undefined],
    ["retains multi-exposure pools for terminal-held projects so reopen advisories see them", true, "truefi-lp", "USDC-USDT", true, "multi", "truefi"],
  ] as const)("%s", (_title, expected, pool, symbol, stablecoin, exposure, project) => {
    expect(
      isYieldRelevantDlPool({
        pool,
        symbol,
        stablecoin,
        exposure,
        project,
      }),
    ).toBe(expected);
  });
});
