import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { SOLANA_MINT_BY_ID } from "../enrich-prices-pass-common";
import * as contracts from "../enrich-prices-defillama-pass";
import * as jupiter from "../enrich-prices-jupiter-pass";
import * as exclusions from "../../../lib/defillama-contract-quote-exclusions";
import { runShortLivedPriceRefresh } from "../price-short-lived-refresh";
import { resolveStablecoinPriceGapReviews } from "../../../lib/stablecoin-publication-coverage";
import { makePeggedAsset } from "./_fixtures";

beforeEach(() => {
  vi.spyOn(contracts, "runDlContractPasses").mockResolvedValue(noContracts);
  vi.spyOn(jupiter, "runJupiterPass").mockResolvedValue(empty);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const empty = { resolved: 0, failures: [] };
const noContracts = { ...empty, pass1: 0, pass1b: 0 };
const absent = (id: string) => makePeggedAsset({ id, price: null });
const address = "coingecko-onchain-address";
const pair = [address, "defillama-contract"];
const priced = (id: string, source: string) => makePeggedAsset({
  id, price: 1, priceSource: source, priceConfidence: "fallback", priceObservedAt: 1_800_000_000,
});

describe("short-lived fallback refresh", () => {
  it("refreshes missing and owned rows serially without mutating publication", async () => {
    const isExcluded = exclusions.isDefiLlamaContractQuoteExcluded;
    vi.spyOn(exclusions, "isDefiLlamaContractQuoteExcluded")
      .mockImplementation(id => id === "iusd-indigo-protocol" || isExcluded(id));
    const undated = makePeggedAsset({ id: "alusdb-alchemix", price: 0.99, priceSource: "defillama",
      priceConfidence: "single-source", priceSyncedAt: 1_800_000_000, address: "ethereum:0xwrong" });
    const assets = [
      priced("m-m0", "defillama-contract"), priced("xo-exodus", "jupiter"),
      priced("usdc-circle", "coingecko"), absent("usdk-kast"),
      undated, { ...undated, id: "iusd-indigo-protocol" }, absent("not-tracked"),
    ];
    vi.mocked(contracts.runDlContractPasses).mockImplementation(async (cohort) => {
      expect(cohort.map((asset) => asset.id)).toEqual(["m-m0", "usdk-kast", undated.id]);
      expect(cohort[2].address).toBeUndefined();
      expect(cohort.every((asset) => asset.price == null)).toBe(true);
      Object.assign(cohort[0], { price: 0.997, priceSource: "defillama-contract", priceConfidence: "single-source",
        priceObservedAt: 1_800_000_010, priceObservedAtMode: "upstream" });
      return { resolved: 1, failures: [], pass1: 1, pass1b: 0 };
    });
    vi.mocked(jupiter.runJupiterPass).mockImplementation(async (cohort) => {
      expect(cohort.map((asset) => asset.id)).toEqual(["xo-exodus", "usdk-kast"]);
      Object.assign(cohort[0], { price: 0.999, priceSource: "jupiter", priceConfidence: "fallback",
        priceObservedAt: 1_800_000_020, priceObservedAtMode: "local_fetch" });
      return { resolved: 1, failures: [] };
    });
    const chainRpcs = new Map();
    const result = await runShortLivedPriceRefresh({ assets, jupiterApiKey: "test-key", chainRpcs });
    expect(contracts.runDlContractPasses).toHaveBeenCalledBefore(vi.mocked(jupiter.runJupiterPass));
    expect(jupiter.runJupiterPass).toHaveBeenCalledWith(expect.any(Array), undefined, undefined,
      expect.any(AbortSignal), "test-key", chainRpcs, undefined);
    expect(result.observations).toEqual([
      { id: "m-m0", source: "defillama-contract", price: 0.997, observedAt: 1_800_000_010, observedAtMode: "upstream" },
      { id: "xo-exodus", source: "jupiter", price: 0.999, observedAt: 1_800_000_020, observedAtMode: "local_fetch" },
    ]);
    expect([assets[0].price, assets[1].price, assets[3].price]).toEqual([1, 1, null]);
  });

  it("skips reviewed gaps unless owned and current, retaining unreviewed corroboration and M/XO", async () => {
    expect([...resolveStablecoinPriceGapReviews(["m-m0", "xo-exodus"], Date.UTC(2026, 9, 16) / 1000).activeById.keys()]).toEqual([]);
    const reviewedGapIds = new Set(["m-m0", "xo-exodus", "usdk-kast", "usda-avalon", "dllr-sovryn", "usdn-smardex", "aid-gaib"]);
    await runShortLivedPriceRefresh({
      assets: [
        priced("m-m0", "coingecko+defillama-contract"), priced("xo-exodus", "coingecko+jupiter"),
        absent("usdk-kast"),
        { ...priced("usda-avalon", "defillama-contract"), price: null },
        { ...priced("dllr-sovryn", "jupiter"), price: null },
        { ...priced("usdn-smardex", "defillama-contract+jupiter"), priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: null },
        { ...priced("usdo-openeden", address), agreeSources: pair },
        { ...priced("aid-gaib", address), agreeSources: pair },
        { ...priced("usdt-tether", address), priceConfidence: "low", consensusSources: pair },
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
      undefined, undefined, expect.any(AbortSignal), undefined, undefined, undefined,
    );
  });

  it.each([false, true])("checks exact mints after recovery without spending its deadline (stall %s)", async stall => {
    vi.mocked(jupiter.runJupiterPass).mockRestore();
    const slot = 1_800_000_540;
    vi.useFakeTimers({ now: slot * 1000 });
    const ids = ["usdc-circle", "usdt-tether", "usdg-paxos", "ausd-agora", "usdk-kast", "pyusd-paypal",
      "jupusd-jupiter", "usdu-unitas", "fdusd-first-digital", "usds-sky", "usdp-paxos",
      "cash-phantom", "dusd-standx", "usdtb-ethena", "usx-solstice"];
    const mint = (id: string) => SOLANA_MINT_BY_ID.get(id)!;
    const assets = ids.map(id => ({ ...priced(id, "coingecko"), priceConfidence: "single-source" as const,
      priceObservedAtMode: "upstream" as const }));
    const rescue = "xo-exodus";
    const rpc = (result: number) => ({ jsonrpc: "2.0", id: 1, result });
    const fetch = mockFetch([
      { match: "api.jup.ag", body: Object.fromEntries([rescue, ...ids].map((id, i) => [mint(id), {
        usdPrice: .998, decimals: i === 2 ? 9 : 6, blockId: 5000 + i, liquidity: i === 3 ? null : 50000,
      }])) },
      { match: "solana.com", matchBody: "getSlot", body: rpc(5050) },
      { match: "solana.com", matchBody: "[5000]", body: rpc(slot - 10) },
      { match: "solana.com", respond: () => stall ? { stall: true } : Response.json(rpc(slot - 20)) },
    ]);
    const cohort = [...assets, { ...assets[0], id: "m-m0" }, { ...assets[0], id: "eurc-circle" },
      { ...assets[0], id: "usde-ethena", agreeSources: ["coingecko", "kraken"] }];
    const pending = runShortLivedPriceRefresh({ assets: stall ? [...cohort, absent(rescue)] : cohort,
      syncStartSec: slot, jupiterApiKey: "key", reviewedGapIds: new Set(["eurc-circle"]) });
    await vi.advanceTimersByTimeAsync(21_000);
    const result = await pending;
    expect(fetch.getHistory().filter(row => row.url.includes("api.jup.ag"))).toHaveLength(1);
    expect(fetch.getHistory().filter(row => row.body?.includes("getBlockTime"))).toHaveLength(stall ? 8 : 12);
    if (stall) expect(fetch.getHistory()[0].url).toContain("ids=" + mint(rescue));
    expect(result.observations.map(row => row.id)).toEqual(stall ? [rescue] : []);
    expect(result.jupiterRefresh).toMatchObject({ failedPasses: [], timedOut: false, checks: { eligible: 15,
      ...(stall ? { admitted: 0, reasons: { deadline: expect.any(Number) } } :
        { admitted: 12, rejected: 2, unknown: 1, reasons: { "rpc-cap": 1 } }) } });
    expect(result.jupiterChecks?.find(row => row.id === ids[0])).toEqual(stall ? undefined :
      { id: ids[0], mint: mint(ids[0]), price: .998, blockId: 5001, observedAt: slot - 20, liquidityUsd: 50000 });
  });

  it("preserves transport failures and continues the independent serial pass", async () => {
    vi.mocked(contracts.runDlContractPasses).mockResolvedValueOnce({ ...noContracts, failures: ["dl-contracts"] });
    const result = await runShortLivedPriceRefresh({ assets: [absent("m-m0")] });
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
      assets: [absent("m-m0")], signal: controller.signal,
    })).rejects.toBe(reason);
    expect(jupiter.runJupiterPass).not.toHaveBeenCalled();
  });
});
