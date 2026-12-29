import { afterEach, describe, it, expect, vi } from "vitest";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import {
  MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  PRICE_DERIVED_STALE_THRESHOLD_MS,
  PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  RATE_DERIVED_STALE_THRESHOLD_MS,
  SLOW_NAV_SOURCE_STALE_THRESHOLD_MS,
  STALE_THRESHOLD_MS,
  SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS,
  classifyYieldSourceAgeTier,
  getComparisonAnchorStaleThresholdMs,
  getRankingAgingThresholdMs,
  getRankingStaleThresholdMs,
  isComparisonAnchorStale,
  scoreYieldPys,
} from "../../lib/yield-ranking-helpers";
import {
  DETERMINISTIC_APY_SANITY_MAX,
  computeApyFromRate,
  computeApyFromPrice,
  computeYieldStability,
  detectWarningSignals,
  isDeterministicApyWithinSanityBounds,
  matchAllDlPools,
  selectVariantDlPool,
  findBestLendingPool,
  isBlockedYieldOpportunitySource,
} from "../yield-helpers";
import { parseYieldWarningSignals as parseWarningSignals } from "../../lib/yield-utils";
import { LENDING_PROTOCOL_ALLOWLIST } from "../../lib/yield-config/yield-config-lending-protocols";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { appendPoolFamilyYieldSources, getActiveStablecoinMeta } from "../yield-sync/resolve-pools";
import { buildMorphoFilters, resolveMorphoTrackedAsset } from "../yield-sync/optional-source-identity";
import type { ResolvedYieldEntry } from "../yield-sync/types";
import { fetchMorphoVaultSources } from "../yield-sync/sources-morpho-vaults";
import { MORPHO_V2_VAULTS } from "../../lib/yield-config/family-registry";
import { makeDlYieldPool } from "./yield-resolve.test-support";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { normalizeChainId } from "@shared/types/chain-identity";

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
    [`/v0/vaults-v2/${key}/apy/history?lookback=seven_days`, { params: row, data: [{ timestamp, apy: 0.02, apy_excluding_loss: 0.04 }] }],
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

it("resolves every curated MORPHO_V2_VAULTS pin together through unmocked buildMorphoFilters without aborting refresh", async () => {
  const filters = buildMorphoFilters();
  // GOLD/SILVER assets stay excluded from Morpho auto-discovery and MORPHO_V2_VAULTS.
  expect([...MORPHO_V2_VAULTS.values()]).not.toContain("xaut-tether");
  expect(resolveMorphoTrackedAsset(filters, "ethereum", "0x68749665ff8d2d112fa859aa293f07a622782f38")).toBeNull();

  const timestamp = Math.floor(Date.now() / 1000) - 60;
  const v2Directory: Array<{ chain_id: number; vault_address: string; asset_address: string; name: string }> = [];
  const replies = new Map<string, unknown>([
    ["/v0/vaults-v1?limit=1000", { data: [] }],
  ]);

  for (const [selector, stablecoinId] of MORPHO_V2_VAULTS.entries()) {
    const [chainIdStr, vaultAddress] = selector.split(":") as [string, string];
    const chainId = Number(chainIdStr);
    const chain = normalizeChainId(chainId)!;
    const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
    expect(meta, `${selector} -> ${stablecoinId}`).toBeDefined();
    const contract = meta!.contracts?.find((c) => normalizeChainId(c.chain) === chain && c.address);
    expect(contract, `${stablecoinId} on ${chain}`).toBeDefined();
    const assetAddress = contract!.address!.toLowerCase();
    const resolved = resolveMorphoTrackedAsset(filters, chain, assetAddress);
    expect(resolved?.stablecoinId, `${selector} (${stablecoinId})`).toBe(stablecoinId);

    const row = { chain_id: chainId, vault_address: vaultAddress, asset_address: assetAddress, name: `Vault ${stablecoinId}` };
    v2Directory.push(row);
    replies.set(`/v0/tokens/${chainId}:${assetAddress}/price`, {
      data: { chain_id: chainId, address: assetAddress, timestamp, price: 1 },
    });
    const totalAssets = (500_000n * 10n ** BigInt(resolved!.decimals)).toString();
    replies.set(`/v1/vaults-v2/${selector}/state`, {
      data: { chain_id: chainId, address: vaultAddress, last_accrual_timestamp: timestamp, total_assets: totalAssets },
    });
    replies.set(`/v0/vaults-v2/${selector}/apy/history?lookback=seven_days`, {
      params: row,
      data: [{ timestamp, apy: 0.04 }],
    });
  }
  replies.set("/v0/vaults-v2?limit=1000", { data: v2Directory });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = String(url).replace("https://api.morpho.org", "");
    const payload = replies.get(path);
    if (!payload) return new Response("not found", { status: 404 });
    return Response.json(payload);
  });

  const result = await fetchMorphoVaultSources(undefined, MORPHO_V2_VAULTS);
  expect(result.degraded).toBe(false);
  expect(result.degradedReason).toBeUndefined();
  expect(result.candidates).toHaveLength(MORPHO_V2_VAULTS.size);
  expect(new Set(result.candidates.map((c) => c.stablecoinId))).toEqual(new Set(MORPHO_V2_VAULTS.values()));
});

