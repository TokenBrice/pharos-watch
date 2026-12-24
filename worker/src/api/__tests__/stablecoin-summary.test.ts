import { unixNowSec as nowSec } from "@shared/lib/time-constants";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { registerCachedEndpointContract } from "../../test-helpers/__shared/endpoint-contracts";
import { describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { handleStablecoinSummary } from "../stablecoin-summary";


function makePayload(): { peggedAssets: Record<string, unknown>[] } {
  return {
    peggedAssets: [
      {
        id: "usdt-tether",
        name: "Tether",
        symbol: "USDT",
        geckoId: "tether",
        pegType: "peggedUSD",
        pegMechanism: "fiat-backed",
        price: 1.0001,
        priceSource: "coingecko+defillama-list",
        priceConfidence: "high",
        supplySource: "defillama",
        supplyObservedAt: 1_700_000_000,
        supplyRestored: true,
        circulating: { peggedUSD: 100 },
        circulatingPrevDay: { peggedUSD: 90 },
        circulatingPrevWeek: { peggedUSD: 80 },
        circulatingPrevMonth: { peggedUSD: 70 },
        chainCirculating: {},
        chains: ["Ethereum", "Tron"],
      },
    ],
  };
}

function cacheDb(value: string, updated_at = nowSec()) {
  return mockD1([{ match: "cache", rows: [], first: { value, updated_at } }]);
}

const usdtSummary = (db: D1Database) => handleStablecoinSummary(db, "usdt-tether");

describe("handleStablecoinSummary", () => {
  registerCachedEndpointContract({
    name: "stablecoin summary",
    invoke: usdtSummary,
    miss: { body: { error: "Cached stablecoins data is corrupt" }, cacheControl: null },
    failedRead: { body: { error: "Cached stablecoins data is corrupt" }, cacheControl: null },
  });

  it.each([
    ["returns 503 when stablecoins cache is corrupt", "{"],
    ["returns 503 when stablecoins cache payload is structurally invalid", JSON.stringify({ peggedAssets: null })],
  ])("%s", async (_name, value) => {
    const res = await usdtSummary(cacheDb(value));
    expect(await readJsonResponse(res, 503)).toEqual({ error: "Cached stablecoins data is corrupt" });
  });

  it("projects canonical parent derivation only for an observed price (K-207)", async () => {
    const now = nowSec();
    const priceDerivation = {
      inheritedFrom: "pathusd-bridge", parentSource: "coingecko", parentConfidence: "single-source",
      parentObservedAt: now - 90, parentObservedAtMode: "upstream", parentReplaySafe: true,
      cachedVaultRate: { rate: 1.99, rateObservedAt: now - 3600 },
    };
    const summaryFor = async (overrides: Record<string, unknown>) => {
      const payload = makePayload();
      Object.assign(payload.peggedAssets[0]!, { priceObservedAt: now - 90, priceObservedAtMode: "upstream", ...overrides });
      const db = cacheDb(JSON.stringify(payload), now);
      return await (await usdtSummary(db)).json() as Record<string, unknown>;
    };
    expect((await summaryFor({ priceDerivation })).priceDerivation).toEqual(priceDerivation);
    expect(await summaryFor({})).not.toHaveProperty("priceDerivation");
    expect(await summaryFor({ priceDerivation, priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" }))
      .not.toHaveProperty("priceDerivation");
  });

  it("returns 404 when stablecoin id is missing in cache payload", async () => {
    const now = nowSec();
    const db = cacheDb(JSON.stringify(makePayload()), now);
    const res = await handleStablecoinSummary(db, "999");

    expect(await readJsonResponse(res, 404)).toEqual({ error: "Stablecoin 999 not found" });
  });

  it("returns compact per-coin summary with freshness headers", async () => {
    const now = nowSec();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const db = cacheDb(JSON.stringify(makePayload()), now - 42);
    try {
      const res = await usdtSummary(db);
      const body = await res.json() as {
        id: string;
        symbol: string;
        supplyObservedAt: number | null;
        supplyRestored: boolean;
        supplyUsd: {
          current: number;
          prevDay: number | null;
          prevWeek: number | null;
          prevMonth: number | null;
          change1d: number | null;
          change7d: number | null;
          change30d: number | null;
        };
        chainCount: number;
        updatedAt: number;
      };

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, s-maxage=300, max-age=60, stale-while-revalidate=300");
      expect(res.headers.get("X-Data-Age")).toBe("42");
      expect(body.id).toBe("usdt-tether");
      expect(body.symbol).toBe("USDT");
      expect(body.supplyObservedAt).toBe(1_700_000_000);
      expect(body.supplyRestored).toBe(true);
      expect(body.supplyUsd.current).toBe(100);
      expect(body.supplyUsd.change1d).toBe(10);
      expect(body.supplyUsd.change7d).toBe(20);
      expect(body.supplyUsd.change30d).toBe(30);
      expect(body.chainCount).toBe(2);
      expect(body.updatedAt).toBe(now - 42);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves unavailable price and provenance as null", async () => {
    const payload = makePayload();
    Object.assign(payload.peggedAssets[0]!, {
      price: null,
      priceSource: null,
    });
    const db = cacheDb(JSON.stringify(payload));

    const response = await usdtSummary(db);

    expect(await readJsonResponse(response, 200)).toMatchObject({
      priceUsd: null,
      priceSource: null,
    });
  });

  it("sums already-USD multi-peg balances without price conversion and handles absent monthly history", async () => {
    const payload = makePayload();
    Object.assign(payload.peggedAssets[0]!, {
      pegType: "peggedEUR", price: 2,
      circulating: { peggedEUR: 120, peggedUSD: 30 },
      circulatingPrevDay: { peggedEUR: 100, peggedUSD: 20 },
      supplyChangeBaselines: { day: { observedAt: 1_790_000_000, circulatingUsd: 125, circulatingNative: null } },
      circulatingPrevWeek: { peggedEUR: 80, peggedUSD: 10 },
    });
    delete payload.peggedAssets[0]!.circulatingPrevMonth;
    const db = cacheDb(JSON.stringify(payload));
    const response = await usdtSummary(db);
    expect(await readJsonResponse(response, 200)).toMatchObject({
      supplyByPegUsd: { peggedEUR: 120, peggedUSD: 30 },
      supplyUsd: { current: 150, prevDay: 125, prevWeek: 90, prevMonth: null, change1d: 25, change7d: 60, change30d: null },
    });
  });

  it.each([
    { name: "missing", circulating: undefined },
    { name: "empty", circulating: {} },
    { name: "invalid-only", circulating: { peggedUSD: null, peggedEUR: "n/a" } },
  ])("publishes $name current supply as unavailable with no fabricated deltas", async ({ circulating }) => {
    const payload = makePayload();
    payload.peggedAssets[0]!.circulating = circulating;
    const db = cacheDb(JSON.stringify(payload));

    const body = await readJsonResponse(await usdtSummary(db), 200);

    expect(body).toMatchObject({
      supplyByPegUsd: {},
      supplyUsd: {
        current: null,
        currentUnavailableReason: "supply-buckets-missing",
        prevDay: 90,
        prevWeek: 80,
        prevMonth: 70,
        change1d: null,
        change7d: null,
        change30d: null,
      },
    });
  });

  it("keeps an explicit zero current supply as a measured value", async () => {
    const payload = makePayload();
    payload.peggedAssets[0]!.circulating = { peggedUSD: 0 };
    const db = cacheDb(JSON.stringify(payload));

    const body = await readJsonResponse(await usdtSummary(db), 200);

    expect(body).toMatchObject({
      supplyByPegUsd: { peggedUSD: 0 },
      supplyUsd: { current: 0, currentUnavailableReason: null, change1d: -90, change7d: -80, change30d: -70 },
    });
  });

  it("returns stale publication data with a warning and no reusable cache policy", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      const db = cacheDb(JSON.stringify(makePayload()), now - 6000);
      const response = await usdtSummary(db);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Warning")).toContain("stale");
      expect(response.headers.get("X-Data-Age")).toBe("6000");
      expect(await readJsonResponse(response, 200)).toMatchObject({ updatedAt: now - 6000, supplyUsd: { current: 100 } });
    } finally {
      clock.mockRestore();
    }
  });

  it("publishes the quote clock and ages freshness on the oldest contributing observation", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const payload = makePayload();
    Object.assign(payload.peggedAssets[0]!, {
      price: 0.99,
      priceSource: "cached",
      priceConfidence: "fallback",
      priceObservedAt: now - 21_600,
      priceObservedAtMode: "local_fetch",
      priceSyncedAt: now - 21_500,
    });
    try {
      const db = cacheDb(JSON.stringify(payload), now);
      const response = await usdtSummary(db);
      const body = await readJsonResponse(response, 200);

      expect(body).toMatchObject({
        priceUsd: 0.99,
        priceObservedAt: now - 21_600,
        priceSyncedAt: now - 21_500,
      });
      expect(response.headers.get("X-Data-Age")).toBe("21600");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Warning")).toContain("stale");
    } finally {
      clock.mockRestore();
    }
  });

  it("serves a valid requested row when a producer-admitted sibling fails the strict reader", async () => {
    const now = nowSec();
    const payload = makePayload();
    payload.peggedAssets.push(
      { ...payload.peggedAssets[0], id: "malformed-sibling", name: "Malformed sibling", symbol: "" },
      { ...payload.peggedAssets[0], id: "buidl-blackrock" },
      { ...payload.peggedAssets[0], id: "214" },
    );
    const db = cacheDb(JSON.stringify(payload), now);

    expect(await readJsonResponse(await usdtSummary(db), 200)).toMatchObject({ id: "usdt-tether", symbol: "USDT", listingClass: "core-stablecoin", priceUsd: 1.0001 });
    expect(await readJsonResponse(await handleStablecoinSummary(db, "buidl-blackrock"), 200)).toMatchObject({ listingClass: "tokenized-fund" });
    expect(await readJsonResponse(await handleStablecoinSummary(db, "214"), 200)).toMatchObject({ listingClass: null });
  });
});
