import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collapsePricesToDailyTimestamps, fetchCgPriceHistoryHourly, fetchMarketBackfillPriceSeries, isAdmittedHistoricalNativeQuote, screenDailyPriceOutliers } from "../historical-market-prices";
import { RATE_LIMITS } from "../rate-limit";
import { USER_AGENT } from "../constants";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), log: vi.fn() }));
vi.mock("../fetch-retry", () => ({ fetchJsonWithRetry: mocks.fetch }));
vi.mock("../structured-log", () => ({ logWorkerEvent: vi.fn(), logWorkerEventArgs: mocks.log }));

const DAY = 86_400;
const EPOCH = 1_517_270_400; // 2018-01-30T00:00:00Z
const NOW = EPOCH + 180 * DAY;
const BASE = "https://api.coingecko.com/api/v3/coins/test-coin/market_chart";
const chart = (prices: number[][]) => ({ body: { prices } });
const cg = (timestamp: number, price: number) => ({ timestamp, price, source: "coingecko" as const, sourceFamily: "coingecko" });
const dl = (timestamp: number, price: number) => ({ timestamp, price, source: "defillama" as const, sourceFamily: "coingecko" });
const rangeUrl = (from: number, to: number, currency = "usd") =>
  `${BASE}/range?vs_currency=${currency}&from=${from}&to=${to}&precision=full`;
const daily = (range?: { startSec?: number; endSec?: number }, signal?: AbortSignal) =>
  fetchMarketBackfillPriceSeries({ id: "test-coin", flags: { pegCurrency: "EUR" } }, "test-coin", {
    granularity: "daily", range, quote: { useNativePegQuote: true }, signal,
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  mocks.fetch.mockReset();
  mocks.log.mockReset();
});
afterEach(() => vi.useRealTimers());

async function finish<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

describe("screenDailyPriceOutliers", () => {
  const day = (offset: number, price: number) => ({ timestamp: NOW + offset * DAY, price });

  it("withholds a one-day 10^-6 scaling defect instead of publishing it", () => {
    const prices = [day(-2, 0.787), day(-1, 0.787), day(0, 8.302818387614223e-7), day(1, 0.789), day(2, 0.789)];
    expect(screenDailyPriceOutliers(prices)).toEqual({
      prices: [prices[0], prices[1], prices[3], prices[4]],
      removed: [prices[2]],
    });
  });

  it("withholds a two-day thin-venue excursion that the surrounding week does not corroborate", () => {
    const prices = [
      day(-3, 0.169), day(-2, 0.169), day(-1, 0.1692),
      day(0, 0.0795), day(1, 0.077), day(2, 0.1727), day(3, 0.173), day(4, 0.1727),
    ];
    const result = screenDailyPriceOutliers(prices);
    expect(result.removed).toEqual([prices[3], prices[4]]);
    expect(result.prices).toEqual([prices[0], prices[1], prices[2], prices[5], prices[6], prices[7]]);
  });

  it("keeps gradual moves, short series, and points with fewer than two neighbours", () => {
    const gradual = [day(0, 0.9), day(1, 1.0), day(2, 1.1), day(3, 1.2)];
    expect(screenDailyPriceOutliers(gradual)).toEqual({ prices: gradual, removed: [] });
    const short = [day(0, 1), day(1, 5)];
    expect(screenDailyPriceOutliers(short)).toEqual({ prices: short, removed: [] });
  });
});

