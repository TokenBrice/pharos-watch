import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import { fetchFluidPools } from "../dex-liquidity/fetch-fluid";
import { fetchOrcaPools } from "../dex-liquidity/fetch-orca";
import { fetchRaydiumPools } from "../dex-liquidity/fetch-raydium";
import { createIndependentTokenPriceMemo, flushIndependentTokenPriceMemo, loadIndependentTokenPrices } from "../dex-liquidity/independent-pool-value";
import { jsonResponse, mockFetch as createFetchMock } from "@shared/test-utils/mock-fetch";
import {
  fetchDirectApiFixture,
  makeCursorDb,
  makeFluidRpcResponse,
  makeFluidTicker,
  makeOrcaPool,
  orcaRoute,
} from "./dex-liquidity-direct-api.test-support";
import { RAYDIUM_CAPTURES as recorded, SOLANA_TRX, SOLANA_USDC } from "../dex-liquidity/__tests__/fixtures/pool-value-captures";
import { acknowledgeDexSourcePagination as acknowledge } from "../../lib/dex-market-primitives/source-pagination-state";
import { buildAuthoritativeStagedPoolConfirmationIndex as buildPoolIndex } from "../dex-liquidity/orchestrator-phases/authoritative";
import { buildDexDirectApiFetchers, runDirectApiFetchPhase } from "../dex-liquidity/orchestrator-phases/direct-api";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";

const fixtures = setupSqliteFixtures(afterEach);

vi.mock("../../lib/abort", async () => {
  const actual = await vi.importActual<typeof import("../../lib/abort")>("../../lib/abort");
  return {
    ...actual,
    sleepWithSignal: vi.fn(async () => {}),
  };
});

let mockFetch = createFetchMock([], { requireMatch: true });

function mockJsonFetch(body: unknown, status = 200): void {
  mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(body, status)));
}

function mockTextFetch(body: string, status: number): void {
  mockFetch.mockImplementation(() => Promise.resolve(new Response(body, { status })));
}

function makeFluidEthRpcs() {
  return new Map<string, ChainRpcConfig>([["ethereum", makeChainRpcConfig({ chainId: "ethereum", chainName: "Ethereum", rpcUrls: ["https://rpc.example"], explorerUrl: "https://etherscan.io" })]]);
}

function makeRaydiumPool(overrides: Record<string, unknown> = {}) {
  return { type: "Concentrated", id: "pool1", mintA: { address: "addr1", symbol: "USDC", decimals: 6 }, mintB: { address: "addr2", symbol: "USDT", decimals: 6 }, price: 1.0, tvl: 100_000, mintAmountA: 50_000, mintAmountB: 50_000, feeRate: 0.0001, day: { volume: 5_000 }, ...overrides };
}

function raydiumPage(rows: unknown[]) {
  return jsonResponse({ success: true, data: { count: rows.length, data: rows } });
}

function orcaResponse(data: unknown[], next: string | null = null) {
  return { data, meta: { cursor: { next } } };
}

