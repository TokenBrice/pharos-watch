import { readRecord } from "@shared/lib/type-guards";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { normalizePricingSourceKeys, splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { throwIfAborted, rethrowIfAborted } from "../../lib/abort";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { getCircuitRecord, recordOutcomeDecision, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { dsRateLimit } from "../../lib/dexscreener";
import { isProviderCircuitAllowed, recoverProviderOnNoCandidates, recordProviderOutcomeSafe } from "../../lib/pricing-provider-lifecycle";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { errorClassFor, type PricingAssetAttemptRecord, type PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import type { SharedDexRefreshReceipts } from "./price-corroboration";
import {
  buildAddressPriceTargets,
  collectAddressPriceProviderQuotes,
  isCoingeckoOnchainAddressEnabled,
  type AddressPriceProviderRuntimeConfig,
} from "../../lib/address-price-providers";
import { canRecoverUndatedListPrice, clearPriceMetadata, loadPreviousStablecoinsById } from "./shared";
import { applyTrackedAssetOverrides } from "./phase-helpers";
import { buildDexScreenerTargets, runDexScreenerPass, type DexScreenerBatchTarget } from "./enrich-prices-dexscreener-pass";
import { SOLANA_MINT_BY_ID } from "./enrich-prices-pass-common";
import {
  DEX_REFRESH_CACHE_KEY,
  PRICE_CORROBORATION_OBSERVATIONS_KEY,
  filterStageablePriceObservations,
  toV1PriceObservation,
  type JupiterPriceCheck,
  type PriceCorroborationObservation,
} from "./price-corroboration-observations";
import { loadFxRatesForPriceBounds } from "./enrich-prices-progress";
import type { PeggedAsset } from "./enrich-prices-shared";
import { resolveStablecoinPriceGapReviews } from "../../lib/stablecoin-publication-coverage";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { runShortLivedPriceRefresh, type ShortLivedRefreshSummary } from "./price-short-lived-refresh";

const REFRESH_BUDGET_MS = 45_000;
// 45-second envelope / (five-second request ceiling + 1.1-second DexScreener pacing).
const MAX_BATCHES = 7;
const BATCH_SIZE = 30;
// CoinGecko Onchain answers this cohort with at most five paced requests, so a
// 25-second window bounds the coverage lane inside the slot even when a request
// stalls: the provider starts another batch only while that deadline holds, and
// the DEX lane keeps its own independent envelope.
const ADDRESS_REFRESH_BUDGET_MS = 25_000;
interface ExactTarget { id: string; chain: string; target: string; observedAt?: number }
interface RefreshState {
  observations: PriceCorroborationObservation[];
  jupiterChecks?: JupiterPriceCheck[];
  targets: ExactTarget[];
  cursor: number;
  /** Last deployment each asset's exact-address quote came from. */
  addressTargets: ExactTarget[];
}

export interface DexRefreshSummary {
  cohortSize: number;
  resolved: number;
  attemptedBatches: number;
  deferredBatches: number;
  unsupportedAssets: number;
  missingQuotes: number;
  /** Missing-price assets skipped because a valid price-gap review covers them. */
  acknowledgedGapsSkipped: number;
  /** Attempted cohort assets whose exact route resolved in an earlier slot. */
  hintedAttempted: number;
  hintedResolved: number;
  timedOut: boolean;
  cacheWritten: boolean;
  errorClasses: string[];
  /** Bounded cohort/route evidence; never provider URLs or response bodies. */
  assetDiagnostics: { assetId: string; publishedSource: string | null; publishedObservedAt: number | null; inCohort: boolean; hinted: boolean;
    attempt?: PricingAssetAttemptRecord }[];
  assetDiagnosticsTruncated: number;
  providerDiagnostics: (Pick<PricingProviderAttemptDiagnostic,
    "status" | "success" | "candidateCount" | "responseRowCount" | "resolvedCount" | "errorClass"> & { chain: string })[];
  addressRefresh: AddressRefreshSummary;
  contractRefresh: ShortLivedRefreshSummary;
  jupiterRefresh: ShortLivedRefreshSummary;
  /** In-memory receipts shared into :09 hourly corroboration (stripped from serialized telemetry). */
  sharedRefreshReceipts?: SharedDexRefreshReceipts;
}

/**
 * Coverage lane for `coingecko-onchain-address`, the only exact-address
 * provider left enabled and the only live lane for assets whose market exists
 * on chain but not in an aggregator list. Its quotes live for one publication
 * window, so the same fifteen-minute slot that refreshes exact DEX routes also
 * re-observes the rows this lane prices (and the rows still missing a price).
 * Every admission guard stays with the provider; this lane only decides which
 * rows are worth a request and how the result is staged.
 */
export interface AddressRefreshSummary {
  /** False when the provider is not enabled in this environment. */
  enabled: boolean;
  /** Distinct assets with at least one provider-supported deployment. */
  cohortSize: number;
  /** Deployment targets handed to the provider for this slot. */
  targetCount: number;
  /** Distinct rows that produced at least one quote this slot. */
  resolved: number;
  attemptedRequests: number;
  successfulRequests: number;
  /** Deployment targets left unqueried by the provider's request cap. */
  cappedTargets: number;
  failureClasses: string[];
  circuitOpen: boolean;
  timedOut: boolean;
}

function exactTarget(value: unknown): ExactTarget | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<ExactTarget>;
  return typeof row.id === "string" && typeof row.chain === "string" && typeof row.target === "string"
    ? { id: row.id, chain: row.chain, target: row.target,
      ...(Number.isSafeInteger(row.observedAt) ? { observedAt: row.observedAt } : {}) } : null;
}

async function readState(db: D1Database, signal?: AbortSignal): Promise<RefreshState> {
  const result: RefreshState = { observations: [], targets: [], cursor: 0, addressTargets: [] };
  for (const key of [DEX_REFRESH_CACHE_KEY, PRICE_CORROBORATION_OBSERVATIONS_KEY]) {
    const row = await getCache(db, key, signal);
    if (!row) continue;
    // Routing hints can outlive quotes, but never enter publication as price evidence.
    let payload: unknown;
    try { payload = JSON.parse(row.value); } catch { throw new Error("Invalid DEX routing state"); }
    if (key === DEX_REFRESH_CACHE_KEY && payload && typeof payload === "object") {
      const state = payload as Partial<RefreshState>;
      if (!Array.isArray(state.targets) || !Array.isArray(state.observations) || !Number.isSafeInteger(state.cursor) || state.cursor! < 0
        || (state.addressTargets !== undefined && !Array.isArray(state.addressTargets))) {
        throw new Error("Invalid DEX routing state");
      }
      if (Number.isSafeInteger(state.cursor) && state.cursor! >= 0) result.cursor = state.cursor!;
      if (Array.isArray(state.targets)) result.targets.push(...state.targets.map(exactTarget).filter((x): x is ExactTarget => x !== null));
      if (Array.isArray(state.addressTargets)) {
        result.addressTargets.push(...state.addressTargets.map(exactTarget).filter((x): x is ExactTarget => x !== null));
      }
    } else if (Array.isArray(payload)) {
      result.targets.push(...(payload as unknown[]).filter((x) => readRecord(x)?.source === "dexscreener-exact")
        .map(exactTarget).filter((x): x is ExactTarget => x !== null));
    } else { throw new Error("Invalid DEX routing state"); }
  }
  return result;
}

export type DexRefreshRotationTier = "missing" | "refresh";

function buildChainBatches(entries: Iterable<DexScreenerBatchTarget>): DexScreenerBatchTarget[][] {
  const chainGroups = new Map<string, DexScreenerBatchTarget[]>();
  for (const entry of entries) {
    const group = chainGroups.get(entry.target.chain) ?? [];
    group.push(entry);
    chainGroups.set(entry.target.chain, group);
  }
  const batches: DexScreenerBatchTarget[][] = [];
  for (const [, targets] of [...chainGroups].sort(([a], [b]) => a.localeCompare(b))) {
    for (let i = 0; i < targets.length; i += BATCH_SIZE) batches.push(targets.slice(i, i + BATCH_SIZE));
  }
  return batches;
}

/**
 * `reviewedGapIds` are missing-price assets under a valid price-gap review
 * (reviewed as having no admissible market). The narrow refresh skips them;
 * the hourly corroboration passes still probe them, so a returning market is
 * still discovered.
 *
 * An asset whose only primary quote was rejected only becomes missing in the
 * published cache on the following slot. Missing rows are therefore batched
 * before already-`dexscreener-exact`-priced refreshes: a rejected quote must
 * never wait behind a cosmetic refresh for its next probe.
 */
export function planDexRefresh(
  assets: PeggedAsset[],
  hints: ExactTarget[],
  cursor: number,
  reviewedGapIds: ReadonlySet<string> = new Set(),
  syncStartSec?: number,
) {
  const targetsById = new Map<string, ExactTarget>();
  for (const hint of [...hints].sort((a, b) => (b.observedAt ?? 0) - (a.observedAt ?? 0))) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(hint.id);
    if (!meta || targetsById.has(hint.id)) continue;
    const reviewed = buildDexScreenerTargets({ id: meta.id, symbol: meta.symbol } as PeggedAsset);
    if (reviewed.some((target) => target.chain === hint.chain && target.address === hint.target)) {
      targetsById.set(hint.id, hint);
    }
  }
  const missing: PeggedAsset[] = [];
  const refresh: PeggedAsset[] = [];
  let acknowledgedGapsSkipped = 0;
  for (const asset of assets) {
    if (!WORKER_ACTIVE_META_BY_ID.has(asset.id)) continue;
    if (splitCompositePriceSource(asset.priceSource ?? "").includes("dexscreener-exact")) {
      refresh.push({ ...asset });
      continue;
    }
    if (hasPublishableCurrentPrice(asset)) continue;
    if (reviewedGapIds.has(asset.id)) {
      acknowledgedGapsSkipped++;
      continue;
    }
    missing.push({ ...asset });
  }
  const cohort = [...missing, ...refresh];
  applyTrackedAssetOverrides(cohort);
  let unsupportedAssets = 0;
  const hintedIds = new Set<string>();
  const entriesByTier: Record<DexRefreshRotationTier, DexScreenerBatchTarget[]> = { missing: [], refresh: [] };
  const deploymentRotation = syncStartSec != null
    ? Math.floor(syncStartSec / CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec)
    : cursor;
  for (const [index, asset] of cohort.entries()) {
    // Only reviewed active deployments may validate a persisted hint.
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id)!;
    const reviewed = buildDexScreenerTargets({ ...asset, address: undefined, contracts: meta.contracts ?? [] });
    const hint = targetsById.get(asset.id);
    // Rotate unhinted multi-deployment assets across reviewed deployments instead of pinning reviewed[0].
    const target = hint
      ? reviewed.find((candidate) => candidate.chain === hint.chain && candidate.address === hint.target)!
      : reviewed.length > 1
        ? reviewed[((deploymentRotation % reviewed.length) + reviewed.length) % reviewed.length]
        : reviewed[0];
    clearPriceMetadata(asset);
    if (!target) { unsupportedAssets++; continue; }
    if (hint) {
      targetsById.set(asset.id, hint);
      hintedIds.add(asset.id);
    }
    entriesByTier[index < missing.length ? "missing" : "refresh"].push({
      entry: { asset, index, exactTargets: [target], missingGenerations: 0 },
      target,
    });
  }
  const missingBatches = buildChainBatches(entriesByTier.missing);
  const refreshBatches = buildChainBatches(entriesByTier.refresh);
  let start: number;
  let rotationTier: DexRefreshRotationTier = "missing";
  let batches: DexScreenerBatchTarget[][];
  if (missingBatches.length >= MAX_BATCHES) {
    // Missing rows alone overflow the slot: rotate inside that tier so no
    // already-priced refresh can displace a missing row.
    start = cursor % missingBatches.length;
    batches = Array.from({ length: MAX_BATCHES }, (_, i) => missingBatches[(start + i) % missingBatches.length]!);
  } else {
    // Every missing batch runs first; the remaining budget rotates refreshes.
    rotationTier = "refresh";
    start = refreshBatches.length > 0 ? cursor % refreshBatches.length : 0;
    const refreshCapacity = Math.min(MAX_BATCHES - missingBatches.length, refreshBatches.length);
    batches = [
      ...missingBatches,
      ...Array.from({ length: refreshCapacity }, (_, i) => refreshBatches[(start + i) % refreshBatches.length]!),
    ];
  }
  return {
    cohort,
    targetsById,
    hintedIds,
    batches,
    allBatchCount: missingBatches.length + refreshBatches.length,
    missingBatchCount: missingBatches.length,
    unsupportedAssets,
    acknowledgedGapsSkipped,
    start,
    rotationTier,
  };
}

