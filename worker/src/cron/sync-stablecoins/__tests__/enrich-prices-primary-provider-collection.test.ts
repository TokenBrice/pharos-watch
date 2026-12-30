import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { matchCacheLookup, mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import * as authoritative from "../../../lib/authoritative-price-sources";
import * as circuit from "../../../lib/circuit-breaker";
import { CRON_TIMEOUT_MS } from "../../../lib/cron-timeouts";
import { fetchCoingeckoSimplePrices, type CoingeckoSimplePriceEntry } from "../../../lib/coingecko-simple-price";
import { fetchBitstampPrices, fetchCoinbasePrices, fetchKrakenPrices } from "../../../lib/cex-tickers";
import { fetchCurveOnchainPrices, fetchCurveOracleEma } from "../../../lib/curve-onchain";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_UPSTREAM_KEYS } from "../../../lib/dex-liquidity-price-lineage";
import { fetchUsdsUniswapV4Price } from "../../../lib/usds-uniswap-v4-price";
import { fetchChainlinkMarketPrices } from "../../../lib/chainlink-market-feeds";
import { fetchGlobalCexTickers } from "../../../lib/global-cex-tickers";
import * as checks from "../single-source-price-checks";
import { pendingPriceChecks } from "../../../lib/pegged-asset";
import { createValidationContextResolver } from "../pricing";
import { fetchEvmCallHexAtBlock } from "../../../lib/evm-rpc";
import { shouldAttemptFetch } from "../../../lib/circuit-breaker";
import { buildPrimaryPricePlan as buildPlan, collectPrimaryProviderQuotes as collectQuotes } from "../enrich-prices-primary-provider-collection";
import { fetchPrimaryPrices } from "../enrich-prices-primary";
import { runStablecoinsPricingStage } from "../stages";
import type { PeggedAsset } from "../enrich-prices-shared";
import * as hive from "../../../lib/hive-market-price";

vi.mock("../../../lib/circuit-breaker", async (io) => ({
  ...(await io<typeof circuit>()),
  shouldAttemptFetch: vi.fn(async () => false),
  recoverBreakerOnNoCandidate: vi.fn(async () => {}),
  recoverBreakerOnNoCandidateSafe: vi.fn(async () => {}),
}));
vi.mock(import("../../../lib/coingecko-simple-price"), async io => ({ ...await io(), fetchCoingeckoSimplePrices: vi.fn() }));
vi.mock(import("../../../lib/cex-tickers"), async io => ({ ...await io(), fetchBitstampPrices: vi.fn(), fetchCoinbasePrices: vi.fn(), fetchKrakenPrices: vi.fn() }));
vi.mock(import("../../../lib/curve-onchain"), async io => ({ ...await io(), fetchCurveOnchainPrices: vi.fn(), fetchCurveOracleEma: vi.fn() }));
vi.mock(import("../../../lib/usds-uniswap-v4-price"), async io => ({ ...await io(), fetchUsdsUniswapV4Price: vi.fn() }));
vi.mock(import("../../../lib/chainlink-market-feeds"), async io => ({ ...await io(), fetchChainlinkMarketPrices: vi.fn() }));
vi.mock("../../../lib/global-cex-tickers", { spy: true });
vi.mock(import("../../../lib/evm-rpc"), async io => ({ ...await io(), fetchEvmCallHexAtBlock: vi.fn() }));
vi.mock("../../../lib/depeg-helpers", () => ({
  createDexPriceSourceLoadTelemetry: vi.fn(() => ({ staleRows: [], malformedRows: [] })),
  loadDexPrices: vi.fn(async () => ({ dexPriceRows: new Map(), dexPriceSources: new Map() })),
  loadDexPoolChallengers: vi.fn(async () => new Map()),
}));

const chainRpcs = new Map([["polygon", { chainId: "polygon", chainName: "Polygon", type: "evm" as const, rpcUrl: "https://rpc.example", explorerUrl: "https://polygonscan.com", endpoints: [] }]]);
const polygonRound = (at: number, id = 1) => vi.mocked(fetchEvmCallHexAtBlock).mockResolvedValue(
  `0x${[id, 99_980_000, at, at, 1].map(v => v.toString(16).padStart(64, "0")).join("")}`);
const curveMock = vi.mocked(fetchCurveOnchainPrices);
const CS = CIRCUIT_SOURCE;
const spyOnOutcomes = () => vi.spyOn(circuit, "recordOutcomeSafe");
const nowSec = () => Math.floor(Date.now() / 1000);
const TEST_ASSET: PeggedAsset = { id: "test-usd", name: "Test USD", symbol: "TUSD", geckoId: "test-usd", pegType: "peggedUSD" };
const HBD: PeggedAsset = { ...TEST_ASSET, id: "hbd-hive", geckoId: "hive_dollar" };
const EUTBL: PeggedAsset = { id: "eutbl-spiko", name: "EUTBL", symbol: "EUTBL", pegType: "peggedEUR" };
const EMPTY_BOOK = { kind: "no-data" as const, value: { prices: new Map(), observedAtBySymbol: new Map(), diagnostics: [] } };
const upstreamQuote = (price: number, observedAt: number) => ({ price, observedAt, observedAtMode: "upstream" as const });
const freezeNow = (now: number) => vi.spyOn(Date, "now").mockReturnValue(now * 1000);
const expectDiagnostic = (diagnostics: readonly unknown[] | undefined, fields: Record<string, unknown>) => expect(diagnostics).toContainEqual(expect.objectContaining(fields));
const allowSources = (...keys: string[]) => vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, k) => keys.includes(k));
const mockCg = (...quotes: [string, CoingeckoSimplePriceEntry][]) =>
  vi.mocked(fetchCoingeckoSimplePrices).mockResolvedValue({ kind: "ok", value: new Map(quotes) });
const mockBitstamp = (entries: readonly [string, number, number | null][]) =>
  vi.mocked(fetchBitstampPrices).mockResolvedValue({ kind: "ok", value: {
    prices: new Map(entries.map(([s, p]) => [s, p])),
    observedAtBySymbol: new Map(entries.flatMap(([s, , t]) => t == null ? [] : [[s, t] as const])), diagnostics: [],
  } });
const mockKrakenEmpty = () => vi.mocked(fetchKrakenPrices).mockResolvedValue(EMPTY_BOOK);
const mockBitstampUsdc = (price: number, observedAt: number | null) => mockBitstamp([["USDC", price, observedAt]]);
const mockKrakenUsdc = (price: number, observedAt: number) =>
  vi.mocked(fetchKrakenPrices).mockResolvedValue({ kind: "ok", value: { prices: new Map([["USDC", price]]), observedAtBySymbol: new Map([["USDC", observedAt]]), diagnostics: [] } });
const coinbaseBook = (entries: readonly [string, number, number, "USD" | "USDC", "book" | "trade"][], diagnostics: NonNullable<Awaited<ReturnType<typeof fetchCoinbasePrices>>["value"]["diagnostics"]> = []) =>
  ({ kind: "ok" as const, value: { prices: new Map(entries.map(([s, p]) => [s, p])), observedAtBySymbol: new Map(entries.map(([s, , t]) => [s, t])), quoteAssetBySymbol: new Map(entries.map(([s, , , q]) => [s, q])), clockBySymbol: new Map(entries.map(([s, , , , c]) => [s, c])), diagnostics } });
const mockCoinbaseOk = (...args: Parameters<typeof coinbaseBook>) => vi.mocked(fetchCoinbasePrices).mockResolvedValue(coinbaseBook(...args));
const curveBook = (coinId: string, price: number, at: number, extra: Record<string, unknown> = {}) =>
  ({ kind: "ok" as const, value: { prices: new Map([[coinId, price]]), observedAtByCoinId: new Map([[coinId, at]]), pricePoolKeysByCoinId: new Map(), routeTypeByCoinId: new Map(), hopDepthByCoinId: new Map(), ...extra } });

const mockCurveOk = (...args: Parameters<typeof curveBook>) => curveMock.mockResolvedValue(curveBook(...args));