describe("fetchFluidPools", () => {
  const FLUID_POOL_ADDRESS = "0x1111111111111111111111111111111111111111";

  afterEach(() => {
    mockFetch = createFetchMock([], { requireMatch: true });
  });

  it("fetches all chains and normalizes to DexApiPool[]", async () => {
    mockJsonFetch([makeFluidTicker()]);
    const pools = await fetchFluidPools();
    expect(pools.pools.length).toBeGreaterThan(0);
    expect(pools.ok).toBe(true);
    expect(pools.degraded).toBe(false);
    const pool = pools.pools[0];
    expect(pool.source).toBe("fluid");
    expect(pool.poolType).toBe("fluid-dex");
    expect(pool.tvlUsd).toBe(500_000);
    expect(pool.price).toBeCloseTo(0.9999);
    expect(pool.tokens).toHaveLength(2);
  });

  function mockFluidReads(tickers: unknown[], isRpc: (url: string) => boolean, failedRead?: string) {
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://api.fluid.instadapp.io/v2/1/dexes/stats/tickers") return jsonResponse(tickers);
      if (url.startsWith("https://api.fluid.instadapp.io/v2/")) return jsonResponse([]);
      if (!isRpc(url)) return new Response("unexpected", { status: 500 });
      const body = String(init?.body ?? "");
      if (failedRead !== "all") {
        if (body.includes("0x957755e6") && failedRead !== "collateral") return makeFluidRpcResponse([1_500_000, 500_000, 0, 0]);
        if (body.includes("0x55181f11") && failedRead !== "debt") return makeFluidRpcResponse([0, 0, 500_000, 2_500_000, 0, 0]);
        if (body.includes("0x42fcc6fb")) return makeFluidRpcResponse([100]);
      }
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: `0x${"z".repeat(64)}` });
    });
  }
  const isExampleRpc = (url: string) => url === "https://rpc.example";

  it("hydrates balances and fee rate from the Fluid DexReservesResolver when available", async () => {
    mockFluidReads([makeFluidTicker()], (url) => url.includes("ethereum-rpc.publicnode.com") || url.includes("eth.drpc.org"));
    const pools = await fetchFluidPools();
    expect(pools.pools[0].balances).toEqual([2_000_000, 3_000_000]);
    expect(pools.pools[0].feeRate).toBeCloseTo(0.0001);
  });

  it.each(["all", "collateral", "debt"])("keeps Fluid source healthy when retained-pool enrichment fails (%s)", async (failedRead) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFluidReads([makeFluidTicker()], isExampleRpc, failedRead);
    const pools = await fetchFluidPools(undefined, makeFluidEthRpcs());
    expect(pools.pools.map((pool) => pool.poolAddress)).toEqual([FLUID_POOL_ADDRESS]);
    expect(pools.pools[0]).toMatchObject({ balances: null, feeRate: failedRead === "all" ? null : 0.0001, tvlUsd: 500_000, tokenVolumes24h: [100_000, 100_000] });
    expect([pools.ok, pools.degraded, pools.errors, pools.warnings?.length]).toEqual([true, false, [], 1]);
    expect(pools.warnings?.[0]).toContain("enrichment failed");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[fetch-fluid] Pool enrichment failed:"));
    warnSpy.mockRestore();
  });

  it("skips malformed Fluid pool IDs while preserving valid pools", async () => {
    const malformedPoolAddress = "not-a-20-byte-hex-address";
    mockFluidReads([makeFluidTicker(), makeFluidTicker({ ticker_id: "0xbroken_0xquote", last_price: "1.0001", base_volume: "50000", target_volume: "50000", pool_id: malformedPoolAddress, liquidity_in_usd: "400000" })], isExampleRpc);
    const pools = await fetchFluidPools(undefined, makeFluidEthRpcs());
    expect([pools.pools.map((p) => p.poolAddress), pools.pools[0].balances, pools.ok, pools.degraded]).toEqual([[FLUID_POOL_ADDRESS], [2_000_000, 3_000_000], true, false]);
    expect(pools.warnings?.[0]).toContain(malformedPoolAddress);
    expect(pools.warnings?.[0]).toContain("invalid EVM address");
    expect(mockFetch.mock.calls.filter(([input]) => String(input) === "https://rpc.example")).toHaveLength(3);
  });

  it("handles chain failure gracefully with Promise.allSettled", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network error")).mockRejectedValueOnce(new Error("network error")).mockRejectedValueOnce(new Error("network error")).mockImplementation(() => Promise.resolve(jsonResponse([])));
    const pools = await fetchFluidPools();
    expect([Array.isArray(pools.pools), pools.ok, pools.degraded]).toEqual([true, true, true]);
  });

  it.each([
    { label: "complete failure", setup: () => mockFetch.mockRejectedValue(new Error("all chains down")) },
    { label: "non-array response body", setup: () => mockJsonFetch({ error: "bad request" }) },
    { label: "HTTP 500 error", setup: () => mockTextFetch("Server Error", 500) },
  ])("returns empty degraded result on $label", async ({ setup }) => {
    setup();
    expect(await fetchFluidPools()).toMatchObject({ pools: [], ok: false, degraded: true });
  });

  it("skips tickers with zero/invalid TVL and nulls invalid price, feeRate, and balances", async () => {
    mockJsonFetch([
      makeFluidTicker({ pool_id: "0x3333333333333333333333333333333333333333", liquidity_in_usd: "0" }),
      makeFluidTicker({ pool_id: "0x4444444444444444444444444444444444444444", liquidity_in_usd: "NaN" }),
    ]);
    expect(await fetchFluidPools()).toMatchObject({ pools: [], ok: true, degraded: false });
    mockJsonFetch([makeFluidTicker({ pool_id: "0x3333333333333333333333333333333333333333", last_price: "not-a-number", liquidity_in_usd: "100000" })]);
    expect((await fetchFluidPools()).pools[0]).toMatchObject({ price: null, feeRate: null, balances: null });
  });
});

