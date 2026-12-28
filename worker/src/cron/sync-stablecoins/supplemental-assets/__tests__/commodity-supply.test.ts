import { afterEach, describe, expect, it, vi } from "vitest";
import { mockWorkerFixture } from "../../../../test-helpers/cron";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch, type MockRoute } from "@shared/test-utils/mock-fetch";

// One home for the supplemental commodity freshness policy: gold and silver both
// admit a row only from an observation that is itself fresh, and validate the
// supply observation independently of the market-cap observation.

const GOLD_PRICE = 4_042.62;
const SILVER_PRICE = 32;

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => mockWorkerFixture({
  stablecoins: [
    {
      id: "pgold-pleasing",
      name: "Pleasing Gold",
      symbol: "PGOLD",
      geckoId: "pleasing-gold",
      protocolSlug: "pleasing-gold",
      detailProvider: "commodity",
      commodityOunces: 1,
      flags: { pegCurrency: "GOLD", backing: "rwa-backed", governance: "centralized" },
    },
    {
      id: "silver-test",
      name: "Silver Test",
      symbol: "SILVER",
      geckoId: "silver-test",
      flags: { pegCurrency: "SILVER", backing: "rwa-backed", governance: "centralized" },
    },
  ],
}));

import { fetchGoldTokens } from "../gold";
import { fetchSilverTokens } from "../silver";

afterEach(() => vi.unstubAllGlobals());

const nowSec = () => Math.floor(Date.now() / 1000);
const staleSec = () => nowSec() - 9 * 86400;
const mockSilver = (timestamp: number, markets: { body?: unknown; status?: number; respond?: () => Error }, price = SILVER_PRICE) => mockFetch([
  { match: "/prices/current/", body: { coins: { "coingecko:silver-test": { price, timestamp } } } },
  { match: "/coins/markets?", ...markets } as MockRoute,
], { requireMatch: true });
const silverSupply = (observedAt: number) =>
  ({ id: "silver-test", circulating_supply: 100, last_updated: new Date(observedAt * 1000).toISOString() });

const LANES = [
  {
    lane: "gold",
    geckoId: "pleasing-gold",
    pegKey: "peggedGOLD",
    price: GOLD_PRICE,
    stubUpstreams(observedAt: number): void {
      mockFetch([
        {
          match: "/prices/current/",
          body: { coins: { "coingecko:pleasing-gold": { price: GOLD_PRICE, timestamp: observedAt } } },
        },
        { match: "/protocol/", body: {} },
      ], { requireMatch: true });
    },
    fetchTokens: fetchGoldTokens,
  },
  {
    lane: "silver",
    geckoId: "silver-test",
    pegKey: "peggedSILVER",
    price: SILVER_PRICE,
    stubUpstreams(observedAt: number): void {
      mockSilver(observedAt, { body: [] });
    },
    fetchTokens: fetchSilverTokens,
  },
] as const;

describe.each(LANES)("$lane supplemental market-cap freshness", (lane) => {
  it("publishes the row from a fresh upstream market cap", async () => {
    const observedAt = nowSec() - 60;
    lane.stubUpstreams(observedAt);

    const [asset] = await lane.fetchTokens({
      [lane.geckoId]: { usd: lane.price, usd_market_cap: 78_852_290, last_updated_at: observedAt },
    });

    expect(asset?.supplyObservedAt).toBe(observedAt);
    expect(asset?.supplySource).toBe("coingecko-fallback");
    expect(asset?.circulating?.[lane.pegKey]).toBe(78_852_290);
  });

  it("rejects a stale upstream market cap independently of positive value", async () => {
    const observedAt = staleSec();
    lane.stubUpstreams(observedAt);

    const [asset] = await lane.fetchTokens({
      [lane.geckoId]: { usd: lane.price, usd_market_cap: 78_852_290, last_updated_at: observedAt },
    });

    expect(asset).toBeUndefined();
  });

  it("drops the row on a zero market cap even when its price is fresh", async () => {
    lane.stubUpstreams(nowSec());

    await expect(lane.fetchTokens({
      [lane.geckoId]: { usd: lane.price, usd_market_cap: 0, last_updated_at: nowSec() },
    })).resolves.toEqual([]);
  });
});

