import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { matchesCuratedBinanceAsset, matchesCuratedBitstampAsset, matchesCuratedCoinbaseAsset, matchesCuratedKrakenAsset, getReviewedCoingeckoMirrorVenues } from "@shared/lib/pricing-provider-config";
import { EXECUTION_SOURCES, matchesExecutionToken } from "../../lib/price-execution-sources";
import { toTokenUnits } from "@shared/lib/math";
import { getOnchainSupplyHoldReason } from "@shared/lib/onchain-supply-probe";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { DEX_MEASURED_MAX_COST_BPS, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { canCarryPriceChecks, PriceCheckSchema, type PriceCheck } from "@shared/types/price";
import { throwIfAborted } from "../../lib/abort";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { CRON_TIMEOUT_MS } from "../../lib/cron-timeouts";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { directUsdVenueKeys } from "../../lib/dex-liquidity-price-lineage";
import { pendingPriceChecks, type PeggedAsset } from "../../lib/pegged-asset";
import { midDivergenceBps, pricesAgreeWithinBps } from "../../lib/price-divergence";
import { validatePriceCandidate, type PriceValidationReferences } from "../../lib/price-validation";
import { buildChainlinkMarketVote, evaluateQuietChainlinkCorroboration, getDexCoLegBudgetSec, type PreConsensusAmmQuote } from "../../lib/primary-price-collector";
import type { ChainlinkMarketQuote } from "../../lib/chainlink-market-feeds";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import { loadPricingProbeTargets, PRICING_CATALOG_TTL_SEC } from "../measured-execution/persistence";
import { anchorBooksDisagree, vetoedQuoteAssets, type QuoteAssetId } from "./quote-anchor";
import type { PrimaryConsensusQuoteMaps } from "./enrich-prices-primary-provider-collection";
import { PRICE_PROBE_MAX_AGE_SEC, probePriceRoutes, reversePriceProbeTarget, type PriceQuote } from "../measured-execution/price-probes";
import type { PrimaryPriceResult } from "./enrich-prices-shared";
import { overlapsJupiter, type JupiterPriceCheck } from "./price-corroboration-observations";
import { getPrimaryCandidatePricesForCurrentAsset, type ValidationContextResolver } from "./pricing";

type ExecutionCheck = Extract<PriceCheck, { kind: "dex-execution" }>;
interface Conversion {
  source: ExecutionCheck["quoteSource"];
  price: number;
  at: number;
}
interface Inputs {
  db: D1Database;
  syncStartSec: number;
  /** Absolute runner deadline, before reserving time for publication. */
  runDeadlineMs?: number;
  assetsById: ReadonlyMap<string, PeggedAsset>;
  primary: ReadonlyMap<string, PrimaryPriceResult & { preConsensusAmmQuotes?: readonly PreConsensusAmmQuote[] }>;
  vetoedQuoteAssetIds?: ReadonlySet<QuoteAssetId>;
  preConsensusAmmQuotesByCoinId?: ReadonlyMap<string, readonly PreConsensusAmmQuote[]>;
  chainlinkMarketQuotesByCoinId?: ReadonlyMap<string, ChainlinkMarketQuote>;
  reviewedGaps: ReadonlyMap<string, unknown>;
  jupiterChecks?: ReadonlyMap<string, JupiterPriceCheck>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  contexts: ValidationContextResolver;
  references?: PriceValidationReferences;
  signal?: AbortSignal;
}

// Leave time for publication and depeg detection even after slow providers.
const INVENTORY_BUDGET_MS = 15_000;
const PROBE_BUDGET_MS = 10_000;
const PUBLICATION_RESERVE_MS = 60_000;
const MAX_ROUTES = 120;
// Leave room for endpoint failover in addition to the closing reads.
const MAX_RPC_REQUESTS = 80;
type Incumbent = PeggedAsset & { price: number; priceSource: string; priceObservedAt: number };
function primaryBudget(asset: Incumbent) {
  return getDexCoLegBudgetSec(asset.priceSource.split("+").map(source => ({ source })));
}

function primaryFresh(asset: Incumbent, at: number): boolean {
  const age = at - asset.priceObservedAt;
  return age >= -60 && age <= primaryBudget(asset);
}

function isCurrentMarket(asset: PeggedAsset, input: Inputs): asset is Incumbent {
  const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
  if (!meta || meta.flags.navToken || !canCarryPriceChecks(asset) || input.reviewedGaps.has(asset.id) ||
      asset.pricePublicationReason || getOnchainSupplyHoldReason(asset.id) ||
      asset.supplySource === "onchain-supply-withheld" || asset.priceSyncedAt !== input.syncStartSec ||
      !asset.priceSource || !asset.agreeSources?.length || !asset.consensusSources?.length ||
      asset.consensusSources.length > 2 || asset.agreeSources.slice().sort().join("+") !== asset.priceSource ||
      (asset.priceSelectedSource != null && !asset.agreeSources.includes(asset.priceSelectedSource))) return false;
  const result = input.primary.get(asset.id);
  const prices = getPrimaryCandidatePricesForCurrentAsset(asset, input.primary);
  return !!result && result.observedAt === asset.priceObservedAt && !!prices &&
    asset.agreeSources.every(source => result.agreeSources.includes(source) && asset.consensusSources?.includes(source) &&
      prices[source] > 0 && (source === "coingecko" || !!result.upstreamKeysBySource?.[source]?.length ||
        !!directUsdVenueKeys(source, meta.symbol, asset.id)?.length));
}

function claimedInputs(asset: Incumbent, input: Inputs) {
  const result = input.primary.get(asset.id);
  return new Set([...(result?.upstreamKeys ?? []), ...(result?.pricePoolKeys ?? []),
    ...(asset.upstreamKeys ?? []), ...(asset.pricePoolKeys ?? []),
    ...getReviewedCoingeckoMirrorVenues(asset.id).map(venue => `venue:${venue}`),
    ...asset.consensusSources!.flatMap(source => result?.upstreamKeysBySource?.[source] ??
      directUsdVenueKeys(source, asset.symbol, asset.id) ?? [])]);
}

function usdConversions(id: QuoteAssetId, input: Inputs, nowSec: number): Conversion[] {
  const asset = input.assetsById.get(id);
  const result = input.primary.get(id);
  const marks: Conversion[] = [];
  if (!asset || !result || asset.frozen || asset.priceConfidence !== "high" || asset.priceSyncedAt !== input.syncStartSec) {
    return marks;
  }
  const prices = getPrimaryCandidatePricesForCurrentAsset(asset, input.primary);
  for (const source of ["coinbase", "bitstamp", "kraken"] as const) {
    const price = prices?.[source];
    const at = result.observedAtBySource?.[source];
    const keys = result.upstreamKeysBySource?.[source];
    if (!asset.agreeSources?.includes(source) || !result.agreeSources.includes(source) ||
        !price || !Number.isFinite(price) || price <= 0 || !at ||
        result.observedAtModeBySource?.[source] !== "upstream" ||
        keys?.length !== 1 || keys[0] !== "venue:" + source ||
        !directUsdVenueKeys(source, asset.symbol, id)?.includes(keys[0]) ||
        !validatePricingSourceFreshness({ source, observedAt: at, nowSec, maxFutureSkewSec: 0,
          maxAgeSec: PRICE_PROBE_MAX_AGE_SEC }).accepted) continue;
    marks.push({ source, price, at });
  }
  return marks;
}

interface ProbeCandidate {
  depth: number;
  claimed: ReadonlySet<string>;
}
interface Route {
  generationId: string;
  target: DexMeasuredExecutionTarget;
  source: ExecutionCheck["source"];
  quoteAssetId: QuoteAssetId;
  conversion: Conversion;
}

function planRoutes(
  inventory: Awaited<ReturnType<typeof loadPricingProbeTargets>>, eligible: ReadonlyMap<string, ProbeCandidate>,
  marks: ReadonlyMap<QuoteAssetId, Conversion[]>, nowSec: number, reject: (reason: string) => void,
) {
  const { targets } = inventory;
  const byCoin = new Map<string, Route[]>();
  // Choose by retained support before any new price is known. A second pool
  // or another market using the same conversion venue cannot add depth.
  targets.sort((a, b) => b.retainedTvlUsd - a.retainedTvlUsd || a.targetId.localeCompare(b.targetId));
  for (const indexed of targets) {
    const out = indexed.tokenOut.trackedAssetId;
    const target = eligible.has(indexed.stablecoinId) && (out === "usdc-circle" || out === "usdt-tether") && marks.has(out)
      ? indexed : reversePriceProbeTarget(indexed, true);
    if (!target) { reject("unsupported-route"); continue; }
    const asset = eligible.get(target.stablecoinId);
    const source = EXECUTION_SOURCES.get(target.adapterProfileId);
    const id = target.tokenOut.trackedAssetId;
    if (!asset || !source) { reject("unsupported-route"); continue; }
    if ((id !== "usdc-circle" && id !== "usdt-tether") || target.stablecoinId === id) { reject("quote-asset"); continue; }
    if (target.carriedFromSnapshot || target.capturedAt > nowSec || nowSec - target.capturedAt > PRICING_CATALOG_TTL_SEC) {
      reject("target-age");
      continue;
    }
    if (target.retainedTvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD) { reject("liquidity"); continue; }
    if (!matchesExecutionToken(target.stablecoinId, target.chain, target.tokenIn) || !matchesExecutionToken(id, target.chain, target.tokenOut) ||
        !target.poolId.startsWith(target.chain + ":") || !isCanonicalPricePoolKey(target.poolId)) {
      reject("identity");
      continue;
    }
    const group = byCoin.get(target.stablecoinId) ?? [];
    if (group.some(r => r.source === source || r.target.poolId === target.poolId)) { reject("duplicate-route"); continue; }
    const claimed = new Set([...asset.claimed, ...group.map(r => "venue:" + r.conversion.source)]);
    const conversion = marks.get(id)?.find(mark => !claimed.has("venue:" + mark.source));
    if (!conversion || claimed.has(target.poolId)) { reject("usd-conversion"); continue; }
    group.push({ target, source, quoteAssetId: id, conversion, generationId: inventory.generationByTargetId.get(indexed.targetId)! });
    byCoin.set(target.stablecoinId, group);
  }
  const groups = [...byCoin.values()].sort((a, b) => a[0].target.stablecoinId.localeCompare(b[0].target.stablecoinId));
  const slot = Math.floor(nowSec / CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec);
  const offset = groups.length > MAX_ROUTES ? (slot * MAX_ROUTES) % groups.length : 0;
  const ordered = [...groups.slice(offset), ...groups.slice(0, offset)];
  const all = [...ordered.map(group => group[0]), ...ordered.flatMap(group => group.slice(1))];
  all.sort((a, b) => eligible.get(a.target.stablecoinId)!.depth - eligible.get(b.target.stablecoinId)!.depth);
  return { selected: all.slice(0, MAX_ROUTES), deferred: Math.max(0, all.length - MAX_ROUTES) };
}

/** Fee-inclusive tokens received per unit sold. Retained prices size the two
 * probes only. Compare their rates to each other, never to an assumed peg. */
function executionRate({ target, small, depth }: PriceQuote) {
  const rate = (point: typeof small) => {
    if (!/^[1-9]\d{0,77}$/.test(point.amountInRaw) || !/^[1-9]\d{0,77}$/.test(point.amountOutRaw)) return null;
    const sold = toTokenUnits(BigInt(point.amountInRaw), target.tokenIn.decimals);
    const received = toTokenUnits(BigInt(point.amountOutRaw), target.tokenOut.decimals);
    return sold && received ? received / sold : null;
  };
  const price = rate(small);
  const depthPrice = rate(depth);
  if (!price || !depthPrice) return null;
  const impactBps = midDivergenceBps(price, depthPrice);
  return impactBps <= DEX_MEASURED_MAX_COST_BPS ? { price, impactBps } : null;
}

interface ExecutionSummary {
  status: "not-needed" | "no-rpc" | "no-fresh-targets" | "inventory-limit" | "read-error" | "probe-error" | "deadline" | "ok" | "partial";
  generationId?: string;
  generationIds?: string[];
  selected?: number;
  deferred?: number;
  inventoryMs?: number;
  requests?: number;
  quoted?: number;
  rejections?: Record<string, number>;
}

type ProbeInput = Pick<Inputs, "db" | "syncStartSec" | "runDeadlineMs" | "chainRpcs" | "signal">;

async function collectExecutionChecks(
  input: ProbeInput, eligible: ReadonlyMap<string, ProbeCandidate>, marks: ReadonlyMap<QuoteAssetId, Conversion[]>,
  reject: (reason: string, count?: number) => void, quotes: Map<string, PreConsensusAmmQuote[]>,
): Promise<ExecutionSummary> {
  throwIfAborted(input.signal);
  if (!eligible.size) return { status: "not-needed" };
  if (!input.chainRpcs?.size) return { status: "no-rpc" };
  const cronDeadlineMs =
    (input.runDeadlineMs ?? input.syncStartSec * 1000 + CRON_TIMEOUT_MS["sync-stablecoins"]) - PUBLICATION_RESERVE_MS;
  const startedAt = Date.now();
  const inventoryDeadlineMs = Math.min(startedAt + INVENTORY_BUDGET_MS, cronDeadlineMs);
  if (inventoryDeadlineMs <= startedAt) return { status: "deadline" };
  if (![...marks.values()].some(rows => rows.length)) { reject("usd-conversion"); return { status: "not-needed" }; }

  const summary: ExecutionSummary = { status: "read-error" };
  const inventoryTimeout = createTimeoutSignal({ parentSignal: input.signal, timeoutMs: inventoryDeadlineMs - startedAt,
    timeoutReason: new DOMException("Market inventory budget exhausted", "TimeoutError") });
  // D1 can only check cancellation between reads. Bound our wait for an in-flight read too.
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(inventoryTimeout.signal.reason);
    inventoryTimeout.signal.addEventListener("abort", onAbort, { once: true });
  });
  let inventory;
  try {
    inventory = await Promise.race([
      loadPricingProbeTargets(input.db, Math.floor(startedAt / 1000), inventoryTimeout.signal, new Set(eligible.keys())),
      aborted,
    ]);
    throwIfAborted(inventoryTimeout.signal);
  } catch {
    throwIfAborted(input.signal);
    if (inventoryTimeout.isTimedOut() || Date.now() >= inventoryDeadlineMs) summary.status = "deadline";
    return summary;
  } finally {
    inventoryTimeout.signal.removeEventListener("abort", onAbort);
    inventoryTimeout.dispose();
    summary.inventoryMs = Math.max(0, Date.now() - startedAt);
  }
  // A late D1 response may settle before the timer callback runs.
  if (Date.now() >= inventoryDeadlineMs) return { ...summary, status: "deadline" };
  const probeDeadlineMs = Math.min(Date.now() + PROBE_BUDGET_MS, cronDeadlineMs);
  try {
    const { aeroPricing, pricingOnly, status, laneFailures, expired, invalid } = inventory.telemetry;
    if (aeroPricing !== "ok") reject("pricing-catalog-" + aeroPricing, invalid || 1);
    if (pricingOnly !== "ok") reject("pricing-catalog-" + pricingOnly);
    if (expired) reject("target-age", expired);
    if (laneFailures.length) summary.rejections = Object.fromEntries(laneFailures.map(reason => [reason, 1]));
    if (status !== "ok" && status !== "partial") {
      return { ...summary, status: status === "missing-generation" ? "no-fresh-targets" : status };
    }
    const plan = planRoutes(inventory, eligible, marks, Math.floor(Date.now() / 1000), reject);
    // planRoutes bounds the selected set at MAX_ROUTES before deduplication.
    summary.generationIds = [...new Set(plan.selected.map(route => route.generationId))];
    if (summary.generationIds.length === 1) summary.generationId = summary.generationIds[0];
    summary.selected = plan.selected.length;
    summary.deferred = plan.deferred;
    if (!plan.selected.length) return { ...summary, status: status === "partial" ? status : "not-needed" };
    if (probeDeadlineMs <= Date.now()) return { ...summary, status: "deadline" };
    for (const { target } of plan.selected) quotes.set(target.stablecoinId, []);
    summary.status = "probe-error";
    // The probe has separate work and verification deadlines. A local
    // timeout must not invalidate other chains that already closed.
    const result = await probePriceRoutes({ targets: plan.selected.map(r => r.target), chainRpcs: input.chainRpcs,
      signal: input.signal ?? new AbortController().signal, deadlineMs: probeDeadlineMs, maxRequests: MAX_RPC_REQUESTS, allowPricingTargets: true });
    throwIfAborted(input.signal);
    summary.requests = result.requestsUsed;
    summary.quoted = result.quotes.length;
    summary.rejections = { ...summary.rejections, ...result.rejections };
    const checkedAt = Math.floor(Date.now() / 1000);
    // Quoting stops early to leave time for closing block checks. All routes
    // can time out before the caller's publication deadline.
    const allTimedOut = result.rejections["runtime-deadline-exceeded"] === plan.selected.length;
    if (!result.quotes.length && (allTimedOut || Date.now() >= probeDeadlineMs)) return { ...summary, status: "deadline" };
    let usable = 0;
    for (const quote of result.quotes) {
      const route = plan.selected.find(r => r.target.targetId === quote.target.targetId);
      if (!route) { reject("unknown-route"); continue; }
      const { target, quoteAssetId, source, conversion } = route;
      const rate = executionRate(quote);
      if (!rate) { reject("sell-depth"); continue; }
      if (checkedAt - target.capturedAt > PRICING_CATALOG_TTL_SEC) { reject("target-age"); continue; }
      const observedAt = Math.min(quote.blockTimestamp, conversion.at);
      if (Math.max(quote.blockTimestamp, conversion.at) > checkedAt || checkedAt - observedAt > PRICE_PROBE_MAX_AGE_SEC) {
        reject("quote-age");
        continue;
      }
      const price = rate.price * conversion.price;
      const check = {
        kind: "dex-execution", source, poolKey: target.poolId, generationId: route.generationId,
        ...(target.feePips == null ? {} : { feeTierPips: target.feePips }),
        blockNumber: quote.blockNumber, blockHash: quote.blockHash, blockTimestamp: quote.blockTimestamp,
        quoteAssetId, quoteSource: conversion.source, quoteObservedAt: conversion.at,
        observedAt, checkedAt, freshnessBudgetSec: PRICE_PROBE_MAX_AGE_SEC, priceUsd: price,
      } as const;
      if (!PriceCheckSchema.safeParse({ ...check, agrees: false }).success) { reject("invalid-quote"); continue; }
      quotes.get(target.stablecoinId)!.push({
        ...check, price, tvlUsd: target.retainedTvlUsd, impactBps: rate.impactBps, executableDepthVerified: true,
        upstreamKeys: [target.poolId, "venue:" + conversion.source],
      });
      usable++;
    }
    summary.status = status === "ok" && usable === plan.selected.length && !plan.deferred ? "ok" : "partial";
    return summary;
  } catch {
    throwIfAborted(input.signal);
    for (const group of quotes.values()) group.length = 0;
    if (Date.now() >= probeDeadlineMs) summary.status = "deadline";
    return summary;
  }
}