describe("fetchRaydiumPools", () => {
  afterEach(() => { mockFetch = createFetchMock([], { requireMatch: true }); });

  it("fetches concentrated and standard pools, maps to solana, extracts week.volume, and nulls zero prices", async () => {
    mockFetch
      .mockResolvedValueOnce(raydiumPage([
        makeRaydiumPool({ id: "poolAddr1", price: 0.9999, tvl: 42_000_000, mintAmountA: 20_000_000, mintAmountB: 22_000_000, day: { volume: 2_000_000 }, week: { volume: 14_500_000 } }),
        makeRaydiumPool({ id: "zeroPrice", price: 0, week: { volume: 0 } }),
      ]))
      .mockResolvedValueOnce(raydiumPage([makeRaydiumPool({ type: "Standard", id: "stdPool", price: 1.0001, feeRate: 0.0025, week: { volume: -5 } })]));
    const pools = await fetchRaydiumPools();
    expect(pools.pools).toHaveLength(3);
    expect(pools.pools[0]).toMatchObject({ source: "raydium", chain: "solana", poolType: "raydium-clmm", tvlUsd: 42_000_000, volume7dUsd: 14_500_000, balances: [20_000_000, 22_000_000] });
    expect(pools.pools[0].price).toBeCloseTo(0.9999);
    expect(pools.pools[1].price).toBeNull();
    expect(pools.pools[1].volume7dUsd).toBe(0);
    expect(pools.pools[2]).toMatchObject({ chain: "solana", poolType: "raydium-amm", volume7dUsd: null, balancesNormalized: true });
  });

  it("validates day and week independently and retains pools with missing day and valid week.volume", async () => {
    const missingDay = makeRaydiumPool({ id: "missingDayPool", tvl: 2_500_000, week: { volume: 9_500_000 } });
    delete (missingDay as Record<string, unknown>).day;
    const nullDay = makeRaydiumPool({ id: "nullDayPool", tvl: 1_500_000, day: null, week: { volume: 3_250_000 } });
    const badWeek = makeRaydiumPool({ id: "badWeekPool", tvl: 1_000_000, day: { volume: 125_000 }, week: "malformed" });
    mockFetch
      .mockResolvedValueOnce(raydiumPage([missingDay, nullDay, badWeek]))
      .mockResolvedValueOnce(raydiumPage([]));
    const result = await fetchRaydiumPools();
    expect(result.ok).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.pools).toMatchObject([
      { poolAddress: "missingDayPool", volume24hUsd: null, volume7dUsd: 9_500_000 },
      { poolAddress: "nullDayPool", volume24hUsd: null, volume7dUsd: 3_250_000 },
      { poolAddress: "badWeekPool", volume24hUsd: 125_000, volume7dUsd: null },
    ]);
  });

  it.each([
    { eligiblePages: [1], expectedPages: [1, 2, 3] },
    { eligiblePages: [1, 3], expectedPages: [1, 2, 3, 4, 5] },
  ])("stops after two consecutive full low-TVL pages, resetting on eligibility: $eligiblePages", async ({
    eligiblePages,
    expectedPages,
  }) => {
    const requested: Record<string, number[]> = { concentrated: [], standard: [] };
    mockFetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const type = url.searchParams.get("poolType")!;
      const page = Number(url.searchParams.get("page"));
      if (url.origin !== "https://api-v3.raydium.io" || !requested[type]) {
        throw new Error(`Unexpected request: ${url}`);
      }
      requested[type].push(page);
      const rows = type === "standard"
        ? [makeRaydiumPool({ id: "standard" })]
        : page > expectedPages.length ? [] : Array.from({ length: 1000 }, (_, index) => makeRaydiumPool({
            id: `page-${page}-row-${index}`,
            tvl: eligiblePages.includes(page) && index === 0 ? 50_000 : 5_000,
          }));
      return jsonResponse({ success: true, data: { data: rows } });
    });
    const result = await fetchRaydiumPools();
    expect(requested).toEqual({ concentrated: expectedPages, standard: [1] });
    expect(result.pools.map((pool) => pool.poolAddress)).toEqual([...eligiblePages.map((page) => `page-${page}-row-0`), "standard"]);
    expect(result.degraded).toBe(false);
    expect(result.physicalPoolCensus).toEqual({
      exactPoolKeys: result.pools.map((pool) => `solana:${pool.poolAddress}`), incompleteChains: [],
    });
  });

  it.each([
    { label: "network error", setup: () => mockFetch.mockRejectedValue(new Error("network error")), err: undefined },
    { label: "HTTP 503", setup: () => mockTextFetch("error", 503), err: undefined },
    { label: "null data body", setup: () => mockJsonFetch({ success: true, data: null }), err: undefined },
    { label: "null JSON root", setup: () => mockFetch.mockImplementation(() => Promise.resolve(new Response("null", { status: 200 }))), err: "non-object JSON root" },
  ])("handles $label gracefully", async ({ setup, err }) => {
    setup();
    const pools = await fetchRaydiumPools();
    expect(pools).toMatchObject({ pools: [], ok: false, degraded: true });
    if (err) expect(pools.errors.every((error) => error.includes(err))).toBe(true);
  });

  it("preserves Raydium standard pools when concentrated returns invalid JSON", async () => {
    mockFetch
      .mockResolvedValueOnce(new Response("{bad-json", { status: 200 }))
      .mockResolvedValueOnce(raydiumPage([makeRaydiumPool({ type: "Standard", id: "stdPool", price: 1.0001, feeRate: 0.0025 })]));

    const pools = await fetchRaydiumPools();
    expect(pools).toMatchObject({ ok: true, degraded: true });
    expect(pools.pools).toHaveLength(1);
    expect(pools.pools[0].poolType).toBe("raydium-amm");
    expect(pools.errors.some((error) => error.includes("invalid JSON"))).toBe(true);
  });

  it.each([true, false])(
    "preserves raw Raydium confirmation keys and withholds damaged census authority (identity %s)",
    async (hasIdentity) => {
      mockFetch
        .mockResolvedValueOnce(raydiumPage([
          { id: hasIdentity ? "brokenPool" : "", tvl: 100_000 },
          makeRaydiumPool({ id: "validPool" }),
        ]))
        .mockResolvedValueOnce(raydiumPage([makeRaydiumPool({ id: "standard" })]));
      const result = await fetchRaydiumPools();
      expect(result.pools.map((pool) => pool.poolAddress)).toEqual(["validPool", "standard"]);
      const phase = await fetchDirectApiFixture(
        [{ name: "Raydium", circuitKey: "raydium", normalizedProtocol: "raydium", supportedChains: ["solana"], censusScope: "exhaustive", result }],
        { chainAddressToId: new Map(), symbolToChainScopedIds: new Map(), contractMetaByChainAddress: new Map() },
      );
      const index = buildPoolIndex(phase.results);
      expect(index.enforcedChainsByProtocol.get("raydium")?.has("solana") ?? false).toBe(hasIdentity);
      expect(index.confirmedExactKeysByProtocol.get("raydium")?.has("solana:brokenPool") ?? false).toBe(hasIdentity);
    },
  );

  it("never infers exhausted Raydium coverage from full pages with unreadable TVL", async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page"));
      const rows = url.searchParams.get("poolType") === "standard"
        ? []
        : page <= 2
          ? Array.from({ length: 1000 }, (_, index) => ({ id: `unknown-${page}-${index}`, tvl: "unknown" }))
          : [makeRaydiumPool({ id: "late-valid" })];
      return jsonResponse({ success: true, data: { data: rows } });
    });
    const result = await fetchRaydiumPools();
    expect(result.pools.map((pool) => pool.poolAddress)).toEqual(["late-valid"]);
    expect(result.physicalPoolCensus?.exactPoolKeys).toContain("solana:late-valid");
    expect(mockFetch.mock.calls.filter(([url]) => String(url).includes("poolType=concentrated"))).toHaveLength(3);
  });
});