describe("silver supplemental supply observation", () => {
  it.each([
    { providerCap: 2_500, cap: 2_500, native: null },
    { providerCap: 2_399, cap: 3_000, native: 100 },
    { providerCap: 3_000, cap: 3_000, native: 100 },
  ])("uses only direct units when a $providerCap provider cap is available", async ({ providerCap, cap, native }) => {
    const now = nowSec();
    mockSilver(now, { body: [silverSupply(now)] }, 30);
    const [asset] = await fetchSilverTokens({ "silver-test": { usd: 30, usd_market_cap: providerCap, last_updated_at: now } });
    expect(asset).toMatchObject({ circulating: { peggedSILVER: cap }, circulatingNative: native, valuationPriceUsd: native === null ? null : 30 });
  });

  it.each([
    { freshSupply: false, freshMcap: false, expected: null },
    { freshSupply: true, freshMcap: false, expected: 3_200 },
    { freshSupply: true, freshMcap: true, expected: 3_200 },
    { freshSupply: false, freshMcap: true, expected: 1_000 },
  ])(
    "validates supply and market-cap observations independently: $freshSupply/$freshMcap",
    async ({ freshSupply, freshMcap, expected }) => {
      const now = nowSec();
      const stale = staleSec();
      mockSilver(now, { body: [silverSupply(freshSupply ? now - 30 : stale)] });

      const [asset] = await fetchSilverTokens({
        "silver-test": { usd_market_cap: 1_000, last_updated_at: freshMcap ? now - 60 : stale },
      });

      if (expected == null) {
        expect(asset).toBeUndefined();
      } else {
        expect(asset?.circulating?.peggedSILVER).toBe(expected);
        expect(asset?.price).toBe(SILVER_PRICE);
        expect(asset?.supplyObservedAt).toBe(freshSupply ? now - 30 : now - 60);
      }
    },
  );

  it("isolates null/malformed /coins/markets entries without dropping healthy silver tokens", async () => {
    const now = nowSec();
    mockSilver(now, { body: [null, { id: "bad", circulating_supply: "not-a-number" }, silverSupply(now - 30)] });
    const [asset] = await fetchSilverTokens({});
    expect(asset?.circulating?.peggedSILVER).toBe(100 * SILVER_PRICE);
  });

  it.each([
    ["a non-OK response", { status: 404, body: {} }],
    ["an unparseable body", { body: "{" }],
    ["a non-array body", { body: {} }],
    ["an open circuit", null],
  ])("keeps the dated CoinGecko cap without a quantity on %s", async (_label, markets) => {
    const now = nowSec();
    const key = "circuit:coingecko-mcap";
    const open = { state: "open", consecutiveFailures: 3, lastFailureAt: now, lastSuccessAt: null, openedAt: now };
    const db = mockD1([
      { match: "FROM cache WHERE key = ?", rows: markets ? [] : [{ key, value: JSON.stringify(open), updated_at: now }] },
      { match: "INSERT INTO cache", rows: [] },
    ]);
    const fetchMock = mockSilver(now, markets ?? { body: [silverSupply(now)] });
    const [asset] = await fetchSilverTokens({ "silver-test": { usd_market_cap: 1_000, last_updated_at: now - 60 } }, undefined, null, db);
    expect(asset).toMatchObject({ circulating: { peggedSILVER: 1_000 }, circulatingNative: null, supplyObservedAt: now - 60 });
    expect(fetchMock.getHistory().filter(({ url }) => url.includes("/coins/markets?"))).toHaveLength(markets ? 1 : 0);
    const writes = db.getHistory().filter(({ sql, binds }) => sql.includes("INSERT INTO cache") && binds[0] === key);
    expect(writes.map(({ binds }) => JSON.parse(String(binds[1])).consecutiveFailures)).toEqual(markets ? [1] : []);
  });

  it("propagates cancellation but withholds the lane when circuit state is unreadable", async () => {
    const controller = new AbortController();
    const reason = new Error("run cancelled");
    const fetchMock = mockSilver(nowSec(), { respond: () => { controller.abort(reason); return reason; } });
    await expect(fetchSilverTokens({}, controller.signal)).rejects.toBe(reason);
    fetchMock.mockClear();
    const db = mockD1([{ match: "FROM cache", rows: [], throwError: new Error("D1 down") }]);
    await expect(fetchSilverTokens({}, undefined, null, db)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
