import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type * as TrackedUtilsModule from "@shared/lib/tracked-stablecoin-utils";
import type * as StablecoinRegistryModule from "@shared/lib/stablecoins/registry";

vi.mock("@shared/lib/tracked-stablecoin-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof TrackedUtilsModule>();
  const registry = await vi.importActual<typeof StablecoinRegistryModule>("@shared/lib/stablecoins/registry");
  return {
    ...actual,
    // A small cohort keeps the resolver from walking the full catalog. Each coin
    // exercises one identity path: Layer-3 venue skips, a pinned issuer pool, a
    // reviewed vault share whose own venue is the matched project, and the Wave
    // 3B custom Tier-1 readers with their pinned DeFiLlama TVL pools.
    ACTIVE_YIELD_BEARING_STABLECOINS: [
      "eutbl-spiko",
      "susd-solayer",
      "apyusd-apyx",
      "sbold-k3-capital",
      "susde-ethena",
      "usdo-openeden",
      "fxsave-f-x-protocol",
      "aa-falconx-mev-capital",
      "asusdf-astherus",
      "susd1plus-lorenzo",
      "steakusdc-steakhouse-base",
      "mglo-midas-fasanara",
      "onyc-onre",
      "steakeurcv-steakhouse",
    ].map((id) => registry.TRACKED_META_BY_ID.get(id)!),
  };
});
vi.mock("@shared/lib/yield-source-risk-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/lib/yield-source-risk-registry")>();
  return {
    ...actual,
    // Every production reviewed child with a lending venue now carries a pool pin
    // or a Tier-1 reader, so Layer 3 can no longer reach its own-venue rule. A
    // synthetic review on the unpinned cohort coin keeps that rule testable.
    YIELD_VARIANT_CHILD_VENUE_PROTOCOLS: { ...actual.YIELD_VARIANT_CHILD_VENUE_PROTOCOLS, "eutbl-spiko": "centrifuge" },
  };
});
vi.mock("../sources-optional", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sources-optional")>();

  return {
    ...actual,
    TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID: new Map(),
    STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: [],
  };
});
vi.mock("../state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state")>();

  return {
    ...actual,
    getPriceDerivedApy: vi.fn(async () => null),
  };
});

import { DAY_SECONDS } from "@shared/lib/time-constants";
import { YIELD_POOL_MAP } from "../../../lib/yield-config/yield-config-pools";
import { computeApyFromRate } from "../../yield-helpers";
import { appendLinkedVariantParentYieldSources } from "../resolve-linked-variants";
import { resolveYieldSources } from "../resolve";
import { resolveTrackedYieldSources } from "../resolve-observations";
import { evaluateYieldSourcesCooperative } from "../evaluation";
import { buildYieldSourceRisk } from "../source-risk";
import { getPriceDerivedApy } from "../state";
import type { DlPool, ResolvedYieldEntry } from "../types";
import { baseEvaluationInput, freshUsdBenchmark } from "../../__tests__/yield-evaluation.test-support";

const START_SEC = 1_783_641_600;

function pool(overrides: Partial<DlPool>): DlPool {
  return {
    pool: "pool-1",
    symbol: "USDC",
    chain: "Ethereum",
    project: "unrelated-issuer",
    tvlUsd: 2_000_000,
    apy: 5,
    apyBase: 5,
    apyReward: null,
    apyMean30d: 5,
    stablecoin: true,
    exposure: "single",
    underlyingTokens: null,
    ...overrides,
  };
}

