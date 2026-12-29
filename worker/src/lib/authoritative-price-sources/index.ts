import type { ChainRpcConfig } from "../chain-registry";
import { logWorkerEventArgs } from "../structured-log";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { PeggedAsset } from "../pegged-asset";
import { rethrowIfAborted } from "../abort";
import { recordOutcomeSafe, shouldAttemptFetch } from "../circuit-breaker";
import { CIRCUIT_SOURCE } from "../constants";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import { ACTIVE_PRICE_COVERAGE_ALERT_GENERATIONS } from "../stablecoin-publication-coverage";
import {
  appendPricingAssetAttempts,
  createPricingAssetAttempt,
  errorClassFor,
  type PricingAssetAttemptRecord,
} from "../pricing-provider-diagnostics";
import {
  buildPriceValidationContext,
  type PriceValidationReferences,
} from "../price-validation";
import { validatePrimaryPriceCandidate } from "../price-publish-policy";
import { validateCompositePricingSourceFreshness } from "../pricing-source-freshness";
import { susdSolayerNavProvider } from "./susd-solayer";
import { usdafUniswapV4Provider } from "./usdaf-uniswap-v4";
import { usduFinanceCurvePoolProvider } from "./usdu-finance-curve-pool";
import { usduUniswapV3Provider } from "./usdu-uniswap-v3";
import { hollarHydrationStableswapProvider } from "./hollar-hydration-stableswap";
import { a7a5UniswapV2Provider } from "./a7a5-uniswap-v2";
import { moveusdOrcaProvider } from "./moveusd-orca";
import { swanusdCurvePoolProvider } from "./swanusd-curve-pool";
import { stbtCurvePoolProvider } from "./stbt-curve-pool";
import { mentoFpmmProvider } from "./mento-fpmm";
import { mentoBrokerProvider } from "./mento-broker";
import { aidUsdcRedeemerProvider } from "./aid-usdc-redeemer";
import { capCusdProvider } from "./cap-cusd";
import { deuroEurcBridgeProvider } from "./deuro-eurc-bridge";
import {
  erc4626NavProvider,
  prefetchVaultNavRatesBatch,
  previewRedeemProvider,
} from "./erc4626-nav";
import { m0ExtensionProvider } from "./m0-extension";
import { nusdSynapsePoolProvider } from "./nusd-synapse-pool";
import {
  CACHED_VAULT_RATE_SOURCE,
  MAX_AUTHORITATIVE_ASSET_ATTEMPTS,
  VAULT_RATE_LEDGER_UNREADABLE,
} from "./constants";
import { isContractNavOnlyPrice, isContractNavSource } from "./route-capabilities";
import {
  type CurrentPriceOverride,
  type HistoricalPriceContext,
  type HistoricalPriceResolution,
  type LivePriceContext,
  type LivePriceReferenceContext,
  type PriceSourceProvider,
  getRegistryLivePriceDiagnosticTarget,
  isFreshVaultRateTombstone,
  isValidatedLivePriceNoQuote,
  projectPriceDerivation,
} from "./helpers";
import { idleCdoTrancheProvider } from "./idle-cdo-tranche";
import { inheritedTrackedPriceProvider } from "./inherited-tracked";
import { iusdInfinifiProvider } from "./infinifi-iusd";
import { readVaultRateCache, writeVaultRateCache } from "./rate-cache";
import { kavaUsdxPricefeedProvider } from "./kava-pricefeed";
import { lorenzoUnitNavProvider } from "./lorenzo-nav";
import { protocolParProvider } from "./protocol-par";

export type {
  CurrentPriceOverride,
  HistoricalPriceContext,
  HistoricalPricePoint,
  HistoricalPriceResolution,
  HistoricalSupplySnapshot,
} from "./helpers";
export { getFreshSingleSourceNavParentId, resolveVaultNavSupplyPrice } from "./erc4626-nav";
export { projectPriceDerivation } from "./helpers";

const AUTHORITATIVE_PRICE_PROVIDERS: PriceSourceProvider[] = [
  aidUsdcRedeemerProvider,
  capCusdProvider,
  deuroEurcBridgeProvider,
  iusdInfinifiProvider,
  m0ExtensionProvider,
  nusdSynapsePoolProvider,
  inheritedTrackedPriceProvider,
  mentoBrokerProvider,
  protocolParProvider,
  swanusdCurvePoolProvider,
  stbtCurvePoolProvider,
  usduFinanceCurvePoolProvider,
  moveusdOrcaProvider,
  susdSolayerNavProvider,
  usdafUniswapV4Provider,
  usduUniswapV3Provider,
  hollarHydrationStableswapProvider,
  a7a5UniswapV2Provider,
  mentoFpmmProvider,
  kavaUsdxPricefeedProvider,
  erc4626NavProvider,
  previewRedeemProvider,
  idleCdoTrancheProvider,
  lorenzoUnitNavProvider,
];

