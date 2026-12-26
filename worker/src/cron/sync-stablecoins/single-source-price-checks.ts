import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { toTokenUnits } from "@shared/lib/math";
import { getOnchainSupplyHoldReason } from "@shared/lib/onchain-supply-probe";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { DEX_MEASURED_MAX_COST_BPS, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { PriceCheckSchema, type PriceCheck } from "@shared/types/price";
import { throwIfAborted } from "../../lib/abort";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { CRON_TIMEOUT_MS } from "../../lib/cron-timeouts";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { directUsdVenueKeys } from "../../lib/dex-liquidity-price-lineage";
import { pendingPriceChecks, type PeggedAsset } from "../../lib/pegged-asset";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import { validatePriceCandidate, type PriceValidationReferences } from "../../lib/price-validation";
import { getDexCoLegBudgetSec } from "../../lib/primary-price-collector";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import { isDexMeasuredExecutionTargetScoreEligible } from "../measured-execution/admission";
import { MeasuredTargetReadLimitError } from "../measured-execution/cohort-store";
import { loadActivePriceTargets } from "../measured-execution/persistence";
import { PRICE_PROBE_MAX_AGE_SEC, probePriceRoutes, reversePriceProbeTarget, type PriceQuote } from "../measured-execution/price-probes";
import { UNISWAP_V4_ADAPTER_PROFILE_ID } from "../measured-execution/uniswap-v4";
import type { PrimaryPriceResult } from "./enrich-prices-shared";
import type { JupiterPriceCheck } from "./price-corroboration-observations";
import { getPrimaryCandidatePricesForCurrentAsset, type ValidationContextResolver } from "./pricing";

type ExecutionCheck = Extract<PriceCheck, { kind: "dex-execution" }>;
type QuoteAssetId = ExecutionCheck["quoteAssetId"];
interface Conversion {
  source: ExecutionCheck["quoteSource"];
  price: number;
  at: number;
}
interface Inputs {
  db: D1Database;
  syncStartSec: number;
  assetsById: ReadonlyMap<string, PeggedAsset>;
  primary: ReadonlyMap<string, PrimaryPriceResult>;
  reviewedGaps: ReadonlyMap<string, unknown>;
  jupiterChecks?: ReadonlyMap<string, JupiterPriceCheck>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  contexts: ValidationContextResolver;
  references?: PriceValidationReferences;
  signal?: AbortSignal;
}

// Run once after recovery. Leave time for publication and depeg detection even
// if the preceding providers ran long. No retries at the price-pass level.
const PROBE_BUDGET_MS = 12_000;
const PUBLICATION_RESERVE_MS = 60_000;
const MAX_ROUTES = 40;
// Leave room for endpoint failover in addition to the closing reads.
const MAX_RPC_REQUESTS = 72;
const EXECUTION_SOURCES = new Map<string, ExecutionCheck["source"]>([
  ["uniswap-v3-quoter-v2", "uniswap-v3-dex"],
  [UNISWAP_V4_ADAPTER_PROFILE_ID, "uniswap-v4-dex"],
  ["pancakeswap-v3-quoter-v2", "pancakeswap-dex"],
  ["aerodrome-slipstream-quoter-v2", "aerodrome-dex"],
]);

type Incumbent = PeggedAsset & { price: number; priceSource: string; priceObservedAt: number };
function primaryFresh(asset: Incumbent, at: number): boolean {
  const age = at - asset.priceObservedAt;
  return age >= 0 && age <= getDexCoLegBudgetSec([{ source: asset.priceSource }]);
}

function isSingleMarket(asset: PeggedAsset, input: Inputs): asset is Incumbent {
  const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
  if (!meta || meta.flags.navToken || asset.frozen || input.reviewedGaps.has(asset.id) ||
      asset.priceDerivation || asset.pricePublicationReason || getOnchainSupplyHoldReason(asset.id) ||
      asset.supplySource === "onchain-supply-withheld" || asset.priceConfidence !== "single-source" ||
      asset.priceObservedAtMode !== "upstream" || asset.priceSyncedAt !== input.syncStartSec ||
      asset.priceObservedAt == null || !Number.isSafeInteger(asset.priceObservedAt) ||
      asset.consensusSources?.length !== 1 || asset.agreeSources?.length !== 1 ||
      !asset.priceSource || asset.agreeSources[0] !== asset.priceSource ||
      asset.consensusSources[0] !== asset.priceSource ||
      (asset.priceSelectedSource != null && asset.priceSelectedSource !== asset.priceSource)) return false;
  const result = input.primary.get(asset.id);
  // Reject undated lists, derived marks, redemption ratios and restored prices.
  return !!result && result.observedAt === asset.priceObservedAt &&
    (asset.priceSource === "coingecko" || !!directUsdVenueKeys(asset.priceSource, meta.symbol, asset.id)?.length) &&
    getPrimaryCandidatePricesForCurrentAsset(asset, input.primary)?.[asset.priceSource] === asset.price;
}

function usdConversions(id: QuoteAssetId, input: Inputs, nowSec: number): Conversion[] {
  const asset = input.assetsById.get(id);
  const result = input.primary.get(id);
  const marks: Conversion[] = [];
  if (!asset || !result || asset.frozen || asset.priceConfidence !== "high" || asset.priceSyncedAt !== input.syncStartSec) {
    return marks;
  }
  const prices = getPrimaryCandidatePricesForCurrentAsset(asset, input.primary);
  for (const source of ["coinbase", "bitstamp"] as const) {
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

function matchesToken(id: string, chain: string, token: DexMeasuredExecutionTarget["tokenIn"]): boolean {
  const meta = WORKER_ACTIVE_META_BY_ID.get(id);
  if (!meta || token.trackedAssetId !== id || !canonicalEvmAddress(token.address, { allowZero: false })) return false;
  return [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])].some((contract) =>
    contract.chain === chain && canonicalEvmAddress(contract.address) === token.address &&
    contract.decimals === token.decimals);
}

interface Route {
  target: DexMeasuredExecutionTarget;
  source: ExecutionCheck["source"];
  quoteAssetId: QuoteAssetId;
  conversion: Conversion;
}

function planRoutes(
  targets: DexMeasuredExecutionTarget[], eligible: ReadonlyMap<string, Incumbent>, input: Inputs,
  marks: ReadonlyMap<QuoteAssetId, Conversion[]>, nowSec: number, reject: (reason: string) => void,
) {
  const byCoin = new Map<string, Route[]>();
  // Choose by retained support before any new price is known. A second pool
  // or another market using the same conversion venue cannot add depth.
  targets.sort((a, b) => b.retainedTvlUsd - a.retainedTvlUsd || a.targetId.localeCompare(b.targetId));
  for (const indexed of targets) {
    const target = eligible.has(indexed.stablecoinId) ? indexed : reversePriceProbeTarget(indexed);
    if (!target) { reject("unsupported-route"); continue; }
    const asset = eligible.get(target.stablecoinId);
    const source = EXECUTION_SOURCES.get(target.adapterProfileId);
    const id = target.tokenOut.trackedAssetId;
    if (!asset || !source || !isDexMeasuredExecutionTargetScoreEligible(target)) { reject("unsupported-route"); continue; }
    if ((id !== "usdc-circle" && id !== "usdt-tether") || asset.id === id) { reject("quote-asset"); continue; }
    if (target.carriedFromSnapshot || target.capturedAt > nowSec || nowSec - target.capturedAt >= DEX_FRESHNESS_SEC) {
      reject("target-age");
      continue;
    }
    if (target.retainedTvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD) { reject("liquidity"); continue; }
    if (!matchesToken(asset.id, target.chain, target.tokenIn) || !matchesToken(id, target.chain, target.tokenOut) ||
        !target.poolId.startsWith(target.chain + ":") || !isCanonicalPricePoolKey(target.poolId)) {
      reject("identity");
      continue;
    }
    const group = byCoin.get(asset.id) ?? [];
    if (group.some(r => r.source === source || r.target.poolId === target.poolId)) { reject("duplicate-route"); continue; }
    const claimed = new Set([
      ...(directUsdVenueKeys(asset.priceSource, asset.symbol, asset.id) ?? []),
      ...(input.primary.get(asset.id)?.upstreamKeysBySource?.[asset.priceSource] ?? []),
      ...group.map(r => "venue:" + r.conversion.source),
    ]);
    const conversion = marks.get(id)?.find(mark => !claimed.has("venue:" + mark.source));
    if (!conversion || claimed.has(target.poolId)) { reject("usd-conversion"); continue; }
    group.push({ target, source, quoteAssetId: id, conversion });
    byCoin.set(asset.id, group);
  }
  const groups = [...byCoin.values()].sort((a, b) => a[0].target.stablecoinId.localeCompare(b[0].target.stablecoinId));
  const slot = Math.floor(input.syncStartSec / CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec);
  const offset = groups.length > MAX_ROUTES ? (slot * MAX_ROUTES) % groups.length : 0;
  const ordered = [...groups.slice(offset), ...groups.slice(0, offset)];
  const all = [...ordered.map(group => group[0]), ...ordered.flatMap(group => group.slice(1))];
  return { selected: all.slice(0, MAX_ROUTES), deferred: Math.max(0, all.length - MAX_ROUTES) };
}

/** Fee-inclusive tokens received per unit sold. Retained prices size the two
 * probes only. Compare their rates to each other, never to an assumed peg. */
function executionRate({ target, small, depth }: PriceQuote): number | null {
  const rate = (point: typeof small) => {
    if (!/^[1-9]\d{0,77}$/.test(point.amountInRaw) || !/^[1-9]\d{0,77}$/.test(point.amountOutRaw)) return null;
    const sold = toTokenUnits(BigInt(point.amountInRaw), target.tokenIn.decimals);
    const received = toTokenUnits(BigInt(point.amountOutRaw), target.tokenOut.decimals);
    return sold && received ? received / sold : null;
  };
  const price = rate(small);
  const depthPrice = rate(depth);
  return price && depthPrice && pricesAgreeWithinBps(price, depthPrice, DEX_MEASURED_MAX_COST_BPS) ? price : null;
}

interface ExecutionSummary {
  status: "not-needed" | "no-rpc" | "no-fresh-targets" | "inventory-limit" | "read-error" | "probe-error" | "deadline" | "ok" | "partial";
  generationId?: string;
  selected?: number;
  deferred?: number;
  requests?: number;
  quoted?: number;
  rejections?: Record<string, number>;
}

async function collectExecutionChecks(
  input: Inputs, eligible: ReadonlyMap<string, Incumbent>, reject: (reason: string) => void,
  checks: Map<string, ExecutionCheck[]>,
): Promise<ExecutionSummary> {
  if (!eligible.size) return { status: "not-needed" };
  if (!input.chainRpcs?.size) return { status: "no-rpc" };
  const deadlineMs = Math.min(Date.now() + PROBE_BUDGET_MS,
    input.syncStartSec * 1000 + CRON_TIMEOUT_MS["sync-stablecoins"] - PUBLICATION_RESERVE_MS);
  if (deadlineMs <= Date.now()) return { status: "deadline" };
  const timeout = createTimeoutSignal({ parentSignal: input.signal, timeoutMs: deadlineMs - Date.now(),
    timeoutReason: new DOMException("Market check budget exhausted", "TimeoutError") });
  const summary: ExecutionSummary = { status: "read-error" };
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const marks = new Map<QuoteAssetId, Conversion[]>();
    for (const id of ["usdc-circle", "usdt-tether"] as const) {
      const conversions = usdConversions(id, input, nowSec);
      if (conversions.length) marks.set(id, conversions);
    }
    if (!marks.size) { reject("usd-conversion"); return { status: "not-needed" }; }
    const inventory = await loadActivePriceTargets(input.db, new Set(eligible.keys()), new Set(marks.keys()), nowSec, timeout.signal);
    throwIfAborted(timeout.signal);
    if (!inventory) return { status: "no-fresh-targets" };
    summary.generationId = inventory.generationId;
    const plan = planRoutes(inventory.targets, eligible, input, marks, Math.floor(Date.now() / 1000), reject);
    summary.selected = plan.selected.length;
    summary.deferred = plan.deferred;
    if (!plan.selected.length) return { ...summary, status: "not-needed" };
    summary.status = "probe-error";
    // The probe has separate work and verification deadlines. A local
    // timeout must not invalidate other chains that already closed.
    const result = await probePriceRoutes({ targets: plan.selected.map(r => r.target), chainRpcs: input.chainRpcs,
      signal: input.signal ?? new AbortController().signal, deadlineMs, maxRequests: MAX_RPC_REQUESTS });
    throwIfAborted(input.signal);
    summary.requests = result.requestsUsed;
    summary.quoted = result.quotes.length;
    summary.rejections = result.rejections;
    const checkedAt = Math.floor(Date.now() / 1000);
    if (checkedAt - inventory.publishedAt >= DEX_FRESHNESS_SEC) return { ...summary, status: "no-fresh-targets" };
    if (Date.now() >= deadlineMs && !result.quotes.length) return { ...summary, status: "deadline" };
    let usable = 0;
    for (const quote of result.quotes) {
      const route = plan.selected.find(r => r.target.targetId === quote.target.targetId);
      if (!route) { reject("unknown-route"); continue; }
      const { target, quoteAssetId, source, conversion } = route;
      const asset = eligible.get(target.stablecoinId)!;
      const ratio = executionRate(quote);
      if (!ratio) { reject("sell-depth"); continue; }
      if (checkedAt - target.capturedAt >= DEX_FRESHNESS_SEC) { reject("target-age"); continue; }
      const priceUsd = ratio * conversion.price;
      const group = checks.get(asset.id) ?? [];
      group.push({
        kind: "dex-execution", source, poolKey: target.poolId, generationId: inventory.generationId,
        ...(target.feePips == null ? {} : { feeTierPips: target.feePips }),
        blockNumber: quote.blockNumber, blockHash: quote.blockHash, blockTimestamp: quote.blockTimestamp,
        quoteAssetId, quoteSource: conversion.source, quoteObservedAt: conversion.at,
        observedAt: Math.min(quote.blockTimestamp, conversion.at), checkedAt, freshnessBudgetSec: PRICE_PROBE_MAX_AGE_SEC,
        priceUsd, agrees: pricesAgreeWithinBps(asset.price, priceUsd, DIVERGENCE_THRESHOLD_BPS),
      });
      checks.set(asset.id, group);
      usable++;
    }
    summary.status = usable === plan.selected.length && !plan.deferred ? "ok" : "partial";
    return summary;
  } catch (error) {
    throwIfAborted(input.signal);
    checks.clear();
    if (error instanceof MeasuredTargetReadLimitError) summary.status = "inventory-limit";
    if (timeout.isTimedOut()) summary.status = "deadline";
    return summary;
  } finally {
    timeout.dispose();
  }
}