function anchorBooks(wave: PrimaryConsensusQuoteMaps) {
  return [
    ["bitstamp", wave.bitstampPrices, wave.bitstampObservedAtBySymbol, matchesCuratedBitstampAsset],
    ["kraken", wave.krakenPrices, wave.krakenObservedAtBySymbol, matchesCuratedKrakenAsset],
    ["coinbase", wave.coinbasePrices, wave.coinbaseObservedAtBySymbol, matchesCuratedCoinbaseAsset],
  ] as const;
}

export function waveAnchorMarks(wave: PrimaryConsensusQuoteMaps, vetoUsdc: boolean) {
  const books = anchorBooks(wave);
  const vetoedQuoteAssetIds = new Set(wave.vetoedQuoteAssetIds);
  if (vetoUsdc) vetoedQuoteAssetIds.add("usdc-circle");
  const marks = new Map<QuoteAssetId, Conversion[]>();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [id, symbol] of [["usdc-circle", "USDC"], ["usdt-tether", "USDT"]] as const) {
    if (vetoedQuoteAssetIds.has(id)) continue;
    const fresh: Conversion[] = [];
    for (const [source, prices, times] of books) {
      const price = prices.get(symbol), at = times.get(symbol);
      if (price && Number.isFinite(price) && price > 0 && at &&
          validatePricingSourceFreshness({ source, observedAt: at, observedAtMode: "upstream", nowSec,
            maxFutureSkewSec: 0, maxAgeSec: PRICE_PROBE_MAX_AGE_SEC }).accepted) fresh.push({ source, price, at });
    }
    if (anchorBooksDisagree(fresh.map(mark => mark.price))) {
      vetoedQuoteAssetIds.add(id);
      continue;
    }
    const rows = fresh.filter(mark => directUsdVenueKeys(mark.source, symbol, id)?.length === 1);
    if (rows.length) marks.set(id, rows);
  }
  return { marks, vetoedQuoteAssetIds };
}

