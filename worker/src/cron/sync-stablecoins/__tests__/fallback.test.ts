/**
 * Integration tests for syncViaCoingeckoFallback (fallback.ts).
 *
 * Uses real registry coverage at the orchestrator and explicit metadata for
 * intake denomination/identity cases. Heavy downstream phases and D1 are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { ACTIVE_META_BY_ID, ACTIVE_STABLECOINS, FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import { FROZEN_SNAPSHOTS, FROZEN_SNAPSHOTS_BY_ID } from "@shared/lib/stablecoins/frozen-snapshots";
import { getCirculatingRawOrNull, getPrevDayRawOrNull, getPrevWeekRawOrNull, getPrevMonthRawOrNull, SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import { buildFallbackAssetsFromCoinGecko, createRunSupplyReader, deriveFallbackCapQuantities } from "../fallback-intake";
import { NAV_PARENT_ONLY_GECKO_IDS } from "../supplemental-assets";
import type { PeggedAsset } from "../enrich-prices";
import type { PreviousStablecoinsLoadResult } from "../supply-restore";
import { normalizeStablecoinsPayload } from "../payload-normalize";
import { MIN_VALID_ASSET_COUNT } from "../../../lib/stablecoin-intake-policy";
import * as structuredLog from "../../../lib/structured-log";
import * as onchainSupply from "../supplemental-assets/onchain-supply";
import * as supplemental from "../supplemental-assets";
import { makePeggedAsset } from "./_fixtures";
import { FIAT_CG_METAS } from "../supplemental-assets/fiat-cg";
import * as transport from "../../../lib/fetch-retry";
import * as circuit from "../../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { writeVaultRateCache } from "../../../lib/authoritative-price-sources/rate-cache";
import * as evmRpc from "../../../lib/evm-rpc";
import { encodeUint256 } from "../../../lib/evm-selectors";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type * as enrichment from "../enrich-prices";
import type * as completion from "../post-enrichment";
import type * as authoritative from "../../../lib/authoritative-price-sources";
import type * as pricing from "../pricing";

const NOW_SEC = 1_700_000_000;
const fixtures = createLatestSchemaFixtureTracker();

// Mocks for the heavy sub-phase modules referenced by fallback.ts

const subPhaseMocks = vi.hoisted(() => ({
  loadPreviousStablecoinsById: vi.fn(async (): Promise<PreviousStablecoinsLoadResult> => ({
    previousAssetsById: new Map<string, PeggedAsset>(),
    cacheState: { state: "missing" },
  })),
  loadFreshFxRates: vi.fn(async () => ({
    fxFallbackRates: undefined,
    validationReferences: undefined,
  })),
  loadReplayPriceCacheForTrustedContinuity: vi.fn(async () => new Map()),
  fetchAuthoritativeLivePriceOverrides: vi.fn<typeof authoritative.fetchAuthoritativeLivePriceOverrides>(async () => new Map()),
  buildPreviousTrustedPriceLookup: vi.fn(() => new Map()),
  prevalidatePrices: vi.fn<typeof pricing.prevalidatePrices>(() => {}),
  checkStablecoinsPriceStaleness: vi.fn(async () => ({
    state: "missing-previous-cache" as string,
    stalenessWarning: false,
    stalenessSummary: null,
    stalenessCheckFailed: false,
    stalenessCheckFailureReason: undefined as string | undefined,
  })),
  enrichMissingPrices: vi.fn<typeof enrichment.enrichMissingPrices>(async () => ({
    totalMissing: 0, pass1: 0, pass1b: 0, passCmc: 0, passJupiter: 0, passDex: 0,
    passCgLowVolume: 0, finalMissing: 0, failedPasses: [],
  })),
  runSharedPriceCompletion: vi.fn<typeof completion.runSharedPriceCompletion>(async () => ({
    authoritativeOverrideStats: {
      budgetMs: 10000, candidateCount: 0, attemptedCount: 0, successCount: 0, failedCount: 0,
      emptyCount: 0, skippedCircuitOpen: 0, skippedBudget: 0, cachedRateFallbacks: 0, timedOut: false,
      assetAttempts: [],
    },
    authoritativeOverrideCount: 0,
    rejectedCount: 0,
    cachedFallbackCount: 0,
    priceCacheEntries: [],
  })),
  fillMissingSupplyHistory: vi.fn(async () => 0),
  validateAndWriteStablecoinsCache: vi.fn(async ({ syncStartSec }: { syncStartSec: number; assets: PeggedAsset[] }) => ({
    written: true,
    skippedBecauseNewer: false,
    cacheKey: "stablecoins",
    syncStartSec,
    responseReadyCacheError: null,
    quarantinedAssets: [],
  })),
  commitReplayPriceCache: vi.fn(async (_input: { entries: { id: string; price: number; source?: string | null }[] }) => null),
  runDepegPipeline: vi.fn(async () => ({
    depegErrorCount: 0,
    depegErrors: [] as string[],
    providerDiagnostics: [] as unknown[],
  })),
  queueTrackedAdditionsNotice: vi.fn(async () => undefined),
}));

vi.mock("../supply-restore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../supply-restore")>()),
  loadPreviousStablecoinsById: subPhaseMocks.loadPreviousStablecoinsById,
  loadReplayPriceCacheForTrustedContinuity: subPhaseMocks.loadReplayPriceCacheForTrustedContinuity,
}));

vi.mock("../fx-loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fx-loader")>()),
  loadFreshFxRates: subPhaseMocks.loadFreshFxRates,
}));

vi.mock("../pricing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pricing")>()),
  buildPreviousTrustedPriceLookup: subPhaseMocks.buildPreviousTrustedPriceLookup,
  prevalidatePrices: subPhaseMocks.prevalidatePrices,
}));

vi.mock("../../../lib/authoritative-price-sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/authoritative-price-sources")>()),
  fetchAuthoritativeLivePriceOverrides: subPhaseMocks.fetchAuthoritativeLivePriceOverrides,
}));
vi.mock("../enrich-prices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../enrich-prices")>()),
  enrichMissingPrices: subPhaseMocks.enrichMissingPrices,
}));
vi.mock("../supplemental-assets/onchain-supply", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../supplemental-assets/onchain-supply")>()),
  fetchCuratedAggregateOnChainMcap: vi.fn(async () => null),
}));
vi.mock("../phase-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phase-helpers")>()),
  fillMissingSupplyHistory: subPhaseMocks.fillMissingSupplyHistory,
}));
vi.mock("../cache-publication", () => ({
  validateAndWriteStablecoinsCache: subPhaseMocks.validateAndWriteStablecoinsCache,
  commitReplayPriceCache: subPhaseMocks.commitReplayPriceCache,
}));
vi.mock("../post-enrichment", () => ({
  isAbortResult: (result: { aborted?: boolean }) => result?.aborted === true,
  runDepegPipeline: subPhaseMocks.runDepegPipeline,
  runSharedPriceCompletion: subPhaseMocks.runSharedPriceCompletion,
}));
vi.mock("../telegram-tracked-additions", () => ({
  isFallbackBackedTrackedBaseline: () => false,
  queueTrackedAdditionsNotice: subPhaseMocks.queueTrackedAdditionsNotice,
}));

// runtime reporter is optional; stub to a no-op
vi.mock("../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime")>()),
  checkStablecoinsPriceStaleness: subPhaseMocks.checkStablecoinsPriceStaleness,
}));

import { syncStablecoins } from "../../sync-stablecoins";
import { restoreFallbackCacheState, syncViaCoingeckoFallback } from "../fallback";

/** Build a CoinGecko mcap payload that returns positive data for the first N
 *  ACTIVE_STABLECOINS that have a geckoId. */