async function resolvePools(
  dlPools: DlPool[],
  onChainRates: Map<string, { rate: number; sourceObservedAt: number; sourceTvlUsd?: number | null }> = new Map(),
  previousRates: Array<{ stablecoin_id: string; exchange_rate: number; recorded_at: number }> = [],
): Promise<ResolvedYieldEntry[]> {
  const db = previousRates.length > 0
    ? mockD1([{ match: "pharos:yield-sync:tier1-previous-rate", rows: previousRates }])
    : mockD1();
  const { resolved } = await resolveTrackedYieldSources({
    db,
    startSec: START_SEC,
    sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS,
    dlPools,
    onChainRates,
    safetyScores: new Map(),
    riskFreeRates: {
      ...baseEvaluationInput().riskFreeRates,
      USD: freshUsdBenchmark(START_SEC),
      EUR: { ...freshUsdBenchmark(START_SEC), key: "EUR" as const, currency: "EUR" },
    },
  });
  return resolved;
}

async function evaluate(entries: ResolvedYieldEntry[], ids: string[]) {
  return evaluateYieldSourcesCooperative(baseEvaluationInput({
    resolved: entries,
    startSec: START_SEC,
    safetyScores: new Map(ids.map((id) => [id, { score: 80, grade: "B+" }])),
    stablecoinSupplyById: new Map(ids.map((id) => [id, 10_000_000])),
    dlPoolsMeta: { mode: "dex-cache", updatedAt: START_SEC, ageSeconds: 0, poolCount: 1, fallbackMode: null },
    riskFreeRates: {
      ...baseEvaluationInput().riskFreeRates,
      USD: freshUsdBenchmark(START_SEC),
      EUR: { ...freshUsdBenchmark(START_SEC), key: "EUR" as const, currency: "EUR" },
    },
  }), { yieldToEventLoop: () => Promise.resolve() });
}

function hasSource(entries: ResolvedYieldEntry[], stablecoinId: string, sourcePool: string): boolean {
  return entries.some((entry) => entry.id === stablecoinId && entry.yield?.sourceKey === sourcePool);
}

beforeEach(() => {
  vi.mocked(getPriceDerivedApy).mockClear();
  vi.mocked(getPriceDerivedApy).mockResolvedValue(null);
});

it.each([
  "0x23346b04a7f55b8760e5860aa5a77383d63491cd",
  "0x0000000000000000000000000000000000000001",
])("withholds K3 sBOLD vault %s before projecting it onto BOLD", async (sourcePool) => {
  const startSec = Date.parse("2026-11-26T01:00:00Z") / 1000;
  vi.mocked(getPriceDerivedApy).mockResolvedValue({ apy: 8, sourceObservedAt: startSec, comparisonAnchorObservedAt: startSec - 14 * DAY_SECONDS });
  const { resolved } = await resolveYieldSources({
    db: mockD1(), startSec, sevenDaysAgoSec: startSec - 7 * DAY_SECONDS,
    dlPools: [], onChainRates: new Map(), safetyScores: new Map(), safetySnapshotAvailable: true,
    riskFreeRates: baseEvaluationInput().riskFreeRates,
    stablecoinSupplyById: new Map([["bold-liquity", 10_000_000]]), stablecoinSupplyMapState: "ok",
    supplementalCandidates: [{ stablecoinId: "sbold-k3-capital", symbol: "sBOLD", yield: {
      sourceKey: `protocol-api:k3:ethereum:${sourcePool}`, currentApy: 8, apyBase: 8, apyReward: null, sourcePool,
      exchangeRate: null, sourceTvlUsd: 2_000_000, dataSource: "protocol-api", yieldType: "lending-vault",
    } }],
  });
  expect(getPriceDerivedApy).toHaveBeenCalledWith(expect.anything(), "sbold-k3-capital", undefined);
  expect(resolved.some(({ id, yield: source }) =>
    source && (id === "sbold-k3-capital" || source.sourceKey.includes("linked-variant:sbold-k3-capital:"))
  )).toBe(false);
});

