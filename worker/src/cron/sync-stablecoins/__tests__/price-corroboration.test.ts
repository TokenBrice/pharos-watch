import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import * as enrichment from "../enrich-prices";
import { stampPriceMetadata } from "../price-metadata";
import * as supplyRestore from "../supply-restore";
import * as dlPass from "../enrich-prices-defillama-pass";
import * as cmcPass from "../enrich-prices-cmc-pass";
import * as jupiterPass from "../enrich-prices-jupiter-pass";
import * as dexPass from "../enrich-prices-dexscreener-pass";
import * as cgLvPass from "../enrich-prices-coingecko-low-volume-pass";
import * as shortLived from "../price-short-lived-refresh";
import * as progress from "../enrich-prices-progress";
import * as lifecycle from "../../../lib/pricing-provider-lifecycle";
import * as addressProviders from "../../../lib/address-price-providers";
import { runPriceDexRefresh } from "../price-dex-refresh";
import { setCacheIfNewer } from "../../../lib/db-cache";
import {
  DEX_REFRESH_CACHE_KEY,
  PRICE_CORROBORATION_OBSERVATIONS_KEY,
  filterStageablePriceObservations,
  loadPriceCorroborationObservations,
  writePriceCorroborationObservations,
} from "../price-corroboration-observations";
import type { PeggedAsset } from "../enrich-prices";
import { buildPriceCorroborationCohort, isPriceCorroborationSlot, summarizePriceCorroboration, type PriceCorroborationResult, runPriceCorroboration } from "../price-corroboration";
import { makePeggedAsset } from "./_fixtures";

const SLOT = 1_800_000_540;
const MOVE_QUOTE = { id: "moveusd-cfx", source: "dexscreener-exact", chain: "solana", target: "3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm", price: 0.9993, observedAt: null, observedAtMode: "unknown" as const, recentActivity: { evidence: "positive-volume-m5" as const, collectedAt: SLOT } };
const mockPublished = (assets: PeggedAsset[]) => vi.spyOn(supplyRestore, "loadPreviousStablecoinsById")
  .mockResolvedValue({ previousAssetsById: new Map(assets.map((a) => [a.id, a])), cacheState: { state: "ok" } });
const openCacheDb = () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  return { sqlite, db: createSqliteD1(sqlite) };
};