function buildRealCgData(countLimit: number, usdPrice = 1, usdMarketCap = 5_000_000) {
  const data: Record<string, { usd: number; usd_market_cap: number; last_updated_at: number }> = {};
  let included = 0;
  for (const coin of ACTIVE_STABLECOINS) {
    if (!coin.geckoId) continue;
    if (included >= countLimit) break;
    data[coin.geckoId] = { usd: usdPrice, usd_market_cap: usdMarketCap, last_updated_at: NOW_SEC };
    included++;
  }
  return data;
}

describe("syncViaCoingeckoFallback orchestrator", () => {
  const runFallback = (count: number) => syncViaCoingeckoFallback(mockD1([]), buildRealCgData(count), undefined, NOW_SEC);
  const firstWrite = () => subPhaseMocks.validateAndWriteStablecoinsCache.mock.calls[0][0];
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);
    for (const mock of Object.values(subPhaseMocks)) {
      mock.mockClear();
    }
    vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mockReset().mockResolvedValue(null);
  });
  afterEach(() => { fixtures.closeAll(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  // (a) A successful fallback write still fails closed when CoinGecko cannot
  //     cover the exact active registry set.
  it("(a) publishes fallback data but degrades incomplete active-set coverage", async () => {
    const omittedIds = ["usdt-tether", "usdc-circle"];
    const cgData = buildRealCgData(Infinity);
    for (const coin of ACTIVE_STABLECOINS) {
      if (omittedIds.includes(coin.id) && coin.geckoId) delete cgData[coin.geckoId];
    }
    const expectedMissingIds = ACTIVE_STABLECOINS
      .filter((coin) => !coin.geckoId || !cgData[coin.geckoId]
        || NAV_PARENT_ONLY_GECKO_IDS.has(coin.geckoId) || coin.id === "hbd-hive" || coin.id === "xaut-tether" || coin.id === "jltxx-jpmorgan")
      .map((coin) => coin.id).sort();
    const db = mockD1([]);

    const chainRpcs = new Map();
    const result = await syncViaCoingeckoFallback(
      db,
      cgData,
      undefined,
      NOW_SEC,
      undefined, undefined, undefined, undefined, chainRpcs,
    );

    expect(result.status).toBe("degraded");
    expect(typeof result.itemCount).toBe("number");
    expect(result.itemCount).toBeGreaterThan(0);
    expect(result.metadata).toBeTruthy();

    const meta = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(meta.fallbackMode).toBe("coingecko-supply-fallback");
    expect(meta.upstreamFetchOk).toBe(false);
    expect(meta.payloadAccepted).toBe(true);
    expect(meta.cacheWriteSucceeded).toBe(true);
    expect(meta.downstreamSafe).toBe(false);
    expect(meta.capabilities).toMatchObject({ stablecoinsCache: false });
    expect(meta.activePublicationCoverage).toMatchObject({ complete: false });
    const activePriceCoverage = meta.activePriceCoverage as {
      missingPriceCount: number;
      missingActiveIds: string[];
      missingActiveState: unknown[];
    };
    expect(activePriceCoverage.missingActiveIds.slice().sort()).toEqual(expectedMissingIds);
    expect(activePriceCoverage.missingActiveState).toHaveLength(activePriceCoverage.missingPriceCount);
    expect(meta.priceSourceAttemptLedger).toMatchObject({
      version: 1,
      missingActiveIds: expect.any(Array),
      records: [],
    });
    expect(subPhaseMocks.loadReplayPriceCacheForTrustedContinuity).toHaveBeenCalledTimes(1);
    expect(subPhaseMocks.loadFreshFxRates).toHaveBeenCalledTimes(1);
    expect(subPhaseMocks.runSharedPriceCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ priceCache: expect.any(Map), chainRpcs }), "fallback-",
    );
  });

  it.each(["native", "coingecko", "missing", "expired", "incomplete-roster"] as const)(
    "keeps a preferred coin and fresh price after a failed native read with %s prior supply", async (prior) => {
      const meta = ACTIVE_META_BY_ID.get("usyc-hashnote")!;
      const cgData = buildRealCgData(Infinity);
      cgData[meta.geckoId!] = { usd: 1.12, usd_market_cap: 900_000, last_updated_at: NOW_SEC };
      const previous: PeggedAsset = {
        id: meta.id, name: meta.name, symbol: meta.symbol, pegType: "peggedUSD",
        price: 1.05, priceSource: "coingecko", priceObservedAt: NOW_SEC - 60,
        supplySource: prior === "coingecko" ? "coingecko-fallback" : "onchain-total-supply",
        supplyObservedAt: NOW_SEC - (prior === "expired" ? SUPPLEMENTAL_RESTORE_MAX_AGE_SEC + 1 : 60),
        circulating: { peggedUSD: 300 },
        chainCirculating: prior === "incomplete-roster"
          ? { Ethereum: { chainId: "ethereum", current: 300 } }
          : { Ethereum: { chainId: "ethereum", current: 100 }, BSC: { chainId: "bsc", current: 100 }, Solana: { chainId: "solana", current: 100 }, Arc: { chainId: "arc", current: 0 } },
        chains: ["Ethereum", "BSC", "Solana", "Arc"],
      };
      subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
        previousAssetsById: new Map(prior === "missing" ? [] : [[meta.id, previous]]), cacheState: { state: "ok" },
      });
      const log = vi.spyOn(structuredLog, "logWorkerEvent");
      const result = await syncViaCoingeckoFallback(mockD1([]), cgData, undefined, NOW_SEC);
      const write = firstWrite();
      const payload = StablecoinListResponseSchema.parse(normalizeStablecoinsPayload({ peggedAssets: write.assets }, NOW_SEC));
      const published = payload.peggedAssets.find((asset) => asset.id === meta.id);
      expect(write.assets.find((asset) => asset.id === meta.id)?.navToken).toBe(true);
      expect(published).toMatchObject({ id: meta.id, price: 1.12, priceObservedAt: NOW_SEC, pegType: "peggedUSD" });
      expect(payload.peggedAssets.find((asset) => asset.id === "usdt-tether")?.circulating).toEqual({ peggedUSD: 5_000_000 });
      expect(log).toHaveBeenCalledWith(expect.objectContaining({
        event: "preferred-native-supply-unavailable",
        metadata: expect.objectContaining({ stablecoinId: meta.id, reason: "preferred-native-supply-unavailable" }),
      }));
      expect(JSON.parse(JSON.stringify(published))).not.toHaveProperty("supplyUnavailableReason");
      const diagnostic = JSON.parse(result.metadata!).quality.preferredNativeSupply;
      expect(diagnostic.reason).toBe("preferred-native-supply-unavailable");
      expect(diagnostic[prior === "native" ? "restoredIds" : "unavailableIds"].ids).toContain(meta.id);
      if (prior === "native") {
        expect(published).toMatchObject({ supplySource: "onchain-total-supply", supplyObservedAt: NOW_SEC - 60,
          supplyRestored: true, circulating: previous.circulating, chainCirculating: previous.chainCirculating });
        expect(published?.supplyUnavailableReason).toBeUndefined();
      } else {
        expect(published).toMatchObject({ supplySource: "onchain-supply-withheld", circulating: {},
          chainCirculating: { Ethereum: { current: null }, Solana: { current: null } } });
        expect(getCirculatingRawOrNull(published)).toBeNull();
        expect(getPrevDayRawOrNull(published!)).toBeNull();
        expect(getPrevWeekRawOrNull(published!)).toBeNull();
        expect(getPrevMonthRawOrNull(published!)).toBeNull();
        expect(published?.supplyObservedAt).toBeUndefined();
        expect(published?.supplyRestored).toBeUndefined();
      }
    },
  );

  it("forwards the run's RPC map to the fallback supply overlay", async () => {
    const chainRpcs = new Map();
    await syncViaCoingeckoFallback(
      mockD1([]),
      buildRealCgData(Infinity),
      undefined,
      NOW_SEC,
      undefined, undefined, undefined, undefined, chainRpcs,
    );

    const usgCall = vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mock.calls
      .find(([coin]) => coin.id === "usg-tangent");
    expect(usgCall).toBeDefined();
    expect(usgCall?.[2]).toBe(chainRpcs);
  });

  it("does not reuse an expired reserve check or start a new one", async () => {
    const read = createRunSupplyReader(), coin = ACTIVE_META_BY_ID.get("usdcx-movement")!;
    const probe = vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mockResolvedValue({
      observedAtKind: "pinned-state", observedAt: NOW_SEC - 300, supplySource: "onchain-total-supply",
      mcap: 10, nativeSupply: 10, chainCirculating: { Movement: { current: 10 } },
    });
    expect(await read(coin, 1)).not.toBeNull();
    vi.mocked(Date.now).mockReturnValue((NOW_SEC + 1) * 1000);
    expect(await read(coin, 1)).toBeNull();
    expect(probe).toHaveBeenCalledOnce();
  });

  const rows = Array.from({ length: MIN_VALID_ASSET_COUNT }, () => makePeggedAsset({ circulating: { peggedUSD: 1 } }));
  it.each([["open breaker"], ["failed fetch"], ["envelope", null], ["count", { peggedAssets: [] }],
    ["invalid rows", { peggedAssets: rows.map(() => ({ id: "x" })) }], ["duplicates", { peggedAssets: rows }],
  ])("reads Movement and Spark once per run on %s", async (path, body?: unknown) => {
    const ids = ["susdc-spark-v1", "usdcx-movement"], cold = path === "open breaker";
    const roster = FIAT_CG_METAS.splice(0, Infinity, ...FIAT_CG_METAS.filter(({ id }) => ids.includes(id)));
    vi.spyOn(supplemental, "fetchCoinGeckoMarketData").mockResolvedValue(buildRealCgData(Infinity, 1.1));
    vi.spyOn(circuit, "shouldAttemptFetch").mockResolvedValue(!cold);
    const closed: circuit.CircuitRecord = {
      state: "closed", consecutiveFailures: 0, lastFailureAt: null, lastSuccessAt: null, openedAt: null,
    };
    vi.spyOn(circuit, "recordOutcome").mockResolvedValue({ before: closed, after: closed });
    const quote = { price: 1.05, confidence: 1, timestamp: NOW_SEC };
    vi.spyOn(transport, "fetchTextWithRetry").mockImplementation(async (url) => {
      const json = String(url).includes("/stablecoins?") ? body : { coins: { "coingecko:usdcx-movement": quote, "coingecko:spark-usdc": quote } };
      return json === undefined ? null : { response: new Response(), body: JSON.stringify(json) };
    });
    const read = vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mockImplementation(async ({ id }, usd) => id !== ids[1] ? null : {
      mcap: 100 * usd, nativeSupply: 100, supplySource: "onchain-total-supply", observedAt: NOW_SEC - 9, observedAtKind: "pinned-state",
      chainCirculating: { Movement: { current: 100 * usd } },
    });
    await syncStablecoins(mockD1([])).finally(() => FIAT_CG_METAS.splice(0, Infinity, ...roster));
    expect(read.mock.calls.map(([{ id }, usd]) => [id, usd]).filter(([id]) => ids.includes(String(id))).sort())
      .toEqual(ids.map((id) => [id, cold ? 1.1 : 1.05]));
    const { assets } = firstWrite();
    expect(ids.map((id) => assets.find((asset) => asset.id === id))).toMatchObject([
      { circulating: {}, supplySource: "onchain-supply-withheld" },
      { circulating: { peggedUSD: 100 * 1.1 }, circulatingNative: 100, valuationPriceUsd: 1.1, supplyObservedAt: NOW_SEC - 9,
        chainCirculating: { Movement: { current: expect.closeTo(110) } } },
    ]);
  });

  it.each(["ustb-superstate", "gtusdcp-gauntlet"])("retains %s's fresh CoinGecko total instead of token stock", async (id) => {
    const meta = ACTIVE_META_BY_ID.get(id)!;
    const cgData = buildRealCgData(Infinity);
    cgData[meta.geckoId!] = { usd: 1.12, usd_market_cap: 84_300_000, last_updated_at: NOW_SEC };
    vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mockImplementation(async (coin) => coin.id === id ? {
      mcap: 68_100_000, supplySource: "onchain-total-supply", observedAt: NOW_SEC,
      chainCirculating: { Ethereum: { chainId: "ethereum", current: 68_100_000 } },
    } : null);
    await syncViaCoingeckoFallback(mockD1([]), cgData, undefined, NOW_SEC);
    const write = firstWrite();
    expect(write.assets.find((asset) => asset.id === id)).toMatchObject({
      circulating: { peggedUSD: 84_300_000 }, supplySource: "coingecko-fallback", supplyObservedAt: NOW_SEC, chainCirculating: {},
    });
    expect(vi.mocked(onchainSupply.fetchCuratedAggregateOnChainMcap).mock.calls.some(([coin]) => coin.id === id)).toBe(false);
  });

  it("uses authenticated fallback enrichment but withholds an unreasonable candidate", async () => {
    const providers = await vi.importActual<typeof enrichment>("../enrich-prices");
    const post = await vi.importActual<typeof completion>("../post-enrichment");
    const pricePolicy = await vi.importActual<typeof pricing>("../pricing");
    subPhaseMocks.prevalidatePrices.mockImplementationOnce(pricePolicy.prevalidatePrices);
    subPhaseMocks.enrichMissingPrices.mockImplementationOnce(providers.enrichMissingPrices);
    subPhaseMocks.runSharedPriceCompletion.mockImplementationOnce(post.runSharedPriceCompletion);
    const cgData = buildRealCgData(Infinity);
    const ids = ["dllr-sovryn", "btcusd-btcfi"];
    for (const id of ids) cgData[ACTIVE_META_BY_ID.get(id)!.geckoId!] = {
      usd: 0, usd_market_cap: 5_000_000, last_updated_at: NOW_SEC,
    };
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/simple/price")) {
        const authenticated = new Headers(init?.headers).get("x-cg-pro-api-key") === "cg-key";
        return Response.json(authenticated ? {
          [ACTIVE_META_BY_ID.get(ids[0])!.geckoId!]: { usd: 1, last_updated_at: NOW_SEC },
          [ACTIVE_META_BY_ID.get(ids[1])!.geckoId!]: { usd: 10, last_updated_at: NOW_SEC },
        } : {});
      }
      return Response.json({ coins: {}, pairs: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const { db } = fixtures.open();
    const chainRpcs = new Map();
    await syncViaCoingeckoFallback(db, cgData, undefined, NOW_SEC, undefined, "cg-key", undefined, undefined, chainRpcs);
    const published = firstWrite();
    expect(published).toMatchObject({ assets: expect.arrayContaining([
      expect.objectContaining({ id: ids[0], price: 1, priceConfidence: "fallback" }),
      expect.objectContaining({ id: ids[1], price: null }),
    ]) });
    expect(fetch.mock.calls.some(([url, init]) => String(url).includes("/simple/price") &&
      new Headers(init?.headers).get("x-cg-pro-api-key") === "cg-key")).toBe(true);
    expect(subPhaseMocks.fetchAuthoritativeLivePriceOverrides).toHaveBeenCalledTimes(2);
    for (const call of subPhaseMocks.fetchAuthoritativeLivePriceOverrides.mock.calls) {
      expect(call[3]?.chainRpcs).toBe(chainRpcs);
    }
  });

  describe("contract-NAV-only Lorenzo sUSD1+", () => {
    const ID = "susd1plus-lorenzo", USD1 = "usd1-world-liberty-financial";
    const NAV_RAW = 1_035_593_290_000_000_000n;
    const run = async (quote: number, nav: bigint | "skipped", trustedUsd1: boolean) => {
      const post = await vi.importActual<typeof completion>("../post-enrichment");
      const actual = await vi.importActual<typeof authoritative>("../../../lib/authoritative-price-sources");
      vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async () => `0x${encodeUint256(nav === "skipped" ? 0n : nav)}`);
      subPhaseMocks.runSharedPriceCompletion.mockImplementationOnce(post.runSharedPriceCompletion);
      subPhaseMocks.fetchAuthoritativeLivePriceOverrides.mockImplementationOnce(async (assets, signal, references, options) => {
        if (nav === "skipped") {
          options!.stats!.skippedBudget += 1;
          return new Map();
        }
        // Only the two rows under test: the rest of the roster would read other contracts.
        const rows = assets.filter(({ id }) => id === ID || id === USD1).map((asset) => asset.id === USD1 && trustedUsd1
          ? { ...asset, priceSource: "binance+coingecko", priceConfidence: "high" as const } : asset);
        return actual.fetchAuthoritativeLivePriceOverrides(rows, signal, references, options);
      });
      const cgData = buildRealCgData(Infinity);
      const fromDex = quote === 1.0656;
      cgData[ACTIVE_META_BY_ID.get(ID)!.geckoId!] = { usd: fromDex ? 0 : quote, usd_market_cap: 78_048_119, last_updated_at: NOW_SEC };
      if (fromDex) subPhaseMocks.enrichMissingPrices.mockImplementationOnce(async (assets) => {
        Object.assign(assets.find(({ id }) => id === ID)!, { price: quote, priceSource: "dexscreener-exact", priceConfidence: "single-source",
          priceObservedAt: NOW_SEC - 60, priceObservedAtMode: "upstream", agreeSources: ["dexscreener-exact"], consensusSources: ["dexscreener-exact"] });
        return { totalMissing: 1, pass1: 0, pass1b: 0, passCmc: 0, passJupiter: 0, passDex: 1, passCgLowVolume: 0, finalMissing: 0, failedPasses: [] };
      });
      await syncViaCoingeckoFallback(fixtures.open().db, cgData, undefined, NOW_SEC);
      const { entries } = subPhaseMocks.commitReplayPriceCache.mock.calls[0]![0];
      expect(entries.some(({ id }) => id === USD1)).toBe(true);
      return { row: firstWrite().assets.find(({ id }) => id === ID)!, cached: entries.filter(({ id }) => id === ID) };
    };

    it.each([1.009, 1.0656].flatMap((quote) => ([
      [quote, "single-source USD1", NAV_RAW, false],
      [quote, "a zero NAV", 0n, true],
      [quote, "an out-of-bounds NAV", 10_000_001_000_000_000_000n, true],
      [quote, "a skipped override", "skipped", true],
    ] as const)))("withholds a $%s market quote on %s", async (quote, _case, nav, trustedUsd1) => {
      const { row, cached } = await run(quote, nav, trustedUsd1);
      expect(row).toMatchObject({ price: null, supplySource: "onchain-supply-withheld" });
      expect(cached).toEqual([]);
    });

    it("publishes and caches the live NAV product", async () => {
      const { row, cached } = await run(1.009, NAV_RAW, true);
      expect(row).toMatchObject({ price: 1.03559329, priceSource: "protocol-redeem" });
      expect(cached).toMatchObject([{ price: 1.03559329, source: "protocol-redeem" }]);
    });

    it("clears carried NAV prices when omitted from fallback intake across tombstone and open-circuit runs", async () => {
      const now = Math.floor(Date.now() / 1000);
      const post = await vi.importActual<typeof completion>("../post-enrichment");
      const actual = await vi.importActual<typeof authoritative>("../../../lib/authoritative-price-sources");
      const prevLorenzo = makePeggedAsset({
        id: ID, name: "sUSD1+", symbol: "sUSD1+", navToken: true,
        supplySource: "onchain-total-supply", supplyObservedAt: now - 840, supplyObservedAtKind: "pinned-state",
        circulating: { peggedUSD: 79_970_000 },
        chainCirculating: {
          BSC: { chainId: "bsc", current: 79_969_850 },
          Ethereum: { chainId: "ethereum", current: 140 },
          Plume: { chainId: "plume", current: 10 },
        },
        chains: ["BSC", "Ethereum", "Plume"],
        price: 1.035, priceSource: "protocol-redeem", priceConfidence: "high",
        priceObservedAt: now - 840, priceObservedAtMode: "upstream",
        agreeSources: ["protocol-redeem"], consensusSources: ["protocol-redeem"],
      });

      const runOmitted = async (mode: "tombstone" | "open-circuit-cached-rate") => {
        circuit.resetCircuitBreakerStateForTests();
        subPhaseMocks.validateAndWriteStablecoinsCache.mockClear();
        subPhaseMocks.commitReplayPriceCache.mockClear();
        subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
          previousAssetsById: new Map([[ID, prevLorenzo]]),
          cacheState: { state: "ok" },
        });
        subPhaseMocks.runSharedPriceCompletion.mockImplementationOnce(post.runSharedPriceCompletion);
        subPhaseMocks.fetchAuthoritativeLivePriceOverrides.mockImplementationOnce(async (assets, signal, references, options) => {
          const rows = assets.filter(({ id }) => id === ID || id === USD1).map((asset) => asset.id === USD1
            ? { ...asset, price: 0.98, priceSource: "binance+coingecko", priceConfidence: "high" as const, priceObservedAt: now - 30 } : asset);
          return actual.fetchAuthoritativeLivePriceOverrides(rows, signal, references, options);
        });
        const read = vi.spyOn(evmRpc, "fetchEvmCallHexAtBlock").mockImplementation(async () => `0x${encodeUint256(0n)}`);
        const { db, sqlite } = fixtures.open();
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
          const cgData = buildRealCgData(Infinity);
          delete cgData[ACTIVE_META_BY_ID.get(ID)!.geckoId!];
          cgData[ACTIVE_META_BY_ID.get(USD1)!.geckoId!] = { usd: 0.98, usd_market_cap: 2_000_000_000, last_updated_at: now };
          await syncViaCoingeckoFallback(db, cgData, undefined, now);
          const { entries } = subPhaseMocks.commitReplayPriceCache.mock.calls[0]![0];
          return { row: firstWrite().assets.find(({ id }) => id === ID)!, cached: entries.filter(({ id }) => id === ID) };
        } finally {
          read.mockRestore();
          circuit.resetCircuitBreakerStateForTests();
        }
      };

      const tomb = await runOmitted("tombstone");
      expect(tomb.row).toMatchObject({ supplyRestored: true, circulating: { peggedUSD: 79_970_000 }, price: null });
      expect(tomb.cached).toEqual([]);

      const rescued = await runOmitted("open-circuit-cached-rate");
      expect(rescued.row).toMatchObject({
        supplyRestored: true,
        price: 1.035 * 0.98,
        priceSource: "protocol-redeem-cached-rate",
        priceConfidence: "low",
      });
      expect(rescued.cached).toEqual([]);
    });
  });

  it("aborts at fallback-enrich-prices after the enrichment progress boundary without writing", async () => {
    const controller = new AbortController();
    const result = await syncViaCoingeckoFallback(
      mockD1([]), buildRealCgData(Infinity), undefined, NOW_SEC, controller.signal, undefined,
      async (update) => { if (update.stage === "fallback-price-enrichment") controller.abort("cancel enrichment"); },
    );
    expect(result).toMatchObject({ aborted: true, status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({
      reason: "aborted", stage: "fallback-enrich-prices", detail: "cancel enrichment",
      capabilities: { stablecoinsCache: false, depegPipeline: false },
    });
    expect(subPhaseMocks.enrichMissingPrices).not.toHaveBeenCalled();
    expect(subPhaseMocks.validateAndWriteStablecoinsCache).not.toHaveBeenCalled();
  });

  it("(b) rejects write when cgData has fewer than MIN_VALID_ASSET_COUNT assets", async () => {
    // Provide only 2 entries — well below MIN_VALID_ASSET_COUNT (50)
    const cgData = buildRealCgData(2);
    const db = mockD1([]);

    const result = await syncViaCoingeckoFallback(
      db,
      cgData,
      undefined,
      NOW_SEC,
    );

    expect(result.itemCount).toBeUndefined();
    const meta = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(meta.fallbackMode).toBe("coingecko-supply-fallback");
    expect(meta.rowsWritten).toBe(0);
    expect(meta.validationFailures).toBeGreaterThanOrEqual(1);

    expect(subPhaseMocks.loadPreviousStablecoinsById).not.toHaveBeenCalled();
    expect(subPhaseMocks.validateAndWriteStablecoinsCache).not.toHaveBeenCalled();
  });

  it("withholds the outage cohort when the previous publication cannot be read", async () => {
    // Nothing can restore the coins CoinGecko omits, so publishing would replace a
    // possibly complete publication with the smaller CoinGecko subset (R2).
    subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
      previousAssetsById: new Map(), cacheState: { state: "error", message: "D1_ERROR: read failed" },
    });
    const result = await runFallback(Infinity);

    expect(subPhaseMocks.validateAndWriteStablecoinsCache).not.toHaveBeenCalled();
    expect(onchainSupply.fetchCuratedAggregateOnChainMcap).not.toHaveBeenCalled();
    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBeGreaterThan(0);
    const metadata = JSON.parse(result.metadata!) as {
      rowsRead: number;
      sourceCoverage: { coingeckoFallbackAssets: number };
    };
    expect(metadata).toMatchObject({
      reason: "previous-stablecoins-publication-unreadable",
      previousCacheState: "error",
      fallbackMode: "coingecko-supply-fallback",
      rowsWritten: 0,
      cacheWriteMode: "no-write",
      capabilities: { stablecoinsCache: false, depegPipeline: false },
    });
    // Frozen archive rows are injected, not CoinGecko-served: rowsRead must not
    // absorb them even though itemCount still describes the withheld payload.
    expect(result.itemCount).toBe(metadata.rowsRead + FROZEN_SNAPSHOTS.length);
    expect(metadata.sourceCoverage.coingeckoFallbackAssets).toBe(metadata.rowsRead);
  });

  it("publishes frozen archive rows with their captured chains and source during an outage", async () => {
    const snapshot = FROZEN_SNAPSHOTS_BY_ID.get("usdv-solomon")!;
    const frozenRow = { ...(snapshot.peggedAssetRow as unknown as PeggedAsset) };
    // A previous publication whose frozen row carries a multi-day-old clock must
    // not be treated as a stale provider read and have its chains nulled.
    const previous: PeggedAsset = {
      ...frozenRow,
      supplyObservedAt: NOW_SEC - 3 * 86_400,
      chainCirculating: Object.fromEntries(Object.entries(frozenRow.chainCirculating ?? {}).map(
        ([label, row]) => [label, { ...(row as Record<string, unknown>), current: 123 }],
      )),
    };
    subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
      previousAssetsById: new Map([[snapshot.id, previous]]), cacheState: { state: "ok" },
    });

    await runFallback(Infinity);
    const write = firstWrite();
    const frozenAssets = write.assets.filter((asset) => FROZEN_IDS.has(String(asset.id)));
    const coingeckoServed = write.assets.filter((asset) => !FROZEN_IDS.has(String(asset.id)));

    // The floor grades CoinGecko-served rows only; the archived cohort rides
    // along after it passes.
    expect(coingeckoServed.length).toBeGreaterThanOrEqual(MIN_VALID_ASSET_COUNT);
    expect(frozenAssets).toHaveLength(FROZEN_SNAPSHOTS.length);
    expect(frozenAssets.every((asset) => typeof asset.supplySource === "string" && asset.supplySource.length > 0))
      .toBe(true);
    expect(write.assets.find((asset) => asset.id === "usr-resolv")?.supplySource).toBe("defillama");
    expect(write.assets.find((asset) => asset.id === snapshot.id)?.chainCirculating)
      .toEqual(frozenRow.chainCirculating);
  });

  it.each([[1.07, true], [0.3, true], [1.07, false]] as const)("keeps EURQ cap at %s with per-peg FX %s", (usd, fresh) => {
    const cap = 1e8, meta = ACTIVE_META_BY_ID.get("eurq-quantoz")!;
    const cgData = { [meta.geckoId!]: { usd, usd_market_cap: cap, last_updated_at: NOW_SEC } };
    const assets = buildFallbackAssetsFromCoinGecko({ syncStartSec: NOW_SEC, cgData, stablecoins: [meta] });
    deriveFallbackCapQuantities(assets, cgData, new Map(), {
      rates: { peggedEUR: 1.1 }, type: "fresh", updatedAt: NOW_SEC,
      typeByPeg: { peggedEUR: fresh ? "fresh" : "stale" }, updatedAtByPeg: { peggedEUR: NOW_SEC },
      sourceModeByPeg: { peggedEUR: "live" },
    });
    const [asset] = assets;
    expect(asset.circulating).toEqual({ peggedEUR: cap });
    expect([asset.circulatingNative, asset.valuationPriceUsd, asset.valuationObservedAtSec])
      .toEqual(fresh && usd === 1.07 ? [cap / usd, usd, NOW_SEC] : [null, null, null]);
  });

  it("never converts a rejected jump into native units", async () => {
    const { prevalidatePrices } = await vi.importActual<typeof pricing>("../pricing");
    subPhaseMocks.prevalidatePrices.mockImplementationOnce(prevalidatePrices);
    subPhaseMocks.buildPreviousTrustedPriceLookup.mockReturnValueOnce(new Map([["usdt-tether", { price: 0.4 }]]));
    await runFallback(100);
    expect(firstWrite().assets.find(a => a.id === "usdt-tether"))
      .toMatchObject({ price: null, circulating: { peggedUSD: 5e6 }, circulatingNative: null, valuationPriceUsd: null, valuationObservedAtSec: null });
  });

  it("(d) skips absent identity and zero supply while retaining the valid peer", () => {
    const coin = { name: "Fixture", symbol: "FIX", flags: { pegCurrency: "USD" as const, backing: "fiat-backed" as const } };
    const assets = buildFallbackAssetsFromCoinGecko({
      syncStartSec: NOW_SEC,
      stablecoins: [
        { ...coin, id: "no-gecko" },
        { ...coin, id: "zero", geckoId: "zero" },
        { ...coin, id: "valid", geckoId: "valid" },
      ],
      cgData: {
        "undefined": { usd: 1, usd_market_cap: 999, last_updated_at: NOW_SEC },
        zero: { usd: 1, usd_market_cap: 0, last_updated_at: NOW_SEC },
        valid: { usd: 1, usd_market_cap: 100, last_updated_at: NOW_SEC },
      },
    });
    expect(assets.map((asset) => asset.id)).toEqual(["valid"]);
  });

  it("(g) propagates degraded status when depeg follow-through reports errors", async () => {
    subPhaseMocks.runDepegPipeline.mockResolvedValueOnce({
      depegErrorCount: 3,
      depegErrors: ["err1", "err2", "err3"],
      providerDiagnostics: [],
    });

    const cgData = buildRealCgData(200);
    const db = mockD1([]);

    const result = await syncViaCoingeckoFallback(
      db,
      cgData,
      undefined,
      NOW_SEC,
    );

    expect(result.status).toBe("degraded");
    const meta = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(meta.depegPipelineSucceeded).toBe(false);
  });

  it("(h) degrades published fallback metadata when the staleness check fails", async () => {
    subPhaseMocks.checkStablecoinsPriceStaleness.mockResolvedValueOnce({
      state: "check-failed",
      stalenessWarning: false,
      stalenessSummary: null,
      stalenessCheckFailed: true,
      stalenessCheckFailureReason: "malformed-previous-cache",
    });

    const cgData = buildRealCgData(200);
    const db = mockD1([]);

    const result = await syncViaCoingeckoFallback(
      db,
      cgData,
      undefined,
      NOW_SEC,
    );

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBeGreaterThan(0);
    const meta = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(meta).toMatchObject({
      stalenessCheckFailed: true,
      stalenessCheckFailureReason: "malformed-previous-cache",
      cacheWriteSucceeded: true,
      downstreamSafe: false,
      capabilities: {
        stablecoinsCache: false,
      },
      activePublicationCoverage: { complete: false },
    });
  });

  it("bounds gap-fill carry during repeated DefiLlama outage publications", async () => {
    let previous: PeggedAsset = {
      id: "usdsc-startale", name: "Fixture", symbol: "FIX",
      circulating: { peggedUSD: 130 }, supplySource: "coingecko-gap-fill",
      supplyObservedAt: NOW_SEC, chainCirculating: { Ethereum: { current: 100 }, Base: { current: 30 } },
      supplyGapFill: {
        method: "coingecko-single-missing-chain", admission: "entered", missingChainId: "ethereum",
        canonicalSource: "defillama", canonicalCurrentUsd: 100, supplementalSource: "coingecko",
        supplementalCurrentUsd: 130, ratio: 1.3, maxRatio: 1.5, observedAt: NOW_SEC,
      },
    };
    for (let run = 1; run <= 3; run++) {
      subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
        previousAssetsById: new Map([[previous.id, previous]]), cacheState: { state: "ok" },
      });
      const current: PeggedAsset = {
        id: previous.id, name: "Fixture", symbol: "FIX",
        circulating: { peggedUSD: 120 }, supplySource: "coingecko-fallback", chainCirculating: {},
      };
      await restoreFallbackCacheState({ db: mockD1([]), assets: [current] });
      expect(current.circulating).toEqual({ peggedUSD: run <= 2 ? 130 : 120 });
      if (run <= 2) {
        expect(current.supplyGapFill?.carryForwardRuns).toBe(run);
        expect(current.supplyRestored).toBe(true);
      } else {
        expect(current.supplyGapFill).toBeUndefined();
        expect(current.chainCirculating).toEqual({});
      }
      previous = current;
    }
  });

  it("(i) carries previous buckets only within the seven-day restore ceiling", async () => {
    const freshObservedAt = NOW_SEC - 7 * 86400;
    const staleObservedAt = freshObservedAt - 1;
    const previous = (supplyObservedAt: number): PeggedAsset => ({
      id: "fixture-usd",
      name: "Fixture",
      symbol: "FIX",
      pegType: "peggedUSD",
      pegMechanism: "fiat-backed",
      circulating: { peggedUSD: 100 },
      circulatingPrevDay: { peggedUSD: 90 },
      circulatingPrevWeek: { peggedUSD: 80 },
      circulatingPrevMonth: { peggedUSD: 70 },
      chainCirculating: { Ethereum: { current: 100 } },
      chains: ["Ethereum"],
      supplyObservedAt,
    } as PeggedAsset);
    const current = (): PeggedAsset => ({
      ...previous(NOW_SEC),
      circulatingPrevDay: null,
      circulatingPrevWeek: null,
      circulatingPrevMonth: null,
      chainCirculating: {},
      chains: [],
      supplyObservedAt: NOW_SEC,
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);

    subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
      previousAssetsById: new Map([["fixture-usd", previous(freshObservedAt)]]),
      cacheState: { state: "ok" },
    });
    const fresh = current();
    await restoreFallbackCacheState({ db: mockD1([]), assets: [fresh] });
    expect(fresh).toMatchObject({
      circulatingPrevDay: { peggedUSD: 90 },
      circulatingPrevWeek: { peggedUSD: 80 },
      circulatingPrevMonth: { peggedUSD: 70 },
      chainCirculating: { Ethereum: { current: null } },
      circulating: { peggedUSD: 100 },
      supplyObservedAt: NOW_SEC,
    });

    subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({
      previousAssetsById: new Map([["fixture-usd", previous(staleObservedAt)]]),
      cacheState: { state: "ok" },
    });
    const stale = current();
    await restoreFallbackCacheState({ db: mockD1([]), assets: [stale] });
    expect(stale.circulatingPrevDay).toBeNull();
    expect(stale.circulatingPrevWeek).toBeNull();
    expect(stale.circulatingPrevMonth).toBeNull();
    expect(stale.chainCirculating).toEqual({});
    expect(stale.supplyObservedAt).toBe(NOW_SEC);
    nowSpy.mockRestore();
  });

  it("keeps current rows when the stale-cache restore itself throws", async () => {
    const previousAssetsById = { get: () => { throw new Error("corrupt previous row"); } } as unknown as Map<string, PeggedAsset>;
    subPhaseMocks.loadPreviousStablecoinsById.mockResolvedValueOnce({ previousAssetsById, cacheState: { state: "ok" } });
    const current = { id: "fixture-usd", name: "Fixture", symbol: "FIX", circulating: { peggedUSD: 120 }, chainCirculating: {} } as PeggedAsset;
    await expect(restoreFallbackCacheState({ db: mockD1([]), assets: [current] })).resolves.toMatchObject({ previousAssetsById });
    expect(current).toMatchObject({ circulating: { peggedUSD: 120 }, chainCirculating: {} });
    expect(current.supplyRestored).toBeUndefined();
  });
});