describe("historical CoinGecko prices-only transport parity", () => {
  it.each([undefined, { startSec: EPOCH, endSec: NOW }])("retains the daily URL and unpaced positive-price decoding (%j)", async (range) => {
    mocks.fetch.mockResolvedValue(chart([[NOW * 1000 + 999, 1], [NOW * 1000, 2], [NOW * 1000, 0], [NOW * 1000, -1]]));
    expect((await daily(range)).prices).toEqual([{ ...cg(NOW, 2), source: "coingecko-native", nativeQuote: { currency: "EUR", derivation: { kind: "conversion", lineage: {} } } }]);
    expect(mocks.fetch.mock.calls).toEqual([[
      range ? rangeUrl(EPOCH, NOW, "eur") : `${BASE}?vs_currency=eur&days=max`,
      { headers: { "User-Agent": USER_AGENT }, signal: undefined }, 2, { timeoutMs: 30_000 },
    ]]);
    expect(Date.now()).toBe(NOW * 1000);
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("preserves the pre-epoch request, 89-day chunks, pacing, key and last-write overlap replacement", async () => {
    const times: number[] = [];
    const responses = [chart([[(EPOCH - 1) * 1000, 1], [EPOCH * 1000, 1]]),
      chart([[EPOCH * 1000, 2], [(EPOCH + 89 * DAY) * 1000, 3]]),
      chart([[(EPOCH + 89 * DAY) * 1000, 4], [(EPOCH + 89 * DAY + 1) * 1000, 5]])];
    mocks.fetch.mockImplementation(() => { times.push(Date.now()); return Promise.resolve(responses.shift()); });
    const signal = new AbortController().signal;
    expect(await finish(fetchCgPriceHistoryHourly("test-coin", {
      startSec: EPOCH - DAY, endSec: EPOCH + 89 * DAY + 1,
    }, "eur", "test-key", signal))).toEqual([
      { timestamp: EPOCH - 1, price: 1 }, { timestamp: EPOCH, price: 2 },
      { timestamp: EPOCH + 89 * DAY, price: 4 }, { timestamp: EPOCH + 89 * DAY + 1, price: 5 },
    ]);
    expect(mocks.fetch.mock.calls).toEqual([
      [EPOCH - DAY, EPOCH], [EPOCH, EPOCH + 89 * DAY], [EPOCH + 89 * DAY, EPOCH + 89 * DAY + 1],
    ].map(([from, to]) => [rangeUrl(from, to, "eur").replace("api.coingecko", "pro-api.coingecko"),
      { headers: { "User-Agent": USER_AGENT, "x-cg-pro-api-key": "test-key" }, signal }, 2, { timeoutMs: 30_000 }]));
    expect(times).toEqual([1, 2, 3].map((n) => NOW * 1000 + n * RATE_LIMITS.COINGECKO_BACKFILL_MS));
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("keeps later chunks after transport and parse failures without daily fallback", async () => {
    const error = new Error("transport");
    mocks.fetch.mockRejectedValueOnce(error).mockResolvedValueOnce({ body: { prices: "invalid" } })
      .mockResolvedValueOnce(chart([[NOW * 1000, 0.9]]));
    expect(await finish(fetchCgPriceHistoryHourly("test-coin", { startSec: EPOCH, endSec: NOW })))
      .toEqual([{ timestamp: NOW, price: 0.9 }]);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      rangeUrl(EPOCH, EPOCH + 89 * DAY), rangeUrl(EPOCH + 89 * DAY, EPOCH + 178 * DAY),
      rangeUrl(EPOCH + 178 * DAY, NOW),
    ]);
    expect(mocks.log.mock.calls).toEqual([["api", "error",
      `[backfill-pricing] CG hourly chunk failed for test-coin/usd (${EPOCH}-${EPOCH + 89 * DAY}):`, error]]);
  });

  it("withholds a non-positive hourly range without querying CoinGecko", async () => {
    expect(await fetchCgPriceHistoryHourly("test-coin", { startSec: NOW, endSec: NOW })).toEqual([]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("keeps the hourly chunk pass after a failed pre-epoch phase-one request", async () => {
    const error = new Error("phase one unavailable");
    mocks.fetch.mockRejectedValueOnce(error).mockResolvedValueOnce(chart([[EPOCH * 1000, 2]]));
    expect(await finish(fetchCgPriceHistoryHourly("test-coin", {
      startSec: EPOCH - DAY, endSec: EPOCH + 1,
    }))).toEqual([{ timestamp: EPOCH, price: 2 }]);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      rangeUrl(EPOCH - DAY, EPOCH), rangeUrl(EPOCH, EPOCH + 1),
    ]);
    expect(mocks.log.mock.calls).toEqual([["api", "error",
      "[backfill-pricing] CG hourly phase-1 failed for test-coin:", error]]);
  });

  it("falls back to an unpaced daily request only when every hourly point is absent", async () => {
    const times: number[] = [];
    const responses = [null, chart([]), chart([[NOW * 1000, 1]])];
    mocks.fetch.mockImplementation(() => { times.push(Date.now()); return Promise.resolve(responses.shift()); });
    const end = EPOCH + 90 * DAY;
    expect(await finish(fetchCgPriceHistoryHourly("test-coin", { startSec: EPOCH, endSec: end })))
      .toEqual([{ timestamp: NOW, price: 1 }]);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      rangeUrl(EPOCH, EPOCH + 89 * DAY), rangeUrl(EPOCH + 89 * DAY, end), rangeUrl(EPOCH, end),
    ]);
    expect(times).toEqual([1, 2, 2].map((n) => NOW * 1000 + n * RATE_LIMITS.COINGECKO_BACKFILL_MS));
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it.each(["absent", "parse", "transport"])("retains the daily %s failure log distinction", async (kind) => {
    const error = new Error("transport");
    if (kind === "transport") mocks.fetch.mockRejectedValue(error);
    else mocks.fetch.mockResolvedValue(kind === "parse" ? { body: { prices: "invalid" } } : null);
    expect((await daily()).prices).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.log.mock.calls).toEqual(kind === "absent" ? [] : [["api", kind === "parse" ? "warn" : "error",
      kind === "parse" ? "[backfill-pricing] CG market chart validation failed:"
        : "[backfill-pricing] Failed to fetch CG daily price history for test-coin/eur:",
      kind === "parse" ? expect.any(String) : error]]);
  });

  it("reports DefiLlama fallback exhaustion after an empty CoinGecko series", async () => {
    const error = new Error("defillama unavailable");
    mocks.fetch.mockResolvedValueOnce(chart([])).mockRejectedValue(error);
    const result = await fetchMarketBackfillPriceSeries(
      { id: "test-coin", flags: { pegCurrency: "USD" } },
      "test-coin",
      { granularity: "daily" },
    );
    expect(result.prices).toBeNull();
    expect(result.diagnostics).toMatchObject({
      sourcesUsed: [],
      mergeReasons: ["coingecko-empty"],
      perSourceStats: [
        { source: "coingecko", points: 0 },
        { source: "defillama", points: 0 },
      ],
      finalPointCount: 0,
    });
    expect(mocks.log.mock.calls).toEqual([
      ["api", "error", "[backfill-pricing] DL fallback failed for coingecko:test-coin:", error],
      ["api", "error", "[backfill-pricing] DL fallback failed for coingecko:test-coin:", error],
    ]);
  });

  it("merges DefiLlama fallback history into an empty CoinGecko series", async () => {
    const dlPrices = [{ timestamp: NOW - DAY, price: 1.0001 }, { timestamp: NOW, price: 0.9999 }];
    mocks.fetch.mockResolvedValueOnce(chart([])).mockResolvedValue({
      response: { ok: true },
      body: { coins: { "coingecko:test-coin": { prices: dlPrices } } },
    });
    const result = await fetchMarketBackfillPriceSeries(
      { id: "test-coin", flags: { pegCurrency: "USD" } },
      "test-coin",
      { granularity: "daily" },
    );
    expect(result.prices).toEqual(dlPrices.map((p) => dl(p.timestamp, p.price)));
    expect(result.diagnostics).toMatchObject({
      sourcesUsed: ["defillama"],
      mergeReasons: ["coingecko-empty"],
      perSourceStats: [
        { source: "coingecko", points: 0 },
        { source: "defillama", points: 2, startTimestamp: NOW - DAY, endTimestamp: NOW },
      ],
      finalPointCount: 2,
    });
  });

  it.each(["sleep", "request"])("propagates cancellation during %s without logs or fallback", async (phase) => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    if (phase === "request") mocks.fetch.mockImplementation(() => { controller.abort(reason); throw reason; });
    const promise = fetchCgPriceHistoryHourly("test-coin", { startSec: EPOCH, endSec: EPOCH + DAY }, "usd", null, controller.signal);
    const assertion = expect(promise).rejects.toBe(reason);
    if (phase === "sleep") controller.abort(reason);
    await vi.runAllTimersAsync();
    await assertion;
    expect(mocks.fetch).toHaveBeenCalledTimes(phase === "sleep" ? 0 : 1);
    expect(mocks.log).not.toHaveBeenCalled();
  });
});

const jsonResult = (body: unknown) => ({ response: { ok: true }, body });
function nativeQuoteOptions(granularity: "hourly" | "daily", pegCurrency: string) {
  return {
    granularity,
    range: { startSec: 1_700_000_000, endSec: 1_700_000_720 },
    quote: { pegCurrency, useNativePegQuote: true },
  };
}

const makeMeta = (overrides: Partial<Parameters<typeof fetchMarketBackfillPriceSeries>[0]> = {}) =>
  ({ id: "eurc-circle", flags: { pegCurrency: "EUR" as const }, ...overrides });

describe("fetchMarketBackfillPriceSeries", () => {
  const fetchWithRetryMock = mocks.fetch;
  beforeEach(() => vi.useRealTimers());

  it("falls back from empty USD CoinGecko history to DefiLlama", async () => {
    fetchWithRetryMock
      .mockResolvedValueOnce(jsonResult({ prices: [] }))
      .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [
        { timestamp: 1_700_000_000, price: 0.99 },
        { timestamp: 1_700_086_400, price: null },
      ] } } }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", range: { startSec: 1_700_000_000, endSec: 1_700_086_400 },
    });
    expect(result.prices).toEqual([dl(1_700_000_000, 0.99)]);
    expect(result.diagnostics).toMatchObject({
      quoteMode: "usd", quoteCurrency: "usd", sourcesUsed: ["defillama"],
      mergeReasons: ["coingecko-empty"], finalPointCount: 1,
      perSourceStats: [
        { source: "coingecko", points: 0, startTimestamp: null, endTimestamp: null },
        { source: "defillama", points: 1, startTimestamp: 1_700_000_000, endTimestamp: 1_700_000_000 },
      ],
    });
  });

  it("merges stale sparse USD history with DefiLlama precedence and sorted unique timestamps", async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000;
    const old = now - 50 * 86_400;
    const recent = now - 15 * 86_400;
    vi.setSystemTime(now * 1000);
    fetchWithRetryMock
      .mockResolvedValueOnce(jsonResult({ prices: [[recent * 1000, 0.97], [old * 1000, 0.99]] }))
      .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [
        { timestamp: now, price: 1 }, { timestamp: recent, price: 0.98 },
        { timestamp: now, price: 1.001 },
      ] } } }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", range: { startSec: old, endSec: now },
    });
    expect(result.prices).toEqual([cg(old, 0.99), cg(recent, 0.97), dl(now, 1.001)]);
    expect(result.diagnostics).toMatchObject({
      sourcesUsed: ["defillama", "coingecko"],
      mergeReasons: ["coingecko-tail-stale", "coingecko-recent-sparse", "coingecko-span-sparse"],
      finalPointCount: 3,
      perSourceStats: [
        { source: "coingecko", points: 2, startTimestamp: old, endTimestamp: recent },
        { source: "defillama", points: 2, startTimestamp: recent, endTimestamp: now },
      ],
    });
  });

  it("preserves CoinGecko midnight points over DefiLlama mirrors and pages >800-day bounded DefiLlama fallbacks", async () => {
    const start = 1_704_067_200;
    const end = start + 900 * DAY;
    fetchWithRetryMock
      .mockResolvedValueOnce(jsonResult({ prices: [[start * 1000, 1]] }))
      .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [{ timestamp: start, price: 0.99 }] } } }))
      .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [{ timestamp: end, price: 1.01 }] } } }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", range: { startSec: start, endSec: end },
    });
    expect(result.prices).toEqual([cg(start, 1), dl(end, 1.01)]);
    expect(result.diagnostics.sourcesUsed).toEqual(["defillama", "coingecko"]);
    expect(fetchWithRetryMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
      `https://coins.llama.fi/chart/coingecko:tether?start=${start}&span=800&period=1d`,
      `https://coins.llama.fi/chart/coingecko:tether?start=${start + 799 * DAY}&span=102&period=1d`,
    ]);
  });

  it("excludes above-limit prices at both inclusive policy endpoints but retains the exact maximum", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_534_000_001_000);
    fetchWithRetryMock.mockResolvedValue(jsonResult({ coins: {} }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", range: { startSec: 1_530_999_999, endSec: 1_534_000_001 },
      seedCoinGeckoPrices: [
        { timestamp: 1_530_999_999, price: 1.021 },
        { timestamp: 1_531_000_000, price: 1.021 },
        { timestamp: 1_531_000_001, price: 1.02 },
        { timestamp: 1_533_999_999, price: 1.019 },
        { timestamp: 1_534_000_000, price: 1.021 },
        { timestamp: 1_534_000_001, price: 1.021 },
      ],
    });
    expect(result.prices).toEqual([cg(1_530_999_999, 1.021), cg(1_531_000_001, 1.02), cg(1_533_999_999, 1.019), cg(1_534_000_001, 1.021)]);
    expect(result.diagnostics.policyAdjustments).toEqual([
      { source: "coingecko", adjustment: "above-peg-clamp", removedPoints: 2 },
    ]);
  });

  it("applies the above-peg policy to merged DefiLlama history inside a bounded replay window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_534_000_001_000);
    fetchWithRetryMock.mockResolvedValue(jsonResult({ coins: { "coingecko:tether": { prices: [
      { timestamp: 1_531_517_487, price: 1.0732 },
      { timestamp: 1_533_999_999, price: 1.01 },
    ] } } }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", range: { startSec: 1_530_999_999, endSec: 1_534_000_001 },
      seedCoinGeckoPrices: [
        { timestamp: 1_531_000_000, price: 1.021 },
        { timestamp: 1_532_000_000, price: 1.002 },
      ],
    });
    expect(result.prices).toEqual([cg(1_532_000_000, 1.002), dl(1_533_999_999, 1.01)]);
    expect(result.diagnostics.policyAdjustments).toEqual([
      { source: "coingecko", adjustment: "above-peg-clamp", removedPoints: 1 },
      { source: "defillama", adjustment: "above-peg-clamp", removedPoints: 1 },
    ]);
    expect(result.diagnostics.perSourceStats).toEqual([
      { source: "coingecko", points: 1, startTimestamp: 1_532_000_000, endTimestamp: 1_532_000_000 },
      { source: "defillama", points: 1, startTimestamp: 1_533_999_999, endTimestamp: 1_533_999_999 },
    ]);
  });

  it("rejects cancellation during hourly pacing without returning empty history or calling a provider", async () => {
    const controller = new AbortController();
    const pending = fetchMarketBackfillPriceSeries(makeMeta(), "euro-coin", {
      granularity: "hourly", range: { startSec: 1_700_000_000, endSec: 1_700_000_720 },
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  it("prefers CoinGecko native-peg history, skips DefiLlama in native mode, keeps AxCNH on USD, and forwards API key", async () => {
    vi.useFakeTimers();
    fetchWithRetryMock.mockResolvedValueOnce(jsonResult({ prices: [[1_700_000_000_000, 1.001], [1_700_000_360_000, 0.999]] }));
    const eur = await finish(fetchMarketBackfillPriceSeries(makeMeta(), "euro-coin", nativeQuoteOptions("hourly", "EUR")));
    expect(fetchWithRetryMock.mock.calls[0]?.[0]).toContain("vs_currency=eur");
    expect(eur.prices).toEqual([
      { ...cg(1_700_000_000, 1.001), source: "coingecko-native", nativeQuote: { currency: "EUR", derivation: { kind: "conversion", lineage: {} } } },
      { ...cg(1_700_000_360, 0.999), source: "coingecko-native", nativeQuote: { currency: "EUR", derivation: { kind: "conversion", lineage: {} } } },
    ]);
    expect(eur.diagnostics).toMatchObject({ quoteMode: "native-peg", quoteCurrency: "eur", sourcesUsed: ["coingecko-native"], finalPointCount: 2, perSourceStats: [{ source: "coingecko-native" }] });

    fetchWithRetryMock.mockReset().mockResolvedValueOnce(jsonResult({ prices: [] }));
    const emptyEur = await finish(fetchMarketBackfillPriceSeries(makeMeta(), "euro-coin", nativeQuoteOptions("hourly", "EUR")));
    expect([fetchWithRetryMock.mock.calls.length, emptyEur.prices, emptyEur.diagnostics.perSourceStats.length]).toEqual([2, null, 1]);
    expect(emptyEur.diagnostics).toMatchObject({ quoteMode: "native-peg", quoteCurrency: "eur", sourcesUsed: [], mergeReasons: [], finalPointCount: 0 });

    fetchWithRetryMock.mockReset().mockResolvedValueOnce(jsonResult({ prices: [[1_700_000_000_000, 0.139]] }));
    const cnh = await fetchMarketBackfillPriceSeries(makeMeta({ id: "axcnh-anchorx", flags: { pegCurrency: "CNH" } }), "anchorx", nativeQuoteOptions("daily", "CNH"));
    expect(cnh.diagnostics).toMatchObject({ quoteMode: "usd", quoteCurrency: "usd" });
    expect(fetchWithRetryMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("vs_currency="))).toEqual([expect.stringContaining("vs_currency=usd")]);
    expect(cnh.prices).toEqual([cg(1_700_000_000, 0.139)]);

    fetchWithRetryMock.mockReset().mockResolvedValueOnce(jsonResult({ prices: [[1_700_000_000_000, 1.001]] }));
    await fetchMarketBackfillPriceSeries(makeMeta(), "euro-coin", { ...nativeQuoteOptions("daily", "EUR"), coingeckoApiKey: "cg-pro-key" });
    expect(fetchWithRetryMock.mock.calls[0]?.[0]).toContain("https://pro-api.coingecko.com/api/v3/");
    expect(fetchWithRetryMock.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ "x-cg-pro-api-key": "cg-pro-key" }) });
  });

  it("filters isolated points for requireIntraday, collapses daily timestamps, and validates native quotes", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockResolvedValueOnce(chart([[EPOCH * 1000, 1], [(EPOCH + 3600) * 1000, 1.01], [(EPOCH + 3 * DAY) * 1000, 1.02]]));
    expect(await finish(fetchCgPriceHistoryHourly("test-coin", { startSec: EPOCH, endSec: EPOCH + 4 * DAY }, "usd", null, undefined, true)))
      .toEqual([{ timestamp: EPOCH, price: 1 }, { timestamp: EPOCH + 3600, price: 1.01 }]);
    expect(collapsePricesToDailyTimestamps([{ timestamp: EPOCH + 3600, price: 1.01 }, { timestamp: EPOCH, price: 1 }, { timestamp: EPOCH + DAY, price: 1.02 }]))
      .toEqual([EPOCH + 3600, EPOCH + DAY]);
    expect(isAdmittedHistoricalNativeQuote({ timestamp: EPOCH, price: 1, nativeQuote: { currency: "EUR", derivation: { kind: "conversion", lineage: { fxSource: "frankfurter", fxObservedAtSec: EPOCH - 600 } } } }, "EUR")).toBe(true);
    expect(isAdmittedHistoricalNativeQuote({ timestamp: EPOCH, price: 1, nativeQuote: { currency: "EUR", derivation: { kind: "traded-pair", lineage: { venue: "kraken", pair: "EURC/EUR" } } } }, "EUR")).toBe(true);
    expect(isAdmittedHistoricalNativeQuote({ timestamp: EPOCH, price: 1 }, "EUR")).toBe(false);
  });

  it("returns empty series when the DefiLlama fallback chart envelope fails schema validation", async () => {
    fetchWithRetryMock.mockResolvedValueOnce(jsonResult({ prices: [] })).mockResolvedValueOnce(jsonResult({ coins: "not-a-record" }));
    const result = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether",
      { granularity: "daily", range: { startSec: 1_700_000_000, endSec: 1_700_086_400 }, quote: { pegCurrency: "USD" } });
    expect(result.prices).toBeNull();
    expect(result.diagnostics.failedRanges).toEqual([
      { source: "defillama", start: 1_700_000_000, end: 1_700_086_400, reason: "invalid-payload" },
    ]);
    expect(mocks.log).toHaveBeenCalledWith("api", "warn", "[backfill-pricing] DL fallback chart validation failed for coingecko:tether:", expect.any(String));
  });

  it("records failed DefiLlama page ranges for HTTP 400, error objects, malformed-only pages, and unbounded spans", async () => {
    const startSec = 1_650_000_000;
    const endSec = startSec + 900 * DAY;
    const page2Start = startSec + 799 * DAY;
    const realRetry = await vi.importActual<typeof import("../fetch-retry")>("../fetch-retry");

    // 1. Real fetchJsonWithRetry preserves HTTP 400 and exhausted network errors via global fetch.
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ prices: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ coins: { "coingecko:tether": { prices: [{ timestamp: startSec, price: 1 }] } } }), { status: 200 }))
      .mockImplementation(async () => new Response("bad request", { status: 400 }));
    fetchWithRetryMock.mockImplementation((...args: Parameters<typeof realRetry.fetchJsonWithRetry>) =>
      realRetry.fetchJsonWithRetry(...args));
    try {
      const http400 = await finish(fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
        granularity: "daily", range: { startSec, endSec }, quote: { pegCurrency: "USD" },
      }));
      expect(http400.prices).toEqual([dl(startSec, 1)]);
      expect(http400.diagnostics.failedRanges).toEqual([
        { source: "defillama", start: page2Start, end: endSec, reason: "http-400" },
      ]);

      fetchSpy.mockReset()
        .mockResolvedValueOnce(new Response(JSON.stringify({ prices: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response("busy", { status: 503 }))
        .mockRejectedValue(new TypeError("network down"));
      const retryNetErr = await finish(fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
        granularity: "daily", range: { startSec, endSec: startSec + DAY }, quote: { pegCurrency: "USD" },
      }));
      expect(retryNetErr.prices).toBeNull();
      expect(retryNetErr.diagnostics.failedRanges).toEqual([
        { source: "defillama", start: startSec, end: startSec + DAY, reason: "fetch-error" },
      ]);
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      fetchWithRetryMock.mockReset();
    }

    // 2. HTTP 200 error object, malformed-only rows, and zero-only rows all record invalid-payload.
    for (const badBody of [
      { error: "rate limited" },
      { coins: { "coingecko:tether": { prices: [{ timestamp: "bad", price: null }] } } },
      { coins: { "coingecko:tether": { prices: [{ timestamp: page2Start, price: 0 }] } } },
    ]) {
      fetchWithRetryMock
        .mockResolvedValueOnce(jsonResult({ prices: [] }))
        .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [{ timestamp: startSec, price: 1 }] } } }))
        .mockResolvedValueOnce(jsonResult(badBody));
      const bad = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
        granularity: "daily", range: { startSec, endSec }, quote: { pegCurrency: "USD" },
      });
      expect(bad.diagnostics.failedRanges).toEqual([
        { source: "defillama", start: page2Start, end: endSec, reason: "invalid-payload" },
      ]);
    }

    // 3. Unbounded fallback bounds failedRange.end to the actual 800-day wire span, not today.
    vi.useFakeTimers();
    const nowSec = 1_800_000_000;
    vi.setSystemTime(nowSec * 1000);
    const twoYearsAgo = nowSec - 2 * 365 * DAY;
    const fourYearsAgo = twoYearsAgo - 2 * 365 * DAY;
    fetchWithRetryMock
      .mockResolvedValueOnce(jsonResult({ prices: [] }))
      .mockResolvedValueOnce({ response: new Response("err", { status: 500 }), body: null })
      .mockResolvedValueOnce(jsonResult({ coins: { "coingecko:tether": { prices: [{ timestamp: twoYearsAgo, price: 1 }] } } }));
    const unbounded = await fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether" }), "tether", {
      granularity: "daily", quote: { pegCurrency: "USD" },
    });
    expect(unbounded.diagnostics.failedRanges).toEqual([
      { source: "defillama", start: fourYearsAgo, end: fourYearsAgo + 799 * DAY, reason: "http-500" },
    ]);
  });

  it("tracks CG chunk failedRanges and short-circuits unclocked native-peg fetches", async () => {
    vi.useFakeTimers();
    fetchWithRetryMock.mockResolvedValueOnce({ response: { ok: false, status: 429 }, body: null }).mockResolvedValueOnce(chart([[(EPOCH + 100 * DAY) * 1000, 1]]));
    const partial = await finish(fetchMarketBackfillPriceSeries(makeMeta({ id: "usdt-tether", flags: { pegCurrency: "USD" } }), "tether", { granularity: "hourly", range: { startSec: EPOCH, endSec: EPOCH + 100 * DAY } }));
    expect(partial.diagnostics.failedRanges).toContainEqual({ source: "coingecko", start: EPOCH, end: EPOCH + 89 * DAY, reason: "http-429" });
    fetchWithRetryMock.mockReset();
    expect((await fetchMarketBackfillPriceSeries(makeMeta(), "euro-coin", { ...nativeQuoteOptions("hourly", "EUR"), requireAdmittedNativeQuote: true })).prices).toBeNull();
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });
});
