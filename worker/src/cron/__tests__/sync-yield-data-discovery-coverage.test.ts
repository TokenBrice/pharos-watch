import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mutableActiveStablecoins,
  mutableTrackedMetaById,
  makeDb,
  getPublishedYieldRows,
  findPublishedYieldRow,
  getYieldRankingsCachePayload,
  mockD1WithYieldPruneTables,
  yieldFallbackTableMatches,
  mockHealthyRiskFreeRateCache,
  resetSyncYieldDataTest,
  mockPublishedSafetyScores,
  runMeta,
  cleanupSyncYieldDataTest,
  makeEthereumRpcHandler,
  makeEthereumRpcMap,
  makeYieldHistoryDb,
  makeYieldHistoryRow,
} from "./sync-yield-data.test-support";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { ACTIVE_YIELD_BEARING_STABLECOINS } from "@shared/lib/tracked-stablecoin-utils";
import { syncYieldData } from "../sync-yield-data";
import * as apiSchemaModule from "../../lib/api-schema";
import { batchExecute } from "../../lib/db";
import { getCache, getCaches } from "../../lib/db-cache";
import { recordOutcome, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { getChainRpc } from "../../lib/chain-registry";
import * as yieldRateSources from "../../lib/yield-config/yield-config-rate-sources";
import * as yieldPools from "../../lib/yield-config/yield-config-pools";
import * as yieldExplicitPools from "../../lib/yield-config/yield-config-explicit-pools";
import {
  cacheRow,
  dlPoolsCacheRow,
  installYieldCacheReader,
  morphoCandidate,
  retainedUsdBenchmark,
  morphoFamily,
  cooldownHealth,
  lendingCandidate,
  supplementalCandidate,
  supplementalFamilyCacheRow,
  healthyRiskFreeRateCacheRow,
} from "./yield-cache.test-support";
import { makeDlYieldPool } from "./yield-resolve.test-support";
import { getYieldSupplementalFamilyCacheKey } from "../yield-sync/cache";
import { loadYieldSyncState } from "../yield-sync/state";
import { SUPPLEMENTAL_SOURCE_FAMILY_KEYS } from "../yield-sync/family-registry";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import * as yieldHelpersModule from "../yield-helpers";
import * as evmRpcModule from "../../lib/evm-rpc";
import type * as YieldHelpers from "../yield-helpers";
import { getPublishableNonOnchainCoverageIds } from "../yield-sync/health-policy";
import type { EvaluatedYieldSource } from "../yield-sync/evaluation";
import type { YieldRankingsResponse } from "@shared/types/yield";

const nowSecs = () => Math.floor(Date.now() / 1000);
const readCaches = (rows: Parameters<typeof installYieldCacheReader>[1]) => installYieldCacheReader(vi.mocked(getCache), rows);
const lusdCache = (now = nowSecs()) => cacheRow({ peggedAssets: [{
  id: "lusd-liquity", symbol: "LUSD", circulating: { peggedUSD: 10_000_000 },
  price: 0.99, priceSource: "coingecko", priceObservedAt: now, priceObservedAtMode: "upstream",
}] }, now);
const breakersOpen = () => vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
const rateDerivedConfigs = () => yieldRateSources.RATE_DERIVED_CONFIGS as typeof yieldRateSources.RATE_DERIVED_CONFIGS;
/** Registers a generic exchangeRate read for id 100; callers empty the list again. */
function addExchangeRateConfig() {
  const onChainConfigs = yieldRateSources.ON_CHAIN_RATE_CONFIGS as typeof yieldRateSources.ON_CHAIN_RATE_CONFIGS;
  onChainConfigs.push({
    stablecoinId: "100", chain: "ethereum", contract: "0x0000000000000000000000000000000000000001",
    method: "exchangeRate", scale: 1e18,
  } as never);
  return onChainConfigs;
}
function useEthereumRpcs(urls?: Parameters<typeof makeEthereumRpcMap>[0]) {
  const rpcs = makeEthereumRpcMap(urls);
  vi.mocked(getChainRpc).mockReturnValue(rpcs.get("ethereum"));
  return rpcs;
}

const mockSdaiYieldPool = () => mockFetch([
  {
    match: "yields.llama.fi",
    body: {
      data: [makeDlYieldPool({ pool: "pool-sdai-1", tvlUsd: 1_000_000_000, apy: 5.2, apyBase: 5.2, apyMean30d: 5.1 })],
    },
  },
]);

const sqliteFixtures = createLatestSchemaFixtureTracker();
afterEach(() => sqliteFixtures.closeAll());

function offline() {
  breakersOpen();
  mockFetch([]);
}

const published = (db: Parameters<typeof findPublishedYieldRow>[0], id: string, key: string) =>
  findPublishedYieldRow(db, id, row => row.source_key === key);

describe("syncYieldData", () => {
  beforeEach(resetSyncYieldDataTest);
  afterEach(cleanupSyncYieldDataTest);
  it("uses cached supplemental sources on the post-V9 publication path", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({ "yield:supplemental-sources:v1:morpho": morphoFamily(nowSec) });
    offline();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBe(1);
    const supplementalRow = published(db, "100", "protocol-api:morpho-vault:ethereum:0xvault");
    expect(supplementalRow).toBeDefined();
    expect(vi.mocked(getCaches)).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["yield:supplemental-sources:v1:morpho", "yield:supplemental-sources:v1:beefy"]),
    );
  });

  it("loads valid supplemental family caches even when another family cache is malformed", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield:supplemental-sources:v1:morpho": morphoFamily(nowSec),
      "yield:supplemental-sources:v1:beefy": cacheRow("{bad json", nowSec),
    });
    offline();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBe(1);
    const supplementalRow = published(db, "100", "protocol-api:morpho-vault:ethereum:0xvault");
    expect(supplementalRow).toBeDefined();
  });

  it("ignores the legacy aggregate supplemental cache when a family cache is missing", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield:supplemental-sources:v1:morpho": morphoFamily(nowSec),
      "yield:supplemental-sources:v1": cacheRow({
            version: 1,
            updatedAt: nowSec,
            source: "sync-yield-supplemental",
            sourceCount: 2,
            data: [
              { ...morphoCandidate(nowSec), stablecoinId: undefined },
              { ...supplementalCandidate("protocol-api:beefy:ethereum:beefy-sdai", nowSec, { currentApy: 5.8, apyBase: 5.8, sourcePool: "beefy-sdai", sourceTvlUsd: 20_000_000, yieldSource: "Beefy: sDAI" }), stablecoinId: undefined },
            ],
          }, nowSec),
    });
    offline();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBe(1);
    expect(result.status).toBe("ok");
    const metadata = runMeta(result);
    expect(metadata.quality.reasons).toContain("yield-supplemental:partial-family-cache");
    expect(metadata.sourceCoverage?.supplementalFallbackMode).toBe("partial-family-cache");
    const rows = getPublishedYieldRows(db);
    expect(
      rows.some(
        (row) => row.stablecoin_id === "100" && row.source_key === "protocol-api:morpho-vault:ethereum:0xvault",
      ),
    ).toBe(true);
    expect(
      rows.some((row) => row.stablecoin_id === "100" && row.source_key === "protocol-api:beefy:ethereum:beefy-sdai"),
    ).toBe(false);
    expect(vi.mocked(getCache).mock.calls.some((call) => call[1] === "yield:supplemental-sources:v1")).toBe(false);
  });

  it("classifies mixed fresh, stale, missing, and empty families from valid family presence", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const freshCandidate = supplementalCandidate("protocol-api:morpho:fixture", nowSec);

    readCaches({
      [getYieldSupplementalFamilyCacheKey("morpho")]: supplementalFamilyCacheRow([freshCandidate], nowSec),
      [getYieldSupplementalFamilyCacheKey("pendle")]: supplementalFamilyCacheRow([], nowSec),
      [getYieldSupplementalFamilyCacheKey("yearnKong")]: supplementalFamilyCacheRow(
        [supplementalCandidate("protocol-api:yearn:fixture", nowSec - 13 * 3600)],
        nowSec - 13 * 3600,
      ),
      [getYieldSupplementalFamilyCacheKey("compoundV3")]: supplementalFamilyCacheRow([], nowSec),
      [getYieldSupplementalFamilyCacheKey("aaveV3")]: supplementalFamilyCacheRow([], nowSec),
      [getYieldSupplementalFamilyCacheKey("roycoDawn")]: supplementalFamilyCacheRow([], nowSec),
    });
    breakersOpen();

    const state = await loadYieldSyncState({ db, startSec: nowSec, chainRpcs: new Map() });

    expect(state.supplementalCandidates).toEqual([freshCandidate]);
    expect(state.supplementalMeta).toMatchObject({
      mode: "cache",
      updatedAt: nowSec,
      ageSeconds: 0,
      sourceCount: 1,
      fallbackMode: "partial-family-cache",
    });
  });

  it("treats an all-empty current family snapshot as valid supplemental cache state", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const emptyFamilyCaches = Object.fromEntries(
      SUPPLEMENTAL_SOURCE_FAMILY_KEYS.map((family) => [
        getYieldSupplementalFamilyCacheKey(family),
        supplementalFamilyCacheRow([], nowSec),
      ]),
    );
    readCaches(emptyFamilyCaches);
    breakersOpen();

    const state = await loadYieldSyncState({ db, startSec: nowSec, chainRpcs: new Map() });

    expect(state.supplementalCandidates).toEqual([]);
    expect(state.supplementalMeta).toMatchObject({
      mode: "cache",
      updatedAt: nowSec,
      ageSeconds: 0,
      sourceCount: 0,
      fallbackMode: null,
    });
  });

  it("keeps a higher native wrapper APY ahead of a lower supplemental lending source that clears size gates", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const poolMap = yieldPools.YIELD_POOL_MAP as typeof yieldPools.YIELD_POOL_MAP;
    poolMap["100"] = "pool-sdai-native";

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
            makeDlYieldPool({ tvlUsd: 84_819_532, apy: 4.45953, apyBase: 4.45953, apyMean30d: 4.43603 }),
          ], nowSec),
      // Benchmark freshness is scoring evidence: without the registry row the
      // resolve falls back to the hardcoded USD constant (ageSeconds null) and
      // every candidate is a stale-benchmark NR row.
      risk_free_rate: retainedUsdBenchmark(nowSec),
      "yield:supplemental-sources:v1:morpho": supplementalFamilyCacheRow([lendingCandidate("sDAI", 2.23864, "vault-sdai-prime", 25_000_000, "protocol-api:morpho-vault:ethereum:0xsdai",
          "Morpho: sDAI Prime", nowSec)], nowSec),
      stablecoins: cacheRow([{ id: "100", circulating: { peggedUSD: 5_000_000_000 } }], nowSec),
    });
    offline();

    try {
      const result = await syncYieldData(db);

      expect(result.itemCount).toBe(2);
      const nativeRow = published(db, "100", "pool-sdai-native");
      const supplementalRow = published(db, "100", "protocol-api:morpho-vault:ethereum:0xsdai");

      expect(nativeRow?.yield_source).toBe("DSR");
      expect(nativeRow?.data_source).toBe("defillama");
      expect(nativeRow?.is_best).toBe(1);
      expect(supplementalRow?.yield_source).toBe("Morpho: sDAI Prime");
      expect(supplementalRow?.data_source).toBe("protocol-api");
      expect(supplementalRow?.is_best).toBe(0);
    } finally {
      delete poolMap["100"];
    }
  });

  it("filters blocked USR-linked supplemental lending suggestions", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield:supplemental-sources:v1:morpho": cacheRow({
        version: 1,
        updatedAt: nowSec,
        source: "sync-yield-supplemental",
        sourceCount: 2,
        data: [
          lendingCandidate("USDC", 8.5, "vault-resolv-usdc", 25_000_000, "protocol-api:morpho-vault:ethereum:0xresolv",
              "Morpho: Resolv USDC", nowSec),
          lendingCandidate("USDC", 3.2, "vault-usdc-prime", 30_000_000, "protocol-api:morpho-vault:ethereum:0xusdc-prime",
              "Morpho: USDC Prime", nowSec),
        ],
      }, nowSec),
      stablecoins: cacheRow([{ id: "usdc-circle", circulating: { peggedUSD: 10_000_000_000 } }], nowSec),
    });
    offline();

    await syncYieldData(db);

    const blockedRow = published(db, "usdc-circle", "protocol-api:morpho-vault:ethereum:0xresolv");
    const allowedRow = published(db, "usdc-circle", "protocol-api:morpho-vault:ethereum:0xusdc-prime");

    expect(blockedRow).toBeUndefined();
    expect(allowedRow).toBeDefined();
  });

  it("drops supplemental lending suggestions when venue TVL is unavailable", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield:supplemental-sources:v1:aaveV3": supplementalFamilyCacheRow([lendingCandidate("USDC", 3.2, null, null, "aave-v3-onchain:ethereum:0xusdc",
          "Aave v3 (ethereum)", nowSec)], nowSec),
    });
    offline();

    await syncYieldData(db);

    const droppedRow = published(db, "usdc-circle", "aave-v3-onchain:ethereum:0xusdc");

    expect(droppedRow).toBeUndefined();
  });

  it.each([
    [1800, 100_000_000, "ok", true],
    [1801, 100_000_000, "stale", false],
    [-1, 100_000_000, "future-timestamp", false],
    [null, 100_000_000, "missing-timestamp", false],
    [NaN, 100_000_000, "invalid-timestamp", false],
    [0, null, "missing", false],
    [0, null, "malformed", false],
    [0, 200_000_000, "ok", false],
    [0, 0, "ok", false],
    [0, null, "ok", false],
  ] as const)("sizes $150k opportunities against supply aged %s with value %s (%s)", async (age, supply, state, admitted) => {
    const db = makeDb(), now = nowSecs(), key = "protocol-api:morpho-vault:ethereum:0xusdc-small";
    const peggedAssets = [
      ...["usdc-circle", "u-united-stables"].map(id => ({ id, circulating: { peggedUSD: supply } })),
      { id: "100", circulating: { peggedUSD: 47_300_000 }, circulatingPrevWeek: { peggedUSD: 73_350_000 } },
    ];
    const stablecoins = state === "missing" ? null : cacheRow(
      state === "malformed" ? { unexpected: [] } : { peggedAssets }, now - (age ?? 0),
    );
    if (age == null && stablecoins) Reflect.deleteProperty(stablecoins, "updatedAt");
    (yieldPools.YIELD_POOL_MAP as Record<string, string>)["100"] = "pool-sdai-native";
    // A deposit row keeps its own TVL in every supply state, so a median over it alone would look measured.
    yieldExplicitPools.EXPLICIT_YIELD_SOURCE_POOL_MAP["lusd-liquity"] = [
      { poolId: "pool-lusd-deposit", yieldSource: "LUSD deposit", yieldType: "nav-appreciation" },
    ];
    const actual = await vi.importActual<typeof YieldHelpers>("../yield-helpers");
    vi.mocked(yieldHelpersModule.detectWarningSignals).mockImplementation(actual.detectWarningSignals);
    readCaches({
      stablecoins,
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool(),
        makeDlYieldPool({ pool: "pool-lusd-deposit", symbol: "LUSD" }),
        makeDlYieldPool({ pool: "pool-u-venus", chain: "BSC", project: "venus-core-pool", symbol: "U", tvlUsd: 150_000 }),
      ], now),
      "yield:supplemental-sources:v1:morpho": supplementalFamilyCacheRow([
        lendingCandidate("USDC", 4.1, "vault-usdc-small", 150_000, key, "Morpho: USDC Small", now),
      ], now),
    });
    breakersOpen();
    const fetch = mockFetch([]);
    const result = await syncYieldData(db);
    const metadata = runMeta(result);
    expect(result.status).toBe("ok");
    expect(published(db, "100", "pool-sdai-native")).toBeDefined();
    expect(Boolean(published(db, "usdc-circle", key))).toBe(admitted);
    expect(Boolean(published(db, "u-united-stables", "pool-u-venus"))).toBe(admitted);
    expect(metadata.sourceCoverage?.stablecoinSupplyMapState).toBe(state);
    const { medianApy, rankings } = getYieldRankingsCachePayload(db) as YieldRankingsResponse;
    expect(rankings.find(({ id }) => id === "lusd-liquity")?.sourceTvlUsd).toBe(2_000_000_000);
    expect(medianApy).toBe(state === "ok" ? 5 : null);
    expect(rankings.find(({ id }) => id === "100")?.warningSignals?.includes("tvl-outflow")).toBe(state === "ok");
    if (state !== "ok") {
      expect(metadata.quality.degraded).toBe(true);
      expect(metadata.quality.reasons).toContain(`yield-supply-map:${state}`);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves measured zero separately from missing supply", async () => {
    const startSec = nowSecs();
    readCaches({ stablecoins: cacheRow([{ id: "100", circulating: { peggedUSD: 0 } }, { id: "usdc-circle" }], startSec) });
    breakersOpen();
    const state = await loadYieldSyncState({ db: makeDb(), startSec });
    expect(state.stablecoinSupplyById).toEqual(new Map([["100", 0]]));
  });

  it("skips deterministic on-chain reads while cooldown is active", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const onChainConfigs = addExchangeRateConfig();

    readCaches({
      "yield:supplemental-sources:v1:morpho": morphoFamily(nowSec),
      "yield:onchain-health:v1": cooldownHealth(nowSec),
    });
    breakersOpen();
    const fetchSpy = mockFetch([]);

    try {
      const result = await syncYieldData(db);
      const metadata = runMeta(result);

      expect(result.itemCount).toBe(1);
      expect(metadata.sourceCoverage?.onChainSkippedDueToCooldown).toBe(true);
      expect(metadata.sourceCoverage?.onChainCooldownActive).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      onChainConfigs.length = 0;
    }
  });

  it("marks the run degraded when deterministic cooldown leaves a coverage gap", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const onChainConfigs = addExchangeRateConfig();

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({
          pool: "pool-u-venus",
          project: "venus-core-pool",
          symbol: "U",
          tvlUsd: 5_000_000,
          apy: 3.25,
          apyBase: 3.25,
        }),
      ], nowSec - 60),
      risk_free_rate: retainedUsdBenchmark(nowSec, "fred"),
      "yield:onchain-health:v1": cooldownHealth(nowSec),
    });
    breakersOpen();
    const fetchSpy = mockFetch([]);

    try {
      const result = await syncYieldData(db);
      const metadata = runMeta(result);

      expect(result.status).toBe("ok");
      expect(metadata.quality.reasons).toContain("onchain-rates:cooldown-coverage-gap");
      expect(metadata.sourceCoverage?.onChainSkippedDueToCooldown).toBe(true);
      expect(metadata.sourceCoverage?.onChainAlternativeCoverageMissingIds).toEqual(["100"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      onChainConfigs.length = 0;
    }
  });

  it.each([[15_000_000, 1], [50_000, 0]])("gates deterministic U discovery at $%s TVL", async (tvlUsd, count) => {
    const pool = makeDlYieldPool({
      pool: "pool-u-venus", chain: "BSC", project: "venus-core-pool", symbol: "U", tvlUsd,
      apy: 2.4, apyBase: 2.4, apyMean30d: 2.3,
    });
    readCaches({ "dl-stablecoin-pools": dlPoolsCacheRow([pool], nowSecs()) });
    offline();
    expect((await syncYieldData(makeDb())).itemCount).toBe(count);
  });

  it("publishes curated exact-pool coverage for XAUT without enabling generic gold auto-discovery", async () => {
    const db = makeDb();
    const nowSec = nowSecs();
    const xautMeta = {
      id: "xaut-tether",
      name: "Tether Gold",
      symbol: "XAUT",
      geckoId: "tether-gold",
      flags: {
        pegCurrency: "GOLD",
        backing: "rwa-backed",
        yieldBearing: false,
        navToken: false,
        rwa: true,
        governance: "centralized",
      },
      contracts: [{ chain: "ethereum", address: "0x68749665ff8d2d112fa859aa293f07a622782f38", decimals: 6 }],
    };
    const explicitPoolMap =
      yieldExplicitPools.EXPLICIT_YIELD_SOURCE_POOL_MAP as typeof yieldExplicitPools.EXPLICIT_YIELD_SOURCE_POOL_MAP;

    mutableActiveStablecoins.push(xautMeta as never);
    mutableTrackedMetaById.set("xaut-tether", xautMeta as never);
    explicitPoolMap["xaut-tether"] = [
      {
        poolId: "pool-xaut-yo",
        yieldSource: "Yo Protocol",
        yieldType: "lending-opportunity",
        dataSource: "defillama",
        expectedProject: "yo-protocol",
        expectedSymbol: "XAUT",
        expectedChain: "ethereum",
      },
    ];

    mockPublishedSafetyScores(["xaut-tether", { score: 82, grade: "B+" }]);

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({
          pool: "pool-xaut-yo",
          project: "yo-protocol",
          symbol: "XAUT",
          tvlUsd: 3_200_000,
          apy: 11.4,
          apyBase: 11.4,
          apyMean30d: 11.1,
          stablecoin: false,
          underlyingTokens: ["0x68749665ff8d2d112fa859aa293f07a622782f38"],
        }),
      ], nowSec),
      // GOLD pegs select USD as a documented proxy, so the row is only
      // scoreable while the USD benchmark entry itself is healthy.
      risk_free_rate: retainedUsdBenchmark(nowSec),
      stablecoins: cacheRow([{ id: "xaut-tether", circulating: { peggedGOLD: 1_000_000_000 } }], nowSec),
    });
    offline();

    try {
      const result = await syncYieldData(db);
      const xautRow = published(db, "xaut-tether", "pool-xaut-yo");

      expect(result.itemCount).toBe(1);
      expect(xautRow?.yield_source).toBe("Yo Protocol");
      expect(xautRow?.yield_type).toBe("lending-opportunity");
      expect(xautRow?.data_source).toBe("defillama");
      expect(xautRow?.is_best).toBe(1);
    } finally {
      delete explicitPoolMap["xaut-tether"];
      mutableTrackedMetaById.delete("xaut-tether");
      mutableActiveStablecoins.pop();
    }
  });

  it("adds conservative B.Protocol LQTY-only APR for LUSD and keeps lending as an alternative source", async () => {
    const db = makeDb();
    readCaches({ stablecoins: lusdCache() });

    vi.mocked(getChainRpc).mockReturnValue(makeEthereumRpcMap().get("ethereum"));

    mockPublishedSafetyScores();

    let activeRpcCalls = 0;
    let maxActiveRpcCalls = 0;
    const rpcHandler = makeEthereumRpcHandler([
      { selector: "0x9bf2f1ac", value: "0x0000000000000000000000000000000000000000000a88622849a78584de759b" },
      { selector: "0xb140384b", value: "0x0000000000000000000000000000000000000000001998cb5c5ea77bc8dc9000" },
    ]);
    mockFetch([
      {
        match: "yields.llama.fi",
        body: {
          data: [
            makeDlYieldPool({
              pool: "pool-lusd-aave",
              project: "aave-v3",
              symbol: "LUSD",
              tvlUsd: 12_000_000,
              apy: 0.75,
              apyBase: 0.75,
              apyMean30d: 0.74,
              underlyingTokens: ["0x5f98805a4e8be255a32880fdec7f6728c6568ba0"],
            }),
          ],
        },
      },
      { match: "/simple/price?ids=liquity&vs_currencies=usd", body: { liquity: { usd: 0.280527 } } },
      {
        match: "rpc.example/eth",
        respond: async (request) => {
          activeRpcCalls += 1;
          maxActiveRpcCalls = Math.max(maxActiveRpcCalls, activeRpcCalls);
          try {
            return await rpcHandler(request);
          } finally {
            activeRpcCalls -= 1;
          }
        },
      },
    ]);

    const testChainRpcs = useEthereumRpcs();
    const result = await syncYieldData(db, undefined, testChainRpcs);

    expect(result.itemCount).toBe(2);
    expect(maxActiveRpcCalls).toBe(1);

    const bprotocolRow = published(db, "lusd-liquity", "onchain:lusd-liquity");
    expect(bprotocolRow).toMatchObject({ source_tvl_usd: expect.closeTo(12_605_977.61, 2) });
    expect(bprotocolRow?.yield_source).toBe("B.Protocol Stability Pool (LQTY only)");
    expect(bprotocolRow?.yield_type).toBe("lending-vault");
    expect(bprotocolRow?.data_source).toBe("onchain");
    expect(Number(bprotocolRow?.current_apy)).toBeGreaterThan(1);
    expect(Number(bprotocolRow?.apy_reward)).toBeGreaterThan(1);
    // B11: the deterministic B.Protocol adapter publishes `sourceObservedAt` now, so
    // the row is published as the coin's best row (B13's all-rejected case no
    // longer applies). A first observation has no measured variance, so PYS is
    // withheld (v8.45 K06) without dropping the row.
    expect(bprotocolRow?.pharos_yield_score).toBeNull();
    expect(bprotocolRow?.is_best).toBe(1);

    const aaveRow = published(db, "lusd-liquity", "pool-lusd-aave");
    expect(aaveRow?.yield_source).toBe("Aave V3");
    expect(aaveRow?.yield_type).toBe("lending-opportunity");
    expect(aaveRow?.data_source).toBe("defillama-auto");
    // The lending row is the divergent lower-confidence alternative (>35% off the
    // deterministic read), so it stays rejected: the deterministic read is the
    // coin's published best row and the lending row is only kept as evidence.
    expect(aaveRow?.is_best).toBe(0);
  });

  it("handles DL yields API failure gracefully — no cached pools, API down", async () => {
    const db = makeDb();

    readCaches({});

    // DL yields API returns 500
    mockFetch([{ match: "yields.llama.fi", body: { error: "Internal Server Error" }, status: 500 }]);

    const result = await syncYieldData(db);

    // Should still return a result — just with no yield data resolved for DL-sourced coins
    // The function might resolve 0 if sDAI couldn't be matched (no DL pools available)
    expect(result.itemCount).toBeDefined();
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), "defillama-yields", false);
  });

  it("marks the run degraded when the direct DL yields fetch returns an invalid payload", async () => {
    const db = makeDb();

    readCaches({});
    mockFetch([{ match: "yields.llama.fi", body: { nope: [] }, status: 200 }]);

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("rankings-payload-shrunk");
    expect(metadata.inputDiagnostics?.dlPoolFallbackMode).toBe("direct-fetch-invalid-payload");
    expect(getYieldRankingsCachePayload(db)).toBeUndefined();
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), "defillama-yields", false);
  });

  it("skips DL yields fetch when circuit breaker is open", async () => {
    const db = makeDb();

    breakersOpen();

    const fetchSpy = mockFetch([]);

    const result = await syncYieldData(db);

    // With no pools and circuit open, yield resolution falls through
    expect(result.itemCount).toBeDefined();
    // No DL yields fetch should have been attempted
    const yieldCalls = fetchSpy.mock.calls.filter(
      (call: unknown[]) => typeof call[0] === "string" && (call[0] as string).includes("yields.llama.fi"),
    );
    expect(yieldCalls.length).toBe(0);
  });

  it("returns degraded with itemCount 0 when no yield-bearing coins exist", async () => {
    const originalYieldCoins = [...ACTIVE_YIELD_BEARING_STABLECOINS];
    const db = makeDb();

    ACTIVE_YIELD_BEARING_STABLECOINS.splice(0, ACTIVE_YIELD_BEARING_STABLECOINS.length);

    try {
      const result = await syncYieldData(db);

      expect(result.itemCount).toBe(0);
      expect(result.status).toBe("degraded");
      expect(result.productivity).toEqual({ productive: false, reason: "no-yield-bearing-coins" });
      expect(JSON.parse(result.metadata ?? "{}")).toEqual({
        reason: "no-yield-bearing-coins",
        d1Cost: expect.objectContaining({ rowsWritten: expect.any(Number) }),
      });
      expect(shouldAttemptFetch).not.toHaveBeenCalled();
      expect(batchExecute).not.toHaveBeenCalled();
    } finally {
      ACTIVE_YIELD_BEARING_STABLECOINS.push(...originalYieldCoins);
    }
  });

  it("returns degraded when published yield-bearing coverage regresses against the previous rankings snapshot", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({ "yield-rankings": cacheRow({ rankings: Array.from({ length: 10 }, () => ({ id: "100" })) }, nowSec) });
    offline();

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("rankings-payload-shrunk");
    expect(metadata.previousPublishedYieldBearingCount).toBe(10);
    expect(metadata.currentPublishedYieldBearingCount).toBe(0);
    expect(batchExecute).not.toHaveBeenCalled();
  });

  it("returns degraded when published lending-opportunity coverage regresses against the previous snapshot", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield-rankings": cacheRow({
        rankings: [{ id: "100" }, ...Array.from({ length: 10 }, () => ({ id: "usdc-circle" }))],
      }, nowSec),
      risk_free_rate: retainedUsdBenchmark(nowSec),
    });
    mockSdaiYieldPool();

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("rankings-payload-shrunk");
    expect(metadata.previousPublishedOpportunityCount).toBe(10);
    expect(metadata.currentPublishedOpportunityCount).toBe(0);
    expect(metadata.previousPublishedRankingCount).toBe(11);
    expect(metadata.currentPublishedRankingCount).toBe(1);
    expect(batchExecute).not.toHaveBeenCalled();
  });

  it("returns degraded when total published ranking count regresses against the previous snapshot", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({
      "yield-rankings": cacheRow({
        rankings: Array.from({ length: 10 }, (_, index) => ({ id: `legacy-opportunity-${index}` })),
      }, nowSec),
      risk_free_rate: retainedUsdBenchmark(nowSec),
    });
    mockSdaiYieldPool();

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("rankings-payload-shrunk");
    expect(metadata.previousPublishedRankingCount).toBe(10);
    expect(metadata.currentPublishedRankingCount).toBe(1);
    expect(batchExecute).not.toHaveBeenCalled();
  });

  it("recovers a malformed previous yield-rankings cache when the new payload passes guards", async () => {
    const db = makeDb();
    const nowSec = nowSecs();

    readCaches({ "yield-rankings": cacheRow("{not-json", nowSec), risk_free_rate: retainedUsdBenchmark(nowSec) });
    mockSdaiYieldPool();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBe(1);
    expect(getYieldRankingsCachePayload(db)).toBeDefined();
    const metadata = runMeta(result);
    // The valid replacement recovers the cache, but the unreadable prior
    // generation stays unavailable: never "previously 0, now +1" (R1/R2).
    expect(metadata.sourceCoverage?.previousPublishedRankingCount).toBeNull();
    expect(metadata.sourceCoverage?.publishedRankingCountDelta).toBeNull();
  });

  it("publishes independent rows with a quality alarm when tracked coverage regresses", async () => {
    const db = makeDb();
    const originalYieldCoins = [...ACTIVE_YIELD_BEARING_STABLECOINS];

    for (let i = 0; i < 10; i++) {
      ACTIVE_YIELD_BEARING_STABLECOINS.push({
        id: `yield-extra-${i}`,
        name: `Yield Extra ${i}`,
        symbol: `YE${i}`,
        geckoId: `yield-extra-${i}`,
        flags: {
          pegCurrency: "USD",
          backing: "crypto-backed",
          yieldBearing: true,
          navToken: false,
          governance: "decentralized",
        },
      } as never);
    }

    try {
      mockSdaiYieldPool();

      const result = await syncYieldData(db);
      const metadata = runMeta(result);
      expect(result.status).toBe("ok");
      expect(metadata.quality.reasons).toContain("yield-publication:coverage-regression:tracked");
      expect(getYieldRankingsCachePayload(db)).toBeDefined();
    } finally {
      ACTIVE_YIELD_BEARING_STABLECOINS.splice(0, ACTIVE_YIELD_BEARING_STABLECOINS.length, ...originalYieldCoins);
    }
  });

  it("skips yield-rankings cache write when response payload fails schema validation", async () => {
    const db = mockD1WithYieldPruneTables(yieldFallbackTableMatches());
    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ pool: "pool-sdai" }),
      ], nowSecs()),
    });
    breakersOpen();
    vi.spyOn(apiSchemaModule, "validatePayloadWithSchema").mockReturnValue({
      ok: false,
      issues: "fixture schema-validation-failed",
    });
    mockFetch([]);

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("yield-rankings-preflight-failed");
    expect(metadata.publishFailure).toBe("schema-validation-failed");
    expect(metadata.validationFailures).toBe(1);
    expect(getYieldRankingsCachePayload(db)).toBeUndefined();
  });

  it("preserves published D1 rows when yield-rankings cache persistence fails before data replacement", async () => {
    const { db, sqlite } = sqliteFixtures.open();
    mockHealthyRiskFreeRateCache();

    mockSdaiYieldPool();
    await syncYieldData(db);
    const previousCache = sqlite.prepare("SELECT * FROM cache WHERE key = 'yield-rankings'").get();
    const previousSentinel = sqlite.prepare("SELECT * FROM cache WHERE key = 'freshness:yield-data'").get();
    const previousData = sqlite.prepare("SELECT * FROM yield_data ORDER BY stablecoin_id, source_key").all();
    const previousHistory = sqlite.prepare("SELECT * FROM yield_history ORDER BY stablecoin_id, source_key, recorded_at").all();
    expect(previousCache).toBeDefined();
    expect(previousData).toHaveLength(1);
    expect(previousHistory).toHaveLength(1);
    sqlite.exec(`CREATE TRIGGER fail_rankings BEFORE UPDATE ON cache WHEN NEW.key = 'yield-rankings'
      BEGIN SELECT RAISE(ABORT, 'cache unavailable'); END`);
    vi.advanceTimersByTime(60_000);

    const result = await syncYieldData(db);

    expect(result.status).toBe("degraded");
    const metadata = runMeta(result);
    expect(metadata.reason).toBe("yield-publication-transaction-failed");
    expect(metadata.publishFailure ?? "").toContain("cache unavailable");
    expect(sqlite.prepare("SELECT * FROM cache WHERE key = 'freshness:yield-data'").get()).toEqual(previousSentinel);
    expect(sqlite.prepare("SELECT * FROM cache WHERE key = 'yield-rankings'").get()).toEqual(previousCache);
    expect(sqlite.prepare("SELECT * FROM yield_data ORDER BY stablecoin_id, source_key").all()).toEqual(previousData);
    expect(sqlite.prepare("SELECT * FROM yield_history ORDER BY stablecoin_id, source_key, recorded_at").all()).toEqual(previousHistory);
  });
});