describe("direct API pool value", () => {
  afterEach(() => {
    vi.useRealTimers();
    mockFetch = createFetchMock([], { requireMatch: true });
  });

  it("caps Raydium pools at independent prices and keeps a day-old price when the answer lacks it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_797_985_388_000 });
    const { db, sqlite } = fixtures.open();
    const lookups = {
      chainAddressToId: new Map([[`solana:${SOLANA_USDC.address}`, "usdc-circle"]]),
      symbolToChainScopedIds: new Map(), contractMetaByChainAddress: new Map(),
    };
    const raydium = buildDexDirectApiFetchers({
      db, graphApiKey: null, ...lookups, stablecoinPriceById: new Map([["usdc-circle", 1]]),
    }).filter(({ name }) => name === "Raydium");
    const quote = { decimals: 6, symbol: "TRX", price: 0.31707374606647976, timestamp: 1_797_985_386, confidence: 0.99 };
    const trx = `solana:${SOLANA_TRX.address}`, home = `solana:${recorded[0]!.mintA.address}`;
    let coins: object | null = { [trx]: quote };
    mockFetch.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://coins.llama.fi/prices/current/")) {
        return coins ? jsonResponse({ coins }) : jsonResponse({}, 503);
      }
      return raydiumPage(url.includes("poolType=standard") ? [makeRaydiumPool({ id: "standard" })] : recorded.map(makeRaydiumPool));
    });
    const read = async () => {
      const phase = await runDirectApiFetchPhase(db, raydium, lookups);
      const index = buildPoolIndex(phase.results);
      return {
        failed: phase.failedSources,
        tvl: phase.pools.map((pool) => Math.round(pool.tvlUsd)),
        confirmed: [...index.confirmedExactKeysByProtocol.get("raydium") ?? []],
      };
    };

    const valued = {
      failed: [], tvl: [39_095, 11_924_053, 4_491],
      confirmed: [`solana:${recorded[0]!.id}`, `solana:${recorded[1]!.id}`, "solana:standard"],
    };
    expect(await read()).toEqual(valued);
    // An empty answer, one without TRX and an outage all leave the priced token its first reading and clock.
    for (coins of [{}, { [home]: { ...quote, confidence: 0 } }, null]) {
      vi.setSystemTime(Date.now() + 7 * 3_600_000);
      expect(await read()).toEqual(valued);
    }
    vi.setSystemTime(Date.now() + 4 * 3_600_000);
    const load = (...keys: string[]) => loadIndependentTokenPrices(db, new Set(keys));
    const now = Math.floor(Date.now() / 1000);
    for (const bad of [{}, { timestamp: now + 1 }, { timestamp: undefined }, { timestamp: now, price: "bad" }]) {
      coins = { "a:b": { ...quote, ...bad } };
      await expect(load("a:b")).rejects.toThrow("independent-token-prices-unavailable");
    }
    quote.timestamp = now;
    for (coins of [{}, null]) expect(await read()).toEqual({ failed: ["raydium-api"], tvl: [], confirmed: [] });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:raydium-api'").get()).toEqual({ value: expect.stringContaining('"consecutiveFailures":0') });
    coins = { [home]: quote, [trx]: { price: 1, timestamp: now } };
    expect(await read()).toEqual({ failed: [], tvl: [73_732_020, 4_491], confirmed: [] });
    const memo = createIndependentTokenPriceMemo();
    coins = { "m:a": quote };
    const readMemo = (...keys: string[]) => loadIndependentTokenPrices(db, new Set(keys), undefined, undefined, memo, "direct");
    vi.spyOn(db, "prepare").mockImplementationOnce(() => { throw Error("D1 offline"); });
    await expect(readMemo("m:a")).rejects.toThrow("D1 offline");
    expect((await readMemo("m:a")).get("m:a")).toBe(quote.price);
    coins = {};
    expect([...await readMemo("m:a", trx)]).toEqual([["m:a", quote.price], [trx, null]]);
    expect(String(mockFetch.mock.calls.at(-1)?.[0]).split("/").pop()).toBe(trx);
    coins = { "a:b": quote, "a:c": { ...quote, confidence: 0.1 }, bad: { ...quote, confidence: undefined } };
    expect([...await load(trx, "a:b", "a:c", "bad")]).toEqual([[trx, null], ["a:b", quote.price], ["a:c", null]]);
    // A racing write has newer m:a and disjoint m:b.
    vi.setSystemTime(Date.now() + 60_000);
    const t2 = Math.floor(Date.now() / 1000);
    quote.timestamp = t2 - 1;
    coins = { "m:a": { ...quote, price: 0.5 }, "m:b": { ...quote, price: 0.8 } };
    await load("m:a", "m:b");
    coins = { "m:c": { ...quote, price: 0.9 } };
    await readMemo("m:c");
    await flushIndependentTokenPriceMemo(db, memo);
    const cached = JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = 'dex-independent-token-prices:v2'").get() as { value: string }).value);
    expect([cached["m:a"], cached["m:b"], cached["m:c"], now < t2]).toEqual([[0.5, t2 - 1], [0.8, t2 - 1], [0.9, t2 - 1], true]);
  });
});

