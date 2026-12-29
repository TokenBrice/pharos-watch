import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse, mockFetch, type MockRoute } from "@shared/test-utils/mock-fetch";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type * as FetchRetry from "../../lib/fetch-retry";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { prefersReviewedNativeFiatSupply } from "@shared/lib/onchain-supply-probe";
import { mockCircuitBreaker, mockCircuitOutcomeRecord, mockFetchRetry, mockWorkerFixture } from "../../test-helpers/cron";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  defaultSyncRoutes,
  makeDlResponse,
  makeSyncDb,
  trackCacheWrites,
} from "../sync-stablecoins/__tests__/_fixtures";
import { fxRatesCacheRows } from "../../lib/__tests__/fx-rate-state.test-support";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import { CRON_TIMEOUT_MS } from "../../lib/cron-timeouts";
import { syncStablecoins } from "../sync-stablecoins";

const POST_PUBLICATION_DEADLINE_MS = CRON_TIMEOUT_MS["sync-stablecoins"] - 20_000;
import { stampPriceMetadata } from "../sync-stablecoins/price-metadata";
import { enrichMissingPrices, fetchPrimaryPrices } from "../sync-stablecoins/enrich-prices";
import type { PeggedAsset } from "../sync-stablecoins/enrich-prices";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { detectDepegEvents } from "../detect-depegs";
import { confirmPendingDepegs } from "../confirm-pending-depegs";
import { fetchAuthoritativeLivePriceOverrides } from "../../lib/authoritative-price-sources";
import { StablecoinDataSchema } from "@shared/types/supply";
import { encodeResponseReadyCacheValue, getResponseReadyCacheKey } from "../../lib/api-cache-read";
import { RESPONSE_READY_CACHE_SCHEMA_IDS } from "../../lib/response-ready-cache-contracts";
import type { CronProgressReporter, CronProgressUpdate } from "../../lib/cron-logger";
import { observeMockD1Cost } from "../../lib/__tests__/d1-cost.test-support";

const fetchWithRetryMock = vi.hoisted(() => vi.fn());
const depegCensus = vi.hoisted(() => ({
  scope: "psi-non-nav-before-supply-floor" as const,
  evaluatedAt: 1_700_000_000,
  eligibleCount: 4,
  observedCount: 2,
  unavailableCount: 1,
  belowFloorCount: 1,
  reasonCounts: { "supply-unavailable": 1 },
}));

function mockFetchWithRetry(routes: Parameters<typeof mockFetch>[0]): ReturnType<typeof mockFetch> {
  const spy = mockFetch(routes, { requireMatch: true, stubGlobal: false });
  fetchWithRetryMock.mockImplementation((url: string) => spy(url));
  return spy;
}

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => {
  const fiat: StablecoinMeta["flags"] = { pegCurrency: "USD", backing: "rwa-backed", yieldBearing: false, rwa: false, navToken: false, governance: "centralized" };
  const fallback: StablecoinMeta[] = Array.from({ length: 50 }, (_, i) => (
    makeStablecoinMeta({ id: `fb-${i}`, name: `Fallback Coin ${i}`, symbol: `FC${i}`, geckoId: `fallback-coin-${i}`, detailProvider: "coingecko", flags: fiat })
  ));
  const stablecoins: StablecoinMeta[] = [
    makeStablecoinMeta({ id: "usdt-tether", name: "Tether", symbol: "USDT", geckoId: "tether", llamaId: "1", detailProvider: "defillama", flags: fiat }),
    makeStablecoinMeta({ id: "usdc-circle", name: "USD Coin", symbol: "USDC", geckoId: "usd-coin", llamaId: "2", detailProvider: "defillama", flags: fiat }),
    makeStablecoinMeta({ id: "eurc-circle", name: "EURC", symbol: "EURC", geckoId: "euro-coin", detailProvider: "defillama", flags: { ...fiat, pegCurrency: "EUR" } }),
    makeStablecoinMeta({ id: "tryb-bilira", name: "BiLira", symbol: "TRYB", geckoId: "bilira", llamaId: "300", detailProvider: "defillama", flags: { ...fiat, pegCurrency: "TRY" } }),
    ...fallback,
  ];
  const trackedMetaById = new Map<string, StablecoinMeta>(stablecoins.map((coin) => [coin.id, { ...coin, cmcSlug: undefined }]));
  trackedMetaById.set("ggbr-goldfish-gold", makeStablecoinMeta({ id: "ggbr-goldfish-gold", name: "Goldfish Gold", symbol: "GGBR", geckoId: "goldfish-gold", commodityOunces: 0.001, flags: { ...fiat, navToken: false } }));
  return mockWorkerFixture({
    stablecoins: stablecoins.map((coin) => ({
      ...coin,
      contracts: coin.contracts?.map((contract) => {
        if (!isFixedDecimalDeployment(contract)) throw new Error("Sync fixture requires fixed-decimal contracts");
        return { ...contract, decimals: contract.decimals };
      }),
    })),
    trackedMetaById,
  });
});