const mockSdaiRate = () => mockFetch([
  {
    match: "rpc.example/eth",
    respond: makeEthereumRpcHandler({
      selector: "0x07a2d13a",
      value: "0x" + BigInt("1050000000000000000").toString(16).padStart(64, "0"),
    }),
  },
]);

const makeSdaiHistoryDb = (nowSec: number) => makeYieldHistoryDb([
  makeYieldHistoryRow({
    stablecoin_id: "100",
    source_key: "onchain:100",
    recorded_at: nowSec - 8 * 86400,
    is_best: 1,
    apy: 5,
    data_source: "onchain",
    exchange_rate: 1.0,
  }),
], { createDb: yieldMockD1 });

function yieldMockD1(tables: Parameters<typeof mockD1>[0] = []) {
  return mockD1([
    ...tables,
    { match: "ranked_linked_generations", rows: [] },
    { match: "pharos:yield-sync:decision-retention-delete", rows: [] },
    { match: "pharos:yield-sync:decision-alternatives-retention-delete", rows: [] },
    { match: "source_switch = 0", rows: [] },
  ]);
}

function makeRatesDb() {
  return makeYieldHistoryDb([], { createDb: yieldMockD1 });
}

const SDAI_ONCHAIN_RATE = {
  stablecoinId: "100",
  chain: "ethereum",
  contract: "0x83F20F44975D03b1b09e64809B757c47f942BEeA",
  selector: "0x07a2d13a",
  decimals: 18,
  inputAmount: "0x0000000000000000000000000000000000000000000000000de0b6b3a7640000",
} as const;