export async function runPreConsensusAmmProbes(
  input: ProbeInput, assets: readonly PeggedAsset[], wave: PrimaryConsensusQuoteMaps,
  vetoUsdc = false,
) {
  const eligible = new Map<string, ProbeCandidate>();
  const books = anchorBooks(wave);
  for (const asset of assets) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    if (!meta || meta.flags.navToken || asset.frozen || asset.navToken || getOnchainSupplyHoldReason(asset.id) ||
        asset.supplySource === "onchain-supply-withheld") continue;
    const symbol = asset.symbol.toUpperCase();
    const claimed = new Set<string>();
    const coLegs: { source: string }[] = [];
    const claim = (source: string, keys: readonly string[] = []) => {
      if (!keys.some(key => claimed.has(key))) coLegs.push({ source });
      for (const key of keys) claimed.add(key);
    };
    if (asset.geckoId && wave.cgQuotes.get(asset.geckoId)?.observedAtMode === "upstream") {
      claim("coingecko", getReviewedCoingeckoMirrorVenues(asset.id).map(venue => `venue:${venue}`));
    }
    if (matchesCuratedBinanceAsset(symbol, asset.id) && wave.binancePrices.has(symbol)) claim("binance", ["venue:binance"]);
    for (const [source, prices, , matches] of books) {
      if (!matches(symbol, asset.id) || !prices.has(symbol)) continue;
      claim(source, directUsdVenueKeys(source, symbol, asset.id, wave.usdcAnchorVenueKey ?? undefined));
    }
    const nowSec = Math.floor(Date.now() / 1000);
    for (const quote of wave.additionalCexQuotesByCoinId?.get(asset.id) ?? []) {
      if (quote.upstreamKeys.length && validatePricingSourceFreshness({ ...quote, nowSec }).accepted) {
        claim(quote.source, quote.upstreamKeys);
      }
    }
    const market = buildChainlinkMarketVote(asset.id, wave.chainlinkMarketQuotesByCoinId?.get(asset.id), coLegs, nowSec);
    if (market) claim(market.source, market.upstreamKeys);
    // Steer the probe to another pool and USD venue. The same inputs could not vote beside this quote.
    for (const key of wave.uniswapV4QuotesByCoinId?.get(asset.id)?.upstreamKeys ?? []) claimed.add(key);
    if (coLegs.length <= 2) eligible.set(asset.id, { depth: coLegs.length, claimed });
  }
  const rejects: Record<string, number> = {};
  const { marks, vetoedQuoteAssetIds } = waveAnchorMarks(wave, vetoUsdc);
  for (const id of vetoedQuoteAssetIds) rejects[id + "-venue-disagreement"] = 1;
  const quotes = new Map<string, PreConsensusAmmQuote[]>();
  const summary = await collectExecutionChecks(input, eligible, marks,
    (reason, count = 1) => { rejects[reason] = (rejects[reason] ?? 0) + count; }, quotes);
  return { quotes, summary, rejects, vetoedQuoteAssetIds };
}

