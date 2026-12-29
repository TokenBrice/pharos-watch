import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResponse, mockFetch } from "@shared/test-utils/mock-fetch";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import {
  TON_NATIVE_ADDRESS,
  fetchTonDexPools,
  getTrackedTonStablecoinContracts,
  scanDedustPoolsStream,
  type TonTrackedToken,
} from "../fetch-ton-dex";
import { buildSymbolLookups } from "../pool-helpers";
import { filterPrimaryPoolsPreferDirectApi } from "../orchestrator";
import { mergeStagedPools } from "../staging-merge";
import { upsertStagedPools } from "../../dex-discovery/persistence";
import { createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { buildDexDirectApiFetchers, integrateDirectApiLiquidityPhase, runDirectApiFetchPhase } from "../orchestrator-phases/direct-api";

const fixtures = setupSqliteFixtures(afterEach);

const USDT_TON = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
const USDE_TON = "EQAIb6KmdfdDR7CN1GBqVJuP25iCnLKCvBlJ07Evuu2dzP5f";
const PEPE_TON = "EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r";

const SAMPLE_TOKENS: TonTrackedToken[] = [
  { stablecoinId: "usdt-tether", symbol: "USDT", address: USDT_TON, decimals: 6 },
  { stablecoinId: "usde-ethena", symbol: "USDe", address: USDE_TON, decimals: 6 },
];

const tracked = new Map(SAMPLE_TOKENS.map((token) => [token.address, token]));
const stablecoinPriceById = new Map([["usdt-tether", 1]]);
const poolAddress = "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4";
const rawPool = "0:8649cad97b5c5bc96a960ef748ea6ccff8601c01616fe995ee6893ae4aa7a6c6";
const rawUsdt = "0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe";
const nonBounceUsdt = "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p";
const dedustRow = { address: poolAddress, type: "volatile", assets: ["native", `jetton:${USDT_TON}`],
  reserves: ["1000000000", "20000000000"] };

function chunkedResponse(
  text: string,
  chunkSize: number,
  options?: { status?: number; onCancel?: () => void },
): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize));
      offset += next.byteLength;
      controller.enqueue(next);
    },
    cancel() {
      options?.onCancel?.();
    },
  });
  return new Response(stream, { status: options?.status ?? 200 });
}