vi.mock("@shared/lib/stablecoins/frozen-snapshots", () => ({ FROZEN_SNAPSHOTS: [], FROZEN_SNAPSHOTS_BY_ID: new Map() }));
vi.mock("../sync-stablecoins/enrich-prices", () => ({
  enrichMissingPrices: vi.fn(async () => ({ totalMissing: 0, pass1: 0, pass1b: 0, passCmc: 0, passJupiter: 0, passDex: 0, passCgLowVolume: 0, finalMissing: 0, failedPasses: [] })),
  hasMissingPrice: vi.fn((asset: { price?: number | null }) => asset.price == null || typeof asset.price !== "number" || asset.price === 0),
  fetchPrimaryPrices: vi.fn(),
}));
vi.mock("../detect-depegs", () => ({ detectDepegEvents: vi.fn(async () => ({ status: "completed", census: depegCensus })) }));
vi.mock("../confirm-pending-depegs", () => ({ confirmPendingDepegs: vi.fn(async () => ({ status: "completed", providerDiagnostics: [] })) }));
vi.mock("../../lib/authoritative-price-sources", () => ({
  createAuthoritativeLivePriceOverrideStats: vi.fn((budgetMs = 30_000) => ({ budgetMs, candidateCount: 0, attemptedCount: 0, successCount: 0, failedCount: 0, emptyCount: 0, skippedCircuitOpen: 0, skippedBudget: 0, timedOut: false })),
  fetchAuthoritativeLivePriceOverrides: vi.fn(async () => new Map()),
  getFreshSingleSourceNavParentId: vi.fn(() => null),
}));
vi.mock("../../lib/resolve-market-cap", () => ({ resolveMarketCap: vi.fn((...args: unknown[]) => args[0] ?? 0) }));
vi.mock("../../lib/fetch-retry", async (importOriginal) => ({
  ...(await importOriginal<typeof FetchRetry>()),
  ...mockFetchRetry({ fetchWithRetry: fetchWithRetryMock }),
}));
vi.mock("../../lib/circuit-breaker", () => mockCircuitBreaker());
vi.mock("../../lib/coingecko", () => ({
  cgUrl: vi.fn((path: string) => `https://api.coingecko.com${path}`),
  cgSimplePricePath: vi.fn((query: string) => `/simple/price?${query}&precision=full`),
  cgHeaders: vi.fn((extra: Record<string, string>) => extra),
}));
vi.mock("../../lib/stablecoin-publication-coverage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/stablecoin-publication-coverage")>();
  return {
    ...actual,
    loadPreviousStablecoinActivePriceCoverage: vi.fn(async () => ({ status: "missing" as const })),
    evaluateStablecoinPublicationCoverage: (ids: Iterable<string>) => {
      const published = [...new Set(ids)];
      return { complete: true, expectedActiveCount: published.length, presentActiveCount: published.length, waivedActiveCount: 0, missingActiveIds: [], waivedActiveIds: [], expiredWaiverIds: [], invalidWaiverIds: [] };
    },
    evaluateStablecoinActivePriceCoverage: (assets: Iterable<{ id: string }>) => {
      const ids = [...new Set([...assets].map((asset) => String(asset.id)))];
      return { complete: true, expectedActiveCount: ids.length, presentActiveCount: ids.length, pricedActiveCount: ids.length, missingPriceCount: 0, pricedActiveIds: ids, missingActiveIds: [], affectedMarketCapUsd: 0, missingActiveAssets: [], alertEligibleCount: 0, alertEligibleIds: [], maxConsecutiveMissingGenerations: 0 };
    },
  };
});

// Mocked active coins enrolled in REVIEWED_ONCHAIN_SUPPLY_PLANS (preferMcap: true)
// are absent from the synthetic DefiLlama/CoinGecko fixtures with no mocked RPCs,
// so intake and fallback legitimately emit one onchain-supply-withheld row each.
const WITHHELD_PREFERRED_NATIVE_COUNT = WORKER_ACTIVE_STABLECOINS.filter(prefersReviewedNativeFiatSupply).length;

function publishedAssets(writes: Array<{ key: string; value: string }>): PeggedAsset[] {
  const write = writes.find((candidate) => candidate.key === "stablecoins");
  return write ? (JSON.parse(write.value) as { peggedAssets: PeggedAsset[] }).peggedAssets : [];
}

function fallbackCoinGeckoData(): Record<string, { usd: number; usd_market_cap: number; last_updated_at: number }> {
  const observedAt = Math.floor(Date.now() / 1000);
  return Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`fallback-coin-${i}`, { usd: 1, usd_market_cap: 1_000_000 + i, last_updated_at: observedAt }]));
}

function throwingDlResponse(): Response {
  return new Response("truncated{", { headers: { "Content-Type": "application/json" } });
}

const emptyPrimary = () => ({ results: new Map(), stats: { attempted: 0, high: 0, singleSource: 0, cgOnly: 0, low: 0 } });

async function publishFrom(data: unknown, db = makeSyncDb()) {
  const writes = trackCacheWrites(db);
  mockFetchWithRetry(defaultSyncRoutes(data));
  const result = await syncStablecoins(db);
  return { result, writes, row: (id: string) => publishedAssets(writes).find((asset) => asset.id === id) };
}

