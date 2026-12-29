import { afterEach, describe, expect, it, vi } from "vitest";
import type { DexApiPool } from "../../../lib/dex-api-types";
import { makeDexApiFetchResult } from "../../../lib/dex-api-pool-shaping";
import { buildDexDirectApiFetchers, integrateDirectApiLiquidityPhase, type DirectApiCensusScope } from "../orchestrator-phases/direct-api";
import { fetchDirectApiFixture } from "../../__tests__/dex-liquidity-direct-api.test-support";
import { buildAuthoritativeStagedPoolConfirmationIndex as buildPoolIndex } from "../orchestrator-phases/authoritative";
import { buildPrimaryPoolKey, createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { buildKnownPoolAddresses } from "../fetch-primary";
import { initSourcePoolGraph } from "../pool-helpers";
import { buildStagedPoolWriteback } from "../staged-pool-writeback";
import { buildChainAddressKey } from "../../../lib/dex-liquidity-token-resolution";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { computeDexPrices } from "../dex-price-publisher";
import { filterRetainedPools, projectRetainedPoolPrice } from "../scoring-helpers";
import { readPublicPriceRows, seedStagedDexGeneration } from "./scoring-test-support";
import { hasRegisteredDexExecutionTargetOutput } from "../execution-target-registry";
import { capDirectApiPoolValues } from "../independent-pool-value";
import { buildUniV3ExecutionCandidateKey } from "../../measured-execution/inventory";

const SOLANA_POOL_ADDRESS = "11111111111111111111111111111112";
const SOLANA_POOL_KEY = `solana:${SOLANA_POOL_ADDRESS}`;
const SOLANA_USDC_MINT = "UsdcMint";
const SOLANA_USDT_MINT = "UsdtMint";

function makeSolanaDirectPool(overrides: Partial<DexApiPool> = {}): DexApiPool {
  return { source: "raydium", chain: "solana", poolAddress: SOLANA_POOL_ADDRESS, poolType: "raydium-amm", tokens: [{ address: SOLANA_USDC_MINT, symbol: "USDC", decimals: 6, priceUsd: 1 }, { address: SOLANA_USDT_MINT, symbol: "USDT", decimals: 6, priceUsd: 1 }], price: 1, tvlUsd: 4_000_000, volume24hUsd: 100_000, feeRate: 0.0025, balances: [2_000_000, 2_000_000], balancesNormalized: true, ...overrides };
}

type DirectApiScenarioOverrides = Partial<Parameters<typeof integrateDirectApiLiquidityPhase>[0]>;

async function runDirectApiScenario(overrides: DirectApiScenarioOverrides = {}) {
  const params = {
    directApiPools: [makeSolanaDirectPool()],
    knownPoolIndex: createKnownPoolIdentityIndex(),
    contractMetaByChainAddress: new Map(),
    metrics: new Map(),
    priceObservations: new Map(),
    chainAddressToId: new Map([[`solana:${SOLANA_USDC_MINT}`, "usdc-circle"], [`solana:${SOLANA_USDT_MINT}`, "usdt-tether"]]),
    symbolToChainScopedIds: new Map(),
    symbolToIds: new Map(),
    validationReferences: {} as never,
    stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
    ...overrides,
  };
  const phase = await fetchDirectApiFixture([{ name: "fixture", circuitKey: "fixture", normalizedProtocol: "fixture", supportedChains: [], censusScope: "bounded-sample", result: makeDexApiFetchResult(params.directApiPools, { ok: true, degraded: false, errors: [] }) }], params); return integrateDirectApiLiquidityPhase({ ...params, directApiPools: phase.pools, preprocessedPoolCounts: phase.counts });
}

describe("integrateDirectApiLiquidityPhase", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("registers exact ids for sub-threshold direct API pools so staged duplicates cannot re-add them", async () => {
    const poolAddress = "0x4ba45fb7de134bcb24a6053bbe21c3a4be9f85ea"; const knownPoolIndex = createKnownPoolIdentityIndex(), metrics = new Map(), priceObservations = new Map();
    await runDirectApiScenario({
      directApiPools: [makeSolanaDirectPool({ source: "balancer", chain: "plasma", poolAddress, poolType: "balancer-stable", tokens: [{ address: "0x0a1a1a107e45b7ced86833863f482bc5f4ed82ef", symbol: "USDai", decimals: 18 }, { address: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb", symbol: "USDT0", decimals: 6 }], price: 1.0545990385, tvlUsd: 7.24, volume24hUsd: 0, feeRate: 0.0005, balances: [6.991123220641848, 0.000001], balancesNormalized: undefined })],
      knownPoolIndex, metrics, priceObservations, chainAddressToId: new Map([["plasma:0x0a1a1a107e45b7ced86833863f482bc5f4ed82ef", "usdai-usd-ai"]]), stablecoinPriceById: new Map(),
    });
    expect([metrics.size, priceObservations.size, knownPoolIndex.exactKeys.has(`plasma:${poolAddress}`)]).toEqual([0, 0, true]); expect(knownPoolIndex.exactStablecoinIdsByKey.get(`plasma:${poolAddress}`)).toEqual(new Set(["usdai-usd-ai"]));
  });

  it.each([["untracked_token", { tvlUsd: 1_000_000 }, "token-c", [1, 0, 0, 0]], ["invalid_units", { tvlUsd: Number.NaN }, "token-a", [0, 1, 0, 0]], ["below_tvl_threshold", { tvlUsd: 9_999 }, "token-a", [0, 0, 1, 0]]] as const)("counts a direct API pool as %s before identity processing", async (reason, overrides, trackedToken, counts) => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await runDirectApiScenario({ directApiPools: [makeSolanaDirectPool({ tokens: [{ address: "token-a", symbol: "AAA", decimals: 6 }, { address: "token-b", symbol: "BBB", decimals: 6 }], feeRate: null, balancesNormalized: undefined, ...overrides })], chainAddressToId: new Map([[`solana:${trackedToken}`, "aaa-test"]]), stablecoinPriceById: new Map() });
    expect([r.directApiSkippedUntracked, r.directApiSkippedInvalidUnits, r.directApiSkippedBelowTvlThreshold, r.directApiSkippedAboveTvlSanityCap, r.directApiDedupSkippedByAddress]).toEqual([...counts, 0]); expect([r.acceptedByProtocolChain, r.excludedByReason]).toEqual([{}, { [reason]: 1 }]); expect(logSpy).not.toHaveBeenCalledWith("[dex-liquidity] Fetched 1 direct API pools total");
  });

  it("compacts direct results before identity work without losing raw source evidence", async () => {
    const rawPoolCount = 5, retainedPoolCount = 2, trackedAddress = "0x1111111111111111111111111111111111111111"; const hexAddr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    const makePool = (i: number, tracked: boolean): DexApiPool => makeSolanaDirectPool({ source: "balancer", chain: "ethereum", poolAddress: hexAddr(tracked ? i : i + retainedPoolCount), poolType: "balancer-stable", tokens: [{ address: tracked ? trackedAddress : hexAddr(i + rawPoolCount), symbol: tracked ? "TRACKED" : "UNKNOWN", decimals: 6 }, { address: hexAddr(i + rawPoolCount * 2), symbol: "QUOTE", decimals: 6 }], tvlUsd: 1_000_000, volume24hUsd: 50_000, feeRate: null, balances: [500_000, 500_000], balancesNormalized: undefined });
    const rawPools = [...Array.from({ length: retainedPoolCount }, (_, i) => makePool(i, true)), ...Array.from({ length: rawPoolCount - retainedPoolCount }, (_, i) => makePool(i, false))]; const pagination = { state: "partial" as const, headRefreshed: true, pagesFetched: 50, cursor: "next-page", cycleCompleted: false };
    const lookups = { chainAddressToId: new Map([[buildChainAddressKey("ethereum", trackedAddress), "tracked-stablecoin"]]), symbolToChainScopedIds: new Map(), contractMetaByChainAddress: new Map() };
    const compacted = await fetchDirectApiFixture([{ name: "Balancer", circuitKey: "balancer-api", normalizedProtocol: "balancer", supportedChains: ["ethereum"], censusScope: "exhaustive", result: makeDexApiFetchResult(rawPools, { ok: true, degraded: false, errors: [], pagination }) }], lookups); const authoritativeConfirmation = buildPoolIndex(compacted.results);
    expect(compacted.counts).toEqual({ rawPoolCount, retainedPoolCount, skippedInvalidUnitCount: 0, skippedUntrackedCount: 3 }); expect([compacted.pools.length, compacted.results[0]?.result.pools.length, compacted.results[0]?.result.pagination, compacted.sourceWarnings, authoritativeConfirmation.confirmedExactKeysByProtocol.has("balancer")]).toEqual([retainedPoolCount, retainedPoolCount, pagination, [], false]);
    expect(compacted.results[0]?.authoritativeExactPoolKeys).toContain(`ethereum:${hexAddr(rawPoolCount - 1)}`);
    const fluidPhase = await fetchDirectApiFixture([{ name: "Fluid", circuitKey: "fluid-dex-api", normalizedProtocol: "fluid", supportedChains: ["ethereum"], censusScope: "bounded-sample", result: makeDexApiFetchResult([{ ...makePool(0, true), source: "fluid", poolType: "fluid-dex" }], { ok: true, degraded: false, errors: [] }) }], lookups);
    expect([fluidPhase.pools.length, fluidPhase.measuredExecutionPools.length]).toEqual([1, 1]);
  });

  it("retains verified Orca reserves over a larger DL duplicate and fills only its missing week", async () => {
    const knownPoolIndex = createKnownPoolIdentityIndex();
    knownPoolIndex.exactKeys.add(SOLANA_POOL_KEY);
    const graph = initSourcePoolGraph("usdc-circle", "USDC");
    graph.pools.push({ poolId: SOLANA_POOL_KEY, project: "orca", chain: "solana", tvlUsd: 80e6,
      symbol: "USDT-USDC", volumeUsd1d: 500, volumeReading: { volume24hUsd: 500, volume7dUsd: null,
        observedAtSec: 100 }, poolType: "orca-whirlpool", source: "dl" });
    const pool = makeSolanaDirectPool({ source: "orca", poolType: "orca-whirlpool", tvlUsd: 25e6, balances: [12.5e6, 12.5e6],
      volume24hUsd: 1000, volume7dUsd: 8000 });
    const unread = { ...pool, balances: null, reserveVerified: true as const, reservesConclusivelyValued: true as const, conclusiveReserveUsd: 500 };
    await capDirectApiPoolValues(makeNoopD1(), [pool, unread], {
      chainAddressToId: new Map([["solana:UsdcMint", "usdc-circle"]]), symbolToChainScopedIds: new Map(),
    }, new Map([["usdc-circle", 1]]));
    expect(unread.reserveVerified).toBeUndefined();
    expect(unread.reservesConclusivelyValued).toBeUndefined();
    expect(unread.conclusiveReserveUsd).toBeUndefined();
    expect(pool.reserveVerified).toBe(true);
    // A tracked side backing half the published TVL skips the independent quote request.
    expect(pool.reservesConclusivelyValued).toBeUndefined();
    const metrics = new Map([["usdc-circle", graph]]);
    await runDirectApiScenario({ knownPoolIndex, metrics, directApiPools: [pool], volumeObservedAtSec: 200 });
    expect(filterRetainedPools(graph.pools)).toMatchObject([{ tvlUsd: 25e6, source: "direct_api", reserveVerified: true,
      volumeReading: {
        volume24hUsd: 500,
        volume7dUsd: 8000,
        observedAtSec: 100,
        volume7dObservedAtSec: 200,
        volume24hSource: "dl",
        directReading: { volume24hUsd: 1000, volume7dUsd: 8000, observedAtSec: 200 },
      } }]);
    // Writeback must emit the direct pool's own 24h reading ($1000), never DL's $500.
    const writeback = buildStagedPoolWriteback(metrics, 200);
    expect(writeback.pools.find((row) => row.stablecoinId === "usdc-circle")).toMatchObject({
      source: "direct_api", poolId: SOLANA_POOL_KEY, volume24h: 1000,
    });
  });

  it("never relabels DL 24h volume as direct on a $60M Orca replacement lacking a native day reading", async () => {
    const knownPoolIndex = createKnownPoolIdentityIndex();
    knownPoolIndex.exactKeys.add(SOLANA_POOL_KEY);
    const graph = initSourcePoolGraph("usdc-circle", "USDC");
    graph.pools.push({
      poolId: SOLANA_POOL_KEY, project: "orca", chain: "solana", tvlUsd: 60e6,
      symbol: "USDT-USDC", volumeUsd1d: 60_000,
      volumeReading: { volume24hUsd: 60_000, volume7dUsd: null, observedAtSec: 100 },
      poolType: "orca-whirlpool", source: "dl",
    });
    const directOrca = makeSolanaDirectPool({
      source: "orca", poolType: "orca-whirlpool", tvlUsd: 60e6, balances: [30e6, 30e6],
      volume24hUsd: null, volume7dUsd: 420_000, reserveVerified: true,
    });
    const metrics = new Map([["usdc-circle", graph]]);
    await runDirectApiScenario({ knownPoolIndex, metrics, directApiPools: [directOrca], volumeObservedAtSec: 200 });
    expect(graph.pools).toMatchObject([{
      poolId: SOLANA_POOL_KEY,
      source: "direct_api",
      tvlUsd: 60e6,
      reserveVerified: true,
      volumeUsd1d: 60_000,
      volumeReading: {
        volume24hUsd: 60_000,
        volume7dUsd: 420_000,
        observedAtSec: 100,
        volume7dObservedAtSec: 200,
        volume24hSource: "dl",
        directReading: { volume24hUsd: null, volume7dUsd: 420_000, observedAtSec: 200 },
      },
    }]);
    // Direct writeback excludes DL's $60K day so dex_pool_registry never receives DL volume as direct.
    const writeback = buildStagedPoolWriteback(metrics, 200);
    expect(writeback.pools.find((row) => row.stablecoinId === "usdc-circle")).toMatchObject({
      source: "direct_api",
      poolId: SOLANA_POOL_KEY,
      tvlUsd: 60e6,
      volume24h: null,
    });
  });

  it("matches lowercased TON DL duplicates against mixed-case friendly DeDust direct pools and retains friendly writeback", async () => {
    const dedustFriendly = "EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r";
    const usdtTon = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
    const tonNative = "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c";
    const dlPoolId = buildPrimaryPoolKey("ton", dedustFriendly, "dedust");
    expect(dlPoolId).toBe(`ton:${dedustFriendly.toLowerCase()}`);

    const knownPoolIndex = createKnownPoolIdentityIndex();
    knownPoolIndex.exactKeys.add(dlPoolId);
    const graph = initSourcePoolGraph("usdt-tether", "USDT");
    graph.pools.push({
      poolId: dlPoolId,
      project: "dedust",
      chain: "ton",
      tvlUsd: 80e6,
      symbol: "TON-USDT",
      volumeUsd1d: 500,
      volumeReading: { volume24hUsd: 500, volume7dUsd: null, observedAtSec: 100 },
      poolType: "generic",
      source: "dl",
    });

    const dedustDirect: DexApiPool = {
      source: "dedust",
      chain: "ton",
      poolAddress: dedustFriendly,
      poolType: "generic",
      tokens: [
        { address: tonNative, symbol: "TON", decimals: 9, priceUsd: 2 },
        { address: usdtTon, symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
      price: 2,
      tvlUsd: 25e6,
      volume24hUsd: null,
      feeRate: 0.001,
      balances: [6.25e6, 12.5e6],
      balancesNormalized: true,
      reserveVerified: true,
    };

    const metrics = new Map([["usdt-tether", graph]]);
    await runDirectApiScenario({
      knownPoolIndex,
      metrics,
      directApiPools: [dedustDirect],
      chainAddressToId: new Map([[`ton:${usdtTon}`, "usdt-tether"]]),
      stablecoinPriceById: new Map([["usdt-tether", 1]]),
      volumeObservedAtSec: 200,
    });

    expect(filterRetainedPools(graph.pools)).toMatchObject([{
      poolId: `ton:${dedustFriendly}`,
      source: "direct_api",
      project: "dedust",
      chain: "ton",
      tvlUsd: 25e6,
      reserveVerified: true,
      volumeReading: {
        volume24hUsd: 500,
        volume7dUsd: null,
        observedAtSec: 100,
        volume24hSource: "dl",
        directReading: { volume24hUsd: null, volume7dUsd: null, observedAtSec: 200 },
      },
    }]);

    const writeback = buildStagedPoolWriteback(metrics, 200);
    expect(writeback.skippedUntrustedIds).toBe(0);
    expect(writeback.pools).toMatchObject([{
      poolId: `ton:${dedustFriendly}`,
      source: "direct_api",
      tvlUsd: 25e6,
      volume24h: null,
    }]);
  });

  it("enriches an exact primary duplicate with supported execution evidence without double counting", async () => {
    const knownPoolIndex = createKnownPoolIdentityIndex(), usdcMetrics = initSourcePoolGraph("usdc-circle", "USDC"); knownPoolIndex.exactKeys.add(SOLANA_POOL_KEY);
    usdcMetrics.pools.push({ poolId: SOLANA_POOL_KEY, project: "raydium", chain: "Solana", tvlUsd: 4_000_000, symbol: "USDT-USDC", volumeUsd1d: null, volumeReading: { volume24hUsd: null, volume7dUsd: 238.24268, observedAtSec: 1_797_984_632, volume7dObservedAtSec: 1_797_984_612 }, poolType: "raydium-amm", source: "dl" }); const metrics = new Map([["usdc-circle", usdcMetrics]]), priceObservations = new Map();
    const result = await runDirectApiScenario({ knownPoolIndex, metrics, priceObservations }); expect([result.directApiDedupSkippedByAddress, usdcMetrics.pools.map((p) => [p.source, p.tvlUsd]), metrics.get("usdt-tether")?.pools.map((p) => [p.source, p.tvlUsd])]).toEqual([1, [["dl", 4_000_000]], [["direct_api", 4_000_000]]]);
    expect(usdcMetrics.pools[0]?.volumeReading).toMatchObject({ volume24hUsd: 100_000, volume7dUsd: 238.24268, volume7dObservedAtSec: 1_797_984_612 }); expect(usdcMetrics.pools[0]?.extra?.ammExecutionModel).toMatchObject({ invariant: "constant-product", trackedTokenIndex: 0 });
    expect(priceObservations.get("usdc-circle")).toEqual([expect.objectContaining({ price: 1, tvl: 4_000_000, poolKey: SOLANA_POOL_KEY, identityConfidence: "exact", sourceFamily: "direct_api" })]);
  });

  it.each([
    ["new", -30, -60, true],
    ["new", undefined, -60, false],
    ["new", 1, -60, false],
    ["new", -4_500, -60, false],
    ["new", -30, undefined, false],
    ["exact", -120, -60, true],
    ["exact", undefined, -60, false],
    ["incompatible", -30, -60, false],
  ] as const)("admits a ratio through retention and publication only with both clocks and compatible identity (%s, %s, %s)", async (mode, ratioOffset, markOffset, admitted) => {
    const nowSec = 1_790_000_000; vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000); const ratioObservedAtSec = ratioOffset == null ? undefined : nowSec + ratioOffset; const mark = markOffset == null ? undefined : { priceUsd: 0.87, observedAtSec: nowSec + markOffset, source: "coinbase+kraken" }; const pool = makeSolanaDirectPool({ price: 1 / 0.87, ratioObservedAtSec });
    for (const token of pool.tokens) delete token.priceUsd;
    const stablecoinPriceById = Object.assign(new Map([["usdt-tether", 0.87]]), { marketMarks: new Map(mark ? [["usdt-tether", mark]] : []) }); const knownPoolIndex = createKnownPoolIdentityIndex(); const metric = initSourcePoolGraph("usdc-circle", "USDC"); const metrics = new Map([["usdc-circle", metric]]); const priceObservations = new Map();
    if (mode !== "new") {
      knownPoolIndex.exactKeys.add(SOLANA_POOL_KEY); metric.pools.push({ poolId: SOLANA_POOL_KEY, project: mode === "exact" ? "raydium" : "orca", chain: "solana", tvlUsd: 5_000_000, symbol: "USDT / USDC", volumeUsd1d: 100_000, poolType: "raydium-amm", source: "dl" });
    }
    await runDirectApiScenario({ knownPoolIndex, metrics, priceObservations, directApiPools: [pool], stablecoinPriceById }); const retained = filterRetainedPools(metric.pools);
    const observedAt = admitted ? Math.min(ratioObservedAtSec!, mark!.observedAtSec) : undefined; expect(retained).toEqual([expect.objectContaining({ poolId: SOLANA_POOL_KEY, source: mode === "new" ? "direct_api" : "dl", tvlUsd: mode === "new" ? 4_000_000 : 5_000_000 })]);
    const counterpartyPrice = { ...mark, stablecoinId: "usdt-tether" }; const observation = expect.objectContaining({ price: expect.closeTo(1), observedAt, poolKey: SOLANA_POOL_KEY, identityConfidence: "exact", sourceFamily: "direct_api", counterpartyPrice }); expect(retained[0]?.price).toEqual(admitted ? expect.closeTo(1) : undefined); expect(retained[0]?.priceObservedAt).toBe(observedAt);
    expect(retained[0]?.priceCounterparty).toEqual(admitted ? counterpartyPrice : undefined); expect(projectRetainedPoolPrice(retained[0]!)).toEqual(admitted ? observation : null); expect(priceObservations.get("usdc-circle")).toEqual(admitted ? [observation] : undefined); const { db, sqlite, generationId } = seedStagedDexGeneration({ nowSec });
    try {
      await computeDexPrices({ db, generationId, nowSec, retainedPoolsByStablecoin: new Map([["usdc-circle", retained]]), exactPriceEvidenceByStablecoin: priceObservations, primaryPrices: new Map([["usdc-circle", 1]]) });
      const rows = readPublicPriceRows(sqlite); expect(rows).toEqual(admitted ? [expect.objectContaining({ stablecoin_id: "usdc-circle", dex_price_usd: expect.closeTo(1), source_pool_count: 1, source_total_tvl: 4_000_000 })] : []);
      if (admitted) expect(JSON.parse(rows[0]!.price_sources_json!).displaySources).toEqual([expect.objectContaining({ protocol: "raydium", observedAt, aggregateObservedAt: null, displayAggregateObservedAt: observedAt, upstreamKeys: [SOLANA_POOL_KEY, "venue:coinbase", "venue:kraken"], sourceFamily: "direct_api" })]);
    } finally { sqlite.close(); }
  });

  it("does not overwrite retained exact-pool evidence when protocol compatibility fails", async () => {
    const knownPoolIndex = createKnownPoolIdentityIndex(), usdcMetrics = initSourcePoolGraph("usdc-circle", "USDC"); knownPoolIndex.exactKeys.add(SOLANA_POOL_KEY);
    usdcMetrics.pools.push({ poolId: SOLANA_POOL_KEY, project: "retained-primary-protocol", chain: "Solana", tvlUsd: 4_000_000, symbol: "USDC / USDT", volumeUsd1d: 100_000, poolType: "primary-stable", source: "dl", extra: { ammExecutionModel: { source: "balancer", invariant: "stableswap", trackedTokenIndex: 0, feeRate: 0.0001, tokens: makeSolanaDirectPool().tokens.map(({ address, symbol }) => ({ address, symbol, decimals: 6, balance: 2_000_000, referencePriceUsd: 1, referencePriceSource: "tracked-market" as const })) } } });
    await runDirectApiScenario({ knownPoolIndex, metrics: new Map([["usdc-circle", usdcMetrics]]), priceObservations: new Map() }); expect([usdcMetrics.pools.reduce((t, p) => t + p.tvlUsd, 0), usdcMetrics.pools.length]).toEqual([4_000_000, 1]); expect(usdcMetrics.pools[0]?.extra?.ammExecutionModel).toMatchObject({ source: "balancer", invariant: "stableswap", feeRate: 0.0001 });
  });

  it.each([100_000, 0, null])("retains PancakeSwap's own clock for volume %s and keeps empty chain counts", async (volume24hUsd) => {
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7", volumeWindowEndSec = 1_800_000_000;
    const pool = { ...makeSolanaDirectPool({ source: "pancakeswap", chain: "ethereum", volume24hUsd, poolAddress: "0x00000000000000000000000000000000000000aa", poolType: "pancakeswap-v3-1bp", tokens: [{ address: usdc, symbol: "USDC", decimals: 6 }, { address: usdt, symbol: "USDT", decimals: 6 }] }), volumeWindowEndSec: volume24hUsd == null ? null : volumeWindowEndSec }; const metrics = new Map();
    const result = await runDirectApiScenario({ directApiPools: [pool], metrics, volumeObservedAtSec: volumeWindowEndSec + 600, chainAddressToId: new Map([[buildChainAddressKey("ethereum", usdc), "usdc-circle"], [buildChainAddressKey("ethereum", usdt), "usdt-tether"]]), stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]), attemptedProtocolChains: ["pancakeswap:bsc", "pancakeswap:ethereum", "pancakeswap:base"] });
    expect(result.acceptedByProtocolChain).toEqual({ "pancakeswap:bsc": 0, "pancakeswap:ethereum": 1, "pancakeswap:base": 0 }); expect(metrics.get("usdc-circle")?.pools[0]?.volumeReading).toMatchObject({ volume24hUsd, observedAtSec: pool.volumeWindowEndSec });
  });

  it("keeps a distinct direct 25 bp PancakeSwap v3 pool beside fee-less amm and 1 bp v3 DL rows", async () => {
    const tokens = ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0xdac17f958d2ee523a2206206994597c13d831ec7"];
    const dl = (pool: string, project: string, poolMeta?: string) => ({ pool, chain: "Ethereum", project, symbol: "USDC-USDT", poolMeta, tvlUsd: 1_000_000, volumeUsd1d: 0, volumeUsd7d: 0, underlyingTokens: tokens, stablecoin: true, apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "multi", count: 1 });
    const result = await runDirectApiScenario({
      knownPoolIndex: buildKnownPoolAddresses([dl("amm-uuid", "pancakeswap-amm"), dl("v3-uuid", "pancakeswap-amm-v3", "0.01%")], new Set(), new Map(), new Map()),
      directApiPools: [makeSolanaDirectPool({ source: "pancakeswap", chain: "ethereum", poolAddress: "0x00000000000000000000000000000000000000bb", poolType: "pancakeswap-v3-25bp", tokens: tokens.map((address, index) => ({ address, symbol: ["USDC", "USDT"][index]!, decimals: 6 })) })],
      chainAddressToId: new Map(tokens.map((address, index) => [buildChainAddressKey("ethereum", address), ["usdc-circle", "usdt-tether"][index]!])),
    });
    expect(result.acceptedByProtocolChain).toEqual({ "pancakeswap:ethereum": 1 });
  });
});

const ETHEREUM_POOL_KEY = "ethereum:0x4ba45fb7de134bcb24a6053bbe21c3a4be9f85ea";

describe("buildAuthoritativeStagedPoolConfirmationIndex", () => {
  type AuthEntry = Parameters<typeof buildPoolIndex>[0][number];
  function makeAuthEntry(overrides: Partial<AuthEntry> = {}): AuthEntry { return { name: "Balancer", circuitKey: "balancer-api", normalizedProtocol: "balancer", supportedChains: ["ethereum"], censusScope: "exhaustive", authoritativeExactPoolKeys: new Set([ETHEREUM_POOL_KEY]), result: { pools: [], ok: true, degraded: false, errors: [] }, ...overrides }; }

  it("requires positive exhaustive authority even when raw identities and a healthy result exist", () => {
    const entry = makeAuthEntry({ name: "Undeclared", circuitKey: "undeclared-api", normalizedProtocol: "undeclared" }); Reflect.deleteProperty(entry, "censusScope"); const index = buildPoolIndex([entry]); expect([index.enforcedChainsByProtocol.size, index.confirmedExactKeysByProtocol.size]).toEqual([0, 0]);
  });

  it.each([
    { label: "a sibling chain returned no pools", entry: makeAuthEntry({ supportedChains: ["ethereum", "plasma"] }), chains: ["ethereum"] },
    { label: "warning-only authoritative protocol fetches", entry: makeAuthEntry({ result: { pools: [], ok: true, degraded: false, errors: [], warnings: ["page 1 skipped 1 malformed pool rows"] } }), chains: ["ethereum"] },
  ])("enforces confirmation when $label", ({ entry, chains }) => {
    const index = buildPoolIndex([entry]); expect(index.enforcedChainsByProtocol.get("balancer")).toEqual(new Set(chains)); expect(index.confirmedExactKeysByProtocol.get("balancer")).toEqual(new Set([ETHEREUM_POOL_KEY]));
  });

  it.each<{ name: string; entry: AuthEntry }>([
    { name: "fails open when the authoritative fetch has a real failure", entry: makeAuthEntry({ supportedChains: ["plasma"], result: { pools: [], ok: true, degraded: true, errors: ["partial"] } }) },
    { name: "fails open when the authoritative fetch has mixed warnings and real failures", entry: makeAuthEntry({ result: { pools: [], ok: true, degraded: true, errors: ["balancer page 2 returned 503"], warnings: ["page 1 skipped 1 malformed pool rows"] } }) },
    { name: "fails open while a paginated authoritative inventory is incomplete", entry: makeAuthEntry({ name: "PancakeSwap", circuitKey: "pancakeswap-api", normalizedProtocol: "pancakeswap", supportedChains: ["bsc"], result: { pools: [], ok: true, degraded: false, errors: [], pagination: { state: "partial", headRefreshed: true, pagesFetched: 3, cursor: "750", cycleCompleted: false } } }) },
    { name: "never enforces from a bounded-sample census", entry: makeAuthEntry({ name: "Meteora", circuitKey: "meteora-api", normalizedProtocol: "meteora", supportedChains: ["solana"], censusScope: "bounded-sample", authoritativeExactPoolKeys: new Set(["solana:5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"]) }) },
    { name: "never enforces when the census produced no identity at all", entry: makeAuthEntry({ name: "Aerodrome Slipstream", circuitKey: "aerodrome-slipstream-api", normalizedProtocol: "aerodrome", supportedChains: ["base"], authoritativeExactPoolKeys: new Set<string>() }) },
    { name: "never enforces from the compacted tracked-token pool list", entry: makeAuthEntry({ name: "Orca", circuitKey: "orca-api", normalizedProtocol: "orca", supportedChains: ["solana"], authoritativeExactPoolKeys: undefined, result: { pools: [makeSolanaDirectPool({ source: "orca", poolAddress: "2D9mokxthTheNAU6hCWGRXdNmhNQoypHs1JcRCbwkgLL", poolType: "orca-whirlpool", price: 100, tvlUsd: 1_000_000, volume24hUsd: 0, feeRate: null, balances: null })], ok: true, degraded: false, errors: [] } }) },
  ])("$name", ({ entry }) => {
    const index = buildPoolIndex([entry]); expect([index.enforcedChainsByProtocol.size, index.confirmedExactKeysByProtocol.size]).toEqual([0, 0]);
  });
});

describe("direct API census scope declarations", () => {
  // One matrix enrolls every descriptor's maximum authority and stop policy.
  // Completion must describe this run, never a resumed multi-run rotation.
  const contracts: { name: string; censusScope: DirectApiCensusScope; stop: string }[] = [
    { name: "Fluid", censusScope: "bounded-sample", stop: "tracked-token extract" },
    { name: "PancakeSwap", censusScope: "exhaustive", stop: "single-page chain census; multi-page chains incomplete" },
    { name: "Meteora", censusScope: "bounded-sample", stop: "three-page head sample" },
    { name: "Raydium", censusScope: "exhaustive", stop: "short page or below admission floor; cap is partial" },
    { name: "Orca", censusScope: "exhaustive", stop: "four-page budget; contiguous exhausted run only" },
    { name: "Aerodrome Slipstream", censusScope: "bounded-sample", stop: "tracked priceable reserve extract" },
    { name: "Uniswap V3 BSC shadow", censusScope: "bounded-sample", stop: "bounded staged exact-pool recovery" },
    { name: "TON DEX", censusScope: "bounded-sample", stop: "tracked TON jetton STON.fi + streamed DeDust extract" },
  ];
  const fetchers = buildDexDirectApiFetchers({ db: makeNoopD1(), graphApiKey: null, chainAddressToId: new Map(), symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map() });

  it.each(contracts)("$name declares its $stop census contract", ({ name, censusScope }) => {
    const fetcher = fetchers.find((adapter) => adapter.name === name)!; expect(fetcher.censusScope).toBe(censusScope);
    for (const scan of ["exhausted", "capped", "later-page-failure", "malformed-identity", "resumed-tail"] as const) {
      const chain = fetcher.supportedChains[0];
      const index = buildPoolIndex([{
        ...fetcher,
        authoritativeExactPoolKeys: new Set([`${chain}:pool`]),
        result: {
          pools: [], ok: true, degraded: scan === "later-page-failure", errors: [],
          physicalPoolCensus: { exactPoolKeys: [`${chain}:pool`], incompleteChains: scan === "malformed-identity" ? [chain] : [] },
          pagination: { state: scan === "exhausted" || scan === "malformed-identity" ? "complete" : "partial", headRefreshed: true, pagesFetched: 1, cursor: scan === "exhausted" ? null : "tail", cycleCompleted: scan === "exhausted" || scan === "malformed-identity" || scan === "resumed-tail" },
        },
      }]);
      expect(index.enforcedChainsByProtocol.get(fetcher.normalizedProtocol)?.has(chain) ?? false, `${name}: ${scan}`).toBe(censusScope === "exhaustive" && scan === "exhausted");
    }
  });
});

describe("direct API execution-target registry hook", () => {
  const TOKEN0 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"; const TOKEN1 = "0xdac17f958d2ee523a2206206994597c13d831ec7"; const V3_POOL = "0x3416cf6c708da44db2624d63ea0aaef7113527c6";

  function exactV3DirectPool(): DexApiPool { return { source: "uniswap-v3-shadow", chain: "ethereum", poolAddress: V3_POOL, poolType: "uniswap-v3-1bp", tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }], price: 1, tvlUsd: 1_000_000, volume24hUsd: 50_000, feeRate: 0.0001, balances: null }; }
  function baseParams(pool: DexApiPool) {
    return { directApiPools: [pool], knownPoolIndex: createKnownPoolIdentityIndex(), contractMetaByChainAddress: new Map(), metrics: new Map(), priceObservations: new Map(), chainAddressToId: new Map([[`ethereum:${TOKEN0}`, "usdc-circle"], [`ethereum:${TOKEN1}`, "usdt-tether"]]), symbolToChainScopedIds: new Map(), symbolToIds: new Map(), validationReferences: {} as never, stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]) };
  }

  async function runAdmittedScenario(params: Parameters<typeof integrateDirectApiLiquidityPhase>[0] | Omit<Parameters<typeof integrateDirectApiLiquidityPhase>[0], "preprocessedPoolCounts">) {
    const phase = await fetchDirectApiFixture([{ name: "fixture", circuitKey: "fixture", normalizedProtocol: "fixture", supportedChains: [], censusScope: "bounded-sample", result: makeDexApiFetchResult(params.directApiPools, { ok: true, degraded: false, errors: [] }) }], params);
    if (params.directApiPools.some((pool) => pool.source === "uniswap-v3-shadow")) {
      expect(phase.measuredExecutionPools).toHaveLength(1); expect(phase.pools).toHaveLength(0);
    }
    return integrateDirectApiLiquidityPhase({ ...params, directApiPools: phase.pools, preprocessedPoolCounts: phase.counts });
  }

  it("distinguishes no registered output from a fail-closed factory result", () => {
    expect(hasRegisteredDexExecutionTargetOutput({})).toBe(false); expect(hasRegisteredDexExecutionTargetOutput({ executionCapabilityGate: undefined })).toBe(false); expect(hasRegisteredDexExecutionTargetOutput({ executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" } })).toBe(true);
  });

  it.each([
    { label: "normalizes DL delimiters and token order", symbol: "USDT-USDC", project: "uniswap-v3", attached: true },
    { label: "ignores a provider display fee annotation", symbol: "USDC / USDT 0.01%", project: "uniswap-v3", attached: true },
    { label: "rejects different token constituents", symbol: "DAI-USDC", project: "uniswap-v3", attached: false },
    { label: "rejects a conflicting protocol", symbol: "USDT-USDC", project: "pancakeswap", attached: false },
  ])("$label without admitting shadow inventory to scoring", async ({ symbol, project }) => {
    const pool = exactV3DirectPool(); const params = baseParams(pool); const key = buildUniV3ExecutionCandidateKey("ethereum", [TOKEN0, TOKEN1], 100)!; params.knownPoolIndex.exactKeys.add(`ethereum:${V3_POOL}`);
    const metric = initSourcePoolGraph("usdc-circle", "USDC"); metric.pools.push({ poolId: `ethereum:${V3_POOL}`, project, chain: "Ethereum", tvlUsd: pool.tvlUsd, symbol, volumeUsd1d: pool.volume24hUsd, poolType: "cg-concentrated", source: "dl", extra: { executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" } } }); params.metrics.set("usdc-circle", metric);
    await runAdmittedScenario({ ...params, executionTargetContext: { uniV3ExecutionCandidates: new Map([[key, [{ chain: "ethereum", poolAddress: V3_POOL, feePips: 100, tvlUsd: pool.tvlUsd, token0Price: 1, token1Price: 1, tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }] }]]]), uniswapV4ExecutionCandidates: new Map(), measuredTargetCapturedAt: 1_788_274_041, contractMetaByChainAddress: new Map() } });
    expect([metric.pools.reduce((t, p) => t + p.tvlUsd, 0), metric.pools.length, metric.pools[0]?.extra?.measuredExecutionTarget, metric.pools[0]?.extra?.executionCapabilityGate?.reason]).toEqual([pool.tvlUsd, 1, undefined, "target-unresolved"]);
  });

  it("leaves an unregistered direct pool on the existing integration path", async () => {
    const pool: DexApiPool = { source: "raydium", chain: "solana", poolAddress: "11111111111111111111111111111111", poolType: "raydium-amm", tokens: [{ address: "UsdcMint", symbol: "USDC", decimals: 6 }, { address: "UsdtMint", symbol: "USDT", decimals: 6 }], price: 1, tvlUsd: 1_000_000, volume24hUsd: 50_000, feeRate: 0.0025, balances: [500_000, 500_000], balancesNormalized: true };
    const makeParams = () => ({ ...baseParams(pool), chainAddressToId: new Map([["solana:UsdcMint", "usdc-circle"], ["solana:UsdtMint", "usdt-tether"]]) }); const baseline = makeParams(), candidate = makeParams();
    await runAdmittedScenario(baseline); await runAdmittedScenario({ ...candidate, executionTargetContext: { uniV3ExecutionCandidates: new Map(), uniswapV4ExecutionCandidates: new Map(), measuredTargetCapturedAt: 1_788_274_041, contractMetaByChainAddress: new Map() } }); expect([candidate.metrics, candidate.priceObservations]).toEqual([baseline.metrics, baseline.priceObservations]);
  });
});
