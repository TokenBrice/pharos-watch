import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installPrimaryPriceRoutes,
  makePrimaryPricingDb,
} from "./enrich-prices.test-support";
import {
  applyResolvedPrice,
  type PeggedAsset,
} from "../sync-stablecoins/enrich-prices";
import { fetchPrimaryPrices } from "../sync-stablecoins/enrich-prices-primary";
import { makePeggedAsset } from "../sync-stablecoins/__tests__/_fixtures";
import { DEX_PRICE_CHECK_FRESHNESS_SEC } from "../../lib/dex-cron-constants";


const tetherAssets = () => [makePeggedAsset({ id: "usdt-tether", name: "Tether", symbol: "USDT", geckoId: "tether" })];

describe("fetchPrimaryPrices", () => {
  beforeEach(() => {
    // Let Coinbase's /book to /ticker fallback run through the real pacer.
    vi.useFakeTimers().setTimerTickMode("nextTimerAsync");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function freshCgQuote(usd: number) {
    return { usd, last_updated_at: Math.floor(Date.now() / 1000) - 60 };
  }

  function makeFreshDlListPrices(entries: Array<[string, number]>) {
    const observedAt = Math.floor(Date.now() / 1000) - 60;
    return new Map(entries.map(([id, price]) => [id, { price, observedAt, observedAtMode: "upstream" as const }]));
  }

  function makeTestDb() {
    return makePrimaryPricingDb();
  }

  function makeDexBridgeDb(
    stablecoinId: string,
    price: number,
    poolCount: number,
    tvl: number,
    updatedAt: number,
    retainedPool?: { protocol: string; chain: string; observedAt: number },
  ) {
    const identity = { stablecoin_id: stablecoinId, updated_at: updatedAt };
    const clock = { aggregateObservedAt: updatedAt };
    return makePrimaryPricingDb({
      dexRows: [{
        ...identity, dex_price_usd: price, deviation_from_primary_bps: null,
        source_pool_count: poolCount, source_total_tvl: tvl,
      }],
      poolSources: [{
        ...identity,
        price_sources_json: JSON.stringify([retainedPool ? { ...retainedPool, price, tvl, ...clock } : clock]),
      }],
    });
  }

  function fetchWithDlList(
    assets: PeggedAsset[],
    db: Parameters<typeof fetchPrimaryPrices>[1],
    dlListPrices: Parameters<typeof fetchPrimaryPrices>[6],
    references?: Parameters<typeof fetchPrimaryPrices>[3],
  ) {
    return fetchPrimaryPrices(assets, db, undefined, references, undefined, undefined, dlListPrices);
  }

  it("admits dex-promoted aggregate when an uncorroborated protocol source is rejected", async () => {
    const id = "fixture-usd";
    const assets = [makePeggedAsset({ id, name: "Fixture", symbol: "FIX", geckoId: id })];

    installPrimaryPriceRoutes({ "coingecko.com": { body: { [id]: freshCgQuote(0.145) } } });

    const nowSec = Math.floor(Date.now() / 1000);
    const db = makeDexBridgeDb(id, 1.042315, 2, 14_000_000, nowSec - 60, {
      protocol: "balancer", chain: "base", observedAt: nowSec - 60,
    });

    const dlListPrices = makeFreshDlListPrices([[id, 0.549146]]);
    const { results } = await fetchWithDlList(assets, db, dlListPrices);

    const result = results.get(id);
    expect(result).toBeDefined();
    expect(result!.candidateSources).toEqual(["coingecko", "defillama-list", "dex-promoted"]);
    expect(result!.confidence).toBe("low");
    expect(result!.priceSourceConfidenceProfile).toMatchObject({ activeDexLanes: 0, aggregateLaneOnly: true });
  });

  it("suppresses uncorroborated protocol lanes while admitting aggregate dex-promoted", async () => {
    const assets = [makePeggedAsset({
      id: "usdc-circle",
      name: "USD Coin",
      symbol: "USDC",
      geckoId: "usd-coin",
    })];

    installPrimaryPriceRoutes({ "coingecko.com": { body: { "usd-coin": freshCgQuote(1.0001) } } });

    const nowSec = Math.floor(Date.now() / 1000);
    const db = makeDexBridgeDb("usdc-circle", 1.0002, 3, 25_000_000, nowSec - 60, {
      protocol: "balancer", chain: "base", observedAt: nowSec - 60,
    });

    const { results } = await fetchPrimaryPrices(assets, db);

    const result = results.get("usdc-circle");
    expect(result).toBeDefined();
    // CG alone cannot corroborate the protocol lane, so the rejected protocol lane must not suppress dex-promoted.
    expect(result!.candidateSources).toEqual(["coingecko", "dex-promoted"]);
    expect(result!.agreeSources).toEqual(["coingecko", "dex-promoted"]);
    expect(result!.confidence).toBe("high");
    expect(result!.priceSourceConfidenceProfile).toMatchObject({ activeDexLanes: 0, aggregateLaneOnly: true });
  });

  it("withholds dex-promoted aggregate when a corroborated Uniswap protocol lane is accepted", async () => {
    const assets = [makePeggedAsset({ id: "usdt-tether", name: "Tether", symbol: "USDT" })];

    installPrimaryPriceRoutes({ binance: { body: [{ symbol: "USDTUSD", price: "1.0000" }] } });

    const nowSec = Math.floor(Date.now() / 1000);
    const db = makeDexBridgeDb("usdt-tether", 1.0001, 2, 3_000_000, nowSec - 60, {
      protocol: "uniswap-v3", chain: "ethereum", observedAt: nowSec - 60,
    });

    const { results } = await fetchPrimaryPrices(assets, db);

    const result = results.get("usdt-tether");
    expect(result).toBeDefined();
    expect(result!.candidateSources).toEqual(["binance", "uniswap-v3-dex"]);
    expect(result!.candidateSources).not.toContain("dex-promoted");
    expect(result!.agreeSources).toEqual(["binance", "uniswap-v3-dex"]);
    expect(result!.priceSourceConfidenceProfile).toEqual({
      activeDexLanes: 1,
      freshestDexLaneAgeSec: expect.any(Number),
      aggregateLaneOnly: false,
    });
  });

  it("admits only fresh retained VUSD aggregate liquidity at the UI floor", async () => {
    installPrimaryPriceRoutes({});
    const nowSec = Math.floor(Date.now() / 1000);
    const vusd = makePeggedAsset({ id: "vusd-virtue", name: "Virtue USD", symbol: "VUSD" });
    const other = makePeggedAsset({ id: "dusd-test", name: "Test USD", symbol: "DUSD" });
    for (const [asset, tvl, age, accepted] of [
      [vusd, 725_586, 60, true], [other, 725_586, 60, false],
      [vusd, 249_999, 60, false], [vusd, 725_586, DEX_PRICE_CHECK_FRESHNESS_SEC + 1, false],
    ] as const) {
      const db = makeDexBridgeDb(asset.id, 0.99093, 3, tvl, nowSec - age);
      const result = (await fetchPrimaryPrices([asset], db)).results.get(asset.id);
      if (accepted) {
        expect(result).toMatchObject({
          price: 0.99093,
          source: "dex-promoted",
          confidence: "single-source",
          agreeSources: ["dex-promoted"],
        });
      } else {
        expect(result).toBeUndefined();
      }
    }
  });

  it("downgrades CG+DL-only consensus to single-source (DESIGN-4)", async () => {
    installPrimaryPriceRoutes({ coingecko: { body: { tether: freshCgQuote(1.0001) } } });

    const dlListPrices = makeFreshDlListPrices([["usdt-tether", 1.0002]]);
    const { results, stats } = await fetchWithDlList(tetherAssets(), makeTestDb(), dlListPrices);

    expect(results.size).toBe(1);
    const result = results.get("usdt-tether")!;
    // CG+DL-only gets downgraded from high to single-source
    expect(result.confidence).toBe("single-source");
    expect(result.source).toBe("coingecko+defillama-list");
    expect(result.price).toBe(1.00015);
    expect(stats.high).toBe(0);
    expect(stats.singleSource).toBe(1);
    expect(stats.low).toBe(0);
  });

  it("returns single-source when CG is the only source (no DL list price)", async () => {
    installPrimaryPriceRoutes({ coingecko: { body: { tether: freshCgQuote(1.0001) } } });

    const { results, stats } = await fetchPrimaryPrices(tetherAssets(), makeTestDb());

    expect(results.size).toBe(1);
    const result = results.get("usdt-tether")!;
    expect(result.confidence).toBe("single-source");
    expect(result.source).toBe("coingecko");
    expect(stats.singleSource).toBe(1);
    expect(stats.cgOnly).toBe(1);
  });

  it("drops stale CoinGecko simple-price rows when upstream last_updated_at is old", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const assets = [makePeggedAsset({
      id: "gyd-gyroscope",
      name: "Gyroscope GYD",
      symbol: "GYD",
      geckoId: "gyroscope-gyd",
    })];

    const fetchMock = installPrimaryPriceRoutes({
      coingecko: { body: { "gyroscope-gyd": { usd: 0.992463, last_updated_at: nowSec - 86_400 } } },
    });

    const db = makeTestDb();
    const dlListPrices = new Map([
      [
        "gyd-gyroscope",
        {
          price: 1.0001,
          observedAt: nowSec - 60,
          observedAtMode: "upstream" as const,
        },
      ],
    ]);
    const { results } = await fetchWithDlList(assets, db, dlListPrices);

    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("include_last_updated_at=true"), expect.any(Object));
    expect(results.get("gyd-gyroscope")).toMatchObject({
      source: "defillama-list",
      confidence: "single-source",
      cgPrice: null,
    });
  });

  it("keeps fresh CoinGecko simple-price upstream observation timestamps", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const observedAt = nowSec - 60;
    installPrimaryPriceRoutes({ coingecko: { body: { tether: { usd: 1.0001, last_updated_at: observedAt } } } });

    const { results } = await fetchPrimaryPrices(tetherAssets(), makeTestDb());

    expect(results.get("usdt-tether")).toMatchObject({
      source: "coingecko",
      observedAt,
      observedAtMode: "upstream",
    });
  });

  it("includes Kraken and Bitstamp in the consensus cluster when they agree", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    installPrimaryPriceRoutes({
      coingecko: { body: { tether: freshCgQuote(1.0001) } },
      "api.kraken.com": { body: { error: [], result: { USDTZUSD: { asks: [["1.0001", 1, nowSec]], bids: [["0.9999", 1, nowSec]] } } } },
      "bitstamp.net": { body: [{ pair: "USDT/USD", market: "USDT/USD", bid: "1.0001", ask: "1.0003", last: "1.0002", volume: "500000", timestamp: String(nowSec - 60) }] },
    });

    const { results } = await fetchPrimaryPrices(tetherAssets(), makeTestDb());
    const result = results.get("usdt-tether");

    expect(result).toBeDefined();
    expect(result!.agreeSources).toEqual(expect.arrayContaining(["coingecko", "kraken", "bitstamp"]));
    expect(result!.confidence).toBe("high");
  });

  it.each([
    ["usdt-tether", "USDT", "tether", 0.99, 1.05, "coingecko"],
    ["eurc-circle", "EURC", "euro-coin", 1.08, 1.8, "coingecko"],
    ["ousg-ondo-finance", "OUSG", "ousg", 1.01, 110, "defillama-list"],
  ] as const)("selects divergent %s with its own peg policy", async (id, symbol, geckoId, cg, dl, source) => {
    const eur = symbol === "EURC";
    const assets = [makePeggedAsset({ id, name: symbol, symbol, geckoId, navToken: symbol === "OUSG",
      ...(eur && { pegType: "peggedEUR" }) })];
    installPrimaryPriceRoutes({ coingecko: { body: { [geckoId]: freshCgQuote(cg) } } });
    const { results, stats } = await fetchWithDlList(assets, makeTestDb(), makeFreshDlListPrices([[id, dl]]),
      eur ? { rates: { peggedEUR: cg }, type: "fresh", updatedAt: Math.floor(Date.now() / 1000) } : undefined);
    expect(results.size).toBe(1);
    expect(results.get(id)).toMatchObject({ confidence: "low", source, price: source === "coingecko" ? cg : dl, cgPrice: cg });
    expect(stats.low).toBe(1);
  });

  it("returns single-source when DL list is the only source", async () => {
    installPrimaryPriceRoutes({ coingecko: { body: {} } });

    const dlListPrices = makeFreshDlListPrices([["usdt-tether", 1.0]]);
    const { results, stats } = await fetchWithDlList(tetherAssets(), makeTestDb(), dlListPrices);

    expect(results.size).toBe(1);
    const result = results.get("usdt-tether")!;
    expect(result.confidence).toBe("single-source");
    expect(result.source).toBe("defillama-list");
    expect(stats.singleSource).toBe(1);
  });

  it.each([undefined, "wrong"])("ignores unusable geckoId %s without losing Binance", async geckoId => {
    const assets = [makePeggedAsset({ id: "usdt-tether", name: "NoGecko", symbol: "USDT", geckoId })];
    const fetchSpy = installPrimaryPriceRoutes({ binance: { body: [{ symbol: "USDTUSD", price: "1.0004" }] } });
    const { results, stats } = await fetchPrimaryPrices(assets, makeTestDb());
    expect(results.get("usdt-tether")).toMatchObject({ price: 1.0004, source: "binance" });
    const urls = fetchSpy.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.filter(u => geckoId ? u.searchParams.get("ids")?.split(",").includes(geckoId) :
      u.pathname.includes("/simple/price"))).toEqual([]);
    expect(stats.attempted).toBe(1);
  });

});

describe("applyResolvedPrice", () => {
  it("sets consensusSources to single-element array with source name", () => {
    const asset: PeggedAsset = {
      id: "test",
      name: "Test",
      symbol: "TEST",
      price: 0,
      priceSource: "",
      circulating: {},
      chains: [],
    };

    applyResolvedPrice(asset, 0.9998, "cmc", "fallback", 1000);

    expect(asset.price).toBe(0.9998);
    expect(asset.priceSource).toBe("cmc");
    expect(asset.priceConfidence).toBe("fallback");
    expect(asset.priceUpdatedAt).toBe(1000);
    expect(asset.consensusSources).toEqual(["cmc"]);
  });
});
