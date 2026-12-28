import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockWorkerFixture } from "../../../test-helpers/cron";
import type * as FetchRetry from "../../../lib/fetch-retry";
import type * as OnchainSupply from "../supplemental-assets/onchain-supply";
import type * as EvmRpc from "../../../lib/evm-rpc";
import type { PriceCacheEntry } from "../../../lib/price-cache";
import type { PeggedAsset } from "../enrich-prices-shared";
import type { CoinGeckoMcapData } from "../supplemental-assets/shared";
import syzusd from "@shared/data/stablecoins/coins/syzusd-yuzu.json";
import yzusd from "@shared/data/stablecoins/coins/yzusd-yuzu.json";
import dusd from "@shared/data/stablecoins/coins/dusd-dialectic.json";
import ybold from "@shared/data/stablecoins/coins/ybold-yearn.json";
import bold from "@shared/data/stablecoins/coins/bold-liquity.json";
import susdc from "@shared/data/stablecoins/coins/susdc-spark-v1.json";
import armusdcs from "@shared/data/stablecoins/coins/armusdcs-wintermute.json";
import krusdc from "@shared/data/stablecoins/coins/krusdc-keyrock.json";
import usdc from "@shared/data/stablecoins/coins/usdc-circle.json";

const mocks = vi.hoisted(() => ({ resolveNav: vi.fn(), onChainMcap: vi.fn(), evmCall: vi.fn(), fetchPrices: vi.fn() }));

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => mockWorkerFixture({
  stablecoins: [syzusd, yzusd, ybold, bold, susdc, armusdcs, krusdc, { ...usdc, contracts: [] }, dusd].map((meta) => ({ ...meta, flags: { ...meta.flags, pegCurrency: "USD" } })),
}));
vi.mock("../../../lib/fetch-retry", async (importOriginal) => ({
  ...(await importOriginal<typeof FetchRetry>()),
  fetchTextWithRetry: mocks.fetchPrices,
}));
vi.mock("../../../lib/authoritative-price-sources", async () => {
  const { getFreshSingleSourceNavParentId } = await import("../../../lib/authoritative-price-sources/erc4626-nav");
  return { getFreshSingleSourceNavParentId, resolveVaultNavSupplyPrice: (...args: unknown[]) => mocks.resolveNav(...args) };
});
vi.mock("../../../lib/evm-rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof EvmRpc>()),
  fetchEvmCallHexAtBlock: (...args: unknown[]) => mocks.evmCall(...args),
}));
vi.mock("../supplemental-assets/onchain-supply", async (importOriginal) => ({
  ...(await importOriginal<typeof OnchainSupply>()),
  fetchCuratedAggregateOnChainMcap: async () => null,
  fetchOnChainMcap: (...args: unknown[]) => mocks.onChainMcap(...args),
}));

import { FIAT_CG_NAV_PARENT_METAS, fetchFiatCoinGeckoTokens } from "../supplemental-assets/fiat-cg";
import { resolveVaultNavSupplyPrice } from "../../../lib/authoritative-price-sources/erc4626-nav";

const NOW_SEC = 1_793_268_940;
const nowSec = () => NOW_SEC;
const YUZU_PLASMA_KEY = "plasma:0x6695c0f8706c5ace3bdf8995073179cca47926dc";
const contractQuote = { price: 0.999, timestamp: NOW_SEC - 60, confidence: 1, symbol: "yzUSD" };
const llamaPrices = (coins: Record<string, object> = {}) => ({
  response: Response.json({ coins }), body: JSON.stringify({ coins }),
});
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);
  mocks.fetchPrices.mockReset().mockResolvedValue(llamaPrices());
});
afterEach(() => { vi.restoreAllMocks(); });
const parentQuote = (ageSec: number, usd = 1): CoinGeckoMcapData => ({
  "yuzu-usd": { usd, usd_market_cap: 50_000_000, last_updated_at: nowSec() - ageSec },
});
// Preferred supply keeps the unpriced Spark row even when the mocked five-vault read fails.
const onlyWithheldSpark = [expect.objectContaining({
  id: susdc.id, price: null, circulating: {}, supplySource: "onchain-supply-withheld",
})];
const parentPassed = () => (mocks.resolveNav.mock.calls[0]![1] as ReadonlyMap<string, PeggedAsset>);

