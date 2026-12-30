import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyPrimaryDepegTrust } from "@shared/lib/depeg-primary-trust";
import { createAuthoritativeLivePriceOverrideStats } from "../../../lib/authoritative-price-sources";
import { createEmptyPrimaryConsensusQuoteMaps } from "../enrich-prices-primary-provider-collection";
import { buildPrimaryConsensusResults } from "../enrich-prices-primary-consensus";
import { applyConsensusResults, createValidationContextResolver } from "../pricing";
import { runDepegPipeline, runPostEnrichmentPricePipeline, type PostEnrichmentInput } from "../post-enrichment";
import * as checks from "../single-source-price-checks";
import { anchorBooksDisagree, freshMark, vetoedQuoteAssets } from "../quote-anchor";
import { aeroTarget as makeAeroTarget, makeV3Target } from "../../measured-execution/__tests__/measured-execution.test-support";
import { buildAeroPricingProbeTargets, buildPancakeMeasuredExecutionTargets, buildSlipstreamMeasuredExecutionTargets, createPricingOnlyCapture } from "../../measured-execution/inventory";
import { computeUniswapV4PoolId, UNISWAP_V4_HOOK_FREE_ADDRESS as hookAddress } from "../../measured-execution/uniswap-v4";
import { accumulateNativeScoringPools } from "../../dex-liquidity/native-scoring-pools";
import { createKnownPoolIdentityIndex, createConcentratedFeeTierIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { loadPricingProbeTargets, rememberPricingProbeTargets, rememberAeroPricingProbeTargets, publishDexShadowMeasuredTargetInventory, publishDexMeasuredTargetInventory } from "../../measured-execution/persistence";
import * as probes from "../../measured-execution/price-probes";
import type * as AbortModule from "../../../lib/abort";
import { buildSourceDepthDistributionFromAssets, hasLiveFamilyAgreement } from "@shared/lib/price-source-depth";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { normalizeStablecoinsPayload } from "../payload-normalize";
import * as supplyRestore from "../supply-restore";
import * as progress from "../enrich-prices-progress";
import * as dex from "../enrich-prices-dexscreener-pass";
import * as lifecycle from "../../../lib/pricing-provider-lifecycle";
import * as addressProviders from "../../../lib/address-price-providers";
import * as circuit from "../../../lib/circuit-breaker";
import { getCache, setCacheIfNewer } from "../../../lib/db-cache";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { buildChainRpcs } from "../../../lib/chain-registry";
import { CRON_TIMEOUT_MS } from "../../../lib/cron-timeouts";
import * as dexscreener from "../../../lib/dexscreener";
import { coingeckoResponse } from "../../../lib/__tests__/address-price-providers.test-support";
import * as coverage from "../../../lib/stablecoin-publication-coverage";
import type { StablecoinPriceGapReview } from "../../../lib/stablecoin-publication-coverage";
import { DEX_REFRESH_CACHE_KEY, PRICE_CORROBORATION_OBSERVATIONS_KEY, loadPriceCorroborationObservations } from "../price-corroboration-observations";
import { pendingPriceChecks, type PeggedAsset } from "../../../lib/pegged-asset";
import { nextDexRefreshCursor, planDexRefresh, runPriceDexRefresh } from "../price-dex-refresh";
import { makePeggedAsset, makePrimaryPriceResultFixture as mark } from "./_fixtures";
import * as shortLived from "../price-short-lived-refresh";
import * as dlContract from "../enrich-prices-defillama-pass";
import * as jupiterPass from "../enrich-prices-jupiter-pass";

const { sleepWithSignalMock } = vi.hoisted(() => ({ sleepWithSignalMock: vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => undefined) }));
vi.mock("../../../lib/abort", async (importOriginal) => ({ ...await importOriginal<typeof AbortModule>(), sleepWithSignal: sleepWithSignalMock }));