/**
 * Next persisted rotation cursor. While the missing tier overflows the slot it
 * rotates on its own; once every missing batch is scheduled, the cursor only
 * advances across the refresh batches.
 */
export function nextDexRefreshCursor(
  plan: Pick<ReturnType<typeof planDexRefresh>, "rotationTier" | "start" | "missingBatchCount" | "allBatchCount">,
  attemptedBatches: number,
): number {
  if (plan.rotationTier === "missing") {
    return plan.missingBatchCount > 0 ? (plan.start + attemptedBatches) % plan.missingBatchCount : 0;
  }
  const refreshBatchCount = plan.allBatchCount - plan.missingBatchCount;
  if (refreshBatchCount <= 0) return 0;
  const refreshAttempted = Math.max(0, attemptedBatches - plan.missingBatchCount);
  return (plan.start + refreshAttempted) % refreshBatchCount;
}

function selectShortLivedCohortIds(
  assets: Iterable<PeggedAsset>,
  source: "defillama-contract" | "jupiter",
  reviewedGapIds: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const asset of assets) {
    if (!WORKER_ACTIVE_META_BY_ID.has(asset.id)) continue;
    if (source === "jupiter" && !SOLANA_MINT_BY_ID.has(asset.id)) continue;
    const hasCurrentPrice = hasPublishableCurrentPrice(asset);
    const sourceOwned = splitCompositePriceSource(asset.priceSource ?? "").includes(source);
    if (reviewedGapIds.has(asset.id) && !(hasCurrentPrice && sourceOwned)) continue;
    const laneActive = sourceOwned || (
      hasCurrentPrice &&
      (asset.priceConfidence === "fallback" || asset.priceConfidence === "low") &&
      normalizePricingSourceKeys([...(asset.agreeSources ?? []), ...(asset.consensusSources ?? [])]).includes(source)
    );
    if ((source === "defillama-contract" && canRecoverUndatedListPrice(asset)) || !hasCurrentPrice || laneActive) {
      ids.add(asset.id);
    }
  }
  return ids;
}