describe("fiat-cg NAV supply valuation from an admitted same-run parent (K-033)", () => {
  beforeEach(() => {
    mocks.resolveNav.mockReset().mockImplementation(async (id: string, parents: ReadonlyMap<string, PeggedAsset>) =>
      id === "syzusd-yuzu" && parents.has("yzusd-yuzu") ? { price: 1.05, source: "coingecko", confidence: "single-source" } : null);
    mocks.onChainMcap.mockReset().mockImplementation(async (_meta: unknown, price: number) => ({
      mcap: 1_000_000 * price, nativeSupply: 1_000_000, supplySource: "onchain-total-supply", observedAt: nowSec() - 30,
      chainCirculating: { Plasma: { chainId: "plasma", current: 1_000_000 * price } },
    }));
  });

  it("values Makina dUSD supply with its clocked Ethereum contract when CoinGecko is stalled", async () => {
    const key = `ethereum:${dusd.contracts[0].address}`;
    const quote = { price: 1.059, timestamp: NOW_SEC - 60, confidence: 1, symbol: "DUSD" };
    mocks.fetchPrices.mockResolvedValue(llamaPrices({ [key]: quote }));
    const coins = { [dusd.geckoId]: { usd: 1.056, last_updated_at: NOW_SEC - 8 * 86400 } };
    const tokens = await fetchFiatCoinGeckoTokens(coins);

    expect(mocks.fetchPrices.mock.calls[0]?.[0]).toContain(key);
    expect(tokens.find(({ id }) => id === dusd.id)).toMatchObject({
      priceSource: "defillama-contract", supplySource: "onchain-total-supply",
      circulating: { peggedUSD: 1_000_000 * quote.price },
      valuationPriceUsd: quote.price, valuationObservedAtSec: quote.timestamp,
    });
    expect((await fetchFiatCoinGeckoTokens(coins, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, null)).some(({ id }) => id === dusd.id)).toBe(false);
  });

  it("admits syzUSD supply from its batched direct CoinGecko parent", async () => {
    expect(FIAT_CG_NAV_PARENT_METAS.map((meta) => [meta.id, meta.geckoId])).toEqual([
      ["yzusd-yuzu", "yuzu-usd"], ["bold-liquity", "liquity-bold-2"], ["usdc-circle", "usd-coin"],
    ]);
    mocks.fetchPrices.mockResolvedValue(llamaPrices({ [YUZU_PLASMA_KEY]: contractQuote }));
    const [asset] = await fetchFiatCoinGeckoTokens(parentQuote(60));
    expect(parentPassed().get("yzusd-yuzu")).toEqual({
      id: "yzusd-yuzu", name: yzusd.name, symbol: yzusd.symbol, price: 1, priceSource: "coingecko",
      priceConfidence: "single-source", priceObservedAt: nowSec() - 60, priceObservedAtMode: "upstream",
      priceSyncedAt: expect.any(Number),
    });
    expect(asset).toMatchObject({ id: "syzusd-yuzu", circulating: { peggedUSD: 1_050_000 }, supplySource: "onchain-total-supply" });
    expect(asset!.price ?? null).toBeNull();
  });

  it("values syzUSD stock from its exact Plasma parent quote when direct CoinGecko is stale", async () => {
    mocks.fetchPrices.mockResolvedValue(llamaPrices({ [YUZU_PLASMA_KEY]: contractQuote }));
    mocks.resolveNav.mockImplementation(resolveVaultNavSupplyPrice);
    mocks.evmCall.mockReset().mockResolvedValue(`0x${(1_050n * 10n ** 15n).toString(16).padStart(64, "0")}`);
    const [asset] = await fetchFiatCoinGeckoTokens(parentQuote(901));

    expect(mocks.fetchPrices.mock.calls[0]?.[0]).toContain(YUZU_PLASMA_KEY);
    expect(mocks.fetchPrices.mock.calls[0]?.[0]).not.toContain("monad:");
    expect(parentPassed().get(yzusd.id)).toMatchObject({
      price: contractQuote.price, priceSource: "defillama-contract", priceConfidence: "single-source",
      priceObservedAt: contractQuote.timestamp, priceObservedAtMode: "upstream",
    });
    expect(asset).toMatchObject({
      id: syzusd.id, circulating: { peggedUSD: 1_000_000 * (1.05 * contractQuote.price) },
      supplySource: "onchain-total-supply",
      valuationPriceUsd: 1.05 * contractQuote.price, valuationObservedAtSec: contractQuote.timestamp,
    });
    expect(asset!.price ?? null).toBeNull();
  });

  it.each([
    { timestamp: undefined }, { timestamp: NOW_SEC - 3 * 3600 - 1 }, { timestamp: NOW_SEC + 601 },
    { symbol: "SYZUSD" }, { confidence: 0.79 }, { price: 5 }, { price: 1 },
  ])("rejects a failed exact-contract parent admission (%j)", async (invalid) => {
    mocks.fetchPrices.mockResolvedValue(llamaPrices({
      [YUZU_PLASMA_KEY]: { ...contractQuote, ...invalid },
      "coingecko:yuzu-usd": { price: 1, symbol: "yzUSD", confidence: 1 },
    }));
    expect(await fetchFiatCoinGeckoTokens({})).toEqual(onlyWithheldSpark);
    expect(parentPassed().has(yzusd.id)).toBe(false);
  });

  it("rejects a repeated contract placeholder for both yzUSD and krUSDC", async () => {
    const keyrockKey = `arc:${krusdc.contracts[0]!.address}`;
    const placeholder = { ...contractQuote, price: 0.999123 };
    mocks.fetchPrices.mockResolvedValue(llamaPrices({
      [YUZU_PLASMA_KEY]: placeholder,
      [keyrockKey]: { ...placeholder, symbol: krusdc.symbol },
    }));
    expect(await fetchFiatCoinGeckoTokens({})).toEqual(onlyWithheldSpark);
    expect(mocks.fetchPrices.mock.calls[0]?.[0]).toContain(keyrockKey);
    expect(parentPassed().has(yzusd.id)).toBe(false);
  });

  it.each([
    { label: "failed", replayPriceCache: null, admitted: false },
    { label: "empty", replayPriceCache: new Map<string, PriceCacheEntry>(), admitted: true },
    { label: "prior depeg", replayPriceCache: new Map<string, PriceCacheEntry>([[yzusd.id, {
      price: 0.80, source: "curve-onchain", confidence: "high", observedAt: NOW_SEC - 120, updatedAt: NOW_SEC - 120,
    }]]), admitted: false },
  ])("checks the yzUSD fallback with a $label replay cache", async ({ replayPriceCache, admitted }) => {
    mocks.fetchPrices.mockResolvedValue(llamaPrices({ [YUZU_PLASMA_KEY]: contractQuote }));
    await fetchFiatCoinGeckoTokens({}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, replayPriceCache);
    expect(parentPassed().has(yzusd.id)).toBe(admitted);
  });

  it("keeps each vault's parent admission separate", async () => {
    const delayed: PeggedAsset = { id: "yzusd-yuzu", name: "Yuzu USD", symbol: "YZUSD", price: 0.99,
      priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: nowSec() - 1200 };
    const composite: PeggedAsset = { ...delayed, id: usdc.id, priceSource: "coingecko+kraken", priceConfidence: "high", priceObservedAt: nowSec() - 60 };
    const previous = new Map([["yzusd-yuzu", delayed], [usdc.id, composite]]);
    await fetchFiatCoinGeckoTokens({ ...parentQuote(900), "usd-coin": { usd: 1, last_updated_at: nowSec() - 60 } }, undefined, undefined, undefined, undefined, previous);
    expect(parentPassed()).not.toBe(previous);
    expect(parentPassed().get("yzusd-yuzu")).toMatchObject({ price: 1, priceObservedAt: nowSec() - 900 });
    expect(previous.get("yzusd-yuzu")).toBe(delayed);
    const callFor = (id: string) => mocks.resolveNav.mock.calls.find(([childId]) => childId === id)!;
    expect(callFor(armusdcs.id)[1]).toBe(previous);
    expect(callFor(armusdcs.id)[5]).toBe(previous);
    expect(callFor(susdc.id)[1].get(usdc.id)).toMatchObject({ price: 1, priceConfidence: "single-source" });
    expect(previous.get(usdc.id)).toBe(composite);
  });

  it("passes the unchanged previous map when no current parent is admitted", async () => {
    const previous = new Map<string, PeggedAsset>();
    await fetchFiatCoinGeckoTokens({}, undefined, undefined, undefined, undefined, previous);
    expect(parentPassed()).toBe(previous);
  });

  it.each<[string, CoinGeckoMcapData]>([
    ["901-second-old", parentQuote(901)],
    ["future", parentQuote(-3600)],
    ["clockless", { "yuzu-usd": { usd: 1, usd_market_cap: 50_000_000 } }],
    ["invalid-clock", { "yuzu-usd": { usd: 1, last_updated_at: Number.NaN } }],
    ["non-positive", parentQuote(60, 0)],
    ["unreasonable", parentQuote(60, 5)],
  ])("keeps syzUSD supply unavailable for a %s parent quote", async (_label, cgData) => {
    expect(await fetchFiatCoinGeckoTokens(cgData)).toEqual(onlyWithheldSpark);
    expect(parentPassed().has("yzusd-yuzu")).toBe(false);
    expect(mocks.onChainMcap).not.toHaveBeenCalled();
  });

  it("keeps supply unavailable when the parent is admitted but the NAV read fails", async () => {
    mocks.resolveNav.mockResolvedValue(null);
    expect(await fetchFiatCoinGeckoTokens(parentQuote(60))).toEqual(onlyWithheldSpark);
    expect(mocks.onChainMcap).not.toHaveBeenCalled();
  });

  it("keeps supply unavailable when an on-chain supply leg is unreadable", async () => {
    mocks.onChainMcap.mockResolvedValue(null);
    expect(await fetchFiatCoinGeckoTokens(parentQuote(60))).toEqual(onlyWithheldSpark);
  });

  it("does not consult the NAV route when the vault has its own market price", async () => {
    const cgData = { ...parentQuote(60), "staked-yuzu-usd": { usd: 1.04, last_updated_at: nowSec() - 60 } };
    const [asset] = await fetchFiatCoinGeckoTokens(cgData);
    expect(mocks.resolveNav.mock.calls.some(([id]) => id === "syzusd-yuzu")).toBe(false);
    expect(asset).toMatchObject({ price: 1.04, circulating: { peggedUSD: 1_040_000 } });
  });
});