describe("hourly price corroboration", () => {
  it("restores curated fallback hints without changing published rows and preserves original missing priority", async () => {
    const published = [
      makePeggedAsset({ id: "susd1plus-lorenzo", symbol: "sUSD1+", price: 0.99, priceSource: "coinmarketcap", priceConfidence: "fallback", priceObservedAt: 1_800_000_000 }),
      makePeggedAsset({ id: "a7a5-old-vector", symbol: "A7A5", price: null, geckoId: "wrong-generation" }),
      makePeggedAsset({ id: "usdv-solomon", symbol: "USDv", price: null, geckoId: "wrong-generation" }),
    ];
    const original = structuredClone(published);
    const load = mockPublished(published);
    const stop = new Error("collection inspected"), collect = vi.spyOn(enrichment, "enrichMissingPrices").mockRejectedValue(stop);
    try {
      await expect(runPriceCorroboration({ db: {} as D1Database, syncStartSec: 1_800_000_540, chainRpcs: new Map() })).rejects.toBe(stop);
      const args = collect.mock.calls[0];
      expect(args[0]).toHaveLength(2);
      expect(args[0][0]).toMatchObject({ cmcSlug: "lorenzo-staked-usd1", navToken: true, price: null });
      expect(args[0][1]).toMatchObject({ id: "a7a5-old-vector", geckoId: "a7a5", price: null });
      expect(args[1]).toMatchObject({ originalMissingPriceIds: new Set(["a7a5-old-vector"]) });
      expect(published).toEqual(original);
    } finally { load.mockRestore(); collect.mockRestore(); }
  });

  it.each([false, true])("stages only fetched observations (fresh quote: %s)", async (hasQuote) => {
    const { sqlite, db } = openCacheDb();
    const previous = makePeggedAsset({
      id: "usdt-tether", price: 1, priceSource: "coinmarketcap", priceConfidence: "fallback",
      priceObservedAt: 1_799_999_900, priceObservedAtMode: "upstream", agreeSources: ["coinmarketcap"], consensusSources: ["coinmarketcap"],
    });
    const previousLoad = mockPublished([previous]);
    let capturedProbes: PeggedAsset[] = [];
    const collect = vi.spyOn(enrichment, "enrichMissingPrices").mockImplementation(async (assets) => {
      capturedProbes = structuredClone(assets);
      if (hasQuote) Object.assign(assets[0], { price: 0.999, priceSource: "coinmarketcap", priceConfidence: "fallback", priceObservedAt: 1_800_000_000, priceObservedAtMode: "local_fetch" });
      return {} as Awaited<ReturnType<typeof enrichment.enrichMissingPrices>>;
    });
    try {
      await runPriceCorroboration({ db, syncStartSec: 1_800_000_000 });
      expect(collect).toHaveBeenCalledTimes(1);
      expect(capturedProbes).toEqual([expect.objectContaining({ id: "usdt-tether", price: null, priceSource: undefined, priceConfidence: null, priceObservedAt: null, priceObservedAtMode: null, agreeSources: [], consensusSources: [] })]);
      const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(PRICE_CORROBORATION_OBSERVATIONS_KEY);
      expect(JSON.parse(String(row?.value))).toEqual(hasQuote ? [{ id: "usdt-tether", source: "coinmarketcap", price: 0.999, observedAt: 1_800_000_000, observedAtMode: "local_fetch" }] : []);
      expect(previous.price).toBe(1);
    } finally { previousLoad.mockRestore(); collect.mockRestore(); sqlite.close(); }
  });

  it.each(["missing", "malformed", "error"] as const)("preserves staging and avoids providers when published cache is %s", async (state) => {
    const load = vi.spyOn(supplyRestore, "loadPreviousStablecoinsById").mockResolvedValue({ previousAssetsById: new Map(), cacheState: state === "error" ? { state, message: "read failed" } : { state } });
    const collect = vi.spyOn(enrichment, "enrichMissingPrices"), db = { prepare: vi.fn() } as unknown as D1Database;
    try {
      await expect(runPriceCorroboration({ db, syncStartSec: 1_800_000_540 })).rejects.toThrow("valid published stablecoins cache");
      expect(collect).not.toHaveBeenCalled();
      expect(db.prepare).not.toHaveBeenCalled();
    } finally { load.mockRestore(); collect.mockRestore(); }
  });

  it("makes a 15-minute quote usable at the next publication by collecting at :09 and skips unreachable quotes", async () => {
    const { sqlite, db } = openCacheDb(), hour = 1_800_000_000, slot09 = hour + 9 * 60, pub = hour + 17 * 60;
    const local15m = { id: "usdt-tether", source: "coingecko-onchain-address", price: 1, observedAtMode: "local_fetch" as const };
    try {
      await writePriceCorroborationObservations(db, [{ ...local15m, observedAt: hour + 60 }], hour);
      expect((await loadPriceCorroborationObservations(db, pub)).summary.discarded.sourceExpired).toBe(1);
      await writePriceCorroborationObservations(db, [{ ...local15m, observedAt: slot09 }], slot09);
      expect((await loadPriceCorroborationObservations(db, pub)).summary).toMatchObject({ eligibleObservationCount: 1, minimumFreshnessHeadroomSec: 7 * 60 });
      const filtered = filterStageablePriceObservations([
        { id: "a7a5-old-vector", source: "defillama-contract", price: 0.0124, observedAt: slot09 - 2 * 3600, observedAtMode: "upstream" },
        { id: "a7a5-old-vector", source: "defillama-contract", price: 0.0124, observedAt: slot09 - (3 * 3600 - 300), observedAtMode: "upstream" },
        { id: "a7a5-old-vector", source: "defillama-contract", price: 0.0124, observedAt: slot09, observedAtMode: "local_fetch" },
        { id: "gbpm-mento", source: "mento-fpmm", price: 1.32, observedAt: slot09, observedAtMode: "upstream" },
        { id: "aznd-mu-digital", source: "curve-thin-onchain", price: 0.999, observedAt: slot09, observedAtMode: "upstream" },
      ], slot09);
      expect(filtered).toEqual([{ id: "a7a5-old-vector", source: "defillama-contract", price: 0.0124, observedAt: slot09 - 2 * 3600, observedAtMode: "upstream" }]);
      expect(filterStageablePriceObservations([{ id: "svzchf-frankencoin", source: "defillama-contract", price: 1.19, observedAt: slot09, observedAtMode: "upstream" }], slot09)).toMatchObject([{ chain: "ethereum" }]);
      await writePriceCorroborationObservations(db, filtered, slot09 + 1);
      expect((await loadPriceCorroborationObservations(db, pub)).summary).toMatchObject({ eligibleObservationCount: 1, minimumFreshnessHeadroomSec: 52 * 60 });
    } finally { sqlite.close(); }
  });

  it("writes a rollback-readable DEX collection clock and admits only a matching activity receipt", async () => {
    const { sqlite, db } = openCacheDb(), now = SLOT, observation = MOVE_QUOTE;
    try {
      await writePriceCorroborationObservations(db, [observation], now);
      const wire = JSON.parse(String(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(PRICE_CORROBORATION_OBSERVATIONS_KEY)?.value))[0];
      expect(wire).toEqual({ ...observation, observedAt: now, observedAtMode: "local_fetch" });
      for (const age of [60, 360, 899]) expect((await loadPriceCorroborationObservations(db, now + age)).byId.get(observation.id)).toEqual([observation]);
      expect((await loadPriceCorroborationObservations(db, now + 900)).byId.size).toBe(0);
      for (const invalid of [{ ...wire, observedAt: now + 1 }, { ...wire, observedAtMode: "upstream" }, { ...wire, target: "" }]) {
        sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(JSON.stringify([invalid]), PRICE_CORROBORATION_OBSERVATIONS_KEY);
        expect((await loadPriceCorroborationObservations(db, now + 60)).summary.discarded.unknownTime).toBe(1);
      }
    } finally { sqlite.close(); }
  });

  it("reads legacy DexScreener summaries and rejects impossible acknowledgements", async () => {
    const { sqlite, db } = openCacheDb(), legacy = { cohortSize: 1, attemptedBatches: 1, resolved: 0, failed: false };
    for (const [index, [extra, accepted]] of ([[{}, true], [{ acknowledgedCohort: 1, acknowledgedBatches: 1, errorClasses: ["timeout"] }, true],
      [{ acknowledgedCohort: 2 }, false], [{ acknowledgedBatches: 2 }, false]] as const).entries()) {
      const at = 1_800_000_000 + index, row = { ...legacy, ...extra };
      await setCacheIfNewer(db, DEX_REFRESH_CACHE_KEY, JSON.stringify({ observations: [], dexScreenerSummary: row }), at);
      expect((await loadPriceCorroborationObservations(db, at + 1)).summary.dexScreenerSummary).toEqual(accepted ? row : undefined);
    }
    sqlite.close();
  });

  it("does not over-claim :09 coverage for fallback assets outside its cohort or failed batches", async () => {
    const { sqlite, db } = openCacheDb(), slot = SLOT;
    const refreshed = MOVE_QUOTE, hourly = { ...MOVE_QUOTE, id: "usdt-tether", chain: "ethereum", target: "0xdac17f958d2ee523a2206206994597c13d831ec7" };
    const cmcFallback = makePeggedAsset({ id: "usdt-tether", symbol: "USDT", price: 1, priceSource: "coinmarketcap", priceConfidence: "fallback", priceObservedAt: slot - 60 });
    const missing = makePeggedAsset({ id: "usdaf-asymmetry", symbol: "USDaf", price: null });
    const spies = [
      mockPublished([cmcFallback, missing, makePeggedAsset({ id: refreshed.id, symbol: "MOVEUSD", price: null })]),
      vi.spyOn(progress, "loadFxRatesForPriceBounds").mockResolvedValue(undefined),
      vi.spyOn(lifecycle, "isProviderCircuitAllowed").mockResolvedValue(true),
      vi.spyOn(lifecycle, "recordProviderOutcomeSafe").mockResolvedValue(undefined),
      vi.spyOn(shortLived, "runShortLivedPriceRefresh").mockResolvedValue({ contractRefresh: { cohortSize: 1, resolved: 0, failedPasses: [], timedOut: false, completedIds: [missing.id] }, jupiterRefresh: { cohortSize: 2, resolved: 0, failedPasses: [], timedOut: false, completedIds: [missing.id] }, observations: [] }),
    ];
    const dexSpy = vi.spyOn(dexPass, "runDexScreenerPass")
      .mockResolvedValueOnce({ resolved: 0, failures: [], diagnostics: [{ source: "dexscreener-exact", stage: "fallback", endpoint: "test", status: 429, ok: false, success: false, errorClass: "rate-limited" }] })
      .mockImplementationOnce(async ([asset]) => {
        asset.price = hourly.price;
        stampPriceMetadata(asset, hourly.source, "fallback", null, "unknown", [hourly.source], undefined, slot);
        return { resolved: 1, failures: [], targetOutcomes: [{ assetId: hourly.id, chain: hourly.chain, target: hourly.target, candidateAt: slot, result: "resolved", recentActivity: hourly.recentActivity }] };
      });
    const addressSpy = vi.spyOn(addressProviders, "collectAddressPriceProviderQuotes").mockResolvedValue({
      quotesByStablecoinId: new Map([[hourly.id, [{ stablecoinId: hourly.id, source: "coingecko-onchain-address", chain: hourly.chain, address: hourly.target, priceUsd: 1, observedAt: slot, observedAtMode: "local_fetch" }]]]),
      diagnostics: [], providerOutcome: "success", attemptedRequests: 1, successfulRequests: 1,
    });
    const dlSpy = vi.spyOn(dlPass, "runDlContractPasses").mockResolvedValue({ resolved: 0, failures: [], pass1: 0, pass1b: 0 });
    const cmcSpy = vi.spyOn(cmcPass, "runCmcPass").mockResolvedValue({ resolved: 0, failures: [] });
    const jupSpy = vi.spyOn(jupiterPass, "runJupiterPass").mockResolvedValue({ resolved: 0, failures: [] });
    const cgSpy = vi.spyOn(cgLvPass, "runCoingeckoLowVolumePass").mockResolvedValue({ resolved: 0, failures: [] });
    try {
      const receipts = (await runPriceDexRefresh({ db, syncStartSec: slot })).sharedRefreshReceipts!;
      expect([receipts.coveredContractIds?.has(missing.id), receipts.coveredContractIds?.has(cmcFallback.id)]).toEqual([true, false]);
      expect([receipts.coveredDexScreenerIds?.has(missing.id), receipts.coveredDexScreenerIds?.has(cmcFallback.id)]).toEqual([undefined, undefined]);
      const quote = { id: missing.id, source: "coingecko-onchain-address", price: 1, chain: "ethereum", target: "0xabc",
        observedAt: slot, observedAtMode: "local_fetch" as const };
      await runPriceCorroboration({ db, syncStartSec: slot, addressProvider: { enabledProviders: "coingecko-onchain-address", cgApiKey: "test" },
        sharedDexRefresh: { ...receipts, coveredAddressIds: new Set([refreshed.id]), observations: [quote, refreshed] } });
      expect(new Set(addressSpy.mock.calls[0][0].targets.map((t) => t.stablecoinId))).toEqual(new Set([hourly.id]));
      const staged = (await loadPriceCorroborationObservations(db, slot)).byId;
      expect([missing.id, refreshed.id, hourly.id].map((id) => staged.get(id))).toEqual([[quote], [refreshed], [hourly, { ...quote, id: hourly.id, target: hourly.target }]]);
      expect([dlSpy, jupSpy].map((s) => s.mock.calls[0]?.[0].map((a) => a.id))).toEqual([[cmcFallback.id], [cmcFallback.id]]);
      expect(dexSpy.mock.calls[1]?.[0].map((a) => a.id)).toEqual([cmcFallback.id, missing.id]);
      expect([cmcSpy, jupSpy, cgSpy].every((s) => s.mock.calls.length === 1)).toBe(true);
    } finally {
      for (const s of [...spies, addressSpy, dexSpy, dlSpy, cmcSpy, jupSpy, cgSpy]) s.mockRestore();
      sqlite.close();
    }
  });

  it("isolates throwing fallback passes when sharedDexRefresh receipts are supplied", async () => {
    const { sqlite, db } = openCacheDb(), slot = SLOT;
    const missing = makePeggedAsset({ id: "usdaf-asymmetry", symbol: "USDaf", price: null });
    const spies = [
      mockPublished([missing]),
      vi.spyOn(progress, "loadFxRatesForPriceBounds").mockResolvedValue(undefined),
      vi.spyOn(dlPass, "runDlContractPasses").mockRejectedValue(new Error("dl-boom")),
      vi.spyOn(cmcPass, "runCmcPass").mockRejectedValue(new Error("cmc-boom")),
      vi.spyOn(jupiterPass, "runJupiterPass").mockResolvedValue({ resolved: 0, failures: [] }),
      vi.spyOn(dexPass, "runDexScreenerPass").mockImplementationOnce(async ([asset]) => {
        asset.price = 0.999;
        stampPriceMetadata(asset, "dexscreener-exact", "fallback", null, "unknown", ["dexscreener-exact"], undefined, slot);
        return {
          resolved: 1,
          failures: [],
          targetOutcomes: [{
            assetId: asset.id,
            chain: "ethereum",
            target: "0x9cf12ccd6020b6888e4d4c4e4c7aca33c1eb91f8",
            candidateAt: slot,
            result: "resolved",
            recentActivity: { evidence: "positive-volume-m5", collectedAt: slot },
          }],
        };
      }),
      vi.spyOn(cgLvPass, "runCoingeckoLowVolumePass").mockResolvedValue({ resolved: 0, failures: [] }),
    ];
    try {
      const result = await runPriceCorroboration({
        db,
        syncStartSec: slot,
        sharedDexRefresh: { observations: [], coveredContractIds: new Set(), coveredJupiterIds: new Set() },
      });
      expect(result.fallbackStats.failedPasses).toEqual(["dl-contracts", "coinmarketcap"]);
      expect(result.fallbackStats.passDex).toBe(1);
      expect(result.cacheEntriesWritten).toBe(1);
    } finally {
      for (const s of spies) s.mockRestore();
      sqlite.close();
    }
  });

  it("runs only for the :09 hourly status-check invocation", () => {
    expect([540, 0, 1440, 2340, 3240, 900, 1800, 2700].map((off) => isPriceCorroborationSlot(1_800_000_000 + off)))
      .toEqual([true, false, false, false, false, false, false, false]);
  });

  it("selects only active missing, fallback, and low-confidence publication rows", () => {
    const at = 1_800_000_000;
    expect(buildPriceCorroborationCohort([
      makePeggedAsset({ id: "a7a5-old-vector", price: null }),
      makePeggedAsset({ id: "nusd-nexus", price: 0.999, priceSource: "defillama-contract", priceConfidence: "fallback", priceObservedAt: at }),
      makePeggedAsset({ id: "m-m0", price: 0.999, priceSource: "coingecko", priceConfidence: "low", priceObservedAt: at }),
      makePeggedAsset({ id: "usdc-circle", price: 1, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: at, consensusSources: ["coingecko"] }),
      makePeggedAsset({ id: "usdt-tether", price: 1, priceSource: "coingecko+binance", priceConfidence: "high", priceObservedAt: at, consensusSources: ["coingecko", "binance"] }),
      makePeggedAsset({ id: "usdv-solomon", price: null }),
      makePeggedAsset({ id: "untracked-token", price: null }),
    ]).map((a) => a.id)).toEqual(["a7a5-old-vector", "nusd-nexus", "m-m0"]);
  });
});