/** False once a coin's protocol route is retired. */
export function hasAuthoritativePriceRoute(stablecoinId: string): boolean {
  return AUTHORITATIVE_PRICE_PROVIDERS.some((provider) => provider.matches(stablecoinId));
}

export function usesVaultRateLedger(stablecoinId: string): boolean {
  return AUTHORITATIVE_PRICE_PROVIDERS.some((provider) => provider.supportsCachedVaultRate && provider.matches(stablecoinId));
}

export const AUTHORITATIVE_LIVE_OVERRIDE_BUDGET_MS = 10_000;
export const AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS = 2_500;

/**
 * Candidate lanes inside the shared wall-clock budget. This matches the
 * `sync-stablecoins` scheduler connection declaration
 * (`maxConnections: 4` in `shared/lib/cron-jobs.ts`): the authoritative stage is
 * the only fetch phase in flight while it runs, so the trigger-wide outbound
 * budget stays at its declared peak instead of the stage serializing every
 * candidate and spending the whole deadline on one slow chain route.
 */
export const AUTHORITATIVE_LIVE_OVERRIDE_MAX_CONCURRENCY = 4;

/** Bounded per-adapter timing so production can attribute the shared budget. */
export interface AuthoritativeLivePriceAdapterStats {
  attempted: number;
  resolved: number;
  empty: number;
  failed: number;
  skippedCircuitOpen: number;
  skippedBudget: number;
  durationMs: number;
  maxDurationMs: number;
}

export interface DisplacedMarketComparison {
  assetId: string;
  symbol: string;
  overrideSource: string;
  overridePrice: number;
  marketSource: string;
  marketPrice: number;
  marketObservedAt: number | null;
  divergenceBps: number | null;
}

export interface AuthoritativeLivePriceOverrideStats {
  budgetMs: number;
  candidateCount: number;
  attemptedCount: number;
  successCount: number;
  failedCount: number;
  emptyCount: number;
  skippedCircuitOpen: number;
  skippedBudget: number;
  cachedRateFallbacks: number;
  timedOut: boolean;
  assetAttempts: PricingAssetAttemptRecord[];
  perAdapter?: Record<string, AuthoritativeLivePriceAdapterStats>;
  /** Vault asset IDs whose live read rejected a zero/out-of-bounds rate; blocks generic price_cache replay. */
  rejectedVaultRateIds?: string[];
  /** Blocks replay for vault routes even when a candidate was skipped before its rate read. */
  vaultRateLedgerReason?: typeof VAULT_RATE_LEDGER_UNREADABLE;
  /** Displaced observed market quotes captured as non-voting comparison telemetry on NAV vaults. */
  displacedMarketComparisons?: DisplacedMarketComparison[];
}

type LivePriceProvider = PriceSourceProvider & {
  fetchLivePrice: NonNullable<PriceSourceProvider["fetchLivePrice"]>;
};

export interface AuthoritativeLivePriceCandidate {
  asset: PeggedAsset;
  provider: LivePriceProvider;
  originalIndex: number;
  previousMissingGenerations: number;
  alertEligibleMissing: boolean;
}

function getProviderLivePriority(provider: PriceSourceProvider): number {
  const priority = provider.livePriority;
  return typeof priority === "number" && Number.isFinite(priority) ? priority : 10;
}

function hasUsableLivePrice(asset: PeggedAsset): boolean {
  if (isContractNavOnlyPrice(asset.id) && !isContractNavSource(asset.priceSource)) {
    return false;
  }
  return hasPublishableCurrentPrice(asset);
}

function getProviderLiveTimeoutMs(provider: PriceSourceProvider): number {
  const timeoutMs = provider.liveTimeoutMs;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS;
}

/** Lane count stays inside the `sync-stablecoins` connection declaration and the candidate count. */
function resolveLiveCandidateConcurrency(requested: number | undefined, candidateCount: number): number {
  const configured =
    typeof requested === "number" && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : AUTHORITATIVE_LIVE_OVERRIDE_MAX_CONCURRENCY;
  return Math.max(1, Math.min(configured, Math.max(1, candidateCount)));
}

function shouldRecordLiveCircuitFailure(provider: PriceSourceProvider, asset: PeggedAsset): boolean {
  return !provider.recordLiveCircuitFailuresOnlyWhenMissing || !hasUsableLivePrice(asset);
}