describe("Layer 3 never adopts a lending-venue pool", () => {
  it.each([3.4, 0])("skips a Project 0 Solana market at %s% instead of publishing a sUSD venue row", async (apy) => {
    const projectZeroPool = pool({
      pool: "a16d8967-12a0-458e-9b9f-7e9bd5fed450",
      symbol: "sUSD",
      chain: "Solana",
      project: "project-0",
      tvlUsd: 59_824,
      apy,
      apyBase: apy,
      underlyingTokens: ["susdabGDNbhrnCa6ncrYo81u4s9GM8ecK2UwMyZiq4X"],
    });
    const resolved = await resolvePools([projectZeroPool]);

    expect(hasSource(resolved, "susd-solayer", projectZeroPool.pool)).toBe(false);
  });

  it("skips a Kamino market and projects nothing onto apxUSD", async () => {
    const kaminoPool = pool({
      pool: "675dcb0e-d8d7-5930-93d6-ccde2777466c",
      symbol: "apyUSD",
      chain: "Solana",
      project: "kamino-lend",
      tvlUsd: 783_622,
      apy: 0,
      apyBase: 0,
      underlyingTokens: ["Ex8hKasfFCfj3yGuN5TyYRUjHePgVs3uYUJRT8geT7rv"],
    });
    const resolved = await resolvePools([kaminoPool]);

    expect(hasSource(resolved, "apyusd-apyx", kaminoPool.pool)).toBe(false);
    expect(resolved.some((entry) => entry.id === "apyusd-apyx" && entry.yield != null)).toBe(false);
    expect(appendLinkedVariantParentYieldSources(resolved)).toBe(0);
    expect(resolved.some((entry) => entry.id === "apxusd-apyx")).toBe(false);
  });

  it("runs the price-derived native fallback when the only DeFiLlama match is a skipped venue pool", async () => {
    const kaminoPool = pool({
      pool: "675dcb0e-d8d7-5930-93d6-ccde2777466c",
      symbol: "apyUSD",
      chain: "Solana",
      project: "kamino-lend",
      tvlUsd: 783_622,
      apy: 3.2,
      apyBase: 3.2,
      underlyingTokens: ["Ex8hKasfFCfj3yGuN5TyYRUjHePgVs3uYUJRT8geT7rv"],
    });
    vi.mocked(getPriceDerivedApy).mockResolvedValueOnce({
      apy: 9.2,
      sourceObservedAt: START_SEC,
      comparisonAnchorObservedAt: START_SEC - 14 * DAY_SECONDS,
    });
    const resolved = await resolvePools([kaminoPool]);

    expect(hasSource(resolved, "apyusd-apyx", kaminoPool.pool)).toBe(false);
    const fallback = resolved.find(
      (entry) => entry.id === "apyusd-apyx" && entry.yield?.dataSource === "price-derived",
    );
    expect(fallback?.yield).toMatchObject({
      currentApy: 9.2,
      sourceKey: "price-derived",
    });
  });

  it("keeps a reviewed vault share's own venue when the pool project matches", async () => {
    // A Tier-1 rate config skips Layer 3 entirely (gtUSDCp moved to the reader on
    // 2026-12-06), so the rule is exercised through the synthetic centrifuge review.
    const vaultPool = pool({
      pool: "eutbl-centrifuge-market",
      symbol: "EUTBL",
      chain: "Ethereum",
      project: "centrifuge",
      tvlUsd: 23_000_000,
      apy: 4.6,
      apyBase: 4.6,
      underlyingTokens: ["0xa0769f7a8fc65e47de93797b4e21c073c117fc80"],
    });
    const resolved = await resolvePools([vaultPool]);
    const row = resolved.find((entry) => entry.id === "eutbl-spiko" && entry.yield?.sourceKey === vaultPool.pool);

    expect(row?.yield).toMatchObject({
      dataSource: "defillama",
      yieldType: "nav-appreciation",
    });
    const evaluated = (await evaluate(resolved, ["eutbl-spiko"])).evaluatedSources.find(
      (source) => source.id === "eutbl-spiko" && source.sourceKey === vaultPool.pool,
    );
    expect(evaluated?.yieldSource).toBe("Spiko EU T-Bills MMF (Eurozone Treasury bill NAV)");
  });

  it("keeps a Layer 3 match native when its project is not a lending venue", async () => {
    const issuerPool = pool({
      pool: "spiko-eutbl-pool",
      symbol: "EUTBL",
      chain: "Ethereum",
      project: "spiko",
      tvlUsd: 900_000_000,
      apy: 2.3,
      apyBase: 2.3,
      underlyingTokens: ["0xa0769f7a8fc65e47de93797b4e21c073c117fc80"],
    });
    const resolved = await resolvePools([issuerPool]);
    const row = resolved.find((entry) => entry.id === "eutbl-spiko" && entry.yield?.sourceKey === issuerPool.pool);

    expect(row?.yield).toMatchObject({
      dataSource: "defillama",
      yieldType: "nav-appreciation",
    });
  });
});