describe.each(["ybold-yearn"])("%s same-run BOLD supply valuation", (id) => {
  beforeEach(() => {
    mocks.resolveNav.mockReset().mockImplementation(resolveVaultNavSupplyPrice);
    mocks.evmCall.mockReset().mockResolvedValue(`0x${(1_087n * 10n ** 15n).toString(16).padStart(64, "0")}`);
    mocks.onChainMcap.mockReset().mockImplementation(async (_meta: unknown, price: number) => ({
      mcap: 1_000_000 * price, supplySource: "onchain-total-supply", observedAt: nowSec() - 30,
      chainCirculating: { Ethereum: { chainId: "ethereum", current: 1_000_000 * price } },
    }));
  });

  it("admits current supply from a fresh BOLD quote despite a stale previous consensus", async () => {
    const previousParent: PeggedAsset = {
      id: bold.id, name: bold.name, symbol: bold.symbol, price: 0.99,
      priceSource: "coingecko+defillama+coingecko-onchain", priceConfidence: "high",
      priceObservedAt: nowSec() - 1200, priceObservedAtMode: "upstream", priceSyncedAt: nowSec(),
    };
    const previous = new Map([[bold.id, previousParent]]);
    const assets = await fetchFiatCoinGeckoTokens({
      [bold.geckoId]: { usd: 1, last_updated_at: nowSec() - 60 },
    }, undefined, undefined, undefined, undefined, previous);
    expect(assets.find((asset) => asset.id === id)).toMatchObject({
      circulating: { peggedUSD: 1_087_000 }, supplySource: "onchain-total-supply",
      supplyObservedAt: nowSec() - 30,
    });
    expect(assets.find((asset) => asset.id === id)!.price ?? null).toBeNull();
    expect(previous.get(bold.id)).toBe(previousParent);
    expect(assets.some((asset) => asset.id === bold.id)).toBe(false);
  });

  it.each(["missing", "fallback", "stale"])("withholds the row for a %s BOLD parent instead of publishing zero supply", async (state) => {
    const previous = new Map<string, PeggedAsset>();
    if (state !== "missing") previous.set(bold.id, {
      id: bold.id, name: bold.name, symbol: bold.symbol, price: 1, priceSource: "coingecko",
      priceConfidence: state === "fallback" ? "fallback" : "high",
      priceObservedAt: nowSec() - (state === "stale" ? 1801 : 60), priceObservedAtMode: "upstream",
      priceSyncedAt: nowSec(),
    });
    const assets = await fetchFiatCoinGeckoTokens({}, undefined, undefined, undefined, undefined, previous);
    expect(assets.find((asset) => asset.id === id)).toBeUndefined();
    expect(mocks.onChainMcap).not.toHaveBeenCalled();
    expect(mocks.evmCall).not.toHaveBeenCalled();
  });
});
