import { afterEach, describe, it, expect, vi } from "vitest";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import {
  COMPARISON_ANCHOR_STALE_THRESHOLD_MS,
  LONG_HORIZON_COMPARISON_ANCHOR_STALE_THRESHOLD_MS,
  MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  PRICE_DERIVED_STALE_THRESHOLD_MS,
  PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  RATE_DERIVED_STALE_THRESHOLD_MS,
  SLOW_NAV_SOURCE_STALE_THRESHOLD_MS,
  STALE_THRESHOLD_MS,
  SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS,
  classifyYieldSourceAgeTier,
  derivePysNullReason,
  getComparisonAnchorStaleThresholdMs,
  getRankingAgingThresholdMs,
  getRankingStaleThresholdMs,
} from "../../lib/yield-ranking-helpers";
import {
  DETERMINISTIC_APY_SANITY_MAX,
  computeApyFromRate,
  computeApyFromPrice,
  computeYieldStability,
  detectWarningSignals,
  isDeterministicApyWithinSanityBounds,
  matchAllDlPools,
  findBestLendingPool,
  isBlockedYieldOpportunitySource,
} from "../yield-helpers";
import { parseYieldWarningSignals as parseWarningSignals } from "../../lib/yield-utils";
import { LENDING_PROTOCOL_ALLOWLIST } from "../../lib/yield-config/yield-config-lending-protocols";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { appendPoolFamilyYieldSources, getActiveStablecoinMeta } from "../yield-sync/resolve-pools";
import { buildMorphoFilters, resolveMorphoTrackedAsset } from "../yield-sync/optional-source-identity";
import type { ResolvedYieldEntry } from "../yield-sync/types";
import { fetchMorphoVaultSources } from "../yield-sync/sources-optional-vaults";
import { MORPHO_V2_VAULTS } from "../yield-sync/family-registry";
import { makeDlYieldPool } from "./yield-resolve.test-support";

afterEach(() => vi.restoreAllMocks());