describe("getRankingStaleThresholdMs and getComparisonAnchorStaleThresholdMs", () => {
  it("resolves stale and anchor thresholds across source classes", () => {
    const day45 = 45 * 86_400_000;
    const cases: Array<[string, string, number]> = [
      ["price-derived", "price-derived", PRICE_DERIVED_STALE_THRESHOLD_MS],
      ["rate-derived", "rate-derived", RATE_DERIVED_STALE_THRESHOLD_MS],
      ["onchain", "onchain:sky-ssr", STALE_THRESHOLD_MS],
      ["onchain", "onchain:eutbl-spiko", BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000],
      ["onchain", "onchain:ustb-superstate", BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000],
      ["onchain", "onchain:earnusd-lido", SLOW_NAV_SOURCE_STALE_THRESHOLD_MS],
      ["onchain", "onchain:mglo-midas-fasanara", day45],
      ["onchain", "onchain:aa-falconx-mev-capital", day45],
      ["onchain", "aave-v3-onchain:ethereum:0xasset", SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS],
      ["onchain", "sparklend-onchain:ethereum:0xasset", SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS],
      ["onchain", "hyperlend-onchain:hyperevm:0xasset", SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS],
      ["onchain", "compound-v3:ethereum:0xasset", SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:beefy:ethereum:0x1", SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:morpho-vault:ethereum:0x1", MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:morpho-net:ethereum:0x1", STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:pendle:ethereum:0xpool", PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:hashnote-usyc", SLOW_NAV_SOURCE_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:re-protocol-reusd", SLOW_NAV_SOURCE_STALE_THRESHOLD_MS],
      ["protocol-api", "protocol-api:jltxx", BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC * 1000],
      ["defillama", "protocol-api:hashnote-usyc", STALE_THRESHOLD_MS],
    ];
    for (const [src, key, expected] of cases) expect(getRankingStaleThresholdMs(src, key), `${src}:${key}`).toBe(expected);
    expect(MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS).toBe(CRON_INTERVALS["sync-yield-supplemental"] * 2000);
    expect(getRankingAgingThresholdMs("protocol-api", "protocol-api:morpho-vault:ethereum:0x1")).toBe(21_600_000);
    expect(classifyYieldSourceAgeTier({ dataSource: "protocol-api", sourceKey: "protocol-api:jltxx",
      sourceAgeSeconds: (Date.parse("2026-12-29T00:55:00Z") - Date.parse("2026-12-24T00:00:00Z")) / 1000 })).toBe("aging");
    expect(classifyYieldSourceAgeTier({ dataSource: "protocol-api", sourceKey: "protocol-api:jltxx",
      sourceAgeSeconds: BUSINESS_DAY_NAV_SOURCE_MAX_AGE_SEC + 1 })).toBe("stale");
    const day90 = 90 * 86_400_000;
    for (const [src, key, expected] of [
      ["price-derived", "price-derived", day45], ["onchain", "onchain:test", 14 * 86_400_000],
      ["onchain", "onchain:mglo-midas-fasanara", day90], ["onchain", "onchain:aa-falconx-mev-capital", day90],
      ["onchain", "linked-variant:aa-falconx-mev-capital:onchain:aa-falconx-mev-capital", day90],
      ["onchain", "onchain:susdat-saturn", day45],
    ] as const) expect(getComparisonAnchorStaleThresholdMs(src, key), `${src}:${key}`).toBe(expected);

    // Monthly-epoch comparison anchor enforces 90d combined budget AND 15-45d epoch spacing separately.
    const now = 1_800_000_000;
    const day = 86_400;
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:aa-falconx-mev-capital",
      comparisonAnchorAgeSeconds: 55 * day, sourceObservedAt: now - 27 * day, comparisonAnchorObservedAt: now - 55 * day,
    })).toBe(false);
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:mglo-midas-fasanara",
      comparisonAnchorAgeSeconds: 90 * day, sourceObservedAt: now - 45 * day, comparisonAnchorObservedAt: now - 90 * day,
    })).toBe(false);
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:aa-falconx-mev-capital",
      comparisonAnchorAgeSeconds: 91 * day, sourceObservedAt: now - 46 * day, comparisonAnchorObservedAt: now - 91 * day,
    })).toBe(true);
    // Spacing outside [15d, 45d] fails even when total age is well below 90d.
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:aa-falconx-mev-capital",
      comparisonAnchorAgeSeconds: 40 * day, sourceObservedAt: now - 27 * day, comparisonAnchorObservedAt: now - 40 * day,
    })).toBe(true);
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:mglo-midas-fasanara",
      comparisonAnchorAgeSeconds: 60 * day, sourceObservedAt: now - 10 * day, comparisonAnchorObservedAt: now - 60 * day,
    })).toBe(true);
    // Missing comparison clock on a full monthly-epoch row fails closed; anchor-only seeds are exempt.
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:aa-falconx-mev-capital",
      comparisonAnchorAgeSeconds: null, sourceObservedAt: now - 5 * day, comparisonAnchorObservedAt: null,
    })).toBe(true);
    expect(isComparisonAnchorStale({
      dataSource: "onchain", sourceKey: "onchain:mglo-midas-fasanara",
      comparisonAnchorAgeSeconds: null, sourceObservedAt: now - 5 * day, comparisonAnchorObservedAt: null,
      observationKind: "anchor-only",
    })).toBe(false);
  });
});