/** Registers the sDAI convertToAssets rate read; each test empties the list again. */
function addSdaiOnChainRate() {
  const onChainConfigs = yieldRateSources.ON_CHAIN_RATE_CONFIGS as typeof yieldRateSources.ON_CHAIN_RATE_CONFIGS;
  onChainConfigs.push({ ...SDAI_ONCHAIN_RATE });
  return onChainConfigs;
}

function rankingProvenance(db: Parameters<typeof getYieldRankingsCachePayload>[0], id: string) {
  const payload = getYieldRankingsCachePayload(db) as { rankings: Array<{ id: string; provenance?: Record<string, unknown> | null }> };
  return payload.rankings.find((entry) => entry.id === id)?.provenance;
}

describe("deterministic on-chain alternative coverage", () => {
  it("does not let a rejected non-on-chain row mask a total deterministic failure", () => {
    const evaluatedSources = [
      { id: "100", dataSource: "protocol-api", rejected: true },
      { id: "usdc-circle", dataSource: "defillama", rejected: false },
      { id: "u-united-stables", dataSource: "onchain", rejected: false },
    ] as EvaluatedYieldSource[];

    const publishableAlternativeIds = getPublishableNonOnchainCoverageIds(evaluatedSources);
    expect(publishableAlternativeIds).toEqual(new Set(["usdc-circle"]));
    expect(["100"].filter((id) => !publishableAlternativeIds.has(id))).toEqual(["100"]);
  });
});