async function runAddressRefresh(params: {
  db: D1Database;
  syncStartSec: number;
  signal?: AbortSignal;
  addressProvider?: AddressPriceProviderRuntimeConfig;
  previousAssetsById: Map<string, PeggedAsset>;
  reviewedGapIds: ReadonlySet<string>;
  hints: readonly ExactTarget[];
}): Promise<{ summary: AddressRefreshSummary; observations: PriceCorroborationObservation[]; targets: ExactTarget[]; unresolvedIds: string[]; coveredIds: Set<string> }> {
  const summary: AddressRefreshSummary = { enabled: false, cohortSize: 0, targetCount: 0, resolved: 0,
    attemptedRequests: 0, successfulRequests: 0, cappedTargets: 0, failureClasses: [], circuitOpen: false, timedOut: false };
  const observations: PriceCorroborationObservation[] = [];
  const resolvedTargets = new Map<string, ExactTarget>();
  const definitiveIds = new Set<string>();
  const definitiveTargetKeys = new Set<string>();
  const coveredIds = new Set<string>();
  const none = { summary, observations, targets: [] as ExactTarget[], unresolvedIds: [] as string[], coveredIds };
  if (!isCoingeckoOnchainAddressEnabled(params.addressProvider) || !params.addressProvider) return none;
  summary.enabled = true;
  const deploymentHints = new Map(params.hints.map((hint) => [hint.id, { chain: hint.chain, address: hint.target }] as const));
  const targets = buildAddressPriceTargets({
    assets: [...params.previousAssetsById.values()]
      .filter((asset) => WORKER_ACTIVE_META_BY_ID.has(asset.id) &&
        (!params.reviewedGapIds.has(asset.id) ||
          (hasPublishableCurrentPrice(asset) &&
            splitCompositePriceSource(asset.priceSource ?? "").includes("coingecko-onchain-address")))),
    previousAssetsById: params.previousAssetsById,
    nowSec: params.syncStartSec,
    cohort: "coverage-refresh",
    deploymentHints,
  });
  const targetsByAssetId = new Map<string, Set<string>>();
  for (const target of targets) {
    const keys = targetsByAssetId.get(target.stablecoinId) ?? new Set<string>();
    keys.add(`${target.chain}:${target.address}`);
    targetsByAssetId.set(target.stablecoinId, keys);
  }
  summary.targetCount = targets.length;
  summary.cohortSize = targetsByAssetId.size;
  // No targets means nothing this lane can price; requesting anyway would spend
  // the request cap and record a meaningless provider outcome.
  if (targets.length === 0) return none;
  const sourceAllowed = await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.CG_ONCHAIN);
  if (!sourceAllowed) {
    summary.circuitOpen = true;
    return none;
  }
  const timeout = createTimeoutSignal({ timeoutMs: ADDRESS_REFRESH_BUDGET_MS,
    timeoutReason: new DOMException("Address refresh deadline", "TimeoutError"), parentSignal: params.signal });
  try {
    const result = await collectAddressPriceProviderQuotes({
      targets, sourceAllowed, config: params.addressProvider,
      signal: timeout.signal, nowSec: Math.floor(Date.now() / 1_000), budgetMs: ADDRESS_REFRESH_BUDGET_MS,
    });
    summary.attemptedRequests = result.attemptedRequests;
    summary.successfulRequests = result.successfulRequests;
    summary.cappedTargets = result.diagnostics
      .find((diagnostic) => diagnostic.errorClass === "cap")?.candidateCount ?? 0;
    // `status !== 404` mirrors the provider-outcome rule: an unindexed
    // deployment is coverage information, not an unhealthy provider.
    summary.failureClasses = [...new Set(result.diagnostics
      .filter((diagnostic) => !diagnostic.success && diagnostic.status !== 404)
      .map((diagnostic) => diagnostic.errorClass ?? "upstream-error"))];
    await recordOutcomeDecision(params.db, CIRCUIT_SOURCE.CG_ONCHAIN, result.providerOutcome);
    for (const [stablecoinId, quotes] of result.quotesByStablecoinId) {
      for (const quote of quotes) {
        observations.push({ id: stablecoinId, source: quote.source, chain: quote.chain, target: quote.address,
          price: quote.priceUsd, observedAt: quote.observedAt, observedAtMode: quote.observedAtMode ?? null });
        resolvedTargets.set(stablecoinId, { id: stablecoinId, chain: quote.chain, target: quote.address,
          ...(quote.observedAt == null ? {} : { observedAt: quote.observedAt }) });
      }
    }
    summary.resolved = new Set(observations.map((observation) => observation.id)).size;
    for (const diagnostic of result.diagnostics) {
      if (!diagnostic.success && diagnostic.status !== 404) continue;
      for (const attempt of diagnostic.assetAttempts ?? []) {
        if (attempt.state !== "attempted") continue;
        definitiveIds.add(attempt.assetId);
        if (attempt.chain && attempt.target) {
          definitiveTargetKeys.add(`${attempt.assetId}:${attempt.chain}:${attempt.target}`);
        }
      }
    }
    for (const id of resolvedTargets.keys()) coveredIds.add(id);
    for (const [id, assetTargetKeys] of targetsByAssetId) {
      if (coveredIds.has(id) || deploymentHints.has(id) || assetTargetKeys.size === 0) continue;
      if ([...assetTargetKeys].every((targetKey) => definitiveTargetKeys.has(`${id}:${targetKey}`))) {
        coveredIds.add(id);
      }
    }
    const unresolvedLaneOwned = [...definitiveIds].some((id) => !resolvedTargets.has(id)
      && splitCompositePriceSource(params.previousAssetsById.get(id)?.priceSource ?? "").includes("coingecko-onchain-address"));
    if (unresolvedLaneOwned) summary.failureClasses.push("missing-quote");
  } catch (error) {
    rethrowIfAborted(error, params.signal);
    // A wall-clock abort is this lane's own deadline, not a provider verdict:
    // the circuit stays untouched and the slot degrades through `timedOut`.
    if (!timeout.isTimedOut()) throw error;
    summary.timedOut = true;
  } finally { timeout.dispose(); }
  return { summary, observations, targets: [...resolvedTargets.values()],
    unresolvedIds: [...definitiveIds].filter((id) => !resolvedTargets.has(id)), coveredIds };
}