export function prioritizeAuthoritativeLivePriceCandidates<T extends AuthoritativeLivePriceCandidate>(
  candidates: readonly T[],
): T[] {
  const interleaveProviders = (partition: readonly T[]): T[] => {
    const grouped = new Map<LivePriceProvider, T[]>();
    for (const candidate of partition) {
      const group = grouped.get(candidate.provider) ?? [];
      group.push(candidate);
      grouped.set(candidate.provider, group);
    }

    const groups = [...grouped.entries()]
      .map(([provider, entries]) => ({
        provider,
        entries: [...entries].sort((a, b) => a.originalIndex - b.originalIndex),
      }))
      .sort((a, b) => {
        const priorityDelta = getProviderLivePriority(a.provider) - getProviderLivePriority(b.provider);
        if (priorityDelta !== 0) return priorityDelta;
        return (a.entries[0]?.originalIndex ?? 0) - (b.entries[0]?.originalIndex ?? 0);
      });

    const prioritized: T[] = [];
    for (let tierStart = 0; tierStart < groups.length;) {
      const firstTierGroup = groups[tierStart];
      if (!firstTierGroup) break;
      const tierPriority = getProviderLivePriority(firstTierGroup.provider);
      let tierEnd = tierStart + 1;
      while (tierEnd < groups.length) {
        const nextGroup = groups[tierEnd];
        if (!nextGroup || getProviderLivePriority(nextGroup.provider) !== tierPriority) break;
        tierEnd += 1;
      }

      const tierGroups = groups.slice(tierStart, tierEnd);
      for (let round = 0; ; round += 1) {
        let added = false;
        for (const group of tierGroups) {
          const candidate = group.entries[round];
          if (!candidate) continue;
          prioritized.push(candidate);
          added = true;
        }
        if (!added) break;
      }
      tierStart = tierEnd;
    }
    return prioritized;
  };

  const circuitBacked = candidates.filter((candidate) => Boolean(candidate.provider.liveCircuitSource));
  const ordinary = candidates.filter((candidate) => !candidate.provider.liveCircuitSource);
  const alertEligibleMissing = (partition: readonly T[]) => partition.filter((candidate) =>
    !hasUsableLivePrice(candidate.asset) && candidate.alertEligibleMissing === true
  );
  const missing = (partition: readonly T[]) => partition.filter((candidate) =>
    !hasUsableLivePrice(candidate.asset) && candidate.alertEligibleMissing !== true
  );
  const priced = (partition: readonly T[]) => partition.filter((candidate) => hasUsableLivePrice(candidate.asset));
  return [
    ...interleaveProviders(alertEligibleMissing(circuitBacked)),
    ...interleaveProviders(alertEligibleMissing(ordinary)),
    ...interleaveProviders(missing(circuitBacked)),
    ...interleaveProviders(missing(ordinary)),
    ...interleaveProviders(priced(circuitBacked)),
    ...interleaveProviders(priced(ordinary)),
  ];
}

export function createAuthoritativeLivePriceOverrideStats(
  budgetMs = AUTHORITATIVE_LIVE_OVERRIDE_BUDGET_MS,
): AuthoritativeLivePriceOverrideStats {
  return {
    budgetMs,
    candidateCount: 0,
    attemptedCount: 0,
    successCount: 0,
    failedCount: 0,
    emptyCount: 0,
    skippedCircuitOpen: 0,
    skippedBudget: 0,
    cachedRateFallbacks: 0,
    timedOut: false,
    assetAttempts: [],
    perAdapter: {},
  };
}

export interface AuthoritativeLivePriceOverrideOptions extends Pick<LivePriceReferenceContext, "previousAssetsById" | "priceCache"> {
  chainRpcs?: Map<string, ChainRpcConfig>;
  db?: D1Database;
  wallClockBudgetMs?: number;
  stats?: AuthoritativeLivePriceOverrideStats;
  localRepairOnly?: boolean;
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  /** Candidate lanes inside the shared budget; defaults to the job connection declaration. */
  maxConcurrency?: number;
}

