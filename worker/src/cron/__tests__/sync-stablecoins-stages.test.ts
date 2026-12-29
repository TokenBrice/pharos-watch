import { beforeEach, describe, it, expect, vi } from "vitest";
import * as replayCache from "../../lib/price-cache";
import * as evmRpc from "../../lib/evm-rpc";
import { encodeUint256 } from "../../lib/evm-selectors";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { loadReplayPriceCacheForTrustedContinuity as loadReplay, restoreMissingTrackedAssets } from "../sync-stablecoins/supply-restore";
import { writeVaultRateCache } from "../../lib/authoritative-price-sources/rate-cache";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { resetCircuitBreakerStateForTests } from "../../lib/circuit-breaker";
import { mockD1 } from "@shared/test-utils/mock-d1";
import type { CronProgressUpdate } from "../../lib/cron-logger";

const pricingStageMocks = vi.hoisted(() => ({
  fetchAuthoritativeLivePriceOverrides: vi.fn(),
  fetchPrimaryPrices: vi.fn(),
  enrichMissingPrices: vi.fn(),
}));

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/lib/stablecoins/worker-runtime-registry")>();
  const TRACKED_META_BY_ID = new Map(actual.WORKER_TRACKED_META_BY_ID);
  TRACKED_META_BY_ID.set("usdt-tether", {
    ...TRACKED_META_BY_ID.get("usdt-tether"),
    geckoId: "canonical-usdt",
    cmcSlug: "tether",
    flags: { navToken: false },
  } as never);
  TRACKED_META_BY_ID.set("nav-token-test", {
    geckoId: "nav-token",
    cmcSlug: "nav-token",
    flags: { navToken: true },
  } as never);
  TRACKED_META_BY_ID.set("usg-tangent-test", {
    flags: { navToken: false },
    contracts: [
      { chain: "ethereum", address: "0xB1c2Db5d6cA03FCe73dBd304d320bF76C55Ae1B1", decimals: 18 },
    ],
  } as never);
  const ACTIVE_META_BY_ID = new Map(TRACKED_META_BY_ID);
  TRACKED_META_BY_ID.set("frozen-with-contracts-test", {
    flags: { navToken: false },
    contracts: [{ chain: "ethereum", address: "0xfeed", decimals: 6 }],
  } as never);

  return {
    ...actual,
    WORKER_TRACKED_META_BY_ID: TRACKED_META_BY_ID,
    WORKER_ACTIVE_META_BY_ID: ACTIVE_META_BY_ID,
  };
});

vi.mock("../sync-stablecoins/enrich-prices", () => ({
  fetchPrimaryPrices: pricingStageMocks.fetchPrimaryPrices,
  enrichMissingPrices: pricingStageMocks.enrichMissingPrices,
  hasMissingPrice: (asset: { price?: number | null }) =>
    asset.price == null || typeof asset.price !== "number" || asset.price === 0,
}));


vi.mock("../../lib/authoritative-price-sources", async () => ({
  projectPriceDerivation: (await vi.importActual<typeof import("../../lib/authoritative-price-sources/helpers")>(
    "../../lib/authoritative-price-sources/helpers",
  )).projectPriceDerivation,
  createAuthoritativeLivePriceOverrideStats: vi.fn((budgetMs = 10_000) => ({
    budgetMs,
    candidateCount: 0,
    attemptedCount: 0,
    successCount: 0,
    failedCount: 0,
    emptyCount: 0,
    skippedCircuitOpen: 0,
    skippedBudget: 0,
    timedOut: false,
    assetAttempts: [],
  })),
  fetchAuthoritativeLivePriceOverrides: pricingStageMocks.fetchAuthoritativeLivePriceOverrides,
}));

import {
  applyTrackedAssetOverrides,
  computePriceStalenessSummary,
  dedupeCanonicalAssets,
  filterStructurallyValidAssets,
  normalizeChainCirculating,
} from "../sync-stablecoins/phase-helpers";
import { TRACKED_ASSET_ADDRESS_OVERRIDES } from "../sync-stablecoins/tracked-asset-overrides";
import { runStablecoinsPricingStage } from "../sync-stablecoins/stages";
import type { PeggedAsset, PrimaryPriceResult } from "../sync-stablecoins/enrich-prices";
import { makePrimaryPriceResultFixture } from "../sync-stablecoins/__tests__/_fixtures";