describe("syncYieldData", () => {
  beforeEach(resetSyncYieldDataTest);
  afterEach(cleanupSyncYieldDataTest);
  afterEach(() => vi.mocked(yieldHelpersModule.computeApyFromPrice).mockReset().mockReturnValue(4));
  it("tries price-derived as additional source when DL returns 0% APY for navToken", async () => {
    // sDAI (navToken: true) gets a DL pool with 0% APY.
    // The resolve logic should also try price-derived and pick the non-zero source.
    const nowSec = nowSecs();
    const latestQuoteAt = nowSec - 3600;
    const db = makeYieldHistoryDb([], {
      createDb: yieldMockD1,
      additionalTables: [
        {
          match: "yield-sync:price-latest",
          matchBinds: ["100", nowSec - 47 * 86400, Number.MAX_VALUE, nowSec - 38 * 86400, nowSec],
          rows: [],
          first: { price: 1.05, price_observed_at: latestQuoteAt },
        },
        {
          match: "yield-sync:price-anchor",
          matchBinds: ["100", nowSec - 47 * 86400, Number.MAX_VALUE, nowSec - 45 * 86400, latestQuoteAt - 7 * 86400],
          rows: [],
          first: { price: 1.01, price_observed_at: nowSec - 30 * 86400 },
        },
      ],
    });

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ pool: "pool-sdai-zero", tvlUsd: 500_000_000, apy: 0, apyBase: 0, apyMean30d: 0 }),
      ], nowSecs()),
      // Scoring evidence: bounded USD benchmark freshness requires both a
      // current fetch timestamp and a parseable observation date.
      risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec),
    });
    offline();

    const result = await syncYieldData(db);

    // Two source rows: DL (0% APY) + price-derived (4.0% from mock)
    expect(result.itemCount).toBe(2);

    const priceDerivedRow = published(db, "100", "price-derived");
    expect(priceDerivedRow).toBeDefined();
    // price-derived APY should be > 0 (computeApyFromPrice mock returns 4.0)
    expect(Number(priceDerivedRow?.current_apy)).toBeGreaterThan(0);
    expect(priceDerivedRow?.data_source).toBe("price-derived");
    // price-derived should be is_best (higher APY than DL's 0%)
    expect(priceDerivedRow?.is_best).toBe(1);

    expect(rankingProvenance(db, "100")).toEqual(expect.objectContaining({
      sourceObservedAt: latestQuoteAt,
      sourceAgeSeconds: nowSec - latestQuoteAt,
      comparisonAnchorObservedAt: nowSec - 30 * 86400,
      comparisonAnchorAgeSeconds: 30 * 86400,
    }));
  });

  it("uses the oldest available 7-45 day price anchor for young navToken coverage", async () => {
    const nowSec = nowSecs();
    const { db, sqlite } = sqliteFixtures.open();
    const actual = await vi.importActual<typeof YieldHelpers>("../yield-helpers");
    vi.spyOn(yieldHelpersModule, "computeApyFromPrice").mockImplementation(actual.computeApyFromPrice);
    const insert = sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES (?, ?, ?, ?, ?)");
    for (const [days, price] of [[0, 1.05], [10, 1.04], [30, 1.01], [46, 0.99], [6, 1.045]]) {
      const snapshotDate = nowSec - days * 86400;
      insert.run("100", snapshotDate, 1_000_000, price, snapshotDate);
    }

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([], nowSec),
      // Scoring evidence: bounded USD benchmark freshness requires both a
      // current fetch timestamp and a parseable observation date.
      risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec),
    });
    offline();

    await syncYieldData(db);

    const priceDerivedRow = sqlite.prepare("SELECT current_apy FROM yield_data WHERE stablecoin_id = '100' AND source_key = 'price-derived'").get();
    expect(priceDerivedRow).toBeDefined();
    expect(Number(priceDerivedRow!.current_apy)).toBeCloseTo(((1.05 / 1.01) ** (365.25 / 30) - 1) * 100, 8);
    const cached = sqlite.prepare("SELECT value FROM cache WHERE key = 'yield-rankings'").get();
    const payload = JSON.parse(String(cached!.value));
    expect(payload.rankings.find((entry: { id: string }) => entry.id === "100").provenance)
      .toMatchObject({ comparisonAnchorObservedAt: nowSec - 30 * 86400 });
  });

  it("computes trailing APY from source-specific history instead of mixed coin-level history", async () => {
    const nowSec = nowSecs();
    const latestQuoteAt = nowSec - 3600;
    const db = makeYieldHistoryDb([
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "price-derived",
        recorded_at: nowSec - 2 * 86400,
        is_best: 1,
        apy: 2,
        data_source: "price-derived",
      }),
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "pool-sdai-zero",
        recorded_at: nowSec - 2 * 86400,
        is_best: 0,
        apy: 9,
        source_tvl_usd: 500_000_000,
        yield_source: "DSR",
        yield_type: "nav-appreciation",
      }),
    ], {
      createDb: yieldMockD1,
      additionalTables: [
        {
          match: "AND recorded_at <= ? AND exchange_rate IS NOT NULL",
          rows: [{
            stablecoin_id: "100",
            source_key: "pool-sdai-native",
            recorded_at: nowSec - 8 * 86400,
            exchange_rate: 1.0,
          }],
        },
        {
          match: "yield-sync:price-latest",
          matchBinds: ["100", nowSec - 47 * 86400, Number.MAX_VALUE, nowSec - 38 * 86400, nowSec],
          rows: [],
          first: { price: 1.05, price_observed_at: latestQuoteAt },
        },
        {
          match: "yield-sync:price-anchor",
          matchBinds: ["100", nowSec - 47 * 86400, Number.MAX_VALUE, nowSec - 45 * 86400, latestQuoteAt - 7 * 86400],
          rows: [],
          first: { price: 1.01, price_observed_at: nowSec - 30 * 86400 },
        },
      ],
    });

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ pool: "pool-sdai-zero", tvlUsd: 500_000_000, apy: 0, apyBase: 0, apyMean30d: 0 }),
      ], nowSec),
    });
    offline();

    await syncYieldData(db);

    const priceDerivedRow = published(db, "100", "price-derived");

    // Source-specific history should average [2, 4] => 3.0 instead of mixing in the DL row's 9% sample.
    expect(Number(priceDerivedRow?.apy_30d)).toBeCloseTo(3, 3);
  });

  it("does not carry forward legacy history when the current source family changed", async () => {
    const nowSec = nowSecs();
    const configs = rateDerivedConfigs();
    configs.push({ stablecoinId: "100", spreadBps: 25, label: "T-bill proxy (net of 0.25% fee)" });

    const db = makeYieldHistoryDb([
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "legacy-best",
        recorded_at: nowSec - 2 * 86400,
        is_best: 1,
        apy: 0,
        data_source: "price-derived",
      }),
    ], { createDb: yieldMockD1 });

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec) });
    offline();

    await syncYieldData(db);

    const rateDerivedRow = published(db, "100", "rate-derived");

    // The current row should stand on its own source-specific history rather than averaging with legacy price-derived rows.
    expect(Number(rateDerivedRow?.apy_30d)).toBeCloseTo(3.75, 3);

    configs.length = 0;
  });

  it("resolves rate-derived yield from cached T-bill rate for configured tokens", async () => {
    // Temporarily inject a rate-derived config for sDAI (id "100")
    const configs = rateDerivedConfigs();
    configs.push({ stablecoinId: "100", spreadBps: 25, label: "T-bill proxy (net of 0.25% fee)" });

    const db = makeYieldHistoryDb([], { createDb: yieldMockD1 });

    // Return a risk_free_rate of 4.0% from cache
    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSecs()) });
    offline();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBeGreaterThanOrEqual(1);

    const rateDerivedRow = published(db, "100", "rate-derived");
    expect(rateDerivedRow).toBeDefined();
    // APY should be 4.0 - 0.25 = 3.75
    expect(Number(rateDerivedRow?.current_apy)).toBeCloseTo(3.75, 2);
    expect(rateDerivedRow?.data_source).toBe("rate-derived");
    // rate-derived should be is_best (only source)
    expect(rateDerivedRow?.is_best).toBe(1);

    configs.length = 0;
  });

  it("resolves OUSG rate-derived yield with 50bps spread", async () => {
    const configs = rateDerivedConfigs();
    configs.push({ stablecoinId: "100", spreadBps: 50, label: "T-bill proxy (net of 0.50% fee)" });

    const db = makeYieldHistoryDb([], { createDb: yieldMockD1 });

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4.25, nowSecs()) });
    offline();

    const result = await syncYieldData(db);

    expect(result.itemCount).toBeGreaterThanOrEqual(1);

    const rateDerivedRow = published(db, "100", "rate-derived");
    expect(rateDerivedRow).toBeDefined();
    // APY should be 4.25 - 0.50 = 3.75
    expect(Number(rateDerivedRow?.current_apy)).toBeCloseTo(3.75, 2);
    expect(rateDerivedRow?.data_source).toBe("rate-derived");

    configs.length = 0;
  });

  it("produces valid APY entry from expanded ON_CHAIN_RATE_CONFIGS", async () => {
    const nowSec = nowSecs();
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeSdaiHistoryDb(nowSec);

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSecs()) });
    breakersOpen();

    const testChainRpcs = useEthereumRpcs();

    mockSdaiRate();
    await syncYieldData(db, undefined, testChainRpcs);

    const onChainRow = findPublishedYieldRow(db, "100", (row) => row.data_source === "onchain");
    expect(onChainRow).toBeDefined();
    expect(Number(onChainRow?.current_apy)).toBeGreaterThan(0);

    expect(rankingProvenance(db, "100")).toEqual(expect.objectContaining({
      sourceObservedAt: nowSec - 30,
      sourceAgeSeconds: 30,
      comparisonAnchorObservedAt: nowSec - 8 * 86400,
      comparisonAnchorAgeSeconds: 8 * 86400,
    }));

    onChainConfigs.length = 0;
  });

  it("publishes independent rows with a quality alarm when all deterministic on-chain sources fail", async () => {
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeRatesDb();
    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ pool: "pool-u-venus", project: "venus-core-pool", symbol: "U" }),
      ], nowSecs()),
    });
    offline();

    const result = await syncYieldData(db);
    const metadata = runMeta(result);

    expect(result.status).toBe("ok");
    expect(metadata.quality.reasons).toContain("onchain-rates:all-deterministic-failed");
    expect(metadata.sourceCoverage?.onChainAttempted).toBe(1);
    expect(metadata.sourceCoverage?.onChainAllDeterministicFailed).toBe(true);
    expect(metadata.sourceCoverage?.onChainFailures).toEqual({ "no-chain-rpcs": 1 });

    onChainConfigs.length = 0;
  });

  it("keeps the run healthy when deterministic on-chain reads fail but every affected coin has non-onchain coverage", async () => {
    // Alternative coverage for an on-chain coin comes from its curated pool pin;
    // the base-symbol fallback never runs for a coin with an on-chain rate config.
    const poolMap = yieldPools.YIELD_POOL_MAP as Record<string, string>;
    poolMap["100"] = "pool-sdai-1";
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeRatesDb();
    mockHealthyRiskFreeRateCache();
    mockFetch([
      {
        match: "yields.llama.fi",
        body: {
          data: [
            makeDlYieldPool({ pool: "pool-sdai-1", tvlUsd: 1_000_000_000, apy: 5.2, apyBase: 5.2, apyMean30d: 5.1 }),
          ],
        },
      },
    ]);

    const result = await syncYieldData(db);
    const metadata = runMeta(result);

    expect(result.status).toBe("ok");
    expect(metadata.quality).toEqual({
      degraded: false,
      reasons: [],
      advisoryReasons: ["yield-supplemental:family-unavailable:pendle"],
    });
    expect(metadata.sourceCoverage?.onChainAllDeterministicFailed).toBe(true);
    expect(metadata.sourceCoverage?.onChainFailureMaskedByAlternativeCoverage).toBe(true);
    expect(metadata.sourceCoverage?.onChainAlternativeCoverageMissingIds).toEqual([]);
    expect(metadata.sourceCoverage?.onChainFailures).toEqual({ "no-chain-rpcs": 1 });

    delete poolMap["100"];
    onChainConfigs.length = 0;
  });

  it("falls back to the secondary RPC URL before degrading the deterministic lane", async () => {
    const nowSec = nowSecs();
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeSdaiHistoryDb(nowSec);

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec) });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs(["https://rpc.example/primary", "https://rpc.example/fallback"]);

    mockFetch([
      {
        match: "rpc.example/fallback",
        respond: makeEthereumRpcHandler({
          selector: "0x07a2d13a",
          value: "0x" + BigInt("1050000000000000000").toString(16).padStart(64, "0"),
        }),
      },
      {
        match: "rpc.example/primary",
        respond: makeEthereumRpcHandler({ selector: "0x07a2d13a", upstreamError: "upstream unhealthy" }),
      },
    ]);
    const result = await syncYieldData(db, undefined, testChainRpcs);
    const metadata = runMeta(result);

    expect(metadata.quality.reasons).not.toContain("onchain-rates:all-deterministic-failed");
    expect(metadata.sourceCoverage?.onChainRatesResolved).toBe(1);
    expect(metadata.sourceCoverage?.onChainAllDeterministicFailed).toBe(false);

    onChainConfigs.length = 0;
  });

  it("falls back to the Etherscan proxy when Worker RPC reads all fail", async () => {
    const nowSec = nowSecs();
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeSdaiHistoryDb(nowSec);

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec) });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs(["https://rpc.example/primary", "https://rpc.example/fallback"]);
    mockFetch([{ match: "action=eth_getBlockByNumber", body: {
      jsonrpc: "2.0", id: 1, result: { number: "0x2a", timestamp: "0x" + nowSec.toString(16), hash: "0x" + "ab".repeat(32) },
    } }]);
    const rawRpcSpy = vi.spyOn(evmRpcModule, "fetchEvmUint256AtBlock").mockResolvedValue(null);
    const etherscanSpy = vi
      .spyOn(evmRpcModule, "fetchEtherscanUint256AtBlock")
      .mockResolvedValue(BigInt("1050000000000000000"));
    const result = await syncYieldData(db, undefined, testChainRpcs, undefined, "etherscan-key");
    const metadata = runMeta(result);

    expect(metadata.quality.reasons).not.toContain("onchain-rates:all-deterministic-failed");
    expect(metadata.sourceCoverage?.onChainRatesResolved).toBe(1);
    expect(metadata.sourceCoverage?.onChainAllDeterministicFailed).toBe(false);
    expect(metadata.sourceCoverage?.onChainExplorerAttempted).toBe(1);
    expect(metadata.sourceCoverage?.onChainExplorerResolved).toBe(1);
    expect(metadata.sourceCoverage?.onChainFailures).toBeNull();
    const deterministicRawRpcCalls = rawRpcSpy.mock.calls.filter(
      ([, contract, data]) =>
        contract === "0x83F20F44975D03b1b09e64809B757c47f942BEeA" &&
        typeof data === "string" &&
        data.startsWith("0x07a2d13a"),
    );
    expect(deterministicRawRpcCalls).toHaveLength(2);
    expect(etherscanSpy).toHaveBeenCalledWith(
      1,
      "0x83F20F44975D03b1b09e64809B757c47f942BEeA",
      expect.stringMatching(/^0x07a2d13a/),
      42,
      expect.objectContaining({ apiKey: "etherscan-key" }),
    );

    onChainConfigs.length = 0;
  });

  it("records explorer fallback failures when deterministic RPC and explorer reads both return empty", async () => {
    const nowSec = nowSecs();
    const onChainConfigs = addSdaiOnChainRate();

    const db = makeSdaiHistoryDb(nowSec);

    readCaches({
      risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec),
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ pool: "pool-u-venus", project: "venus-core-pool", symbol: "U" }),
      ], nowSec),
    });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs(["https://rpc.example/primary", "https://rpc.example/fallback"]);
    mockFetch([{ match: "rpc.example", respond: makeEthereumRpcHandler([]) }]);
    vi.spyOn(evmRpcModule, "fetchEvmUint256AtBlock").mockResolvedValue(null);
    vi.spyOn(evmRpcModule, "fetchEtherscanUint256AtBlock").mockResolvedValue(null);

    const result = await syncYieldData(db, undefined, testChainRpcs, undefined, "etherscan-key");
    const metadata = runMeta(result);

    expect(result.status).toBe("ok");
    expect(metadata.quality.reasons).toContain("onchain-rates:all-deterministic-failed");
    expect(metadata.sourceCoverage?.onChainAttempted).toBe(1);
    expect(metadata.sourceCoverage?.onChainAllDeterministicFailed).toBe(true);
    expect(metadata.sourceCoverage?.onChainExplorerAttempted).toBe(1);
    expect(metadata.sourceCoverage?.onChainExplorerResolved).toBe(0);
    expect(metadata.sourceCoverage?.onChainFailures).toEqual({ "rpc-empty|etherscan-empty": 1 });

    onChainConfigs.length = 0;
  });

  it("reuses legacy rate history without aliasing its source identity", async () => {
    const nowSec = nowSecs();
    addSdaiOnChainRate();

    const db = makeYieldHistoryDb([
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "pool-sdai-native",
        recorded_at: nowSec - 8 * 86400,
        is_best: 1,
        apy: 9,
        data_source: "onchain",
        exchange_rate: 1.0,
      }),
    ], { createDb: yieldMockD1 });

    readCaches({ risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec) });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs();
    mockSdaiRate();
    const result = await syncYieldData(db, undefined, testChainRpcs);

    const onChainRow = published(db, "100", "onchain:100");
    expect(onChainRow).toBeDefined();
    expect(Number(onChainRow?.apy_7d)).toBeCloseTo(5, 6);
    expect(Number(onChainRow?.apy_30d)).toBeCloseTo(7, 6);
    expect(onChainRow?.exchange_rate_prev).toBe(1.0);

    const metadata = runMeta(result);
    // B2: the legacy history's best source (`pool-sdai-native`) is not resolved in
    // this run at all — a source that is absent is a fetch gap, not a switch, so
    // the counter stays put and the winner records `previous-source-transiently-missing`.
    expect(metadata.sourceSwitches).toBe(0);
  });

  it("reuses legacy B.Protocol history after normalizing the LUSD deterministic source key", async () => {
    const nowSec = nowSecs();
    const db = makeYieldHistoryDb([
      makeYieldHistoryRow({
        stablecoin_id: "lusd-liquity",
        source_key: "bprotocol-lqty-only",
        recorded_at: nowSec - 8 * 86400,
        is_best: 1,
        apy: 4.5,
        source_tvl_usd: 1_250_000,
        data_source: "onchain",
        yield_source: "B.Protocol Stability Pool (LQTY only)",
        yield_type: "lending-vault",
      }),
    ], { createDb: yieldMockD1 });

    readCaches({ stablecoins: lusdCache(nowSec), risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec) });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs();
    mockFetch([
      { match: "/simple/price?ids=liquity&vs_currencies=usd", body: { liquity: { usd: 0.280527 } } },
      {
        match: "rpc.example/eth",
        respond: makeEthereumRpcHandler([
          { selector: "0x9bf2f1ac", value: "0x0000000000000000000000000000000000000000000a88622849a78584de759b" },
          { selector: "0xb140384b", value: "0x0000000000000000000000000000000000000000001998cb5c5ea77bc8dc9000" },
        ]),
      },
    ]);
    const result = await syncYieldData(db, undefined, testChainRpcs);

    const onChainRow = published(db, "lusd-liquity", "onchain:lusd-liquity");
    expect(onChainRow).toBeDefined();
    // The legacy history is still reused: the 30d mean blends the 8-day-old legacy
    // 4.5% sample with the current read, which is what the normalized source key
    // exists to preserve.
    expect(Number(onChainRow?.apy_30d)).toBeCloseTo((4.5 + Number(onChainRow?.current_apy)) / 2, 6);
    // B11 gave this adapter `sourceObservedAt`, so the row is no longer
    // `source-freshness-unknown`: it scores and, with no other candidate for the
    // coin, it is published as the best row again.
    expect(onChainRow?.is_best).toBe(1);
    expect(onChainRow?.pharos_yield_score).toBeGreaterThan(0);

    const metadata = runMeta(result);
    expect(metadata.sourceSwitches).toBe(0);
  });

  it("retains both on-chain and curated rows when the native pool overlaps with ON_CHAIN_RATE_CONFIGS", async () => {
    const nowSec = nowSecs();
    const poolMap = yieldPools.YIELD_POOL_MAP as Record<string, string>;
    const onChainConfigs = addSdaiOnChainRate();
    poolMap["100"] = "pool-sdai-native";

    const db = makeYieldHistoryDb([
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "onchain:100",
        recorded_at: nowSec - 8 * 86400,
        is_best: 1,
        apy: 5,
        data_source: "onchain",
        exchange_rate: 1.0,
      }),
      makeYieldHistoryRow({
        stablecoin_id: "100",
        source_key: "pool-sdai-native",
        recorded_at: nowSec - 7 * 86400 + 3600,
        is_best: 1,
        apy: 5.2,
        source_tvl_usd: 1_000_000_000,
        data_source: "defillama",
        yield_source: "DSR",
        yield_type: "nav-appreciation",
      }),
    ], { createDb: yieldMockD1 });

    readCaches({
      "dl-stablecoin-pools": dlPoolsCacheRow([
        makeDlYieldPool({ tvlUsd: 1_000_000_000, apy: 5.2, apyBase: 5.2, apyMean30d: 5.1 }),
      ], nowSec - 60),
      risk_free_rate: healthyRiskFreeRateCacheRow(4, nowSec),
    });
    breakersOpen();
    const testChainRpcs = useEthereumRpcs();
    mockSdaiRate();
    await syncYieldData(db, undefined, testChainRpcs);

    const onChainRow = published(db, "100", "onchain:100");
    const curatedRow = findPublishedYieldRow(
      db,
      "100",
      (row) => row.source_key === "pool-sdai-native" && row.data_source === "defillama",
    );
    expect(onChainRow).toBeDefined();
    expect(curatedRow).toBeDefined();
    expect(Number(onChainRow?.current_apy)).toBeGreaterThan(0);

    delete poolMap["100"];
    onChainConfigs.length = 0;
  });
});
