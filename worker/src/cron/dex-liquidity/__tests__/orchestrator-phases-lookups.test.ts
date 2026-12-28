import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StablecoinsCacheLoadResult } from "../../../lib/stablecoins-cache";
import type { StablecoinData } from "@shared/types/supply";

const loadStablecoinsCache = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/stablecoins-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/stablecoins-cache")>(),
  loadStablecoinsCache,
}));

import { loadTrackedStablecoinMaps } from "../orchestrator-phases/lookups";
import { computePriceConsensus } from "../../../lib/price-consensus";
import { deriveTokenUsdObservation, getAdmittedDexMarketMark, getClosedReferenceDexValuation } from "../../../lib/dex-api-token-pricing";
import { classifyDexObservationLineage, getDexGroupLineage, USDS_UNISWAP_V4_POOL_KEY } from "../../../lib/dex-liquidity-price-lineage";
import { buildPrimarySourceCandidates, type PrimaryCollectedQuotes } from "../../../lib/primary-price-collector";
import { hasIndependentNavMarkLineage } from "../scoring-helpers";
import type { DexPriceObs } from "../types";

const NOW_SEC = 1_700_000_000;

function makeAsset(overrides: Partial<StablecoinData> & Pick<StablecoinData, "id" | "price">): StablecoinData {
  return {
    name: overrides.id, symbol: overrides.id, geckoId: null, pegType: "peggedUSD", pegMechanism: "test",
    priceSource: "coingecko", priceConfidence: "single-source", priceUpdatedAt: NOW_SEC - 60, priceObservedAt: NOW_SEC - 60,
    priceObservedAtMode: "upstream", priceSyncedAt: NOW_SEC - 60, consensusSources: [], agreeSources: ["coingecko"],
    circulating: { peggedUSD: 1_000_000 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {},
    chainCirculating: {}, chains: [], supplySource: undefined, ...overrides,
  } as StablecoinData;
}

function load(peggedAssets: StablecoinData[], at = NOW_SEC) {
  loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: at, payload: { peggedAssets } });
  return loadTrackedStablecoinMaps({} as D1Database, at);
}

const addrOf = (digit: string) => `0x${digit.repeat(40)}`;
const dexRow = (digit: string, counterpartyPrice: DexPriceObs["counterpartyPrice"]): DexPriceObs => ({
  price: 1, tvl: 1e6, chain: "ethereum", protocol: "uniswap-v3", observedAt: NOW_SEC - 60, identityConfidence: "exact",
  sourceFamily: "direct_api", poolKey: `ethereum:${addrOf(digit)}`, counterpartyPrice,
});

