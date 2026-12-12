import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as contracts from "../enrich-prices-defillama-pass";
import * as jupiter from "../enrich-prices-jupiter-pass";
import * as exclusions from "../../../lib/defillama-contract-quote-exclusions";
import { runShortLivedPriceRefresh } from "../price-short-lived-refresh";
import { resolveStablecoinPriceGapReviews } from "../../../lib/stablecoin-publication-coverage";
import { makePeggedAsset } from "./_fixtures";

beforeEach(() => {
  vi.spyOn(contracts, "runDlContractPasses").mockResolvedValue({ resolved: 0, failures: [], pass1: 0, pass1b: 0 });
  vi.spyOn(jupiter, "runJupiterPass").mockResolvedValue({ resolved: 0, failures: [] });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const priced = (id: string, source: string) => makePeggedAsset({
  id, price: 1, priceSource: source, priceConfidence: "fallback", priceObservedAt: 1_800_000_000,
});

describe("short-lived fallback refresh", () => {
  it("refreshes missing and source-owned rows, independently and serially, without changing published rows", async () => {
    const isExcluded = exclusions.isDefiLlamaContractQuoteExcluded;
    vi.spyOn(exclusions, "isDefiLlamaContractQuoteExcluded")
      .mockImplementation(id => id === "iusd-indigo-protocol" || isExcluded(id));
    const undated = makePeggedAsset({ id: "alusdb-alchemix", price: 0.99, priceSource: "defillama",
      priceConfidence: "single-source", priceSyncedAt: 1_800_000_000, address: "ethereum:0xwrong" });
    const assets = [
      priced("m-m0", "defillama-contract"), priced("xo-exodus", "jupiter"),
      priced("usdc-circle", "coingecko"), makePeggedAsset({ id: "usdk-kast", price: null }),
      undated, { ...undated, id: "iusd-indigo-protocol" }, makePeggedAsset({ id: "not-tracked", price: null }),
    ];
    const order: string[] = [];
    vi.mocked(contracts.runDlContractPasses).mockImplementation(async (cohort) => {
      order.push("contract");
      expect(cohort.map((asset) => asset.id)).toEqual(["m-m0", "usdk-kast", undated.id]);
      expect(cohort[2].address).toBeUndefined();
      expect(cohort.every((asset) => asset.price == null)).toBe(true);
      Object.assign(cohort[0], { price: 0.997, priceSource: "defillama-contract", priceConfidence: "single-source",
        priceObservedAt: 1_800_000_010, priceObservedAtMode: "upstream" });
      return { resolved: 1, failures: [], pass1: 1, pass1b: 0 };
    });
    vi.mocked(jupiter.runJupiterPass).mockImplementation(async (cohort) => {
      order.push("jupiter");
      expect(cohort.map((asset) => asset.id)).toEqual(["xo-exodus", "usdk-kast"]);
      Object.assign(cohort[0], { price: 0.999, priceSource: "jupiter", priceConfidence: "fallback",
        priceObservedAt: 1_800_000_020, priceObservedAtMode: "local_fetch" });
      return { resolved: 1, failures: [] };
    });
    const chainRpcs = new Map();
    const result = await runShortLivedPriceRefresh({ assets, jupiterApiKey: "test-key", chainRpcs });
    expect(order).toEqual(["contract", "jupiter"]);
    expect(jupiter.runJupiterPass).toHaveBeenCalledWith(expect.any(Array), undefined, undefined,
      expect.any(AbortSignal), "test-key", chainRpcs);
    expect(result.observations).toEqual([
      { id: "m-m0", source: "defillama-contract", price: 0.997, observedAt: 1_800_000_010, observedAtMode: "upstream" },
      { id: "xo-exodus", source: "jupiter", price: 0.999, observedAt: 1_800_000_020, observedAtMode: "local_fetch" },
    ]);
    expect(assets[0].price).toBe(1);
    expect(assets[1].price).toBe(1);
    expect(assets[3].price).toBeNull();
  });

  it("skips reviewed gaps with stale or merely corroborating labels, keeps current source-owned/corroborated rows, and keeps missing M/XO unreviewed", async () => {
    expect([...resolveStablecoinPriceGapReviews(["m-m0", "xo-exodus"], Date.UTC(2026, 9, 16) / 1000).activeById.keys()]).toEqual([]);
    const reviewedGapIds = new Set(["m-m0", "xo-exodus", "usdk-kast", "usda-avalon", "dllr-sovryn", "usdn-smardex", "aid-gaib"]);
    await runShortLivedPriceRefresh({
      assets: [
        priced("m-m0", "coingecko+defillama-contract"), priced("xo-exodus", "coingecko+jupiter"),
        makePeggedAsset({ id: "usdk-kast", price: null }),
        { ...priced("usda-avalon", "defillama-contract"), price: null },
        { ...priced("dllr-sovryn", "jupiter"), price: null },
        { ...priced("usdn-smardex", "defillama-contract+jupiter"), priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: null },
        { ...priced("usdo-openeden", "coingecko-onchain-address"), agreeSources: ["coingecko-onchain-address", "defillama-contract"] },
        { ...priced("aid-gaib", "coingecko-onchain-address"), agreeSources: ["coingecko-onchain-address", "defillama-contract"] },
        { ...priced("usdt-tether", "coingecko-onchain-address"), priceConfidence: "low", consensusSources: ["coingecko-onchain-address", "defillama-contract"] },
        { ...priced("usdc-circle", "coingecko"), priceConfidence: "single-source", consensusSources: ["coingecko", "defillama-contract", "jupiter"] },
      ],
      reviewedGapIds,
    });
    expect(contracts.runDlContractPasses).toHaveBeenCalledWith(
      ["m-m0", "usdo-openeden", "usdt-tether"].map((id) => expect.objectContaining({ id, price: null })),
      undefined, expect.any(AbortSignal), undefined,
    );
    expect(jupiter.runJupiterPass).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "xo-exodus", price: null })],
      undefined, undefined, expect.any(AbortSignal), undefined, undefined,
    );
  });

  it("preserves transport failures and continues the independent serial pass", async () => {
    vi.mocked(contracts.runDlContractPasses).mockResolvedValueOnce({ resolved: 0, failures: ["dl-contracts"], pass1: 0, pass1b: 0 });
    const result = await runShortLivedPriceRefresh({ assets: [makePeggedAsset({ id: "m-m0", price: null })] });
    expect(result.contractRefresh.failedPasses).toEqual(["dl-contracts"]);
    expect(jupiter.runJupiterPass).toHaveBeenCalledOnce();
    expect(result.observations).toEqual([]);
  });

  it("propagates caller cancellation instead of reporting an upstream failure", async () => {
    const controller = new AbortController();
    const reason = new Error("slot lost");
    vi.mocked(contracts.runDlContractPasses).mockImplementationOnce(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(runShortLivedPriceRefresh({
      assets: [makePeggedAsset({ id: "m-m0", price: null })], signal: controller.signal,
    })).rejects.toBe(reason);
    expect(jupiter.runJupiterPass).not.toHaveBeenCalled();
  });
});