describe("curated native identities", () => {
  it("keeps a pinned native pool's own label and type", async () => {
    const nativePool = pool({
      pool: YIELD_POOL_MAP["susde-ethena"]!,
      symbol: "sUSDe",
      chain: "Ethereum",
      project: "ethena",
      tvlUsd: 500_000_000,
      apy: 5,
      apyBase: 5,
    });
    const resolved = await resolvePools([nativePool]);
    const row = resolved.find((entry) => entry.id === "susde-ethena" && entry.yield?.sourceKey === nativePool.pool);

    expect(row?.yield).toMatchObject({
      dataSource: "defillama",
      yieldType: "nav-appreciation",
      sourcePool: YIELD_POOL_MAP["susde-ethena"],
    });
    expect(row?.yield?.yieldSource).toBeUndefined();
  });

  it("resolves USDO from its pinned native pool, not a deposited openeden-usdo market", async () => {
    const pinnedPoolId = YIELD_POOL_MAP["usdo-openeden"];
    expect(pinnedPoolId).toBe("85d9b9d3-3ca0-410c-bde0-d8ab07fe21c3");

    const bscPool = pool({
      pool: pinnedPoolId!,
      symbol: "USDO",
      chain: "BSC",
      project: "openeden-usdo",
      tvlUsd: 144_368,
      apy: 3.45346,
      apyBase: 3.45346,
    });
    // Layer 3 would previously pick the larger Ethereum instrument; the pin
    // keeps USDO on the BSC pool it published before venue matches were skipped.
    const largerEthereumPool = pool({
      pool: "f083596e-032d-4d6b-a7a8-1836d3f99bcd",
      symbol: "USDO",
      chain: "Ethereum",
      project: "openeden-usdo",
      tvlUsd: 12_600_000,
      apy: 3.1,
      apyBase: 3.1,
      underlyingTokens: ["0x8238884ec9668ef77b90c6dff4d1a9f4f4823bfe"],
    });
    const resolved = await resolvePools([bscPool, largerEthereumPool]);
    const usdoRows = resolved.filter((entry) => entry.id === "usdo-openeden");

    expect(usdoRows).toHaveLength(1);
    expect(usdoRows[0]?.yield).toMatchObject({
      dataSource: "defillama",
      yieldType: "rebase",
      sourcePool: pinnedPoolId,
    });
    const evaluated = (await evaluate(resolved, ["usdo-openeden"])).evaluatedSources.find(
      (source) => source.id === "usdo-openeden" && source.sourceKey === pinnedPoolId,
    );
    expect(evaluated?.yieldSource).toBe("OpenEden USDO daily rebase");
  });
});