describe("bounded corroboration diagnostics", () => {
  it("retains the failed DexScreener attempt while dropping URLs, credentials and payload text", () => {
    const diagnostic = { source: "coinmarketcap" as const, stage: "fallback" as const, status: 403, ok: false, success: false, endpoint: "provider.example/api?key=secret-token", errorClass: "http-error", errorMessage: "secret-token response body", snippet: "private payload" };
    const result: PriceCorroborationResult = {
      cohortSize: 40, cacheEntriesWritten: 12, addressProviderCount: 1, providerDiagnosticCount: 2,
      fallbackStats: { totalMissing: 40, finalMissing: 28, pass1: 2, pass1b: 1, passCmc: 5, passJupiter: 2, passDex: 0, passCgLowVolume: 2, failedPasses: [],
        providerDiagnostics: [...Array.from({ length: 25 }, () => diagnostic), { ...diagnostic, source: "dexscreener-exact", status: 429, errorClass: "rate-limited", endpoint: "api.dexscreener.com/tokens/v1/base/0xprivate-address", candidateCount: 30 }] },
    };
    const summary = summarizePriceCorroboration(result);
    expect(summary.providerDiagnostics).toHaveLength(20);
    expect(summary.providerDiagnostics[0]).toMatchObject({ source: "dexscreener-exact", chain: "base", status: 429, errorClass: "rate-limited", candidateCount: 30, success: false });
    expect([summary.providerDiagnosticCount, summary.resolvedByPass.defillama]).toEqual([28, 3]);
    const serialized = JSON.stringify(summary);
    for (const forbidden of ["secret-token", "response body", "private payload", "0xprivate-address", "provider.example"]) expect(serialized).not.toContain(forbidden);
  });
});