it("binds V2 history to the reviewed deposit, provider clock and publication safety floor", async () => {
  const id = "mxnb-juno", chain_id = 8453, timestamp = Math.floor(Date.now() / 1000) - 60;
  const vault_address = "0x08cc279532f159bdb450ebc0baf6562f585ded58", key = `${chain_id}:${vault_address}`;
  const asset = "0xf197ffc28c23e0309b5559e7a166f2c6164c80aa";
  const row = { chain_id, vault_address, asset_address: asset, name: "MXNB" };
  const replies = new Map<string, unknown>([
    ["/v0/vaults-v1?limit=1000", { data: [] }], ["/v0/vaults-v2?limit=1000", { data: [row] }],
    [`/v0/tokens/${chain_id}:${asset}/price`, { data: { chain_id, address: asset, timestamp, price: 0.05 } }],
    [`/v1/vaults-v2/${key}/state`, { data: { chain_id, address: vault_address, last_accrual_timestamp: timestamp, total_assets: "10000000000000" } }],
    [`/v0/vaults-v2/${key}/apy/history?lookback=six_hours`, { params: row, data: [{ timestamp, apy: 0.02, apy_excluding_loss: 0.04 }] }],
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async url => Response.json(replies.get(String(url).replace("https://api.morpho.org", ""))));
  const fetchVaults = () => fetchMorphoVaultSources(undefined, MORPHO_V2_VAULTS);
  const { candidates } = await fetchVaults();
  expect(candidates[0]?.yield).toMatchObject({ currentApy: 2, apyReward: null, sourceObservedAt: timestamp, sourceTvlUsd: 500000 });
  for (const score of [38, 50]) {
    const resolved: ResolvedYieldEntry[] = [];
    appendPoolFamilyYieldSources({ resolved, dlPools: [], supplementalCandidates: candidates, stablecoinSupplyMapState: "ok",
      stablecoinSupplyById: new Map([[id, 1e7]]), safetySnapshotAvailable: true, safetyScores: new Map([[id, { score, grade: "C" }]]) });
    expect(resolved).toHaveLength(score === 50 ? 1 : 0);
  }
  row.asset_address = vault_address;
  expect(await fetchVaults()).toMatchObject({ candidates: [], degradedReason: "morpho-vault-identity-mismatch" });
});

describe("getRankingStaleThresholdMs", () => {
  it("keeps price-derived rows on the daily snapshot threshold", () => {
    expect(getRankingStaleThresholdMs("price-derived", "price-derived")).toBe(PRICE_DERIVED_STALE_THRESHOLD_MS);
  });

  it("uses the daily benchmark window for rate-derived rows", () => {
    expect(getRankingStaleThresholdMs("rate-derived", "rate-derived")).toBe(RATE_DERIVED_STALE_THRESHOLD_MS);
  });

  it("uses the supplemental threshold for protocol-api rows", () => {
    const k = (s: string) => getRankingStaleThresholdMs("protocol-api", `protocol-api:${s}:ethereum:0x1`);
    expect(MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS).toBe(CRON_INTERVALS["sync-yield-supplemental"] * 2000);
    expect([k("beefy"), k("morpho-vault"), k("morpho-net")]).toEqual([
      SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS, MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS, STALE_THRESHOLD_MS,
    ]);
    expect(getRankingAgingThresholdMs("protocol-api", "protocol-api:morpho-vault:ethereum:0x1")).toBe(21_600_000);
  });

  it("uses the daily pendle budget for pendle rows", () => {
    expect(getRankingStaleThresholdMs("protocol-api", "protocol-api:pendle:ethereum:0xpool")).toBe(
      PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS,
    );
  });

  it("matches slow protocol-native NAV sources to their adapter freshness window", () => {
    expect(getRankingStaleThresholdMs("protocol-api", "protocol-api:hashnote-usyc")).toBe(
      SLOW_NAV_SOURCE_STALE_THRESHOLD_MS,
    );
    expect(getRankingStaleThresholdMs("protocol-api", "protocol-api:re-protocol-reusd")).toBe(
      SLOW_NAV_SOURCE_STALE_THRESHOLD_MS,
    );
    expect(getRankingStaleThresholdMs("protocol-api", "protocol-api:jltxx")).toBe(
      BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000,
    );
    expect(classifyYieldSourceAgeTier({
      dataSource: "protocol-api", sourceKey: "protocol-api:jltxx",
      sourceAgeSeconds: 3 * 86_400 + 16 * 3_600,
    })).toBe("aging");
    expect(classifyYieldSourceAgeTier({
      dataSource: "protocol-api", sourceKey: "protocol-api:jltxx",
      sourceAgeSeconds: BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC + 1,
    })).toBe("stale");
    expect(getRankingStaleThresholdMs("defillama", "protocol-api:hashnote-usyc")).toBe(STALE_THRESHOLD_MS);
  });

  it("uses the supplemental threshold for optional onchain source keys", () => {
    expect(getRankingStaleThresholdMs("onchain", "aave-v3-onchain:ethereum:0xasset")).toBe(
      SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS,
    );
    expect(getRankingStaleThresholdMs("onchain", "compound-v3:ethereum:0xasset")).toBe(
      SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS,
    );
  });

  it("keeps deterministic onchain rows on the hourly threshold", () => {
    expect(getRankingStaleThresholdMs("onchain", "onchain:sky-ssr")).toBe(STALE_THRESHOLD_MS);
  });
});

describe("getComparisonAnchorStaleThresholdMs", () => {
  it("uses the full intentional anchor window for price-derived sources", () => {
    expect(getComparisonAnchorStaleThresholdMs("price-derived", "price-derived")).toBe(
      LONG_HORIZON_COMPARISON_ANCHOR_STALE_THRESHOLD_MS,
    );
  });

  it("retains the two-week guard for ordinary exchange-rate anchors", () => {
    expect(getComparisonAnchorStaleThresholdMs("onchain", "onchain:test")).toBe(
      COMPARISON_ANCHOR_STALE_THRESHOLD_MS,
    );
  });
});

describe("computeApyFromRate", () => {
  it("returns 0 for identical rates", () => {
    expect(computeApyFromRate(1.05, 1.05, 30)).toBe(0);
  });

  it("keeps invalid inputs and windows unavailable with a reason", () => {
    expect(computeApyFromRate(0, 1, 1)).toEqual({ reason: "invalid-input" });
    expect(computeApyFromRate(1, 0, 1)).toEqual({ reason: "invalid-input" });
    expect(computeApyFromRate(Infinity, 1, 7)).toEqual({ reason: "invalid-input" });
    for (const days of [0, -1, NaN, Infinity]) {
      expect(computeApyFromRate(1, 1, days)).toEqual({ reason: "invalid-window" });
    }
  });

  it("rejects overflow without turning it into a zero yield observation", () => {
    expect(computeApyFromRate(1, 1e-20, 7)).toEqual({ reason: "non-finite-annualization" });
    expect(computeApyFromPrice(1, 1e-20, 7)).toEqual({ reason: "non-finite-annualization" });
  });

  it("returns negative APY for decreasing rate", () => {
    expect(computeApyFromRate(0.99, 1.0, 7)).toBeLessThan(0);
  });

  it("computes expected APY for a 7-day vault rate change", () => {
    // Rate went from 1.0 to 1.001 over 7 days
    // (1.001)^(365.25/7) - 1 ≈ 0.05343 → 5.34%
    expect(computeApyFromRate(1.001, 1.0, 7)).toBeCloseTo(5.34, 0);
  });

  it("aliases computeApyFromPrice", () => {
    expect(computeApyFromRate(1.05, 1.0, 30)).toBe(computeApyFromPrice(1.05, 1.0, 30));
  });

  it.each([[1.02, 1, 3], [1.02117, 0.990602, 182 / 24]])("flags extreme deterministic annualization at rate %s", (rate, previous, days) => {
    const apy = computeApyFromRate(rate, previous, days);
    expect(apy).toBeGreaterThan(DETERMINISTIC_APY_SANITY_MAX);
    if (typeof apy !== "number") throw new Error(apy.reason);
    expect(isDeterministicApyWithinSanityBounds(apy)).toBe(false);
    expect(isDeterministicApyWithinSanityBounds(5)).toBe(true);
    expect(isDeterministicApyWithinSanityBounds(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("derivePysNullReason", () => {
  it("returns null when inputs yield a positive PYS", () => {
    expect(
      derivePysNullReason({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 }),
    ).toBeNull();
  });

  it("flags apy-non-positive for zero or negative apy30d", () => {
    expect(
      derivePysNullReason({ apy30d: 0, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 }),
    ).toBe("apy-non-positive");
    expect(
      derivePysNullReason({ apy30d: -1, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 }),
    ).toBe("apy-non-positive");
  });

  it("flags missing-inputs when apy30d is not finite", () => {
    expect(
      derivePysNullReason({ apy30d: Number.NaN, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 }),
    ).toBe("missing-inputs");
  });

  it("flags scaling-invalid for zero or non-finite scaling factor", () => {
    expect(
      derivePysNullReason({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 0 }),
    ).toBe("scaling-invalid");
    expect(
      derivePysNullReason({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: Number.NaN }),
    ).toBe("scaling-invalid");
  });

  it("flags effective-yield-non-positive when benchmark wipes apy", () => {
    // benchmarkSpread = apy30d - benchmarkRate = 0.1 - 100 = -99.9
    // benchmarkAdjustment = -99.9 * 0.25 = -24.975
    // effectiveYield = max(0, apy30d + adjustment) = max(0, 0.1 - 24.975) = 0
    expect(
      derivePysNullReason({
        apy30d: 0.1,
        benchmarkRate: 100,
        safetyScore: 80,
        apyVarianceScore: 0.1,
        scalingFactor: 8,
      }),
    ).toBe("effective-yield-non-positive");
  });

  it("flags missing-inputs for source math outside the PYS envelope", () => {
    expect(
      derivePysNullReason({ apy30d: 301, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 }),
    ).toBe("missing-inputs");
    // A finite but overflowing hurdle re-base makes effective yield infinite.
    expect(
      derivePysNullReason({
        apy30d: 5,
        benchmarkRate: -1e308,
        benchmarkCurrency: "EUR",
        usdBenchmarkRate: 1e308,
        safetyScore: 80,
        apyVarianceScore: 0.1,
        scalingFactor: 8,
      }),
    ).toBe("missing-inputs");
  });

  it("flags missing-inputs when variance is unavailable", () => {
    expect(
      derivePysNullReason({ apy30d: 5, safetyScore: 80, apyVarianceScore: null, scalingFactor: 8 }),
    ).toBe("missing-inputs");
  });
});

describe("computeYieldStability", () => {
  it.each([
    ["fewer than 2 samples", [[], [5]]],
    ["near-zero mean (insufficient signal)", [[0, 0, 0], [1e-11, 0, 1e-11, 0]]],
    // mean = 5e-10 (above 1e-10 guard), variance overflows to Infinity → cv = Infinity
    ["CV is Infinity (tiny mean, extreme variance)", [[1e-9, 1e200, -1e200, 1e-9]]],
  ])("returns null for %s", (_name, series) => {
    for (const samples of series) expect(computeYieldStability(samples)).toBeNull();
  });

  it("returns 1 for perfectly stable yields", () => {
    expect(computeYieldStability([5, 5, 5, 5])).toBe(1);
  });

  it("returns value between 0 and 1 for normal variation", () => {
    const stability = computeYieldStability([3, 4, 5, 6, 7]);
    expect(stability).toBeGreaterThan(0);
    expect(stability).toBeLessThanOrEqual(1);
  });

  it("returns lower stability for higher variance", () => {
    const stable = computeYieldStability([5, 5.1, 4.9, 5.05])!;
    const volatile = computeYieldStability([1, 10, 2, 9])!;
    expect(stable).toBeGreaterThan(volatile);
  });
});

describe("detectWarningSignals", () => {
  const base = { currentApy: 5, apy30d: 5, apyReward: null, medianApy: 5, sourceTvlUsd: null, prevTvlUsd: null };

  it("returns empty array for stable conditions", () => {
    expect(detectWarningSignals(base)).toEqual([]);
  });

  it.each([
    ["detects yield-divergence when current > 3x median", { currentApy: 16 }, ["yield-divergence"], []],
    ["skips median divergence when the median is unavailable", { currentApy: 16, medianApy: null }, [], ["yield-divergence"]],
    ["detects negative-trend when current < 70% of 30d avg", { currentApy: 3, apy30d: 5 }, ["negative-trend"], []],
    ["detects reward-heavy when reward > 80% of total", { apyReward: 4.5 }, ["reward-heavy"], []],
    ["detects tvl-outflow when TVL drops >20%", { sourceTvlUsd: 70_000_000, prevTvlUsd: 100_000_000 }, ["tvl-outflow"], []],
    ["does not flag tvl-outflow when prevTvlUsd is zero", { sourceTvlUsd: 0, prevTvlUsd: 0 }, [], ["tvl-outflow"]],
    ["detects zero-yield when current is 0 but 30d average > 0.5%", { currentApy: 0, apy30d: 2 }, ["zero-yield"], []],
    ["does not flag zero-yield when 30d average is also near zero", { currentApy: 0, apy30d: 0.3 }, [], ["zero-yield"]],
    // 0.5% → 1.1% is a 2.2x ratio but too small to matter
    ["does not flag yield-spike for low-APY coins below absolute floor", { currentApy: 1.1, apy30d: 0.5 }, [], ["yield-spike"]],
    // 0.8% → 0.5% is a 37.5% drop but too small to matter
    ["does not flag negative-trend for very low baseline APY", { currentApy: 0.5, apy30d: 0.8 }, [], ["negative-trend"]],
    ["does not flag yield-spike at exact 2x threshold (requires exceeding)", { currentApy: 10, apy30d: 5 }, [], ["yield-spike"]],
    ["flags yield-spike just above 2x threshold", { currentApy: 10.01, apy30d: 5 }, ["yield-spike"], []],
    ["handles negative currentApy without crashing", { currentApy: -1, apy30d: 5 }, ["negative-trend"], ["yield-spike"]],
  ] as const)("%s", (_name, overrides, present, absent) => {
    const signals = detectWarningSignals({ ...base, ...overrides });
    for (const signal of present) expect(signals).toContain(signal);
    for (const signal of absent) expect(signals).not.toContain(signal);
  });
});

describe("matchAllDlPools", () => {
  it("matches Layer 1 native pool by UUID from poolMap", () => {
    const poolMap = { "usde-ethena": "uuid-123" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-123", symbol: "USDe", stablecoin: true, tvlUsd: 5_000_000_000, apy: 12.4, apyBase: 10.2, apyReward: 2.2 }),
      makeDlYieldPool({ pool: "uuid-other", symbol: "USDe", stablecoin: true, tvlUsd: 100_000, apy: 3.0, apyBase: 3.0 }),
    ];

    const result = matchAllDlPools("usde-ethena", "USDe", dlPools, poolMap, {});
    expect(result).toHaveLength(1);
    expect(result[0].pool).toBe("uuid-123");
    expect(result[0].apy).toBe(12.4);
  });

  it("excludes Layer 1 pool with exposure !== single", () => {
    const poolMap = { "test-coin": "uuid-multi" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-multi", symbol: "TEST", stablecoin: true, exposure: "multi", tvlUsd: 1_000_000, apy: 5.0, apyBase: 5.0 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, poolMap, {});
    expect(result).toHaveLength(0);
  });

  it("matches Layer 2 variant wrapper pool alongside Layer 1", () => {
    const poolMap = { "usde-ethena": "uuid-native" };
    const variantMap = { "usde-ethena": { variantSymbol: "sUSDe" } };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-native", symbol: "USDe", stablecoin: true, tvlUsd: 5_000_000_000, apy: 0, apyBase: 0 }),
      makeDlYieldPool({ pool: "uuid-wrapper", symbol: "sUSDe", stablecoin: false, tvlUsd: 3_000_000_000, apy: 12.4, apyBase: 12.4 }),
    ];

    const result = matchAllDlPools("usde-ethena", "USDe", dlPools, poolMap, variantMap);
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.pool)).toContain("uuid-native");
    expect(result.map((r) => r.pool)).toContain("uuid-wrapper");
  });

  it("deduplicates when Layer 1 and Layer 2 resolve to the same pool UUID", () => {
    const poolMap = { "test-coin": "uuid-same" };
    const variantMap = { "test-coin": { variantSymbol: "sTEST" } };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-same", symbol: "sTEST", stablecoin: true, tvlUsd: 1_000_000, apy: 5.0, apyBase: 5.0 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, poolMap, variantMap);
    expect(result).toHaveLength(1);
  });

  it.each(["thusd-theo"])("rejects deposit-matched PT and LP markets for %s wrappers", (id) => {
    const variant = YIELD_VARIANT_MAP[id];
    for (const project of ["pendle-v2", "spectra-v2"]) {
      for (const symbol of [variant.variantSymbol, `PT-${variant.variantSymbol}`]) {
        const tokenization = makeDlYieldPool({
          pool: "tokenization", symbol, project, chain: "Ethereum",
          underlyingTokens: [variant.variantAddress!],
        });
        expect(matchAllDlPools(id, "BASE", [tokenization], {}, YIELD_VARIANT_MAP)).toEqual([]);
      }
    }
    const nativeWrapper = makeDlYieldPool({
      pool: "native-wrapper", symbol: variant.variantSymbol, project: "native-wrapper",
      chain: "Ethereum", stablecoin: false, underlyingTokens: [variant.variantAddress!],
    });
    expect(matchAllDlPools(id, "BASE", [nativeWrapper], {}, YIELD_VARIANT_MAP).map((row) => row.pool))
      .toEqual(["native-wrapper"]);
    expect(matchAllDlPools(id, "BASE", [{ ...nativeWrapper, symbol: "DIFFERENT-RECEIPT" }], {}, YIELD_VARIANT_MAP))
      .toEqual([]);
  });

  it.each([
    ["contradictory single address", ["0x1111111111111111111111111111111111111111"], false],
    ["contradictory multi-asset set", [YIELD_VARIANT_MAP["thusd-theo"].variantAddress!, "0x1111111111111111111111111111111111111111"], false],
    ["absent addresses", undefined, true],
    ["null addresses", null, true],
    ["empty addresses", [], true],
  ] as const)("only permits variant symbol fallback with absent evidence: %s", (_label, addresses, matches) => {
    const variant = YIELD_VARIANT_MAP["thusd-theo"];
    const wrapper = makeDlYieldPool({
      pool: "wrapper", symbol: variant.variantSymbol, chain: "Ethereum",
      underlyingTokens: addresses == null ? addresses : [...addresses],
    });
    const result = matchAllDlPools("thusd-theo", "thUSD", [wrapper], {}, YIELD_VARIANT_MAP);
    expect(result.map((row) => row.pool)).toEqual(matches ? ["wrapper"] : []);
  });

  it("does not cross-contaminate variant symbols that are prefixes of other symbols", () => {
    // sUSDa must NOT match sUSDai — that's a different token
    const variantMap = { "usda-avalon": { variantSymbol: "sUSDa" } };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-susdai", symbol: "sUSDai", stablecoin: false, tvlUsd: 200_000_000, apy: 6.77, apyBase: 6.77 }),
      makeDlYieldPool({ pool: "uuid-susda", symbol: "sUSDa", stablecoin: false, tvlUsd: 50_000_000, apy: 4.5, apyBase: 4.5 }),
    ];

    const result = matchAllDlPools("usda-avalon", "USDa", dlPools, {}, variantMap);
    expect(result).toHaveLength(1);
    expect(result[0].pool).toBe("uuid-susda");
    expect(result[0].apy).toBe(4.5);
  });

  it("uses variant chain and address before symbol fallback", () => {
    const variantMap = {
      "test-coin": {
        variantSymbol: "sTEST",
        variantChain: "ethereum",
        variantAddress: "0xdef",
      },
    };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-wrong-chain", chain: "Base", symbol: "sTEST", stablecoin: false, tvlUsd: 50_000_000, apy: 6, apyBase: 6, underlyingTokens: ["0xdef"] }),
      makeDlYieldPool({ pool: "uuid-correct", chain: "Ethereum", symbol: "sTEST", stablecoin: false, tvlUsd: 10_000_000, apy: 5, apyBase: 5, underlyingTokens: ["0xdef"] }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, {}, variantMap);
    expect(result).toHaveLength(1);
    expect(result[0].pool).toBe("uuid-correct");
  });

  it("uses variantProject to disambiguate same-address wrapper venues", () => {
    const variantMap = {
      "test-coin": {
        variantSymbol: "sTEST",
        variantChain: "ethereum",
        variantAddress: "0xdef",
        variantProject: "native-wrapper",
      },
    };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-native", chain: "Ethereum", project: "native-wrapper", symbol: "sTEST", stablecoin: false, tvlUsd: 40_000_000, apy: 5.2, apyBase: 5.2, underlyingTokens: ["0xdef"] }),
      makeDlYieldPool({ pool: "uuid-lending", chain: "Ethereum", project: "morpho-v1", symbol: "sTEST", stablecoin: false, tvlUsd: 25_000_000, apy: 6.1, apyBase: 6.1, underlyingTokens: ["0xdef"] }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, {}, variantMap);
    expect(result).toHaveLength(1);
    expect(result[0].pool).toBe("uuid-native");
    expect(result[0].apy).toBe(5.2);
  });

  it("skips ambiguous variant symbol matches when no stronger identity exists", () => {
    const variantMap = { "test-coin": { variantSymbol: "sTEST", variantChain: "ethereum" } };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-a", chain: "Ethereum", symbol: "sTEST", stablecoin: false, tvlUsd: 10_000_000, apy: 5, apyBase: 5 }),
      makeDlYieldPool({ pool: "uuid-b", chain: "Ethereum", symbol: "sTEST", stablecoin: false, tvlUsd: 9_000_000, apy: 4, apyBase: 4 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, {}, variantMap);
    expect(result).toEqual([]);
  });

  it("returns empty array when dlPools is empty", () => {
    const result = matchAllDlPools("test-coin", "TEST", [], { "test-coin": "uuid-1" }, {});
    expect(result).toHaveLength(0);
  });

  it("keeps the native lane unavailable when its curated UUID is missing", () => {
    const poolMap = { "test-coin": "missing-uuid-123" };
    const dlPools = [
      makeDlYieldPool({ pool: "other-uuid", symbol: "TEST", stablecoin: true, tvlUsd: 1_000_000, apy: 5.0, apyBase: 5.0 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, poolMap, {});
    expect(result).toEqual([]);
  });

  it("skips Layer 3 symbol fallback for symbols shorter than 4 chars", () => {
    const pools = [
      { pool: "p1", symbol: "USDH", project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3, apyReward: null, exposure: "single", stablecoin: true },
      { pool: "p2", symbol: "USDT", project: "test", tvlUsd: 10e6, apy: 2, apyBase: 2, apyReward: null, exposure: "single", stablecoin: true },
    ];
    // "USD" is 3 chars and should not match anything through fallback symbol matching.
    const result = matchAllDlPools("no-static-match", "USD", pools, {}, {});
    expect(result).toHaveLength(0);
  });

  it.each([["usdh-test", "USDH", "FEUSDH"], ["usdplus-streamflow", "USD+", "USD+"]])("rejects substring/gap matches: %s", (id, symbol, poolSymbol) => {
    const pools = [
      makeDlYieldPool({ pool: "p1", symbol: poolSymbol, project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3, stablecoin: true }),
    ];

    const result = matchAllDlPools(id, symbol, pools, {}, {});
    expect(result).toHaveLength(0);
  });

  it("rejects a differently named receipt even when its deposit asset matches", () => {
    const pools = [
      makeDlYieldPool({ pool: "p1", symbol: "FEUSDH", project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3, stablecoin: true, underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111"] }),
    ];

    const result = matchAllDlPools("usdh-test", "USDH", pools, {}, {}, {
      contractAddresses: ["0x111111A1A0667d36Bd57c0A9f569b98057111111"],
    });
    expect(result).toEqual([]);
  });

  it("never adopts a yield-tokenization PT market as the wrapper's own Layer 3 source", () => {
    const susn = "0xe24a3dc889621612422a64e6388927901608b91d";
    const pools = [
      makeDlYieldPool({ pool: "pt-market", symbol: "SUSN", project: "pendle-v2", tvlUsd: 1_178_153, apy: 8.69, apyBase: 8.69, stablecoin: true, underlyingTokens: [susn] }),
      makeDlYieldPool({ pool: "spectra-pt", symbol: "SUSN", project: "spectra-v2", tvlUsd: 2_000_000, apy: 9.1, apyBase: 9.1, stablecoin: true, underlyingTokens: [susn] }),
      makeDlYieldPool({ pool: "native", symbol: "SUSN", project: "noon", tvlUsd: 900_000, apy: 7.4, apyBase: 7.4, stablecoin: true, underlyingTokens: [susn] }),
    ];
    const options = { contractAddresses: ["0xE24a3DC889621612422A64E6388927901608B91D"] };

    expect(matchAllDlPools("susn-noon", "sUSN", pools, {}, {}, options).map((match) => match.pool)).toEqual(["native"]);
    expect(matchAllDlPools("susn-noon", "sUSN", pools.slice(0, 2), {}, {}, options)).toEqual([]);
  });

  it("rejects a multi-asset vault whose underlying set only contains the coin (B19)", () => {
    const pools = [
      makeDlYieldPool({
        pool: "a5f9e3ff", symbol: "vault", project: "yearn", tvlUsd: 8e6, apy: 27.7, apyBase: 27.7,
        stablecoin: true,
        underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111", "0x222222b2b0667d36bd57c0a9f569b98057222222"],
      }),
    ];

    const result = matchAllDlPools("dusd-alto", "DUSD", pools, {}, {}, {
      contractAddresses: ["0x111111A1A0667d36Bd57c0A9f569b98057111111"],
    });
    expect(result).toHaveLength(0);
  });

  it("fails closed when same-chain same-symbol evidence is ambiguous in Layer 3", () => {
    const trackedContract = "0x50bd66d59911f5e086ec87ae43c811e0d059dd11";
    const pools = [
      makeDlYieldPool({
        pool: "sbold-holder-market",
        chain: "Ethereum",
        project: "k3-capital",
        symbol: "sBOLD",
        stablecoin: true,
        tvlUsd: 12_000_000,
        apy: 4.8,
        apyBase: 4.8,
        underlyingTokens: [trackedContract],
      }),
      makeDlYieldPool({
        pool: "sbold-unattributed-venue",
        chain: "Ethereum",
        project: "test-lending",
        symbol: "sBOLD",
        stablecoin: true,
        tvlUsd: 2_100_000,
        apy: 7.3,
        apyBase: 7.3,
        underlyingTokens: null,
      }),
    ];

    // The address-corroborated pool is rejected for same-chain ambiguity; the
    // no-evidence sibling must not be adopted in its place.
    const result = matchAllDlPools("sbold-k3-capital", "sBOLD", pools, {}, {}, {
      chainFilter: new Set(["ethereum"]),
      contractAddresses: ["0x50BD66D59911f5e086ec87ae43c811E0D059DD11"],
    });

    expect(result).toEqual([]);
  });
});

describe("findBestLendingPool", () => {
  const allowlist = new Set(["aave-v3", "compound-v3"]);
  const ethereum = (address: string) => new Map([["ethereum", new Set([address])]]);

  it("scopes USDC addresses and Falcon USDf ticker collisions to the candidate chain", () => {
    const resolved: ResolvedYieldEntry[] = [];
    const usdc = "usdc-circle", falcon = "usdf-falcon";
    const pool = (symbol: string, chain: string, tvlUsd: number) =>
      makeDlYieldPool({ symbol, chain, pool: chain, tvlUsd, project: "aave-v3" });
    appendPoolFamilyYieldSources({
      resolved, supplementalCandidates: [], stablecoinSupplyMapState: "ok", stablecoinSupplyById: new Map(),
      safetySnapshotAvailable: true, safetyScores: new Map([usdc, falcon].map(id => [id, { score: 90, grade: "A" }])),
      dlPools: [
        { ...pool("OTHER", "Base", 50e6), underlyingTokens: ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"] },
        pool("USDf", "BSC", 20e6), pool("USDf", "Ethereum", 10e6),
      ],
    });
    expect(resolved.map(row => [row.id, row.yield?.chain])).toEqual([[falcon, "Ethereum"]]);
  });

  it("quarantines all Morpho owners of a duplicate chain address", () => {
    const coin = getActiveStablecoinMeta("usdc-circle")!;
    const filters = buildMorphoFilters([coin, { ...coin, id: "other" }, coin]);
    expect(filters.ambiguousChainAddresses.size).toBeGreaterThan(0);
    const { chain, address } = coin.contracts![0];
    expect(resolveMorphoTrackedAsset(filters, chain, address)).toBeNull();
  });

  const pools = [
    { pool: "p1", symbol: "USDT", project: "aave-v3", tvlUsd: 10_000_000, apy: 3.5, apyBase: 3.0, apyReward: 0.5, stablecoin: true, exposure: "single" },
    { pool: "p2", symbol: "USDT", project: "compound-v3", tvlUsd: 20_000_000, apy: 3.0, apyBase: 3.0, apyReward: null, stablecoin: true, exposure: "single" },
    { pool: "p3", symbol: "USDT", project: "unknown-dex", tvlUsd: 50_000_000, apy: 10.0, apyBase: null, apyReward: null, stablecoin: true, exposure: "single" },
    { pool: "p4", symbol: "ETH", project: "aave-v3", tvlUsd: 100_000_000, apy: 2.0, apyBase: 2.0, apyReward: null, stablecoin: false, exposure: "single" },
  ];

  it("returns highest-TVL pool from allowlisted protocols", () => {
    const result = findBestLendingPool("USDT", pools, allowlist);
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p2");
    expect(result!.tvlUsd).toBe(20_000_000);
  });

  it("returns null when no matching pools found", () => {
    const result = findBestLendingPool("DAI", pools, allowlist);
    expect(result).toBeNull();
  });

  it("ignores pools not in allowlist", () => {
    const result = findBestLendingPool("USDT", pools, allowlist);
    expect(result!.project).not.toBe("unknown-dex");
  });

  it("ignores non-stablecoin pools", () => {
    const result = findBestLendingPool("ETH", pools, allowlist);
    expect(result).toBeNull();
  });

  it("is case-insensitive on symbol matching", () => {
    const result = findBestLendingPool("usdt", pools, allowlist);
    expect(result).not.toBeNull();
  });

  it("falls back to underlying token address when symbol does not match", () => {
    const poolsWithUnderlying = [
      ...pools,
      makeDlYieldPool({ pool: "p5", symbol: "FEUSDH", project: "aave-v3", tvlUsd: 12_000_000, apy: 4.2, apyBase: 4.2, stablecoin: true, underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111"] }),
    ];

    const result = findBestLendingPool("USDH", poolsWithUnderlying, allowlist, {
      contractAddresses: ethereum("0x111111a1a0667d36bd57c0a9f569b98057111111"),
    });
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p5");
  });

  it("rejects a multi-asset vault that merely contains the coin's address (B19)", () => {
    // Board rows #2/#3 before this guard: a Yearn vault holding [frxUSD, DUSD] was
    // the DUSD lending source, and an [sDOLA, untracked] vault the sDOLA one.
    const poolsWithUnderlying = [
      ...pools,
      makeDlYieldPool({
        pool: "a5f9e3ff", symbol: "yvDUSD", project: "aave-v3", tvlUsd: 50_000_000, apy: 27.7, apyBase: 27.7,
        stablecoin: true,
        underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111", "0x333333c3c0667d36bd57c0a9f569b98057333333"],
      }),
    ];

    const result = findBestLendingPool("DUSD", poolsWithUnderlying, allowlist, {
      contractAddresses: ethereum("0x111111a1a0667d36bd57c0a9f569b98057111111"),
    });
    expect(result).toBeNull();
  });

  it("prefers address match over exact symbol when both are available", () => {
    const poolsWithUnderlying = [
      ...pools,
      makeDlYieldPool({ pool: "p5", symbol: "USDH", project: "aave-v3", tvlUsd: 50_000_000, apy: 3.4, apyBase: 3.4, stablecoin: true, underlyingTokens: ["0xdef"] }),
      makeDlYieldPool({ pool: "p6", symbol: "FEUSDH", project: "aave-v3", tvlUsd: 25_000_000, apy: 4.8, apyBase: 4.8, stablecoin: true, underlyingTokens: ["0xabc"] }),
    ];

    const result = findBestLendingPool("USDH", poolsWithUnderlying, allowlist, {
      contractAddresses: ethereum("0xabc"),
    });
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p6");
  });

  it("applies optional min APY and TVL quality gates", () => {
    const result = findBestLendingPool("USDT", pools, allowlist, { minApy: 3.1, minTvlUsd: 15_000_000 });
    expect(result).toBeNull();
  });

  it("does not fall back to a ticker after supplied addresses contradict the asset", () => {
    const candidates = [makeDlYieldPool({ symbol: "USDH", project: "aave-v3", stablecoin: true, underlyingTokens: ["0xdef"] })];
    expect(findBestLendingPool("USDH", candidates, allowlist, { contractAddresses: ethereum("0xabc") })).toBeNull();
    expect(findBestLendingPool("USDH", [{ ...candidates[0], underlyingTokens: null }], allowlist, { contractAddresses: ethereum("0xabc") })).not.toBeNull();
    expect(findBestLendingPool("USDH", [{ ...candidates[0], underlyingTokens: ["0xabc", "0xdef"] }], allowlist, { contractAddresses: ethereum("0xabc") })).toBeNull();
  });

  it("matches Hyperliquid L1 pools carrying 20-byte EVM addresses against hyperevm contracts", () => {
    const addr = "0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70";
    const pool = makeDlYieldPool({ pool: "2bae7cf8", symbol: "FEUSD", project: "aave-v3", chain: "Hyperliquid L1", stablecoin: true, underlyingTokens: [addr] });
    const resolved: ResolvedYieldEntry[] = [{ id: "test", symbol: pool.symbol, yield: {
      ...pool, currentApy: 5, dataSource: "defillama", sourcePool: pool.pool, sourceKey: pool.pool,
      exchangeRate: null, sourceTvlUsd: pool.tvlUsd,
    } }];
    appendPoolFamilyYieldSources({ resolved, dlPools: [pool], supplementalCandidates: [],
      stablecoinSupplyMapState: "ok", stablecoinSupplyById: new Map(), safetySnapshotAvailable: true, safetyScores: new Map() });
    expect(resolved[0].yield?.chain).toBe("hyperevm");
    for (const chain of ["hyperevm", "hyperliquid"]) {
      const options = { chainFilter: new Set([chain]), contractAddresses: new Map([[chain, new Set([addr])]]) };
      expect(findBestLendingPool("FEUSD", [pool], allowlist, options)?.pool).toBe(pool.pool);
      expect(matchAllDlPools("test", "FEUSD", [pool], {}, {}, options)).toHaveLength(1);
    }
    expect(findBestLendingPool("FEUSD", [pool], allowlist, {
      contractAddresses: new Map([["hyperevm", new Set(["other"])], ["hyperliquid", new Set([addr])]]),
    })).toBeNull();
    expect(findBestLendingPool("FEUSD", [pool], allowlist, {
      contractAddresses: ethereum(addr),
    })).toBeNull();
  });

  it("requires HyperEVM evidence for the Monetrix savings pin", () => {
    const id = "usdm-monetrix";
    const pool = makeDlYieldPool({
      pool: "7bc0e89a-cec0-50e9-b371-e6cb66a80098", project: "monetrix-usdm", symbol: "SUSDM",
      underlyingTokens: ["0xE2d2959f89B6389DeB624bF076Fe7D9E5401f377"],
    });
    const resolve = (chain: string) => {
      const resolved: ResolvedYieldEntry[] = [];
      appendPoolFamilyYieldSources({
        resolved, dlPools: [{ ...pool, chain }], supplementalCandidates: [],
        stablecoinSupplyMapState: "ok", stablecoinSupplyById: new Map([[id, 2e6]]),
        safetySnapshotAvailable: true, safetyScores: new Map(),
      });
      return resolved.find(entry => entry.id === id)?.yield;
    };
    expect(resolve("Hyperliquid L1")).toMatchObject({ sourceKey: pool.pool, chain: "hyperevm" });
    expect(resolve("Ethereum")).toBeUndefined();
  });

  it("returns null when symbol-only matching is explicitly disallowed", () => {
    const result = findBestLendingPool("USDT", pools, allowlist, { allowSymbolMatch: () => false });
    expect(result).toBeNull();
  });

  it("does not reuse pools reserved for explicit overrides", () => {
    const result = findBestLendingPool("USDT", pools, allowlist, {
      reservedPoolIds: new Set(["p2"]),
    });
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p1");
  });

  it("filters caller-provided blocked pools before selecting the highest TVL match", () => {
    const result = findBestLendingPool("USDT", pools, allowlist, {
      isBlockedPool: (pool) => pool.pool === "p2",
    });
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p1");
  });

  it("skips blocked USR/Resolv lending venues", () => {
    const result = findBestLendingPool(
      "USDC",
      [
        makeDlYieldPool({ pool: "blocked", symbol: "USDC", project: "aave-v3", poolMeta: "Resolv USDC", tvlUsd: 50_000_000, apy: 8, apyBase: 8, stablecoin: true }),
        makeDlYieldPool({ pool: "safe", symbol: "USDC", project: "aave-v3", poolMeta: "Core USDC", tvlUsd: 5_000_000, apy: 4, apyBase: 4, stablecoin: true }),
      ],
      allowlist,
    );

    expect(result).not.toBeNull();
    expect(result!.pool).toBe("safe");
  });
});

describe("isBlockedYieldOpportunitySource", () => {
  it.each([
    ["radiant-v2", "any", true], ["sovryn-dex", "any", true],
    ["loopscale", "any", true], ["loopscale-lending", "any", true],
    ["truefi", "ca6ed758-967b-46ec-9e88-8fe50d7cc188", true], ["truefi", "replacement", false],
    ["brila", "replacement", false],
    ["brila", "ca6ed758-967b-46ec-9e88-8fe50d7cc188", true],
    ["blend-pools-v2", "ecf788e3-d2ef-4fdd-9ece-8a2d96226ddf", true],
    ["blend-pools-v2", "v2.1", false],
  ] as const)("scopes the reviewed %s hold to pool %s", (project, pool, blocked) => {
    expect(isBlockedYieldOpportunitySource({ project, pool })).toBe(blocked);
  });

  it("matches Resolv and USR aliases", () => {
    expect(isBlockedYieldOpportunitySource({ yieldSource: "Morpho: Resolv USDC" })).toBe(true);
    expect(isBlockedYieldOpportunitySource({ yieldSource: "Vault using stUSR" })).toBe(true);
    expect(isBlockedYieldOpportunitySource({ poolMeta: "wstUSR market" })).toBe(true);
  });

  it("does not block unrelated venues", () => {
    expect(isBlockedYieldOpportunitySource({ yieldSource: "Aave v3 (ethereum)" })).toBe(false);
    expect(isBlockedYieldOpportunitySource({ poolMeta: "Core USDC" })).toBe(false);
  });
});

describe("findBestLendingPool with chain scope", () => {
  it.each([
    ["Solana", "kamino-lend", new Set(["Ethereum"]), undefined],
    ["Ethereum", "aave-v3", new Set(["Ethereum"]), "Ethereum"],
    ["Solana", "kamino-lend", undefined, "Solana"],
  ] as const)("matches %s within the configured chain filter %j %j", (chain, project, chainFilter, expected) => {
    const pool = makeDlYieldPool({ chain, project, symbol: "USDC" });
    const result = findBestLendingPool("USDC", [pool], LENDING_PROTOCOL_ALLOWLIST, { chainFilter });
    expect(result?.chain).toBe(expected);
  });
});

describe("parseWarningSignals", () => {
  it.each([null, undefined, "", " \t\n", "[]"])("treats absent or empty warnings as clean: %s", (raw) => {
    expect(parseWarningSignals(raw)).toEqual([]);
  });

  it("parses valid JSON array of strings", () => {
    expect(parseWarningSignals('["yield-spike","tvl-outflow"]')).toEqual(["yield-spike", "tvl-outflow"]);
  });

  it("does not call mixed-type warning evidence clean", () => {
    expect(parseWarningSignals('[1, "yield-spike", null, true]')).toBeNull();
  });

  it.each([
    ["malformed JSON", "{not valid json", "[yield-sync] failed to parse warning_signals"],
    ["non-array JSON", '{"key": "value"}', "[yield-sync] warning_signals is not an array"],
  ])("returns unavailable and logs warning for %s", (_name, raw, message) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseWarningSignals(raw)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(message));
  });
});
