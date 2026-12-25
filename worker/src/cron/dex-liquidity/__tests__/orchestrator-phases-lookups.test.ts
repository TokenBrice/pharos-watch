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
import { deriveTokenUsdObservation, getClosedReferenceDexValuation } from "../../../lib/dex-api-token-pricing";
import { USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_USDT_VENUE_KEY } from "../../../lib/usds-uniswap-v4";
import type { DexApiPool } from "../../../lib/dex-api-types";

const NOW_SEC = 1_700_000_000;

function makeAsset(overrides: Partial<StablecoinData> & Pick<StablecoinData, "id" | "price">): StablecoinData {
  return { name: overrides.id, symbol: overrides.id, geckoId: null, pegType: "peggedUSD", pegMechanism: "test",
    priceSource: "coingecko", priceConfidence: "single-source", priceUpdatedAt: NOW_SEC - 60, priceObservedAt: NOW_SEC - 60,
    priceObservedAtMode: "upstream", priceSyncedAt: NOW_SEC - 60, consensusSources: [], agreeSources: ["coingecko"],
    circulating: { peggedUSD: 1_000_000 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {},
    chainCirculating: {}, chains: [], supplySource: undefined, ...overrides } as StablecoinData;
}

describe("loadTrackedStablecoinMaps", () => {
  beforeEach(() => {
    loadStablecoinsCache.mockReset();
  });

  it("retains fresh corroborated NAV prices and rejects fallback-only multi-source tracked prices for CL targets", async () => {
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [
      makeAsset({ id: "slvon-ondo", price: 52.37, priceConfidence: "high", circulating: { peggedUSD: 100, peggedEUR: 250 }, agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
      makeAsset({ id: "susn-noon", price: 1.2055005012280287, priceConfidence: "high", agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] }),
      makeAsset({ id: "usdc-circle", price: 0.42, priceConfidence: "high", priceSource: "dexscreener-address+alchemy-address", agreeSources: ["dexscreener-address", "alchemy-address"] }),
    ] } });
    const { stablecoinPriceById, stablecoinMcapById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect([stablecoinPriceById.get("slvon-ondo"), stablecoinPriceById.get("susn-noon"), stablecoinPriceById.has("usdc-circle")])
      .toEqual([52.37, 1.2055005012280287, false]);
    expect(stablecoinMcapById).toEqual(new Map([["slvon-ondo", 350], ["susn-noon", 1_000_000], ["usdc-circle", 1_000_000]]));
  });

  it.each([
    ["market", "kraken+coinbase", NOW_SEC - 60, true],
    ["clockless", "kraken+coinbase", null, false],
    ["promoted DEX", "kraken+curve-dex", NOW_SEC - 60, false],
    ["slow CG", "coingecko-low-volume+kraken", NOW_SEC - 60, false],
    ["DL contract", "defillama-contract+kraken", NOW_SEC - 60, false],
  ] as const)("keeps original evidence only for a dated independent %s quote", async (_, source, priceObservedAt, admitted) => {
    loadStablecoinsCache.mockResolvedValue({
      kind: "ok", updatedAt: NOW_SEC,
      payload: { peggedAssets: [makeAsset({
        id: "eurc-circle", price: 1.13, priceSource: source, priceObservedAt,
        priceConfidence: "high", agreeSources: source.split("+"),
      })] },
    });
    const { stablecoinPriceById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect(stablecoinPriceById.marketMarks?.get("eurc-circle")).toEqual(admitted
      ? { priceUsd: 1.13, observedAtSec: priceObservedAt, source, observedAtMode: "upstream", corroboration: "multi-source" }
      : undefined);
  });

  it("retains physical dependencies of the trUSD primary price only for Curve pool execution", async () => {
    const asset = makeAsset({ id: "trusd-tori", price: 0.997, priceSource: "coingecko+curve-onchain",
      agreeSources: ["coingecko", "curve-onchain"], priceConfidence: "high" });
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [asset] } });
    const { stablecoinPriceById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect(stablecoinPriceById.marketMarks?.has(asset.id)).toBe(false);
    expect(stablecoinPriceById.curveExecutionMarks?.get(asset.id)?.upstreamKeys).toContain(
      "ethereum:0xd1d954bc94c843815ec7b8119f2de00af27fa6ff",
    );
  });

  it("preserves USDS lineage-scoped market mark for CG+Kraken+uniswap-v4-onchain and blocks same-pool self-valuation", async () => {
    const asset = makeAsset({ id: "usds-sky", symbol: "USDS", price: 0.9998, priceConfidence: "high",
      priceSource: "coingecko+kraken+uniswap-v4-onchain", agreeSources: ["coingecko", "kraken", "uniswap-v4-onchain"] });
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [asset] } });
    const { stablecoinPriceById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect(stablecoinPriceById.marketMarks?.get("usds-sky")).toMatchObject({
      priceUsd: 0.9998, observedAtSec: NOW_SEC - 60, source: asset.priceSource, pricePoolKeys: [USDS_UNISWAP_V4_POOL_KEY],
      upstreamKeys: expect.arrayContaining([USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_USDT_VENUE_KEY, "venue:kraken"]),
    });
    const usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7", usds = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
    const addrMap = new Map([[`ethereum:${usdt}`, "usdt-tether"], [`ethereum:${usds}`, "usds-sky"]]);
    const pool = (poolAddress: string): DexApiPool => ({
      source: "fluid", chain: "ethereum", poolAddress, poolType: "uniswap-v4", tvlUsd: 5e7, volume24hUsd: 1e6,
      feeRate: 0.0005, price: 1.0005, ratioObservedAtSec: NOW_SEC - 30, balances: null,
      tokens: [{ address: usdt, symbol: "USDT", decimals: 6 }, { address: usds, symbol: "USDS", decimals: 18 }],
    });
    expect(deriveTokenUsdObservation(pool(USDS_UNISWAP_V4_POOL_KEY.slice(9)), 0, "usdt-tether", addrMap, new Map(), stablecoinPriceById, NOW_SEC)).toBeNull();
    expect(deriveTokenUsdObservation(pool("0x1111111111111111111111111111111111111111"), 0, "usdt-tether", addrMap, new Map(), stablecoinPriceById, NOW_SEC))
      .toMatchObject({ price: 1.0005 * 0.9998, observedAt: NOW_SEC - 60, counterpartyPrice: { stablecoinId: "usds-sky", pricePoolKeys: [USDS_UNISWAP_V4_POOL_KEY] } });
  });

  it("values a closed-session leg by a local-fetch consensus only when it is multi-source", async () => {
    const at = Date.parse("2026-11-14T01:00:00Z") / 1000;
    const quote = computePriceConsensus([
      { source: "kraken", weight: 2, price: 1.05, observedAt: at - 60, observedAtMode: "local_fetch" },
      { source: "coingecko", weight: 1, price: 1.051, observedAt: at - 30, observedAtMode: "upstream" },
    ], 1.05, 100)!;
    expect(quote).toMatchObject({ observedAt: at - 60, observedAtMode: "local_fetch" });
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: at, payload: { peggedAssets: [makeAsset({
      id: "eurc-circle", price: quote.price, priceSource: quote.source, agreeSources: quote.agreeSources,
      priceConfidence: quote.confidence, priceObservedAt: quote.observedAt, priceObservedAtMode: quote.observedAtMode,
    })] } });
    const { stablecoinPriceById } = await loadTrackedStablecoinMaps({} as D1Database, at);
    expect(stablecoinPriceById.get("eurc-circle")).toBeCloseTo(1.0505);
    expect(getClosedReferenceDexValuation(stablecoinPriceById, "eurc-circle", at)?.mark)
      .toMatchObject({ observedAtSec: at - 60, corroboration: "multi-source" });
    const { corroboration: _, ...singleSource } = stablecoinPriceById.marketMarks!.get("eurc-circle")!;
    const singleSourcePrices = Object.assign(new Map(stablecoinPriceById), { marketMarks: new Map([["eurc-circle", singleSource]]) });
    expect(getClosedReferenceDexValuation(singleSourcePrices, "eurc-circle", at)?.mark).toBeNull();
  });

  it("admits fresh observed soft primaries only as comparison anchors", async () => {
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [
      makeAsset({ id: "mai-qidao", price: 0.996 }), makeAsset({ id: "usda-alpha-partner", price: 0.92, priceObservedAt: NOW_SEC - 1_800 }),
      makeAsset({ id: "pathusd-bridge", price: 0.999 }), makeAsset({ id: "wars-argentine-peso", price: 0.0006 }),
      makeAsset({ id: "stale", price: 1, priceObservedAt: NOW_SEC - 1_801 }), makeAsset({ id: "future", price: 1, priceObservedAt: NOW_SEC + 1 }),
      makeAsset({ id: "unclocked", price: 1, priceObservedAt: undefined, priceUpdatedAt: undefined }),
      makeAsset({ id: "null-market-clock", price: 1, priceObservedAt: null, priceUpdatedAt: NOW_SEC }),
      makeAsset({ id: "nominal", price: 1, priceSource: "protocol-par" }), makeAsset({ id: "invalid", price: Number.NaN }),
      makeAsset({ id: "zero", price: 0 }), makeAsset({ id: "fallback", price: 1, priceConfidence: "fallback" }),
      makeAsset({ id: "cached", price: 1, priceSource: "cached" }),
    ] } });
    const { stablecoinPriceById, primaryPriceById, stablecoinPriceProvenanceById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect([primaryPriceById, stablecoinPriceById.size, stablecoinPriceProvenanceById.size]).toEqual([
      new Map([["mai-qidao", 0.996], ["usda-alpha-partner", 0.92], ["pathusd-bridge", 0.999], ["wars-argentine-peso", 0.0006]]), 0, 0,
    ]);
  });

  it.each([
    ["fresh", "susn-noon", -60], ["cached", "susn-noon", -60], ["stale", "susn-noon", -1_801], ["future", "susn-noon", 3_600], ["non-nav", "usdc-circle", -60],
  ] as const)("protocol-redeem NAV reference admission (%s)", async (scenario, id, offset) => {
    const source = scenario === "cached" ? "protocol-redeem-cached-rate" : "protocol-redeem", price = scenario === "non-nav" ? 1.0001 : 1.2241;
    const asset = makeAsset({ id, price, priceSource: source, priceConfidence: scenario === "cached" ? "low" : "high", agreeSources: [source], priceUpdatedAt: NOW_SEC + offset, priceObservedAt: NOW_SEC + offset });
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [asset] } });
    const { stablecoinPriceById, stablecoinMcapById, stablecoinPriceProvenanceById } = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    if (scenario === "fresh") expect([stablecoinPriceById.get(id), stablecoinMcapById]).toEqual([price, new Map([[id, 1_000_000]])]);
    else expect(stablecoinPriceById.has(id)).toBe(false);
    if (scenario === "future") expect(stablecoinPriceProvenanceById.has(id)).toBe(false);
  });

  it("omits nonpositive circulating amounts without dropping trusted prices", async () => {
    const ok = { price: 1, priceConfidence: "high" as const, agreeSources: ["coingecko", "coingecko-onchain-address", "alchemy-address"] };
    loadStablecoinsCache.mockResolvedValue({ kind: "ok", updatedAt: NOW_SEC, payload: { peggedAssets: [
      makeAsset({ id: "zero", circulating: { peggedUSD: 0 }, ...ok }),
      makeAsset({ id: "negative", circulating: { peggedUSD: -1 }, ...ok }),
    ] } });
    const maps = await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC);
    expect([maps.stablecoinMcapById, maps.stablecoinPriceById]).toEqual([new Map(), new Map([["zero", 1], ["negative", 1]])]);
    expect(maps.stablecoinPriceProvenanceById.get("zero")).toEqual({ referencePriceSourceId: "coingecko", referencePriceObservedAt: NOW_SEC - 60 });
  });

  it("returns empty price, provenance and market-cap maps when the cache is unavailable", async () => {
    loadStablecoinsCache.mockResolvedValue({ kind: "error", reason: "missing-cache", updatedAt: null } satisfies StablecoinsCacheLoadResult);
    expect(await loadTrackedStablecoinMaps({} as D1Database, NOW_SEC)).toEqual({
      stablecoinPriceById: new Map(), primaryPriceById: new Map(), stablecoinMcapById: new Map(), stablecoinPriceProvenanceById: new Map(),
    });
  });
});