describe("syncStablecoins", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
    vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true);
    vi.mocked(recordOutcome).mockReset().mockResolvedValue(mockCircuitOutcomeRecord());
    fetchWithRetryMock.mockReset();
    vi.mocked(enrichMissingPrices).mockReset().mockResolvedValue({ totalMissing: 0, pass1: 0, pass1b: 0, passCmc: 0, passJupiter: 0, passDex: 0, passCgLowVolume: 0, finalMissing: 0, failedPasses: [] });
    vi.mocked(fetchPrimaryPrices).mockReset().mockResolvedValue(emptyPrimary());
    vi.mocked(fetchAuthoritativeLivePriceOverrides).mockReset().mockResolvedValue(new Map());
    vi.mocked(detectDepegEvents).mockReset().mockResolvedValue({ status: "completed", census: depegCensus });
    vi.mocked(confirmPendingDepegs).mockReset().mockResolvedValue({ status: "completed", providerDiagnostics: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["cache-write", "depeg-pipeline", "complete", "fallback-cache-write", "fallback-depeg-pipeline"])("retains committed publication after cancellation at %s", async (stage) => {
    const db = makeSyncDb(); const writes = trackCacheWrites(db); const controller = new AbortController();
    if (stage.startsWith("fallback")) vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_STABLECOINS);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60), stage.startsWith("fallback") ? fallbackCoinGeckoData() : {}));
    const result = await syncStablecoins(db, controller.signal, {
      reportProgress: async (update) => { if (update.stage === stage) controller.abort("cancelled"); },
    });
    expect(result).toMatchObject({ status: "degraded", itemCount: (stage.startsWith("fallback") ? 50 : 60) + WITHHELD_PREFERRED_NATIVE_COUNT, abortResultPolicy: "preserve-committed-publication",
      productivity: { productive: true, publications: [{ surface: "stablecoins", generationId: expect.any(String) }] } });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "aborted-after-publication", cacheWriteMode: "published",
      ...(stage === "complete" ? {} : { quality: { depegObservation: null, depegObservationUnavailableReason: "aborted" } }),
      capabilities: { stablecoinsCache: true, depegPipeline: stage === "complete" } });
    const published = StablecoinListResponseSchema.parse(JSON.parse(writes.find((write) => write.key === "stablecoins")!.value));
    expect(published.fxReferenceObservations).toBeUndefined();
    expect(published.fxAdmissionCoverageGeneration).toEqual(expect.any(String));
  });

  it.each(["main", "fallback"])("settles a committed %s publication when the depeg pipeline outlives the soft deadline", async (path) => {
    if (path === "fallback") vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_STABLECOINS);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60), path === "fallback" ? fallbackCoinGeckoData() : {}));
    vi.mocked(detectDepegEvents).mockImplementationOnce(async (_db, _assets, _fx, signal) => {
      expect(signal?.aborted).toBe(false);
      vi.advanceTimersByTime(POST_PUBLICATION_DEADLINE_MS);
      throw signal!.reason;
    });
    const hardTimeout = new AbortController();
    const result = await syncStablecoins(makeSyncDb(), hardTimeout.signal);
    const metadata = JSON.parse(result.metadata!);
    expect(hardTimeout.signal.aborted).toBe(false);
    expect(result).toMatchObject({ status: "degraded", productivity: { productive: true } });
    expect(metadata).toMatchObject({ reason: "aborted-after-publication", detail: "sync-stablecoins post-publication deadline",
      cacheWriteMode: "published", capabilities: { stablecoinsCache: true, depegPipeline: false } });
    expect(metadata.stageTimingsMs.depegPipeline).toBeGreaterThanOrEqual(POST_PUBLICATION_DEADLINE_MS);
    expect(confirmPendingDepegs).not.toHaveBeenCalled();
  });

  it.each(["main", "fallback"])("keeps a %s publication committed after the soft deadline and starts no post-publication work", async (path) => {
    if (path === "fallback") vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_STABLECOINS);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60), path === "fallback" ? fallbackCoinGeckoData() : {}));
    const db = makeSyncDb(); const writes = trackCacheWrites(db); const stages: unknown[] = [];
    const result = await syncStablecoins(db, new AbortController().signal, {
      deadlineMs: Date.now() + 10_000, reportProgress: async (update) => { stages.push(update.stage); },
    });
    expect(writes.some((write) => write.key === "stablecoins")).toBe(true);
    expect(result).toMatchObject({ status: "degraded", productivity: { productive: true }, abortResultPolicy: "preserve-committed-publication" });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "aborted-after-publication", stage: "post-publication",
      detail: "sync-stablecoins post-publication deadline", cacheWriteMode: "published", capabilities: { stablecoinsCache: true, depegPipeline: false } });
    expect(stages).not.toContain(path === "main" ? "cache-write" : "fallback-cache-write");
    expect(detectDepegEvents).not.toHaveBeenCalled();
  });

  it.each([["main", 1], ["fallback", 1], ["main", 0], ["fallback", 0]] as const)("settles the %s publication batch result (changes %s) despite a cancellation before its acknowledgement", async (path, changes) => {
    if (path === "fallback") vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_STABLECOINS);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60), path === "fallback" ? fallbackCoinGeckoData() : {}));
    const db = makeSyncDb(changes ? [] : [{ match: "INSERT INTO cache", rows: [], runMeta: { changes: 0 } }]);
    const writes = trackCacheWrites(db); const controller = new AbortController();
    const batch = db.batch.bind(db);
    db.batch = (async (statements: D1PreparedStatement[]) => {
      const results = await batch(statements);
      if (writes.some((write) => write.key === "stablecoins")) controller.abort("cancelled");
      return results;
    }) as typeof db.batch;
    const result = await syncStablecoins(db, controller.signal);
    expect(controller.signal.aborted).toBe(true);
    expect(detectDepegEvents).not.toHaveBeenCalled();
    const metadata = JSON.parse(result.metadata!);
    if (changes) {
      expect(result).toMatchObject({ status: "degraded", productivity: { productive: true }, abortResultPolicy: "preserve-committed-publication" });
      expect(metadata).toMatchObject({ reason: "aborted-after-publication", stage: "post-publication", cacheWriteMode: "published" });
    } else {
      expect(result.abortResultPolicy).toBeUndefined();
      expect(metadata).toMatchObject({ rowsWritten: 0, cacheWriteMode: "skipped-newer", casSkipped: true });
      expect(metadata.stageTimingsMs.postPublication).toBeUndefined();
    }
  });

  it.each([
    ["main", true, true], ["fallback", true, true],
    ["main", false, true], ["fallback", false, true],
    ["main", true, undefined],
  ] as const)("publishes FX evidence on %s with provider data %s and switch %s", async (path, hasReference, publishFxReferenceEvidence) => {
    const now = Date.parse("2026-11-20T21:55:00Z") / 1000;
    vi.setSystemTime(now * 1000);
    const observation = { pegKey: "peggedEUR", usdPerUnit: 1.1, source: "openExchangeRates", cadence: "intraday", observedAtSec: now - 300 };
    const rows = fxRatesCacheRows(now - 30, { peggedEUR: 1.1 }, {
      sourceUpdatedAtByPeg: { peggedEUR: observation.observedAtSec }, observations: { peggedEUR: observation },
    });
    const db = makeSyncDb([{ match: "cache WHERE key IN", matchBinds: ["fx-rates", "fx-rates-meta"], rows: hasReference ? rows : [] }]);
    const writes = trackCacheWrites(db);
    if (path === "fallback") vi.mocked(shouldAttemptFetch).mockImplementation(async (_db, source) => source !== CIRCUIT_SOURCE.DL_STABLECOINS);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60), path === "fallback" ? fallbackCoinGeckoData() : {}));
    await syncStablecoins(db, undefined, { publishFxReferenceEvidence });
    const payload = StablecoinListResponseSchema.parse(JSON.parse(writes.find((write) => write.key === "stablecoins")!.value));
    if (publishFxReferenceEvidence === undefined) {
      expect(payload.fxReferenceObservations).toBeUndefined();
      expect(payload.fxFallbackRates?.peggedEUR).toBe(1.1);
      return;
    }
    if (!hasReference) {
      expect(payload.fxReferenceObservations).toEqual({});
      return;
    }
    expect(payload.fxReferenceObservations?.peggedEUR).toEqual(observation);
    expect(payload.selectedPegReferences?.peggedEUR).toMatchObject({ kind: "fx", generation: `stablecoins:${now}`, observation });
    expect(vi.mocked(detectDepegEvents).mock.calls[0]?.[6]).toMatchObject({ selectedReferenceEvidence: { peggedEUR: observation } });
    expect(vi.mocked(confirmPendingDepegs).mock.calls[0]?.[7]).toBe(vi.mocked(detectDepegEvents).mock.calls[0]?.[6]);
  });

  it("publishes the DefiLlama snapshot and runs the downstream depeg workflow", async () => {
    const vetoedQuoteAssetIds = new Set(["usdc-circle"] as const);
    vi.mocked(fetchPrimaryPrices).mockResolvedValueOnce({ ...emptyPrimary(), vetoedQuoteAssetIds });
    const db = makeSyncDb();
    const assertCost = observeMockD1Cost(db);
    const prepare = vi.fn();
    const originalPrepare = db.prepare.bind(db);
    db.prepare = vi.fn((sql: string) => { prepare(sql); return originalPrepare(sql); }) as typeof db.prepare;
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    const result = await syncStablecoins(db);
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(result).toMatchObject({ itemCount: 60 + WITHHELD_PREFERRED_NATIVE_COUNT, productivity: { productive: true, reason: "stablecoins-cache-published" } });
    expect(metadata).toMatchObject({ cacheWriteMode: "published", casSkipped: false, downstreamSafe: true, upstreamFetchOk: true });
    expect(metadata.onchainPartition).toEqual({ candidates: 0, entered: 0, retained: 0, carried: 0,
      divergent: 0, unreadable: 0, deadlineSkipped: 0, carryExpired: 0, divergences: [], divergencesTruncated: 0 });
    expect(assertCost(result).bindingCalls).toBeGreaterThan(0);
    expect(prepare.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO cache")).length).toBeGreaterThan(0);
    const primaryCall = vi.mocked(fetchPrimaryPrices).mock.calls[0];
    expect(primaryCall?.[0]).toHaveLength(60 + WITHHELD_PREFERRED_NATIVE_COUNT);
    const trackedDb = primaryCall?.[1];
    expect(trackedDb).toBeDefined();
    expect(trackedDb).not.toBe(db);
    expect(primaryCall?.[8]).toMatchObject({ previousAssetsById: expect.any(Map) });
    expect(enrichMissingPrices).not.toHaveBeenCalled();
    const args = [trackedDb, expect.any(Array), undefined, expect.any(AbortSignal), undefined, expect.any(Object)];
    expect(detectDepegEvents).toHaveBeenCalledWith(...args, null, new Map(), new Map());
    expect(confirmPendingDepegs).toHaveBeenCalledWith(...args, expect.any(Object), null, {
      primaryPriceResults: new Map(), withheldSevereQuotes: new Map(), vetoedQuoteAssetIds,
    });
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), "defillama-stablecoins", true);
  });

  it.each([
    ["exact-par", 1, 1, "defillama", "exact_par_list_price_requires_corroboration"],
    ["list fill default", 0.9990120985638516, 5, "defillama", "list_fill_default_requires_corroboration"],
    ["coingecko-attributed fill", 0.9990120985638516, 5, "coingecko", "list_fill_default_requires_corroboration"],
  ] as const)("publishes an uncorroborated %s as unavailable", async (_label, price, count, priceSource, reason) => {
    const data = makeDlResponse(60);
    for (let i = 0; i < count; i++) Object.assign(data.peggedAssets[i], { price });
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT", priceSource,
      priceConfidence: "single-source", circulating: { peggedUSD: 100_000_000 } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const asset = (await publishFrom(data)).row("usdt-tether");
    expect(asset).toMatchObject({ price: null, priceSource: "missing" });
    expect(asset).not.toHaveProperty("priceListFillDefault");
    expect(warn.mock.calls.some(call => call.some(arg => typeof arg === "string" && arg.includes(reason)))).toBe(true);
  });

  it("keeps a corroborated exact-par DefiLlama quote admitted", async () => {
    const data = makeDlResponse(60);
    const observedAt = Math.floor(Date.now() / 1000) - 60;
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT", price: 1, priceSource: "coingecko+defillama-list", priceConfidence: "high", priceObservedAt: observedAt, priceUpdatedAt: observedAt, consensusSources: ["coingecko", "defillama-list"], agreeSources: ["coingecko", "defillama-list"], circulating: { peggedUSD: 100_000_000 } });
    expect((await publishFrom(data)).row("usdt-tether"))
      .toMatchObject({ price: 1, priceSource: "coingecko+defillama-list", priceConfidence: "single-source" });
  });

  it("keeps a list value shared by only four wrapped variants admitted", async () => {
    const data = makeDlResponse(60);
    const sharedVariantPrice = 0.999520515794015;
    for (let index = 0; index < 4; index += 1) {
      Object.assign(data.peggedAssets[index], { price: sharedVariantPrice });
    }
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT", priceSource: "defillama", priceConfidence: "single-source", circulating: { peggedUSD: 100_000_000 } });
    expect((await publishFrom(data)).row("usdt-tether"))
      .toMatchObject({ price: sharedVariantPrice, priceSource: "defillama", priceConfidence: "single-source" });
  });

  it("returns immediately when the stablecoins CAS loses to a newer writer", async () => {
    const db = makeSyncDb([{ match: "INSERT INTO cache", rows: [], runMeta: { changes: 0 } }]);
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    const result = await syncStablecoins(db);
    expect(result).toMatchObject({ itemCount: 0 });
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ rowsWritten: 0, cacheWriteMode: "skipped-newer", casSkipped: true, downstreamSafe: true });
    expect(detectDepegEvents).not.toHaveBeenCalled();
    expect(confirmPendingDepegs).not.toHaveBeenCalled();
  });

  it("returns an aborted result before creating any upstream work", async () => {
    const controller = new AbortController();
    controller.abort("already cancelled");
    const result = await syncStablecoins(makeSyncDb(), controller.signal);
    expect(result).toMatchObject({ aborted: true });
    expect(JSON.parse(result.metadata!).onchainPartition).toBeNull();
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  function mockUsdt(dlPrice: number, price: number) {
    const data = makeDlResponse(60);
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT",
      price: dlPrice, priceSource: "defillama", priceConfidence: "single-source", circulating: { peggedUSD: 100_000_000 } });
    vi.mocked(fetchPrimaryPrices).mockResolvedValueOnce({ results: new Map([["usdt-tether", {
      price, source: "coingecko", confidence: "single-source", dlPrice, cgPrice: price,
      candidateSources: ["coingecko"], agreeSources: ["coingecko"],
    }]]), stats: { attempted: 1, high: 0, singleSource: 1, cgOnly: 1, low: 0 } });
    return data;
  }

  it("clears a disagreeing undated list price when a primary source reports a severe downside", async () => {
    const data = mockUsdt(.9998, .15);
    const { result, row } = await publishFrom(data);
    expect(JSON.parse(result.metadata!).rejectedSevereQuotes).toEqual([{ stablecoinId: "usdt-tether", price: 0.15,
      referencePrice: 1, deviationBps: 8500, volume24hUsd: null, observedAt: null, reason: "severe_downside_requires_corroboration" }]);
    const asset = row("usdt-tether");
    expect(asset).toMatchObject({ price: null, priceSource: "missing", priceConfidence: null, consensusSources: [], agreeSources: [] });
  });

  it("preserves a trusted previous price across a weak temporal jump", async () => {
    const now = Math.floor(Date.now() / 1000);
    const previous = { peggedAssets: [{ id: "usdt-tether", name: "Tether", symbol: "USDT", geckoId: "tether", pegType: "peggedUSD", pegMechanism: "fiat-backed", price: 0.5, priceSource: "pyth", priceConfidence: "single-source", priceUpdatedAt: now - 120, priceObservedAt: now - 120, priceSyncedAt: now - 90, consensusSources: ["pyth"], agreeSources: ["pyth"], supplySource: "defillama", circulating: { peggedUSD: 100_000_000 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, chainCirculating: {}, chains: ["Ethereum"] }] };
    const db = makeSyncDb([{ match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [], first: { value: JSON.stringify(previous), updated_at: now - 90 } }]);
    const data = mockUsdt(.5, 1.05);
    Object.assign(data.peggedAssets[0], { geckoId: "tether" });
    const asset = (await publishFrom(data, db)).row("usdt-tether");
    expect(asset).toMatchObject({ price: 0.5, priceSource: "defillama", priceConfidence: "single-source" });
  });

  it("rehydrates a fresh price-cache observation when publication has no price", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = makeSyncDb([{ match: "SELECT asset_id, price, updated_at, source, confidence, observed_at, observed_at_mode, synced_at, agree_sources_json, consensus_sources_json FROM price_cache", rows: [{ asset_id: "usdt-tether", price: 0.25580214, updated_at: now - 120, source: "defillama-list+pyth", confidence: "high", observed_at: now - 120, observed_at_mode: null, synced_at: now - 135, agree_sources_json: '["defillama-list","pyth"]', consensus_sources_json: '["coingecko","defillama-list","pyth"]' }] }]);
    const data = makeDlResponse(60);
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT", geckoId: "tether", price: null, priceSource: undefined, priceConfidence: null, circulating: { peggedUSD: 100_000_000 } });
    const asset = (await publishFrom(data, db)).row("usdt-tether");
    expect(asset).toMatchObject({ price: 0.25580214, priceSource: "cached", priceConfidence: "fallback", priceObservedAt: now - 120, priceSyncedAt: now - 135 });
  });

  const failedIntakeCases: Array<{ label: string; routes: MockRoute[]; error: string }> = [
    { label: "HTTP failure", routes: [{ match: "api.coingecko.com", body: { tether: { usd: 1, usd_market_cap: 1e9 }, "usd-coin": { usd: 1, usd_market_cap: 1e9 } } }, { match: "stablecoins.llama.fi", body: { error: "down" }, status: 500 }], error: "DefiLlama stablecoins API failed" },
    { label: "circuit open", routes: [{ match: "api.coingecko.com", body: {} }], error: "DefiLlama stablecoins circuit open" },
    { label: "invalid payload", routes: defaultSyncRoutes(makeDlResponse(10)), error: "DefiLlama payload was structurally invalid" },
  ];

  it.each(failedIntakeCases)("fails closed on $label when fallback is insufficient", async ({ routes, error, label }) => {
    if (label === "circuit open") vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
    mockFetchWithRetry(routes);
    await expect(syncStablecoins(makeSyncDb())).rejects.toThrow(error);
    if (label !== "circuit open") expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), "defillama-stablecoins", false);
  });

  it("continues with degraded status when depeg detection fails", async () => {
    vi.mocked(detectDepegEvents).mockRejectedValueOnce(new Error("depeg crash"));
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    const result = await syncStablecoins(makeSyncDb());
    expect(result).toMatchObject({ itemCount: 60 + WITHHELD_PREFERRED_NATIVE_COUNT, status: "degraded" });
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(metadata).toMatchObject({ depegPipelineSucceeded: false, depegErrorCount: 1 });
    expect(metadata.quality).toMatchObject({
      depegObservation: null,
      depegObservationUnavailableReason: "depeg-detection-error",
    });
  });

  it("publishes the detection census as a quality finding without changing execution status", async () => {
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    const result = await syncStablecoins(makeSyncDb());
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(result.status).toBe("ok");
    expect(metadata).toMatchObject({ depegPipelineSucceeded: true, capabilities: { depegPipeline: true } });
    expect(metadata.quality).toMatchObject({
      reason: "depeg-observation-incomplete",
      depegObservation: { ...depegCensus, syncStartSec: metadata.syncStartSec },
    });
    expect(metadata.quality).not.toHaveProperty("depegObservationUnavailableReason");
  });

  it.each(["detection", "confirmation"] as const)("degrades a published sync when %s holds at capacity", async (stage) => {
    const hold = { status: "held", reason: "depeg-open-event-limit-reached" } as const;
    if (stage === "detection") vi.mocked(detectDepegEvents).mockResolvedValueOnce({ ...hold, census: null });
    else vi.mocked(confirmPendingDepegs).mockResolvedValueOnce({ ...hold, providerDiagnostics: [] });
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    const result = await syncStablecoins(makeSyncDb());
    expect(result.status).toBe("degraded");
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(metadata).toMatchObject({
      reason: "depeg-open-event-limit-reached",
      depegPipelineSucceeded: false,
      capabilities: { depegPipeline: false },
    });
    // A confirmation hold cannot overwrite the census detection already completed.
    expect(metadata.quality).toMatchObject(stage === "detection"
      ? { depegObservation: null, depegObservationUnavailableReason: "depeg-open-event-limit-reached" }
      : { depegObservation: { ...depegCensus, syncStartSec: metadata.syncStartSec } });
  });

  it("holds the whole list only when post-enrichment quarantine drops the cohort below the floor", async () => {
    const data = makeDlResponse(60);
    // Tracked intake rows always carry a registry mechanism, so use untracked
    // rows: intake admits them, and the published row schema then rejects 11.
    for (const [index, asset] of data.peggedAssets.slice(0, 11).entries()) {
      asset.id = `fixture-no-mechanism-${index}`;
      delete (asset as Partial<PeggedAsset>).pegMechanism;
    }
    const { result, writes } = await publishFrom(data);
    expect(result).toMatchObject({ itemCount: 60 + WITHHELD_PREFERRED_NATIVE_COUNT, status: "degraded" });
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ validationFailures: 1, cacheWriteMode: "blocked-invalid-payload", downstreamSafe: false });
    expect(writes.map((write) => write.key)).toContain("stablecoins:invalid-last");
    expect(writes.map((write) => write.key)).not.toContain("stablecoins");
  });

  it("quarantines malformed rows per asset through intake and publication and publishes healthy peers", async () => {
    const data = makeDlResponse(60);
    const rows: unknown[] = [...data.peggedAssets];
    const extra = (id: string, fields: Record<string, unknown>) => ({ ...data.peggedAssets[0], id, name: id, symbol: id, ...fields });
    rows.push(
      null,
      42,
      ["array-row"],
      extra("empty-supply", { circulating: {} }),
      extra("negative-supply", { circulating: { peggedUSD: -10 } }),
      extra("overflow-supply", { circulating: { peggedUSD: 1e308, peggedEUR: 1e308 } }),
      extra("zero-supply", { circulating: { peggedUSD: 0 } }),
      extra("no-mechanism", { pegMechanism: undefined }),
    );
    Object.assign(data.peggedAssets[0], {
      chainCirculating: { Ethereum: { current: { peggedUSD: 1_000_000 }, circulatingPrevDay: {}, circulatingPrevWeek: { peggedUSD: 0 } } },
    });
    const { result, writes } = await publishFrom({ peggedAssets: rows });

    const published = publishedAssets(writes);
    const publishedIds = published.map((asset) => asset.id);
    expect(publishedIds).toHaveLength(61 + WITHHELD_PREFERRED_NATIVE_COUNT);
    expect(publishedIds).toContain("zero-supply");
    for (const quarantined of ["empty-supply", "negative-supply", "overflow-supply", "no-mechanism"]) {
      expect(publishedIds).not.toContain(quarantined);
    }
    expect(published.find((asset) => asset.id === "zero-supply")?.circulating).toEqual({ peggedUSD: 0 });
    // Canonical storage preserves unavailable chain observations as null (Release B).
    expect(published.find((asset) => asset.id === "usdt-tether")?.chainCirculating).toEqual({
      Ethereum: { current: 1_000_000, circulatingPrevDay: null, circulatingPrevWeek: 0 },
    });
    // The public companion preserves the canonical unavailable-versus-observed-zero distinction.
    const companion = writes.find((write) => write.key === getResponseReadyCacheKey("stablecoins"));
    const companionBody = (JSON.parse(companion!.value) as { body: string }).body;
    expect(companion!.value).toBe(encodeResponseReadyCacheValue(companionBody, RESPONSE_READY_CACHE_SCHEMA_IDS.stablecoins));
    expect((JSON.parse(companionBody) as { peggedAssets: PeggedAsset[] }).peggedAssets.find((asset) => asset.id === "usdt-tether")?.chainCirculating)
      .toEqual({ Ethereum: { current: 1_000_000, circulatingPrevDay: null, circulatingPrevWeek: 0 } });
    expect(result).toMatchObject({ itemCount: 61 + WITHHELD_PREFERRED_NATIVE_COUNT, productivity: { publications: [expect.objectContaining({ candidateRows: 62 + WITHHELD_PREFERRED_NATIVE_COUNT, publishedRows: 61 + WITHHELD_PREFERRED_NATIVE_COUNT })] } });
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ rowsRead: 68, rowsDropped: 6 });
    expect(vi.mocked(detectDepegEvents).mock.calls[0]?.[1]).toHaveLength(61 + WITHHELD_PREFERRED_NATIVE_COUNT);
    const inRunAssets = vi.mocked(detectDepegEvents).mock.calls[0]?.[1] as PeggedAsset[] | undefined;
    expect(inRunAssets?.find((asset) => asset.id === "usdt-tether")?.chainCirculating).toEqual({
      Ethereum: { current: 1_000_000, circulatingPrevDay: null, circulatingPrevWeek: 0 },
    });
  });

  it("fails closed without dereferencing a non-array peggedAssets envelope", async () => {
    mockFetchWithRetry(defaultSyncRoutes({ peggedAssets: { not: "an array" } }));
    await expect(syncStablecoins(makeSyncDb())).rejects.toThrow("DefiLlama payload envelope was invalid (pegged-assets-not-array)");
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_STABLECOINS, false);
  });

  it("normalizes missing prices, aliases, nullable history, and reports stages", async () => {
    const data = makeDlResponse(60);
    Object.assign(data.peggedAssets[12], { price: null, priceSource: undefined, priceConfidence: null });
    const alias = data.peggedAssets[2] as unknown as Record<string, unknown>;
    delete alias.geckoId;
    alias.gecko_id = "coin-three";
    delete alias.priceConfidence;
    alias.circulatingPrevDay = null;
    alias.circulatingPrevWeek = null;
    alias.circulatingPrevMonth = null;
    const progressUpdates: CronProgressUpdate[] = [];
    const reportProgress: CronProgressReporter = async (update) => {
      progressUpdates.push(update);
    };
    const db = makeSyncDb();
    const writes = trackCacheWrites(db);
    mockFetchWithRetry(defaultSyncRoutes(data));
    await syncStablecoins(db, undefined, { reportProgress });
    const payload = publishedAssets(writes);
    expect(payload.find((asset) => asset.id === "ust-terra")).toMatchObject({ geckoId: "coin-three", priceConfidence: "single-source", circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {} });
    expect(payload.find((a) => a.id === "usdt-tether")?.listingClass).toBe("core-stablecoin");
    expect(payload.every((a) => a.listingClass !== "excluded")).toBe(true);
    expect(writes.find((w) => w.key === "stablecoins:response-ready:v2")?.value).toContain(":v3");
    expect(payload[12]).toMatchObject({ price: null, priceSource: "missing", listingClass: null });
    expect(progressUpdates.map((update) => update.stage)).toEqual(expect.arrayContaining(["intake", "price-enrichment", "price-validation", "cache-validation", "cache-write", "depeg-pipeline", "complete"]));
  });

  it("writes a CoinGecko fallback as diagnostic data when that fallback is also invalid", async () => {
    const db = makeSyncDb();
    const writes = trackCacheWrites(db);
    // Every fallback row fails the real published row schema, so quarantine leaves the cohort below the floor.
    const rowFailure = StablecoinDataSchema.safeParse({});
    vi.spyOn(StablecoinDataSchema, "safeParse").mockReturnValue(rowFailure);
    mockFetchWithRetry([{ match: "api.coingecko.com", body: fallbackCoinGeckoData() }, { match: "stablecoins.llama.fi", body: { error: "down" }, status: 500 }]);
    const result = await syncStablecoins(db);
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ validationFailures: 1, validationContext: "fallback" });
    expect(writes.map((write) => write.key)).toContain("stablecoins:invalid-last");
  });

  it("blocks a frozen feed whose observation clocks do not advance", async () => {
    const data = makeDlResponse(60);
    const now = Math.floor(Date.now() / 1000);
    // The prior generation's observation clock is one cadence old; the frozen
    // republication must not look new just because this run re-stamps it.
    const previous = JSON.stringify({
      peggedAssets: data.peggedAssets.map((asset) => ({
        id: asset.id,
        price: asset.price,
        priceSource: "defillama",
        priceConfidence: "single-source",
        priceUpdatedAt: now - 900,
        priceObservedAt: now - 900,
        priceSyncedAt: now - 900,
      })),
    });
    const staleDb = makeSyncDb([{ match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [{ value: previous, updated_at: now - 8 * 3600 }], first: { value: previous, updated_at: now - 8 * 3600 } }]);
    const { result, writes } = await publishFrom(data, staleDb);
    const metadata = JSON.parse(result.metadata ?? "{}");

    expect(result.status).toBe("degraded");
    expect(metadata).toMatchObject({
      stalenessWarning: true,
      staleWriteBlocked: true,
      cacheWriteMode: "no-write",
      downstreamSafe: false,
    });
    expect(metadata.priceStaleness?.identical).toBe(metadata.priceStaleness?.compared);
    expect(writes.map((write) => write.key)).not.toContain("stablecoins");
  });

  it("aborts during the staleness check and withholds priors from undated USD history", async () => {
    vi.mocked(recordOutcome).mockClear();
    const controller = new AbortController();
    const report = vi.fn(async (update: { stage?: string | null }) => { if (update.stage === "staleness-check") controller.abort(); });
    mockFetchWithRetry(defaultSyncRoutes(makeDlResponse(60)));
    expect(await syncStablecoins(makeSyncDb(), controller.signal, { reportProgress: report })).toMatchObject({ aborted: true });
    expect(vi.mocked(recordOutcome).mock.calls.some((call) => call[1] === CIRCUIT_SOURCE.DL_STABLECOINS && call[2] === false)).toBe(false);

    const historyData = makeDlResponse(60);
    Object.assign(historyData.peggedAssets[0], { circulatingPrevDay: null, circulatingPrevWeek: null, circulatingPrevMonth: null });
    const utcMidnight = (daysAgo: number) => { const date = new Date(); date.setUTCDate(date.getUTCDate() - daysAgo); return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1000); };
    const historyDb = makeSyncDb([{ match: "supply_history", rows: [{ stablecoin_id: "usdt-tether", snapshot_date: utcMidnight(1), circulating_usd: 900_000 }, { stablecoin_id: "usdt-tether", snapshot_date: utcMidnight(7), circulating_usd: 890_000 }, { stablecoin_id: "usdt-tether", snapshot_date: utcMidnight(30), circulating_usd: 880_000 }] }]);
    const published = (await publishFrom(historyData, historyDb)).row("usdt-tether");
    expect(published).toMatchObject({ circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {} });
    expect(published).not.toHaveProperty("supplyChangeBaselines");
  });

  it.each([
    { label: "expired globally", updatedAt: 7 * 3600, source: null, confidence: null },
    { label: "expired for its source", updatedAt: 1_800, source: "coingecko", confidence: "high" },
  ])("does not replay a $label price-cache row", async ({ updatedAt, source, confidence }) => {
    const now = Math.floor(Date.now() / 1000);
    const data = makeDlResponse(60);
    Object.assign(data.peggedAssets[0], { id: "usdt-tether", name: "Tether", symbol: "USDT", geckoId: "tether", price: 0, priceConfidence: null, circulating: { peggedUSD: 100_000_000 } });
    const db = makeSyncDb([{ match: "SELECT asset_id, price, updated_at, source, confidence, observed_at, observed_at_mode, synced_at, agree_sources_json, consensus_sources_json FROM price_cache", rows: [{ asset_id: "usdt-tether", price: 0.999, updated_at: now - updatedAt, source, confidence, observed_at: source ? now - updatedAt : null, observed_at_mode: source ? "upstream" : null, synced_at: source ? now - updatedAt : null, agree_sources_json: source ? '["coingecko"]' : null, consensus_sources_json: source ? '["coingecko"]' : null }] }]);
    const { writes } = await publishFrom(data, db);
    const published = writes.find((write) => write.key === "stablecoins");
    expect(published).toBeDefined();
    const asset = (JSON.parse(published!.value) as { peggedAssets: PeggedAsset[] })
      .peggedAssets.find((candidate) => candidate.id === "usdt-tether");
    expect(asset).toMatchObject({ id: "usdt-tether", price: null, priceSource: "missing" });
    expect(asset!.priceObservedAt).not.toBe(now - updatedAt);
  });

  it("accepts a deep JPY price when the FX cache is stale", async () => {
    const now = Math.floor(Date.now() / 1000);
    const data = makeDlResponse(60);
    Object.assign(data.peggedAssets[0], { id: "jpyc-jpyc", name: "JPYC", symbol: "JPYC", price: 0.0005, pegType: "peggedJPY" });
    const db = makeSyncDb([{ match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["fx-rates"], rows: [], first: { value: JSON.stringify({ peggedJPY: 0.0067 }), updated_at: now - 8 * 3600 } }]);
    expect((await publishFrom(data, db)).row("jpyc-jpyc")?.price).toBe(0.0005);
  });

  it.each([
    { mode: "recovery", attempts: 2, error: null },
    { mode: "exhausted parse budget", attempts: 3, error: /DefiLlama response body parse failed/ },
    { mode: "HTTP termination", attempts: 1, error: /DefiLlama stablecoins API failed/ },
  ])("handles intake $mode without real backoff", async ({ mode, attempts, error }) => {
    const cg = mockFetchWithRetry([{ match: "api.coingecko.com", body: {} }, { match: "coins.llama.fi/prices", body: { coins: {} } }]) as unknown as (url: string) => Promise<Response>;
    let dlAttempts = 0;
    fetchWithRetryMock.mockImplementation(async (url: string) => {
      if (!url.includes("/stablecoins?includePrices=true")) return cg(url);
      dlAttempts++;
      if (mode === "HTTP termination") return new Response("", { status: 502 });
      if (mode !== "recovery" || dlAttempts === 1) return throwingDlResponse();
      return jsonResponse(makeDlResponse(60));
    });
    const pending = syncStablecoins(makeSyncDb());
    const assertion = error
      ? expect(pending).rejects.toThrow(error)
      : expect(pending).resolves.toMatchObject({ itemCount: 60 + WITHHELD_PREFERRED_NATIVE_COUNT });
    await vi.runAllTimersAsync();
    await assertion;
    expect(dlAttempts).toBe(attempts);
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), CIRCUIT_SOURCE.DL_STABLECOINS, error === null);
  });
});

describe("stampPriceMetadata", () => {
  it("preserves existing provenance and applies supplied consensus/agreement metadata", () => {
    const withSources = { id: "test", name: "Test", symbol: "T", circulating: {}, chains: [] } as PeggedAsset;
    stampPriceMetadata(withSources, "coingecko+defillama-list", "high", 1234, null, ["coingecko", "defillama-list"], ["coingecko"]);
    expect(withSources).toMatchObject({ priceSource: "coingecko+defillama-list", priceConfidence: "high", priceUpdatedAt: 1234, consensusSources: ["coingecko", "defillama-list"], agreeSources: ["coingecko"] });
    const existing = { id: "test", name: "Test", symbol: "T", circulating: {}, chains: [], consensusSources: ["existing"], agreeSources: ["existing"] } as PeggedAsset;
    stampPriceMetadata(existing, "cached", "fallback", 5678);
    expect(existing).toMatchObject({ consensusSources: ["existing"], agreeSources: ["existing"] });
  });
});