describe("Wave 3B custom Tier-1 readers and reviewed native pools", () => {
  it("joins pinned-pool TVL onto the custom readers and keeps the DeFiLlama row as an alternative", async () => {
    const fxsavePool = pool({
      pool: YIELD_POOL_MAP["fxsave-f-x-protocol"]!,
      symbol: "FXSAVE",
      chain: "Ethereum",
      project: "concentrator",
      tvlUsd: 21_404_342,
      apy: 7.28,
      apyBase: null,
      apyReward: null,
      stablecoin: false,
      underlyingTokens: ["0x65c9a641afceb9c0e6034e558a319488fa0fa3be"],
    });
    const falconxPool = pool({
      pool: YIELD_POOL_MAP["aa-falconx-mev-capital"]!,
      symbol: "USDC",
      chain: "Ethereum",
      project: "pareto-credit",
      tvlUsd: 138_989_108,
      apy: 8.07,
      apyBase: 8.07,
    });
    const rates = new Map([
      ["fxsave-f-x-protocol", { sourceObservedAt: START_SEC, rate: 1.135097512685157128, sourceTvlUsd: null }],
      ["asusdf-astherus", { sourceObservedAt: START_SEC, rate: 1.07324500978628294 }],
      ["susd1plus-lorenzo", { sourceObservedAt: START_SEC, rate: 1.03559329 }],
    ]);
    const previousRates = [
      { stablecoin_id: "fxsave-f-x-protocol", exchange_rate: 1.1348705, recorded_at: START_SEC - 7 * DAY_SECONDS },
      { stablecoin_id: "asusdf-astherus", exchange_rate: 1.0731, recorded_at: START_SEC - 7 * DAY_SECONDS },
      { stablecoin_id: "susd1plus-lorenzo", exchange_rate: 1.0354, recorded_at: START_SEC - 7 * DAY_SECONDS },
    ];
    const resolved = await resolvePools([fxsavePool, falconxPool], rates, previousRates);

    // The reader rate is the full USD value per share; venue TVL comes only
    // from the pinned pool, never from an fxSP-denominated totalAssets.
    const fxsaveRow = resolved.find((entry) => entry.id === "fxsave-f-x-protocol" && entry.yield?.dataSource === "onchain")?.yield;
    expect(fxsaveRow).toMatchObject({
      exchangeRate: 1.135097512685157128,
      currentApy: computeApyFromRate(1.135097512685157128, 1.1348705, 7),
      sourceTvlUsd: 21_404_342,
      sourcePool: fxsavePool.pool,
    });
    expect(fxsaveRow?.observationKind).toBeUndefined();
    expect(hasSource(resolved, "fxsave-f-x-protocol", fxsavePool.pool)).toBe(true);
    // FalconX settles monthly, so its reviewed pool is the only return source.
    expect(resolved.filter((entry) => entry.id === "aa-falconx-mev-capital").map((entry) => entry.yield?.sourceKey))
      .toEqual([falconxPool.pool]);

    // Readers without a pinned pool keep venue TVL unavailable, never zero.
    for (const [id, rate, previous] of [
      ["asusdf-astherus", 1.07324500978628294, 1.0731],
      ["susd1plus-lorenzo", 1.03559329, 1.0354],
    ] as const) {
      expect(resolved.find((entry) => entry.id === id && entry.yield?.dataSource === "onchain")?.yield, id)
        .toMatchObject({
          exchangeRate: rate,
          currentApy: computeApyFromRate(rate, previous, 7),
          sourceTvlUsd: null,
          sourcePool: null,
        });
    }

    // A measured DeFiLlama row exists for both coins, so their price-derived
    // fallback is not consulted this run.
    for (const id of ["fxsave-f-x-protocol", "aa-falconx-mev-capital"]) {
      expect(vi.mocked(getPriceDerivedApy).mock.calls.some(([, calledId]) => calledId === id), id).toBe(false);
    }

    // Rows must retain their reviewed venue attribution rather than dropping
    // to unknown / PYS-neutral.
    const evaluated = (await evaluate(resolved, ["fxsave-f-x-protocol"])).evaluatedSources;
    const fxsaveSource = evaluated.find((s) => s.id === "fxsave-f-x-protocol" && s.dataSource === "onchain")!;
    expect(buildYieldSourceRisk({ source: fxsaveSource, provenance: { sourceAgeSeconds: 300 }, isBest: true }))
      .toMatchObject({ venueProtocol: "fx-protocol", venueRiskTier: "medium" });
  });

  it("publishes ftUSD Ethereum sftUSD staking via EXPLICIT_YIELD_SOURCE_POOL_MAP while keeping ftUSD non-yield-bearing", async () => {
    const ethPool = pool({
      pool: "2b01f4a8-bd84-457f-ace5-02ca502c141d",
      project: "flying-tulip-ftusd",
      symbol: "SFTUSD",
      chain: "Ethereum",
      tvlUsd: 1_406_313,
      apy: 8.76,
      apyBase: null,
      apyReward: 8.76,
      underlyingTokens: ["0xF7D85EC4E7710f71992752eac2111312e73E9C9C"],
    });
    const sonicPool = pool({
      pool: "1b7b94f8-5889-42e1-b0ef-9e4736505d8d",
      project: "flying-tulip-ftusd",
      symbol: "SFTUSD",
      chain: "Sonic",
      tvlUsd: 781_780,
      apy: 9.8,
      apyBase: null,
      apyReward: 9.8,
      underlyingTokens: ["0xF7D85EC4E7710f71992752eac2111312e73E9C9C"],
    });
    const { resolved } = await resolveYieldSources({
      db: mockD1(),
      startSec: START_SEC,
      sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS,
      dlPools: [ethPool, sonicPool],
      onChainRates: new Map(),
      safetyScores: new Map([["ftusd-flying-tulip", { score: 70, grade: "B" }]]),
      safetySnapshotAvailable: true,
      riskFreeRates: {
        ...baseEvaluationInput().riskFreeRates,
        USD: freshUsdBenchmark(START_SEC),
      },
      stablecoinSupplyById: new Map([["ftusd-flying-tulip", 15_000_000]]),
      stablecoinSupplyMapState: "ok",
    });
    const ftusdRows = resolved.filter((entry) => entry.id === "ftusd-flying-tulip");
    expect(ftusdRows).toHaveLength(1);
    expect(ftusdRows[0]?.yield).toMatchObject({
      sourcePool: ethPool.pool,
      yieldSource: "Flying Tulip staking (sftUSD)",
      yieldType: "lending-opportunity",
      project: "flying-tulip-ftusd",
      chain: "Ethereum",
      sourceTvlUsd: 1_406_313,
    });
  });

  it("lists the Steakhouse EURCV vault once under EURCV", async () => {
    const parent = "eurcv-societe-generale-forge";
    const vaultPool = pool({
      pool: "d3b28212-a46b-4db8-8bb7-2c946b3cbe76", symbol: "STEAKEURCV", project: "morpho-blue", tvlUsd: 164_621_013, apy: 3, apyBase: 3,
      underlyingTokens: ["0x5f7827fdeb7c20b443265fc2f40845b715385ff2"],
    });
    const { resolved } = await resolveYieldSources({
      db: mockD1([{ match: "pharos:yield-sync:tier1-previous-rate",
        rows: [{ stablecoin_id: "steakeurcv-steakhouse", exchange_rate: 1.02, recorded_at: START_SEC - 7 * DAY_SECONDS }] }]),
      startSec: START_SEC, sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS, dlPools: [vaultPool],
      onChainRates: new Map([["steakeurcv-steakhouse", { rate: 1.020578, sourceObservedAt: START_SEC, sourceTvlUsd: 164_730_639 }]]),
      safetyScores: new Map([[parent, { score: 70, grade: "B" }]]), safetySnapshotAvailable: true, riskFreeRates: baseEvaluationInput().riskFreeRates,
      stablecoinSupplyById: new Map([[parent, 400_000_000]]), stablecoinSupplyMapState: "ok",
    });
    expect(resolved.flatMap(({ id, yield: source }) => id === parent ? [source?.sourceKey] : [])).toEqual(["linked-variant:steakeurcv-steakhouse:onchain:steakeurcv-steakhouse"]);
    expect(hasSource(resolved, "steakeurcv-steakhouse", "onchain:steakeurcv-steakhouse")).toBe(true);
  });

  it("publishes reviewed native pools under the tracked coin, not a generic deposit symbol", async () => {
    const mgloPoolId = YIELD_POOL_MAP["mglo-midas-fasanara"]!;
    const onycPoolId = YIELD_POOL_MAP["onyc-onre"]!;
    // DeFiLlama lists the Midas vault's USDC deposit as symbol and names the
    // share in poolMeta; the Morpho mGLO market is a separate lending venue.
    const morphoMgloMarket = "b8b77ffa-5104-5747-829e-a44ba696b58b";
    const resolved = await resolvePools([
      pool({
        pool: mgloPoolId,
        symbol: "USDC",
        chain: "Base",
        project: "midas-rwa",
        tvlUsd: 103_793_747,
        apy: 6.54,
        apyBase: 6.54,
        underlyingTokens: ["0xfcc9cc1209651ed8867332d6f664cf82743a2584"],
      }),
      pool({
        pool: onycPoolId,
        symbol: "ONYC",
        chain: "Solana",
        project: "onre",
        tvlUsd: 249_874_823,
        apy: 11.02,
        apyBase: 11.02,
        stablecoin: false,
      }),
      pool({ pool: morphoMgloMarket, symbol: "MGLO", chain: "Base", project: "morpho-blue", tvlUsd: 96_985_035, apy: 0, apyBase: 0, stablecoin: false }),
    ]);

    const mgloRows = resolved.filter((entry) => entry.id === "mglo-midas-fasanara");
    expect(mgloRows).toHaveLength(1);
    expect(mgloRows[0]!.yield).toMatchObject({
      dataSource: "defillama",
      sourcePool: mgloPoolId,
      sourceTvlUsd: 103_793_747,
      project: "midas-rwa",
      chain: "Base",
    });
    expect(mgloRows[0]!.yield?.yieldSource).toBeUndefined();
    expect(hasSource(resolved, "onyc-onre", onycPoolId)).toBe(true);
    expect(resolved.some((entry) => entry.yield?.sourcePool === morphoMgloMarket)).toBe(false);
  });

  it("preserves input pool order for equal-TVL lending tie-breaks when an address-only pool precedes a same-symbol pool", async () => {
    const { resolved } = await resolveYieldSources({
      db: mockD1(),
      startSec: START_SEC,
      sevenDaysAgoSec: START_SEC - 7 * DAY_SECONDS,
      dlPools: [
        pool({
          pool: "aave-addr-first",
          symbol: "aEthUSDC",
          chain: "Ethereum",
          project: "aave-v3",
          tvlUsd: 500_000_000,
          apy: 3.0,
          apyBase: 3.0,
          underlyingTokens: ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"],
        }),
        pool({
          pool: "compound-symbol-second",
          symbol: "USDC",
          chain: "Ethereum",
          project: "compound-v3",
          tvlUsd: 500_000_000,
          apy: 0.7,
          apyBase: 0.7,
          underlyingTokens: ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"],
        }),
      ],
      onChainRates: new Map(),
      safetyScores: new Map([["usdc-circle", { score: 90, grade: "A" }]]),
      safetySnapshotAvailable: true,
      riskFreeRates: {
        ...baseEvaluationInput().riskFreeRates,
        USD: freshUsdBenchmark(START_SEC),
      },
      stablecoinSupplyById: new Map([["usdc-circle", 60_000_000_000]]),
      stablecoinSupplyMapState: "ok",
    });

    const usdcLending = resolved.find((entry) => entry.id === "usdc-circle" && entry.yield?.sourcePool === "aave-addr-first");
    expect(usdcLending?.yield).toMatchObject({
      sourcePool: "aave-addr-first",
      project: "aave-v3",
      currentApy: 3.0,
    });
  });
});