function applyOverrideToLiveContext(context: LivePriceContext, assetId: string, override: CurrentPriceOverride): void {
  const asset = context.assetsById.get(assetId);
  // Nominal par is not an observation and precedence is decided later by the
  // sync, so it never becomes a same-run parent price for child routes.
  if (!asset || override.observedAtMode === "nominal_reference") return;
  if (typeof override.price !== "number" || !Number.isFinite(override.price) || override.price <= 0) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const observedAt = override.observedAt ?? nowSec;
  const observedAtMode = override.observedAtMode ?? "local_fetch";
  const freshness = validateCompositePricingSourceFreshness({
    source: override.source,
    observedAt,
    observedAtMode,
    nowSec,
    requireObservedAt: true,
  });
  if (!freshness.accepted) return;
  const decision = validatePrimaryPriceCandidate({
    price: override.price,
    source: override.source,
    confidence: override.confidence,
    agreeSources: [override.source],
    validationContext: buildPriceValidationContext({
      stablecoinId: asset.id,
      pegType: asset.pegType,
      navToken: asset.navToken,
      commodityOunces: asset.commodityOunces,
    }),
    validationReferences: context.validationReferences,
  });
  if (!decision.accepted) return;
  asset.price = override.price;
  asset.priceSource = override.source;
  asset.priceSelectedSource = override.source;
  asset.priceConfidence = override.confidence;
  asset.priceObservedAt = observedAt;
  asset.priceObservedAtMode = observedAtMode;
  asset.priceUpdatedAt = observedAt;
  asset.priceSyncedAt = nowSec;
  asset.agreeSources = [override.source];
  asset.consensusSources = [override.source];
  const priceDerivation = projectPriceDerivation(override.metadata);
  if (priceDerivation) asset.priceDerivation = priceDerivation;
  else delete asset.priceDerivation;
}

function readLastUntrustedParent(context: LivePriceContext): { parentId: string; reason: string } | null {
  return context.lastUntrustedParent ?? null;
}

async function shouldAttemptLiveFetch(
  db: D1Database,
  source: string,
  circuitAttempts: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const memoized = circuitAttempts.get(source);
  if (memoized) return memoized;
  const read = shouldAttemptFetch(db, source);
  circuitAttempts.set(source, read);
  return read;
}