describe("loadTrackedStablecoinMaps", () => {
  beforeEach(() => {
    loadStablecoinsCache.mockReset();
  });

  it("leaves upstreamKeys undefined when any USDC contributor is unmapped (counterparty-venue-unmapped)", async () => {
    const { stablecoinPriceById } = await load([makeAsset({ id: "usdc-circle", symbol: "USDC", price: 1, priceSource: "binance+coingecko", agreeSources: ["binance", "coingecko"], priceConfidence: "high" })]);
    const mark = stablecoinPriceById.marketMarks?.get("usdc-circle");
    expect(mark?.upstreamKeys).toBeUndefined();
    expect("venueMarketMarks" in stablecoinPriceById).toBe(false);
    expect(classifyDexObservationLineage({
      price: 1, tvl: 1e6, chain: "ethereum", protocol: "uniswap-v3", observedAt: NOW_SEC - 60, identityConfidence: "exact", sourceFamily: "direct_api",
      poolKey: "ethereum:0x1111111111111111111111111111111111111111", counterpartyPrice: { stablecoinId: "usdc-circle", ...mark! },
    })).toBe("counterparty-venue-unmapped");
  });

  it("retains fresh corroborated NAV prices for CL target references", async () => {
    const { stablecoinPriceById, stablecoinMcapById } = await load([
      makeAsset({ id: "slvon-ondo", price: 52.37, priceConfidence: "high", circulating: { peggedUSD: 100, peggedEUR: 250 }, agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
      makeAsset({ id: "susn-noon", price: 1.2055005012280287, priceConfidence: "high", agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
    ]);
    expect([stablecoinPriceById.get("slvon-ondo"), stablecoinPriceById.get("susn-noon")]).toEqual([52.37, 1.2055005012280287]);
    expect(stablecoinMcapById).toEqual(new Map([["slvon-ondo", 350], ["susn-noon", 1_000_000]]));
  });

  it("rejects fallback-only multi-source tracked prices for CL target references", async () => {
    const { stablecoinPriceById, stablecoinMcapById } = await load([makeAsset({ id: "usdc-circle", price: 0.42, priceConfidence: "high", priceSource: "dexscreener-address+alchemy-address", agreeSources: ["dexscreener-address", "alchemy-address"] })]);
    expect([stablecoinPriceById.has("usdc-circle"), stablecoinMcapById]).toEqual([false, new Map([["usdc-circle", 1_000_000]])]);
  });

  it.each([["market", "kraken+coinbase", NOW_SEC - 60, true], ["clockless", "kraken+coinbase", null, false], ["promoted DEX", "kraken+curve-dex", NOW_SEC - 60, false], ["slow CG", "coingecko-low-volume+kraken", NOW_SEC - 60, false], ["DL contract", "defillama-contract+kraken", NOW_SEC - 60, false]] as const)(
    "keeps original evidence only for a dated independent %s quote", async (_, source, priceObservedAt, admitted) => {
      const { stablecoinPriceById } = await load([makeAsset({ id: "eurc-circle", price: 1.13, priceSource: source, priceObservedAt, priceConfidence: "high", agreeSources: source.split("+") })]);
      expect(stablecoinPriceById.marketMarks?.get("eurc-circle")).toEqual(admitted ? { priceUsd: 1.13, observedAtSec: priceObservedAt, source, observedAtMode: "upstream", corroboration: "multi-source" } : undefined);
    },
  );

  it("retains physical dependencies of a Curve-priced primary only for Curve pool execution", async () => {
    const asset = makeAsset({ id: "dusd-alto", price: 0.997, priceSource: "coingecko+curve-onchain", agreeSources: ["coingecko", "curve-onchain"], priceConfidence: "high" });
    const { stablecoinPriceById } = await load([asset]);
    expect(stablecoinPriceById.marketMarks?.has(asset.id)).toBe(false);
    expect(stablecoinPriceById.curveExecutionMarks?.get(asset.id)?.upstreamKeys).toContain("ethereum:0x104d6a1b97a6cef88d905d7b865a378d90be932a");
  });

  it("isolates a DEX-backed price's re-proven market subset for closures only", async () => {
    const at = Date.parse("2026-11-14T01:00:00Z") / 1000;
    const id = "eurc-circle", mark = { priceUsd: 1.13, observedAtSec: at - 30, source: "coingecko+kraken", upstreamKeys: ["venue:kraken"] };
    for (const tamper of [{}, { priceUsd: 1.14 }, { observedAtSec: at + 1 }, { observedAtSec: at - 1_801 }, { source: "coingecko" },
      { source: {} as never }, { source: "kraken+coinbase" }, { upstreamKeys: [] },
      { upstreamKeys: ["ethereum:0x1111111111111111111111111111111111111111"] },
      { pricePoolKeys: ["ethereum:0x1111111111111111111111111111111111111111"] } as never]) {
      const { stablecoinPriceById } = await load([makeAsset({ id, price: 1.131, priceConfidence: "high", priceObservedAt: at - 60,
        agreeSources: ["coingecko", "curve-onchain", "kraken"], independentMarketMark: { ...mark, observedAtMode: "local_fetch", ...tamper } })], at);
      expect(stablecoinPriceById.marketMarks?.has(id)).toBe(false);
      expect(getAdmittedDexMarketMark(stablecoinPriceById, id, at)).toBeNull();
      const expected = Object.keys(tamper).length ? null : { ...mark, corroboration: "multi-source" };
      expect(getClosedReferenceDexValuation(stablecoinPriceById, id, at)?.mark).toEqual(expected);
    }
    const { stablecoinPriceById: aged } = await load([makeAsset({ id, price: 1.131, priceConfidence: "high", priceObservedAt: at - 2_400,
      agreeSources: ["coingecko", "dex-promoted", "kraken"], independentMarketMark: { ...mark, observedAtMode: "local_fetch" } })], at);
    expect(aged.has(id)).toBe(false);
    expect(getClosedReferenceDexValuation(aged, id, at)?.mark).toEqual({ ...mark, corroboration: "multi-source" });
  });

  it("scopes a Uniswap v4 priced USDS mark to its lineage and blocks same-pool self-valuation", async () => {
    const agreeSources = ["coingecko", "kraken", "uniswap-v4-onchain"];
    const asset = makeAsset({ id: "usds-sky", symbol: "USDS", price: 0.9998, priceConfidence: "high", priceSource: agreeSources.join("+"), agreeSources });
    const { stablecoinPriceById } = await load([asset]);
    expect(stablecoinPriceById.marketMarks?.get("usds-sky")).toMatchObject({
      priceUsd: 0.9998, observedAtSec: NOW_SEC - 60, source: asset.priceSource, pricePoolKeys: [USDS_UNISWAP_V4_POOL_KEY],
      upstreamKeys: expect.arrayContaining([USDS_UNISWAP_V4_POOL_KEY, "venue:bitstamp", "venue:kraken"]) });
    const tokens = [{ address: addrOf("d"), symbol: "USDT", decimals: 6 }, { address: addrOf("e"), symbol: "USDS", decimals: 18 }];
    const ids = new Map([[`ethereum:${addrOf("d")}`, "usdt-tether"], [`ethereum:${addrOf("e")}`, "usds-sky"]]);
    const observe = (poolAddress: string) => deriveTokenUsdObservation({ source: "fluid", chain: "ethereum", poolAddress, poolType: "uniswap-v4", tvlUsd: 5e7,
      volume24hUsd: 1e6, feeRate: 0.0005, price: 1.0005, ratioObservedAtSec: NOW_SEC - 30, balances: null, tokens }, 0, "usdt-tether", ids, new Map(), stablecoinPriceById, NOW_SEC);
    expect(observe(USDS_UNISWAP_V4_POOL_KEY.slice("ethereum:".length))).toBeNull();
    expect(observe(addrOf("1"))).toMatchObject({ price: 1.0005 * 0.9998, observedAt: NOW_SEC - 60,
      counterpartyPrice: { stablecoinId: "usds-sky", pricePoolKeys: [USDS_UNISWAP_V4_POOL_KEY] } });
  });

  it.each([
    ["kraken", undefined, "high"],
    ["coingecko+kraken", undefined, "single-source"],
    ["okx", undefined, "single-source"],
    ["okx", ["venue:bitstamp", "venue:okx", USDS_UNISWAP_V4_POOL_KEY], "high"],
    ["kraken", [], undefined],
    ["kraken", ["venue:unknown"], undefined],
  ])("lets USDS from %s+v4 (receipt %j) corroborate MAI only when proven", async (others, upstreamKeys, confidence) => {
    const priceSource = `${others}+uniswap-v4-onchain`;
    const { stablecoinPriceById } = await load([makeAsset({ id: "usds-sky", symbol: "USDS", price: 1, priceConfidence: "high",
      priceSource, agreeSources: priceSource.split("+"), ...(upstreamKeys && { upstreamKeys }) })]);
    const mark = stablecoinPriceById.marketMarks?.get("usds-sky");
    if (!mark) return expect(confidence).toBeUndefined();
    const mai = dexRow("1", { ...mark, stablecoinId: "usds-sky" });
    // Proven or not, the mark vetoes its anchor venue.
    expect(hasIndependentNavMarkLineage(mai, dexRow("2", { stablecoinId: "usdc-circle", priceUsd: 1, observedAtSec: NOW_SEC, source: "bitstamp" }))).toBe(false);
    const { sources } = buildPrimarySourceCandidates({ id: "mai-qidao", symbol: "MIMATIC" }, { cgPrice: 1, cgObservedAt: NOW_SEC, dexAggregateQuote: {
      stablecoin_id: "mai-qidao", dex_price_usd: 1, aggregateObservedAt: NOW_SEC, source_pool_count: 1, source_total_tvl: 5e7, ...getDexGroupLineage([mai]) },
    } as unknown as PrimaryCollectedQuotes, { nowSec: NOW_SEC });
    expect(computePriceConsensus(sources, 1, 50)?.confidence).toBe(confidence);
  });

  it("values a closed-session leg by a local-fetch consensus only when it is multi-source", async () => {
    const at = Date.parse("2026-11-14T01:00:00Z") / 1000;
    const quote = computePriceConsensus([
      { source: "kraken", weight: 2, price: 1.05, observedAt: at - 60, observedAtMode: "local_fetch" },
      { source: "coingecko", weight: 1, price: 1.051, observedAt: at - 30, observedAtMode: "upstream" },
    ], 1.05, 100)!;
    expect(quote).toMatchObject({ observedAt: at - 60, observedAtMode: "local_fetch" });
    const { stablecoinPriceById } = await load([makeAsset({ id: "eurc-circle", price: quote.price, priceSource: quote.source, agreeSources: quote.agreeSources, priceConfidence: quote.confidence, priceObservedAt: quote.observedAt, priceObservedAtMode: quote.observedAtMode })], at);
    expect(stablecoinPriceById.get("eurc-circle")).toBeCloseTo(1.0505);
    expect(getClosedReferenceDexValuation(stablecoinPriceById, "eurc-circle", at)?.mark).toMatchObject({ observedAtSec: at - 60, corroboration: "multi-source" });
    const { corroboration: _, ...singleSource } = stablecoinPriceById.marketMarks!.get("eurc-circle")!;
    expect(getClosedReferenceDexValuation(Object.assign(new Map(stablecoinPriceById), { marketMarks: new Map([["eurc-circle", singleSource]]) }), "eurc-circle", at)?.mark).toBeNull();
  });

  it("admits fresh observed soft primaries only as comparison anchors", async () => {
    const { stablecoinPriceById, primaryPriceById, stablecoinPriceProvenanceById } = await load([
      makeAsset({ id: "mai-qidao", price: 0.996 }), makeAsset({ id: "usda-alpha-partner", price: 0.92, priceObservedAt: NOW_SEC - 1_800 }),
      makeAsset({ id: "pathusd-bridge", price: 0.999 }), makeAsset({ id: "wars-argentine-peso", price: 0.0006 }),
      makeAsset({ id: "stale", price: 1, priceObservedAt: NOW_SEC - 1_801 }), makeAsset({ id: "future", price: 1, priceObservedAt: NOW_SEC + 1 }),
      makeAsset({ id: "unclocked", price: 1, priceObservedAt: undefined, priceUpdatedAt: undefined }),
      makeAsset({ id: "null-market-clock", price: 1, priceObservedAt: null, priceUpdatedAt: NOW_SEC }),
      makeAsset({ id: "nominal", price: 1, priceSource: "protocol-par" }), makeAsset({ id: "invalid", price: Number.NaN }),
      makeAsset({ id: "zero", price: 0 }), makeAsset({ id: "fallback", price: 1, priceConfidence: "fallback" }),
      makeAsset({ id: "cached", price: 1, priceSource: "cached" }),
    ]);
    expect(primaryPriceById).toEqual(new Map([["mai-qidao", 0.996], ["usda-alpha-partner", 0.92], ["pathusd-bridge", 0.999], ["wars-argentine-peso", 0.0006]]));
    expect([stablecoinPriceById.size, stablecoinPriceProvenanceById.size]).toEqual([0, 0]);
  });

  it.each([
    ["admits a fresh guarded protocol-redeem NAV price for a navToken", "susn-noon", 1.2241, "fresh", -60],
    ["rejects the cached-rate NAV degradation lane for a navToken", "susn-noon", 1.2241, "cached", -60],
    ["rejects a stale guarded NAV price for a navToken", "susn-noon", 1.2241, "stale", -1_801],
    ["rejects a future-dated guarded NAV price for a navToken", "susn-noon", 1.2241, "future", 3_600],
    ["does not admit a protocol-redeem price for a non-navToken", "usdc-circle", 1.0001, "non-nav", -60],
  ] as const)("%s", async (_title, id, price, scenario, clockOffset) => {
    const source = scenario === "cached" ? "protocol-redeem-cached-rate" : "protocol-redeem";
    const asset = makeAsset({
      id, price, priceSource: source, priceConfidence: scenario === "cached" ? "low" : "high",
      agreeSources: [source], priceUpdatedAt: NOW_SEC + clockOffset, priceObservedAt: NOW_SEC + clockOffset,
    });
    const { stablecoinPriceById, stablecoinMcapById, stablecoinPriceProvenanceById } = await load([asset]);
    if (scenario === "fresh") {
      expect(stablecoinPriceById.get(id)).toBe(price);
      expect(stablecoinMcapById).toEqual(new Map([[id, 1_000_000]]));
    } else {
      expect(stablecoinPriceById.has(id)).toBe(false);
    }
    if (scenario === "future") expect(stablecoinPriceProvenanceById.has(id)).toBe(false);
  });

  it("omits nonpositive circulating amounts without dropping trusted prices", async () => {
    const maps = await load([
      makeAsset({ id: "zero", price: 1, circulating: { peggedUSD: 0 }, priceConfidence: "high", agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
      makeAsset({ id: "negative", price: 1, circulating: { peggedUSD: -1 }, priceConfidence: "high", agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
    ]);
    expect([maps.stablecoinMcapById, maps.stablecoinPriceById]).toEqual([new Map(), new Map([["zero", 1], ["negative", 1]])]);
    expect(maps.stablecoinPriceProvenanceById.get("zero")).toEqual({ referencePriceSourceId: "coingecko", referencePriceObservedAt: NOW_SEC - 60 });
  });

  it("withholds malformed lenient-cache agreeSources per asset without aborting healthy siblings", async () => {
    const actual = await vi.importActual<typeof import("../../../lib/stablecoins-cache")>("../../../lib/stablecoins-cache");
    const raw = JSON.stringify({
      peggedAssets: [
        makeAsset({ id: "eurc-circle", price: 1.13, priceSource: "coingecko+kraken", priceConfidence: "high", agreeSources: {} as never }),
        makeAsset({ id: "usdt-tether", price: 1, priceSource: "coingecko+kraken", priceConfidence: "high", agreeSources: ["coingecko", {} as never, "kraken"] }),
        makeAsset({ id: "usdc-circle", price: 1, priceSource: "kraken+coinbase", priceConfidence: "high", agreeSources: ["kraken", "coinbase"] }),
      ],
    });
    loadStablecoinsCache.mockImplementation((db, opts) => actual.loadStablecoinsCache(db, { ...opts, preloadedCache: { value: raw, updatedAt: NOW_SEC } }));
    const { stablecoinPriceById, primaryPriceById, stablecoinMcapById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect([stablecoinPriceById.has("eurc-circle"), stablecoinPriceById.has("usdt-tether"), primaryPriceById.has("eurc-circle"), primaryPriceById.has("usdt-tether")]).toEqual([false, false, false, false]);
    expect([stablecoinPriceById.get("usdc-circle"), stablecoinPriceById.marketMarks?.has("usdc-circle"), stablecoinMcapById.size]).toEqual([1, true, 3]);
  });

  it("returns empty price, provenance and market-cap maps when the cache is unavailable", async () => {
    loadStablecoinsCache.mockResolvedValue({ kind: "error", reason: "missing-cache", updatedAt: null } satisfies StablecoinsCacheLoadResult);
    expect(await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC)).toEqual({
      stablecoinPriceById: new Map(), primaryPriceById: new Map(),
      stablecoinMcapById: new Map(), stablecoinPriceProvenanceById: new Map(),
    });
  });
});