describe("critical publication provider collection", () => {
  it("adds HIVE batch dependency only for eligible HBD", async () => {
    const plain = await buildPlan([TEST_ASSET], mockD1([]));
    expect(plain.geckoIds).not.toContain("hive");
    const plan = await buildPlan([HBD, TEST_ASSET], mockD1([]));
    expect(plan.geckoIds).toEqual(["hive_dollar", "test-usd", "hive"]);
    expect(plan.candidates.map((asset) => asset.id)).toEqual(["hbd-hive", "test-usd"]);
  });

  it("serializes native collection behind CG and records one healthy outcome", async () => {
    const db = mockD1([]);
    allowSources(CS.CG_PRICES, CS.HIVE_MARKET);
    const plan = await buildPlan([HBD, TEST_ASSET], db);
    const evidence = await hive.fetchHiveNativeHbdPrice(undefined);
    evidence.diagnostic.rpcCount = 2; evidence.diagnostic.rejectionReason = "insufficient_depth";
    const order: string[] = [];
    vi.mocked(fetchCoingeckoSimplePrices).mockImplementation(async () => {
      order.push("cg");
      return { kind: "ok", value: new Map([["hive", upstreamQuote(0.05, plan.nowSec)], ["test-usd", upstreamQuote(1, plan.nowSec)]]) };
    });
    const native = vi.spyOn(hive, "fetchHiveNativeHbdPrice").mockImplementation(async (parent) => {
      expect(parent).toMatchObject({ id: "hive", price: 0.05 }); order.push("hive"); return evidence;
    });
    const outcomes = spyOnOutcomes();
    const result = await collectQuotes({ db, plan });
    expect([order, outcomes.mock.calls.map(([, k, ok]) => [k, ok])]).toEqual([["cg", "hive"], [[CS.CG_PRICES, true], [CS.HIVE_MARKET, true]]]);
    expect(native).toHaveBeenCalledOnce();
    expect([result.quoteMaps.cgQuotes.get("test-usd")?.price, result.quoteMaps.hiveNativeQuote]).toEqual([1, null]);
    expect(result.providerDiagnostics[0].assetAttempts?.[0]).toMatchObject({ result: "rejected", rejectionClass: "insufficient_depth" });
  });

  it("skips native request with denied CG, open circuit or inherited abort", async () => {
    const db = mockD1([]);
    allowSources(CS.HIVE_MARKET);
    const plan = await buildPlan([HBD], db);
    expect((await collectQuotes({ db, plan })).providerDiagnostics[0].nativeMarket).toMatchObject({ rpcCount: 0, rejectionReason: "hive_usd_unavailable" });
    const native = vi.spyOn(hive, "fetchHiveNativeHbdPrice");
    allowSources();
    const open = await collectQuotes({ db, plan: await buildPlan(plan.candidates, db) });
    expect([open.quoteMaps.hiveVetoMid, open.quoteMaps.hiveVetoUnavailableReason]).toEqual([null, "circuit_open"]);
    expect(open.providerDiagnostics[0].assetAttempts).toEqual([expect.objectContaining({ assetId: "hbd-hive", state: "skipped", skipReason: "circuit-open" })]);
    const ctrl = new AbortController(); ctrl.abort();
    await expect(collectQuotes({ db, plan, signal: ctrl.signal })).rejects.toThrow();
    expect(native).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
    for (const fn of [fetchCoingeckoSimplePrices, fetchBitstampPrices, fetchCoinbasePrices, fetchKrakenPrices, fetchCurveOnchainPrices, fetchCurveOracleEma, fetchUsdsUniswapV4Price]) vi.mocked(fn).mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("checks only the fifteen active primary circuits", async () => {
    await buildPlan([TEST_ASSET, { ...TEST_ASSET, id: "usds-sky" }], {} as D1Database);
    expect(vi.mocked(shouldAttemptFetch).mock.calls.map(([, s]) => s)).toEqual([
      CS.CG_PRICES, CS.BINANCE_PRICES, CS.KRAKEN_PRICES, CS.BITSTAMP_PRICES, CS.COINBASE_PRICES, CS.CURVE_ONCHAIN, CS.CURVE_ORACLE,
      CS.HIVE_MARKET, CS.OKX_PRICES, CS.BITGET_PRICES, CS.BITVAVO_PRICES, CS.GATE_PRICES, CS.KUCOIN_PRICES, CS.CHAINLINK_MARKET_FEEDS, CS.USDS_UNISWAP_V4,
    ]);
  });

  const admittedCgPlan = (db: D1Database) => { allowSources(CS.CG_PRICES); return buildPlan([TEST_ASSET], db); };
  const failingBookkeepingDb = () => { const db = mockD1([]); vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("outcome cache unavailable"); }); return db; };

  it.each([
    ["ok", { kind: "ok" as const, value: new Map([["test-usd", upstreamQuote(1.002, 1)]]) }, true, false],
    ["throw", new Error("provider unavailable"), false, true],
    ["upstream-error", { kind: "upstream-error" as const, value: new Map(), reason: "upstream-unavailable" }, false, false],
  ] as const)("handles CG %s when circuit bookkeeping fails", async (_mode, res, ok, warnsFetchFail) => {
    const db = failingBookkeepingDb(), plan = await admittedCgPlan(db);
    if (res instanceof Error) vi.mocked(fetchCoingeckoSimplePrices).mockRejectedValue(res);
    else vi.mocked(fetchCoingeckoSimplePrices).mockResolvedValue(res);
    const outcomes = spyOnOutcomes(), warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await collectQuotes({ db, plan });
    expect(out.quoteMaps.cgQuotes.size).toBe(ok ? 1 : 0);
    if (ok) expect(out.providerDiagnostics).toEqual([]);
    expect(outcomes.mock.calls.map(([, s, v]) => [s, v])).toEqual([[CS.CG_PRICES, ok]]);
    expect(fetchCoingeckoSimplePrices).toHaveBeenCalledOnce();
    const msg = warnings.mock.calls.flat().join(" ");
    expect(msg).toContain("circuit_outcome_write_failed");
    expect(msg.includes("[primary-prices] CG price API failed:")).toBe(warnsFetchFail);
  });

  it("carries Kraken Depth clocks and scopes colliding OUSD/USDS", async () => {
    const db = mockD1([matchCacheLookup()]), now = 1_800_000_000, at = now - 12;
    freezeNow(now);
    allowSources(CS.KRAKEN_PRICES, CS.COINBASE_PRICES);
    expect((await buildPlan([{ id: "ousd-origin-protocol", name: "Origin Dollar", symbol: "OUSD" }], db)).krakenSymbols).toEqual([]);
    const arq = await buildPlan([{ id: "usds-arq", name: "ARQ USDs", symbol: "USDS" }], db);
    expect([arq.krakenSymbols, arq.coinbaseSymbols]).toEqual([[], []]);
    const assets: PeggedAsset[] = [
      { ...TEST_ASSET, id: "eurcv-societe-generale-forge", symbol: "EURCV", pegType: "peggedEUR" },
      { ...TEST_ASSET, id: "ousd-open-standard", symbol: "OUSD", geckoId: "open-usd" },
      { ...TEST_ASSET, id: "ousd-origin-protocol", symbol: "OUSD", geckoId: "origin-dollar" },
      { ...TEST_ASSET, id: "usds-sky", symbol: "USDS", geckoId: "usds" },
      { ...TEST_ASSET, id: "usds-arq", symbol: "USDS" },
    ];
    const plan = await buildPlan(assets, db);
    expect([plan.krakenSymbols, plan.coinbaseSymbols]).toEqual([["EURCV", "OUSD", "USDS"], ["USDS"]]);
    vi.mocked(fetchKrakenPrices).mockResolvedValue({ kind: "ok", value: { prices: new Map([["EURCV", 1.0975], ["OUSD", 0.99995], ["USDS", 0.9999]]), observedAtBySymbol: new Map([["EURCV", at], ["OUSD", at], ["USDS", at]]), quoteBasisBySymbol: new Map([["EURCV", "bid-ask-midpoint"], ["OUSD", "bid-ask-midpoint"]]), diagnostics: [] } });
    mockCoinbaseOk([["USDS", 1.0001, at, "USD", "book"]]);
    const outcomes = spyOnOutcomes();
    expect((await collectQuotes({ db, plan })).quoteMaps.krakenObservedAt).toBeNull();
    expect(outcomes.mock.calls.map(([, k, ok]) => [k, ok]).sort()).toEqual([[CS.COINBASE_PRICES, true], [CS.KRAKEN_PRICES, true]]);
    const { results } = await fetchPrimaryPrices(assets, db);
    expect(results.get("eurcv-societe-generale-forge")).toMatchObject({ source: "kraken", observedAt: at, observedAtMode: "upstream" });
    expect(results.get("ousd-open-standard")).toMatchObject({ source: "kraken", observedAt: at, observedAtMode: "upstream" });
    expect(results.get("usds-sky")).toMatchObject({ source: "coinbase+kraken", agreeSources: ["kraken", "coinbase"] });
    expect([results.has("ousd-origin-protocol"), results.has("usds-arq")]).toEqual([false, false]);
  });

  it("keeps quote when no-candidate breaker recovery write fails", async () => {
    const now = nowSec();
    const db = mockD1([
      matchCacheLookup([{ key: `circuit:${CS.KRAKEN_PRICES}`, value: JSON.stringify({ state: "half-open", consecutiveFailures: 3, lastFailureAt: now - 900, lastSuccessAt: null, openedAt: now - 1800 }), updated_at: now }]),
      { match: "INSERT INTO cache", rows: [], throwError: new Error("circuit cache write unavailable") },
    ]);
    allowSources(CS.CG_PRICES);
    const actual = await vi.importActual<typeof circuit>("../../../lib/circuit-breaker");
    const direct = vi.mocked(circuit.recoverBreakerOnNoCandidate), safe = vi.mocked(circuit.recoverBreakerOnNoCandidateSafe);
    direct.mockImplementation(actual.recoverBreakerOnNoCandidate); safe.mockImplementation(actual.recoverBreakerOnNoCandidateSafe);
    try {
      const plan = await buildPlan([TEST_ASSET], db);
      expect(plan.krakenSymbols).toEqual([]);
      const q = upstreamQuote(1.002, plan.nowSec);
      mockCg(["test-usd", q]);
      expect((await collectQuotes({ db, plan })).quoteMaps.cgQuotes.get("test-usd")).toEqual(q);
    } finally { direct.mockReset().mockImplementation(async () => {}); safe.mockReset().mockImplementation(async () => {}); }
  });

  it("propagates aborted provider rejection without recording failure", async () => {
    const db = mockD1([]), plan = await admittedCgPlan(db), controller = new AbortController(), failure = new Error("provider cancelled");
    vi.mocked(fetchCoingeckoSimplePrices).mockImplementation(async () => { controller.abort(failure); throw failure; });
    const outcomes = spyOnOutcomes();
    await expect(collectQuotes({ db, plan, signal: controller.signal })).rejects.toBe(failure);
    expect(outcomes).not.toHaveBeenCalled();
  });

  it("returns inert plan when no asset qualifies", async () => {
    const plan = await buildPlan([
      { id: "unlisted-test", name: "Unlisted", symbol: "ZZZZ" }, { ...TEST_ASSET, id: "fpi-frax" }, { ...TEST_ASSET, frozen: true },
    ], mockD1([]));
    expect(plan).toMatchObject({ candidates: [], geckoIds: [], coinbaseSymbols: [], krakenSymbols: [], shouldFetchBitstamp: false, navPriceIds: [] });
    expect(Object.values(plan.sourceAllowed)).toEqual(Array(15).fill(false));
    expect(shouldAttemptFetch).not.toHaveBeenCalled();
  });

  it("values non-USD reserve NAV at admitted FX rate", async () => {
    const meta = TRACKED_META_BY_ID.get("eutbl-spiko")!, config = meta.liveReservesConfig!, fetchedAt = nowSec() - 60;
    const fp = computeLiveReserveConfigFingerprint(config);
    const db = mockD1([{ match: "FROM reserve_composition", rows: [{ stablecoin_id: "eutbl-spiko", fetched_at: fetchedAt, source: config.adapter, metadata: JSON.stringify({ navPerToken: 1.25, sourceTimestamp: fetchedAt }), config_fingerprint: fp, attempt_id: "a1", last_success_at: fetchedAt, last_success_attempt_id: "a1", state_config_fingerprint: fp, last_attempt_id: "a1", pending_attempt_id: null }] }]);
    const plan = await buildPlan([EUTBL], db);
    expect(plan.navPriceIds).toEqual(["eutbl-spiko"]);
    const result = await collectQuotes({ db, plan, references: { rates: { peggedEUR: 1.08 }, type: "fresh", updatedAt: fetchedAt, typeByPeg: { peggedEUR: "fresh" } } });
    expect(result.quoteMaps.navPrices.get("eutbl-spiko")).toMatchObject({ source: config.adapter, price: 1.25 * 1.08, metadata: { reserveFetchedAt: fetchedAt, navPerToken: 1.25, navUsdRate: 1.08 } });
  });

  it("keeps quotes when reserve NAV query fails", async () => {
    const db = mockD1([{ match: "FROM reserve_composition", rows: [], throwError: new Error("reserve database unavailable") }]);
    const plan = await buildPlan([EUTBL], db);
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await collectQuotes({ db, plan })).quoteMaps.navPrices.size).toBe(0);
    expect(warnings.mock.calls.flat().join(" ")).toContain("[primary-prices] Failed to load reserve NAV telemetry: reserve database unavailable");
  });

  it("collects Coinbase quotes with per-symbol clocks", async () => {
    allowSources(CS.COINBASE_PRICES);
    const db = mockD1([]), plan = await buildPlan([{ id: "test-usdt", name: "Test USDT", symbol: "USDT" }], db);
    expect(plan.coinbaseSymbols).toEqual(["USDT"]);
    mockCoinbaseOk([["USDT", 1.0004, 1_700_000_000, "USD", "trade"]], [{ source: "coinbase", stage: "primary", endpoint: "api.exchange.coinbase.com/products", status: null, ok: true, success: true, rejectionReasonCounts: { "wide-spread": 1 } }]);
    const result = await collectQuotes({ db, plan });
    expect([result.quoteMaps.coinbasePrices.get("USDT"), result.quoteMaps.coinbaseObservedAtBySymbol.get("USDT")]).toEqual([1.0004, 1_700_000_000]);
    expectDiagnostic(result.providerDiagnostics, { source: "coinbase", rejectionReasonCounts: { "wide-spread": 1 } });
  });

  it.each([[60, true], [-1, true], [-6, false], [601, false], [null, false]] as const)(
    "requires fresh USDC anchor for Coinbase (%s)", async (age, accepted) => {
      allowSources(CS.COINBASE_PRICES, CS.BITSTAMP_PRICES);
      const db = mockD1([]), plan = await buildPlan([{ ...TEST_ASSET, id: "audd-novatti", symbol: "AUDD" }], db), now = nowSec();
      mockBitstampUsdc(0.87, age == null ? null : now - age);
      mockCoinbaseOk([["AUDD", 0.65 / 0.87, now - 20, "USDC", "book"]]);
      const { quoteMaps, providerDiagnostics } = await collectQuotes({ db, plan });
      expect(fetchBitstampPrices).toHaveBeenCalledOnce();
      expect(quoteMaps.coinbasePrices.has("AUDD")).toBe(accepted);
      expectDiagnostic(providerDiagnostics, { quoteClock: "book", quoteObservedAt: now - 20, resolvedCount: accepted ? 1 : 0 });
      if (accepted) {
        expect(quoteMaps.coinbasePrices.get("AUDD")).toBeCloseTo(0.65, 8);
        expect(quoteMaps.coinbaseObservedAtBySymbol.get("AUDD")).toBe(Math.min(now - 20, now - age!));
      }
    },
  );

  it("converts Coinbase EURC-USDC and TGBP-USDC with upstream clocks", async () => {
    const now = 1_800_000_000;
    freezeNow(now);
    spyOnOutcomes().mockResolvedValue(null);
    allowSources(CS.COINBASE_PRICES, CS.BITSTAMP_PRICES);
    const db = mockD1([]), assets: PeggedAsset[] = [{ id: "eurc-circle", name: "EURC", symbol: "EURC", pegType: "peggedEUR" }, { id: "tgbp-tokenised", name: "Tokenised GBP", symbol: "tGBP", pegType: "peggedGBP" }];
    const plan = await buildPlan(assets, db);
    expect([plan.coinbaseSymbols, plan.shouldFetchBitstamp]).toEqual([["EURC", "TGBP"], true]);
    mockBitstampUsdc(0.9998, now - 30);
    mockCoinbaseOk([["EURC", 1.0943, now - 10, "USDC", "book"], ["TGBP", 1.30815, now - 45, "USDC", "book"]]);
    const { results, providerDiagnostics } = await fetchPrimaryPrices(assets, db);
    for (const [asset, price, age, bookAge] of [[assets[0], 1.0943, 30, 10], [assets[1], 1.30815, 45, 45]] as const) {
      const result = results.get(asset.id);
      expect(result).toMatchObject({ source: "coinbase", observedAt: now - age, observedAtMode: "upstream" });
      expect(result?.price).toBeCloseTo(price * 0.9998, 8);
      expectDiagnostic(providerDiagnostics, {
        endpoint: `api.exchange.coinbase.com/products/${asset.symbol.toUpperCase()}-USDC/book`,
        quoteClock: "book", quoteObservedAt: now - bookAge, resolvedCount: 1,
      });
    }
  });

  it.each([
    ["coinbase", "book", 1], ["coinbase", "trade", 1], ["coinbase", "trade", 2],
    ["curve-onchain", null, 1], ["curve-onchain", null, 2],
  ] as const)("checks %s anchor at decision time (%s, %ss)", async (source, clock, delay) => {
    const now = 1_800_000_000;
    const date = freezeNow(now);
    const circuitSource = source === "coinbase" ? CS.COINBASE_PRICES : CS.CURVE_ONCHAIN;
    const asset = clock ? { ...TEST_ASSET, id: "audd-novatti", symbol: "AUDD" }
      : { ...TEST_ASSET, id: "frxusd-frax", symbol: "FRXUSD" };
    const budget = getPricingSourceRegistryEntry(source)!.maxTrustedAgeSec!;
    const anchorAt = now - budget + 1;
    spyOnOutcomes().mockResolvedValue(null);
    allowSources(CS.BITSTAMP_PRICES, circuitSource);
    mockBitstampUsdc(0.87, anchorAt);
    if (clock) vi.mocked(fetchCoinbasePrices).mockImplementation(async () => {
      date.mockReturnValue((now + delay) * 1000);
      return coinbaseBook([["AUDD", 1 / 0.87, now, "USDC", clock]]);
    });
    else curveMock.mockImplementation(async (_configs, anchor) => {
      date.mockReturnValue((now + delay) * 1000);
      return curveBook(asset.id, 1, anchor!.observedAt);
    });
    const { results, providerDiagnostics } = await fetchPrimaryPrices([asset], mockD1([]));
    if (delay === 1) {
      expect(results.get(asset.id)).toMatchObject({ source, observedAt: anchorAt });
      expect(results.get(asset.id)?.price).toBeCloseTo(1);
    } else {
      expect(results.has(asset.id)).toBe(false);
    }
    if (clock) expectDiagnostic(providerDiagnostics, {
      endpoint: `api.exchange.coinbase.com/products/AUDD-USDC/${clock === "book" ? "book" : "ticker"}`,
      quoteClock: clock, quoteObservedAt: now,
    });
  });

  it.each([undefined, { base: "eth_blockNumber unavailable for base" }])("collects Curve quotes and unavailable chains (%o)", async (unavailableChains) => {
    allowSources(CS.CURVE_ONCHAIN, CS.BITSTAMP_PRICES);
    const coinId = CURVE_POOL_CONFIGS[0].stablecoinId, db = mockD1([]), plan = await buildPlan([{ id: coinId, name: "Curve coin", symbol: "CRVCOIN" }], db), startedAt = Date.now(), anchorAt = Math.floor(startedAt / 1000) - 60;
    mockBitstampUsdc(0.87, anchorAt);
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const book = curveBook(coinId, 0.9995, 1_700_000_000, { sellGuardRejections: [{ stablecoinId: "pmusd-precious-metals", chain: "ethereum", poolAddress: "0xEcb0F0d68C19BdAaDAEbE24f6752A4Db34e2c2cb", reason: "insufficient-sell-depth" }], unavailableChains });
    curveMock.mockImplementation(async () => { clock.mockReturnValue(startedAt + 1250); return book; });
    const result = await collectQuotes({ db, plan });
    const expectedUsdc = { price: 0.87, observedAt: anchorAt, venueKey: "venue:bitstamp" };
    expect(fetchCurveOnchainPrices).toHaveBeenCalledWith(CURVE_POOL_CONFIGS, expectedUsdc, undefined, undefined, { USDC: expectedUsdc }, new Map());
    expect([result.quoteMaps.usdcAnchorVenueKey, result.quoteMaps.curvePrices.get(coinId), result.quoteMaps.curveObservedAtByCoinId.get(coinId)]).toEqual(["venue:bitstamp", 0.9995, 1_700_000_000]);
    expectDiagnostic(result.providerDiagnostics, {
      source: "curve-onchain", success: true, resolvedCount: 1, elapsedMs: 1250,
      rejectionReasonCounts: { "missing-liquidity": 1, ...(unavailableChains && { "upstream-error": 1 }) },
      sellGuardRejectionCounts: { "insufficient-sell-depth": 1 }, ...(unavailableChains && { errorMessage: unavailableChains.base }),
      assetAttempts: [expect.objectContaining({ assetId: "pmusd-precious-metals", rejectionClass: "insufficient-sell-depth", result: "rejected" })],
    });
  });

  it("handles USDC/USDT anchor failover, nested EURC lineage, >100bps vetoes, and lag", async () => {
    const now = 1_800_000_000, db = mockD1([]), coinId = CURVE_POOL_CONFIGS[0].stablecoinId;
    freezeNow(now);
    const outcomes = spyOnOutcomes().mockResolvedValue(null);
    allowSources(CS.CURVE_ONCHAIN, CS.BITSTAMP_PRICES, CS.KRAKEN_PRICES, CS.COINBASE_PRICES);
    const plan = await buildPlan([{ id: coinId, name: "Curve coin", symbol: "CRVCOIN" }, { id: "europ-schuman", name: "EUROP", symbol: "EUROP", pegType: "peggedEUR" }], db);
    expect(plan.krakenSymbols).toContain("USDC");
    vi.mocked(fetchBitstampPrices).mockResolvedValue(EMPTY_BOOK);
    mockKrakenUsdc(0.9997, now - 20);
    mockCoinbaseOk([["EURC", 1.09, now - 10, "USDC", "book"]]);
    mockCurveOk(coinId, 0.9997, now - 20);
    const expK = { price: 0.9997, observedAt: now - 20, venueKey: "venue:kraken" };
    expect((await collectQuotes({ db, plan })).quoteMaps.usdcAnchorVenueKey).toBe("venue:kraken");
    expect(fetchCurveOnchainPrices).toHaveBeenCalledWith(CURVE_POOL_CONFIGS, expK, undefined, undefined, { USDC: expK, EURC: { price: 1.09 * 0.9997, observedAt: now - 20, venueKeys: ["venue:coinbase", "venue:kraken"] } }, new Map());
    mockKrakenEmpty(); mockCoinbaseOk([]);
    for (const [at, id] of [[now - 25, 0], [now - 7 * 86_400, 1], [now + 600, 1]]) {
      polygonRound(at, id);
      expect((await collectQuotes({ db, plan, chainRpcs })).quoteMaps.usdcAnchorVenueKey).toBeNull();
    }
    polygonRound(now - 25);
    expect((await collectQuotes({ db, plan, chainRpcs })).quoteMaps.usdcAnchorVenueKey).toBe("oracle:chainlink-polygon-usdc");
    curveMock.mockClear(); outcomes.mockClear();
    mockBitstampUsdc(1.0, now - 10); mockKrakenUsdc(0.98, now - 10);
    const veto = await collectQuotes({ db, plan });
    expect([veto.quoteMaps.usdcAnchorVenueKey, curveMock.mock.calls.length, outcomes.mock.calls.some(([, s]) => s === CS.CURVE_ONCHAIN)]).toEqual([null, 0, false]);
    expect(veto.providerDiagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ errorClass: "anchor_venue_disagreement" }), expect.objectContaining({ source: "curve-onchain", errorClass: "dependency-unavailable" })]));
    curveMock.mockClear();
    mockBitstamp([["USDC", 1, now - 10], ["USDT", 1, now - 10]]);
    mockKrakenEmpty();
    mockCoinbaseOk([["USDT", 0.98, now - 10, "USD", "book"]]);
    mockCurveOk(coinId, 0.9999, now - 10);
    await collectQuotes({ db, plan });
    expect(curveMock.mock.calls[0]?.[4]).not.toHaveProperty("USDT");
    curveMock.mockClear(); mockCoinbaseOk([]);
    outcomes.mockClear(); mockBitstampUsdc(1.0, now - 400); mockKrakenEmpty();
    const lag = await collectQuotes({ db, plan });
    expect([curveMock.mock.calls.length, outcomes.mock.calls.some(([, s]) => s === CS.CURVE_ONCHAIN)]).toEqual([0, false]);
    expectDiagnostic(lag.providerDiagnostics, { source: "curve-onchain", errorClass: "dependency-unavailable" });
  });

  it("hands Curve the winning exchange book's original decimals", async () => {
    const books = await vi.importActual<typeof import("../../../lib/cex-tickers")>("../../../lib/cex-tickers");
    const db = mockD1([]), now = nowSec();
    spyOnOutcomes().mockResolvedValue(null);
    allowSources(CS.CURVE_ONCHAIN, CS.BITSTAMP_PRICES, CS.KRAKEN_PRICES);
    const plan = await buildPlan([{ id: "usde-ethena", name: "USDe", symbol: "USDE" }], db);
    vi.mocked(fetchBitstampPrices).mockImplementation(books.fetchBitstampPrices);
    vi.mocked(fetchKrakenPrices).mockImplementation(() => books.fetchKrakenPrices(["USDC"]));
    mockCurveOk("usde-ethena", 1, now);
    for (const [volume, venueKey, bidAsk] of [["1", "venue:bitstamp", ["1.0000", "1.0001"]], ["0", "venue:kraken", ["0.9993", "0.9995"]]] as const) {
      mockFetch([
        { match: "bitstamp.net", body: [{ pair: "USDC/USD", bid: "1.0000", ask: "1.0001", volume, timestamp: String(now) }] },
        { match: "api.kraken.com", body: { error: [], result: { USDCUSD: { bids: [["0.9993", "1", now]], asks: [["0.9995", "1", now]] } } } },
      ]);
      await collectQuotes({ db, plan });
      const [, usdc, , , marks] = curveMock.mock.lastCall!;
      expect([usdc, marks!.USDC]).toEqual(Array(2).fill({ price: (Number(bidAsk[0]) + Number(bidAsk[1])) / 2, observedAt: now, venueKey, bidAsk }));
    }
    vi.unstubAllGlobals();
  });

  it("admits fresh crvUSD oracle EMA and rejects >30s future skew", async () => {
    allowSources(CS.CURVE_ORACLE);
    const db = mockD1([]), plan = await buildPlan([{ id: "crvusd-curve", name: "crvUSD", symbol: "CRVUSD" }], db), now = nowSec();
    vi.mocked(fetchCurveOracleEma).mockResolvedValueOnce({ price: 0.9987, blockNumber: 123, blockTimestamp: now - 15 });
    const res = await collectQuotes({ db, plan });
    expect([res.quoteMaps.curveOraclePrice, res.quoteMaps.curveOracleObservedAt]).toEqual([0.9987, now - 15]);
    vi.mocked(fetchCurveOracleEma).mockResolvedValueOnce({ price: 0.9987, blockNumber: 124, blockTimestamp: now + 35 });
    expect((await collectQuotes({ db, plan })).quoteMaps.curveOraclePrice).toBeNull();
  });

  it("requests the sUSDe market mark for DOLA and forwards it only with an upstream clock", async () => {
    allowSources(CS.CG_PRICES, CS.BITSTAMP_PRICES, CS.CURVE_ONCHAIN);
    const db = mockD1([]), now = nowSec(), plan = await buildPlan([{ id: "dola-inverse-finance", name: "DOLA", symbol: "DOLA", geckoId: "dola-usd" }], db);
    expect(plan.geckoIds).toEqual(["dola-usd", "ethena-staked-usde"]);
    mockBitstampUsdc(1, now - 10); mockCurveOk("dola-inverse-finance", 1, now - 10);
    for (const observedAtMode of ["upstream", "local_fetch"] as const) {
      mockCg(["ethena-staked-usde", { price: 1.265, observedAt: now - 20, observedAtMode }]);
      await collectQuotes({ db, plan });
      expect([...curveMock.mock.lastCall![5]!]).toEqual(observedAtMode === "upstream" ? [["susde-ethena", { price: 1.265, observedAt: now - 20 }]] : []);
    }
  });

  it("admits USDS Uniswap v4 through Bitstamp USDT/USD and withholds it without that book", async () => {
    const db = mockD1([]), now = nowSec(), date = freezeNow(now), v4 = vi.mocked(fetchUsdsUniswapV4Price), outcomes = spyOnOutcomes().mockResolvedValue(null);
    const setClock = (sec: number) => date.mockReturnValue((now + sec) * 1000);
    allowSources(CS.CG_PRICES, CS.BITSTAMP_PRICES, CS.COINBASE_PRICES, CS.CURVE_ORACLE, CS.USDS_UNISWAP_V4, CS.HIVE_MARKET);
    mockCg(["usds", upstreamQuote(0.9999, now - 20)]);
    v4.mockResolvedValue({ kind: "ok", value: { blockTimestamp: now - 5, quote: { price: 0.99982, observedAt: now - 10, blockNumber: 1, tvlUsd: 5e7, poolKey: USDS_UNISWAP_V4_POOL_KEY, upstreamKeys: USDS_UNISWAP_V4_UPSTREAM_KEYS } } });
    const run = (rpcs?: typeof chainRpcs) => fetchPrimaryPrices([{ id: "usds-sky", name: "Sky Dollar", symbol: "USDS", geckoId: "usds", pegType: "peggedUSD" }, HBD], db, undefined, undefined, null, rpcs);
    mockCoinbaseOk([]); mockBitstamp([["USDT", 0.9993, now - 10]]);
    expect((await run()).results.get("usds-sky")).toMatchObject({ source: "coingecko+uniswap-v4-onchain", confidence: "high", observedAt: now - 20 });
    expect(v4.mock.calls.map(([usdt, , , checkedAt]) => [usdt, checkedAt])).toEqual([[{ price: 0.9993, observedAt: now - 10 }, now]]);
    for (const [kind, reason, category, result] of [["upstream-error", "runtime-code", "upstream-error", "failed"], ["no-data", "insufficient-depth", "missing-liquidity", "rejected"],
      ["no-data", "tvl-floor", "missing-liquidity", "rejected"], ["no-data", "quote-impact", "price-rejected", "rejected"], ["no-data", "dependency-age", "stale", "rejected"]] as const) {
      setClock(0);
      v4.mockImplementationOnce(async () => { setClock(0.25); return { kind, reason, value: { quote: null, rejectionReason: reason } }; });
      const out = await run(); expect(out.results.get("usds-sky")?.source).toBe("coingecko");
      expect(out.providerDiagnostics).toContainEqual(expect.objectContaining({ source: "uniswap-v4-onchain", ok: kind === "no-data", errorMessage: reason, elapsedMs: 250,
        rejectionReasonCounts: { [category]: 1 }, assetAttempts: [expect.objectContaining({ result, rejectionClass: reason })] }));
      expect(outcomes).toHaveBeenLastCalledWith(db, CS.USDS_UNISWAP_V4, kind === "no-data");
    }
    // A book dated two seconds ahead starts to veto USDT at any later await. The veto outlives the book.
    const quoted = await v4(null), probe = checks.runPreConsensusAmmProbes, native = await hive.fetchHiveNativeHbdPrice(undefined);
    native.diagnostic.rpcCount = 1;
    for (const [readSec, savedSec, ammSec, hiveSec, endSec] of [[3, 3, 400, 400, 400], [3, 400, 400, 400, 400], [0, 0, 3, 3, 3], [1, 1, 1, 3, 3], [1, 1, 1, 3, 400], [1, 1, 1, 1, 3]]) {
      setClock(0); outcomes.mockClear();
      outcomes.mockImplementation(async (_, s) => { setClock(s === CS.HIVE_MARKET ? endSec : s === CS.USDS_UNISWAP_V4 ? savedSec : 0); return null; });
      vi.spyOn(hive, "fetchHiveNativeHbdPrice").mockImplementationOnce(async () => { setClock(hiveSec); return native; });
      mockCoinbaseOk([["USDT", 0.98, now + 2, "USD", "book"]]);
      v4.mockImplementationOnce(async () => { setClock(readSec); return quoted; });
      vi.spyOn(checks, "runPreConsensusAmmProbes").mockImplementationOnce((input, assets, wave) => {
        expect(wave.uniswapV4QuotesByCoinId?.size ?? 0).toBe(readSec > 1 ? 0 : 1);
        setClock(ammSec); return probe(input, assets, wave);
      });
      const out = await run(chainRpcs);
      expect([out.results.get("usds-sky")?.source, out.vetoedQuoteAssetIds?.has("usdt-tether")]).toEqual(["coingecko", true]);
      expect(out.providerDiagnostics?.filter(d => d.source === "uniswap-v4-onchain")).toMatchObject([{ ok: true, success: false, resolvedCount: 0, elapsedMs: readSec * 1000,
        errorMessage: "usdt_anchor_venue_disagreement", assetAttempts: [{ state: "attempted", result: "rejected" }] }]);
      expect(outcomes).toHaveBeenCalledWith(db, CS.USDS_UNISWAP_V4, true);
    }
    mockCoinbaseOk([]);
    outcomes.mockResolvedValue(null);
    for (const [endSec, ...expected] of [[291, "dependency-age", "dependency-unavailable"], [296, "block-age", undefined]] as const) {
      setClock(0);
      vi.spyOn(hive, "fetchHiveNativeHbdPrice").mockImplementationOnce(async () => { setClock(endSec); return native; });
      const expired = await run(), diagnostic = expired.providerDiagnostics!.find(d => d.source === "uniswap-v4-onchain")!;
      expect(expired.results.get("usds-sky")?.source).toBe("coingecko");
      expect(diagnostic).toMatchObject({ success: false, resolvedCount: 0, rejectionReasonCounts: { stale: 1 } });
      expect([diagnostic.errorMessage, diagnostic.errorClass]).toEqual(expected);
    }
    v4.mockClear(); outcomes.mockReset().mockResolvedValue(null);
    // Three seconds pass before the v4 step: a book dated ahead becomes current, and a veto outlives the book that raised it.
    for (const [usdtAt, coinbase, coinbaseAt, errorMessage, category] of [
      [now - 301, 0.9993, now - 10, "bitstamp_usdt_usd_unavailable", "missing-provider"], [now - 10, 0.98, now - 10, "usdt_anchor_venue_disagreement", "price-rejected"],
      [now + 2, 0.98, now - 10, "usdt_anchor_venue_disagreement", "price-rejected"], [now - 10, 0.98, now - 299, "usdt_anchor_venue_disagreement", "price-rejected"],
    ] as const) {
      setClock(0);
      vi.mocked(fetchCurveOracleEma).mockImplementationOnce(async () => { setClock(3); return null; });
      mockBitstamp([["USDT", 0.9993, usdtAt]]); mockCoinbaseOk([["USDT", coinbase, coinbaseAt, "USD", "book"]]);
      const out = await run();
      expect(out.results.get("usds-sky")?.source).toBe("coingecko");
      expectDiagnostic(out.providerDiagnostics, { source: "uniswap-v4-onchain", errorClass: "dependency-unavailable", errorMessage, rejectionReasonCounts: { [category]: 1 },
        assetAttempts: [expect.objectContaining({ state: "skipped", skipReason: "missing-provider", rejectionClass: errorMessage })] });
    }
    expect(fetchGlobalCexTickers).not.toHaveBeenCalled();
    expect([v4.mock.calls.length, outcomes.mock.calls.some(([, s]) => s === CS.USDS_UNISWAP_V4)]).toEqual([0, false]);
  });

  it("reserves a recovering USDS v4 breaker only for a ready read", async () => {
    const { db, sqlite } = createLatestSchemaSqlite(), opened = nowSec(), date = freezeNow(opened), v4 = vi.mocked(fetchUsdsUniswapV4Price);
    const sourceId = CS.USDS_UNISWAP_V4;
    const actual = await vi.importActual<typeof circuit>("../../../lib/circuit-breaker"), missing = "bitstamp_usdt_usd_unavailable";
    await circuit.recordOutcome(db, sourceId, false, { openImmediately: true });
    v4.mockResolvedValue({ kind: "no-data", value: { quote: null, rejectionReason: "pool-state" } });
    // Start second, Coinbase USDT, book age, admission seconds or failure, diagnostic, stored state and its clock.
    for (const [start, coinbase, age, gate, reason, state, since] of [
      [1799, 1, 10, 0, undefined, "open", 0], [1800, 1, 301, 0, missing, "open", 0], [2700, 0.98, 10, 0, "usdt_anchor_venue_disagreement", "open", 0],
      [3600, 1, 10, null, "circuit_admission_unavailable", "open", 0], [3700, 1, 10, false, "circuit_open", "open", 0],
      [4500, 1, 10, 291, missing, "half-open", 4500], [5400, 1, 10, 0, "pool-state", "closed", null],
    ] as const) {
      const now = opened + start; date.mockReturnValue(now * 1000);
      vi.mocked(shouldAttemptFetch).mockImplementation(async (d, source, options) => {
        if (source !== sourceId) return source === CS.BITSTAMP_PRICES || source === CS.COINBASE_PRICES;
        if (!options && gate === null) throw new Error("D1 unavailable");
        const admitted = (options != null || gate !== false) && await actual.shouldAttemptFetch(d, source, options);
        if (!options && gate) date.mockReturnValue((now + gate) * 1000);
        return admitted;
      });
      mockBitstamp([["USDT", 1, now - age]]); mockCoinbaseOk([["USDT", coinbase, now - 10, "USD", "book"]]);
      const plan = await buildPlan([{ ...TEST_ASSET, id: "usds-sky", symbol: "USDS" }], db);
      expect(plan.shouldFetchBitstamp).toBe(start >= 1800);
      expect((await collectQuotes({ db, plan })).providerDiagnostics.find(d => d.source === "uniswap-v4-onchain")?.errorMessage).toBe(reason);
      expect(await circuit.getCircuitRecord(db, sourceId)).toMatchObject({ state, openedAt: since == null ? null : opened + since });
      expect(v4).toHaveBeenCalledTimes(state === "closed" ? 1 : 0);
    }
    sqlite.close();
  });

  it.each([false, true])("isolates USDS breaker read failures (USDS requested: %s)", async requested => {
    const db = mockD1([]), q = upstreamQuote(1, nowSec());
    const preview = vi.fn(async () => { throw new Error("D1 unavailable"); });
    vi.mocked(shouldAttemptFetch).mockImplementation(async (_, s) =>
      s === CS.USDS_UNISWAP_V4 ? preview() : s === CS.CG_PRICES);
    mockCg(["test-usd", q]);
    const plan = await buildPlan(requested ? [TEST_ASSET, { ...TEST_ASSET, id: "usds-sky", symbol: "USDS", geckoId: "usds" }] : [TEST_ASSET], db);
    const result = await collectQuotes({ db, plan });
    expect(preview).toHaveBeenCalledTimes(Number(requested));
    expect(result.quoteMaps.cgQuotes.get("test-usd")).toEqual(q);
    expect(plan.shouldFetchBitstamp).toBe(false);
    expect(fetchUsdsUniswapV4Price).not.toHaveBeenCalled();
    const diag = result.providerDiagnostics.filter(d => d.source === "uniswap-v4-onchain");
    expect(diag).toMatchObject(requested ? [{ ok: false, errorMessage: "circuit_admission_unavailable",
      errorClass: "dependency-unavailable",
      assetAttempts: [{ state: "skipped", skipReason: "missing-provider", assetId: "usds-sky" }] }] : []);
  });

  it("does not report an unread USDS circuit as open when no sources are admitted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(shouldAttemptFetch).mockImplementation(async (_, source) => {
      if (source === CS.USDS_UNISWAP_V4) throw new Error("D1 unavailable");
      return false;
    });
    await buildPlan([{ ...TEST_ASSET, id: "usds-sky", symbol: "USDS" }], mockD1([]));
    const messages = warn.mock.calls.flat().join(" ");
    expect(messages).toContain("USDS Uniswap v4 on-chain preview failed");
    expect(messages).toContain("No live primary fetches admitted");
    expect(messages).not.toContain("circuits are open");
  });

  it("skips fetch when circuit admission rejects", async () => {
    const failure = new Error("admission unavailable");
    vi.mocked(shouldAttemptFetch).mockRejectedValue(failure);
    await expect(buildPlan([TEST_ASSET], mockD1([]))).rejects.toBe(failure);
    expect(fetchCoingeckoSimplePrices).not.toHaveBeenCalled();
  });

  it("plans both anchors without Curve, PAXG for XAUt, and skips a blocked venue", async () => {
    allowSources(CS.CURVE_ONCHAIN, CS.KRAKEN_PRICES, CS.COINBASE_PRICES);
    const gold = await buildPlan([{ ...TEST_ASSET, id: "xaut-tether", symbol: "XAUT", pegType: "peggedGOLD" }], mockD1([]));
    for (const symbols of [gold.krakenSymbols, gold.coinbaseSymbols]) expect(symbols).toContain("PAXG");
    allowSources(CS.OKX_PRICES, CS.KRAKEN_PRICES);
    const db = mockD1([{ match: "FROM pricing_provider_runtime_state",
      rows: [{ availability: "blocked", blocked_status: 451, next_probe_at: 2e9 }] }]);
    const plan = await buildPlan([{ ...TEST_ASSET, id: "eurc-circle", symbol: "EURC" }], db);
    expect(plan).toMatchObject({ krakenSymbols: ["EURC", "USDT", "USDC"], shouldFetchBitstamp: true, needsUsdcAnchor: true });
    mockKrakenEmpty();
    expect((await collectQuotes({ db, plan })).providerDiagnostics)
      .toContainEqual(expect.objectContaining({ endpoint: "okx:environment-ttl", status: 451 }));
    expect(fetchGlobalCexTickers).not.toHaveBeenCalled();
  });

  it.each(["configured", "shortened"])(
    "keeps the last minute of the %s run for publication across both AMM passes after 120s of intake",
    async (slot) => {
      const syncStartSec = 1_800_000_000;
      const planSec = syncStartSec + 120;
      const clock = freezeNow(planSec);
      const runDeadlineMs = slot === "shortened" ? syncStartSec * 1000 + 210_000 : undefined;
      const reserveStartMs = (runDeadlineMs ?? syncStartSec * 1000 + CRON_TIMEOUT_MS["sync-stablecoins"]) - 60_000;
      const asset = { ...TEST_ASSET, id: "usd0-usual", symbol: "USD0", geckoId: "usual-usd" };
      const db = mockD1([matchCacheLookup(), { match: "FROM depeg_events", rows: [] }]);
      allowSources(CS.CG_PRICES);
      spyOnOutcomes().mockResolvedValue(null);
      vi.spyOn(authoritative, "fetchAuthoritativeLivePriceOverrides").mockResolvedValue(new Map());
      vi.mocked(fetchCoingeckoSimplePrices).mockImplementationOnce(async () => {
        clock.mockReturnValue(reserveStartMs);
        return { kind: "ok", value: new Map([[asset.geckoId, upstreamQuote(0.999, reserveStartMs / 1000)]]) };
      });
      const result = await runStablecoinsPricingStage({
        db, assets: [asset], previousAssetsById: new Map(), replayPriceCache: new Map(),
        chainRpcs, syncStartSec, runDeadlineMs,
      });
      expect(vi.mocked(fetchCoingeckoSimplePrices).mock.calls[0][3]).toBe(planSec);
      expect(result).toMatchObject({
        providerDiagnostics: expect.arrayContaining([expect.objectContaining({ source: "protocol-dex", errorClass: "deadline" })]),
        metadata: { singleSourceChecks: { eligibleAssets: 1, execution: { status: "deadline" } } },
      });
    },
  );

  it("separates AMM route exclusions from unsupported quote assets and RPC failures", async () => {
    const db = mockD1([]), plan = await buildPlan([TEST_ASSET], db), poolKey = "ethereum:0x" + "1".repeat(40);
    vi.spyOn(checks, "runPreConsensusAmmProbes").mockResolvedValueOnce({
      quotes: new Map([[TEST_ASSET.id, [{ kind: "dex-execution", source: "uniswap-v3-dex", price: 1, priceUsd: 1,
        checkedAt: 1e9, observedAt: 1e9, freshnessBudgetSec: 300, chain: "ethereum", poolKey, quoteAssetId: "usdc-circle",
        quoteSource: "kraken", quoteObservedAt: 1e9, blockNumber: 1, blockHash: "0x" + "a".repeat(64), blockTimestamp: 1e9, generationId: "g1",
        tvlUsd: 1e5, impactBps: 1, upstreamKeys: [poolKey, "venue:kraken"], executableDepthVerified: true }]]]),
      vetoedQuoteAssetIds: new Set(),
      summary: { status: "partial", rejections: { "chain-probe-failed": 2, "runtime-deadline-exceeded": 9, "measured-active-read-error": 1, "measured-shadow-inventory-limit": 1 } },
      rejects: { "pricing-catalog-missing-generation": 1, "pricing-catalog-read-error": 1, "pricing-catalog-inventory-limit": 1,
        "unsupported-route": 80, "duplicate-route": 3, "quote-asset": 1, identity: 4, "target-age": 5, "quote-age": 6, liquidity: 7, "sell-depth": 8 },
    });
    const { providerDiagnostics } = await collectQuotes({ db, plan, chainRpcs });
    const amm = providerDiagnostics.find(d => d.source === "protocol-dex");
    expect(amm?.ok).toBe(true);
    expect(amm?.rejectionReasonCounts).toEqual({
      "missing-provider": 1, "measured-active-read-error": 1, "measured-shadow-inventory-limit": 1,
      "pricing-catalog-read-error": 1, "pricing-catalog-inventory-limit": 1,
      "unsupported-derivation": 80, blocked: 3, "unsupported-quote": 1, "invalid-shape": 4,
      stale: 11, "upstream-error": 2, timeout: 9, "missing-liquidity": 7, "price-rejected": 8 });
    expect(amm?.assetAttempts).toEqual([expect.objectContaining({ assetId: TEST_ASSET.id, target: poolKey, result: "resolved", observedAt: 1e9 })]);
    const clock = freezeNow(nowSec());
    vi.mocked(checks.runPreConsensusAmmProbes).mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.now() + 7300);
      return {
        quotes: new Map(), vetoedQuoteAssetIds: new Set(), rejects: {},
        summary: { status: "deadline", selected: 67, inventoryMs: 1300, requests: 10, quoted: 0,
          rejections: { "runtime-deadline-exceeded": 67 } },
      };
    });
    const again = await collectQuotes({ db, plan, chainRpcs });
    expect(again.providerDiagnostics.find(d => d.source === "protocol-dex")).toMatchObject({
      ok: false, success: false, errorClass: "deadline", candidateCount: 67, resolvedCount: 0,
      elapsedMs: 7300, inventoryMs: 1300, rpcCount: 10, responseRowCount: 0,
      rejectionReasonCounts: { timeout: 67 },
    });
    vi.mocked(checks.runPreConsensusAmmProbes).mockResolvedValueOnce({
      quotes: new Map(), vetoedQuoteAssetIds: new Set(), rejects: {}, summary: { status: "not-needed", inventoryMs: 0 },
    });
    expectDiagnostic((await collectQuotes({ db, plan, chainRpcs })).providerDiagnostics,
      { source: "protocol-dex", inventoryMs: 0, elapsedMs: 0, ok: true });
  });

  it("vetoes USDT before AMM probes and expires Polygon conversions at decision time", async () => {
    const now = 1_800_000_000, db = mockD1([]), id = "eurc-circle";
    const date = freezeNow(now);
    allowSources(CS.COINBASE_PRICES, CS.OKX_PRICES, CS.BITVAVO_PRICES);
    mockCoinbaseOk([["USDT", 1, now, "USD", "book"], ["EURC", 1, now, "USDC", "book"]]);
    polygonRound(now - 299);
    const pages = [
      { code: "0", data: [{ instId: "USDT-USD", bidPx: 0.95, askPx: 0.95, volCcy24h: 1e6 }] },
      ["USDC-EUR", "EURC-EUR"].map(market => ({ market, bid: 1, ask: 1, closeTimestamp: now * 1000, volumeQuote: 1e6 })),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(pages.shift()));
    const probe = checks.runPreConsensusAmmProbes;
    vi.spyOn(checks, "runPreConsensusAmmProbes").mockImplementationOnce((input, assets, wave) => {
      expect(wave.additionalCexQuotesByCoinId?.get(id)).toMatchObject([{ source: "bitvavo", observedAt: now - 299, maxAgeSec: 300 }]);
      expect(wave.coinbasePrices.has("EURC")).toBe(true);
      expect(wave.vetoedQuoteAssetIds).toContain("usdt-tether");
      expect(checks.waveAnchorMarks(wave, false).marks.has("usdt-tether")).toBe(false);
      date.mockReturnValue((now + 30) * 1000);
      return probe(input, assets, wave);
    });
    const out = await fetchPrimaryPrices([{ ...TEST_ASSET, id, symbol: "EURC", pegType: "peggedEUR" }], db, undefined, undefined, null, chainRpcs);
    expect(checks.runPreConsensusAmmProbes).toHaveBeenCalledOnce();
    expect(out.vetoedQuoteAssetIds).toContain("usdt-tether");
    expect(out.results.has(id)).toBe(false);
  });

  it("wires Wave B global CEX, native quotes, and Chainlink two-clock checks", async () => {
    const now = nowSec(), sk = { kind: "skipped" as const, status: null };
    const db = mockD1([{ match: "FROM pricing_provider_runtime_state", rows: [{ availability: "blocked", blocked_status: 451, next_probe_at: now - 1 }] }, matchCacheLookup()]);
    allowSources(CS.CG_PRICES, CS.OKX_PRICES, CS.BITVAVO_PRICES, CS.CHAINLINK_MARKET_FEEDS);
    const a = (id: string, symbol: string, geckoId: string, pegType = "peggedUSD"): PeggedAsset => ({ id, name: symbol, symbol, geckoId, pegType });
    const [usds, usd0, eurc] = [a("usds-sky", "USDS", "usds"), a("usd0-usual", "USD0", "usual-usd"), a("eurc-circle", "EURC", "eurc", "peggedEUR")];
    mockCg(["usds", upstreamQuote(1, now - 30)], ["usual-usd", upstreamQuote(0.999, now - 30)]);
    const native = { source: "bitvavo" as const, stablecoinId: "eurc-circle", geckoId: "eurc", pegCurrency: "EUR", vsCurrency: "eur", price: 1, updatedAt: now - 20, derivation: { kind: "traded-pair" as const, lineage: { venue: "bitvavo", pair: "EURC-EUR" } } };
    vi.mocked(fetchGlobalCexTickers).mockResolvedValueOnce({
      vetoedQuoteAssetIds: new Set(),
      quotesByCoinId: new Map([["usds-sky", [{ source: "okx", price: 1, observedAt: now - 10, observedAtMode: "local_fetch", upstreamKeys: ["venue:okx"] }]]]),
      nativePegQuotes: new Map([["eurc-circle", native]]),
      venueOutcomes: { okx: { kind: "ok", status: 200 }, bitget: sk, bitvavo: { kind: "blocked", status: 451 }, gate: sk, kucoin: sk },
      diagnostics: [{ source: "okx", stage: "primary", endpoint: "okx", status: 200, ok: true, success: true, candidateCount: 1, resolvedCount: 1 }],
    });
    const cl = (stablecoinId: string, proxyAddress: string, updatedAt: number, mode: "fresh" | "quiet") => ({
      stablecoinId, chainId: "ethereum", proxyAddress, heartbeatSec: 86400, deviationBps: 50, price: 1, updatedAt, blockTimestamp: now - 5, mode, upstreamKey: `oracle:chainlink:ethereum:${proxyAddress}`,
    });
    vi.mocked(fetchChainlinkMarketPrices).mockResolvedValueOnce({
      quotes: new Map([["usds-sky", cl("usds-sky", "0xff30586cd0f29ed462364c7e81375fc0c71219b1", now - 60, "fresh")], ["usd0-usual", cl("usd0-usual", "0x7e891debd8fa0a4cf6be58ddff5a8ca174febdcb", now - 3600, "quiet")]]),
      summary: { configuredFeeds: 2, chainsQueried: 1, chainsSucceeded: 1, freshCount: 1, quietCount: 1, rejectedCounts: {}, unavailableChains: [] },
    });
    const out = await fetchPrimaryPrices([usds, usd0, eurc], db);
    expect(vi.mocked(fetchChainlinkMarketPrices).mock.calls[0][3]).toHaveLength(3);
    expect(db.getHistory().filter(h => h.sql.includes("INTO pricing_provider_runtime_state")).map(h => [h.binds[0], /'(\w+)'/.exec(h.sql)?.[1]]))
      .toEqual([["okx", "available"], ["bitvavo", "blocked"]]);
    expect([out.results.get("usds-sky")?.agreeSources, out.results.get("usd0-usual")?.candidateSources, out.tradedPairNativeQuotes?.get("eurc-circle")]).toEqual([expect.arrayContaining(["coingecko", "okx", "chainlink-market"]), ["coingecko"], native]);
    const row: PeggedAsset = { ...usd0, price: 0.999, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: now - 30, priceObservedAtMode: "upstream", priceSyncedAt: now, consensusSources: ["coingecko"], agreeSources: ["coingecko"] };
    const run = () => checks.checkSingleSourcePrices({ db, syncStartSec: now, assetsById: new Map([["usd0-usual", row]]), primary: out.results, chainlinkMarketQuotesByCoinId: out.chainlinkMarketQuotesByCoinId, reviewedGaps: new Map(), contexts: createValidationContextResolver() });
    expect([(await run()).sources["chainlink-market"], row[pendingPriceChecks]?.checks[0]]).toEqual([1, expect.objectContaining({ kind: "chainlink-heartbeat", source: "chainlink-market", agrees: true })]);
    const held = out.chainlinkMarketQuotesByCoinId!.get(row.id)!;
    Object.assign(held, { mode: "fresh", updatedAt: now - 1000 });
    expect((await run()).sources["chainlink-market"]).toBe(1);
    held.updatedAt = now - 2 * 86400;
    expect((await run()).rejects).toEqual({ "chainlink-outside-heartbeat": 1 });
    held.updatedAt = now - 1000;
    row.price = 0.92; out.results.get("usd0-usual")!.price = 0.92; out.results.get("usd0-usual")!.allPrices!.coingecko = 0.92;
    expect([(await run()).rejects["chainlink-suspect-frozen"], row[pendingPriceChecks]]).toEqual([1, undefined]);
  });
});