/** Called only after price decisions and replay staging. Market observations
 * can explain the selected price but cannot promote it or fill a gap. */
export async function checkSingleSourcePrices(input: Inputs) {
  throwIfAborted(input.signal);
  const rejects: Record<string, number> = {};
  const reject = (reason: string) => { rejects[reason] = (rejects[reason] ?? 0) + 1; };
  const startedAt = Math.floor(Date.now() / 1000);
  const eligible = new Map<string, Incumbent>();
  for (const asset of input.assetsById.values()) {
    delete asset[pendingPriceChecks];
    if (!isSingleMarket(asset, input)) continue;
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
    if (!asset || row.id !== id || asset.priceSource !== "coingecko") { reject("primary-changed"); continue; }
    admit(asset, {
      kind: "jupiter", source: "jupiter", mint: row.mint, blockId: row.blockId,
      liquidityUsd: row.liquidityUsd, observedAt: row.observedAt, checkedAt: startedAt,
      freshnessBudgetSec: getDexCoLegBudgetSec([{ source: asset.priceSource }]),
      priceUsd: row.price, agrees: pricesAgreeWithinBps(asset.price, row.price, DIVERGENCE_THRESHOLD_BPS),
    });
  }
  const direct = new Map<string, ExecutionCheck[]>();
  const execution = await collectExecutionChecks(input, eligible, reject, direct);
  throwIfAborted(input.signal);
  for (const [id, checks] of direct) {
    for (const check of checks) admit(eligible.get(id)!, check);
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
