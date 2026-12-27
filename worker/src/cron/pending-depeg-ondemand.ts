import { z } from "zod";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { DEPEG_PENDING_SLOT_MIN_SEC, DEPEG_PRIMARY_PRICE_MAX_AGE_SEC, DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { classifyDirectionalSignal, deriveDepegSignal } from "@shared/lib/depeg-signals";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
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
import type { WithheldSevereQuote } from "../lib/price-publish-policy";
import { independenceKey, isIndependentVenue } from "./depeg-detection/reference-policy";
import { isDexMeasuredExecutionTargetScoreEligible } from "./measured-execution/admission";
import { loadActivePriceTargets, loadPricingProbeTargets, PRICING_CATALOG_TTL_SEC } from "./measured-execution/persistence";
import { PRICE_PROBE_MAX_AGE_SEC, probePriceRoutes, reversePriceProbeTarget, type PriceQuote } from "./measured-execution/price-probes";
import { addSource, pendingRevision, type ConfirmationPlanReady, type CollectedConfirmationEvidence } from "./pending-depeg-confirmation";
import type { PrimaryPriceResult } from "./sync-stablecoins/enrich-prices-shared";

type CheckReceipt = NonNullable<PeggedAsset[typeof pendingPriceChecks]>;
export interface InRunDepegEvidence {
  primaryPriceResults?: ReadonlyMap<string, PrimaryPriceResult>;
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

function freshMark(result: PrimaryPriceResult | undefined, source: string, now: number) {
  const price = result?.allPrices?.[source];
  const at = result?.observedAtBySource?.[source];
  if (!price || !Number.isFinite(price) || price <= 0 || !at || !Number.isSafeInteger(at) ||
      result?.observedAtModeBySource?.[source] !== "upstream" || at > now || now - at > PRICE_PROBE_MAX_AGE_SEC) return null;
  return { price, observedAt: at, venueKey: "venue:" + source };
}

function matchesToken(chain: string, token: PriceQuote["target"]["tokenIn"]) {
  const meta = token.trackedAssetId && WORKER_ACTIVE_META_BY_ID.get(token.trackedAssetId);
  return !!meta && !!canonicalEvmAddress(token.address, { allowZero: false }) &&
    [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])].some((entry) =>
      entry.chain === chain && canonicalEvmAddress(entry.address) === token.address && entry.decimals === token.decimals);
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

/** Called serially in descending severity times supply. The route probe and
 * Curve each use at most two chains, and never overlap another provider. */
export async function collectOnDemandConfirmationEvidence(
  db: D1Database, plan: ConfirmationPlanReady, evidence: CollectedConfirmationEvidence,
  run: InRunDepegEvidence, budget: Budget, now: number, signal?: AbortSignal,
): Promise<D1PreparedStatement[]> {
  const { row, asset, pendingState, pendingSourceKeys } = plan;
  const id = row.stablecoin_id, symbol = row.symbol.toUpperCase();
  if (!asset || !plan.hasPendingOnsetSourceKeys || plan.independentBasis || isNativeOriginPending(row.reason) ||
      asset.priceSource === "cached" || !plan.meta || plan.meta.id !== id || plan.meta.symbol.toUpperCase() !== symbol ||
      plan.primaryConfirmationSources.length >= 2 || evidence.cexStatus === "confirm" ||
      evidence.poolStatus === "confirm" || evidence.dexStatus === "confirm") return [];
  const primary = run.primaryPriceResults?.get(id);
  const claimed = new Set([...(asset.upstreamKeys ?? []), ...(asset.pricePoolKeys ?? []), ...(pendingSourceKeys ?? []),
    ...(primary?.upstreamKeysBySource?.[asset.priceSource ?? ""] ?? [])]);
  const independent = (keys: readonly string[]) => keys.length > 0 && keys.every((key) => !claimed.has(key) &&
    (!key.startsWith("venue:") || (!claimed.has(independenceKey(key.slice(6), id)) && isIndependentVenue(asset, key.slice(6)))));
  const vote = (price: number, at: number) => {
    if (!Number.isSafeInteger(at) || at < pendingState.firstSeenAt || at > now || now - at > PRICE_PROBE_MAX_AGE_SEC ||
        (plan.allowsUsdObservation && !plan.allowsUsdObservation(price, at, PRICE_PROBE_MAX_AGE_SEC))) return "insufficient";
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
  for (const { source } of markets) {
    const mark = freshMark(primary, source, now);
    if (mark && independent(primary?.upstreamKeysBySource?.[source] ?? [mark.venueKey]) &&
        vote(mark.price, mark.observedAt) === "confirm") {
      confirm("cex:" + source);
      return [];
    }
  }
  const cgAt = asset.priceObservedAt;
  const cg = asset.priceSource === "coingecko" && asset.priceObservedAtMode === "upstream" &&
    cgAt != null && Number.isSafeInteger(cgAt) && cgAt === pendingState.lastSeenAt && cgAt <= now && now - cgAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
    asset.price === pendingState.lastPrice && row.last_seen_at != null && now - row.last_seen_at < DEPEG_PENDING_SLOT_MIN_SEC;
  const supplied = run.pendingPriceChecks?.get(id) ??
    (pendingPriceChecks in asset ? asset[pendingPriceChecks] as CheckReceipt : undefined);
  const checks = supplied && "checks" in supplied
    ? supplied.observedAt === cgAt && supplied.price === asset.price && supplied.source === asset.priceSource ? supplied.checks : []
    : supplied ?? [];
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
    if (plan.temporalSameDirectionConfirmed && !checks.length) {
      for (const market of markets) {
        if (primary?.allPrices?.[market.source] != null || !await shouldAttemptFetch(db, market.circuit) ||
            !reserve(market.cost)) continue;
        const { value } = await market.fetch(window.signal);
        const price = value.prices.get(symbol), at = value.observedAtBySymbol?.get(symbol);
        if (price && at && vote(price, at) === "confirm") {
          confirm("cex:" + market.source);
          return [];
        }
      }
    }
    const conversion = (quoteId: string) => {
      const result = run.primaryPriceResults?.get(quoteId);
      if (result?.confidence !== "high") return null;
      for (const source of ["bitstamp", "kraken", "coinbase"]) {
        const mark = freshMark(result, source, now);
        const keys = result.upstreamKeysBySource?.[source];
        if (mark && result.agreeSources.includes(source) && keys?.length === 1 && keys[0] === mark.venueKey &&
            independent(keys)) return mark;
      }
      return null;
    };
    const rpcs = run.chainRpcs;
    const anchor = conversion("usdc-circle");
    if (rpcs?.size && anchor && !checks.length && plan.temporalSameDirectionConfirmed) {
      const config = CURVE_POOL_CONFIGS.find((c) => c.stablecoinId === id && !c.hop &&
        c.terminalQuoteAsset === "USDC" && rpcs.has(c.chain));
      if (config && primary?.allPrices?.["curve-onchain"] == null &&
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
    if (!cg || !row.last_seen_at || (!checks.length && !rpcs?.size) || evidence.sustainedSingleSourceAtParPoolVeto ||
        evidence.sustainedSingleSourceDexUnreadable || evidence.opposingSources.length || !reserve(0)) return [];
    const quotes = new Set(["usdc-circle", "usdt-tether"]);
    const pricingCatalog = await loadPricingProbeTargets(db, now, window.signal, new Set([id]));
    const usePricingCatalog = pricingCatalog.telemetry.status === "ok";
    const activeInventory = usePricingCatalog
      ? null
      : await loadActivePriceTargets(db, new Set([id]), quotes, now, window.signal);
    if (!usePricingCatalog && (!activeInventory || activeInventory.publishedAt > now || now - activeInventory.publishedAt >= DEX_FRESHNESS_SEC)) return [];
    const catalogTargets = usePricingCatalog ? pricingCatalog.targets : activeInventory!.targets;
    const targetMaxAgeSec = usePricingCatalog ? PRICING_CATALOG_TTL_SEC : DEX_FRESHNESS_SEC;
    const routes = catalogTargets.flatMap((entry) => {
      const target = entry.stablecoinId === id ? entry : reversePriceProbeTarget(entry, usePricingCatalog);
      const quoteId = target?.tokenOut.trackedAssetId;
      return target && target.stablecoinId === id && target.tokenIn.trackedAssetId === id && quoteId && quotes.has(quoteId) &&
        matchesToken(target.chain, target.tokenIn) && matchesToken(target.chain, target.tokenOut) &&
        target.poolId.startsWith(target.chain + ":") && isCanonicalPricePoolKey(target.poolId) &&
        quoteId !== id && target.retainedTvlUsd >= POOL_CHALLENGE_MIN_TVL && !target.carriedFromSnapshot &&
        target.capturedAt <= now && now - target.capturedAt < targetMaxAgeSec &&
        (usePricingCatalog || isDexMeasuredExecutionTargetScoreEligible(target)) && independent([target.poolId]) ? [target] : [];
    });
    const generationForTarget = (targetId: string) =>
      usePricingCatalog ? pricingCatalog.generationByTargetId.get(targetId) : activeInventory!.generationId;
    const samples: { pool: string; venue: string; price: number; block: number; at: number }[] = [];
    for (const input of checks) {
      const check = PriceCheckSchema.safeParse(input).data;
      if (check?.kind !== "dex-execution" || check.checkedAt > now ||
          !independent([check.poolKey, "venue:" + check.quoteSource]) ||
          !routes.some((r) => r.poolId === check.poolKey && r.tokenOut.trackedAssetId === check.quoteAssetId &&
            check.generationId === generationForTarget(r.targetId))) continue;
      samples.push({ pool: check.poolKey, venue: "venue:" + check.quoteSource, price: check.priceUsd, block: check.blockTimestamp, at: check.observedAt });
    }
    if (!checks.length && rpcs?.size && reserve(0) && budget.requests < LIMITS.maxRequests) {
      const targets = routes.filter((r) => conversion(r.tokenOut.trackedAssetId!))
        .sort((a,b) => b.retainedTvlUsd - a.retainedTvlUsd).slice(0, 2);
      if (!targets.length) return [];
      const maxRequests = LIMITS.maxRequests - budget.requests;
      // A thrown probe has no usage receipt. Charge the whole reservation in that case.
      budget.requests += maxRequests;
      const result = await probePriceRoutes({ targets, chainRpcs: rpcs, deadlineMs: budget.deadlineMs,
        signal: window.signal, maxRequests, allowPricingTargets: usePricingCatalog });
      budget.requests -= maxRequests - result.requestsUsed;
      for (const quote of result.quotes) {
        const mark = conversion(quote.target.tokenOut.trackedAssetId!);
        const rate = executionRate(quote);
        if (rate && mark) samples.push({ price: rate * mark.price, venue: mark.venueKey, pool: quote.target.poolId, block: quote.blockTimestamp,
          at: Math.min(mark.observedAt, quote.blockTimestamp) });
      }
    }
    const valid = samples.filter((s) => s.block <= now && s.block >= pendingState.firstSeenAt &&
      now - s.block <= PRICE_PROBE_MAX_AGE_SEC && vote(s.price, s.at) !== "insufficient");
    if (!valid.length || valid.some((s) => vote(s.price, s.at) !== "confirm")) return [];
    const prior = readExecutionReceipt(row.confirmation_evidence_json);
    const sample = valid.find((s) => s.pool === prior?.pool) ?? valid[0];
    const seen = row.last_seen_at;
    if (prior && prior.pool === sample.pool && independent([prior.pool, prior.venue]) &&
        prior.block >= pendingState.firstSeenAt && prior.seen >= row.first_seen_at && prior.direction === row.direction && prior.onset === row.first_seen_at &&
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
