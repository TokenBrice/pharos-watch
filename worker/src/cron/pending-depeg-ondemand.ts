import { z } from "zod";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { DEPEG_PENDING_SLOT_MIN_SEC, DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { classifyDirectionalSignal, deriveDepegSignal } from "@shared/lib/depeg-signals";
import { EXECUTION_SOURCES, matchesExecutionToken } from "../lib/price-execution-sources";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { toTokenUnits } from "@shared/lib/math";
import { KRAKEN_MARKETS, COINBASE_PRODUCTS, BITSTAMP_MARKETS } from "@shared/lib/pricing-provider-config";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { DEX_MEASURED_MAX_COST_BPS } from "@shared/types/measured-execution";
import { PriceCheckSchema, type PriceCheck } from "@shared/types/price";
import { fetchBitstampPrices, fetchCoinbasePrices, fetchKrakenPrices } from "../lib/cex-tickers";
import type { ChainRpcConfig } from "../lib/chain-registry";
import { shouldAttemptFetch } from "../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { fetchCurveOnchainPrices } from "../lib/curve-onchain";
import { isNativeOriginPending } from "../lib/depeg-helpers";
import { directUsdVenueKeys } from "../lib/dex-liquidity-price-lineage";
import { pendingPriceChecks, type PeggedAsset } from "../lib/pegged-asset";
import { POOL_CHALLENGE_MIN_TVL } from "../lib/price-depeg-voting-policy";
import { pricesAgreeWithinBps } from "../lib/price-divergence";
import type { PreConsensusAmmQuote } from "../lib/primary-price-collector";
import type { WithheldSevereQuote } from "../lib/price-publish-policy";
import { independenceKey, isIndependentVenue } from "../lib/peg-reference-admission/reference-policy";
import { isDexMeasuredExecutionTargetScoreEligible } from "./measured-execution/admission";
import { loadActivePriceTargets, loadPricingProbeTargets, PRICING_CATALOG_TTL_SEC } from "./measured-execution/persistence";
import { PRICE_PROBE_MAX_AGE_SEC, probePriceRoutes, reversePriceProbeTarget, type PriceQuote } from "./measured-execution/price-probes";
import { addSource, pendingRevision, type ConfirmationPlanReady, type CollectedConfirmationEvidence } from "./pending-depeg-confirmation";
import { ANCHOR_VENUES, freshMark, vetoedQuoteAssets, type QuoteAssetId } from "./sync-stablecoins/quote-anchor";
import type { PrimaryPriceResult } from "./sync-stablecoins/enrich-prices-shared";

type CheckReceipt = NonNullable<PeggedAsset[typeof pendingPriceChecks]>;
export interface InRunDepegEvidence {
  vetoedQuoteAssetIds?: ReadonlySet<QuoteAssetId>;
  primaryPriceResults?: ReadonlyMap<string, PrimaryPriceResult & { preConsensusAmmQuotes?: readonly PreConsensusAmmQuote[] }>;
  pendingPriceChecks?: ReadonlyMap<string, readonly PriceCheck[] | CheckReceipt>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  withheldSevereQuotes?: ReadonlyMap<string, WithheldSevereQuote>;
}

const LIMITS = { maxRows: 10, wallBudgetMs: 12_000, maxRequests: 40 };
export function createConfirmationBudget() {
  return { rows: 0, requests: 0, deadlineMs: 0 };
}
type Budget = ReturnType<typeof createConfirmationBudget>;
const executionReceipt = z.object({
  pool: z.string(), venue: z.string(), block: z.number().int().positive(), seen: z.number().int().positive(),
  primary: z.number().int().positive(), onset: z.number().int().positive(), direction: z.string(),
});
function readExecutionReceipt(json: string | null | undefined) {
  if (!json) return null;
  try {
    return executionReceipt.safeParse(JSON.parse(json)).data;
  } catch {
    return null;
  }
}

function executionRate({ target, small, depth }: PriceQuote) {
  const rate = (point: typeof small) => {
    const sold = toTokenUnits(BigInt(point.amountInRaw), target.tokenIn.decimals);
    const received = toTokenUnits(BigInt(point.amountOutRaw), target.tokenOut.decimals);
    return sold && received ? received / sold : null;
  };
  const price = rate(small), deep = rate(depth);
  return price && deep && pricesAgreeWithinBps(price, deep, DEX_MEASURED_MAX_COST_BPS) ? price : null;
}

function readExecutionChecks(checks: readonly PriceCheck[], quotes: readonly PreConsensusAmmQuote[] = []) {
  const receipts = checks.flatMap(input => {
    const check = PriceCheckSchema.safeParse(input).data;
    return check?.kind === "dex-execution" ? [check] : [];
  });
  for (const quote of quotes) {
    const { price, executableDepthVerified, impactBps, tvlUsd, upstreamKeys, ...receipt } = quote;
    if (executableDepthVerified !== true || price !== receipt.priceUsd ||
        !Number.isFinite(tvlUsd) || tvlUsd < POOL_CHALLENGE_MIN_TVL ||
        !(impactBps >= 0 && impactBps <= DEX_MEASURED_MAX_COST_BPS) ||
        upstreamKeys?.length !== 2 || upstreamKeys[0] !== receipt.poolKey ||
        upstreamKeys[1] !== "venue:" + receipt.quoteSource) continue;
    const check = PriceCheckSchema.safeParse({ ...receipt, agrees: true }).data;
    if (check?.kind === "dex-execution") receipts.push(check);
  }
  return receipts;
}

/** Called serially in descending severity times supply. The route probe and
 * Curve each use at most two chains, and never overlap another provider. */
export async function collectOnDemandConfirmationEvidence(
  db: D1Database, plan: ConfirmationPlanReady, evidence: CollectedConfirmationEvidence,
  run: InRunDepegEvidence, budget: Budget, now: number, signal?: AbortSignal,
): Promise<D1PreparedStatement[]> {
  const { row, asset, pendingState, pendingSourceKeys, voteFloorAt } = plan;
  const id = row.stablecoin_id, symbol = row.symbol.toUpperCase();
  if (!asset || !plan.hasPendingOnsetSourceKeys || plan.independentBasis || isNativeOriginPending(row.reason) ||
      asset.priceSource === "cached" || !plan.meta || plan.meta.id !== id || plan.meta.symbol.toUpperCase() !== symbol ||
      plan.primaryConfirmationSources.length >= 2 || evidence.cexStatus === "confirm" ||
      evidence.poolStatus === "confirm" || evidence.dexStatus === "confirm") return [];
  const primary = run.primaryPriceResults?.get(id);
  const currentKeys = new Set([...(asset.upstreamKeys ?? []), ...(asset.pricePoolKeys ?? []),
    ...(primary?.upstreamKeysBySource?.[asset.priceSource ?? ""] ?? [])]);
  const claimed = new Set([...currentKeys, ...(pendingSourceKeys ?? [])]);
  const independent = (keys: readonly string[], used = claimed) => keys.length > 0 && keys.every((key) => !used.has(key) &&
    (!key.startsWith("venue:") || (!used.has(independenceKey(key.slice(6), id)) && isIndependentVenue(asset, key.slice(6)))));
  const vote = (price: number, at: number, budgetSec = PRICE_PROBE_MAX_AGE_SEC) => {
    if (!Number.isSafeInteger(at) || at < voteFloorAt || at > now || now - at > budgetSec ||
        (plan.allowsUsdObservation && !plan.allowsUsdObservation(price, at, budgetSec))) return "insufficient";
    return classifyDirectionalSignal(deriveDepegSignal(price, plan.pegReference), plan.threshold,
      pendingState.direction, plan.recoveryThreshold);
  };
  const confirm = (key: string) => {
    addSource(evidence.additionalConfirmations ??= [], key);
    addSource(evidence.confirmingSources, key);
  };
  const markets = [
    { source: "kraken", circuit: CIRCUIT_SOURCE.KRAKEN_PRICES, entries: KRAKEN_MARKETS.filter((m) => m.clockedDepth), cost: 2,
      fetch: (s: AbortSignal) => fetchKrakenPrices([symbol], s) },
    { source: "coinbase", circuit: CIRCUIT_SOURCE.COINBASE_PRICES, entries: COINBASE_PRODUCTS.filter((m) => m.quoteAsset === "USD"), cost: 6,
      fetch: (s: AbortSignal) => fetchCoinbasePrices([symbol], s) },
    { source: "bitstamp", circuit: CIRCUIT_SOURCE.BITSTAMP_PRICES, entries: BITSTAMP_MARKETS, cost: 2, fetch: (s: AbortSignal) => fetchBitstampPrices(s) },
  ].filter(({ source, entries }) => entries.some((m) => m.symbol === symbol && (m.stablecoinId ? m.stablecoinId === id : WORKER_ACTIVE_META_BY_ID.has(id))) &&
    independent(directUsdVenueKeys(source, symbol, id) ?? []));
  const coveredMarkets = new Set<string>();
  if (plan.temporalSameDirectionConfirmed) {
    for (const { source } of markets) {
      const mark = freshMark(primary, source, now);
      if (!mark || !independent(primary?.upstreamKeysBySource?.[source] ?? [mark.venueKey])) continue;
      const status = vote(mark.price, mark.observedAt);
      if (status === "confirm") {
        confirm("cex:" + source);
        return [];
      }
      if (status !== "insufficient") coveredMarkets.add(source);
    }
  }

  // An executable co-leg is already in the composite's lineage. Split it
  // back out and compare it with the actual CG leg, never with the median.
  const fusedSource = primary?.confidence === "high" && asset.priceConfidence === "high" &&
    asset.priceSource === primary.source && asset.price === primary.price && primary.agreeSources.length === 2 &&
    primary.agreeSources.includes("coingecko") ? primary.agreeSources.find(key => key.endsWith("-dex")) : undefined;
  const cgLeg = fusedSource ? freshMark(primary, "coingecko", now, DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) : null;
  const cgAt = fusedSource ? cgLeg?.observedAt : asset.priceObservedAt;
  const cgPrice = fusedSource ? cgLeg?.price : asset.price;
  const cg = (fusedSource != null || (asset.priceSource === "coingecko" && asset.priceObservedAtMode === "upstream")) &&
    cgAt != null && cgPrice != null && vote(cgPrice, cgAt, DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) === "confirm" &&
    asset.priceObservedAt === pendingState.lastSeenAt && asset.price === pendingState.lastPrice &&
    row.last_seen_at != null && row.last_seen_at <= now && now - row.last_seen_at < DEPEG_PENDING_SLOT_MIN_SEC;
  const receipt = readExecutionReceipt(row.confirmation_evidence_json);
  const prior = receipt?.onset === row.first_seen_at && receipt.direction === row.direction ? receipt : null;
  // A composite's previous execution leg can accompany plain CG. Only
  // discount its own inputs from history, never from the current quote.
  const executionClaims = new Set(claimed);
  if (prior && asset.priceSource === "coingecko") {
    if (!currentKeys.has(prior.pool)) executionClaims.delete(prior.pool);
    const normalizedVenue = prior.venue.startsWith("venue:") ? independenceKey(prior.venue.slice(6), id) : null;
    if (!currentKeys.has(prior.venue) && (!normalizedVenue || !currentKeys.has(normalizedVenue))) {
      executionClaims.delete(prior.venue);
      if (normalizedVenue) executionClaims.delete(normalizedVenue);
    }
  }
  const cgKeys = primary?.upstreamKeysBySource?.coingecko ?? (fusedSource ? undefined : asset.upstreamKeys);
  const independentOfCg = (pool: string, venue: string) =>
    cgKeys?.length !== 0 && !cgKeys?.includes(pool) && !cgKeys?.includes(venue) &&
    independenceKey(venue.slice(6), id) !== independenceKey("coingecko", id);
  const supplied = run.pendingPriceChecks?.get(id) ??
    (pendingPriceChecks in asset ? asset[pendingPriceChecks] as CheckReceipt : undefined);
  const checks = supplied && "checks" in supplied
    ? supplied.observedAt === asset.priceObservedAt && supplied.price === asset.price && supplied.source === asset.priceSource ? supplied.checks : []
    : supplied ?? [];
  const executionChecks = readExecutionChecks(checks, primary?.preConsensusAmmQuotes);
  if (!plan.temporalSameDirectionConfirmed && !cg) return [];
  if (!budget.deadlineMs) budget.deadlineMs = Date.now() + LIMITS.wallBudgetMs;
  const remaining = () => budget.deadlineMs - Date.now();
  if (budget.rows >= LIMITS.maxRows || remaining() <= 0) return [];
  budget.rows++;
  const window = createTimeoutSignal({ parentSignal: signal, timeoutMs: remaining(),
    timeoutReason: new DOMException("Depeg confirmation budget exhausted", "TimeoutError") });
  const reserve = (cost: number) => {
    if (window.signal.aborted || remaining() <= 0 || budget.requests + cost > LIMITS.maxRequests) return false;
    budget.requests += cost;
    return true;
  };
  try {
    // Reserve worst-case attempts including provider retries before starting a read.
    if (plan.temporalSameDirectionConfirmed) {
      for (const market of markets) {
        if (coveredMarkets.has(market.source) || !await shouldAttemptFetch(db, market.circuit) ||
            !reserve(market.cost)) continue;
        const { value } = await market.fetch(window.signal);
        const price = value.prices.get(symbol), at = value.observedAtBySymbol?.get(symbol);
        if (price && at && vote(price, at) === "confirm") {
          confirm("cex:" + market.source);
          return [];
        }
      }
    }
    const vetoed = vetoedQuoteAssets(run.primaryPriceResults, now, run.vetoedQuoteAssetIds);
    const conversion = (quoteId: string, used = claimed) => {
      if ((quoteId !== "usdc-circle" && quoteId !== "usdt-tether") || vetoed.has(quoteId)) return null;
      const result = run.primaryPriceResults?.get(quoteId);
      if (result?.confidence !== "high") return null;
      for (const source of ANCHOR_VENUES) {
        const mark = freshMark(result, source, now);
        const keys = result.upstreamKeysBySource?.[source];
        if (mark && mark.observedAt >= voteFloorAt && result.agreeSources.includes(source) && keys?.length === 1 && keys[0] === mark.venueKey &&
            independent(keys, used)) return mark;
      }
      return null;
    };
    const rpcs = run.chainRpcs;
    const anchor = conversion("usdc-circle");
    if (rpcs?.size && anchor && plan.temporalSameDirectionConfirmed) {
      const config = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === id && !c.hop &&
        c.terminalQuoteAsset === "USDC" && rpcs.has(c.chain));
      const curve = freshMark(primary, "curve-onchain", now);
      const curveKeys = primary?.upstreamKeysBySource?.["curve-onchain"];
      const curveVote = curve && curveKeys?.some(isCanonicalPricePoolKey) && independent(curveKeys)
        ? vote(curve.price, curve.observedAt) : "insufficient";
      if (curveVote === "confirm") {
        confirm("curve-onchain");
        return [];
      }
      if (config && curveVote === "insufficient" &&
          await shouldAttemptFetch(db, CIRCUIT_SOURCE.CURVE_ONCHAIN) && reserve(0)) {
        const metered = new Map(rpcs);
        const rpc = rpcs.get(config.chain)!;
        metered.set(config.chain, { ...rpc, onRpcRequest: (request) => {
          if (!reserve(1)) throw new Error("Curve confirmation request limit");
          rpc.onRpcRequest?.(request);
        } });
        const { value } = await fetchCurveOnchainPrices([config], anchor, window.signal, metered);
        const price = value.prices.get(id), at = value.observedAtByCoinId.get(id);
        const keys = value.pricePoolKeysByCoinId.get(id);
        if (price && at && keys?.length && independent([...keys, anchor.venueKey]) && vote(price, at) === "confirm") {
          confirm("curve-onchain");
          return [];
        }
      }
    }
    if (!cg || cgAt == null || !row.last_seen_at || (!executionChecks.length && !rpcs?.size) || evidence.sustainedSingleSourceAtParPoolVeto ||
        evidence.sustainedSingleSourceDexUnreadable || evidence.opposingSources.length || !reserve(0)) return [];
    const quotes = new Set(["usdc-circle", "usdt-tether"]);
    const pricingCatalog = await loadPricingProbeTargets(db, now, window.signal, new Set([id]));
    const { lanes, laneFailures, aeroPricing, pricingOnly } = pricingCatalog.telemetry;
    for (const reason of laneFailures) addSource(evidence.unavailableSources, "on-demand:" + reason);
    if (aeroPricing !== "ok") addSource(evidence.unavailableSources, "on-demand:aero-pricing-catalog-" + aeroPricing);
    if (pricingOnly !== "ok") addSource(evidence.unavailableSources, "on-demand:pricing-catalog-" + pricingOnly);
    const usePricingCatalog = pricingCatalog.telemetry.status === "ok" || pricingCatalog.telemetry.status === "partial";
    const candidates = pricingCatalog.targets.map(entry => ({
      entry, generation: pricingCatalog.generationByTargetId.get(entry.targetId), catalog: true,
    }));
    if (!usePricingCatalog || lanes.active === "read-error" || lanes.active === "inventory-limit") {
      try {
        const active = await loadActivePriceTargets(db, new Set([id]), quotes, now, window.signal);
        if (active && active.publishedAt <= now && now - active.publishedAt < DEX_FRESHNESS_SEC) {
          for (const entry of active.targets) candidates.push({ entry, generation: active.generationId, catalog: false });
        }
      } catch (error) {
        if (window.signal.aborted) throw error;
        addSource(evidence.unavailableSources, "on-demand:active-inventory-read-error");
      }
    }
    const routes = candidates.flatMap(({ entry, generation, catalog }) => {
      const targetMaxAgeSec = catalog ? PRICING_CATALOG_TTL_SEC : DEX_FRESHNESS_SEC;
      const target = entry.stablecoinId === id ? entry : reversePriceProbeTarget(entry, catalog);
      const quoteId = target?.tokenOut.trackedAssetId;
      return target && target.stablecoinId === id && target.tokenIn.trackedAssetId === id && quoteId && quotes.has(quoteId) &&
        matchesExecutionToken(id, target.chain, target.tokenIn) && matchesExecutionToken(quoteId, target.chain, target.tokenOut) &&
        target.poolId.startsWith(target.chain + ":") && isCanonicalPricePoolKey(target.poolId) &&
        quoteId !== id && target.retainedTvlUsd >= POOL_CHALLENGE_MIN_TVL && !target.carriedFromSnapshot &&
        target.capturedAt <= now && now - target.capturedAt < targetMaxAgeSec &&
        (catalog || isDexMeasuredExecutionTargetScoreEligible(target))
        ? [{ target, generation }]
        : [];
    });
    const samples: { pool: string; venue: string; price: number; block: number; at: number }[] = [];
    for (const check of executionChecks) {
      const venue = "venue:" + check.quoteSource;
      if (vetoed.has(check.quoteAssetId) || check.checkedAt > now || vote(check.priceUsd, check.observedAt) === "insufficient" ||
          !independentOfCg(check.poolKey, venue) || (!fusedSource && !independent([check.poolKey, venue], executionClaims)) ||
          !routes.some(({ target, generation }) => target.poolId === check.poolKey &&
            EXECUTION_SOURCES.get(target.adapterProfileId) === check.source &&
            target.tokenOut.trackedAssetId === check.quoteAssetId && generation === check.generationId &&
            target.feePips == check.feeTierPips)) continue;
      // Even a non-winning route can contradict the execution move.
      if (vote(check.priceUsd, check.observedAt) !== "confirm") return [];
      if (fusedSource) {
        const inputs = primary?.upstreamKeysBySource?.[fusedSource];
        if (check.source !== fusedSource || primary?.allPrices?.[fusedSource] !== check.priceUsd ||
            primary.observedAtBySource?.[fusedSource] !== check.observedAt ||
            Math.min(cgAt, check.observedAt) !== asset.priceObservedAt ||
            inputs?.length !== 2 || !inputs.includes(check.poolKey) || !inputs.includes(venue)) continue;
      }
      samples.push({ pool: check.poolKey, venue, price: check.priceUsd, block: check.blockTimestamp, at: check.observedAt });
    }
    const distinctPools = new Map(routes.map(({ target }) => [target.poolId, target]));
    const targets = [...distinctPools.values()].filter(target =>
      !samples.some(sample => sample.pool === target.poolId) &&
      independent([target.poolId], executionClaims) && conversion(target.tokenOut.trackedAssetId!, executionClaims))
      .sort((a,b) => b.retainedTvlUsd - a.retainedTvlUsd).slice(0, 2);
    if ((!fusedSource || samples.length > 0) && targets.length && rpcs?.size && reserve(0) && budget.requests < LIMITS.maxRequests) {
      const maxRequests = LIMITS.maxRequests - budget.requests;
      // A thrown probe has no usage receipt. Charge the whole reservation in that case.
      budget.requests += maxRequests;
      const result = await probePriceRoutes({ targets, chainRpcs: rpcs, deadlineMs: budget.deadlineMs,
        signal: window.signal, maxRequests, allowPricingTargets: usePricingCatalog });
      budget.requests -= maxRequests - result.requestsUsed;
      for (const quote of result.quotes) {
        const mark = conversion(quote.target.tokenOut.trackedAssetId!, executionClaims);
        const rate = executionRate(quote);
        if (rate && mark && independentOfCg(quote.target.poolId, mark.venueKey)) {
          samples.push({ price: rate * mark.price, venue: mark.venueKey, pool: quote.target.poolId,
            block: quote.blockTimestamp, at: Math.min(mark.observedAt, quote.blockTimestamp) });
        }
      }
    }
    const valid = samples.filter((s) => s.block <= now && s.block >= voteFloorAt &&
      now - s.block <= PRICE_PROBE_MAX_AGE_SEC && vote(s.price, s.at) !== "insufficient");
    if (!valid.length || valid.some((s) => vote(s.price, s.at) !== "confirm")) return [];
    const sample = fusedSource ? valid[0] : valid.find((s) => s.pool === prior?.pool) ?? valid[0];
    const seen = row.last_seen_at;
    if (prior && prior.pool === sample.pool && independentOfCg(prior.pool, prior.venue) &&
        prior.primary >= voteFloorAt && prior.primary <= prior.seen && prior.block <= prior.seen &&
        prior.block >= voteFloorAt && prior.seen >= row.first_seen_at &&
        prior.block < sample.block && prior.primary < cgAt && seen - prior.seen >= DEPEG_PENDING_SLOT_MIN_SEC &&
        seen - prior.seen <= DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC && plan.temporalSameDirectionConfirmed) {
      confirm("dex-execution:" + sample.pool);
      return [];
    }
    const revision = pendingRevision(row);
    return [db.prepare(`UPDATE depeg_pending SET confirmation_evidence_json = ? WHERE ${revision.sql}`)
      .bind(JSON.stringify({ pool: sample.pool, venue: sample.venue, block: sample.block, seen, primary: cgAt, onset: row.first_seen_at,
        direction: row.direction }), ...revision.values)];
  } catch (error) {
    if (signal?.aborted) throw error;
    addSource(evidence.unavailableSources, window.isTimedOut() ? "on-demand:deadline" : "on-demand:unavailable");
  } finally {
    window.dispose();
  }
  return [];
}
