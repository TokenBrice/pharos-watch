import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

const { sleepWithSignalMock } = vi.hoisted(() => ({
  sleepWithSignalMock: vi.fn(async (_ms: number, _signal?: AbortSignal) => undefined),
}));

vi.mock("../abort", async () => {
  const actual = await vi.importActual<typeof import("../abort")>("../abort");
  return { ...actual, sleepWithSignal: sleepWithSignalMock };
});

import {
  BINANCE_KNOWN_SYMBOLS,
  BITSTAMP_KNOWN_SYMBOLS,
  COINBASE_KNOWN_SYMBOLS,
  KRAKEN_KNOWN_SYMBOLS,
  fetchBinancePricesDetailed,
  fetchBinancePricesForRun,
  createBinanceFetchSession,
  fetchBitstampPrices,
  fetchCoinbasePrices,
  fetchKrakenPrices,
} from "../cex-tickers";
import { ACTIVE_STABLECOINS, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { BINANCE_MARKETS, BITSTAMP_MARKETS, COINBASE_PRODUCTS, KRAKEN_MARKETS } from "@shared/lib/pricing-provider-config";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { createDeferredPromise } from "./deferred.test-support";

beforeEach(() => sleepWithSignalMock.mockClear());
afterEach(() => vi.unstubAllGlobals());

const matchAll = () => true;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const diag = (source: string, endpoint: string, extra: Record<string, unknown> = {}) => ({
  source,
  stage: "primary",
  endpoint,
  ...extra,
});
const cbBook = (bid: string, ask: string, time: string | null) => ({
  bids: [[bid, "100", 1]],
  asks: [[ask, "100", 1]],
  time,
});
const cb429 = (retryAfter?: string, message = "Public rate limit exceeded") => ({
  body: { message },
  status: 429,
  ...(retryAfter ? { headers: { "Retry-After": retryAfter } } : {}),
});
const depthBook = (pair: string, bids: unknown[], asks: unknown[]) => ({
  error: [],
  result: { [pair]: { bids, asks } },
});
const BITSTAMP_NOW_SEC = 1_800_000_000;
const bitstampRow = (pair: string, last: string, extra: Record<string, string> = {}) => ({
  pair,
  market: pair,
  last,
  bid: last,
  ask: last,
  volume: "100000.00",
  timestamp: String(BITSTAMP_NOW_SEC - 10),
  ...extra,
});
async function withNowSec<T>(nowSec: number, fn: () => Promise<T>): Promise<T> {
  const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1_000);
  try {
    return await fn();
  } finally {
    clock.mockRestore();
  }
}

describe("fetchBinancePricesDetailed", () => {
  it("returns stablecoin/USD prices from ticker endpoint", async () => {
    mockFetch([{
      match: matchAll,
      body: [
        { symbol: "USDTUSD", price: "0.9999" },
        null,
        { symbol: "USDCUSD", price: "1.0001" },
        { symbol: "BTCUSD", price: "65000" },
      ],
    }]);
    const { value: { prices: results, diagnostics } } = await fetchBinancePricesDetailed();
    expect(diagnostics[0]).toMatchObject({ success: true, rejectionReasonCounts: { "invalid-shape": 1 } });
    expect(results.get("USDT")).toBeCloseTo(0.9999, 4);
    expect(results.get("USDC")).toBeCloseTo(1.0001, 4);
    expect(results.has("BTC")).toBe(false);
  });

  it("ignores unconfigured Binance markets", async () => {
    mockFetch([{
      match: matchAll,
      body: [
        { symbol: "USDTUSD", price: "0.9999" },
        { symbol: "USDCUSD", price: "1.0001" },
        { symbol: "BFUSDUSDT", price: "0.9995" },
        { symbol: "BFUSDUSDC", price: "0.9993" },
        { symbol: "BUSDUSD", price: "0.95" },
        { symbol: "BUSDUSDT", price: "0.95" },
      ],
    }]);
    const results = (await fetchBinancePricesDetailed()).value.prices;
    expect(results.has("BFUSD")).toBe(false);
    expect(results.has("BUSD")).toBe(false);
  });

  it("returns empty map on failure", async () => {
    const fetchMock = mockFetch([{ match: matchAll, body: "upstream unavailable", status: 503 }]);
    const results = (await fetchBinancePricesDetailed()).value.prices;
    expect(results.size).toBe(0);
    // One fetch per host (2 hosts). 5xx short-circuits to the next host instead of retrying.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports Binance response and match counts for diagnostics", async () => {
    mockFetch([{
      match: matchAll,
      body: [
        { symbol: "BTCUSD", price: "65000" },
        { symbol: "ETHUSDT", price: "3500" },
      ],
    }]);
    const outcome = await fetchBinancePricesDetailed();
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.size).toBe(0);
    expect(outcome.value.diagnostics[0]).toMatchObject({
      source: "binance", stage: "primary", status: 200, ok: true, success: false, responseRowCount: 2, matchedCount: 0,
    });
  });

  it("falls back to the main Binance API host when data-api is blocked", async () => {
    mockFetch([{
      match: matchAll,
      respond: (req) => req.url.includes("data-api.binance.vision")
        ? new Response("blocked", { status: 403 })
        : jsonRes([{ symbol: "USDTUSD", price: "1.0002" }, { symbol: "USDCUSD", price: "0.9999" }]),
    }]);
    const { value: { prices, diagnostics } } = await fetchBinancePricesDetailed();
    expect(prices.get("USDT")).toBeCloseTo(1.0002, 4);
    expect(prices.get("USDC")).toBeCloseTo(0.9999, 4);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({ status: 403, success: false });
    expect(diagnostics[1]).toMatchObject({
      endpoint: "api.binance.com/api/v3/ticker/price", status: 200, success: true, matchedCount: 2,
    });
  });

  it("returns blocked outcome when every Binance host returns 403/451", async () => {
    mockFetch([{ match: matchAll, body: "blocked", status: 451 }]);
    const outcome = await fetchBinancePricesDetailed();
    expect(outcome.kind).toBe("blocked");
    expect(outcome.value.prices.size).toBe(0);
    expect(outcome.value.diagnostics.every((d) => d.status === 451)).toBe(true);
  });

  it("returns upstream-error outcome when every Binance host throws", async () => {
    mockFetch([{ match: matchAll, outcomes: [new Error("network down")] }]);
    expect((await fetchBinancePricesDetailed()).kind).toBe("upstream-error");
  });

  it("returns ok outcome when any host returns tracked prices", async () => {
    mockFetch([{ match: matchAll, body: [{ symbol: "USDTUSD", price: "1.0001" }] }]);
    const outcome = await fetchBinancePricesDetailed();
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(1.0001, 4);
  });

  it("jumps to the next host on 5xx without sleeping or retrying the same host", async () => {
    const fetchMock = mockFetch([{
      match: matchAll,
      respond: (req) => req.url.includes("data-api.binance.vision")
        ? new Response("upstream down", { status: 503, headers: { "Retry-After": "30" } })
        : jsonRes([{ symbol: "USDTUSD", price: "1.0003" }]),
    }]);
    const { value: { prices, diagnostics } } = await fetchBinancePricesDetailed();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("data-api.binance.vision");
    expect(fetchMock.mock.calls[1][0]).toContain("api.binance.com");
    expect(sleepWithSignalMock).not.toHaveBeenCalled();
    expect(prices.get("USDT")).toBeCloseTo(1.0003, 4);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({ status: 503, success: false });
    expect(diagnostics[1]).toMatchObject({ status: 200, success: true });
  });
});