/** Called only after price decisions and replay staging. Market observations
 * can explain the selected price but cannot promote it or fill a gap. */
export async function checkSingleSourcePrices(input: Inputs) {
  throwIfAborted(input.signal);
  const rejects: Record<string, number> = {};
  const reject = (reason: string, count = 1) => { rejects[reason] = (rejects[reason] ?? 0) + count; };
  const startedAt = Math.floor(Date.now() / 1000);
  const eligible = new Map<string, Incumbent>();
  for (const asset of input.assetsById.values()) {
    delete asset[pendingPriceChecks];
    if (!isCurrentMarket(asset, input)) continue;
    if (!primaryFresh(asset, startedAt)) { reject("primary-age"); continue; }
    eligible.set(asset.id, asset);
  }
  const byAsset = new Map<string, PriceCheck[]>();
  const sources: Record<string, number> = {};
  const admit = (asset: Incumbent, check: PriceCheck) => {
    if (!primaryFresh(asset, check.checkedAt)) {
      reject("primary-age");
      return;
    }
    if (check.checkedAt - check.observedAt > check.freshnessBudgetSec) {
      reject("expired-at-check");
      return;
    }
    if (!PriceCheckSchema.safeParse(check).success ||
        !validatePriceCandidate(check.priceUsd, input.contexts.get(asset), "dex_observation", input.references).accepted) {
      reject("invalid-check");
      return;
    }
    const group = byAsset.get(asset.id) ?? [];
    group.push(check);
    byAsset.set(asset.id, group);
    sources[check.source] = (sources[check.source] ?? 0) + 1;
  };

  // Evaluate the staged handoff immediately, before waiting for any RPC.
  for (const [id, row] of input.jupiterChecks ?? []) {
    const asset = eligible.get(id);
    if (!asset || row.id !== id || overlapsJupiter(asset.consensusSources!, claimedInputs(asset, input))) {
      reject("primary-changed");
      continue;
    }
    admit(asset, {
      kind: "jupiter", source: "jupiter", mint: row.mint, blockId: row.blockId,
      liquidityUsd: row.liquidityUsd, observedAt: row.observedAt, checkedAt: startedAt,
      freshnessBudgetSec: primaryBudget(asset),
      priceUsd: row.price, agrees: pricesAgreeWithinBps(asset.price, row.price, DIVERGENCE_THRESHOLD_BPS),
    });
  }
  const direct = new Map<string, PreConsensusAmmQuote[]>();
  const remaining = new Map<string, ProbeCandidate>();
  const vetoed = vetoedQuoteAssets(input.primary, startedAt, input.vetoedQuoteAssetIds);
  const addQuote = (asset: Incumbent, quote: PreConsensusAmmQuote) => {
    if (vetoed.has(quote.quoteAssetId)) {
      reject(quote.quoteAssetId + "-venue-disagreement");
      return;
    }
    if (!Number.isFinite(quote.tvlUsd) || quote.tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD) {
      reject("liquidity");
      return;
    }
    // Keep the actual execution receipt for a selected leg. A different
    // observation of the same source, pool or conversion is still ineligible.
    const result = input.primary.get(asset.id);
    const keys = result?.upstreamKeysBySource?.[quote.source];
    const selected = asset.agreeSources?.includes(quote.source) &&
      result?.allPrices?.[quote.source] === quote.priceUsd &&
      result.observedAtBySource?.[quote.source] === quote.observedAt &&
      result.observedAtModeBySource?.[quote.source] === "upstream" &&
      keys?.length === 2 && keys.includes(quote.poolKey) && keys.includes("venue:" + quote.quoteSource);
    if (!selected && (asset.consensusSources?.includes(quote.source) || quote.upstreamKeys.some(key => claimedInputs(asset, input).has(key)))) {
      reject("shared-input");
      return;
    }
    const { price, tvlUsd: _tvl, impactBps: _impact, executableDepthVerified: _depth,
      upstreamKeys: _keys, ...check } = quote;
    admit(asset, { ...check, checkedAt: Math.floor(Date.now() / 1000),
      agrees: pricesAgreeWithinBps(asset.price, price, DIVERGENCE_THRESHOLD_BPS) });
  };
  for (const [id, asset] of eligible) {
    const reused = input.preConsensusAmmQuotesByCoinId?.get(id) ?? input.primary.get(id)?.preConsensusAmmQuotes;
    if (reused) {
      for (const quote of reused) addQuote(asset, quote);
    } else {
      remaining.set(id, { depth: asset.consensusSources!.length, claimed: claimedInputs(asset, input) });
    }
  }
  const marks = new Map<QuoteAssetId, Conversion[]>();
  for (const id of ["usdc-circle", "usdt-tether"] as const) {
    if (vetoed.has(id)) continue;
    const rows = usdConversions(id, input, startedAt);
    if (rows.length) marks.set(id, rows);
  }
  const execution = await collectExecutionChecks(input, remaining, marks, reject, direct);
  throwIfAborted(input.signal);
  for (const [id, quotes] of direct) {
    for (const quote of quotes) addQuote(eligible.get(id)!, quote);
  }
  const heartbeatCheckedAt = Math.max(input.syncStartSec, Math.floor(Date.now() / 1000));
  for (const [id, asset] of eligible) {
    const clQuote = input.chainlinkMarketQuotesByCoinId?.get(id);
    if (!clQuote || clQuote.stablecoinId !== id || asset.consensusSources?.includes("chainlink-market") ||
        input.primary.get(id)?.allPrices?.["chainlink-market"] != null) continue;
    const verdict = evaluateQuietChainlinkCorroboration(clQuote, asset.price, heartbeatCheckedAt);
    if (verdict.status === "agrees") {
      admit(asset, verdict.check);
    } else if (verdict.status === "suspect-frozen") {
      reject("chainlink-suspect-frozen");
      logWorkerEventArgs("handler", "warn",
        `[price-checks] Chainlink held round suspect-frozen for ${id}: ${Math.round(verdict.divergenceBps)}bps vs primary $${asset.price.toFixed(6)}`,
      );
    } else {
      reject(`chainlink-${verdict.reason}`);
    }
  }
  let agreeingAssets = 0;
  for (const [id, checks] of byAsset) {
    const asset = eligible.get(id)!;
    if (checks.some(check => check.agrees)) agreeingAssets++;
    asset[pendingPriceChecks] = {
      syncedAt: input.syncStartSec, price: asset.price, source: asset.priceSource, observedAt: asset.priceObservedAt, checks,
    };
  }
  return {
    eligibleAssets: eligible.size, checkedAt: Math.floor(Date.now() / 1000), checkedAssets: byAsset.size,
    agreeingAssets, sources, rejects, execution, jupiterObservations: input.jupiterChecks?.size ?? null,
  };
}