describe("fetchTonDexPools", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { marks: "absent", balances: [100_000, 100_000], cap: 0, veto: false },
    { marks: "partial", balances: [300, 199_700], cap: 600, veto: false },
    { marks: "unneeded for zero reserves", balances: [0, 0], cap: 0, veto: true },
    { marks: "complete", balances: [300, 300], cap: 600, veto: true },
  ])("checks live STON.fi registry recovery when marks are $marks", async ({ marks, balances, cap, veto }) => {
    const { db } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const lookups = buildSymbolLookups();
    const prices = marks === "partial" || marks === "complete" ? stablecoinPriceById : new Map<string, number>();
    const coins = marks === "complete" ? { [`ton:${USDE_TON}`]: { price: 1, timestamp: now, confidence: 1 } } : {};
    const row = { address: poolAddress, token0_address: USDT_TON, token1_address: USDE_TON,
      reserve0: String(balances[0]! * 1e6), reserve1: String(balances[1]! * 1e6), lp_total_supply_usd: "200000" };
    mockFetch([
      { match: "api.ston.fi", respond: () => jsonResponse({ pool_list: [row] }) },
      { match: "api.dedust.io", respond: () => jsonResponse([]) },
      { match: "coins.llama.fi/prices/current/", body: { coins } },
    ], { requireMatch: true });
    const fetchers = buildDexDirectApiFetchers({ db, graphApiKey: null, ...lookups, stablecoinPriceById: prices });
    const phase = await runDirectApiFetchPhase(db, fetchers.filter((f) => f.normalizedProtocol === "ton-dex"), lookups);
    expect(phase.pools).toMatchObject([{ poolAddress, tvlUsd: cap, valueBounded: true }]);
    const belowFloorKeys = new Map<string, number>();
    const knownPoolIndex = createKnownPoolIdentityIndex();
    const metrics = new Map();
    await integrateDirectApiLiquidityPhase({
      ...lookups, directApiPools: phase.pools, knownPoolIndex, metrics, priceObservations: new Map(),
      validationReferences: { rates: {}, type: "fresh", updatedAt: now }, stablecoinPriceById: prices,
      preprocessedPoolCounts: phase.counts, belowFloorKeys,
    });
    expect([...belowFloorKeys.keys()]).toEqual(veto ? [`ton:${poolAddress.toLowerCase()}`] : []);
    await upsertStagedPools(db, [{
      poolId: `ton:${poolAddress}`, stablecoinId: "usdt-tether", source: "gecko_terminal", chain: "ton",
      protocol: "stonfi", dexId: "stonfi", symbol: "USDT / USDe", tvlUsd: 200_000, volume24h: 10_000,
      qualityMultiplier: null, poolType: "generic", feeTier: null, balanceRatio: null, isStable: true,
      baseToken: USDT_TON, quoteToken: USDE_TON, quoteSymbol: "USDe", priceUsd: 1, lockedLiqPct: null,
      rawJson: null, discoveredAt: now - 300, refreshedAt: now - 60,
    }]);
    const result = await mergeStagedPools(db, metrics, knownPoolIndex, now, lookups.chainAddressToId,
      undefined, undefined, undefined, undefined, undefined, undefined, now, { belowFloorKeys });
    expect(result.mergedCount).toBe(veto ? 0 : 1);
    if (!veto) expect(metrics.get("usdt-tether")?.pools).toMatchObject([{ tvlUsd: 200_000 }]);
  });

  it("keeps a fully priced $600 DeDust pool as an exact veto through preference, merge and replay", async () => {
    const { db } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const lookups = buildSymbolLookups();
    const prices = new Map([["usdt-tether", 1], ["usde-ethena", 1]]);
    const dust = { ...dedustRow, assets: [`jetton:${USDT_TON}`, `jetton:${USDE_TON}`],
      reserves: ["300000000", "300000000"] };
    expect((await scanDedustPoolsStream(jsonResponse([dust]), tracked, { stablecoinPriceById })).pools).toEqual([]);
    mockFetch([
      { match: "api.ston.fi", respond: () => jsonResponse({ pool_list: [] }) },
      { match: "api.dedust.io", respond: () => jsonResponse([dust]) },
    ], { requireMatch: true });
    const fetchers = buildDexDirectApiFetchers({ db, graphApiKey: null, ...lookups, stablecoinPriceById: prices });
    const phase = await runDirectApiFetchPhase(db, fetchers.filter((f) => f.normalizedProtocol === "ton-dex"), lookups);
    expect(phase.pools).toMatchObject([{ poolAddress, tvlUsd: 600, valueBounded: true }]);
    const dl = {
      pool: poolAddress.toLowerCase(), project: "dedust", chain: "Ton", tvlUsd: 200_000, symbol: "USDT-USDe",
      underlyingTokens: [USDT_TON, USDE_TON], volumeUsd1d: 10_000, volumeUsd7d: null, stablecoin: true,
      apy: 0, apyBase: null, apyReward: null, count: 1, sigma: 0, exposure: "multi",
    };
    expect(filterPrimaryPoolsPreferDirectApi([dl], phase.pools, lookups.chainAddressToId).filteredPools).toEqual([]);
    const belowFloorKeys = new Map<string, number>();
    const knownPoolIndex = createKnownPoolIdentityIndex();
    const metrics = new Map();
    await integrateDirectApiLiquidityPhase({
      ...lookups, directApiPools: phase.pools, knownPoolIndex, metrics, priceObservations: new Map(),
      validationReferences: { rates: {}, type: "fresh", updatedAt: now }, stablecoinPriceById: prices,
      preprocessedPoolCounts: phase.counts, belowFloorKeys,
    });
    expect([...belowFloorKeys.entries()]).toEqual([[`ton:${poolAddress.toLowerCase()}`, 600]]);
    expect(metrics.size).toBe(0);
    await upsertStagedPools(db, [{
      poolId: `ton:${poolAddress}`, stablecoinId: "usdt-tether", source: "gecko_terminal", chain: "ton",
      protocol: "dedust", dexId: "dedust", symbol: "USDT / USDe", tvlUsd: 200_000, volume24h: 10_000,
      qualityMultiplier: null, poolType: "generic", feeTier: null, balanceRatio: null, isStable: true,
      baseToken: USDT_TON, quoteToken: USDE_TON, quoteSymbol: "USDe", priceUsd: 1, lockedLiqPct: null,
      rawJson: null, discoveredAt: now - 300, refreshedAt: now - 60,
    }]);
    for (const admit of [undefined, () => true]) {
      const result = await mergeStagedPools(db, metrics, admit ? createKnownPoolIdentityIndex() : knownPoolIndex,
        now, lookups.chainAddressToId, undefined, undefined, undefined, undefined, undefined, undefined, now, { belowFloorKeys, admit });
      expect(result).toMatchObject({ mergedCount: 0, skipDimensions: [{ reason: "below_reserve_floor" }] });
      expect(result.priceObservations.size).toBe(0);
    }
  });

  it("lets a fully priced $6,000 DeDust pool veto >=$10k claims without blocking an honest $6,000 fallback row", async () => {
    const { db } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const lookups = buildSymbolLookups();
    const prices = new Map([["usdt-tether", 1], ["usde-ethena", 1]]);
    const mid = { ...dedustRow, assets: [`jetton:${USDT_TON}`, `jetton:${USDE_TON}`],
      reserves: ["3000000000", "3000000000"] };
    mockFetch([
      { match: "api.ston.fi", respond: () => jsonResponse({ pool_list: [] }) },
      { match: "api.dedust.io", respond: () => jsonResponse([mid]) },
    ], { requireMatch: true });
    const fetchers = buildDexDirectApiFetchers({ db, graphApiKey: null, ...lookups, stablecoinPriceById: prices });
    const phase = await runDirectApiFetchPhase(db, fetchers.filter((f) => f.normalizedProtocol === "ton-dex"), lookups);
    expect(phase.pools).toMatchObject([{ poolAddress, tvlUsd: 6_000, valueBounded: true }]);
    const belowFloorKeys = new Map<string, number>();
    const knownPoolIndex = createKnownPoolIdentityIndex();
    await integrateDirectApiLiquidityPhase({
      ...lookups, directApiPools: phase.pools, knownPoolIndex, metrics: new Map(), priceObservations: new Map(),
      validationReferences: { rates: {}, type: "fresh", updatedAt: now }, stablecoinPriceById: prices,
      preprocessedPoolCounts: phase.counts, belowFloorKeys,
    });
    expect([...belowFloorKeys.entries()]).toEqual([[`ton:${poolAddress.toLowerCase()}`, 6_000]]);
    expect(knownPoolIndex.exactKeys.has(`ton:${poolAddress.toLowerCase()}`)).toBe(false);
    await upsertStagedPools(db, [{
      poolId: `ton:${poolAddress}`, stablecoinId: "usdt-tether", source: "cg_onchain", chain: "ton",
      protocol: "dedust", dexId: "dedust", symbol: "USDT / USDe", tvlUsd: 6_000, volume24h: 900,
      qualityMultiplier: null, poolType: "generic", feeTier: null, balanceRatio: null, isStable: true,
      baseToken: USDT_TON, quoteToken: USDE_TON, quoteSymbol: "USDe", priceUsd: 1, lockedLiqPct: null,
      rawJson: null, discoveredAt: now - 300, refreshedAt: now - 60,
    }, {
      poolId: `ton:${poolAddress}`, stablecoinId: "usdt-tether", source: "gecko_terminal", chain: "ton",
      protocol: "dedust", dexId: "dedust", symbol: "USDT / USDe", tvlUsd: 200_000, volume24h: 10_000,
      qualityMultiplier: null, poolType: "generic", feeTier: null, balanceRatio: null, isStable: true,
      baseToken: USDT_TON, quoteToken: USDE_TON, quoteSymbol: "USDe", priceUsd: 1, lockedLiqPct: null,
      rawJson: null, discoveredAt: now - 300, refreshedAt: now - 60,
    }]);
    for (const admit of [undefined, () => true]) {
      const out = new Map();
      const result = await mergeStagedPools(db, out, admit ? createKnownPoolIdentityIndex() : knownPoolIndex,
        now, lookups.chainAddressToId, undefined, undefined, undefined, undefined, undefined, undefined, now, { belowFloorKeys, admit });
      expect(result.mergedCount).toBe(1);
      expect(out.get("usdt-tether")?.pools).toMatchObject([{ tvlUsd: 6_000, source: "cg_onchain" }]);
    }
  });

  it("derives tracked TON stablecoin contracts dynamically from active Pharos metadata", () => {
    const tokens = getTrackedTonStablecoinContracts();
    const bySymbol = new Map(tokens.map((token) => [token.symbol, token]));
    expect(bySymbol.get("USDT")?.address).toBe(USDT_TON);
    expect(bySymbol.get("USDe")?.address).toBe(USDE_TON);
    expect(bySymbol.has("sUSDe")).toBe(true);
    expect(bySymbol.has("FDUSD")).toBe(true);
    expect(bySymbol.has("XAUT")).toBe(true);
    expect(bySymbol.has("XAUH")).toBe(true);
  });

  it("queries STON.fi serially per tracked token, deduplicates pools, parses fees/amp/volume, and streams DeDust with null volume", async () => {
    const stonfiUsdtTon = {
      address: "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4",
      token0_address: USDT_TON,
      token1_address: TON_NATIVE_ADDRESS,
      reserve0: "1800000000000", // 1.8M USDT (6 dec)
      reserve1: "2600000000000000", // 2.6M TON (9 dec)
      lp_total_supply_usd: "3600000.50",
      lp_fee: "7",
      protocol_fee: "3",
      volume_24h_usd: "1973999.54",
      deprecated: false,
    };
    const stonfiUsdeUsdt = {
      address: "EQBSUY4UWGJFAps0KwHY4tpOGqzU41DZhyrT8OuyAWWtnezy",
      token0_address: USDE_TON,
      token1_address: USDT_TON,
      reserve0: "100000000000",
      reserve1: "103000000000",
      lp_total_supply_usd: "203000.00",
      lp_fee: "0",
      protocol_fee: "1",
      volume_24h_usd: "1611.10",
      amp: "100",
      deprecated: false,
    };
    const stonfiSmall = {
      ...stonfiUsdtTon,
      address: "EQSmallPool11111111111111111111111111111111111111",
      lp_total_supply_usd: "9999.99",
    };

    const dedustPayload = JSON.stringify([
      {
        address: "EQUntracked11111111111111111111111111111111111111",
        type: "volatile",
        tradeFee: "0.25",
        assets: ["native", "jetton:EQSomeOtherJetton1111111111111111111111111111111"],
        reserves: ["1000000000000", "2000000000000"],
        volume: ["0", "0"],
      },
      {
        address: "EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r",
        type: "volatile",
        tradeFee: "0.1",
        assets: ["native", `jetton:${USDT_TON}`],
        reserves: ["224000000000000", "328000000000"],
        volume: ["0", "0"],
      },
      {
        address: "EQCKI4F-945vQf-tFEfAeMOYqqJKgneN69LLX_4iSt3snxxf",
        type: "stable",
        tradeFee: "0.05",
        assets: [`jetton:${USDE_TON}`, `jetton:${USDT_TON}`],
        reserves: ["25000000000", "30000000000"],
        volume: ["0", "0"],
      },
      {
        // Phantom PEPE-USDT with only $0.145 USDT -> $0.29 estimated TVL -> dropped below $10K
        address: "EQPhantomDedustPepeUsdt11111111111111111111111111",
        type: "volatile",
        tradeFee: "0.25",
        assets: [`jetton:${PEPE_TON}`, `jetton:${USDT_TON}`],
        reserves: ["999999999999999999999", "145000"],
        volume: ["0", "0"],
      },
    ]);

    const stonfiBodies: Array<Record<string, unknown>> = [];
    const fetchMock = mockFetch(
      [
        {
          match: "https://api.ston.fi/v1/pools/query",
          respond: async (request) => {
            const parsed = (await request.json()) as Record<string, unknown>;
            stonfiBodies.push(parsed);
            const term = (parsed.search_terms as string[])[0];
            if (term === USDT_TON) {
              return jsonResponse({ pool_list: [stonfiUsdtTon, stonfiUsdeUsdt, stonfiSmall] });
            }
            // Returns overlapping USDe-USDT to prove cross-query deduplication.
            return jsonResponse({ pool_list: [stonfiUsdeUsdt] });
          },
        },
        {
          match: "https://api.dedust.io/v2/pools-lite",
          respond: () => chunkedResponse(dedustPayload, 17),
        },
      ],
      { requireMatch: true },
    );

    const result = await fetchTonDexPools({
      trackedContracts: SAMPLE_TOKENS,
      stablecoinPriceById: new Map([
        ["usdt-tether", 1],
        ["usde-ethena", 1],
      ]),
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(stonfiBodies).toEqual([
      {
        search_terms: [USDT_TON],
        condition: "asset:liquidity:very_high | asset:liquidity:high | asset:liquidity:medium | asset:liquidity:low",
        sort_by: ["lp_total_supply_usd:desc"],
        limit: 100,
      },
      {
        search_terms: [USDE_TON],
        condition: "asset:liquidity:very_high | asset:liquidity:high | asset:liquidity:medium | asset:liquidity:low",
        sort_by: ["lp_total_supply_usd:desc"],
        limit: 100,
      },
    ]);
    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.pools).toHaveLength(4);

    const byAddr = new Map(result.pools.map((pool) => [pool.poolAddress, pool]));
    expect(byAddr.get(stonfiUsdtTon.address)).toMatchObject({
      source: "stonfi",
      chain: "ton",
      poolType: "generic",
      tvlUsd: 3_600_000.5,
      volume24hUsd: 1_973_999.54,
      feeRate: 0.001,
      balances: [1_800_000, 2_600_000],
      balancesNormalized: true,
    });
    expect(byAddr.get(stonfiUsdeUsdt.address)).toMatchObject({
      source: "stonfi",
      chain: "ton",
      poolType: "stonfi-stable",
      tvlUsd: 203_000,
      volume24hUsd: 1_611.1,
      feeRate: 0.0001,
      balances: [100_000, 103_000],
      balancesNormalized: true,
    });
    expect(byAddr.get("EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r")).toMatchObject({
      source: "dedust",
      chain: "ton",
      poolType: "generic",
      tvlUsd: 656_000,
      volume24hUsd: null,
      feeRate: 0.001,
      balances: [224_000, 328_000],
      balancesNormalized: true,
    });
    expect(byAddr.get("EQCKI4F-945vQf-tFEfAeMOYqqJKgneN69LLX_4iSt3snxxf")).toMatchObject({
      source: "dedust",
      chain: "ton",
      poolType: "dedust-stable",
      tvlUsd: 55_000,
      volume24hUsd: null,
      feeRate: 0.0005,
      balances: [25_000, 30_000],
      balancesNormalized: true,
    });
  });

  it("streams DeDust cleanly across split UTF-8, escaped quotes/braces, and skips unparsed untracked objects", async () => {
    const raw =
      `[{"address":"EQUntracked","note":"escaped \\"quote\\" and } brace USD\u20ae","nested":{"a":1},"assets":["native","jetton:EQOther"]},` +
      `{"address":"EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4","note":"USD\u20ae \\"stable\\" {ok}","type":"volatile","assets":["native","jetton:${USDT_TON}"],"reserves":["1000000000","20000000000"]}]`;
    // Chunk size 3 splits multi-byte UTF-8 ("₮" = 3 bytes) and escape sequences across chunks.
    const res = chunkedResponse(raw, 3);
    const scanned = await scanDedustPoolsStream(res, tracked, { stablecoinPriceById });
    expect(scanned.error).toBeNull();
    expect(scanned.malformedObjects).toBe(0);
    expect(scanned.pools).toHaveLength(1);
    expect(scanned.pools[0]).toMatchObject({ poolAddress, balances: [1, 20_000] });
  });

  it.each([rawUsdt.toUpperCase(), USDT_TON, nonBounceUsdt])("matches and deduplicates equivalent TON addresses %s", async (address) => {
    const row = { address: rawPool, token0_address: address, token1_address: TON_NATIVE_ADDRESS,
      reserve0: "20000000000", reserve1: "1000000000", lp_total_supply_usd: "40000" };
    mockFetch([
      { match: "api.ston.fi", respond: () => jsonResponse({ pool_list: [row, { ...row, address: poolAddress }] }) },
      { match: "api.dedust.io", respond: () => jsonResponse([
        { ...dedustRow, address: rawPool, assets: ["native", `jetton:${address}`] }, dedustRow,
      ]) },
    ], { requireMatch: true });
    const result = await fetchTonDexPools({ trackedContracts: [{ ...SAMPLE_TOKENS[0]!, address: rawUsdt }], stablecoinPriceById });
    expect(result.pools).toMatchObject([
      { poolAddress, tokens: [{ address: USDT_TON }, { address: TON_NATIVE_ADDRESS }] },
      { poolAddress, tokens: [{ address: TON_NATIVE_ADDRESS }, { address: USDT_TON }] },
    ]);
  });

  it("withholds unknown jetton amounts and ratios and values only the USDT leg", async () => {
    mockFetch([
      { match: "api.ston.fi", respond: () => jsonResponse({ pool_list: [
        { address: poolAddress, token0_address: PEPE_TON, token1_address: USDT_TON,
          reserve0: "1000000000000000000", reserve1: "20000000000", lp_total_supply_usd: "25000000" },
      ] }) },
      { match: "api.dedust.io", respond: () => jsonResponse([{ ...dedustRow, assets: [`jetton:${PEPE_TON}`, `jetton:${USDT_TON}`] }]) },
    ]);
    const result = await fetchTonDexPools({ trackedContracts: SAMPLE_TOKENS, stablecoinPriceById });
    expect(result.pools).toHaveLength(2);
    for (const pool of result.pools) expect(pool).toMatchObject({ tvlUsd: 40000, balancesNormalized: false, balances: null, price: null });
  });

  it("fails closed at the distinct pool limit and rejects addresses with a bad checksum", async () => {
    const bad = { ...dedustRow, assets: ["native", `jetton:${USDT_TON.slice(0, -1)}a`] };
    const scan = (rows: unknown[]) => scanDedustPoolsStream(jsonResponse(rows), tracked, { stablecoinPriceById });
    expect((await scan([bad])).pools).toEqual([]);
    const tooMany = Array.from({ length: 257 }, (_, i) => ({ ...dedustRow, address: `0:${i.toString(16).padStart(64, "0")}` }));
    expect(await scan(tooMany)).toMatchObject({ pools: [], error: "dedust exceeded retained pool limit" });
  });

  it("retains only one shaped pool across 56,000 matching duplicates", async () => {
    const row = JSON.stringify(dedustRow);
    const response = chunkedResponse(`[${(row + ",").repeat(55999)}${row}]`, 16384);
    const scanned = await scanDedustPoolsStream(response, tracked, { stablecoinPriceById });
    expect(scanned.error).toBeNull();
    expect(scanned.pools).toHaveLength(1);
    expect(JSON.stringify(scanned.pools).length).toBeLessThan(1024);
  });

  it("cancels declared oversize and stalled streams before another byte arrives", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { "Content-Length": "101" } });
    expect((await scanDedustPoolsStream(response, tracked, { maxBytes: 100 })).error).toContain("exceeded 100");
    const controller = new AbortController();
    const pending = scanDedustPoolsStream(new Response(new ReadableStream({ cancel })), tracked, { signal: controller.signal });
    controller.abort(new Error("stalled"));
    await expect(pending).rejects.toThrow("stalled");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("races reader.cancel() against abort signal and releases lock when an oversized stream's cancel() never settles", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(`[${"x".repeat(200)}]`));
      },
      cancel,
    });
    const controller = new AbortController();
    const pending = scanDedustPoolsStream(new Response(stream), tracked, {
      maxBytes: 100,
      signal: controller.signal,
    });
    // Wait a tick for the oversized chunk to trigger return + enter finally's stalled cancel().
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancel).toHaveBeenCalledTimes(1);
    controller.abort(new Error("cancel timeout"));
    const result = await pending;
    expect(result.error).toContain("exceeded 100 bytes");
    expect(stream.locked).toBe(false);
  });

  it.each(["[broken,{}]", "[{}{}]", "[{},]", "[,{}]", "[{},,{}]", "[{}false]"])(
    "rejects malformed top-level array framing across chunk boundaries %s", async (input) => {
      const scanned = await scanDedustPoolsStream(chunkedResponse(input, 1), tracked);
      expect(scanned).toMatchObject({ pools: [], error: expect.stringContaining("array framing") });
    },
  );

  it("propagates parent abort during stalled HTTP 503 cancellation", async () => {
    const controller = new AbortController();
    const cancel = vi.fn(() => {
      queueMicrotask(() => controller.abort(new Error("parent stopped")));
      return new Promise<void>(() => {});
    });
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ cancel }), { status: 503 }));
    await expect(fetchTonDexPools({ trackedContracts: SAMPLE_TOKENS.slice(0, 1), signal: controller.signal }))
      .rejects.toThrow("parent stopped");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([200, 503])("bounds both TON response bodies and stalled cancellations on HTTP %s", async (status) => {
    const cancel = vi.fn(() => status === 503 ? new Promise<void>(() => {}) : undefined);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timeout")), 5);
      return controller.signal;
    });
    try {
      vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ cancel }), { status }));
      const result = await fetchTonDexPools({ trackedContracts: SAMPLE_TOKENS.slice(0, 1), stablecoinPriceById });
      expect(result.ok).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("cancels and drains the DeDust reader cleanly on abort or over-cap body (ADR-4)", async () => {
    const cancelOnCap = vi.fn();
    const oversized = chunkedResponse(`[${JSON.stringify({ address: "EQ1", pad: "x".repeat(500) })}]`, 32, {
      onCancel: cancelOnCap,
    });
    const capped = await scanDedustPoolsStream(oversized, tracked, { maxBytes: 100 });
    expect(capped.error).toContain("exceeded 100 bytes");
    expect(cancelOnCap).toHaveBeenCalledTimes(1);

    const cancelOnAbort = vi.fn();
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('[{"address":"EQ1"}'));
        controller.abort(new Error("caller aborted"));
      },
      cancel: cancelOnAbort,
    });
    await expect(
      scanDedustPoolsStream(new Response(stream), tracked, { signal: controller.signal }),
    ).rejects.toThrow("caller aborted");
    expect(cancelOnAbort).toHaveBeenCalledTimes(1);
  });

  it("rejects a $25M STON.fi pool with a $1 18-decimal jetton and only $0.145 USDT", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_798_543_000_000 });
    const { db } = fixtures.open();
    const lookups = {
      chainAddressToId: new Map([[`ton:${USDT_TON}`, "usdt-tether"]]),
      symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      contractMetaByChainAddress: new Map(),
    };

    const tonFetcher = buildDexDirectApiFetchers({
      db,
      graphApiKey: null,
      ...lookups,
      stablecoinPriceById: new Map([["usdt-tether", 1]]),
    }).filter((fetcher) => fetcher.name === "TON DEX");

    expect(tonFetcher).toHaveLength(1);

    mockFetch(
      [
        {
          match: "https://api.ston.fi/v1/pools/query",
          respond: async (request) => {
            const parsed = (await request.json()) as { search_terms?: string[] };
            if (parsed.search_terms?.[0] !== USDT_TON) return jsonResponse({ pool_list: [] });
            return jsonResponse({
              pool_list: [
                {
                  // Phantom PEPE-USDT claiming $25M TVL with only $0.145 USDT
                  address: "EQBSUY4UWGJFAps0KwHY4tpOGqzU41DZhyrT8OuyAWWtnezy",
                  token0_address: PEPE_TON,
                  token1_address: USDT_TON,
                  reserve0: "1000000000000000000",
                  reserve1: "145000",
                  lp_total_supply_usd: "25000000",
                  lp_fee: "20",
                  protocol_fee: "10",
                  volume_24h_usd: "0",
                },
                {
                  // Legitimate TON-USDT ($3.6M TVL, $1.8M USDT tracked side >= 45%)
                  address: "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4",
                  token0_address: USDT_TON,
                  token1_address: TON_NATIVE_ADDRESS,
                  reserve0: "1800000000000",
                  reserve1: "2600000000000000",
                  lp_total_supply_usd: "3600000",
                  lp_fee: "7",
                  protocol_fee: "3",
                  volume_24h_usd: "1973999",
                },
              ],
            });
          },
        },
        {
          match: "https://api.dedust.io/v2/pools-lite",
          respond: () => jsonResponse([]),
        },
        {
          match: "https://coins.llama.fi/prices/current/",
          respond: () =>
            jsonResponse({
              coins: {
                [`ton:${PEPE_TON}`]: {
                  price: 1,
                  symbol: "PEPE",
                  decimals: 18,
                  timestamp: 1_798_542_980,
                  confidence: 0.999,
                },
              },
            }),
        },
      ],
      { requireMatch: true },
    );

    const phase = await runDirectApiFetchPhase(db, tonFetcher, lookups);
    expect(phase.failedSources).toEqual([]);
    const phantom = phase.pools.find(
      (pool) => pool.poolAddress === "EQBSUY4UWGJFAps0KwHY4tpOGqzU41DZhyrT8OuyAWWtnezy",
    );
    const legit = phase.pools.find(
      (pool) => pool.poolAddress === "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4",
    );
    expect(phantom).toBeUndefined();
    expect(legit?.tvlUsd).toBe(3_600_000);
    expect(legit?.valueBounded).toBeUndefined();
  });
});