function makePricedAsset(): PeggedAsset {
  return {
    id: "usdt-tether",
    name: "Tether",
    symbol: "USDT",
    pegType: "peggedUSD",
    circulating: { peggedUSD: 1_000_000 },
    chainCirculating: {},
    chains: ["Ethereum"],
  };
}

function makePrimaryPriceResult(syncStartSec: number): PrimaryPriceResult {
  return makePrimaryPriceResultFixture({
    observedAt: syncStartSec - 30,
    observedAtBySource: { coingecko: syncStartSec - 30 },
    observedAtModeBySource: { coingecko: "upstream" },
  });
}

describe("sync-stablecoins stage helpers", () => {
  const syncStartSec = 1_800_000_000;
  const priceDb = () => mockD1([{ match: "price_cache", rows: [] }]);
  const noFx = { fxFallbackRates: undefined, validationReferences: undefined };
  const prices = () => ({ results: new Map([["usdt-tether", makePrimaryPriceResult(syncStartSec)]]),
    stats: {}, providerDiagnostics: [] });
  beforeEach(() => {
    pricingStageMocks.fetchPrimaryPrices.mockReset();
    pricingStageMocks.enrichMissingPrices.mockReset();
    pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mockReset();

    pricingStageMocks.fetchPrimaryPrices.mockResolvedValue({
      results: new Map(),
      stats: {},
      providerDiagnostics: [],
    });
    pricingStageMocks.enrichMissingPrices.mockResolvedValue({
      totalMissing: 0,
      pass1: 0,
      pass1b: 0,
      passCmc: 0,
      passJupiter: 0,
      passDex: 0,
      passCgLowVolume: 0,
      finalMissing: 0,
      failedPasses: [],
      providerDiagnostics: [],
    });
    pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mockResolvedValue(new Map());
  });

  it.each([false, true])("reuses primary-path authoritative overrides during shared price completion (replay failed=%s)", async (failed) => {
    const assets = [makePricedAsset()];
    const authoritativeOverrides = new Map([
      [
        "usdt-tether",
        {
          price: 0.998,
          source: "protocol-redeem",
          confidence: "high",
          observedAt: syncStartSec - 15,
          observedAtMode: "upstream",
        },
      ],
    ]);
    pricingStageMocks.fetchPrimaryPrices.mockResolvedValue(prices());
    pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mockResolvedValue(authoritativeOverrides);

    const chainRpcs = new Map(), replay = new Map(), db = priceDb();
    const read = vi.spyOn(replayCache, "getPriceCache").mockResolvedValue(replay);
    if (failed) read.mockRejectedValueOnce(new Error());
    const replayPriceCache = await loadReplay(db, true).catch(() => null);
    const result = await runStablecoinsPricingStage({
      chainRpcs, replayPriceCache, db,
      assets,
      previousAssetsById: new Map(),
      syncStartSec,
      ...noFx,
    });

    expect("priceCacheEntries" in result ? result.metadata.authoritativeOverrideCount : null).toBe(1);
    expect("priceCacheEntries" in result ? result.metadata.authoritativeOverrideCounts : null).toEqual({
      fetched: 1,
      admitted: 1,
      repaired: 0,
      finalWinning: 1,
    });
    expect(pricingStageMocks.fetchAuthoritativeLivePriceOverrides).toHaveBeenCalledTimes(2);
    for (const call of pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mock.calls) {
      expect(call[3].chainRpcs).toBe(chainRpcs);
    }
    const first = pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mock.calls[0][3];
    expect(first.localRepairOnly).toBeUndefined();
    expect(first.priceCache).toBe(replay);
    expect(read).toHaveBeenCalledTimes(failed ? 2 : 1);
    read.mockRestore();
    expect(pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mock.calls[1][3].localRepairOnly).toBe(true);
    expect(assets[0]).toMatchObject({
      price: 0.998,
      priceSource: "protocol-redeem",
      priceSelectedSource: "protocol-redeem",
      priceConfidence: "high",
      priceObservedAt: syncStartSec - 15,
      priceObservedAtMode: "upstream",
    });
  });

  describe("primary path for contract-NAV-only Lorenzo sUSD1+", () => {
    const ID = "susd1plus-lorenzo", USD1 = "usd1-world-liberty-financial";
    const NAV_RAW = 1_035_593_290_000_000_000n;
    const run = async (quote: { price: number; source: string }, nav: bigint | "skipped", usd1 = "binance+coingecko") => {
      const now = Math.floor(Date.now() / 1000);
      const actual = await vi.importActual<typeof import("../../lib/authoritative-price-sources")>("../../lib/authoritative-price-sources");
      const read = vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async () => `0x${encodeUint256(nav === "skipped" ? 0n : nav)}`);
      pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mockImplementation(async (...args: Parameters<typeof actual.fetchAuthoritativeLivePriceOverrides>) => {
        if (nav !== "skipped") return actual.fetchAuthoritativeLivePriceOverrides(...args);
        const stats = args[3]?.stats;
        if (stats) stats.skippedBudget += 1;
        return new Map();
      });
      const result = (price: number, source: string) => makePrimaryPriceResultFixture({
        price, source, selectedSource: source.split("+")[0], confidence: source.includes("+") ? "high" : "single-source",
        candidateSources: source.split("+"), agreeSources: source.split("+"),
        allPrices: Object.fromEntries(source.split("+").map((key) => [key, price])), observedAt: now - 30,
      });
      pricingStageMocks.fetchPrimaryPrices.mockResolvedValue({
        results: new Map([[USD1, result(0.9994, usd1)], [ID, result(quote.price, quote.source)]]), stats: {}, providerDiagnostics: [],
      });
      const row = (id: string, symbol: string): PeggedAsset => ({ ...makePricedAsset(), id, name: symbol, symbol, navToken: id === ID });
      const lorenzo = row(ID, "sUSD1+");
      const { db, sqlite } = createLatestSchemaSqlite();
      try {
        const stage = await runStablecoinsPricingStage({ db, assets: [row(USD1, "USD1"), lorenzo], previousAssetsById: new Map(), syncStartSec: now, ...noFx });
        if (!("priceCacheEntries" in stage)) throw new Error("Expected a completed pricing stage");
        return { lorenzo, cached: stage.priceCacheEntries.filter(({ id }) => id === ID), usd1Cached: stage.priceCacheEntries.some(({ id }) => id === USD1),
          stats: stage.metadata.authoritativeOverrideStats };
      } finally { sqlite.close(); read.mockRestore(); }
    };

    const quotes = [{ price: 1.009, source: "coingecko" }, { price: 1.0656, source: "dexscreener-exact" }];
    it.each(quotes.flatMap((quote) => ([
      ["single-source USD1", quote, NAV_RAW, "coingecko"],
      ["a zero NAV", quote, 0n, undefined],
      ["an out-of-bounds NAV", quote, 10_000_001_000_000_000_000n, undefined],
      ["a skipped override", quote, "skipped", undefined],
    ] as const)))("withholds the price on %s with market quote %j", async (_case, quote, nav, usd1) => {
      const { lorenzo, cached, usd1Cached } = await run(quote, nav, usd1);
      expect(lorenzo.price).toBeNull();
      expect(cached).toEqual([]);
      expect(usd1Cached).toBe(true);
    });

    it.each(quotes)("publishes the live NAV product and keeps the $source quote as a comparison", async (quote) => {
      const { lorenzo, cached, stats } = await run(quote, NAV_RAW);
      expect(lorenzo).toMatchObject({ price: 1.03559329 * 0.9994, priceSource: "protocol-redeem" });
      expect(cached).toMatchObject([{ price: 1.03559329 * 0.9994, source: "protocol-redeem" }]);
      expect(stats.displacedMarketComparisons).toMatchObject([{ assetId: ID, marketPrice: quote.price, marketSource: quote.source }]);
    });

    it("clears carried NAV prices on restored primary rows so tombstones withhold and open circuits revalue at fresh USD1", async () => {
      const now = Math.floor(Date.now() / 1000);
      const actual = await vi.importActual<typeof import("../../lib/authoritative-price-sources")>("../../lib/authoritative-price-sources");
      const nativeSupply = {
        supplySource: "onchain-total-supply" as const,
        supplyObservedAtKind: "pinned-state" as const,
        circulating: { peggedUSD: 79_970_000 },
        chainCirculating: {
          BSC: { chainId: "bsc", current: 79_969_850 },
          Ethereum: { chainId: "ethereum", current: 140 },
          Plume: { chainId: "plume", current: 10 },
        },
        chains: ["BSC", "Ethereum", "Plume"],
      };
      const result = (price: number, source: string) => makePrimaryPriceResultFixture({
        price, source, selectedSource: source.split("+")[0], confidence: "high",
        candidateSources: source.split("+"), agreeSources: source.split("+"),
        allPrices: Object.fromEntries(source.split("+").map((key) => [key, price])), observedAt: now - 30,
      });

      const runRestored = async (
        priorPrice: { price: number; priceSource: string; priceConfidence: "high" | "low"; ageSec: number },
        mode: "tombstone" | "open-circuit-cached-rate",
      ) => {
        resetCircuitBreakerStateForTests();
        const prevLorenzo: PeggedAsset = {
          ...makePricedAsset(), id: ID, name: "sUSD1+", symbol: "sUSD1+", navToken: true, ...nativeSupply,
          supplyObservedAt: now - priorPrice.ageSec,
          price: priorPrice.price, priceSource: priorPrice.priceSource, priceConfidence: priorPrice.priceConfidence,
          priceObservedAt: now - priorPrice.ageSec, priceObservedAtMode: "upstream",
          agreeSources: [priorPrice.priceSource], consensusSources: [priorPrice.priceSource],
        };
        const restoredLorenzo = restoreMissingTrackedAssets([], new Map([[ID, prevLorenzo]]), now).assets.find(({ id }) => id === ID)!;
        const usd1: PeggedAsset = { ...makePricedAsset(), id: USD1, name: "USD1", symbol: "USD1" };
        pricingStageMocks.fetchPrimaryPrices.mockResolvedValue({
          results: new Map([[USD1, result(0.98, "binance+coingecko")]]), stats: {}, providerDiagnostics: [],
        });
        pricingStageMocks.fetchAuthoritativeLivePriceOverrides.mockImplementation(
          async (...args: Parameters<typeof actual.fetchAuthoritativeLivePriceOverrides>) => actual.fetchAuthoritativeLivePriceOverrides(...args),
        );
        const read = vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async () => `0x${encodeUint256(0n)}`);
        const { db, sqlite } = createLatestSchemaSqlite();
        try {
          if (mode === "tombstone") {
            await writeVaultRateCache(db, new Map([[ID, { rate: 0, observedAt: now - 60 }]]), now);
          } else {
            await writeVaultRateCache(db, new Map([[ID, { rate: 1.035, observedAt: now - 300 }]]), now);
            sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
              `circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`,
              JSON.stringify({ state: "open", consecutiveFailures: 5, lastFailureAt: now - 30, lastSuccessAt: null, openedAt: now - 30 }),
              now - 30,
            );
          }
          const stage = await runStablecoinsPricingStage({
            db, assets: [usd1, restoredLorenzo], previousAssetsById: new Map([[ID, prevLorenzo]]), syncStartSec: now, ...noFx,
          });
          if (!("priceCacheEntries" in stage)) throw new Error("Expected a completed pricing stage");
          return { lorenzo: restoredLorenzo, cached: stage.priceCacheEntries.filter(({ id }) => id === ID) };
        } finally {
          sqlite.close();
          read.mockRestore();
          resetCircuitBreakerStateForTests();
        }
      };

      // Tombstone blocks carried 14m live and 3h cached-rate NAV prices from surviving or re-entering price_cache.
      for (const prior of [
        { price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high" as const, ageSec: 840 },
        { price: 1.035, priceSource: "protocol-redeem-cached-rate", priceConfidence: "low" as const, ageSec: 10_800 },
      ]) {
        const res = await runRestored(prior, "tombstone");
        expect(res.lorenzo, prior.priceSource).toMatchObject({ supplyRestored: true, circulating: { peggedUSD: 79_970_000 }, price: null });
        expect(res.cached, prior.priceSource).toEqual([]);
      }

      // Open circuit with cached 1.035 rate and fresh USD1 at $0.98 revalues to $1.0143 instead of keeping old $1.035.
      const openCircuit = await runRestored(
        { price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high", ageSec: 840 },
        "open-circuit-cached-rate",
      );
      expect(openCircuit.lorenzo).toMatchObject({
        supplyRestored: true,
        circulating: { peggedUSD: 79_970_000 },
        price: 1.035 * 0.98,
        priceSource: "protocol-redeem-cached-rate",
        priceConfidence: "low",
      });
      expect(openCircuit.cached).toEqual([]);
    });
  });

  it("keeps inline GeckoTerminal disabled without reporting a synthetic work stage", async () => {
    const assets = [makePricedAsset()];
    pricingStageMocks.fetchPrimaryPrices.mockResolvedValue(prices());
    const reportProgress = vi.fn(async (_update: CronProgressUpdate) => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected pricing transport"));
    try {
      const result = await runStablecoinsPricingStage({
        db: priceDb(),
        assets,
        previousAssetsById: new Map(),
        syncStartSec,
        ...noFx,
        reportProgress,
      });

      expect(assets[0].price).toBe(1);
      expect("priceCacheEntries" in result ? result.metadata.gtProbe.stats : null).toMatchObject({
        inlineDisabled: true,
        isolationReason: "worker-memory-boundary",
      });
      const updates = reportProgress.mock.calls.map(([update]) => update);
      const outerStages = ["price-enrichment", "price-enrichment-primary-complete", "price-enrichment-overrides", "price-validation"];
      expect(updates.map((update) => update.stage).filter((stage) => outerStages.includes(stage ?? ""))).toEqual(outerStages);
      expect(updates.some((update) => update.stage === "price-enrichment-gt-probe-disabled" || update.metadata?.subphase === "gt-probe-disabled")).toBe(false);
      expect(updates.find((update) => update.stage === "price-enrichment-overrides")?.metadata).toMatchObject({
        gtProbe: { inlineDisabled: true, isolationReason: "worker-memory-boundary" },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("quarantines malformed and supply-invalid rows per asset while keeping observed zero supply", () => {
    const assets: unknown[] = [
      { id: "usdt-tether", name: "USDT", symbol: "USDT", circulating: { peggedUSD: 1 } },
      { id: "usdc-circle", name: "Broken", circulating: { peggedUSD: 1 } },
      { id: null, name: "Broken", symbol: "BRK", circulating: { peggedUSD: 1 } },
      null,
      "primitive-row",
      { id: "empty", name: "Empty", symbol: "E", circulating: {} },
      { id: "negative", name: "Negative", symbol: "N", circulating: { peggedUSD: -10 } },
      { id: "overflow", name: "Overflow", symbol: "O", circulating: { peggedUSD: 1e308, peggedEUR: 1e308 } },
      { id: "zero", name: "Zero", symbol: "Z", circulating: { peggedUSD: 0 }, circulatingPrevDay: { peggedUSD: -1 } },
    ];

    const { validAssets, droppedMalformedAssets, quarantined, invalidHistoryIds } = filterStructurallyValidAssets(assets);

    expect(validAssets.map((asset) => asset.id)).toEqual(["usdt-tether", "zero"]);
    // An invalid historical bucket drops to absence without quarantining the observed current supply.
    expect(validAssets[1]).toMatchObject({ circulating: { peggedUSD: 0 }, circulatingPrevDay: null });
    expect(invalidHistoryIds).toEqual(["zero"]);
    expect(droppedMalformedAssets).toBe(7);
    expect(quarantined).toEqual([
      { index: 1, id: "usdc-circle", reason: "name-or-symbol-invalid" },
      { index: 2, id: null, reason: "id-missing" },
      { index: 3, id: null, reason: "row-not-object" },
      { index: 4, id: null, reason: "row-not-object" },
      { index: 5, id: "empty", reason: "circulating-absent" },
      { index: 6, id: "negative", reason: "circulating-negative-bucket" },
      { index: 7, id: "overflow", reason: "circulating-overflow" },
    ]);
  });

  it("normalizes chain peg buckets without turning empty observations into zero", () => {
    const assets = [
      {
        id: "usdt-tether",
        chainCirculating: {
          ethereum: {
            current: { peggedUSD: 10, peggedEUR: 15 },
            circulatingPrevDay: { peggedUSD: 8, peggedEUR: 7 },
            circulatingPrevWeek: 9,
          },
          tron: { current: {}, circulatingPrevDay: { peggedUSD: 100 } },
          stellar: { current: { peggedUSD: 50 }, circulatingPrevDay: {}, circulatingPrevWeek: { peggedUSD: 0 }, circulatingPrevMonth: { peggedUSD: -3 } },
          sei: { circulatingPrevDay: { peggedUSD: 5 } },
        },
      },
    ] as unknown as never[];

    normalizeChainCirculating(assets);

    const rows = (assets[0] as unknown as { chainCirculating: Record<string, Record<string, unknown>> }).chainCirculating;
    expect(rows.ethereum).toEqual({ current: 25, circulatingPrevDay: 15, circulatingPrevWeek: 9 });
    expect(rows.tron).toEqual({ current: null, circulatingPrevDay: 100 });
    expect(rows.stellar).toEqual({ current: 50, circulatingPrevDay: null, circulatingPrevWeek: 0, circulatingPrevMonth: null });
    expect(rows.sei).toEqual({ current: null, circulatingPrevDay: 5 });
  });

  it("applies curated metadata overrides and address patches", () => {
    const existingAddress = "arbitrum:0x1111111111111111111111111111111111111111";
    const assets = [
      { id: "usdt-tether", geckoId: "wrong-id", cmcSlug: undefined, navToken: true },
      { id: "nav-token-test", geckoId: undefined, cmcSlug: undefined, navToken: false },
      { id: "m-m0", geckoId: undefined, cmcSlug: undefined, navToken: false, address: "" },
      { id: "bean-beanstalk", geckoId: undefined, cmcSlug: undefined, navToken: false, address: "" },
      { id: "bean-beanstalk", geckoId: undefined, cmcSlug: undefined, navToken: false, address: existingAddress },
    ] as unknown as never[];

    applyTrackedAssetOverrides(assets);

    const [usdt, nav, patchedAddress, beanPatched, beanPreserved] = assets as unknown as Array<{
      geckoId?: string;
      cmcSlug?: string;
      navToken?: boolean;
      address?: string;
    }>;

    expect(usdt.navToken).toBe(false);
    expect(usdt.geckoId).toBe("canonical-usdt");
    expect(usdt.cmcSlug).toBe("tether");
    expect(nav.navToken).toBe(true);
    expect(patchedAddress.address).toBe("0x866A2BF4E572CbcF37D5071A7a58503Bfb36be1b");
    expect(beanPatched.address).toBe(TRACKED_ASSET_ADDRESS_OVERRIDES["bean-beanstalk"]);
    expect(beanPreserved.address).toBe(existingAddress);
    const overrideEntries = Object.entries(TRACKED_ASSET_ADDRESS_OVERRIDES);
    expect(overrideEntries.length).toBeGreaterThan(0);
    for (const [, address] of overrideEntries) {
      expect(address.trim()).not.toBe("");
    }
  });

  it("attaches curated contracts from active and frozen tracked metadata", () => {
    const assets = [
      { id: "usg-tangent-test" },
      { id: "frozen-with-contracts-test" },
      { id: "no-meta-test" },
    ] as unknown as never[];

    applyTrackedAssetOverrides(assets);

    const [active, frozen, untracked] = assets as unknown as Array<{
      contracts?: { chain: string; address: string; decimals: number }[];
    }>;

    expect(active.contracts).toEqual([
      { chain: "ethereum", address: "0xB1c2Db5d6cA03FCe73dBd304d320bF76C55Ae1B1", decimals: 18 },
    ]);
    expect(frozen.contracts).toEqual([
      { chain: "ethereum", address: "0xfeed", decimals: 6 },
    ]);
    expect(untracked.contracts).toBeUndefined();
  });

  it("dedupes canonical ID collisions by keeping the richer asset row", () => {
    const assets = [
      {
        id: "usdt-tether",
        symbol: "USDT",
        circulating: { peggedUSD: 100 },
        chainCirculating: { Ethereum: { current: 100, circulatingPrevDay: 100, circulatingPrevWeek: 100, circulatingPrevMonth: 100 } },
        chains: ["Ethereum"],
        price: 1,
      },
      {
        id: "usdt-tether",
        symbol: "USDT",
        circulating: { peggedUSD: 125 },
        chainCirculating: {
          Ethereum: { current: 80, circulatingPrevDay: 80, circulatingPrevWeek: 80, circulatingPrevMonth: 80 },
          Tron: { current: 45, circulatingPrevDay: 45, circulatingPrevWeek: 45, circulatingPrevMonth: 45 },
        },
        chains: ["Ethereum", "Tron"],
        price: 1.0002,
        priceUpdatedAt: 2_000,
      },
      {
        id: "usdc-circle",
        symbol: "USDC",
        circulating: { peggedUSD: 90 },
        chainCirculating: {},
        chains: ["Ethereum"],
        price: 1,
      },
    ] as unknown as never[];

    const result = dedupeCanonicalAssets(assets);

    expect(result.duplicateRows).toBe(1);
    expect(result.affectedIds).toEqual(["usdt-tether"]);
    expect(result.dedupedAssets).toHaveLength(2);
    expect(result.dedupedAssets.find((asset) => asset.id === "usdt-tether")).toMatchObject({
      circulating: { peggedUSD: 125 },
      chains: ["Ethereum", "Tron"],
      price: 1.0002,
    });
  });

  it.each([
    ["flags stale price snapshots when >95% of compared rows are identical", 58, true, (_: unknown, i: number) => ({ id: `coin-${i}`, price: 1 + i * 0.001 }), (row: { price: number }, i: number) => ({ ...row, price: i < 58 ? row.price : row.price + 0.1 })],
    ["does not count same-price rows as stale when observation metadata advances", 0, false, (_: unknown, i: number) => ({
      id: `coin-${i}`,
      price: 1,
      priceObservedAt: 1_700_000_000,
      priceSyncedAt: 1_700_000_010,
      priceSource: "coingecko",
      priceConfidence: "single-source",
    }), (row: { price: number }) => ({ ...row, priceObservedAt: 1_700_000_300, priceSyncedAt: 1_700_000_310 })],
  ] as const)("%s", (_title, identical, stale, previousRow, currentRow) => {
    const previous = Array.from({ length: 60 }, previousRow);
    const current = previous.map(currentRow);

    const summary = computePriceStalenessSummary(previous as never[], current as never[]);

    expect(summary.compared).toBe(60);
    expect(summary.identical).toBe(identical);
    expect(summary.stale).toBe(stale);
  });

  it("counts a frozen republication as identical when only this run's priceSyncedAt advances", () => {
    const observedAt = 1_700_000_000;
    const previous = Array.from({ length: 60 }, (_, i) => ({
      id: `coin-${i}`,
      price: 1,
      priceObservedAt: observedAt,
      priceUpdatedAt: observedAt,
      priceSyncedAt: observedAt,
      priceSource: "defillama",
      priceConfidence: "single-source",
    }));
    const current = previous.map((row) => ({ ...row, priceSyncedAt: observedAt + 900 }));

    const summary = computePriceStalenessSummary(previous as never[], current as never[]);

    expect(summary).toEqual({ compared: 60, identical: 60, stale: true });
  });

  it("does not flag stale when compared population is too small", () => {
    const previous = Array.from({ length: 20 }, (_, i) => ({ id: `coin-${i}`, price: 1 }));
    const current = previous.map((row) => ({ ...row, price: row.price }));

    const summary = computePriceStalenessSummary(previous as never[], current as never[]);

    expect(summary.compared).toBe(20);
    expect(summary.stale).toBe(false);
  });
});