export async function runPriceDexRefresh(params: {
  db: D1Database;
  syncStartSec: number;
  signal?: AbortSignal;
  addressProvider?: AddressPriceProviderRuntimeConfig;
  jupiterApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
}): Promise<DexRefreshSummary> {
  const { previousAssetsById, cacheState } = await loadPreviousStablecoinsById(params.db);
  if (cacheState.state !== "ok") throw new Error("DEX refresh requires valid published stablecoins cache");
  const previous = await readState(params.db, params.signal);
  const fxRates = await loadFxRatesForPriceBounds(params.db);
  const reviewedGapIds = new Set(
    resolveStablecoinPriceGapReviews([...WORKER_ACTIVE_META_BY_ID.keys()], params.syncStartSec).activeById.keys(),
  );
  const plan = planDexRefresh(
    [...previousAssetsById.values()],
    previous.targets,
    previous.cursor,
    reviewedGapIds,
    params.syncStartSec,
  );
  // Isolate each lane so an unexpected exception in one lane cannot drop completed sibling lanes.
  const emptyAddressSummary = (): AddressRefreshSummary => ({
    enabled: isCoingeckoOnchainAddressEnabled(params.addressProvider),
    cohortSize: 0,
    targetCount: 0,
    resolved: 0,
    attemptedRequests: 0,
    successfulRequests: 0,
    cappedTargets: 0,
    failureClasses: [],
    circuitOpen: false,
    timedOut: false,
  });
  let address: Awaited<ReturnType<typeof runAddressRefresh>>;
  let addressLaneOk = true;
  try {
    address = await runAddressRefresh({
      db: params.db,
      syncStartSec: params.syncStartSec,
      signal: params.signal,
      addressProvider: params.addressProvider,
      previousAssetsById,
      reviewedGapIds,
      hints: previous.addressTargets,
    });
  } catch (error) {
    rethrowIfAborted(error, params.signal);
    addressLaneOk = false;
    const failedSummary = emptyAddressSummary();
    failedSummary.failureClasses.push(errorClassFor(error));
    address = { summary: failedSummary, observations: [], targets: [], unresolvedIds: [], coveredIds: new Set() };
  }
  const contractCohortIds = selectShortLivedCohortIds(previousAssetsById.values(), "defillama-contract", reviewedGapIds);
  const jupiterCohortIds = selectShortLivedCohortIds(previousAssetsById.values(), "jupiter", reviewedGapIds);
  const dlCoinsAllowed = contractCohortIds.size === 0 || await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.DL_COINS);
  const jupiterAllowed = jupiterCohortIds.size === 0 || await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.JUPITER_PRICES);
  let shortLived: Awaited<ReturnType<typeof runShortLivedPriceRefresh>>;
  let shortLivedLaneOk = true;
  try {
    shortLived = await runShortLivedPriceRefresh({
      syncStartSec: params.syncStartSec,
      assets: [...previousAssetsById.values()], db: params.db, fxRates, signal: params.signal,
      jupiterApiKey: params.jupiterApiKey, chainRpcs: params.chainRpcs, reviewedGapIds,
    });
  } catch (error) {
    rethrowIfAborted(error, params.signal);
    shortLivedLaneOk = false;
    const failureTag = errorClassFor(error);
    shortLived = {
      contractRefresh: { cohortSize: 0, resolved: 0, failedPasses: [`defillama-contract-${failureTag}`], timedOut: false },
      jupiterRefresh: { cohortSize: 0, resolved: 0, failedPasses: [`jupiter-${failureTag}`], timedOut: false },
      observations: [],
    };
  }
  const addressObservations = address.observations;
  const cohortIds = new Set(plan.cohort.map((asset) => asset.id));
  const diagnosticIds = [...new Set([...cohortIds, ...plan.targetsById.keys()])];
  const addressTargets = new Map(previous.addressTargets.map((target) => [target.id, target] as const));
  // Only definitive answered misses invalidate hints; capped, blocked and aborted work stays neutral.
  for (const id of address.unresolvedIds) addressTargets.delete(id);
  for (const target of address.targets) addressTargets.set(target.id, target);
  const summary: DexRefreshSummary = { cohortSize: plan.cohort.length, resolved: 0, attemptedBatches: 0,
    deferredBatches: plan.allBatchCount, unsupportedAssets: plan.unsupportedAssets, missingQuotes: 0,
    acknowledgedGapsSkipped: plan.acknowledgedGapsSkipped,
    hintedAttempted: 0, hintedResolved: 0, timedOut: false, cacheWritten: false, errorClasses: [],
    assetDiagnostics: diagnosticIds.slice(0, 20).map((assetId) => ({ assetId,
      publishedSource: previousAssetsById.get(assetId)?.priceSource ?? null,
      publishedObservedAt: previousAssetsById.get(assetId)?.priceObservedAt ?? previousAssetsById.get(assetId)?.priceUpdatedAt ?? null,
      inCohort: cohortIds.has(assetId), hinted: plan.targetsById.has(assetId) })),
    assetDiagnosticsTruncated: Math.max(0, diagnosticIds.length - 20), providerDiagnostics: [],
    addressRefresh: address.summary, contractRefresh: shortLived.contractRefresh, jupiterRefresh: shortLived.jupiterRefresh };
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const timeout = createTimeoutSignal({ timeoutMs: REFRESH_BUDGET_MS, timeoutReason: new DOMException("DEX refresh deadline", "TimeoutError"), parentSignal: params.signal });
  let successfulBatches = 0;
  const observations: PriceCorroborationObservation[] = [];
  const coveredDexScreenerIds = new Set<string>();
  try {
    // An empty batch plan is not a provider verdict, so it must not consume the
    // breaker's probe or be recorded as one. Mirror the exact pass's documented
    // no-candidate recovery instead: a non-closed breaker is closed without an
    // upstream request, because no eligible DexScreener work remains this slot.
    // Without it a temporarily empty cohort pins the refresh circuit open
    // indefinitely (nothing else ever records an outcome for this source).
    const hasBatches = plan.batches.length > 0;
    if (!hasBatches) {
      await recoverProviderOnNoCandidates({
        db: params.db,
        circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES_REFRESH,
        diagnostic: { source: "dexscreener-exact", stage: "no-candidates", endpoint: "api.dexscreener.com/tokens/v1" },
        diagnostics,
      });
    }
    const allowed = !hasBatches || await isProviderCircuitAllowed({ db: params.db,
      circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES_REFRESH, diagnostics, errorMessage: "DEX refresh circuit open",
      diagnostic: { source: "dexscreener-exact", stage: "fallback", endpoint: "api.dexscreener.com/tokens/v1" } });
    if (!allowed) summary.errorClasses.push("circuit-open");
    else for (const [batchIndex, batch] of plan.batches.entries()) {
      // DexScreener throttles per egress IP; pace consecutive batches inside the
      // lane budget — the sleep rejects as soon as the 45 s deadline passes.
      if (batchIndex > 0) await dsRateLimit(timeout.signal);
      throwIfAborted(timeout.signal);
      // The existing executor owns admission, five-second requests, response
      // consumption, provenance and quote selection; the circuit outcome is
      // aggregated once below. Count a batch as attempted only once its
      // outcome is definitive: a batch whose fetch this lane's own deadline
      // aborted never reached a provider verdict, and counting it would
      // record a DexScreener failure for a local wall-clock abort while the
      // provider may be healthy. The aborted batch stays deferred and the
      // slot still degrades via `timedOut`/`deferredBatches`.
      const result = await runDexScreenerPass(plan.cohort, fxRates, undefined, timeout.signal,
        undefined, undefined, undefined, batch);
      summary.attemptedBatches++;
      summary.hintedAttempted += batch.filter(({ entry }) => plan.hintedIds.has(entry.asset.id)).length;
      const rows = result.diagnostics ?? [];
      summary.providerDiagnostics.push(...rows.map(({ status, success, candidateCount, responseRowCount, resolvedCount, errorClass }) =>
        ({ chain: batch[0].target.chain, status, success, candidateCount, responseRowCount, resolvedCount, errorClass })));
      const batchSucceeded = rows.length > 0 && rows.every((row) => row.success);
      if (rows.some((row) => row.success)) successfulBatches++;
      summary.errorClasses.push(...rows.filter((row) => !row.success).map((row) => row.errorClass ?? "upstream-error"));
      for (const attempt of rows.flatMap((row) => row.assetAttempts ?? [])) {
        const diagnostic = summary.assetDiagnostics.find((row) => row.assetId === attempt.assetId);
        if (diagnostic) diagnostic.attempt = attempt;
      }
      for (const outcome of result.targetOutcomes ?? []) {
        if (outcome.result === "empty") {
          if (batchSucceeded) coveredDexScreenerIds.add(outcome.assetId);
          const hint = plan.targetsById.get(outcome.assetId);
          if (hint && hint.chain === outcome.chain && hint.target === outcome.target) {
            plan.targetsById.delete(outcome.assetId);
          }
          continue;
        }
        const asset = plan.cohort.find((asset) => asset.id === outcome.assetId);
        if (!asset || !hasPublishableCurrentPrice(asset) || (asset.priceObservedAt == null && !outcome.recentActivity)) continue;
        const target = { id: asset.id, chain: outcome.chain, target: outcome.target,
          ...(asset.priceObservedAt == null ? {} : { observedAt: asset.priceObservedAt }) };
        plan.targetsById.set(asset.id, target);
        coveredDexScreenerIds.add(asset.id);
        observations.push({ ...target, source: "dexscreener-exact", price: asset.price!,
          recentActivity: outcome.recentActivity, observedAt: asset.priceObservedAt ?? null,
          observedAtMode: asset.priceObservedAtMode ?? null });
      }
      if (batchSucceeded && (!result.targetOutcomes || result.targetOutcomes.length === 0)) {
        for (const { entry } of batch) coveredDexScreenerIds.add(entry.asset.id);
      }
      // A 429/Cloudflare-1015 refusal throttles the shared egress IP; issuing the
      // remaining batches this slot would only collect the same refusal. They stay
      // deferred and the recorded class keeps the slot degraded.
      if (rows.some((row) => !row.success && row.errorClass === "rate-limited")) {
        summary.errorClasses.push("rate-limited");
        break;
      }
    }
  } catch (error) {
    rethrowIfAborted(error, params.signal);
    if (timeout.isTimedOut()) {
      summary.timedOut = true;
      summary.errorClasses.push("timeout");
    } else if (
      observations.length > 0 ||
      addressObservations.length > 0 ||
      shortLived.observations.length > 0 ||
      (shortLived.jupiterChecks?.length ?? 0) > 0 ||
      address.targets.length > 0
    ) {
      // Completed sibling lanes or earlier batches produced evidence; isolate
      // the DexScreener failure so we persist completed work rather than dropping it.
      summary.errorClasses.push(errorClassFor(error));
    } else {
      throw error;
    }
  } finally { timeout.dispose(); }
  throwIfAborted(params.signal);
  summary.resolved = observations.length;
  summary.deferredBatches = Math.max(0, plan.allBatchCount - summary.attemptedBatches);
  summary.missingQuotes = Math.max(0, plan.cohort.length - summary.unsupportedAssets - observations.length);
  summary.hintedResolved = observations.filter((observation) => plan.hintedIds.has(observation.id)).length;
  summary.errorClasses = [...new Set(summary.errorClasses)];
  await recordProviderOutcomeSafe({ db: params.db, circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES_REFRESH,
    attempted: summary.attemptedBatches, successful: successfulBatches });
  const stageableObservations = filterStageablePriceObservations(
    [...addressObservations, ...shortLived.observations, ...observations.map(toV1PriceObservation)],
    params.syncStartSec,
  );
  const written = await setCacheIfNewer(params.db, DEX_REFRESH_CACHE_KEY, JSON.stringify({
    jupiterChecks: shortLived.jupiterChecks,
    observations: stageableObservations,
    targets: [...plan.targetsById.values()],
    // Hints outlive the slots that produced them but never a delisting.
    addressTargets: [...addressTargets.values()].filter((target) => previousAssetsById.has(target.id)),
    cursor: nextDexRefreshCursor(plan, summary.attemptedBatches),
  } satisfies RefreshState), params.syncStartSec, params.signal);
  summary.cacheWritten = written.written;
  summary.addressRefresh = address.summary;
  const coveredAddressIds = new Set<string>(addressLaneOk && address.summary.enabled && !address.summary.circuitOpen ? address.coveredIds : []);
  const coveredContractIds = new Set<string>();
  const coveredJupiterIds = new Set<string>();
  for (const obs of stageableObservations) {
    if (obs.source === "coingecko-onchain-address") coveredAddressIds.add(obs.id);
    else if (obs.source === "defillama-contract") coveredContractIds.add(obs.id);
    else if (obs.source === "jupiter") coveredJupiterIds.add(obs.id);
  }
  if (
    shortLivedLaneOk &&
    dlCoinsAllowed &&
    !shortLived.contractRefresh.timedOut &&
    shortLived.contractRefresh.failedPasses.length === 0 &&
    shortLived.contractRefresh.cohortSize > 0
  ) {
    for (const id of contractCohortIds) coveredContractIds.add(id);
  }
  if (
    shortLivedLaneOk &&
    jupiterAllowed &&
    !shortLived.jupiterRefresh.timedOut &&
    shortLived.jupiterRefresh.failedPasses.length === 0 &&
    shortLived.jupiterRefresh.cohortSize > 0 &&
    jupiterCohortIds.size > 0
  ) {
    const jupiterClean = shortLived.jupiterRefresh.resolved > 0 ||
      (await getCircuitRecord(params.db, CIRCUIT_SOURCE.JUPITER_PRICES)).consecutiveFailures === 0;
    if (jupiterClean) {
      for (const id of jupiterCohortIds) coveredJupiterIds.add(id);
    }
  }
  summary.sharedRefreshReceipts = {
    observations: stageableObservations,
    ...(coveredAddressIds.size > 0 ? { coveredAddressIds } : {}),
    ...(coveredContractIds.size > 0 ? { coveredContractIds } : {}),
    ...(coveredJupiterIds.size > 0 ? { coveredJupiterIds } : {}),
    ...(coveredDexScreenerIds.size > 0 ? { coveredDexScreenerIds } : {}),
  };
  return summary;
}