describe("fetchBinancePricesForRun", () => {
  function makeAvailabilityDb(row: Record<string, unknown> | null) {
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const first = vi.fn(async () => row);
    return {
      db: makeNoopD1({ prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first, run })) })) }),
      run,
    };
  }

  it("reuses one Binance result across primary and confirmation consumers", async () => {
    const fetchMock = mockFetch([{ match: matchAll, body: [{ symbol: "USDTUSD", price: "1.0001" }] }]);
    const { db } = makeAvailabilityDb(null);
    const session = createBinanceFetchSession();
    const [primary, confirmation] = await Promise.all([
      fetchBinancePricesForRun(db, session, undefined, 1_000),
      fetchBinancePricesForRun(db, session, undefined, 1_000),
    ]);
    expect(primary).toBe(confirmation);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses a zero-request synthetic outcome during the environment block TTL", async () => {
    const fetchMock = mockFetch([], { requireMatch: true });
    const { db } = makeAvailabilityDb({ availability: "blocked", blocked_status: 451, next_probe_at: 2_000 });
    const outcome = await fetchBinancePricesForRun(db, createBinanceFetchSession(), undefined, 1_000);
    expect(outcome.kind).toBe("blocked");
    expect(outcome.value.diagnostics[0]).toMatchObject({
      endpoint: "binance:environment-ttl", status: 451, errorClass: "environment-blocked",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("probes all configured hosts on an expired environment block and recovers if host #2 succeeds", async () => {
    const fetchMock = mockFetch([{ match: matchAll, body: "blocked", status: 451 }]);
    const { db, run } = makeAvailabilityDb({ availability: "blocked", blocked_status: 451, next_probe_at: 1_000 });
    const outcome = await fetchBinancePricesForRun(db, createBinanceFetchSession(), undefined, 1_000);
    expect(outcome.kind).toBe("blocked");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);

    const recoveryMock = mockFetch([{
      match: matchAll,
      respond: (req) => req.url.includes("data-api.binance.vision")
        ? new Response("blocked", { status: 451 })
        : jsonRes([{ symbol: "USDTUSD", price: "1.0001" }]),
    }]);
    const recovered = await fetchBinancePricesForRun(db, createBinanceFetchSession(), undefined, 1_000);
    expect(recovered.kind).toBe("ok");
    expect(recovered.value.prices.get("USDT")).toBeCloseTo(1.0001, 4);
    expect(recoveryMock).toHaveBeenCalledTimes(2);
  });
});

describe("fetchCoinbasePrices", () => {
  const tradeTime = "2026-11-01T17:11:27.444Z";
  const cbBookEp = (product: string) => `api.exchange.coinbase.com/products/${product}/book`;
  const cbTickerEp = "api.exchange.coinbase.com/products/{product}/ticker";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(tradeTime) + 1_000);
  });
  afterEach(() => vi.useRealTimers());

  it("returns ok outcome with prices for listed stablecoin products", async () => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { price: "0.9998", time: tradeTime } },
      { match: "/products/USDS-USD/ticker", body: { price: "1.0000", time: tradeTime } },
      { match: matchAll, body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT", "USDS", "XYZFAKE"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(0.9998, 4);
    expect(outcome.value.prices.get("USDS")).toBeCloseTo(1.0, 4);
    expect(outcome.value.prices.has("XYZFAKE")).toBe(false);
  });

  it("does not price Berachain Bera USD from Coinbase's unrelated Hivemapper or Binance USD symbols", async () => {
    const fetchMock = mockFetch([{ match: matchAll, body: { price: "0.01" } }]);
    const outcome = await fetchCoinbasePrices(["HONEY", "BUSD"]);
    expect(outcome.kind).toBe("no-data");
    expect([...outcome.value.prices.entries()]).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exposes per-pair upstream observed-at derived from Coinbase `time` ISO string", async () => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { bid: "0.9997", ask: "0.9999", price: "0.9998", time: tradeTime } },
      { match: matchAll, body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.observedAtBySymbol.get("USDT")).toBe(Math.floor(Date.parse(tradeTime) / 1000));
    expect(outcome.value.clockBySymbol.get("USDT")).toBe("trade");
  });

  it.each([
    ["AUDD", "0.7075", "0.7036", "0.7036", "2026-09-26T22:28:40.333586513Z", 0.70555],
    ["XSGD", "0.7831", "0.7821", "0.783", "2026-10-30T21:18:48.841299403Z", 0.7826],
    ["EURC", "1.0944", "1.0942", "1.0945", "2026-11-23T12:59:08.922863079Z", 1.0943],
    ["TGBP", "1.3083", "1.308", "1.3078", "2026-11-23T12:59:03.987405502Z", 1.30815],
  ] as const)("prices the %s-USDC FX-stablecoin product from its bid/ask midpoint", async (symbol, ask, bid, price, time, expected) => {
    const bookAt = Date.parse(time) + 600_000;
    vi.setSystemTime(bookAt + 1_000);
    const fetchSpy = mockFetch([
      { match: `/products/${symbol}-USDC/book`, body: cbBook(bid, ask, new Date(bookAt).toISOString()) },
      { match: `/products/${symbol}-USDC/ticker`, body: { ask, bid, price, time } },
      { match: matchAll, body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices([symbol]);
    expect(COINBASE_KNOWN_SYMBOLS).toContain(symbol);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get(symbol)).toBeCloseTo(expected, 6);
    expect(outcome.value.observedAtBySymbol.get(symbol)).toBe(Math.floor(bookAt / 1000));
    expect(outcome.value.quoteAssetBySymbol.get(symbol)).toBe("USDC");
    expect(outcome.value.clockBySymbol.get(symbol)).toBe("book");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("admits AUDD-USDC /book?level=1 with 1s forward skew, rejects >5s skew with diagnostic, and keeps wide-book refusal", async () => {
    const nowSec = Math.floor(Date.parse("2026-11-22T12:01:31Z") / 1000);
    vi.setSystemTime(nowSec * 1_000);
    const staleTrade = new Date((nowSec - 7_200) * 1_000).toISOString();
    const mockAudd = (bid: string, ask: string, bookMs: number, tickerTime = staleTrade) => mockFetch([
      { match: "/products/AUDD-USDC/book", body: cbBook(bid, ask, new Date(bookMs).toISOString()) },
      { match: "/products/AUDD-USDC/ticker", body: { price: "0.6584", time: tickerTime } },
    ], { requireMatch: true });

    const skewedFetch = mockAudd("0.6582", "0.6606", (nowSec + 1) * 1_000 + 200);
    const admitted = await fetchCoinbasePrices(["AUDD"]);
    expect(admitted.kind).toBe("ok");
    expect(admitted.value.prices.get("AUDD")).toBeCloseTo(0.6594, 6);
    expect(admitted.value.clockBySymbol.get("AUDD")).toBe("book");
    expect(admitted.value.observedAtBySymbol.get("AUDD")).toBe(nowSec + 1);
    expect(skewedFetch).toHaveBeenCalledOnce();

    mockAudd("0.6582", "0.6606", (nowSec + 6) * 1_000);
    const rejected = await fetchCoinbasePrices(["AUDD"]);
    expect(rejected.kind).toBe("no-data");
    expect(rejected.value.diagnostics).toContainEqual(expect.objectContaining({
      source: "coinbase", endpoint: cbBookEp("AUDD-USDC"), ok: true, success: false, errorClass: "future_observed_at",
    }));

    const wideFetch = mockAudd("0.6400", "0.6800", (nowSec + 1) * 1_000, new Date(nowSec * 1_000).toISOString());
    expect((await fetchCoinbasePrices(["AUDD"])).kind).toBe("no-data");
    expect(wideFetch).toHaveBeenCalledOnce();
  });

  it.each([null, tradeTime])("does not date an eligible midpoint with the trade clock when book time is %s", async (time) => {
    vi.setSystemTime(Date.parse(tradeTime) + 601_000);
    mockFetch([
      { match: "/book", body: cbBook("0.9997", "0.9999", time) },
      { match: "/ticker", body: { bid: "0.9997", ask: "0.9999", price: "0.9998", time: tradeTime } },
    ]);
    expect((await fetchCoinbasePrices(["USDT"])).kind).toBe("no-data");
  });

  it("rejects a wide product book without falling back to its last trade", async () => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { bid: "0.9600", ask: "1.0400", price: "0.9998", time: "2026-11-01T17:11:27.444478317Z" } },
      { match: matchAll, body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT"]);
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.has("USDT")).toBe(false);
    expect(outcome.value.diagnostics).toEqual([
      diag("coinbase", cbBookEp("USDT-USD"), {
        status: 404, ok: false, success: false, candidateCount: 1, resolvedCount: 0,
        rejectionReasonCounts: { "non-ok": 1 }, errorClass: "http_error",
      }),
      diag("coinbase", cbTickerEp, { status: null, ok: true, success: false, rejectionReasonCounts: { "wide-spread": 1 } }),
    ]);
  });

  it("returns upstream-error outcome when every product request throws", async () => {
    mockFetch([{ match: matchAll, outcomes: [new Error("network down")] }]);
    const outcome = await fetchCoinbasePrices(["USDT"]);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
  });

  it("returns ok outcome when some products fail and others succeed", async () => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { price: "0.9998", time: tradeTime } },
      { match: matchAll, outcomes: [new Error("network down")] },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT", "DAI"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(0.9998, 4);
    expect(outcome.value.prices.has("DAI")).toBe(false);
  });

  it("records every failed Coinbase product in diagnostics for a partial fan-out", async () => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { price: "0.9998", time: tradeTime } },
      { match: "/products/PAXG-USD/ticker", body: {}, status: 404 },
      { match: "/products/AUDD-USDC/ticker", body: {}, status: 404 },
      { match: "/book", body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT", "PAXG", "AUDD"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(0.9998, 4);
    expect(outcome.value.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "coinbase", endpoint: cbBookEp("AUDD-USDC"), status: 404, ok: false, success: false, errorClass: "http_error" }),
      diag("coinbase", cbTickerEp, { status: 404, ok: false, success: false }),
    ]));
    expect(outcome.value.diagnostics.filter((d) => d.endpoint.endsWith("/ticker"))).toHaveLength(2);
    expect(outcome.value.diagnostics.filter((d) => d.endpoint.endsWith("/book"))).toHaveLength(3);
  });

  it.each([
    ["trailing non-numeric text", "0.9997 USD", "0.9999 USD", "0.9998 USD"],
    ["non-decimal JavaScript numeric literals", "0x10", "0b10", "0o10"],
    ["leading signs", "+1", "-1", "+1"],
  ])("rejects ticker prices containing %s", async (_case, bid, ask, price) => {
    mockFetch([
      { match: "/products/USDT-USD/ticker", body: { bid, ask, price } },
      { match: matchAll, body: {}, status: 404 },
    ], { requireMatch: true });
    const outcome = await fetchCoinbasePrices(["USDT"]);
    expect(outcome.kind).toBe("no-data");
    expect(outcome.value.prices.has("USDT")).toBe(false);
  });

  it("keeps Coinbase product fetches serial inside the primary-provider budget", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gate = createDeferredPromise();
    const started = createDeferredPromise();
    const fetchMock = mockFetch([{
      match: matchAll,
      respond: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        started.resolve();
        await gate.promise;
        inFlight--;
        return jsonRes(cbBook("1.0000", "1.0000", tradeTime));
      },
    }]);

    const run = fetchCoinbasePrices(["USDT", "PAXG", "USDS", "USD1", "AUDD"]);
    await started.promise;
    const initialInFlight = inFlight;
    gate.resolve();
    const outcome = await run;
    expect(initialInFlight).toBe(1);
    expect(outcome.kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBe(1);
    expect(sleepWithSignalMock).toHaveBeenCalledTimes(4);
    expect(sleepWithSignalMock.mock.calls.every(([ms]) => ms === 1_000)).toBe(true);
  });

  it("retries /book once after Retry-After/cooldown on 429 and recovers book-clocked quote without hitting /ticker", async () => {
    // Pin to bucket 2_000_001 (divisible by 3) so product order is USDT -> AUDD -> XSGD.
    vi.setSystemTime(1_800_000_900_000);
    const freshBookTime = new Date(1_800_000_900_000 - 1_000).toISOString();
    const fetchMock = mockFetch([
      { match: "/products/USDT-USD/book", body: cbBook("0.9999", "1.0001", freshBookTime) },
      {
        match: "/products/AUDD-USDC/book",
        outcomes: [cb429("3"), cb429("4"), { body: cbBook("0.6600", "0.6604", freshBookTime), status: 200 }],
      },
      { match: "/products/XSGD-USDC/book", body: cbBook("0.7820", "0.7824", freshBookTime) },
    ], { requireMatch: true });

    const outcome = await fetchCoinbasePrices(["USDT", "AUDD", "XSGD"]);
    expect(outcome.kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(1, 6);
    expect(outcome.value.prices.get("AUDD")).toBeCloseTo(0.6602, 6);
    expect(outcome.value.prices.get("XSGD")).toBeCloseTo(0.7822, 6);
    expect(outcome.value.clockBySymbol.get("AUDD")).toBe("book");
    expect(outcome.value.diagnostics).toEqual([]);
    expect(sleepWithSignalMock.mock.calls.map(([ms]) => ms)).toEqual([1000, 3000, 4000, 1000]);
  });

  it("rotates product fetch order across 15-minute buckets and falls back to v3 product_book on repeated 429s", async () => {
    const order0: string[] = [];
    const order1: string[] = [];
    vi.setSystemTime(1_800_000_000_000);
    const t0 = new Date(1_800_000_000_000 - 1_000).toISOString();
    mockFetch([{
      match: (req) => { order0.push(new URL(req.url).pathname); return true; },
      body: cbBook("0.9999", "1.0001", t0),
    }]);
    await fetchCoinbasePrices(["USDT", "AUDD", "XSGD"]);

    vi.setSystemTime(1_800_000_900_000);
    const t1 = new Date(1_800_000_900_000 - 1_000).toISOString();
    mockFetch([{
      match: (req) => { order1.push(new URL(req.url).pathname); return true; },
      body: cbBook("0.9999", "1.0001", t1),
    }]);
    await fetchCoinbasePrices(["USDT", "AUDD", "XSGD"]);
    expect(order0[0]).not.toBe(order1[0]);

    // Repeated 429s on Exchange /book fall back to unauthenticated v3 brokerage product_book.
    const v3Fetch = mockFetch([
      { match: "/products/AUDD-USDC/book", outcomes: [cb429(), cb429(), cb429()] },
      {
        match: "/api/v3/brokerage/market/product_book",
        body: { pricebook: { product_id: "AUDD-USDC", bids: [{ price: "0.6600", size: "100" }], asks: [{ price: "0.6604", size: "100" }], time: t1 } },
      },
    ], { requireMatch: true });
    const recovered = await fetchCoinbasePrices(["AUDD"]);
    expect(recovered.kind).toBe("ok");
    expect(recovered.value.prices.get("AUDD")).toBeCloseTo(0.6602, 6);
    expect(recovered.value.clockBySymbol.get("AUDD")).toBe("book");
    expect(v3Fetch).toHaveBeenCalledTimes(4);
  });

  it("skips /ticker fallback after repeated /book 429s + v3 failure, cools down, and returns upstream-error when all fail", async () => {
    const partialFetch = mockFetch([
      { match: "/products/AUDD-USDC/book", outcomes: [cb429(), cb429(), cb429()] },
      { match: "/api/v3/brokerage/market/product_book", body: {}, status: 503 },
      { match: "/products/XSGD-USDC/book", body: cbBook("0.7820", "0.7824", tradeTime) },
    ], { requireMatch: true });

    const partial = await fetchCoinbasePrices(["AUDD", "XSGD"]);
    expect(partial.kind).toBe("ok");
    expect(partialFetch).toHaveBeenCalledTimes(5);
    expect(partial.value.prices.has("AUDD")).toBe(false);
    expect(partial.value.prices.get("XSGD")).toBeCloseTo(0.7822, 6);
    expect(partial.value.diagnostics).toContainEqual(
      expect.objectContaining({ source: "coinbase", endpoint: cbBookEp("AUDD-USDC"), status: 429, ok: false, success: false, errorClass: "http_error" }),
    );
    expect(sleepWithSignalMock.mock.calls.map(([ms]) => ms)).toEqual([5000, 3000, 3000]);

    sleepWithSignalMock.mockClear();
    const allFailedFetch = mockFetch([
      { match: "/products/AUDD-USDC/book", outcomes: [cb429("4"), cb429("4"), cb429("6")] },
      { match: "/api/v3/brokerage/market/product_book", body: {}, status: 503 },
    ], { requireMatch: true });
    const allFailed = await fetchCoinbasePrices(["AUDD"]);
    expect(allFailed.kind).toBe("upstream-error");
    expect(allFailedFetch).toHaveBeenCalledTimes(4);
    expect(allFailed.value.diagnostics).toContainEqual(
      expect.objectContaining({
        source: "coinbase", endpoint: cbBookEp("AUDD-USDC"), status: 429, retryAfterSec: 6, ok: false, success: false, errorClass: "http_error",
      }),
    );
    expect(sleepWithSignalMock.mock.calls.map(([ms]) => ms)).toEqual([4000, 4000]);
  });

  it("still falls back to /ticker when the post-429 /book retry returns a non-429 error", async () => {
    const fetchMock = mockFetch([
      { match: "/products/AUDD-USDC/book", outcomes: [cb429(undefined, "rate limited"), cb429(undefined, "rate limited"), { body: {}, status: 404 }] },
      { match: "/products/AUDD-USDC/ticker", body: { bid: "0.6600", ask: "0.6604", price: "0.6602", time: tradeTime } },
    ], { requireMatch: true });

    const outcome = await fetchCoinbasePrices(["AUDD"]);
    expect(outcome.kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(outcome.value.prices.get("AUDD")).toBeCloseTo(0.6602, 6);
    expect(outcome.value.clockBySymbol.get("AUDD")).toBe("trade");
    expect(sleepWithSignalMock.mock.calls.map(([ms]) => ms)).toEqual([5000, 3000, 1000]);
  });
});