export async function fetchAuthoritativeLivePriceOverrides(
  assets: PeggedAsset[],
  signal?: AbortSignal,
  validationReferences?: PriceValidationReferences,
  options?: AuthoritativeLivePriceOverrideOptions,
): Promise<Map<string, CurrentPriceOverride>> {
  const results = new Map<string, CurrentPriceOverride>();
  const liveContext: LivePriceReferenceContext = {
    chainRpcs: options?.chainRpcs,
    assetsById: new Map(assets.map((asset) => [asset.id, { ...asset }])),
    validationReferences,
    previousAssetsById: options?.previousAssetsById,
    priceCache: options?.priceCache,
    vaultRateCache: options?.db
      ? await readVaultRateCache(options.db, Math.floor(Date.now() / 1000))
      : undefined,
    vaultRateWrites: new Map(),
  };
  const candidates = assets
    .filter((asset) => WORKER_ACTIVE_IDS.has(asset.id))
    .map((asset, originalIndex) => {
      const previousMissingGenerations = options?.previousMissingGenerationsById?.get(asset.id) ?? 0;
      const alertEligibleMissing =
        !hasUsableLivePrice(asset) &&
        previousMissingGenerations + 1 >= ACTIVE_PRICE_COVERAGE_ALERT_GENERATIONS;
      return {
        asset,
        originalIndex,
        previousMissingGenerations,
        alertEligibleMissing,
        provider: AUTHORITATIVE_PRICE_PROVIDERS.find((candidate) => candidate.matches(asset.id)),
      };
    })
    .filter(
      (entry): entry is AuthoritativeLivePriceCandidate =>
        typeof entry.provider?.fetchLivePrice === "function" &&
        !(entry.provider.liveMissingOnly && hasUsableLivePrice(entry.asset) &&
          !(entry.provider === mentoBrokerProvider && protocolParProvider.matches(entry.asset.id))) &&
        (!options?.localRepairOnly || entry.provider.supportsLocalRepair === true),
    );
  const prioritizedCandidates = prioritizeAuthoritativeLivePriceCandidates(candidates);
  const budgetMs = options?.wallClockBudgetMs ?? AUTHORITATIVE_LIVE_OVERRIDE_BUDGET_MS;
  const stats = options?.stats;
  if (stats) {
    stats.budgetMs = budgetMs;
    stats.candidateCount += prioritizedCandidates.length;
  }
  const stageStartedAtMs = Date.now();
  const budgetSignal = budgetMs > 0 ? AbortSignal.timeout(budgetMs) : undefined;
  const liveSignal = signal && budgetSignal ? AbortSignal.any([signal, budgetSignal]) : (budgetSignal ?? signal);
  const circuitAttempts = new Map<string, Promise<boolean>>();
  const circuitOutcomes = new Map<string, boolean>();
  // A shared provider is available if any live target succeeds. Asset failures
  // remain diagnostic failures, but must not close the gate on later targets.
  const recordLiveOutcome = (source: string, success: boolean): void => {
    circuitOutcomes.set(source, circuitOutcomes.get(source) === true || success);
  };

  // Attempts are staged per candidate and flushed in dispatch order after the
  // pass, so parallel lanes cannot scramble the ledger the way completion order would.
  const attemptRecordsByCandidate = stats
    ? prioritizedCandidates.map(() => [] as PricingAssetAttemptRecord[])
    : null;

  const recordAttempt = (
    candidateIndex: number,
    asset: PeggedAsset,
    provider: LivePriceProvider,
    input: Omit<
      Parameters<typeof createPricingAssetAttempt>[0],
      "assetId" | "adapter" | "source" | "chain" | "target" | "replaySafe"
    > & {
      source?: string;
    },
  ): void => {
    const staged = attemptRecordsByCandidate?.[candidateIndex];
    if (!staged) return;
    const target = getRegistryLivePriceDiagnosticTarget(asset.id);
    staged.push(
      createPricingAssetAttempt({
        assetId: asset.id,
        adapter: provider.source,
        source: input.source ?? provider.source,
        ...(target ?? {}),
        ...input,
      }),
    );
  };

  const flushAttemptRecords = (): void => {
    if (!stats || !attemptRecordsByCandidate) return;
    appendPricingAssetAttempts(stats.assetAttempts, attemptRecordsByCandidate.flat(), MAX_AUTHORITATIVE_ASSET_ATTEMPTS);
  };

  const adapterStats = stats ? (stats.perAdapter ?? (stats.perAdapter = {})) : null;
  const recordAdapterStat = (
    source: string,
    update: {
      outcome?: "resolved" | "empty" | "failed";
      skippedCircuitOpen?: number;
      skippedBudget?: number;
      durationMs?: number;
    },
  ): void => {
    if (!adapterStats) return;
    const bucket = adapterStats[source] ?? (adapterStats[source] = {
      attempted: 0,
      resolved: 0,
      empty: 0,
      failed: 0,
      skippedCircuitOpen: 0,
      skippedBudget: 0,
      durationMs: 0,
      maxDurationMs: 0,
    });
    if (update.outcome) {
      bucket.attempted += 1;
      bucket[update.outcome] += 1;
    }
    if (update.skippedCircuitOpen) bucket.skippedCircuitOpen += update.skippedCircuitOpen;
    if (update.skippedBudget) bucket.skippedBudget += update.skippedBudget;
    if (update.durationMs != null) {
      bucket.durationMs += update.durationMs;
      bucket.maxDurationMs = Math.max(bucket.maxDurationMs, update.durationMs);
    }
  };

  const recordSkippedBudget = (skippedIndices: readonly number[]): void => {
    if (skippedIndices.length === 0) return;
    const candidateAt = Math.floor(Date.now() / 1000);
    for (const index of skippedIndices) {
      const candidate = prioritizedCandidates[index];
      recordAttempt(index, candidate.asset, candidate.provider, {
        state: "skipped",
        skipReason: "budget",
        rejectionClass: "timeout",
        candidateAt,
      });
      recordAdapterStat(candidate.provider.source, { skippedBudget: 1 });
    }
  };

  const recordRejectedVaultRateId = (assetId: string): void => {
    if (!stats) return;
    const rejectedIds = stats.rejectedVaultRateIds ?? (stats.rejectedVaultRateIds = []);
    if (!rejectedIds.includes(assetId)) rejectedIds.push(assetId);
  };

  let budgetExhaustedLogged = false;
  const logBudgetExhaustedOnce = (): void => {
    if (budgetExhaustedLogged) return;
    budgetExhaustedLogged = true;
    logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] live override budget exhausted after ${budgetMs}ms`);
  };

  const runCandidate = async (index: number): Promise<void> => {
    const { asset, provider } = prioritizedCandidates[index];
    const candidateAt = Math.floor(Date.now() / 1000);
    const circuitSource = provider.liveCircuitSource;
    let liveAllowed = true;
    if (circuitSource && options?.db) {
      liveAllowed = await shouldAttemptLiveFetch(options.db, circuitSource, circuitAttempts);
      if (!liveAllowed && !provider.supportsCachedVaultRate) {
        if (stats) stats.skippedCircuitOpen += 1;
        recordAdapterStat(provider.source, { skippedCircuitOpen: 1 });
        recordAttempt(index, asset, provider, {
          state: "skipped",
          skipReason: "circuit-open",
          rejectionClass: "blocked",
          candidateAt,
        });
        return;
      }
    }
    if (stats) stats.attemptedCount += 1;
    const startedAtMs = Date.now();

    const providerTimeoutMs = getProviderLiveTimeoutMs(provider);
    const usesCandidateTimeout = providerTimeoutMs > 0 && (budgetMs <= 0 || providerTimeoutMs < budgetMs);
    const candidateTimeout = usesCandidateTimeout
      ? createTimeoutSignal({
          timeoutMs: providerTimeoutMs,
          timeoutReason: "authoritative live price candidate timed out",
          parentSignal: liveSignal,
        })
      : null;
    const candidateSignal = candidateTimeout?.signal ?? liveSignal;

    // Per-candidate diagnostic slots stay candidate-local so parallel lanes
    // cannot overwrite each other's rejection reason back into the ledger.
    const candidateContext: LivePriceContext = {
      ...liveContext,
      lastUntrustedParent: null,
      lastRejectionReason: null,
      vaultRateLiveRejected: false,
      vaultRateCacheOnly: !liveAllowed,
    };
    let outcome: "resolved" | "empty" | "failed" = "failed";
    try {
      const liveResult = await provider.fetchLivePrice(asset, candidateContext, candidateSignal);
      const override = isValidatedLivePriceNoQuote(liveResult) ? null : liveResult;
      if (override) {
        outcome = "resolved";
        results.set(asset.id, override);
        applyOverrideToLiveContext(liveContext, asset.id, override);
        if (stats) {
          stats.successCount += 1;
          if (override.source === CACHED_VAULT_RATE_SOURCE) stats.cachedRateFallbacks += 1;
        }
        recordAttempt(index, asset, provider, {
          state: "attempted",
          result: "resolved",
          source: override.source,
          candidateAt,
          observedAt: override.observedAt,
        });
        if (liveAllowed && circuitSource && options?.db) {
          if (override.source !== CACHED_VAULT_RATE_SOURCE) {
            recordLiveOutcome(circuitSource, true);
          } else if (budgetSignal?.aborted || !candidateTimeout?.isTimedOut()) {
            recordLiveOutcome(circuitSource, false);
          }
        }
      } else {
        outcome = "empty";
        if (stats) stats.emptyCount += 1;
        const untrustedParent = readLastUntrustedParent(candidateContext);
        if (candidateContext.lastRejectionReason === "vault-rate-rejected") {
          recordRejectedVaultRateId(asset.id);
        }
        recordAttempt(index, asset, provider, {
          state: "attempted",
          result: "empty",
          rejectionClass: untrustedParent
            ? `untrusted-parent:${untrustedParent.parentId}:${untrustedParent.reason}`
            : candidateContext.lastRejectionReason ?? "missing-quote",
          candidateAt,
        });
        // The RPC answered; only D1 withheld its rate, so the outage must not count against the RPC circuit.
        const explicitCircuitOutcome = isValidatedLivePriceNoQuote(liveResult)
          ? liveResult.circuitOutcome
          : candidateContext.lastRejectionReason === VAULT_RATE_LEDGER_UNREADABLE ? "success" : null;
        if (liveAllowed && circuitSource && options?.db && explicitCircuitOutcome === "success") {
          recordLiveOutcome(circuitSource, true);
        } else if (
          liveAllowed &&
          circuitSource &&
          options?.db &&
          provider.recordNullLiveResultAsCircuitFailure &&
          shouldRecordLiveCircuitFailure(provider, asset)
        ) {
          recordLiveOutcome(circuitSource, false);
        }
      }
    } catch (error) {
      rethrowIfAborted(error, signal);
      if (candidateContext.lastRejectionReason === "vault-rate-rejected") {
        recordRejectedVaultRateId(asset.id);
      }
      if (budgetSignal?.aborted && !signal?.aborted) {
        if (stats) {
          stats.timedOut = true;
          stats.failedCount += 1;
        }
        recordAttempt(index, asset, provider, {
          state: "attempted",
          result: "failed",
          rejectionClass: "timeout",
          candidateAt,
        });
        if (circuitSource && options?.db && shouldRecordLiveCircuitFailure(provider, asset)) {
          recordLiveOutcome(circuitSource, false);
        }
        logBudgetExhaustedOnce();
        return;
      }
      if (candidateTimeout?.isTimedOut() && !signal?.aborted) {
        if (stats) stats.failedCount += 1;
        recordAttempt(index, asset, provider, {
          state: "attempted",
          result: "failed",
          rejectionClass: "timeout",
          candidateAt,
        });
        logWorkerEventArgs("lib", "warn",
          `[authoritative-price-sources] ${asset.id} live override exceeded ${providerTimeoutMs}ms candidate budget`,
        );
        return;
      }
      if (stats) stats.failedCount += 1;
      recordAttempt(index, asset, provider, {
        state: "attempted",
        result: "failed",
        rejectionClass: errorClassFor(error),
        candidateAt,
      });
      if (circuitSource && options?.db && shouldRecordLiveCircuitFailure(provider, asset)) {
        recordLiveOutcome(circuitSource, false);
      }
      logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] ${asset.id} live override failed:`, error);
    } finally {
      candidateTimeout?.dispose();
      recordAdapterStat(provider.source, { outcome, durationMs: Date.now() - startedAtMs });
    }
  };

  // Same-run parent dependencies: a child that prices from a tracked parent row
  // must not read that row before the parent's own attempt has settled, or a
  // rescue chain such as musd-metamask -> m-m0 -> wm-m0/usdn-noble loses its
  // parent price. Blocked children stay queued while every ready candidate keeps
  // a lane busy.
  const candidateIndexByAssetId = new Map(prioritizedCandidates.map((candidate, index) => [candidate.asset.id, index]));
  const parentIndexByCandidateIndex = new Map<number, number>();
  for (const [index, candidate] of prioritizedCandidates.entries()) {
    const parentAssetId = candidate.provider.liveParentByAssetId?.[candidate.asset.id];
    if (!parentAssetId) continue;
    const parentIndex = candidateIndexByAssetId.get(parentAssetId);
    if (parentIndex != null && parentIndex !== index) parentIndexByCandidateIndex.set(index, parentIndex);
  }

  // Primary Multicall3 vault batching: prefetch vault share rates in grouped
  // per-(chain, rpcUrls) aggregates with atomic block-age validation; omitted
  // or failed vaults seamlessly fall back to single-call reads in runCandidate.
  if (!options?.localRepairOnly && !liveSignal?.aborted) {
    const batchedVaultIds = prioritizedCandidates
      .filter(({ provider }) => provider === erc4626NavProvider || provider === previewRedeemProvider)
      .map(({ asset }) => asset.id);
    if (batchedVaultIds.length > 0) {
      const protocolRedeemAllowed = options?.db
        ? await shouldAttemptLiveFetch(options.db, CIRCUIT_SOURCE.PROTOCOL_REDEEM, circuitAttempts)
        : true;
      if (protocolRedeemAllowed) {
        liveContext.prefetchedVaultRates = await prefetchVaultNavRatesBatch({
          stablecoinIds: batchedVaultIds,
          stageDeadlineMs: budgetMs > 0 ? stageStartedAtMs + budgetMs : Infinity,
          chainRpcs: options?.chainRpcs,
          signal: liveSignal,
        });
        // Persist and fence prefetched zero/out-of-bounds rejections BEFORE any
        // parent-trust or stage-budget skips can bypass candidate execution.
        for (const [assetId, prefetched] of liveContext.prefetchedVaultRates) {
          if (prefetched.status !== "rejected") continue;
          liveContext.vaultRateWrites?.set(assetId, { rate: 0, observedAt: prefetched.observedAt });
          recordRejectedVaultRateId(assetId);
        }
      }
    }
  }

  // Bounded lanes: each lane pulls the lowest-priority-order candidate that is
  // ready, so the documented dispatch order (alert-eligible missing, then the
  // rest of the missing cohort, then priced refresh candidates) and the
  // per-candidate deadlines are unchanged while one slow chain route can no
  // longer serialize ahead of every cheap local/cache-backed repair.
  const concurrency = resolveLiveCandidateConcurrency(options?.maxConcurrency, prioritizedCandidates.length);
  const dispatched = prioritizedCandidates.map(() => false);
  const settled = prioritizedCandidates.map(() => false);
  let inFlightCount = 0;
  let laneWaiters: Array<() => void> = [];
  const wakeWaitingLanes = (): void => {
    const pending = laneWaiters;
    laneWaiters = [];
    for (const wake of pending) wake();
  };
  const waitForParentSettlement = (): Promise<void> => new Promise<void>((resolve) => {
    laneWaiters.push(resolve);
  });
  liveSignal?.addEventListener("abort", wakeWaitingLanes, { once: true });
  const takeNextReadyIndex = (): number | null => {
    for (let index = 0; index < prioritizedCandidates.length; index += 1) {
      if (dispatched[index]) continue;
      const parentIndex = parentIndexByCandidateIndex.get(index);
      if (parentIndex != null && !settled[parentIndex]) continue;
      return index;
    }
    return null;
  };
  const hasUndispatched = (): boolean => dispatched.some((done) => !done);
  const undispatchedIndices = (): number[] =>
    prioritizedCandidates.map((_candidate, index) => index).filter((index) => !dispatched[index]);
  let outerAbort: unknown = null;
  const runLane = async (): Promise<void> => {
    while (!liveSignal?.aborted && outerAbort === null) {
      const index = takeNextReadyIndex();
      if (index === null) {
        // Keep idle lanes alive while parent candidates are still in flight so
        // concurrency does not collapse (4 -> 1) when children wait on parents.
        if (inFlightCount > 0 && hasUndispatched()) {
          await waitForParentSettlement();
          continue;
        }
        return;
      }
      dispatched[index] = true;
      inFlightCount += 1;
      try {
        await runCandidate(index);
      } catch (error) {
        // Only the caller's own abort escapes a candidate handler: stop this lane
        // and rethrow after the remaining lanes drain.
        outerAbort ??= error;
        return;
      } finally {
        settled[index] = true;
        inFlightCount -= 1;
        wakeWaitingLanes();
      }
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, prioritizedCandidates.length) }, () => runLane()),
    );
  } finally {
    liveSignal?.removeEventListener("abort", wakeWaitingLanes);
  }

  const skippedIndices = undispatchedIndices();
  if (outerAbort === null && !signal?.aborted && skippedIndices.length > 0) {
    if (budgetSignal?.aborted) {
      if (stats) {
        stats.timedOut = true;
        stats.skippedBudget += skippedIndices.length;
      }
      recordSkippedBudget(skippedIndices);
    } else {
      // Unreachable with an acyclic provider registry: never relabel an
      // unsatisfiable parent chain as a budget skip.
      logWorkerEventArgs(
        "lib",
        "warn",
        `[authoritative-price-sources] ${skippedIndices.length} live override candidates left undispatched without a budget abort`,
      );
    }
  }

  // Fence generic price_cache replay for any candidate still carrying an
  // uncleared fresh tombstone (e.g., skipped by parent-trust or stage budget).
  if (stats && liveContext.vaultRateCache !== undefined) {
    const tombstoneNowSec = Math.floor(Date.now() / 1000);
    for (const { asset, provider } of prioritizedCandidates) {
      if (!provider.supportsCachedVaultRate || results.has(asset.id)) continue;
      if (liveContext.vaultRateCache === null) {
        stats.vaultRateLedgerReason = VAULT_RATE_LEDGER_UNREADABLE;
        continue;
      }
      const written = liveContext.vaultRateWrites?.get(asset.id);
      if (written) {
        if (written.rate === 0) recordRejectedVaultRateId(asset.id);
        continue;
      }
      if (isFreshVaultRateTombstone(liveContext.vaultRateCache.get(asset.id), tombstoneNowSec)) {
        recordRejectedVaultRateId(asset.id);
      }
    }
  }

  // Flush once every lane has settled so the ledger keeps dispatch order and
  // carries the budget skips recorded above.
  flushAttemptRecords();

  if (outerAbort !== null) throw outerAbort;

  if (options?.db) {
    for (const [source, success] of circuitOutcomes) {
      await recordOutcomeSafe(options.db, source, success);
    }
  }

  if (options?.db && liveContext.vaultRateWrites && liveContext.vaultRateWrites.size > 0) {
    await writeVaultRateCache(options.db, liveContext.vaultRateWrites, Math.floor(Date.now() / 1000));
  }

  return results;
}

export async function fetchAuthoritativeHistoricalPriceSeries(
  meta: WorkerStablecoinMetaView,
  context: HistoricalPriceContext,
): Promise<HistoricalPriceResolution> {
  const provider = AUTHORITATIVE_PRICE_PROVIDERS.find(
    (candidate) => candidate.matches(meta.id) && (candidate.matchesHistoricalPrices?.(meta.id) ?? true),
  );
  if (!provider?.fetchHistoricalPrices) {
    return { matched: false, source: null, prices: null };
  }

  try {
    const prices = await provider.fetchHistoricalPrices(meta, context);
    return {
      matched: true,
      source: provider.source,
      prices,
    };
  } catch (error) {
    rethrowIfAborted(error, context.signal);
    logWorkerEventArgs("lib", "warn", `[authoritative-price-sources] ${meta.id} historical source failed:`, error);
    return {
      matched: true,
      source: provider.source,
      prices: null,
    };
  }
}