describe("computeApyFromRate", () => {
  it("handles valid, invalid, overflowing and extreme rate annualization", () => {
    expect(computeApyFromRate(1.05, 1.05, 30)).toBe(0);
    expect(computeApyFromRate(0.99, 1.0, 7)).toBeLessThan(0);
    expect(computeApyFromRate(1.001, 1.0, 7)).toBeCloseTo(5.34, 0);
    expect(computeApyFromRate(1.05, 1.0, 30)).toBe(computeApyFromPrice(1.05, 1.0, 30));
    for (const [a, b, d, reason] of [
      [0, 1, 1, "invalid-input"], [1, 0, 1, "invalid-input"], [Infinity, 1, 7, "invalid-input"],
      [1, 1, 0, "invalid-window"], [1, 1, -1, "invalid-window"], [1, 1, NaN, "invalid-window"], [1, 1, Infinity, "invalid-window"],
      [1, 1e-20, 7, "non-finite-annualization"],
    ] as const) expect(computeApyFromRate(a, b, d)).toEqual({ reason });
    expect(computeApyFromPrice(1, 1e-20, 7)).toEqual({ reason: "non-finite-annualization" });
    for (const [rate, prev, days] of [[1.02, 1, 3], [1.02117, 0.990602, 182 / 24]] as const) {
      const apy = computeApyFromRate(rate, prev, days);
      expect(apy).toBeGreaterThan(DETERMINISTIC_APY_SANITY_MAX);
      expect(isDeterministicApyWithinSanityBounds(apy as number)).toBe(false);
    }
    expect(isDeterministicApyWithinSanityBounds(5)).toBe(true);
    expect(isDeterministicApyWithinSanityBounds(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("scoreYieldPys null reason ladder", () => {
  it("classifies null reasons across inputs, scaling, benchmarks and envelope", () => {
    const base = { apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1 as number | null, scalingFactor: 8, nullReason: null };
    const cases: Array<[Partial<typeof base> & { benchmarkRate?: number; benchmarkCurrency?: string; usdBenchmarkRate?: number }, string | null]> = [
      [{}, null], [{ apy30d: 0 }, "apy-non-positive"], [{ apy30d: -1 }, "apy-non-positive"],
      [{ apy30d: Number.NaN }, "missing-inputs"], [{ scalingFactor: 0 }, "scaling-invalid"],
      [{ scalingFactor: Number.NaN }, "scaling-invalid"], [{ apy30d: 0.1, benchmarkRate: 100 }, "effective-yield-non-positive"],
      [{ apy30d: 301 }, "missing-inputs"], [{ benchmarkRate: -1e308, benchmarkCurrency: "EUR", usdBenchmarkRate: 1e308 }, "missing-inputs"],
      [{ apyVarianceScore: null }, "missing-inputs"],
    ];
    for (const [over, expected] of cases) expect(scoreYieldPys({ ...base, ...over }).pysNullReason).toBe(expected);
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

describe("selectVariantDlPool", () => {
  it.each(["thusd-theo"])("rejects deposit-matched PT and LP markets for %s wrappers", (id) => {
    const variant = YIELD_VARIANT_MAP[id];
    for (const project of ["pendle-v2", "spectra-v2"]) {
      for (const symbol of [variant.variantSymbol, `PT-${variant.variantSymbol}`]) {
        const tokenization = makeDlYieldPool({ pool: "tokenization", symbol, project, underlyingTokens: [variant.variantAddress!] });
        expect(selectVariantDlPool(variant, [tokenization]).selected).toBeNull();
      }
    }
    const nativeWrapper = makeDlYieldPool({
      pool: "native-wrapper",
      symbol: variant.variantSymbol,
      project: "native-wrapper",
      stablecoin: false,
      underlyingTokens: [variant.variantAddress!],
    });
    expect(selectVariantDlPool(variant, [nativeWrapper]).selected)
      .toBe(nativeWrapper);
    expect(selectVariantDlPool(variant, [{ ...nativeWrapper, symbol: "DIFFERENT-RECEIPT" }]).selected)
      .toBeNull();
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
      pool: "wrapper",
      symbol: variant.variantSymbol,
      underlyingTokens: addresses == null ? addresses : [...addresses],
    });
    const result = selectVariantDlPool(variant, [wrapper]).selected;
    expect(result).toBe(matches ? wrapper : null);
  });

  it("does not cross-contaminate variant symbols that are prefixes of other symbols", () => {
    // sUSDa must NOT match sUSDai — that's a different token
    const variant = { variantSymbol: "sUSDa" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-susdai", symbol: "sUSDai", stablecoin: false, tvlUsd: 200_000_000, apy: 6.77, apyBase: 6.77 }),
      makeDlYieldPool({ pool: "uuid-susda", symbol: "sUSDa", stablecoin: false, tvlUsd: 50_000_000, apy: 4.5, apyBase: 4.5 }),
    ];

    const result = selectVariantDlPool(variant, dlPools).selected;
    expect(result?.pool).toBe("uuid-susda");
    expect(result?.apy).toBe(4.5);
  });

  it("uses variant chain and address before symbol fallback", () => {
    const variant = {
      variantSymbol: "sTEST",
      variantChain: "ethereum",
      variantAddress: "0xdef",
    };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-wrong-chain", chain: "Base", symbol: "sTEST", stablecoin: false, tvlUsd: 50_000_000, apy: 6, apyBase: 6, underlyingTokens: ["0xdef"] }),
      makeDlYieldPool({ pool: "uuid-correct", symbol: "sTEST", stablecoin: false, tvlUsd: 10_000_000, underlyingTokens: ["0xdef"] }),
    ];

    const result = selectVariantDlPool(variant, dlPools).selected;
    expect(result?.pool).toBe("uuid-correct");
  });

  it("uses variantProject to disambiguate same-address wrapper venues", () => {
    const variant = {
      variantSymbol: "sTEST",
      variantChain: "ethereum",
      variantAddress: "0xdef",
      variantProject: "native-wrapper",
    };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-native", project: "native-wrapper", symbol: "sTEST", stablecoin: false, tvlUsd: 40_000_000, apy: 5.2, apyBase: 5.2, underlyingTokens: ["0xdef"] }),
      makeDlYieldPool({ pool: "uuid-lending", project: "morpho-v1", symbol: "sTEST", stablecoin: false, tvlUsd: 25_000_000, apy: 6.1, apyBase: 6.1, underlyingTokens: ["0xdef"] }),
    ];

    const result = selectVariantDlPool(variant, dlPools).selected;
    expect(result?.pool).toBe("uuid-native");
    expect(result?.apy).toBe(5.2);
  });

  it("skips ambiguous variant symbol matches when no stronger identity exists", () => {
    const variant = { variantSymbol: "sTEST", variantChain: "ethereum" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-a", symbol: "sTEST", stablecoin: false, tvlUsd: 10_000_000 }),
      makeDlYieldPool({ pool: "uuid-b", symbol: "sTEST", stablecoin: false, tvlUsd: 9_000_000, apy: 4, apyBase: 4 }),
    ];

    const result = selectVariantDlPool(variant, dlPools).selected;
    expect(result).toBeNull();
  });
});

describe("matchAllDlPools", () => {
  it("matches Layer 1 native pool by UUID from poolMap", () => {
    const poolMap = { "usde-ethena": "uuid-123" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-123", symbol: "USDe", tvlUsd: 5_000_000_000, apy: 12.4, apyBase: 10.2, apyReward: 2.2 }),
      makeDlYieldPool({ pool: "uuid-other", symbol: "USDe", tvlUsd: 100_000, apy: 3.0, apyBase: 3.0 }),
    ];

    const result = matchAllDlPools("usde-ethena", "USDe", dlPools, poolMap);
    expect(result).toHaveLength(1);
    expect(result[0].pool).toBe("uuid-123");
    expect(result[0].apy).toBe(12.4);
  });

  it("excludes Layer 1 pool with exposure !== single", () => {
    const poolMap = { "test-coin": "uuid-multi" };
    const dlPools = [
      makeDlYieldPool({ pool: "uuid-multi", symbol: "TEST", exposure: "multi", tvlUsd: 1_000_000 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, poolMap);
    expect(result).toHaveLength(0);
  });

  it("returns empty array when dlPools is empty", () => {
    const result = matchAllDlPools("test-coin", "TEST", [], { "test-coin": "uuid-1" });
    expect(result).toHaveLength(0);
  });

  it("keeps the native lane unavailable when its curated UUID is missing", () => {
    const poolMap = { "test-coin": "missing-uuid-123" };
    const dlPools = [
      makeDlYieldPool({ pool: "other-uuid", symbol: "TEST", tvlUsd: 1_000_000 }),
    ];

    const result = matchAllDlPools("test-coin", "TEST", dlPools, poolMap);
    expect(result).toEqual([]);
  });

  it("skips Layer 3 symbol fallback for symbols shorter than 4 chars", () => {
    const pools = [
      { pool: "p1", symbol: "USDH", project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3, apyReward: null, exposure: "single", stablecoin: true },
      { pool: "p2", symbol: "USDT", project: "test", tvlUsd: 10e6, apy: 2, apyBase: 2, apyReward: null, exposure: "single", stablecoin: true },
    ];
    // "USD" is 3 chars and should not match anything through fallback symbol matching.
    const result = matchAllDlPools("no-static-match", "USD", pools, {});
    expect(result).toHaveLength(0);
  });

  it.each([["usdh-test", "USDH", "FEUSDH"], ["usdplus-streamflow", "USD+", "USD+"]])("rejects substring/gap matches: %s", (id, symbol, poolSymbol) => {
    const pools = [
      makeDlYieldPool({ pool: "p1", symbol: poolSymbol, project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3 }),
    ];

    const result = matchAllDlPools(id, symbol, pools, {});
    expect(result).toHaveLength(0);
  });

  it("rejects a differently named receipt even when its deposit asset matches", () => {
    const pools = [
      makeDlYieldPool({ pool: "p1", symbol: "FEUSDH", project: "test", tvlUsd: 5e6, apy: 3, apyBase: 3, underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111"] }),
    ];

    const result = matchAllDlPools("usdh-test", "USDH", pools, {}, {
      contractAddresses: ["0x111111A1A0667d36Bd57c0A9f569b98057111111"],
    });
    expect(result).toEqual([]);
  });

  it("never adopts a yield-tokenization PT market as the wrapper's own Layer 3 source", () => {
    const susn = "0xe24a3dc889621612422a64e6388927901608b91d";
    const pools = [
      makeDlYieldPool({ pool: "pt-market", symbol: "SUSN", project: "pendle-v2", tvlUsd: 1_178_153, apy: 8.69, apyBase: 8.69, underlyingTokens: [susn] }),
      makeDlYieldPool({ pool: "spectra-pt", symbol: "SUSN", project: "spectra-v2", tvlUsd: 2_000_000, apy: 9.1, apyBase: 9.1, underlyingTokens: [susn] }),
      makeDlYieldPool({ pool: "native", symbol: "SUSN", project: "noon", tvlUsd: 900_000, apy: 7.4, apyBase: 7.4, underlyingTokens: [susn] }),
    ];
    const options = { contractAddresses: ["0xE24a3DC889621612422A64E6388927901608B91D"] };

    expect(matchAllDlPools("susn-noon", "sUSN", pools, {}, options).map((match) => match.pool)).toEqual(["native"]);
    expect(matchAllDlPools("susn-noon", "sUSN", pools.slice(0, 2), {}, options)).toEqual([]);
  });

  it("rejects a multi-asset vault whose underlying set only contains the coin (B19)", () => {
    const pools = [
      makeDlYieldPool({
        pool: "a5f9e3ff",
        symbol: "vault",
        project: "yearn",
        tvlUsd: 8e6,
        apy: 27.7,
        apyBase: 27.7,
        underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111", "0x222222b2b0667d36bd57c0a9f569b98057222222"],
      }),
    ];

    const result = matchAllDlPools("dusd-alto", "DUSD", pools, {}, {
      contractAddresses: ["0x111111A1A0667d36Bd57c0A9f569b98057111111"],
    });
    expect(result).toHaveLength(0);
  });

  it("fails closed when same-chain same-symbol evidence is ambiguous in Layer 3", () => {
    const trackedContract = "0x50bd66d59911f5e086ec87ae43c811e0d059dd11";
    const pools = [
      makeDlYieldPool({
        pool: "sbold-holder-market",
        project: "k3-capital",
        symbol: "sBOLD",
        tvlUsd: 12_000_000,
        apy: 4.8,
        apyBase: 4.8,
        underlyingTokens: [trackedContract],
      }),
      makeDlYieldPool({
        pool: "sbold-unattributed-venue",
        project: "test-lending",
        symbol: "sBOLD",
        tvlUsd: 2_100_000,
        apy: 7.3,
        apyBase: 7.3,
      }),
    ];

    // The address-corroborated pool is rejected for same-chain ambiguity; the
    // no-evidence sibling must not be adopted in its place.
    const result = matchAllDlPools("sbold-k3-capital", "sBOLD", pools, {}, {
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
      makeDlYieldPool({ pool: "p5", symbol: "FEUSDH", project: "aave-v3", tvlUsd: 12_000_000, apy: 4.2, apyBase: 4.2, underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111"] }),
    ];

    const result = findBestLendingPool("USDH", poolsWithUnderlying, allowlist, {
      contractAddresses: ethereum("0x111111a1a0667d36bd57c0a9f569b98057111111"),
    });
    expect(result).not.toBeNull();
    expect(result!.pool).toBe("p5");
  });

  it("rejects a multi-asset vault that merely contains the coin's address (B19)", () => {
    const poolsWithUnderlying = [...pools, makeDlYieldPool({ pool: "a5f9e3ff", symbol: "yvDUSD", project: "aave-v3", tvlUsd: 50_000_000, apy: 27.7, apyBase: 27.7, underlyingTokens: ["0x111111a1a0667d36bd57c0a9f569b98057111111", "0x333333c3c0667d36bd57c0a9f569b98057333333"] })];
    expect(findBestLendingPool("DUSD", poolsWithUnderlying, allowlist, { contractAddresses: ethereum("0x111111a1a0667d36bd57c0a9f569b98057111111") })).toBeNull();
  });

  it("prefers address match over exact symbol when both are available", () => {
    const poolsWithUnderlying = [...pools, makeDlYieldPool({ pool: "p5", symbol: "USDH", project: "aave-v3", tvlUsd: 50_000_000, apy: 3.4, apyBase: 3.4, underlyingTokens: ["0xdef"] }), makeDlYieldPool({ pool: "p6", symbol: "FEUSDH", project: "aave-v3", tvlUsd: 25_000_000, apy: 4.8, apyBase: 4.8, underlyingTokens: ["0xabc"] })];
    expect(findBestLendingPool("USDH", poolsWithUnderlying, allowlist, { contractAddresses: ethereum("0xabc") })?.pool).toBe("p6");
  });

  it("applies optional min APY and TVL quality gates", () => {
    expect(findBestLendingPool("USDT", pools, allowlist, { minApy: 3.1, minTvlUsd: 15_000_000 })).toBeNull();
  });

  it("does not fall back to a ticker after supplied addresses contradict the asset", () => {
    const c = [makeDlYieldPool({ symbol: "USDH", project: "aave-v3", underlyingTokens: ["0xdef"] })], opts = { contractAddresses: ethereum("0xabc") };
    expect(findBestLendingPool("USDH", c, allowlist, opts)).toBeNull();
    expect(findBestLendingPool("USDH", [{ ...c[0], underlyingTokens: null }], allowlist, opts)).not.toBeNull();
    expect(findBestLendingPool("USDH", [{ ...c[0], underlyingTokens: ["0xabc", "0xdef"] }], allowlist, opts)).toBeNull();
  });

  it("matches Hyperliquid L1 pools carrying 20-byte EVM addresses against hyperevm contracts", () => {
    const addr = "0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70";
    const pool = makeDlYieldPool({ pool: "2bae7cf8", symbol: "FEUSD", project: "aave-v3", chain: "Hyperliquid L1", underlyingTokens: [addr] });
    const resolved: ResolvedYieldEntry[] = [{ id: "test", symbol: pool.symbol, yield: { ...pool, currentApy: 5, dataSource: "defillama", sourcePool: pool.pool, sourceKey: pool.pool, exchangeRate: null, sourceTvlUsd: pool.tvlUsd } }];
    appendPoolFamilyYieldSources({ resolved, dlPools: [pool], supplementalCandidates: [], stablecoinSupplyMapState: "ok", stablecoinSupplyById: new Map(), safetySnapshotAvailable: true, safetyScores: new Map() });
    expect(resolved[0].yield?.chain).toBe("hyperevm");
    for (const chain of ["hyperevm", "hyperliquid"]) {
      const options = { chainFilter: new Set([chain]), contractAddresses: new Map([[chain, new Set([addr])]]) };
      expect(findBestLendingPool("FEUSD", [pool], allowlist, options)?.pool).toBe(pool.pool);
      expect(matchAllDlPools("test", "FEUSD", [pool], {}, options)).toHaveLength(1);
    }
    expect(findBestLendingPool("FEUSD", [pool], allowlist, { contractAddresses: new Map([["hyperevm", new Set(["other"])], ["hyperliquid", new Set([addr])]]) })).toBeNull();
    expect(findBestLendingPool("FEUSD", [pool], allowlist, { contractAddresses: ethereum(addr) })).toBeNull();
  });

  it("requires HyperEVM evidence for the Monetrix savings pin", () => {
    const id = "usdm-monetrix", pool = makeDlYieldPool({ pool: "7bc0e89a-cec0-50e9-b371-e6cb66a80098", project: "monetrix-usdm", symbol: "SUSDM", underlyingTokens: ["0xE2d2959f89B6389DeB624bF076Fe7D9E5401f377"] });
    const resolve = (chain: string) => {
      const resolved: ResolvedYieldEntry[] = [];
      appendPoolFamilyYieldSources({ resolved, dlPools: [{ ...pool, chain }], supplementalCandidates: [], stablecoinSupplyMapState: "ok", stablecoinSupplyById: new Map([[id, 2e6]]), safetySnapshotAvailable: true, safetyScores: new Map() });
      return resolved.find(entry => entry.id === id)?.yield;
    };
    expect(resolve("Hyperliquid L1")).toMatchObject({ sourceKey: pool.pool, chain: "hyperevm" });
    expect(resolve("Ethereum")).toBeUndefined();
  });

  it("respects symbol-match, reserved, blocked and Resolv/USR filters", () => {
    expect(findBestLendingPool("USDT", pools, allowlist, { allowSymbolMatch: () => false })).toBeNull();
    expect(findBestLendingPool("USDT", pools, allowlist, { reservedPoolIds: new Set(["p2"]) })?.pool).toBe("p1");
    expect(findBestLendingPool("USDT", pools, allowlist, { isBlockedPool: (p) => p.pool === "p2" })?.pool).toBe("p1");
    expect(findBestLendingPool("USDC", [makeDlYieldPool({ pool: "blocked", symbol: "USDC", project: "aave-v3", poolMeta: "Resolv USDC", tvlUsd: 50_000_000, apy: 8, apyBase: 8 }), makeDlYieldPool({ pool: "safe", symbol: "USDC", project: "aave-v3", poolMeta: "Core USDC", tvlUsd: 5_000_000, apy: 4, apyBase: 4 })], allowlist)?.pool).toBe("safe");
  });
});

describe("isBlockedYieldOpportunitySource", () => {
  it.each([
    ["radiant-v2", "any", true], ["sovryn-dex", "any", true], ["loopscale", "any", true], ["loopscale-lending", "any", true],
    ["truefi", "ca6ed758-967b-46ec-9e88-8fe50d7cc188", true], ["truefi", "replacement", true], ["brila", "replacement", false],
    ["brila", "ca6ed758-967b-46ec-9e88-8fe50d7cc188", true], ["blend-pools-v2", "ecf788e3-d2ef-4fdd-9ece-8a2d96226ddf", true], ["blend-pools-v2", "v2.1", false],
  ] as const)("scopes the reviewed %s hold to pool %s", (project, pool, blocked) => {
    expect(isBlockedYieldOpportunitySource({ project, pool })).toBe(blocked);
  });

  it("matches Resolv/USR aliases and ignores unrelated venues", () => {
    for (const row of [{ yieldSource: "Morpho: Resolv USDC" }, { yieldSource: "Vault using stUSR" }, { poolMeta: "wstUSR market" }]) expect(isBlockedYieldOpportunitySource(row)).toBe(true);
    for (const row of [{ yieldSource: "Aave v3 (ethereum)" }, { poolMeta: "Core USDC" }]) expect(isBlockedYieldOpportunitySource(row)).toBe(false);
  });
});

describe("findBestLendingPool with chain scope", () => {
  it.each([["Solana", "kamino-lend", new Set(["Ethereum"]), undefined], ["Ethereum", "aave-v3", new Set(["Ethereum"]), "Ethereum"], ["Solana", "kamino-lend", undefined, "Solana"]] as const)(
    "matches %s within chain filter %j %j", (chain, project, chainFilter, expected) => {
      expect(findBestLendingPool("USDC", [makeDlYieldPool({ chain, project, symbol: "USDC" })], LENDING_PROTOCOL_ALLOWLIST, { chainFilter })?.chain).toBe(expected);
    });
});

describe("parseWarningSignals", () => {
  it("handles absent, valid, mixed and malformed warning_signals", () => {
    for (const raw of [null, undefined, "", " \t\n", "[]"]) expect(parseWarningSignals(raw)).toEqual([]);
    expect(parseWarningSignals('["yield-spike","tvl-outflow"]')).toEqual(["yield-spike", "tvl-outflow"]);
    expect(parseWarningSignals('[1, "yield-spike", null, true]')).toBeNull();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const [raw, msg] of [["{not valid json", "[yield-sync] failed to parse warning_signals"], ['{"key": "value"}', "[yield-sync] warning_signals is not an array"]]) {
      expect(parseWarningSignals(raw)).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(msg));
    }
  });
});