describe("fetchKrakenPrices", () => {
  const depthPairs = ["AUDX", "AUSD", "BRL1", "EURC", "EURCV", "EUROP", "FIDD", "MXNB", "OUSD", "PAXG", "QCAD", "TGBP", "USAT", "USDC", "USDD", "USDE", "XAUT", "ZCHF"] as const;
  const nowSec = 1_800_000_000;
  const krakenDepthEp = "api.kraken.com/0/public/Depth";
  const krakenTickerEp = "api.kraken.com/0/public/Ticker";

  it("reads the eighteen clocked Kraken markets from /0/public/Depth?count=1 using the older top-of-book timestamp and preserves both-side timestamps", () =>
    withNowSec(nowSec, async () => {
      const requestedUrls: string[] = [];
      const customDepth: Record<string, [unknown[], unknown[]]> = {
        MXNBUSD: [[["0.05224", "573269", nowSec - 764]], [["0.05230", "62972", nowSec - 71]]],
        USDDUSD: [[["0.9960", "500", nowSec - 30]], [["1.0000", "85529", nowSec - 125_000]]],
        // Observed 2026-12-07: tight ~1 bp USDEUSD book with a 1,757s-old best bid beside a 71s-old ask.
        USDEUSD: [[["0.9999", "4000", nowSec - 1_757]], [["1.0000", "5030", nowSec - 71]]],
        TGBPUSD: [[["1.3018", "350", nowSec - 5]], [["1.3022", "768", nowSec - 45]]],
        EURCUSD: [[["1.0900", "100", nowSec + 2]], [["1.0902", "100", nowSec + 3]]],
        AUSDUSD: [[["0.99982000", "1054", nowSec - 48]], [["0.99999000", "59", nowSec - 108]]],
      };
      mockFetch([{
        match: (req) => { requestedUrls.push(req.url); return true; },
        respond: (req) => {
          const url = new URL(req.url);
          if (url.pathname === "/0/public/Ticker") {
            return Response.json({
              error: [],
              result: {
                USDTZUSD: { c: ["1.0002"] }, DAIUSD: { c: ["1.0000"] },
                EURCUSD: { a: ["1.1000"], b: ["1.1000"], c: ["1.1000"] }, BTCUSD: { c: ["65000"] },
              },
            });
          }
          const pair = url.searchParams.get("pair")!;
          expect(url.pathname).toBe("/0/public/Depth");
          expect(url.searchParams.get("count")).toBe("1");
          const [bids, asks] = customDepth[pair] ?? [[["1.0000", "100", nowSec - 20]], [["1.0002", "100", nowSec - 10]]];
          return Response.json(depthBook(pair, bids, asks));
        },
      }], { requireMatch: true });

      const outcome = await fetchKrakenPrices([...depthPairs, "USDT", "DAI"]);
      expect(outcome.kind).toBe("ok");
      expect(requestedUrls).toEqual([
        "https://api.kraken.com/0/public/Ticker?pair=DAIUSD,USDTUSD",
        ...depthPairs.map((s) => `https://api.kraken.com/0/public/Depth?pair=${s}USD&count=1`),
      ]);
      expect(sleepWithSignalMock).toHaveBeenCalledTimes(17);
      expect(sleepWithSignalMock.mock.calls.every(([ms]) => ms === 250)).toBe(true);

      expect(outcome.value.prices.get("USDT")).toBeCloseTo(1.0002, 4);
      expect(outcome.value.prices.get("DAI")).toBeCloseTo(1.0, 4);
      expect(outcome.value.prices.get("USDC")).toBeCloseTo(1.0001, 6);
      expect(outcome.value.observedAtBySymbol.get("USDC")).toBe(nowSec - 20);
      expect(outcome.value.quoteBasisBySymbol?.get("USDC")).toBe("bid-ask-midpoint");
      expect(outcome.value.prices.has("FIDD")).toBe(true);
      expect(outcome.value.prices.has("USAT")).toBe(true);
      expect(outcome.value.prices.has("BTC")).toBe(false);

      expect(outcome.value.prices.get("TGBP")).toBeCloseTo(1.302, 6);
      expect(outcome.value.observedAtBySymbol.get("TGBP")).toBe(nowSec - 45);
      expect(outcome.value.depthTimestampsBySymbol?.get("TGBP")).toEqual({
        bidObservedAt: nowSec - 5, askObservedAt: nowSec - 45, observedAt: nowSec - 45,
      });
      expect(outcome.value.depthTimestampsBySymbol?.get("USDE")).toEqual({
        bidObservedAt: nowSec - 1_757, askObservedAt: nowSec - 71, observedAt: nowSec - 1_757,
      });
      expect(outcome.value.rejectionReasonBySymbol?.get("USDE")).toBe("stale");
      expect(outcome.value.quoteBasisBySymbol?.get("TGBP")).toBe("bid-ask-midpoint");
      expect(outcome.value.prices.get("EURC")).toBeCloseTo(1.0901, 6);
      expect(outcome.value.observedAtBySymbol.get("EURC")).toBe(nowSec + 2);
      expect(outcome.value.observedAtBySymbol.get("EURCV")).toBe(nowSec - 20);
      expect(outcome.value.observedAtBySymbol.get("OUSD")).toBe(nowSec - 20);
      expect(outcome.value.prices.has("MXNB")).toBe(false);
      expect(outcome.value.prices.has("USDD")).toBe(false);
      expect(outcome.value.prices.has("USDE")).toBe(false);
      expect(outcome.value.prices.get("AUSD")).toBeCloseTo(0.999905, 8);
      expect(outcome.value.observedAtBySymbol.get("AUSD")).toBe(nowSec - 108);
      expect(outcome.value.diagnostics).toContainEqual(diag("kraken", krakenDepthEp, {
        status: 200, ok: true, success: true, candidateCount: 18, resolvedCount: 15, rejectionReasonCounts: { stale: 3 },
      }));
    }));

  it("isolates invalid-pair errors in batched /Ticker without dropping healthy markets", async () => {
    mockFetch([{
      match: "/0/public/Ticker",
      respond: (req) => {
        const pairs = (new URL(req.url).searchParams.get("pair") ?? "").split(",");
        if (pairs.includes("USDPTUSD")) {
          return Response.json({ error: ["EQuery:Unknown asset pair"], result: {} });
        }
        return Response.json({
          error: [],
          result: Object.fromEntries(pairs.map((p) => [p, { a: ["1.0001"], b: ["0.9999"], c: ["1.0000"] }])),
        });
      },
    }], { requireMatch: true });

    const outcome = await fetchKrakenPrices(["DAI", "USDPT", "USDT"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("DAI")).toBeCloseTo(1.0, 4);
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(1.0, 4);
    expect(outcome.value.prices.has("USDPT")).toBe(false);
    expect(outcome.value.rejectionReasonBySymbol?.get("USDPT")).toBe("missing");
  });

  it("enforces spread, crossed-book, skew, shape, and freshness guards on Kraken Depth without falling back to Ticker", () =>
    withNowSec(nowSec, async () => {
      const payloads: Record<string, unknown> = {
        AUDXUSD: depthBook("AUDXUSD", [["0.6500", "10", nowSec - 10]], [["0.6700", "10", nowSec - 10]]),
        BRL1USD: depthBook("BRL1USD", [["0.1700", "10", nowSec - 10]], [["0.1690", "10", nowSec - 10]]),
        EURCUSD: depthBook("EURCUSD", [["1.0900", "10", nowSec - 5]], [["1.0902", "10", nowSec + 6]]),
        EUROPUSD: depthBook("EUROPUSD", [["1.0900", "10", nowSec - 601]], [["1.0902", "10", nowSec - 5]]),
        MXNBUSD: depthBook("MXNBUSD", [["0.0520", "10", nowSec - 5]], []),
        PAXGUSD: depthBook("PAXGUSD", [["3600", "1", nowSec - 5]], [["3601", "1", "bad-ts"]]),
        QCADUSD: depthBook("WRONGKEY", [["0.7000", "10", nowSec - 5]], [["0.7002", "10", nowSec - 5]]),
      };
      const fetchSpy = mockFetch([{
        match: "/0/public/Depth",
        respond: (req) => Response.json(payloads[new URL(req.url).searchParams.get("pair")!]),
      }], { requireMatch: true });

      const outcome = await fetchKrakenPrices(["AUDX", "BRL1", "EURC", "EUROP", "MXNB", "PAXG", "QCAD"]);
      expect(outcome.kind).toBe("no-data");
      expect(outcome.value.prices.size).toBe(0);
      expect(outcome.value.observedAtBySymbol.size).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(7);
      expect(outcome.value.diagnostics).toEqual([diag("kraken", krakenDepthEp, {
        status: 200, ok: true, success: false, candidateCount: 7, resolvedCount: 0,
        rejectionReasonCounts: { "wide-spread": 2, "invalid-shape": 2, stale: 1, "missing-quote": 2 },
      })]);
    }));

  it("keeps healthy Kraken Depth quotes when one pair returns an API error and fails upstream-error when all fail", () =>
    withNowSec(nowSec, async () => {
      mockFetch([{
        match: "/0/public/Depth",
        respond: (req) => new URL(req.url).searchParams.get("pair") === "AUDXUSD"
          ? Response.json({ error: ["EGeneral:Temporary lockout"], result: {} })
          : Response.json(depthBook("QCADUSD", [["0.6960", "10", nowSec - 30]], [["0.6964", "10", nowSec - 20]])),
      }], { requireMatch: true });

      const partial = await fetchKrakenPrices(["AUDX", "QCAD"]);
      expect(partial.kind).toBe("ok");
      expect(partial.value.prices.has("AUDX")).toBe(false);
      expect(partial.value.prices.get("QCAD")).toBeCloseTo(0.6962, 6);
      expect(partial.value.observedAtBySymbol.get("QCAD")).toBe(nowSec - 30);
      expect(partial.value.diagnostics).toEqual([diag("kraken", krakenDepthEp, {
        status: 200, ok: false, success: true, candidateCount: 2, resolvedCount: 1,
        rejectionReasonCounts: { "upstream-error": 1 }, errorClass: "api_error",
      })]);

      mockFetch([{ match: "/0/public/Depth", body: { error: ["EGeneral:Temporary lockout"], result: {} } }], { requireMatch: true });
      const allFailed = await fetchKrakenPrices(["AUDX"]);
      expect(allFailed.kind).toBe("upstream-error");
      expect(allFailed).toMatchObject({ reason: "EGeneral:Temporary lockout" });
    }));

  it("rejects a wide two-sided book without falling back to its last trade", async () => {
    mockFetch([{
      match: matchAll,
      body: {
        error: [],
        result: {
          USD1USD: { a: ["0.99950000"], b: ["0.95600000"], c: ["0.99950000"] },
          DAIUSD: { a: ["0.99970000"], b: ["0.99960000"], c: ["0.99970000"] },
        },
      },
    }]);
    const outcome = await fetchKrakenPrices(["USD1", "DAI"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.has("USD1")).toBe(false);
    expect(outcome.value.rejectionReasonBySymbol?.get("USD1")).toBe("wide-spread");
    expect(outcome.value.prices.get("DAI")).toBeCloseTo(0.99965, 8);
    expect(outcome.value.diagnostics).toEqual([diag("kraken", krakenTickerEp, {
      status: 200, ok: true, success: true, rejectionReasonCounts: { "wide-spread": 1 },
    })]);
  });

  it("rejects a crossed book (ask below bid) like a wide one", async () => {
    mockFetch([{
      match: matchAll,
      body: { error: [], result: { DAIUSD: { a: ["0.99000000"], b: ["1.01000000"], c: ["1.00000000"] } } },
    }]);
    const outcome = await fetchKrakenPrices(["DAI"]);
    expect(outcome.value.prices.has("DAI")).toBe(false);
    expect(outcome.value.diagnostics[0]?.rejectionReasonCounts).toEqual({ "wide-spread": 1 });
  });

  it("keeps the last-trade fallback when only one book side is present", async () => {
    mockFetch([{
      match: matchAll,
      body: {
        error: [],
        result: {
          DAIUSD: { a: ["1.00010000"], c: ["0.99990000"] },
          USDTUSD: { b: ["0.99970000"], c: ["0.99980000"] },
        },
      },
    }]);
    const outcome = await fetchKrakenPrices(["DAI", "USDT"]);
    expect(outcome.kind).toBe("ok");
    expect(outcome.value.prices.get("DAI")).toBeCloseTo(0.9999, 8);
    expect(outcome.value.prices.get("USDT")).toBeCloseTo(0.9998, 8);
    expect(outcome.value.diagnostics).toEqual([]);
  });

  it("requests the 2026-10-30 reviewed Kraken books on Ticker (USD) and Depth (clocked FX)", () =>
    withNowSec(nowSec, async () => {
      const requestedUrls: string[] = [];
      const depthByPair: Record<string, { bids: [string, string, number][]; asks: [string, string, number][] }> = {
        AUDXUSD: { asks: [["0.70372000", "107413", nowSec - 15]], bids: [["0.70318000", "15000", nowSec - 25]] },
        BRL1USD: { asks: [["0.18285000", "8656", nowSec - 20]], bids: [["0.18241000", "2787", nowSec - 10]] },
        EUROPUSD: { asks: [["1.11580000", "13974", nowSec - 30]], bids: [["1.11450000", "1000", nowSec - 30]] },
        QCADUSD: { asks: [["0.71510000", "69954", nowSec - 40]], bids: [["0.71440000", "69964", nowSec - 50]] },
        ZCHFUSD: { asks: [["1.21152000", "4116", nowSec - 5]], bids: [["1.20987000", "417", nowSec - 60]] },
      };
      mockFetch([{
        match: (req) => { requestedUrls.push(req.url); return true; },
        respond: (req) => {
          const url = new URL(req.url);
          if (url.pathname === "/0/public/Ticker") {
            return Response.json({
              error: [],
              result: {
                CASHUSD: { a: ["1.00000000", "101"], b: ["0.99970000", "101"], c: ["1.00070000", "1900.92179"] },
                USDGOUSD: { a: ["1.00001000", "41158"], b: ["0.99993000", "15239"], c: ["0.99993000", "344.90729"] },
                USDPTUSD: { a: ["1.00044000", "100000"], b: ["0.99955000", "100000"], c: ["1.00044000", "247.41593"] },
                USDSMUSD: { a: ["1.00050000", "24985"], b: ["0.99950000", "23177"], c: ["0.99950000", "6.03650"] },
                USDSUIUSD: { a: ["1.00039000", "9974"], b: ["1.00020000", "12813"], c: ["1.00014000", "9973.75794"] },
              },
            });
          }
          const pair = url.searchParams.get("pair")!;
          return Response.json({ error: [], result: { [pair]: depthByPair[pair] } });
        },
      }], { requireMatch: true });

      const symbols = ["CASH", "USDGO", "ZCHF", "USDSM", "USDSUI", "USDPT", "EUROP", "QCAD", "AUDX", "BRL1"];
      const outcome = await fetchKrakenPrices(symbols);
      for (const symbol of symbols) expect(KRAKEN_KNOWN_SYMBOLS).toContain(symbol);
      expect(requestedUrls).toEqual([
        "https://api.kraken.com/0/public/Ticker?pair=CASHUSD,USDGOUSD,USDPTUSD,USDSMUSD,USDSUIUSD",
        ...["AUDX", "BRL1", "EUROP", "QCAD", "ZCHF"].map((s) => `https://api.kraken.com/0/public/Depth?pair=${s}USD&count=1`),
      ]);
      expect(outcome.kind).toBe("ok");
      for (const [s, p, ts] of [
        ["CASH", 0.99985, undefined], ["USDGO", 0.99997, undefined], ["USDPT", 0.999995, undefined],
        ["USDSM", 1.0, undefined], ["USDSUI", 1.000295, undefined],
        ["AUDX", 0.70345, nowSec - 25], ["BRL1", 0.18263, nowSec - 20], ["EUROP", 1.11515, nowSec - 30],
        ["QCAD", 0.71475, nowSec - 50], ["ZCHF", 1.210695, nowSec - 60],
      ] as const) {
        expect(outcome.value.prices.get(s)).toBeCloseTo(p, 8);
        expect(outcome.value.observedAtBySymbol.get(s)).toBe(ts);
      }
      expect(outcome.value.prices.size).toBe(10);
    }));

  it("requests the 2026-12-07 reviewed Kraken USD books (RLUSD, USDG) on batched Ticker with local-fetch clocks", () =>
    withNowSec(nowSec, async () => {
      const requestedUrls: string[] = [];
      mockFetch([{
        match: (req) => { requestedUrls.push(req.url); return true; },
        respond: () => Response.json({
          error: [],
          result: {
            RLUSDUSD: { a: ["0.999990000", "114"], b: ["0.999920000", "2186"], c: ["0.999930000", "2.00000"] },
            USDGUSD: { a: ["1.00000000", "532547"], b: ["0.99990000", "554036"], c: ["1.00000000", "5.00000"] },
          },
        }),
      }], { requireMatch: true });

      const outcome = await fetchKrakenPrices(["USDG", "RLUSD"]);
      expect(requestedUrls).toEqual(["https://api.kraken.com/0/public/Ticker?pair=RLUSDUSD,USDGUSD"]);
      expect(outcome.kind).toBe("ok");
      for (const [symbol, price] of [["RLUSD", 0.999955], ["USDG", 0.99995]] as const) {
        expect(outcome.value.prices.get(symbol)).toBeCloseTo(price, 8);
        expect(outcome.value.quoteBasisBySymbol?.get(symbol)).toBe("bid-ask-midpoint");
        expect(outcome.value.observedAtBySymbol.has(symbol)).toBe(false);
      }
      expect(outcome.value.prices.size).toBe(2);
    }));

  it("returns upstream-error outcome when Kraken returns an API error", async () => {
    mockFetch([{ match: matchAll, body: { error: ["EGeneral:Temporary lockout"], result: {} } }]);
    const outcome = await fetchKrakenPrices(["USDT"]);
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(outcome).toMatchObject({ reason: "EGeneral:Temporary lockout" });
  });

  it("returns upstream-error when the fetch throws", async () => {
    mockFetch([{ match: matchAll, outcomes: [new Error("network down")] }]);
    expect((await fetchKrakenPrices(["USDT"])).kind).toBe("upstream-error");
  });
});

describe("fetchBitstampPrices", () => {
  it("returns ok outcome parsing tracked stablecoin/USD pairs and EURCV/EUR via Bitstamp EUR/USD", () =>
    withNowSec(BITSTAMP_NOW_SEC, async () => {
      mockFetch([{
        match: matchAll,
        body: [
          bitstampRow("USDT/USD", "1.0001"),
          bitstampRow("USDC/USD", "0.9999"),
          bitstampRow("PAXG/USD", "3613.50", { bid: "3613.00", ask: "3614.00", volume: "1.6" }),
          bitstampRow("EUR/USD", "1.0700", { bid: "1.0699", ask: "1.0701", timestamp: String(BITSTAMP_NOW_SEC - 25) }),
          bitstampRow("EURCV/EUR", "0.9997", { bid: "0.9996", ask: "0.9998", volume: "5000.00", timestamp: String(BITSTAMP_NOW_SEC - 10) }),
          bitstampRow("BTC/USD", "65000"),
          bitstampRow("DAI/USD", "1"),
        ],
      }]);
      const outcome = await fetchBitstampPrices();
      expect(outcome.kind).toBe("ok");
      expect(outcome.value.prices.get("USDT")).toBeCloseTo(1.0001, 4);
      expect(outcome.value.prices.get("USDC")).toBeCloseTo(0.9999, 4);
      expect(outcome.value.prices.get("PAXG")).toBeCloseTo(3613.5, 4);
      expect(outcome.value.prices.get("EURCV")).toBeCloseTo(0.9997 * 1.07, 6);
      expect(outcome.value.observedAtBySymbol.get("EURCV")).toBe(BITSTAMP_NOW_SEC - 25);
      expect(outcome.value.prices.has("BTC")).toBe(false);
      expect(outcome.value.prices.has("DAI")).toBe(false);
    }));

  it("enforces mandatory two-sided bid/ask, positive volume, and CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC (5s) without falling back to last", () =>
    withNowSec(BITSTAMP_NOW_SEC, async () => {
      mockFetch([{
        match: matchAll,
        body: [
          // Zero volume dead book -> rejected
          bitstampRow("USDT/USD", "1.0001", { volume: "0.00", bid: "1.0000", ask: "1.0002" }),
          // Missing bid/ask -> never fall back to last
          bitstampRow("PAXG/USD", "3613.50", { bid: "0.00", ask: "0.00", volume: "1.5" }),
          // Future-skewed by +6s (> 5s limit) -> rejected
          bitstampRow("EURCV/EUR", "0.9997", { timestamp: String(BITSTAMP_NOW_SEC + 6) }),
          // Valid with +2s skew (<= 5s limit) -> accepted
          bitstampRow("USDC/USD", "0.9999", { bid: "0.9998", ask: "1.0000", timestamp: String(BITSTAMP_NOW_SEC + 2) }),
        ],
      }]);
      const outcome = await fetchBitstampPrices();
      expect(outcome.kind).toBe("ok");
      expect(outcome.value.prices.has("USDT")).toBe(false);
      expect(outcome.value.prices.has("PAXG")).toBe(false);
      expect(outcome.value.prices.has("EURCV")).toBe(false);
      expect(outcome.value.prices.get("USDC")).toBeCloseTo(0.9999, 6);
      expect(outcome.value.observedAtBySymbol.get("USDC")).toBe(BITSTAMP_NOW_SEC + 2);
      expect(outcome.value.rejectionReasonBySymbol?.get("USDT")).toBe("missing-liquidity");
      expect(outcome.value.rejectionReasonBySymbol?.get("PAXG")).toBe("missing");
      expect(outcome.value.rejectionReasonBySymbol?.get("EURCV")).toBe("invalid-shape");
    }));

  it("rejects a wide two-sided book without falling back to its last trade", () =>
    withNowSec(BITSTAMP_NOW_SEC, async () => {
      mockFetch([{
        match: matchAll,
        body: [
          bitstampRow("USDT/USD", "1.0001", { bid: "0.9600", ask: "1.0400" }),
          bitstampRow("USDC/USD", "0.99968", { bid: "0.99965", ask: "0.99971" }),
        ],
      }]);
      const outcome = await fetchBitstampPrices();
      expect(outcome.kind).toBe("ok");
      expect(outcome.value.prices.has("USDT")).toBe(false);
      expect(outcome.value.observedAtBySymbol.has("USDT")).toBe(false);
      expect(outcome.value.prices.get("USDC")).toBeCloseTo(0.99968, 5);
      expect(outcome.value.diagnostics).toEqual([diag("bitstamp", "www.bitstamp.net/api/v2/ticker/", {
        status: 200, ok: true, success: true, rejectionReasonCounts: { "wide-spread": 1 },
      })]);
    }));

  it("returns no-data outcome when response has no tracked pairs", () =>
    withNowSec(BITSTAMP_NOW_SEC, async () => {
      mockFetch([{ match: matchAll, body: [bitstampRow("BTC/USD", "65000")] }]);
      expect((await fetchBitstampPrices()).kind).toBe("no-data");
    }));
});


describe("provider HTTP failures", () => {
  it.each([
    ["Coinbase", () => fetchCoinbasePrices(["USDT"]), 404, 2],
    ["Kraken", () => fetchKrakenPrices(["USDT"]), 503, 2],
    ["Bitstamp", () => fetchBitstampPrices(), 500, 2],
  ] as const)("%s cancels failed responses and returns upstream-error", async (_venue, read, status, attempts) => {
    const cancel = vi.fn(async () => undefined);
    mockFetch([{
      match: () => true,
      outcomes: Array.from({ length: attempts }, () => ({
        response: new Response(new ReadableStream({ cancel }), { status }),
      })),
    }]);
    const outcome = await read();
    expect(outcome.kind).toBe("upstream-error");
    expect(outcome.value.prices.size).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(attempts);
  });
});

describe("exchange symbol allowlists", () => {
  const trackedSymbols = new Set(ACTIVE_STABLECOINS.map((stablecoin) => stablecoin.symbol.toUpperCase()));
  const allKnownSymbols = [
    ...new Set([
      ...BINANCE_KNOWN_SYMBOLS,
      ...KRAKEN_KNOWN_SYMBOLS,
      ...BITSTAMP_KNOWN_SYMBOLS,
      ...COINBASE_KNOWN_SYMBOLS,
    ]),
  ].sort();

  it.each([
    ["Binance", BINANCE_KNOWN_SYMBOLS],
    ["Kraken", KRAKEN_KNOWN_SYMBOLS],
    ["Bitstamp", BITSTAMP_KNOWN_SYMBOLS],
    ["Coinbase", COINBASE_KNOWN_SYMBOLS],
  ] as const)("keeps %s symbols uppercase, unique, and active", (_venue, symbols) => {
    expect(new Set(symbols).size).toBe(symbols.length);
    for (const symbol of symbols) {
      expect(symbol).toBe(symbol.toUpperCase());
      expect(trackedSymbols.has(symbol)).toBe(true);
    }
  });

  it("maps every curated CEX symbol to one tracked owner or an explicit active stablecoinId", () => {
    const scopedByVenue = [
      ["Binance", BINANCE_MARKETS],
      ["Bitstamp", BITSTAMP_MARKETS],
      ["Kraken", KRAKEN_MARKETS],
      ["Coinbase", COINBASE_PRODUCTS],
    ] as const;
    for (const [venue, rows] of scopedByVenue) {
      for (const row of rows.filter((r) => r.stablecoinId != null)) {
        const owner = ACTIVE_STABLECOINS.find((s) => s.id === row.stablecoinId);
        expect(owner?.symbol.toUpperCase(), `${venue} ${row.symbol} scoped id ${row.stablecoinId}`).toBe(row.symbol);
      }
    }
    for (const symbol of allKnownSymbols) {
      const matchingIds = TRACKED_STABLECOINS.filter((s) => s.symbol.toUpperCase() === symbol).map((s) => s.id);
      if (matchingIds.length === 1) continue;
      for (const [venue, rows] of scopedByVenue) {
        for (const row of rows.filter((r) => r.symbol === symbol)) {
          expect(row.stablecoinId, `${venue} ${symbol} must scope to an active stablecoinId`).toBeDefined();
        }
      }
    }
  });
});