const now = 1_800_000_540, id = "usdaf-asymmetry", dexCircuit = CIRCUIT_SOURCE.DEXSCREENER_PRICES_REFRESH, noQuotes = { resolved: 0, failures: [] };
const refreshStats = (cohortSize = 0, resolved = 0) => ({ cohortSize, resolved, failedPasses: [], timedOut: false });
const missingAsset = (id: string, symbol: string) => makePeggedAsset({ id, symbol, price: null });
const missingUsdc = () => missingAsset("usdc-circle", "USDC");
const primary = (id: string, symbol: string, price = 1) => makePeggedAsset({ id, symbol, price, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: now, priceObservedAtMode: "upstream" });
function routes(asset: PeggedAsset) {
  const reviewed = dex.buildDexScreenerTargets(asset), secondary = reviewed.find(row => row.chain !== reviewed[0].chain)!;
  return { reviewed, secondary, hint: { id: asset.id, chain: secondary.chain, target: secondary.address } };
}
const target = { id, chain: "ethereum", target: "0x9cf12ccd6020b6888e4d4c4e4c7aca33c1eb91f8" };
const reviewedUsdn: StablecoinPriceGapReview = { stablecoinId: "usdn-smardex", owner: "ops", reason: "fixture gap review", sources: ["https://api.coingecko.com/api/v3/coins/smardex-usdn/tickers"], reviewedAt: Date.UTC(2026, 11, 4, 21, 23) / 1000, expiresAt: Date.UTC(2026, 11, 18, 21, 23) / 1000 };
const observation = (observedAt: number, price = 0.99) => ({ ...target, source: "dexscreener-exact", price, observedAt, observedAtMode: "local_fetch" as const, recentActivity: { evidence: "positive-volume-m5" as const, collectedAt: observedAt } });
const published = () => missingAsset(id, "USDaf");
const allUnpriced = () => [...ACTIVE_META_BY_ID.values()].map(({ id, symbol }) => missingAsset(id, symbol));
const dexQuote = (price: number) => ({ price, priceSource: "dexscreener-exact", priceConfidence: "fallback", priceObservedAt: now, priceObservedAtMode: "local_fetch" } as const);
const dexDiagnostic = (status = 200, errorClass?: "rate-limited" | "timeout") => ({ source: "dexscreener-exact", stage: "fallback", endpoint: "test", status, ok: !errorClass, success: !errorClass, ...(errorClass ? { errorClass } : {}) } as const);
const ethereumDexPricedRows = (count: number) => [...ACTIVE_META_BY_ID.values()].filter((meta) => dex.buildDexScreenerTargets({ id: meta.id, name: meta.name, symbol: meta.symbol })[0]?.chain === "ethereum").slice(0, count).map(({ id, symbol }) => makePeggedAsset({ id, symbol, ...dexQuote(1) }));
const missingMoveUsd = () => missingAsset("moveusd-cfx", "MOVEUSD"), overflowRows = () => [...ethereumDexPricedRows(7 * 30), missingMoveUsd()];
const fixtures = createLatestSchemaFixtureTracker();
let db: D1Database;
const loadAt = (age: number) => loadPriceCorroborationObservations(db, now + age);
const runRefresh = (options: Partial<Omit<Parameters<typeof runPriceDexRefresh>[0], "db">> = {}) => runPriceDexRefresh({ db, syncStartSec: now, ...options });
const refreshCache = () => getCache(db, DEX_REFRESH_CACHE_KEY);
async function seedCache(key: string, payload: unknown, at = now) { const value = typeof payload === "string" ? payload : JSON.stringify(payload); await setCacheIfNewer(db, key, value, at); return value; }
const seedHints = (targets: unknown[], addressTargets?: unknown[]) => seedCache(DEX_REFRESH_CACHE_KEY, { observations: [], targets, cursor: 0, addressTargets }, now - 900);
const readRefreshState = async () => JSON.parse((await refreshCache())!.value);
const seedObservation = (at: number, price?: number) => seedCache(DEX_REFRESH_CACHE_KEY, { observations: [observation(at, price)], targets: [target], cursor: 0 }, at);
const publishPrice = (asset: PeggedAsset, syncStartSec: number, extra?: Partial<PostEnrichmentInput>) => runPostEnrichmentPricePipeline({ assets: [asset], db, syncStartSec, validationContexts: createValidationContextResolver(), authoritativeOverrides: new Map(), authoritativeOverrideStats: createAuthoritativeLivePriceOverrideStats(), priceCache: new Map(), ...extra }, "");
const cg = (id: string, symbol: string, at: number) => ({ ...primary(id, symbol), priceSyncedAt: at, priceObservedAt: at, consensusSources: ["coingecko"], agreeSources: ["coingecko"] });
const originalMark = { price: 1, priceSource: "coingecko", priceConfidence: "single-source", consensusSources: ["coingecko"], agreeSources: ["coingecko"] };
function expectUnchecked(asset: PeggedAsset) { const row = serialized(asset); expect(row).toMatchObject(originalMark); expect(row).not.toHaveProperty("priceChecks"); }
const serialized = (asset: PeggedAsset) => normalizeStablecoinsPayload({ peggedAssets: [asset] }, asset.priceSyncedAt!).peggedAssets[0];
beforeEach(() => { ({ db } = fixtures.open()); vi.spyOn(shortLived, "runShortLivedPriceRefresh").mockResolvedValue({ contractRefresh: refreshStats(), jupiterRefresh: refreshStats(), observations: [] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); fixtures.closeAll(); });
function prepareRefresh(...assets: PeggedAsset[]) {
  setPublished(...(assets.length ? assets : [published()]));
  vi.spyOn(progress, "loadFxRatesForPriceBounds").mockResolvedValue(undefined);
  vi.spyOn(lifecycle, "isProviderCircuitAllowed").mockResolvedValue(true);
  vi.spyOn(lifecycle, "recordProviderOutcomeSafe").mockResolvedValue(undefined);
  return vi.spyOn(dex, "runDexScreenerPass").mockResolvedValue(noQuotes);
}
function resolveOnly(id: string, price: number, observedAt?: number): typeof dex.runDexScreenerPass {
  return async (assets, _fx, _db, _signal, _history, _now, _missing, batch) => {
    const targetOutcomes = batch!.map(({ entry, target }): dex.DexScreenerTargetOutcome => {
      const route = { assetId: entry.asset.id, chain: target.chain, target: target.address, candidateAt: now };
      if (entry.asset.id !== id) return { ...route, result: "empty", rejectionClass: "empty-response" };
      Object.assign(assets[entry.index], dexQuote(price));
      return { ...route, result: "resolved", observedAt, recentActivity: { evidence: "positive-volume-m5", collectedAt: observedAt ?? now } };
    });
    return { resolved: targetOutcomes.filter(o => o.result === "resolved").length, failures: [], targetOutcomes, diagnostics: [{ ...dexDiagnostic(), assetAttempts: targetOutcomes.map(o => ({ ...o, adapter: "dexscreener-exact", source: "dexscreener-exact", state: "attempted", replaySafe: false })) }] };
  };
}
const waitForAbort = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
const stallBatch = (fetch: ReturnType<typeof prepareRefresh>) => new Promise<AbortSignal>(started => { fetch.mockImplementationOnce((_a, _f, _d, signal) => { started(signal!); return waitForAbort(signal!); }); });
const setPublished = (...assets: PeggedAsset[]) => vi.spyOn(supplyRestore, "loadPreviousStablecoinsById").mockResolvedValue({ previousAssetsById: new Map(assets.map((asset) => [asset.id, asset])), cacheState: { state: "ok" } });

describe("DEX refresh continuity", () => {
  it("keeps a reviewed secondary route and rejects an unknown hint", () => {
    const asset = { ...missingUsdc(), address: "ethereum:0xwrong" };
    const { reviewed, secondary, hint } = routes({ ...asset, address: undefined });
    const plan = planDexRefresh([asset], [hint], 0);
    expect(plan.batches[0][0].target).toEqual(secondary);
    expect(planDexRefresh([asset], [{ id: asset.id, chain: "ethereum", target: "0xwrong" }], 0).batches[0][0].target).toEqual(reviewed[0]);
  });
  it.each(["empty", "under-liquidity", "404"] as const)("invalidates an answered %s secondary hint and rediscovers the canonical route", async (response) => {
    const asset = missingUsdc();
    prepareRefresh(asset).mockRestore();
    const { reviewed, secondary, hint } = routes(asset);
    await seedHints([hint]);
    const pairs = response === "under-liquidity" ? [{
      chainId: secondary.chain, dexId: "test", pairAddress: "0xpool",
      baseToken: { address: secondary.address, symbol: "USDC", name: "USDC" },
      quoteToken: { address: "0xquote", symbol: "USD", name: "USD" }, priceUsd: "1",
      liquidity: { usd: 1, base: 1, quote: 1 }, volume: null, pairCreatedAt: null,
    }] : [];
    vi.spyOn(dexscreener, "fetchDsTokenPoolsWithStatus").mockResolvedValue({
      ok: response !== "404", status: response === "404" ? 404 : 200, pairs,
    });
    const summary = await runRefresh();
    expect(summary).toMatchObject({ resolved: 0, attemptedBatches: 1, errorClasses: [] });
    expect(summary.assetDiagnostics).toEqual([expect.objectContaining({ assetId: asset.id, inCohort: true, hinted: true,
      attempt: expect.objectContaining({ result: "empty", rejectionClass: response === "under-liquidity" ? "missing-liquidity" : "empty-response" }) })]);
    expect(summary.providerDiagnostics).toEqual([expect.objectContaining({ status: response === "404" ? 404 : 200, success: true })]);
    const state = await readRefreshState();
    expect(state.targets).toEqual([]);
    expect(planDexRefresh([asset], state.targets, 0).batches[0][0].target).toEqual(reviewed[0]);
  });

  it("keeps cohort diagnostics ahead of stale hints and invalidates only answered misses", async () => {
    const peer = missingUsdc();
    const fetch = prepareRefresh(published(), peer);
    const peerTarget = dex.buildDexScreenerTargets(peer)[0];
    const staleHints = [...ACTIVE_META_BY_ID.values()].filter((meta) => meta.id !== id && meta.id !== peer.id).flatMap((meta) => {
      const route = dex.buildDexScreenerTargets({ id: meta.id, name: meta.name, symbol: meta.symbol })[0];
      return route ? [{ id: meta.id, chain: route.chain, target: route.address }] : [];
    }).slice(0, 21);
    const hints = [...staleHints, target, { id: peer.id, chain: peerTarget.chain, target: peerTarget.address }];
    await seedHints(hints);
    fetch.mockImplementation(resolveOnly(peer.id, 1));
    const summary = await runRefresh();
    expect(summary.assetDiagnostics.slice(0, 2)).toMatchObject([
      { assetId: id, inCohort: true, attempt: { result: "empty" } }, { assetId: peer.id, inCohort: true, attempt: { result: "resolved" } },
    ]);
    expect(summary.assetDiagnosticsTruncated).toBe(3);
    const state = await readRefreshState();
    expect(state.targets).toEqual([...staleHints, { ...hints[hints.length - 1], observedAt: now }]);
  });


  it("retains validated secondary hints through a healthy primary-price interlude", () => {
    const asset = primary("usdc-circle", "USDC"), { secondary, hint: route } = routes(asset), hint = { ...route, observedAt: now - 900 };
    const healthy = planDexRefresh([asset], [hint], 0);
    expect([healthy.cohort, [...healthy.targetsById.values()]]).toEqual([[], [hint]]);
    expect(planDexRefresh([{ ...asset, price: null }], [...healthy.targetsById.values()], 0).batches[0][0].target).toEqual(secondary);
  });

  it("refreshes already DEX-priced active rows but excludes other priced and untracked rows", () => {
    const rows = [published(), makePeggedAsset({ id: "usdc-circle", ...dexQuote(1) }), primary("usdt-tether", "USDT"), makePeggedAsset({ id: "not-tracked", price: null })];
    expect(planDexRefresh(rows, [], 0).cohort.map((r) => r.id)).toEqual([id, "usdc-circle"]);
  });

  it("skips missing rows under a reviewed price gap but keeps reviewed rows that are DEX-priced", () => {
    const plan = planDexRefresh([makePeggedAsset({ id: "aid-gaib", price: null }), makePeggedAsset({ id: "deuro-deuro", ...dexQuote(0.017) }), makePeggedAsset({ id: "usdt-tether", price: null })], [], 0, new Set(["aid-gaib", "deuro-deuro"]));
    expect([plan.cohort.map((r) => r.id), plan.acknowledgedGapsSkipped]).toEqual([["usdt-tether", "deuro-deuro"], 1]);
  });

  it("batches missing-price rows ahead of already DEX-priced refreshes under budget overflow", () => {
    // Seven full refresh batches must yield to a missing Solana quote.
    const plan = planDexRefresh(overflowRows(), [], 0);
    expect(plan.allBatchCount).toBeGreaterThan(7);
    expect([plan.batches.length, plan.missingBatchCount, plan.rotationTier, plan.batches[0].map(({ entry }) => entry.asset.id), nextDexRefreshCursor(plan, 0), nextDexRefreshCursor(plan, plan.missingBatchCount + 3)])
      .toEqual([7, 1, "refresh", ["moveusd-cfx"], 0, 3]);
  });

  it("probes a missing-price row first and publishes its qualified DEX price until collection expiry", async () => {
    vi.setSystemTime(now * 1000);
    const missing = missingMoveUsd();
    prepareRefresh(...ethereumDexPricedRows(7 * 30), missing).mockRestore();
    vi.spyOn(dexscreener, "fetchDsTokenPoolsWithStatus").mockImplementation(async (chain, addresses) => ({
      ok: true, status: 200,
      pairs: chain === "solana" && String(addresses).includes("3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm")
        ? [{ chainId: "solana", dexId: "orca", pairAddress: "63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh",
          baseToken: { address: "3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm", name: "MoveUSD", symbol: "MOVEUSD" },
          quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", name: "USD Coin", symbol: "USDC" },
          priceNative: "0.9993", priceUsd: "0.9993", liquidity: { usd: 103_088.44, base: 5_117, quote: 97_974 }, volume: { h24: 0.18, m5: 0.1 }, pairCreatedAt: 1_713_827_704_000 }] : [],
    } as never));
    const summary = await runRefresh();
    expect(summary).toMatchObject({ attemptedBatches: 7, resolved: 1 });
    expect(summary.providerDiagnostics[0]).toMatchObject({ chain: "solana", resolvedCount: 1 });
    expect(summary.assetDiagnostics.find(({ assetId }) => assetId === missing.id)?.attempt).toMatchObject({ result: "resolved", observedAt: undefined });
    const state = await readRefreshState();
    expect(state.observations).toMatchObject([{ id: missing.id, price: 0.9993, observedAt: now, observedAtMode: "local_fetch", recentActivity: { evidence: "positive-volume-m5", collectedAt: now } }]);
    expect(state.cursor).toBe(6);
    vi.setSystemTime((now + 60) * 1000);
    expect(await publishPrice(missing, now + 60)).toMatchObject({ cachedFallbackCount: 1 });
    expect(missing).toMatchObject({ price: 0.9993, priceObservedAt: null, priceUpdatedAt: null, priceSyncedAt: now, priceObservedAtMode: "unknown", priceConfidence: "fallback", priceSource: "dexscreener-exact" });
    expect([classifyPrimaryDepegTrust(missing, now + 60), (await loadAt(900)).byId.has(missing.id)]).toEqual(["confirm_required", false]);
  });

  it("bounds batches and rotates fairly within the overflowing missing tier", () => {
    const assets = allUnpriced(), first = planDexRefresh(assets, [], 0), cursor = nextDexRefreshCursor(first, first.batches.length), next = planDexRefresh(assets, [], cursor);
    expect(first.allBatchCount).toBeGreaterThan(7);
    expect([first.batches.length, first.batches.every((b) => b.length <= 30), first.rotationTier, cursor, next.missingBatchCount]).toEqual([7, true, "missing", 7, next.allBatchCount]);
    expect(next.batches[0][0].entry.asset.id).not.toBe(first.batches[0][0].entry.asset.id);
    expect(new Set([...first.batches, ...next.batches].flat().map((i) => i.entry.asset.id)).size).toBeGreaterThan(new Set(first.batches.flat().map((i) => i.entry.asset.id)).size);
  });

  it("imports a successful hourly secondary hint instead of falling back to the first deployment", async () => {
    const asset = makePeggedAsset({ id: "usdc-circle", symbol: "USDC", ...dexQuote(1) }), { secondary, hint } = routes(asset), fetch = prepareRefresh(asset);
    await seedCache(PRICE_CORROBORATION_OBSERVATIONS_KEY, [{ ...observation(now), ...hint }]);
    await runRefresh({ syncStartSec: now + 900 });
    expect(fetch.mock.calls[0][7]?.[0].target).toEqual(secondary);
  });

  it.each(["cngn-compliant-naira", "krwq-iq"])("stages %s mirrors on CG clock", async (id) => {
    vi.useFakeTimers({ now: now * 1000 });
    vi.mocked(shortLived.runShortLivedPriceRefresh).mockRestore();
    vi.spyOn(jupiterPass, "runJupiterPass").mockResolvedValue(noQuotes);
    const { symbol, geckoId, contracts, flags } = ACTIVE_META_BY_ID.get(id)!, { chain, address } = contracts![0];
    const pegType = "pegged" + flags.pegCurrency, asset = { ...missingAsset(id, symbol), pegType }, rates = { [pegType]: .0007 };
    prepareRefresh(asset);
    vi.mocked(progress.loadFxRatesForPriceBounds).mockResolvedValue(rates);
    const src = "coingecko-mirror", q = { symbol, confidence: .99, price: .000701, timestamp: now - 60 };
    mockFetch([{ match: "coins.llama.fi", body: { coins: { [`${chain}:${address}`]: q, [`coingecko:${geckoId}`]: q } } }]);
    expect((await runRefresh()).sharedRefreshReceipts?.observations).toEqual([{ id, source: src, price: q.price, observedAt: q.timestamp, observedAtMode: "upstream" }]);
    vi.setSystemTime((now + 360) * 1000);
    await publishPrice(asset, now + 360, { validationReferences: { rates, type: "fresh", updatedAt: now } });
    expect(asset).toMatchObject({ priceSource: src, priceObservedAt: q.timestamp, priceConfidence: "fallback" });
    expect(hasLiveFamilyAgreement([src, "coingecko"], [src, "coingecko"])).toBe(false);
    expect((await loadAt(840)).summary.discarded.sourceExpired).toBe(1);
    vi.setSystemTime((now + 900) * 1000);
    expect(await runRefresh({ syncStartSec: now + 900 })).toMatchObject({ contractRefresh: { cohortSize: 1 }, sharedRefreshReceipts: { observations: [] } });
  });

  it("stages current contract and Jupiter quotes without rewriting their observation clocks", async () => {
    prepareRefresh();
    const observations = [
      { id: "m-m0", source: "defillama-contract", price: 0.997, observedAt: now - 60, observedAtMode: "upstream" as const },
      { id: "xo-exodus", source: "jupiter", price: 0.999, observedAt: now, observedAtMode: "upstream" as const },
    ];
    const check = { id: "usdc-circle", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", price: .999, observedAt: now - 30, blockId: 5001, liquidityUsd: 50000 };
    vi.mocked(shortLived.runShortLivedPriceRefresh).mockResolvedValueOnce({ jupiterChecks: [check], contractRefresh: refreshStats(2, 1), jupiterRefresh: refreshStats(2, 1), observations });
    const chainRpcs = new Map(), summary = await runRefresh({ jupiterApiKey: "test-key", chainRpcs });
    expect(shortLived.runShortLivedPriceRefresh).toHaveBeenCalledWith(expect.objectContaining({ db, jupiterApiKey: "test-key", chainRpcs }));
    expect(summary).toMatchObject({ contractRefresh: { resolved: 1 }, jupiterRefresh: { resolved: 1 } });
    const state = await readRefreshState(), staged = await loadAt(360);
    expect([state.observations, staged.byId.has(check.id), staged.jupiterChecks?.get(check.id)]).toEqual([observations, false, check]);
    const at = now + 360; vi.setSystemTime(at * 1000);
    const coin = cg(check.id, "USDC", at), publish = () => publishPrice(coin, at, { primaryPriceResults: new Map([[coin.id, mark({ observedAt: at })]]) });
    await publish();
    const row = serialized(coin);
    expect(row).toMatchObject({ priceChecks: [{ source: "jupiter", priceUsd: .999, observedAt: now - 30, checkedAt: at, agrees: true }], consensusSources: ["coingecko"], agreeSources: ["coingecko"] });
    const pair = ["coingecko", "kraken"], source = pair.join("+"), both = { ...coin, priceSource: source, consensusSources: pair, agreeSources: pair, priceConfidence: "high" as const };
    await publishPrice(both, at, { primaryPriceResults: new Map([[both.id, mark({ source, confidence: "high", agreeSources: pair, observedAt: at, allPrices: { coingecko: 1, kraken: 1 } })]]) });
    expect(serialized(both)).toMatchObject({ priceChecks: [{ source: "jupiter", freshnessBudgetSec: 420 }] });
    expect(serialized(row)).not.toHaveProperty("priceChecks"); expect(serialized({ ...coin, price: .97 })).not.toHaveProperty("priceChecks");
    for (const age of [299, 1260]) expect((await loadAt(age)).jupiterChecks).toBeUndefined();
    for (const age of [300, 900]) expect((await loadAt(age)).jupiterChecks?.get(check.id)).toEqual(check);
    await seedCache(DEX_REFRESH_CACHE_KEY, { ...state, jupiterChecks: [{ ...check, observedAt: at - 900 }] });
    expect(await publish()).toMatchObject({ singleSourceChecks: { jupiterObservations: 1, checkedAssets: 0, rejects: { "expired-at-check": 1 } } });
    expectUnchecked(coin);
    for (const jupiterChecks of [[], null, [check, check], [{ ...check, mint: "wrong" }], [{ ...check, liquidityUsd: 1 }], [{ ...check, observedAt: now + 361 }], [{ ...check, observedAt: now - 1800 }]]) {
      await seedCache(DEX_REFRESH_CACHE_KEY, { jupiterChecks, observations: [...observations, { ...observations[0], observedAt: at + 1 }] });
      const loaded = await loadAt(360);
      expect([loaded.summary.discarded.futureTime, Boolean(loaded.jupiterChecks?.size), loaded.byId.size]).toEqual([1, false, 2]);
    }
    expect([staged.byId.get("m-m0")?.[0].observedAt, staged.byId.get("xo-exodus")?.[0].observedAt]).toEqual([now - 60, now]);
  });

  it.each([[PRICE_CORROBORATION_OBSERVATIONS_KEY, "jupiter", "xo-exodus", 30], [DEX_REFRESH_CACHE_KEY, "jupiter", "xo-exodus", 30], [DEX_REFRESH_CACHE_KEY, "defillama-contract", "a7a5-old-vector", 2 * 3600]] as const)("requires an upstream observation clock for %s %s", async (key, source, assetId, ageSec) => {
    const obs = { id: assetId, source, price: 0.999, observedAt: now - ageSec };
    for (const observedAtMode of ["local_fetch", "upstream"] as const) {
      const row = { ...obs, observedAtMode };
      await seedCache(key, key === DEX_REFRESH_CACHE_KEY ? { observations: [row] } : [row], observedAtMode === "upstream" ? now + 1 : now);
      const { byId, summary } = await loadAt(60);
      expect(byId.get(row.id)).toEqual(observedAtMode === "upstream" ? [row] : undefined);
      expect(summary.discarded.sourceIneligible).toBe(observedAtMode === "local_fetch" ? 1 : 0);
    }
  });

  it("retains rotated Aero identities only in pricing on their original clock", async () => {
    const target = makeAeroTarget({ capturedAt: now });
    expect(probes.reversePriceProbeTarget(target)).toBeNull();
    expect(probes.reversePriceProbeTarget(target, true)).toBeTruthy();
    const write = (at: number, targets = [target]) => publishDexShadowMeasuredTargetInventory({ db, capturedAt: at, targets }), next = makeV3Target({ capturedAt: now + 3600 });
    await publishDexMeasuredTargetInventory({ db, capturedAt: now + 3600, targets: [next] });
    await seedCache("price:slipstream-targets:v1:active", "{");
    expect(await loadPricingProbeTargets(db, now + 4200)).toMatchObject({ targets: [next], telemetry: { status: "ok", lanes: { active: "ok", shadow: "missing-generation" } } });
    await write(now);
    expect((await loadPricingProbeTargets(db, now + 86401)).targets).toEqual([next]);
    await write(now + 3600, [next]);
    for (const age of [86400, 86401]) expect((await loadPricingProbeTargets(db, now + age)).targets).toEqual(age === 86400 ? [next, target] : [next]);
  });

  function resolveWave(asset: PeggedAsset, quoteMaps: ReturnType<typeof createEmptyPrimaryConsensusQuoteMaps>, nowSec: number) {
    const results = new Map();
    buildPrimaryConsensusResults({ candidates: [{ ...asset, geckoId: asset.id }], quoteMaps, nowSec, resolveDlListQuote: () => undefined, results, dexRows: new Map(), dexPriceSources: new Map(), stats: { attempted: 0, high: 0, singleSource: 0, cgOnly: 0, low: 0 } });
    return results;
  }

  function setupSell(stablecoinId: string, retainedTvlUsd = 100_000, rate = 990000, usdt = false) {
    const tokenIn = { ...makeV3Target().tokenIn, address: "0x73a15fed60bf67631dc6cd7bc5b6e8da8190acf5" as const, trackedAssetId: stablecoinId, decimals: 18 };
    const tokenOut = usdt ? { ...makeV3Target().tokenOut, address: "0xdac17f958d2ee523a2206206994597c13d831ec7" as const } : { ...makeV3Target().tokenIn, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as const };
    const route = makeV3Target({ retainedTvlUsd, stablecoinId, tokenIn, tokenOut, poolTokenAddresses: [tokenIn.address, tokenOut.address], capturedAt: now }), reverse = probes.reversePriceProbeTarget(route)!;
    const point = (size: number) => ({ amountInRaw: String(BigInt(size) * 10n ** 18n), amountOutRaw: String(size * rate), inputUsd: size, outputUsd: size, callData: "0x00", returnData: "0x", costBps: 0, passesCostBound: true });
    const quote = { target: route, small: point(1000), depth: point(10000), blockNumber: 123, blockHash: ("0x" + "a".repeat(64)) as `0x${string}`, blockTimestamp: now - 1 };
    const probe = vi.spyOn(probes, "probePriceRoutes").mockResolvedValue({ quotes: [quote], requestsUsed: 6, rejections: {} });
    return { route, reverse, probe, quote, point };
  }

  async function setupAmmBudget(remainingMs: number) {
    vi.useFakeTimers({ now: now * 1000 });
    const asset = cg("usd0-usual", "USD0", now);
    const { route, probe } = setupSell(asset.id);
    await publishDexMeasuredTargetInventory({ db, capturedAt: now, targets: [route] });
    const wave = createEmptyPrimaryConsensusQuoteMaps();
    wave.bitstampPrices.set("USDC", 1);
    wave.bitstampObservedAtBySymbol.set("USDC", now);
    const syncStartSec = now - (CRON_TIMEOUT_MS["sync-stablecoins"] - 60_000 - remainingMs) / 1000;
    const parent = new AbortController();
    const run = (database = db, runDeadlineMs?: number) => checks.runPreConsensusAmmProbes({
      db: database, chainRpcs: buildChainRpcs(), syncStartSec, signal: parent.signal, runDeadlineMs,
    }, [asset], wave);
    return { run, probe, parent };
  }

  it.each([
    { remainingMs: 30_000, quoteMs: 10_000 },
    { remainingMs: 16_000, quoteMs: 4_000 },
  ])("gives RPCs $quoteMs ms after 12s of AMM inventory with $remainingMs ms before publication", async ({
    remainingMs, quoteMs,
  }) => {
    const { run, probe, parent } = await setupAmmBudget(remainingMs);
    const pending = run();
    // Advance before the first asynchronous D1 read settles.
    vi.advanceTimersByTime(12_000);
    expect((await pending).summary).toMatchObject({ status: "ok", inventoryMs: 12_000, quoted: 1 });
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({
      deadlineMs: Date.now() + quoteMs, signal: parent.signal,
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { remainingMs: 30_000, inventoryMs: 15_000 },
    { remainingMs: 3_000, inventoryMs: 3_000 },
  ])("stops a stalled AMM inventory read at $inventoryMs ms with $remainingMs ms before publication", async ({
    remainingMs, inventoryMs,
  }) => {
    const { run, probe } = await setupAmmBudget(remainingMs);
    const stalled = mockD1([{ match: "FROM surface_publication_generations", rows: [], delayMs: inventoryMs + 1 }]);
    const pending = run(stalled);
    await vi.advanceTimersByTimeAsync(inventoryMs);
    expect((await pending).summary).toMatchObject({ status: "deadline", inventoryMs });
    expect(probe).not.toHaveBeenCalled();
    // When the binding finally resolves, the cancelled loader must not start the next read.
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled.getHistory()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clips AMM inventory to the shortened slot's publication reserve", async () => {
    const { run, probe } = await setupAmmBudget(30_000);
    const runDeadlineMs = Date.now() + 63_500;
    const stalled = mockD1([{ match: "FROM surface_publication_generations", rows: [], delayMs: 4_000 }]);
    const pending = run(stalled, runDeadlineMs);
    await vi.runAllTimersAsync();
    expect((await pending).summary).toMatchObject({ status: "deadline", inventoryMs: 3_500 });
    expect(probe).not.toHaveBeenCalled();
    expect(stalled.getHistory()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives RPCs only the time left before the shortened slot's publication reserve", async () => {
    const { run, probe } = await setupAmmBudget(30_000);
    const runDeadlineMs = Date.now() + 68_500;
    const pending = run(db, runDeadlineMs);
    vi.advanceTimersByTime(4_000);
    expect((await pending).summary).toMatchObject({ status: "ok", inventoryMs: 4_000, quoted: 1 });
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs: runDeadlineMs - 60_000 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips both AMM phases when the publication reserve has already started", async () => {
    const { run, probe } = await setupAmmBudget(0);
    const unused = mockD1();
    expect((await run(unused)).summary).toEqual({ status: "deadline" });
    expect(unused.getHistory()).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("rejects late inventory even if its timer callback has not run", async () => {
    const { run, probe } = await setupAmmBudget(30_000);
    const pending = run();
    vi.setSystemTime(Date.now() + 15_001);
    expect((await pending).summary).toMatchObject({ status: "deadline", inventoryMs: 15_001 });
    expect(probe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates parent cancellation during AMM inventory and releases the timer", async () => {
    const { run, probe, parent } = await setupAmmBudget(30_000);
    const pending = run();
    const reason = new Error("sync cancelled");
    parent.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(probe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["uniswap-v3", "uniswap-v4", "pancakeswap", "aerodrome-slipstream", "aero-slipstream"])("probes an unscored single-source coin on %s", async project => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const id = "dola-inverse-finance", base = project.includes("slipstream"), chain = base ? "base" : "ethereum";
    const { route, quote, probe } = setupSell(id);
    const tokenIn = { ...route.tokenIn, address: (base ? "0x4621b7a9c75199271f773ebd9a499dbd165c3191" : "0x865377367054516e17014ccded1e7d814edc9ce4") as `0x${string}` };
    const tokenOut = { ...route.tokenOut, address: (base ? "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" : "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48") as `0x${string}` };
    const pair = [tokenIn.address, tokenOut.address] as `0x${string}`[];
    const trusted = new Map([["usdc-circle", 1]]), chainAddressToId = new Map(pair.map((t, i) => [`${chain}:${t}`, [id, "usdc-circle"][i]]));
    const key = { feePips: 100, tickSpacing: 1, hookAddress }, pool = computeUniswapV4PoolId({ ...key, currency0: pair[0], currency1: pair[1] });
    const basePool = { ...key, chain, project, source: project, poolType: project, pool, poolId: pool, poolAddress: route.poolId.slice(9),
      poolMeta: "0.01%", symbol: "DOLA-USDC", tvlUsd: 150_000, volumeUsd1d: 10_000, price: 1, feeRate: .0001,
      token0Price: 1, token1Price: 1, activeLiquidity: "1", tokens: [tokenIn, tokenOut], underlyingTokens: pair };
    const collect = (pricingOnly?: ReturnType<typeof createPricingOnlyCapture>) => {
      const pools = [basePool] as never[];
      if (project === "uniswap-v3" || project === "uniswap-v4") {
        accumulateNativeScoringPools({
          pools: [{ ...basePool, protocol: project, physicalId: project === "uniswap-v3" ? basePool.poolAddress : pool,
            target: basePool as never, balances: [75_000, 75_000], reserveVerified: true,
            creationTs: null, indexedAtSec: now, volumeReading: { volume24hUsd: 10_000, volume7dUsd: null, observedAtSec: now } }],
          metrics: new Map(), known: createKnownPoolIdentityIndex(), fees: createConcentratedFeeTierIndex(),
          symbolToChainScopedIds: new Map(), chainAddressToId, stablecoinPriceById: trusted, measuredTargetCapturedAt: now, pricingOnly,
        });
      } else if (project === "aero-slipstream") {
        const aeroPool = { ...basePool, factoryAddress: "0x9cb220581b91b0c83223012fe69688b92ad07a76", ratioObservedAtSec: now, tokens: [tokenIn, tokenOut] };
        return [...buildAeroPricingProbeTargets({ pools: [aeroPool as never], chainAddressToId,
          primaryPriceById: new Map([[id, .97]]), stablecoinPriceById: trusted, nowSec: now }).targets.values()];
      } else if (pricingOnly) {
        const build = project === "pancakeswap" ? buildPancakeMeasuredExecutionTargets : buildSlipstreamMeasuredExecutionTargets;
        pricingOnly.buildFromPools(build, { pools, chainAddressToId, symbolToChainScopedIds: new Map(), capturedAt: now })
          .forEach(target => pricingOnly.add(target));
      }
      return [...(pricingOnly?.targets.values() ?? [])];
    };
    const capture = createPricingOnlyCapture({ trustedPriceById: trusted, pricingOnlySizingPriceById: new Map([[id, .97]]), chainAddressToId });
    capture.add(makeV3Target({ stablecoinId: id, chain: "hyperevm", protocol: "hyperswap-v3", adapterProfileId: "hyperswap-v3-quoter-v2" }));
    expect(capture.targets.size).toBe(0);
    const targets = collect(capture);
    const aeroGen = "dex-liquidity-" + now;
    if (project === "aero-slipstream") {
      await db.prepare("INSERT INTO dex_liquidity_publication_generations(generation_id,started_at,state,expected_row_count,written_row_count,current_row_count,created_at,published_at) VALUES(?,?,'published',1,1,1,?,?)").bind(aeroGen, now, now, now).run();
      await rememberAeroPricingProbeTargets(db, aeroGen, targets, now);
    } else await rememberPricingProbeTargets(db, "liq", targets, now);
    expect(await db.prepare("SELECT 1 FROM dex_measured_execution_targets").first()).toBeNull();
    expect((await loadPricingProbeTargets(db, now)).telemetry.status).toBe("ok");
    quote.target = targets[0];
    const wave = createEmptyPrimaryConsensusQuoteMaps();
    wave.krakenPrices.set("USDC", 1);
    wave.krakenObservedAtBySymbol.set("USDC", now);
    const { quotes } = await checks.runPreConsensusAmmProbes({ db, chainRpcs: buildChainRpcs(), syncStartSec: now }, [cg(id, "DOLA", now)], wave);
    expect(probe.mock.calls[0][0].targets).toEqual(targets);
    expect(quotes.get(id)).toMatchObject([{ poolKey: targets[0].poolId, generationId: project === "aero-slipstream" ? aeroGen : "liq", tvlUsd: 150_000 }]);
    if (project === "uniswap-v3") {
      const unsized = createPricingOnlyCapture({ trustedPriceById: trusted, pricingOnlySizingPriceById: new Map(), chainAddressToId });
      unsized.evict(id, targets[0].poolId);
      await rememberPricingProbeTargets(db, "liq2", [], now + 60, undefined, [...unsized.evictedKeys]);
      const after = await checks.runPreConsensusAmmProbes({ db, chainRpcs: buildChainRpcs(), syncStartSec: now + 60 }, [cg(id, "DOLA", now + 60)], wave);
      expect([probe.mock.calls.length, after.quotes.has(id)]).toEqual([1, false]);
    }
    if (project === "aerodrome-slipstream") {
      const ev = createPricingOnlyCapture({ trustedPriceById: trusted, pricingOnlySizingPriceById: new Map(), chainAddressToId: new Map([...chainAddressToId, [`bsc:${pair[0]}`, id], [`bsc:${pair[1]}`, "usdc-circle"]]) });
      ev.evictDirectSubFloorPool({ source: "aerodrome-slipstream", chain, poolAddress: basePool.poolAddress, tokens: [tokenIn, tokenOut], tvlUsd: 0, valueBounded: true });
      ev.evictDirectSubFloorPool({ source: "fluid", chain, poolAddress: basePool.poolAddress, tokens: [tokenIn, tokenOut], tvlUsd: 25_000 });
      ev.evictDirectSubFloorPool({ source: "aerodrome-slipstream", chain, poolAddress: basePool.poolAddress, tokens: [tokenOut, { ...tokenIn, address: "0x000000000000000000000000000000000000dead" }], tvlUsd: 5_000 });
      expect(ev.evictedKeys.size).toBe(0);
      ev.evictDirectSubFloorPool({ source: "aerodrome-slipstream", chain, poolAddress: basePool.poolAddress, tokens: [tokenIn, tokenOut], tvlUsd: 25_000 });
      ev.evictDirectInvalidation({ source: "uniswap-v3-shadow", chain: "bsc", poolAddress: basePool.poolAddress as `0x${string}`, tokenAddresses: [pair[0]!, pair[1]!] });
      expect([...ev.evictedKeys].sort()).toEqual([`${id}|${chain}:${basePool.poolAddress}`, `${id}|bsc:${basePool.poolAddress}`]);
    }
  });

  it.each(["forward", "reverse", "plain", "Jupiter", "opposed", "veto", "direct", "USDC", "USDT"])("hands off two execution slots (%s)", async mode => {
    vi.useFakeTimers();
    vi.spyOn(circuit, "shouldAttemptFetch").mockResolvedValue(false);
    const id = "usd0-usual", { route, reverse, quote } = setupSell(id, 1e6, 970000, mode === "USDT");
    await publishDexMeasuredTargetInventory({ db, capturedAt: now, targets: [mode === "reverse" ? reverse : route] });
    const chainRpcs = buildChainRpcs(), wave = createEmptyPrimaryConsensusQuoteMaps();
    // An explicit empty publication clears the pool veto for the execution-only path.
    await db.prepare("INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liq', ?, ?, 1)").bind(now, now).run();
    await db.prepare("INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES (?, 1, 0)").bind(id).run();
    const conflict = mode.startsWith("USD"), direct = conflict || mode === "direct";
    const blocked = mode === "veto" || conflict;
    for (const at of [now, now + 900]) {
      vi.setSystemTime(at * 1000);
      const asset: PeggedAsset = { ...cg(id, "USD0", at), geckoId: id, circulating: { peggedUSD: 1e8 } };
      wave.cgQuotes.set(id, { price: .97, observedAt: at, observedAtMode: "upstream" });
      wave.bitstampPrices.set(route.tokenOut.symbol, 1);
      wave.bitstampObservedAtBySymbol.set(route.tokenOut.symbol, at);
      quote.blockTimestamp = at;
      const { quotes } = await checks.runPreConsensusAmmProbes({ db, chainRpcs, syncStartSec: at }, [asset], wave);
      wave.preConsensusAmmQuotesByCoinId = direct || mode === "plain" && at > now ? undefined : quotes;
      const primaryPriceResults = resolveWave(asset, wave, at);
      const contexts = createValidationContextResolver();
      applyConsensusResults({ assets: [asset], primaryPriceResults, reason: "primary", syncStartSec: at, validationContexts: contexts });
      if (mode === "plain" && at === now) { asset.upstreamKeys = [route.poolId, "venue:bitstamp"]; asset.pricePoolKeys = [route.poolId]; }
      await checks.checkSingleSourcePrices({ db, syncStartSec: at, primary: primaryPriceResults, preConsensusAmmQuotesByCoinId: direct ? undefined : quotes,
        assetsById: new Map([[id, asset]]), reviewedGaps: new Map(), contexts });
      const receipts = asset[pendingPriceChecks]?.checks ?? [];
      if (!direct) expect(receipts[0]?.kind).toBe("dex-execution");
      if (mode === "Jupiter") receipts.unshift({ kind: "jupiter", source: "jupiter", priceUsd: 1,
        mint: "test", liquidityUsd: 5e5, blockId: 1, freshnessBudgetSec: 300, checkedAt: at, observedAt: at, agrees: false });
      if (mode === "opposed" && at > now) receipts.push({ ...receipts[0], priceUsd: 1, agrees: false });
      if (direct) primaryPriceResults.set(route.tokenOut.trackedAssetId, mark({ confidence: "high",
        agreeSources: ["bitstamp"], upstreamKeysBySource: { bitstamp: ["venue:bitstamp"] },
        allPrices: { bitstamp: 1, kraken: conflict ? .98 : 1 }, observedAtBySource: { bitstamp: at, kraken: at },
        observedAtModeBySource: { bitstamp: "upstream", kraken: "upstream" } }));
      await runDepegPipeline(db, [asset], undefined, undefined, undefined, "", "", undefined, undefined, undefined,
        { primaryPriceResults, chainRpcs, vetoedQuoteAssetIds: mode === "veto" ? new Set(["usdc-circle"]) : undefined });
      const promoted = !blocked && mode !== "opposed" && at > now;
      expect(await db.prepare("SELECT confirmation_evidence_json FROM depeg_pending").first()).toEqual(
        promoted ? null : { confirmation_evidence_json: blocked ? null : expect.stringContaining(route.poolId) });
      expect(await db.prepare("SELECT confirmation_sources FROM depeg_events").first()).toEqual(
        promoted ? { confirmation_sources: expect.stringContaining("dex-execution:") } : null);
    }
  });

  it.each([99_999, 100_000])("checks pinned sells at $%i TVL and votes only from $100k", async retainedTvlUsd => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const asset = cg("usd0-usual", "USD0", now), anchor = { ...cg("usdc-circle", "USDC", now), priceSource: "bitstamp+coingecko", priceConfidence: "high" as const, agreeSources: ["bitstamp", "coingecko"] };
    const venue = mark({ source: anchor.priceSource, confidence: "high", agreeSources: anchor.agreeSources, observedAt: now, allPrices: { bitstamp: .999, coingecko: 1 }, observedAtBySource: { bitstamp: now - 5 }, observedAtModeBySource: { bitstamp: "upstream" }, upstreamKeysBySource: { bitstamp: ["venue:bitstamp"] } });
    const incumbent = mark({ observedAt: now }), primaryPriceResults = new Map([[asset.id, incumbent], [anchor.id, venue]]), assets = [asset, anchor], chainRpcs = buildChainRpcs();
    const { route, reverse, probe, quote, point } = setupSell(asset.id, retainedTvlUsd);
    expect(probes.reversePriceProbeTarget({ ...reverse, targetId: route.targetId })).toBeNull();
    await publishDexShadowMeasuredTargetInventory({ db, capturedAt: now, targets: [route] });
    const { generationId } = await publishDexMeasuredTargetInventory({ db, capturedAt: now, targets: [reverse, makeV3Target({ ...route, poolId: "ethereum:0x" + "4".repeat(40), feePips: 500, tokenIn: { ...route.tokenIn, decimals: 6 } }), makeV3Target({ ...route, feePips: 3000, capturedAt: now - 86401 })] });
    const result = await publishPrice(asset, now, { assets, primaryPriceResults, chainRpcs });
    expect(result).toMatchObject({ singleSourceChecks: { checkedAssets: 1, agreeingAssets: 0, rejects: { identity: 1, "target-age": 1 } } });
    expect(probe.mock.calls[0][0].targets).toEqual([route]);
    expect(serialized(asset)).toMatchObject({ ...originalMark, priceChecks: [{ source: "uniswap-v3-dex", feeTierPips: 100, observedAt: now - 5, priceUsd: .99 * .999, agrees: false }] });
    expect(classifyPrimaryDepegTrust(asset, now)).toBe("confirm_required");
    expect(JSON.stringify("priceCacheEntries" in result && result.priceCacheEntries)).not.toContain("uniswap");
    async function unchecked(expected: object, extra?: Partial<Parameters<typeof checks.checkSingleSourcePrices>[0]>) {
      const summary = await checks.checkSingleSourcePrices({
        db, chainRpcs, assetsById: new Map(assets.map(row => [row.id, row])), primary: primaryPriceResults,
        syncStartSec: now, reviewedGaps: new Map(), contexts: createValidationContextResolver(), ...extra,
      });
      expect(summary).toMatchObject({ checkedAssets: 0, ...expected });
      expectUnchecked(asset);
    }
    const rejections = { "request-budget-exhausted": 1 }, requests = probe.mock.calls[0][0].maxRequests;
    probe.mockResolvedValueOnce({ quotes: [], requestsUsed: requests, rejections });
    await unchecked({ execution: { status: "partial", quoted: 0, requests, rejections } });
    probe.mockImplementationOnce(async ({ deadlineMs }) => { vi.setSystemTime(deadlineMs); return { quotes: [], requestsUsed: 6, rejections: { "runtime-deadline-exceeded": 1 } }; });
    await unchecked({ execution: { status: "deadline", quoted: 0 } });
    vi.setSystemTime(now * 1000);
    for (const amount of ["invalid", "1000000000"]) {
      quote.depth.amountOutRaw = amount;
      await unchecked({ rejects: { "sell-depth": 1 }, execution: { status: "partial" } });
    }
    quote.depth = point(10000);
    quote.blockTimestamp = now + 1;
    await unchecked({ rejects: { "quote-age": 1 } });
    quote.blockTimestamp = now - 1;
    probe.mockRejectedValueOnce(new Error("RPC transport failed"));
    await unchecked({ execution: { status: "probe-error" } });
    // The incumbent is fresh when the probe starts and expires before it closes.
    asset.priceObservedAt = incumbent.observedAt = now - 720;
    probe.mockImplementationOnce(async () => {
      vi.setSystemTime((now + 1) * 1000);
      return { quotes: [quote], requestsUsed: 6, rejections: {} };
    });
    await unchecked({ eligibleAssets: 1, rejects: { "primary-age": 1 } });
    asset.priceObservedAt = incumbent.observedAt = now;
    vi.setSystemTime(now * 1000);
    for (const upstreamKeys of [[], ["venue:coinbase", "venue:bitstamp"]]) {
      venue.upstreamKeysBySource = { bitstamp: upstreamKeys };
      await unchecked({ rejects: { "usd-conversion": 1 } });
    }
    venue.upstreamKeysBySource = { bitstamp: ["venue:bitstamp"] };
    incumbent.upstreamKeysBySource = { coingecko: ["venue:bitstamp"] };
    await unchecked({ rejects: { "usd-conversion": 1 } });
    expect(probe).toHaveBeenCalledTimes(8);
    delete incumbent.upstreamKeysBySource;
    const wave = createEmptyPrimaryConsensusQuoteMaps();
    wave.krakenPrices.set("USDC", 1); wave.krakenObservedAtBySymbol.set("USDC", now - 2);
    wave.cgQuotes.set(asset.id, { price: .99, observedAt: now, observedAtMode: "upstream" });
    const run = (row = asset) => checks.runPreConsensusAmmProbes({ db, chainRpcs, syncStartSec: now }, [row], wave);
    const cex = (source: "okx" | "bitget") => ({ source, price: 1, observedAt: now, observedAtMode: "local_fetch" as const, upstreamKeys: [`venue:${source}`] });
    wave.additionalCexQuotesByCoinId = new Map([[asset.id, [cex("okx"), cex("bitget")]]]);
    // CoinGecko plus two fresh venues already form a three-leg cohort.
    expect((await run({ ...asset, geckoId: asset.id })).summary).toEqual({ status: "not-needed" });
    delete wave.additionalCexQuotesByCoinId;
    expect((await run({ ...asset, supplySource: "onchain-supply-withheld" })).summary).toEqual({ status: "not-needed" });
    const { quotes } = await run();
    const [held] = quotes.get(asset.id)!;
    const reuse = (...rows: typeof held[]) => ({ preConsensusAmmQuotesByCoinId: new Map([[asset.id, rows]]) });
    const jupiter = (id: string, price: number) => ({ ...reuse(), jupiterChecks: new Map([[asset.id,
      { id, price, mint: "mint", observedAt: now, blockId: 1, liquidityUsd: 5e5 }]]) });
    for (const [reason, extra] of [
      ["usdc-circle-venue-disagreement", { ...reuse(held), vetoedQuoteAssetIds: new Set(["usdc-circle"] as const) }],
      ["liquidity", reuse({ ...held, tvlUsd: 49_999 })],
      ["shared-input", { ...reuse(held), primary: new Map([[asset.id, { ...incumbent, pricePoolKeys: [held.poolKey] }]]) }],
      ["primary-changed", jupiter("usdc-circle", 1)],
      ["invalid-check", jupiter(asset.id, 100)],
    ] as const) await unchecked({ eligibleAssets: 1, rejects: { [reason]: 1 } }, extra);
    wave.preConsensusAmmQuotesByCoinId = quotes;
    const resolve = (at: number) => resolveWave(asset, wave, at).get(asset.id);
    const resultNow = resolve(now);
    expect(resultNow).toMatchObject(retainedTvlUsd < 100_000 ? { source: "coingecko" } : {
      source: "coingecko+uniswap-v3-dex", confidence: "high",
      upstreamKeysBySource: { "uniswap-v3-dex": [route.poolId, "venue:kraken"] } });
    expect(resolve(now + 299).source).toBe("coingecko");
    const coin = { ...asset }, primary = new Map([[asset.id, resultNow]]);
    applyConsensusResults({ assets: [coin], primaryPriceResults: primary, reason: "primary", syncStartSec: now, validationContexts: createValidationContextResolver() });
    await publishPrice(coin, now, { primaryPriceResults: primary, chainRpcs, preConsensusAmmQuotesByCoinId: quotes });
    expect(serialized(coin)).toMatchObject({ priceSource: resultNow.source, priceChecks: [{ kind: "dex-execution", quoteSource: "kraken", poolKey: route.poolId, generationId, blockTimestamp: now - 1, quoteAssetId: anchor.id }] });
    wave.bitstampPrices.set("USDT", 1); wave.bitstampObservedAtBySymbol.set("USDT", now);
    for (const symbol of ["USDC", "USDT"]) { wave.coinbasePrices.set(symbol, .98); wave.coinbaseObservedAtBySymbol.set(symbol, now); }
    const conflict = await run();
    expect(conflict.rejects).toMatchObject({
      "usd-conversion": 1, "usdc-circle-venue-disagreement": 1, "usdt-tether-venue-disagreement": 1,
    });
    await unchecked({}, { vetoedQuoteAssetIds: conflict.vetoedQuoteAssetIds });
    expect(probe).toHaveBeenCalledTimes(9);
    const target = makeAeroTarget(route);
    await publishDexShadowMeasuredTargetInventory({ db, capturedAt: now, targets: [target] });
    probe.mockResolvedValueOnce({ quotes: [{ ...quote, target }], requestsUsed: 6, rejections: {} });
    wave.coinbasePrices.clear();
    expect((await run()).quotes.get(asset.id)).toMatchObject([{ source: "aero-dex" }]);
    await db.prepare("DELETE FROM dex_measured_execution_target_cohorts").run();
    await unchecked({ execution: { status: "read-error" } });
    const gen = "dex-liquidity-" + now;
    await db.prepare("INSERT INTO dex_liquidity_publication_generations(generation_id,started_at,state,expected_row_count,written_row_count,current_row_count,created_at,published_at) VALUES(?,?,'published',1,1,1,?,?)").bind(gen, now, now, now).run();
    await rememberAeroPricingProbeTargets(db, gen, [target], now);
    const partial = await run();
    expect(partial.summary).toMatchObject({ status: "partial", generationId: gen, generationIds: [gen],
      rejections: { "measured-active-read-error": 1, "measured-shadow-read-error": 1 } });
    wave.bitstampPrices.set("USDC", 1); wave.bitstampObservedAtBySymbol.set("USDC", now);
    const other = makeV3Target({ ...route, poolId: "ethereum:0x" + "5".repeat(40) });
    const active = await publishDexMeasuredTargetInventory({ db, capturedAt: now + 1, targets: [other] });
    vi.setSystemTime((now + 1) * 1000);
    const { summary } = await run();
    expect(summary.generationId).toBeUndefined();
    expect(summary.generationIds?.sort()).toEqual([gen, active.generationId].sort());
    // The quote clock can expire before the deadline reserved for closing block checks.
    const timeout = "runtime-deadline-exceeded";
    for (const n of [1, 2]) {
      probe.mockResolvedValueOnce({ quotes: [], requestsUsed: 6,
        rejections: { [timeout]: n, "invalid-price-quote": 2 - n } });
      expect((await run()).summary).toMatchObject({ selected: 2, inventoryMs: 0, quoted: 0, status: n === 2 ? "deadline" : "partial" });
    }
    probe.mockResolvedValueOnce({ quotes: [{ ...quote, target }], requestsUsed: 6, rejections: { [timeout]: 1 } });
    expect((await run()).summary).toMatchObject({ selected: 2, quoted: 1, status: "partial" });
  });

  it("counts an upstream Jupiter quote in the one-source status bucket", () => {
    expect(buildSourceDepthDistributionFromAssets([makePeggedAsset({ id: "xo-exodus", price: 0.999, priceSource: "jupiter", priceObservedAt: now - 30, priceObservedAtMode: "upstream", consensusSources: ["jupiter"] })], { activeIds: WORKER_ACTIVE_IDS, includeAbsentActiveIds: false, includePriceChecks: false })).toEqual({ "0": 0, "1": 1, "2": 0, "3": 0, "4": 0, "5+": 0 });
  });

  it("paces consecutive batches within the lane budget", async () => {
    vi.spyOn(dexscreener, "dsRateLimit").mockResolvedValue(undefined);
    const fetch = prepareRefresh(...allUnpriced()).mockResolvedValue({ ...noQuotes, diagnostics: [dexDiagnostic()] });
    await runRefresh();
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    expect(dexscreener.dsRateLimit).toHaveBeenCalledTimes(fetch.mock.calls.length - 1);
  });

  it("stops issuing batches after a rate-limited refusal and defers the rest", async () => {
    const fetch = prepareRefresh(...allUnpriced()).mockResolvedValue({ ...noQuotes, diagnostics: [dexDiagnostic(429, "rate-limited")] }), summary = await runRefresh();
    expect(fetch).toHaveBeenCalledOnce();
    expect(summary).toMatchObject({ attemptedBatches: 1, timedOut: false, errorClasses: ["rate-limited"] });
    expect(summary.deferredBatches).toBeGreaterThanOrEqual(9);
    expect((await loadAt(360)).summary.dexScreenerSummary).toEqual({ cohortSize: summary.cohortSize - summary.unsupportedAssets, attemptedBatches: 1, resolved: 0, failed: true, acknowledgedCohort: 0, acknowledgedBatches: 0, errorClasses: ["rate-limited"] });
    expect((await loadAt(900)).summary.dexScreenerSummary).toBeUndefined();
    await seedCache(DEX_REFRESH_CACHE_KEY, { observations: [], dexScreenerSummary: { failed: false } }, now + 1);
    expect((await loadAt(360)).summary.dexScreenerSummary).toBeUndefined();
    for (const fn of [lifecycle.isProviderCircuitAllowed, lifecycle.recordProviderOutcomeSafe]) expect(fn).toHaveBeenCalledWith(expect.objectContaining({ circuitSource: dexCircuit }));
  });

  it("acknowledges only unresolved missing prices under an active gap review", async () => {
    const at = reviewedUsdn.reviewedAt + 60, usdn = missingAsset("usdn-smardex", "USDN"), usdc = missingUsdc(), resolveReviews = coverage.resolveStablecoinPriceGapReviews;
    vi.spyOn(dexscreener, "dsRateLimit").mockResolvedValue(undefined);
    vi.spyOn(coverage, "resolveStablecoinPriceGapReviews").mockImplementation((ids, nowSec) => resolveReviews(ids, nowSec, [{ ...reviewedUsdn, alertOnly: true }]));
    const summarize = async (syncStartSec: number, pass: typeof dex.runDexScreenerPass, ...assets: PeggedAsset[]) => {
      prepareRefresh(...assets).mockImplementation(pass);
      await runRefresh({ syncStartSec });
      return (await loadPriceCorroborationObservations(db, syncStartSec + 1)).summary.dexScreenerSummary;
    };
    const miss = resolveOnly("none", 1), covered = { cohortSize: 1, attemptedBatches: 1, resolved: 0, failed: false, acknowledgedCohort: 1, acknowledgedBatches: 1, errorClasses: [] };
    expect(await summarize(at, miss, usdn)).toEqual(covered);
    expect(await summarize(at + 1, miss, usdn, usdc)).toMatchObject({ cohortSize: 2, acknowledgedCohort: 1 });
    expect(await summarize(at + 2, resolveOnly("usdn-smardex", 1, at), usdn)).toMatchObject({ resolved: 1, acknowledgedCohort: 0, acknowledgedBatches: 0 });
    expect(await summarize(at + 3, miss, makePeggedAsset({ ...usdn, ...dexQuote(1) }))).toMatchObject({ cohortSize: 1, acknowledgedCohort: 0 });
    expect(await summarize(at + 4, async () => ({ ...noQuotes, diagnostics: [dexDiagnostic(429, "rate-limited")] }), usdn)).toMatchObject({ failed: true, errorClasses: ["rate-limited"] });
    expect(await summarize(reviewedUsdn.expiresAt, miss, usdn)).toMatchObject({ cohortSize: 1, acknowledgedCohort: 0, acknowledgedBatches: 0 });
  });

  it("recovers an open refresh breaker without a probe on an empty cohort and stays a no-op when closed", async () => {
    const fetch = prepareRefresh(primary(id, "USDaf", 0.99)), recordOutcome = vi.spyOn(circuit, "recordOutcomeSafe");
    const idle = { cohortSize: 0, attemptedBatches: 0, resolved: 0 }, empty = { ...idle, deferredBatches: 0, errorClasses: [], cacheWritten: true };
    for (const [asset, syncStartSec, expected] of [[primary(id, "USDaf", 0.99), now, empty], [missingAsset("hbd-hive", "HBD"), now + 30, { cohortSize: 1, unsupportedAssets: 1, attemptedBatches: 0 }]] as const) {
      prepareRefresh(asset);
      expect(await runRefresh({ syncStartSec })).toMatchObject(expected);
      expect((await loadAt(360)).summary.dexScreenerSummary).toEqual({ ...idle, failed: false, acknowledgedCohort: 0, acknowledgedBatches: 0, errorClasses: [] });
    }
    expect(recordOutcome).not.toHaveBeenCalled();
    prepareRefresh(primary(id, "USDaf", 0.99));
    for (let attempt = 0; attempt < 3; attempt++) await circuit.recordOutcome(db, dexCircuit, false);
    expect((await circuit.getCircuitRecord(db, dexCircuit)).state).toBe("open");
    const recover = vi.spyOn(lifecycle, "recoverProviderOnNoCandidates");
    expect(await runRefresh({ syncStartSec: now + 60 })).toMatchObject(empty);
    expect(recover).toHaveBeenCalledWith(expect.objectContaining({ circuitSource: dexCircuit }));
    expect(fetch).not.toHaveBeenCalled();
    expect(lifecycle.recordProviderOutcomeSafe).toHaveBeenCalledWith(expect.objectContaining({ circuitSource: dexCircuit, attempted: 0, successful: 0 }));
    expect(await circuit.getCircuitRecord(db, dexCircuit)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("persists only newly fetched observations and retains routing hints after a failed refresh", async () => {
    const fetch = prepareRefresh(); fetch.mockImplementation(resolveOnly(id, .9891, now));
    expect(await runRefresh()).toMatchObject({ resolved: 1, cacheWritten: true, hintedAttempted: 0 });
    let state = await readRefreshState();
    expect(state.observations[0].observedAt).toBe(now);
    fetch.mockResolvedValue({ ...noQuotes, diagnostics: [dexDiagnostic(200, "timeout")] });
    expect(await runRefresh({ syncStartSec: now + 900 })).toMatchObject({ resolved: 0, missingQuotes: 1, errorClasses: ["timeout"], hintedAttempted: 1, hintedResolved: 0 });
    state = await readRefreshState();
    expect(state.observations).toEqual([]);
    expect(state.targets).toEqual([{ ...target, observedAt: now }]);
  });

  it("stops at the actual 45-second deadline without renewing a failed quote", async () => {
    vi.useFakeTimers();
    const fetch = prepareRefresh(), oldValue = await seedObservation(now - 900), started = stallBatch(fetch), pending = runRefresh(), signal = await started;
    await vi.advanceTimersByTimeAsync(44_999);
    expect(signal.aborted).toBe(false);
    expect((await refreshCache())!.value).toBe(oldValue);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ timedOut: true, attemptedBatches: 0, deferredBatches: 1, resolved: 0, missingQuotes: 1, errorClasses: ["timeout"], cacheWritten: true });
    expect(lifecycle.recordProviderOutcomeSafe).toHaveBeenCalledWith(expect.objectContaining({ circuitSource: dexCircuit, attempted: 0, successful: 0 }));
  });

  it("propagates parent cancellation and unexpected executor errors without overwriting existing evidence", async () => {
    const fetch = prepareRefresh(), oldValue = await seedObservation(now - 60), started = stallBatch(fetch), parent = new AbortController(), reason = new Error("slot ownership lost");
    const pending = runRefresh({ signal: parent.signal }), rejected = expect(pending).rejects.toBe(reason);
    await started; parent.abort(reason); await rejected;
    const failure = new TypeError("unexpected decoder failure");
    fetch.mockRejectedValueOnce(failure);
    await expect(runRefresh()).rejects.toBe(failure);
    expect(await refreshCache()).toMatchObject({ value: oldValue, updatedAt: now - 60 });
    expect(lifecycle.recordProviderOutcomeSafe).not.toHaveBeenCalled();
  });

  it.each([
    [DEX_REFRESH_CACHE_KEY, "bad-json"], [DEX_REFRESH_CACHE_KEY, { observations: [], targets: [], cursor: -1 }],
    [DEX_REFRESH_CACHE_KEY, { observations: [], cursor: 0 }], [DEX_REFRESH_CACHE_KEY, null], [PRICE_CORROBORATION_OBSERVATIONS_KEY, {}],
  ] as const)("rejects malformed routing payloads in %s before providers or writes", async (key, value) => {
    const fetch = prepareRefresh(), serialized = await seedCache(key, value, now - 60);
    await expect(runRefresh()).rejects.toThrow("Invalid DEX routing state");
    expect(fetch).not.toHaveBeenCalled();
    expect(await getCache(db, key)).toMatchObject({ value: serialized, updatedAt: now - 60 });
  });

  it("fences a late refresh behind the newer slot", async () => {
    prepareRefresh();
    const value = await seedObservation(now + 900);
    expect(await runRefresh()).toMatchObject({ cacheWritten: false });
    expect((await refreshCache())!.value).toBe(value);
  });

  it("does not attribute a valid DEX observation to a future hourly generation", async () => {
    await seedCache(PRICE_CORROBORATION_OBSERVATIONS_KEY, [observation(now + 900)], now + 900);
    await seedObservation(now);
    const result = await loadAt(30);
    expect(result.summary).toMatchObject({ stagingStatus: "ok", hourlyStagingStatus: "future", dexStagingStatus: "ok", stagingSlotStartedAt: now, stagingAgeSec: 30, loadedObservationCount: 1, eligibleObservationCount: 1 });
    expect(result.byId.get(id)?.[0]).toMatchObject({ observedAt: null, observedAtMode: "unknown", recentActivity: { collectedAt: now } });
  });

  it("merges by actual observation time, retains other sources, and never extends the 900-second source TTL", async () => {
    await seedCache(PRICE_CORROBORATION_OBSERVATIONS_KEY, [observation(now - 300), { id, chain: target.chain, target: target.target, source: "coinmarketcap", price: 0.99, observedAt: now - 30, observedAtMode: "upstream" }]);
    await seedObservation(now, .9891);
    const early = await loadAt(30);
    expect([early.byId.get(id)?.length, early.summary.discarded.superseded, early.summary.minimumFreshnessHeadroomSec]).toEqual([2, 1, 870]);
    expect(early.byId.get(id)?.[0]).toMatchObject({ observedAt: null, recentActivity: { collectedAt: now } });
    expect(early.summary.loadedObservationCount).toBe(early.summary.eligibleObservationCount + Object.values(early.summary.discarded).reduce((s, c) => s + c, 0));
    const r1 = await loadAt(899), r2 = await loadAt(900);
    expect([r1.byId.get(id)?.length, r1.byId.get(id)?.find((r) => r.source === "dexscreener-exact")?.price, r2.byId.get(id)?.some((r) => r.source === "dexscreener-exact")]).toEqual([2, .9891, false]);
    await seedObservation(now + 900);
    expect((await loadAt(1260)).byId.get(id)?.some((r) => r.source === "dexscreener-exact")).toBe(true);
  });
});

describe("exact-address coverage refresh", () => {
  const onchain = "coingecko-onchain-address";
  const usdc = () => makePeggedAsset({ id: "usdc-circle", symbol: "USDC", price: 0.9750917398,
    priceSource: onchain, priceConfidence: "fallback",
    priceObservedAt: now - 600, priceObservedAtMode: "local_fetch" });
  const addressProvider = { enabledProviders: onchain, cgApiKey: "cg-key" };
  const hint = { id: "usdc-circle", chain: "arbitrum", target: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", observedAt: now - 900 };
  const resolveReviews = coverage.resolveStablecoinPriceGapReviews;
  function useReviews(...reviews: StablecoinPriceGapReview[]) {
    vi.spyOn(coverage, "resolveStablecoinPriceGapReviews").mockImplementation((ids, at) => resolveReviews(ids, at, reviews));
  }
  const seedHint = () => seedHints([], [hint]);
  const onchainPath = "/onchain/networks/";
  const tokens = (request: Request) => new URL(request.url).pathname.split("/tokens/multi/")[1]!;
  const mockOutcome = () => vi.spyOn(circuit, "recordOutcomeDecision").mockResolvedValue(undefined);
  const runAddress = async (syncStartSec = now) => (await runRefresh({ syncStartSec, addressProvider })).addressRefresh;
  function mockOnchain(network = "arbitrum", price = "0.9822") {
    const fetch = mockFetch([
      { match: `${onchainPath}${network}/`, respond: request => coingeckoResponse(tokens(request).split(",")[0]!, price, "120000") },
      { match: onchainPath, status: 404, body: { error: { error_code: 404, error_message: "Not found" } } },
    ]);
    return () => fetch.getHistory().map(entry => entry.url).filter(url => url.includes(onchainPath));
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: now * 1000, toFake: ["Date"] });
    prepareRefresh(usdc());
  });

  it("re-observes the row this lane prices and stages the quote for the next publication", async () => {
    const requests = mockOnchain(), recordOutcome = mockOutcome(), collect = vi.spyOn(addressProviders, "collectAddressPriceProviderQuotes");
    const summary = await runAddress();
    expect(summary).toMatchObject({ enabled: true, cohortSize: 1, resolved: 1, circuitOpen: false, timedOut: false, failureClasses: [], successfulRequests: 1, cappedTargets: summary.targetCount - 5, attemptedRequests: 5 });
    expect(summary.targetCount).toBeGreaterThan(5);
    // Unindexed deployments are a healthy negative answer, never a circuit failure.
    expect(recordOutcome).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_ONCHAIN, "success");
    await expect(collect.mock.results[0]?.value).resolves.toMatchObject({ providerOutcome: "success", attemptedRequests: 5, successfulRequests: 1 });
    const state = await readRefreshState(), obs = state.observations.find((r: { source: string }) => r.source === onchain);
    expect(obs).toMatchObject({ id: "usdc-circle", chain: "arbitrum", price: 0.9822, observedAt: now, observedAtMode: "local_fetch" });
    expect(state.addressTargets).toEqual([{ ...hint, observedAt: obs.observedAt }]);
    expect(requests().length).toBeGreaterThan(0);
  });

  it("re-reads a stored deployment instead of re-probing every chain", async () => {
    await seedHint();
    const requests = mockOnchain();
    expect(await runAddress()).toMatchObject({ targetCount: 1, resolved: 1, cappedTargets: 0, successfulRequests: 1 });
    expect(requests()).toEqual([`https://pro-api.coingecko.com/api/v3/onchain/networks/arbitrum/tokens/multi/${hint.target}`]);
  });

  it("refreshes a published address quote despite its gap review while excluding acknowledged missing rows", async () => {
    const usdcReview = { ...reviewedUsdn, stablecoinId: "usdc-circle" }, slot = reviewedUsdn.reviewedAt + 60;
    useReviews(usdcReview, reviewedUsdn);
    expect([...resolveReviews([...ACTIVE_META_BY_ID.keys()], slot, [usdcReview, reviewedUsdn]).activeById.keys()].sort()).toEqual(["usdc-circle", "usdn-smardex"]);
    setPublished({ ...usdc(), priceObservedAt: slot - 600 }, missingAsset("usdn-smardex", "USDN"));
    const requests = mockOnchain();
    expect(await runAddress(slot)).toMatchObject({ cohortSize: 1, resolved: 1 });
    expect((await readRefreshState()).observations.filter((r: { source: string }) => r.source === onchain)).toEqual([expect.objectContaining({ id: "usdc-circle", chain: "arbitrum", price: 0.9822 })]);
    expect(requests().every(url => !url.includes("0xde17a000ba631c5d7c2bd9fb692efea52d90dee2"))).toBe(true);
  });

  it.each([["404", { status: 404, body: { error: "not found" } }], ["missing", { body: { data: [] } }], ["thin", { respond: (r: Request) => coingeckoResponse(tokens(r), "1", "1") }]] as const)(
    "evicts a definitively unresolved %s address hint and broadens the next slot", async (_, response) => {
      await seedHint();
      mockFetch([{ match: onchainPath, ...response }]);
      expect(await runAddress()).toMatchObject({ resolved: 0, failureClasses: ["missing-quote"] });
      expect((await readRefreshState()).addressTargets).toEqual([]);
      mockOnchain(); vi.setSystemTime((now + 900) * 1000);
      const recovered = await runAddress(now + 900);
      expect(recovered.targetCount).toBeGreaterThan(1);
      expect([recovered.resolved, (await readRefreshState()).addressTargets.length]).toEqual([1, 1]);
    },
  );

  it("records the exact-address circuit outcome and stages nothing when the provider refuses", async () => {
    mockFetch([{ match: onchainPath, status: 429, body: { error: "rate limited" } }]);
    const recordOutcome = mockOutcome();
    expect(await runAddress()).toMatchObject({ enabled: true, resolved: 0, successfulRequests: 0, failureClasses: ["upstream-error"] });
    expect(recordOutcome).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_ONCHAIN, "failure");
    expect((await readRefreshState()).observations).toEqual([]);
  });

  it("skips the address lane without a request or circuit write while its breaker is open", async () => {
    await seedHint();
    const requests = mockOnchain(), recordOutcome = mockOutcome();
    vi.spyOn(circuit, "shouldAttemptFetch").mockResolvedValue(false);
    expect(await runAddress()).toMatchObject({ enabled: true, circuitOpen: true, resolved: 0, attemptedRequests: 0 });
    expect([requests(), (await readRefreshState()).addressTargets]).toEqual([[], [hint]]);
    expect(recordOutcome).not.toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_ONCHAIN, expect.anything());
  });

  it("skips unconfigured and deferred address reads but still probes alert-only gaps", async () => {
    const requests = mockOnchain("eth");
    expect((await runRefresh()).addressRefresh).toMatchObject({ enabled: false, targetCount: 0, resolved: 0 });
    expect(requests()).toEqual([]);
    useReviews(reviewedUsdn); setPublished(missingAsset("usdn-smardex", "USDN"));
    expect(await runAddress(reviewedUsdn.reviewedAt + 60)).toMatchObject({ enabled: true, cohortSize: 0, targetCount: 0, resolved: 0 });
    expect(requests()).toEqual([]);
    useReviews({ ...reviewedUsdn, alertOnly: true });
    expect(await runAddress(reviewedUsdn.reviewedAt + 60)).toMatchObject({ cohortSize: 1, resolved: 1 });
    expect(requests().length).toBeGreaterThan(0);
  });

  it("keeps the DEX lane and the staged payload intact when the address lane spends its deadline", async () => {
    vi.useFakeTimers({ now: now * 1000 });
    vi.spyOn(addressProviders, "collectAddressPriceProviderQuotes").mockImplementation(({ signal }) => waitForAbort(signal!));
    const pending = runRefresh({ addressProvider });
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(pending).resolves.toMatchObject({ cacheWritten: true, addressRefresh: { enabled: true, timedOut: true, resolved: 0, failureClasses: [] } });
    expect(await refreshCache()).not.toBeNull();
  });

  it("isolates failed lanes without dropping or over-claiming sibling evidence", async () => {
    const failure = new TypeError("unexpected decoder failure");
    await seedHint();
    setPublished(usdc(), published());
    mockOnchain();
    vi.mocked(dex.runDexScreenerPass).mockRejectedValueOnce(failure).mockImplementationOnce(resolveOnly(id, .99, now));
    const dexFailed = await runRefresh({ addressProvider });
    expect(dexFailed).toMatchObject({ resolved: 0, cacheWritten: true, timedOut: false, errorClasses: ["TypeError"], addressRefresh: { resolved: 1 } });
    // USDaf resolved nothing but is covered: every deployment answered 404.
    expect(dexFailed.sharedRefreshReceipts).toEqual({ observations: [expect.objectContaining({ id: "usdc-circle", source: onchain })],
      coveredAddressIds: new Set(["usdc-circle", id]) });

    vi.spyOn(addressProviders, "collectAddressPriceProviderQuotes").mockRejectedValueOnce(failure);
    vi.mocked(shortLived.runShortLivedPriceRefresh).mockRejectedValueOnce(failure);
    const failed = { cohortSize: 0, resolved: 0, timedOut: false };
    const dexOnly = await runRefresh({ syncStartSec: now + 30, addressProvider });
    expect(dexOnly).toMatchObject({ resolved: 1, cacheWritten: true, errorClasses: [],
      addressRefresh: { ...failed, enabled: true, failureClasses: ["TypeError"] },
      contractRefresh: { ...failed, failedPasses: ["defillama-contract-TypeError"] },
      jupiterRefresh: { ...failed, failedPasses: ["jupiter-TypeError"] } });
    expect(dexOnly.sharedRefreshReceipts).toEqual({ observations: [expect.objectContaining({ id })], coveredDexScreenerIds: new Set([id]) });
    expect((await readRefreshState()).addressTargets).toEqual([{ ...hint, observedAt: now }]);
  });

  it("keeps severe-downside fallback corroboration across two 15-minute slots without oscillating", async () => {
    vi.mocked(shortLived.runShortLivedPriceRefresh).mockRestore();
    vi.spyOn(jupiterPass, "runJupiterPass").mockResolvedValue(noQuotes);
    vi.spyOn(dlContract, "runDlContractPasses").mockImplementation(async (cohort) => {
      const row = cohort.find((a) => a.id === "usdo-openeden");
      if (row) Object.assign(row, { price: 0.407, priceSource: "defillama-contract", priceConfidence: "fallback", priceObservedAt: Math.floor(Date.now() / 1_000) - 30, priceObservedAtMode: "upstream" });
      return { resolved: row ? 1 : 0, failures: [], pass1: row ? 1 : 0, pass1b: 0 };
    });
    mockOnchain("eth", "0.408");
    const runSlot = async (slotSec: number, pub: PeggedAsset) => {
      setPublished(pub); vi.setSystemTime(slotSec * 1_000);
      expect(await runRefresh({ syncStartSec: slotSec, addressProvider })).toMatchObject({ addressRefresh: { resolved: 1 }, contractRefresh: { resolved: 1 } });
      vi.setSystemTime((slotSec + 360) * 1_000);
      const next = missingAsset("usdo-openeden", "USDO");
      await publishPrice(next, slotSec + 360);
      return next;
    };
    const expected = { price: 0.408, priceSource: onchain, priceConfidence: "fallback", agreeSources: [onchain, "defillama-contract"] };
    const slot1 = await runSlot(now, missingAsset("usdo-openeden", "USDO"));
    expect(slot1).toMatchObject(expected);
    expect(await runSlot(now + 900, slot1)).toMatchObject(expected);
  });

  it("preserves live share-rate contract quotes while expiring STT low-volume quotes across cutoff", async () => {
    vi.useFakeTimers();
    const cutoff = Date.UTC(2027, 0, 2) / 1000, observedAt = cutoff - 60, source = "coingecko-low-volume";
    const nav = (id: string, symbol: string, price: number, pegType: string) => makePeggedAsset({ id, symbol, price, pegType, navToken: true, priceSource: "defillama-contract", priceConfidence: "fallback", priceObservedAt: observedAt, priceObservedAtMode: "upstream" });
    const svzchf = nav("svzchf-frankencoin", "svZCHF", 1.19, "peggedCHF"), susdc = nav("susdc-spark", "spUSDC", 1.04, "peggedUSD");
    const silver = { id: "stt-silvertimes", symbol: "STT", pegType: "peggedSILVER", commodityOunces: 1 };
    const stt = { ...silver, price: 43, priceConfidence: "fallback" as const, priceObservedAt: observedAt }, sttCached = makePeggedAsset({ ...stt, priceSource: "cached", agreeSources: [source] });
    vi.setSystemTime(cutoff * 1_000);
    await publishPrice(svzchf, cutoff, { assets: [svzchf, susdc, sttCached] });
    expect([svzchf.price, susdc.price, sttCached.price]).toEqual([1.19, 1.04, null]);
    const quote = { source, price: 43, observedAt, observedAtMode: "upstream" as const };
    await seedCache(PRICE_CORROBORATION_OBSERVATIONS_KEY, [{ ...quote, id: silver.id, collectedAt: cutoff - 10 }], cutoff - 10);
    const origPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => { if (sql.includes("cache")) vi.setSystemTime((cutoff + 1) * 1_000); return origPrepare(sql); }) as typeof db.prepare);
    vi.setSystemTime((cutoff - 1) * 1_000);
    const sttMissing = makePeggedAsset({ ...silver, price: null });
    const res = await publishPrice(sttMissing, cutoff - 1, {
      validationReferences: { rates: { peggedSILVER: 42.6 }, type: "fresh", updatedAt: cutoff - 60, updatedAtByPeg: { peggedSILVER: cutoff - 60 }, typeByPeg: { peggedSILVER: "fresh" } },
      priceCache: new Map([[silver.id, { ...quote, updatedAt: observedAt, agreeSources: [source] }]]),
    });
    expect(sttMissing.price).toBeNull();
    expect(res).toMatchObject({ priceObservationEffectiveness: { hourlyStagingStatus: "ok", publication: { policyRejected: 1 } } });
    // Also clears when the cutoff is crossed during awaited checkSingleSourcePrices.
    vi.restoreAllMocks(); vi.useFakeTimers(); vi.setSystemTime((cutoff - 1) * 1_000);
    const sttCrossing = makePeggedAsset({ ...stt, priceSource: source }), check = checks.checkSingleSourcePrices;
    vi.spyOn(checks, "checkSingleSourcePrices").mockImplementationOnce(i => { vi.setSystemTime((cutoff + 1) * 1_000); return check(i); });
    await publishPrice(sttCrossing, cutoff - 1, { primaryPriceResults: new Map([["usdt-tether", mark()]]) });
    expect(sttCrossing.price).toBeNull();
  });

  it("validates quote-anchor vetoes", () => {
    const ok = mark({ allPrices: { bitstamp: 1, kraken: 0.98 }, observedAtBySource: { bitstamp: now - 10, kraken: now - 5 }, observedAtModeBySource: { bitstamp: "upstream", kraken: "upstream" } });
    expect([freshMark(ok, "bitstamp", now), freshMark(ok, "bitstamp", now + 400)]).toEqual([{ price: 1, observedAt: now - 10, venueKey: "venue:bitstamp" }, null]);
    expect([anchorBooksDisagree([1, 1.005]), anchorBooksDisagree([1, 0.98])]).toEqual([false, true]);
    expect([...vetoedQuoteAssets(new Map([["usdc-circle", ok]]), now, new Set(["usdt-tether"]))]).toEqual(["usdt-tether", "usdc-circle"]);
  });
});