describe("fetchOrcaPools", () => {
  afterEach(() => {
    mockFetch = createFetchMock([], { requireMatch: true });
  });

  it("fetches whirlpools, parses string balances, and nulls invalid price strings", async () => {
    mockJsonFetch(orcaResponse([
      makeOrcaPool("9tXiuRRw7kbejLhZXtxDxYs2REe43uH2e7k1kocgdM9B", {
        price: "0.99991840037040574739",
        tvlUsdc: "29901161.1424620915653082",
        tokenBalanceA: "250000500000",
        tokenBalanceB: "249999500000",
        stats: { "24h": { volume: "1635006.18" } },
      }),
      makeOrcaPool("invalidPricePool", { price: "invalid" }),
    ]));

    const pools = await fetchOrcaPools();
    expect(pools.pools).toHaveLength(2);
    expect(pools.pools[0]).toMatchObject({
      source: "orca",
      poolType: "orca-whirlpool",
      balances: [250_000.5, 249_999.5],
    });
    expect(pools.pools[0].price).toBeCloseTo(0.9999184);
    expect(pools.pools[0].tvlUsd).toBeCloseTo(29_901_161.14);
    expect(pools.pools[0].feeRate).toBeCloseTo(0.0001);
    expect(pools.pools[1].price).toBeNull();
  });

  it("skips malformed Orca pool rows while preserving valid rows from the same page", async () => {
    const missingToken = makeOrcaPool("brokenPoolMissingToken");
    delete (missingToken as Record<string, unknown>).tokenA;
    const badDecimals = makeOrcaPool("brokenPoolBadDecimals", {
      tokenA: { address: "mintA", symbol: "USDC", decimals: "6" as unknown as number },
    });
    mockJsonFetch(orcaResponse([missingToken, badDecimals, makeOrcaPool("validPool")]));

    const pools = await fetchOrcaPools();
    expect(pools).toMatchObject({ ok: true, degraded: false });
    expect(pools.pools).toHaveLength(1);
    expect(pools.pools[0].poolAddress).toBe("validPool");
    expect(pools.warnings).toContain("page 1 skipped 2 malformed pool rows");
    expect(pools.physicalPoolCensus).toEqual({
      exactPoolKeys: ["solana:brokenPoolMissingToken", "solana:brokenPoolBadDecimals", "solana:validPool"],
      incompleteChains: [],
    });
  });

  it.each([true, false])("preserves raw Orca identities and never acknowledges an unreadable inventory row (identity %s)", async (hasIdentity) => {
    mockJsonFetch(orcaResponse([{ address: hasIdentity ? "brokenPool" : "" }, makeOrcaPool("validPool")]));
    const { db } = fixtures.open(), result = await fetchOrcaPools(undefined, db);
    expect(result.pools).toHaveLength(1);
    const phase = await fetchDirectApiFixture(
      [{ name: "Orca", circuitKey: "orca", normalizedProtocol: "orca", supportedChains: ["solana"], censusScope: "exhaustive", result }],
      { chainAddressToId: new Map(), symbolToChainScopedIds: new Map(), contractMetaByChainAddress: new Map() },
    );
    const index = buildPoolIndex(phase.results);
    expect([result.pagination?.state, result.pendingPaginationUpdates?.length, index.enforcedChainsByProtocol.get("orca")?.has("solana") ?? false, index.confirmedExactKeysByProtocol.get("orca")?.has("solana:brokenPool") ?? false])
      .toEqual([hasIdentity ? "complete" : "partial", hasIdentity ? 1 : 0, hasIdentity, hasIdentity]);
  });

  it.each([
    { label: "429 rate limit", setup: () => mockTextFetch("rate limited", 429), degraded: true, err: undefined },
    { label: "HTTP 500 error", setup: () => mockTextFetch("error", 500), degraded: true, err: undefined },
    { label: "empty response", setup: () => mockJsonFetch(orcaResponse([])), degraded: false, err: undefined },
    { label: "all pools below minTvl", setup: () => mockJsonFetch(orcaResponse([makeOrcaPool("pool1", { tvlUsdc: "5000" })])), degraded: true, err: "page 1 had no eligible pools despite minTvl filter" },
  ])("marks Orca $label as unavailable", async ({ setup, degraded, err }) => {
    setup();
    const pools = await fetchOrcaPools();
    expect(pools).toMatchObject({ pools: [], ok: false, degraded });
    if (err) expect(pools.errors).toContain(err);
  });

  it("follows cursor-based pagination", async () => {
    mockFetch = createFetchMock([orcaRoute(null, [{ body: orcaResponse([makeOrcaPool("pool1")], "cursor123") }]), orcaRoute("cursor123", [{ body: orcaResponse([makeOrcaPool("pool2")]) }])], { requireMatch: true, strictUrl: true });
    const pools = await fetchOrcaPools();
    expect([pools.pools.length, pools.censusScope, mockFetch.mock.calls.length]).toEqual([2, "exhaustive", 2]);
    expect(buildPoolIndex([{ name: "Orca", circuitKey: "orca", normalizedProtocol: "orca", supportedChains: ["solana"], censusScope: "exhaustive", result: pools, authoritativeExactPoolKeys: new Set(["solana:pool1", "solana:pool2"]) }]).enforcedChainsByProtocol.get("orca")).toEqual(new Set(["solana"]));
    const secondCallUrl = mockFetch.mock.calls[1][0] as string;
    for (const part of ["next=cursor123", "sortBy=tvl", "sortDirection=desc", "minTvl=10000"]) expect(secondCallUrl).toContain(part);
  });

  it("does not certify an exhaustive census from a full page with no readable next cursor", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => makeOrcaPool(`fullPage${index}`));
    mockFetch = createFetchMock([orcaRoute(null, [{ body: { data: rows, meta: {} } }])], { requireMatch: true, strictUrl: true });
    const { db, sqlite } = fixtures.open(), result = await fetchOrcaPools(undefined, db);
    expect([result.pools.length, result.censusScope]).toEqual([200, "bounded-sample"]);
    expect(result.pagination).toMatchObject({ state: "partial", cycleCompleted: false });
    expect(buildPoolIndex([{ name: "Orca", circuitKey: "orca", normalizedProtocol: "orca", supportedChains: ["solana"], censusScope: "exhaustive", result, authoritativeExactPoolKeys: new Set(result.physicalPoolCensus?.exactPoolKeys ?? []) }]).enforcedChainsByProtocol.has("orca")).toBe(false);
    await acknowledge(db, result.pendingPaginationUpdates ?? []);
    const persisted = sqlite.prepare("SELECT cursor, completed_at FROM dex_source_pagination_state WHERE source_key = 'orca:solana'").get() as { cursor: string | null; completed_at: number | null } | undefined;
    expect(persisted?.completed_at ?? null).toBeNull();
  });

  it("refreshes the Orca head before resuming a durable tail cursor", async () => {
    mockFetch = createFetchMock([orcaRoute(null, [{ body: orcaResponse([makeOrcaPool("head")], "fresh-head-tail") }]), orcaRoute("stored-cursor", [{ body: orcaResponse([makeOrcaPool("stored-tail")]) }])], { requireMatch: true, strictUrl: true });
    const { db, state } = makeCursorDb("stored-cursor"), result = await fetchOrcaPools(undefined, db);
    expect(String(mockFetch.mock.calls[0][0])).toContain("sortBy=tvl");
    expect(String(mockFetch.mock.calls[1][0])).toContain("next=stored-cursor");
    expect(String(mockFetch.mock.calls[1][0])).toContain("minTvl=10000");
    expect(result.pools.map((p) => p.poolAddress)).toEqual(["head", "stored-tail"]);
    expect(result.pagination).toMatchObject({ state: "partial", headRefreshed: true, cycleCompleted: true });
    expect(buildPoolIndex([{ name: "Orca", circuitKey: "orca", normalizedProtocol: "orca", supportedChains: ["solana"], censusScope: "exhaustive", result, authoritativeExactPoolKeys: new Set(["solana:head", "solana:stored-tail"]) }]).enforcedChainsByProtocol.has("orca")).toBe(false);
    expect(state.cursor).toBe("stored-cursor");
    await acknowledge(db, result.pendingPaginationUpdates ?? []);
    expect(state.cursor).toBeNull();
  });

  it("keeps a failed acknowledgement retryable without degrading fetched evidence", async () => {
    mockFetch = createFetchMock([
      orcaRoute(null, [1, 2].map((run) => ({ body: orcaResponse([makeOrcaPool(`head-${run}`)], `fresh-head-tail-${run}`) }))),
      orcaRoute("stored-tail", [1, 2].map((run) => ({ body: orcaResponse([makeOrcaPool(`tail-${run}`)]) }))),
    ], { requireMatch: true, strictUrl: true });
    const { db, state } = makeCursorDb("stored-tail", 1), failedWrite = await fetchOrcaPools(undefined, db);
    expect(state.writeAttempts).toBe(0);
    const failedAck = await acknowledge(db, failedWrite.pendingPaginationUpdates ?? []);
    const retriedWrite = await fetchOrcaPools(undefined, db);
    expect([failedWrite, retriedWrite]).toEqual([expect.objectContaining({ ok: true, degraded: false }), expect.objectContaining({ ok: true, degraded: false })]);
    expect(failedAck).toEqual({ attempts: 1, written: 0, failures: [{ sourceKey: "orca:solana", errorClass: "write-failed" }] });
    expect(await acknowledge(db, retriedWrite.pendingPaginationUpdates ?? [])).toEqual({ attempts: 1, written: 1, failures: [] });
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("next=stored-tail");
    expect(String(mockFetch.mock.calls[3]?.[0])).toContain("next=stored-tail");
    expect(state.cursor).toBeNull();
  });

  it("preserves a far-tail cursor across a transient failure and retries it next run", async () => {
    mockFetch = createFetchMock([
      orcaRoute(null, [1, 2].map((run) => ({ body: orcaResponse([makeOrcaPool(`head-${run}`)], `fresh-head-tail-${run}`) }))),
      orcaRoute("far-tail-cursor", [{ response: new Response("temporary upstream failure", { status: 503 }) }, { body: orcaResponse([makeOrcaPool("far-tail-retry")]) }]),
    ], { requireMatch: true, strictUrl: true });
    const { db, state } = makeCursorDb("far-tail-cursor"), transientFailure = await fetchOrcaPools(undefined, db);
    await acknowledge(db, transientFailure.pendingPaginationUpdates ?? []);
    const retriedTail = await fetchOrcaPools(undefined, db);
    await acknowledge(db, retriedTail.pendingPaginationUpdates ?? []);
    expect(transientFailure).toMatchObject({ ok: true, degraded: true, pagination: { state: "partial", cursor: "far-tail-cursor", cycleCompleted: false } });
    expect(retriedTail).toMatchObject({ ok: true, degraded: false });
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("next=far-tail-cursor");
    expect(String(mockFetch.mock.calls[3]?.[0])).toContain("next=far-tail-cursor");
    expect(state.persistedCursors).toEqual(["far-tail-cursor", null]);
  });

  it("resets a tail only when the API explicitly rejects its cursor", async () => {
    mockFetch = createFetchMock([orcaRoute(null, [{ body: orcaResponse([makeOrcaPool("head")], "fresh-head-tail") }]), orcaRoute("expired-tail", [{ response: new Response("expired cursor", { status: 404 }) }])], { requireMatch: true, strictUrl: true });
    const { db, state } = makeCursorDb("expired-tail"), result = await fetchOrcaPools(undefined, db);
    expect(result.pagination).toMatchObject({ state: "partial", cursor: "fresh-head-tail" });
    expect(result.errors).toContain("API rejected tail cursor (404); restarting from refreshed head");
    expect(state.cursor).toBe("expired-tail");
    await acknowledge(db, result.pendingPaginationUpdates ?? []);
    expect(state.cursor).toBe("fresh-head-tail");
  });

  it("stops pagination on 429 mid-pagination and returns partial results", async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(orcaResponse([makeOrcaPool("pool1")], "cursor456")))
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }));

    const pools = await fetchOrcaPools();
    expect(pools.pools).toHaveLength(1);
    expect(pools.pools[0].poolAddress).toBe("pool1");
    expect(pools.ok).toBe(true);
    expect(pools.degraded).toBe(true);
  });
});
