import { createCronResult, type CronMetadataRecord } from "../../lib/cron-result";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { recordCronFailure, type CronProgressReporter, type CronResult } from "../../lib/cron-logger";
import { rethrowIfAborted, throwIfAborted, yieldToEventLoop } from "../../lib/abort";
import { boundedWindowWait } from "../../lib/d1-overload-retry";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { isCensusProviderSetSupersededByRegistry } from "@shared/lib/dex-deployment-coverage";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isScrollPublicObservationUnavailable } from "@shared/lib/chains/public-observation-cutoff";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../../lib/dex-liquidity";
import { loadPriceValidationReferences } from "../../lib/price-validation";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import type { DiscoveryCrawlTier, DiscoveryMeta, DiscoveryRunCheckpoint } from "./types";
import { DISCOVERY_TIERS, STAGED_POOL_FRESH_HOURS } from "./types";
import {
  DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC,
  parseProviderSet,
  resolveDexDeploymentAttemptFence,
  type DexDeploymentCensusRow,
} from "../dex-liquidity/deployment-census-coverage";
import {
  classifyStoredDexCensusState,
  isCurrentDexCensusStateComplete,
} from "../../lib/dex-census-state-machine";
import { buildSymbolLookups } from "../dex-liquidity/pool-helpers";
import { createIndependentTokenPriceMemo, flushIndependentTokenPriceMemo } from "../dex-liquidity/independent-pool-value";
import { createCgPoolValuer, isCgPoolRetirement } from "./coingecko-pool-value";
import { crawlCoin } from "./crawl-sources";
import type { CurveCensusRunCache } from "./crawl-curve-pools";
import { createSundaeSwapAdaUsdLoader } from "./crawl-sundaeswap-pools";
import {
  createDexScreenerDiscoveryRunState,
  finalizeDexScreenerDiscoveryRun,
} from "./crawl-dexscreener-pools";
import {
  cleanupStaging,
  incrementRunSeq,
  readDiscoveryCensusSummaries,
  readDiscoveryDeploymentOutcomes,
  readDiscoveryMeta,
  readDiscoveryRunCheckpoint,
  readDiscoveryTargetCursors,
  recordDiscoveryAttemptFence,
  updateDiscoveryMeta,
  upsertStagedPools,
  writeDiscoveryRunCheckpoint,
  type DiscoveryCensusSummary,
} from "./persistence";
import {
  advanceDiscoveryTargetCursor,
  DEX_DISCOVERY_PER_COIN_BUDGET_MS,
  discoveryTargetCursorKey,
  selectDiscoveryTargetWindow,
  estimateDiscoverySweepWindowCount,
} from "../../lib/dex-deployment-census-coverage";
import {
  buildFailedCrawlDeploymentOutcomes,
  buildStaticInaccessibleDeploymentOutcomes,
  upsertDexDeploymentOutcomes,
  withholdContradictedEmptyCensuses,
  type DexDeploymentOutcomeWriteDiagnostics,
} from "./deployment-outcomes";
import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEvent } from "../../lib/structured-log";
import { getDexDiscoveryProviders } from "@shared/lib/dex-deployment-coverage";
import { refreshStaleRegistryPools, type StalePoolRefreshSummary } from "./refresh-stale-pools";

export type EffectiveTier = DiscoveryCrawlTier | "skip";

interface LiquidityCoverageRow {
  stablecoin_id: string;
  pool_count: number | null;
  chain_count: number | null;
  has_supplemental_coverage?: number;
}

interface DiscoveryCoverage {
  poolCount: number;
  chainCount: number;
  hasSupplementalCoverage: boolean;
}

interface DiscoveryCandidate {
  stablecoinId: string;
  tier: Exclude<EffectiveTier, "skip">;
  targets: ContractDeployment[];
  current: ContractDeployment[];
  meta: DiscoveryMeta | undefined;
}

// D21: cron-native slices include setup in the wall budget and persist the
// unfinished cohort, leaving ample distance from the 780s child wrapper.
export const DEX_DISCOVERY_RUN_BUDGET_MS = 9 * 60_000;
export const DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS = 20_000;
/**
 * Two deployments certified non-empty and then certified empty by the same
 * provider in one run is provider-level drift, not two pools closing. A single
 * flip stays an ordinary census change.
 */
const DEX_DISCOVERY_CENSUS_COLLAPSE_MIN_FLIPS = 2;

function summarizeDiscoveryError(err: unknown): string {
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? `${err.name}: ` : "";
    return `${name}${err.message}`.slice(0, 240);
  }
  return String(err).slice(0, 240);
}

function hasDiscoveryFinalizationWindow(deadlineMs: number): boolean {
  return Date.now() + DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS < deadlineMs;
}

async function fenceFailedDiscoveryAttempt(
  db: D1Database,
  candidate: DiscoveryCandidate,
  deployments: readonly ContractDeployment[],
  nowSec: number,
  signal?: AbortSignal,
): Promise<number> {
  let outcomesWritten = 0;
  try {
    outcomesWritten = await upsertDexDeploymentOutcomes(
      db,
      buildFailedCrawlDeploymentOutcomes({
        stablecoinId: candidate.stablecoinId,
        deployments,
        nowSec,
      }),
      signal,
    );
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_discovery.failed_attempt_outcome_fence_failed",
      job: "sync-dex-discovery",
      message: `Failed to fence deployment outcomes for ${candidate.stablecoinId}`,
      error,
    });
  }
  try {
    await recordDiscoveryAttemptFence(
      db,
      candidate.stablecoinId,
      deployments,
      nowSec,
      signal,
    );
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_discovery.failed_attempt_meta_fence_failed",
      job: "sync-dex-discovery",
      message: `Failed to record the discovery-attempt fence for ${candidate.stablecoinId}`,
      error,
    });
  }
  return outcomesWritten;
}

function discoveryCohort(stablecoinId: string, modulo: number): number {
  let hash = 0;
  for (let i = 0; i < stablecoinId.length; i++) {
    hash = (hash * 31 + stablecoinId.charCodeAt(i)) >>> 0;
  }
  return hash % modulo;
}

function runCohort(runSeq: number, modulo: number): number {
  return ((runSeq % modulo) + modulo) % modulo;
}

function cadenceEligible(
  tier: Exclude<EffectiveTier, "skip">,
  runSeq: number,
  stablecoinId?: string,
): boolean {
  if (tier === "t1" || tier === "refresh") return true;
  if (!stablecoinId) {
    if (tier === "t2") return runSeq % DISCOVERY_TIERS.T2_MODULO === 0;
    return runSeq % DISCOVERY_TIERS.T3_MODULO === 0;
  }

  const modulo = tier === "t2" ? DISCOVERY_TIERS.T2_MODULO : DISCOVERY_TIERS.T3_MODULO;
  return discoveryCohort(stablecoinId, modulo) === runCohort(runSeq, modulo);
}

/**
 * Does this coin's census already hold a complete, honest "no DEX pools
 * anywhere" answer for its provider-supported footprint?
 *
 * `updateDiscoveryMeta` counts every zero-pool crawl as a miss, so a footprint
 * whose correct answer is zero accrues misses forever. Left alone the backoff
 * ladder demotes it to dormant, whose 24h-plus per-window cadence is slower than
 * the census freshness bound (`resolveDexDeploymentCensusMaxAgeSec`, priced at
 * the t3 cadence plus headroom) — so a correct zero-pool answer decayed into a
 * permanently stale census. Chains with no registered discovery provider are
 * excluded because the census carries them as a standing unsupported remainder
 * rather than an unanswered deployment (owner ruling R1-D).
 */
export function hasVerifiedEmptyCensus(
  targets: readonly ContractDeployment[],
  summary: DiscoveryCensusSummary | undefined,
): boolean {
  if (!summary) return false;
  if (summary.observedPoolsCount > 0 || summary.providerSupportedInaccessibleCount > 0) return false;
  const supportedDeploymentCount = targets.filter(
    (target) => getDexDiscoveryProviders(target.chain, target.address).length > 0,
  ).length;
  return supportedDeploymentCount > 0 && summary.verifiedNoPoolsCount >= supportedDeploymentCount;
}

/**
 * Does this coin's census still carry an unsupported-scope row for a chain the
 * provider registry now serves? The row is a pre-coverage artifact the backoff
 * ladder can starve for weeks — the census freshness bound is priced at the t3
 * cadence — so the crawl rotation must re-attempt the footprint at refresh
 * cadence and overwrite the row instead of keeping it.
 */
export function hasRemappedUnsupportedCensusRow(
  targets: readonly ContractDeployment[],
  summary: DiscoveryCensusSummary | undefined,
): boolean {
  if (!summary || summary.remappedUnsupportedCount === 0) return false;
  return targets.some((target) => getDexDiscoveryProviders(target.chain, target.address).length > 0);
}

export function computeEffectiveTier(
  stablecoinId: string,
  poolCount: number,
  chainCount: number,
  meta: DiscoveryMeta | undefined,
  runSeq: number,
  nowSec: number,
  censusVerifiedEmpty = false,
  supplementalRefreshDue = false,
): EffectiveTier {
  if (supplementalRefreshDue) return "refresh";
  let tier: Exclude<EffectiveTier, "skip">;

  // No pools discovered yet → highest crawl priority (priority inversion: zero means t1, not "empty").
  if (poolCount === DISCOVERY_TIERS.T1_ZERO_POOL_SENTINEL) {
    tier = "t1";
  } else if (poolCount <= DISCOVERY_TIERS.T2_MAX_POOLS || chainCount <= 1) {
    tier = "t2";
  } else {
    tier = "t3";
  }

  const misses = meta?.consecutiveMisses ?? 0;
  // A footprint that has already answered "no pools anywhere" for every
  // provider-supported deployment keeps backing off to t3 but never falls to
  // dormant: t3 is the cadence the census freshness bound is priced at, so its
  // own correct answer can no longer age itself out of the reviewed scope.
  if (misses >= DISCOVERY_TIERS.BACKOFF_DORMANT_MISSES && !censusVerifiedEmpty) {
    if ((meta?.lastCrawlAt ?? 0) > nowSec - DISCOVERY_TIERS.DORMANT_INTERVAL_SEC) {
      return "skip";
    }
    tier = "dormant";
  } else if (misses >= DISCOVERY_TIERS.BACKOFF_T3_MISSES) {
    tier = "t3";
  } else if (misses >= DISCOVERY_TIERS.BACKOFF_T2_MISSES) {
    tier = "t2";
  }

  return cadenceEligible(tier, runSeq, stablecoinId) ? tier : "skip";
}

export function compareDiscoveryMeta(
  a: Pick<DiscoveryMeta, "lastCrawlAt"> | undefined,
  b: Pick<DiscoveryMeta, "lastCrawlAt"> | undefined,
): number {
  const aLast = a?.lastCrawlAt ?? Number.NEGATIVE_INFINITY;
  const bLast = b?.lastCrawlAt ?? Number.NEGATIVE_INFINITY;
  return aLast - bLast;
}

function discoveryTierPriority(tier: Exclude<EffectiveTier, "skip">): number {
  switch (tier) {
    case "refresh":
      return 0;
    case "t1":
      return 1;
    case "t2":
      return 2;
    case "t3":
      return 3;
    case "dormant":
      return 4;
  }
}

/**
 * Maintenance sweep target for an ordinary footprint, divided over its real
 * deployment-window count and rounded down to discovery ticks.
 */
const DISCOVERY_SWEEP_TARGET_SEC = 18 * 3600;

/**
 * Coin-level revisit interval for a census-complete verified-empty footprint:
 * the publication census floor minus one discovery tick. Such a footprint has
 * nothing left to observe, so re-reading it on the 18h sweep target only
 * re-buys the same empty answer inside the bound it is already published
 * against. Skipping the crawl re-stamps nothing: every untouched deployment
 * keeps its stored observation clock.
 */
export const DEX_DISCOVERY_VERIFIED_EMPTY_REVISIT_SEC =
  DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC - CRON_INTERVALS["sync-dex-discovery"];

/**
 * Per-deployment revisit bounds for a complete stored outcome. Both sit inside
 * the publication census floor, so a skipped row is still current when it is
 * eventually re-read; the verified-empty bound is two ticks inside it, one tick
 * inside the coin-level interval above, so a single-window footprint is
 * admitted with its whole footprint already due. An observed row uses the
 * staged-pool freshness window, the age at which its reading stops carrying
 * full weight.
 */
export const DEX_DISCOVERY_OUTCOME_REVISIT_SEC = {
  verifiedNoPools: DEX_DISCOVERY_VERIFIED_EMPTY_REVISIT_SEC - CRON_INTERVALS["sync-dex-discovery"],
  observedPools: STAGED_POOL_FRESH_HOURS * 3600,
} as const;

/** Refresh discovery evidence inside its lifetime with an 18h sweep target for
 * ordinary footprints, or the census revisit bound for a census-complete
 * verified-empty footprint. Existing windows and the run deadline remain hard
 * bounds; oversized footprints get every existing tick rather than extending
 * the evidence freshness window.
 */
export function isDiscoveryEvidenceRefreshDue(
  targets: readonly ContractDeployment[],
  meta: DiscoveryMeta | undefined,
  nowSec: number,
  censusVerifiedEmpty = false,
): boolean {
  const windows = Math.max(1, estimateDiscoverySweepWindowCount(targets));
  const tick = CRON_INTERVALS["sync-dex-discovery"];
  const targetSec = censusVerifiedEmpty
    ? DEX_DISCOVERY_VERIFIED_EMPTY_REVISIT_SEC
    : DISCOVERY_SWEEP_TARGET_SEC;
  const interval = Math.max(tick, Math.floor(targetSec / windows / tick) * tick);
  return meta == null || nowSec - meta.lastCrawlAt >= interval;
}

/**
 * Is this stored row still a complete, current census answer for its
 * deployment? Anything incomplete, stale, superseded or unreadable is not, and
 * an attempt cut short by a rate limit or the coin budget is always due.
 */
function isStoredDexDeploymentCurrent(row: DexDeploymentCensusRow, nowSec: number): boolean {
  const maxAgeSec = row.outcome === "verified_no_pools"
    ? DEX_DISCOVERY_OUTCOME_REVISIT_SEC.verifiedNoPools
    : row.outcome === "observed_pools"
      ? DEX_DISCOVERY_OUTCOME_REVISIT_SEC.observedPools
      : null;
  const providerSet = parseProviderSet(row.provider_set_json);
  if (maxAgeSec == null || providerSet == null) return false;
  return isCurrentDexCensusStateComplete(classifyStoredDexCensusState({
    outcome: row.outcome,
    reason: row.reason,
    observedPoolCount: row.observed_pool_count,
    observedAt: row.observed_at,
    discoveryLastCrawlAt: resolveDexDeploymentAttemptFence(row),
    providerCount: providerSet.length,
    nowSec,
    maxAgeSec,
    providerSetSuperseded: isCensusProviderSetSupersededByRegistry(
      row.chain,
      row.contract_address,
      providerSet,
    ),
  }));
}

/**
 * Split a coin's footprint into deployments this run must re-read and
 * deployments whose stored outcome is complete and still current. Re-reading a
 * current row spends provider pacing to learn what is already persisted, so a
 * footprint that was fully answered recently is not crawled again until a row
 * passes its revisit bound.
 */
export function selectDueDiscoveryDeployments(params: {
  targets: readonly ContractDeployment[];
  rows: readonly DexDeploymentCensusRow[];
  nowSec: number;
}): { due: ContractDeployment[]; current: ContractDeployment[] } {
  const rowsByKey = new Map<string, DexDeploymentCensusRow[]>();
  for (const row of params.rows) {
    const key = canonicalExitRouteAssetKey(row.chain, row.contract_address);
    const rows = rowsByKey.get(key) ?? [];
    rows.push(row);
    rowsByKey.set(key, rows);
  }
  const due: ContractDeployment[] = [];
  const current: ContractDeployment[] = [];
  for (const target of params.targets) {
    const rows = rowsByKey.get(canonicalExitRouteAssetKey(target.chain, target.address)) ?? [];
    // A duplicated row is invalid evidence, so it cannot certify the deployment.
    const row = rows.length === 1 ? rows[0]! : null;
    if (row != null && isStoredDexDeploymentCurrent(row, params.nowSec)) {
      current.push(target);
    } else {
      due.push(target);
    }
  }
  return { due, current };
}

async function readLiquidityCoverage(db: D1Database): Promise<Map<string, DiscoveryCoverage>> {
  const rows = await db
    .prepare(
      `SELECT stablecoin_id, pool_count, chain_count,
         EXISTS (SELECT 1 FROM json_each(COALESCE(source_mix_json, '{}'))
           WHERE key NOT IN ('dl', 'direct_api') AND json_extract(value, '$.tvlUsd') > 0) AS has_supplemental_coverage
       FROM dex_liquidity
       WHERE stablecoin_id != '__global__'
         AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`,
    )
    .all<LiquidityCoverageRow>();

  const coverage = new Map<string, DiscoveryCoverage>();
  for (const row of rows.results ?? []) {
    coverage.set(row.stablecoin_id, {
      poolCount: row.pool_count ?? 0,
      chainCount: row.chain_count ?? 0,
      hasSupplementalCoverage: row.has_supplemental_coverage === 1,
    });
  }
  return coverage;
}

export async function syncDexDiscovery(
  db: D1Database,
  cgApiKey: string | null,
  signal?: AbortSignal,
  onProgress?: CronProgressReporter,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<CronResult> {
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + DEX_DISCOVERY_RUN_BUDGET_MS;
  const nowSec = Math.floor(startedAtMs / 1000);
  let runSeq = 0;
  let coinsCrawled = 0;
  let poolsDiscovered = 0;
  let stagedRowsChanged = 0;
  let observedDeploymentOutcomesWritten = 0;
  let budgetExhausted = false;
  let cleanupSkippedForBudget = false;
  let cleanup: Awaited<ReturnType<typeof cleanupStaging>> | null = null;
  let deploymentOutcomesWritten = 0;
  let contradictedEmptyWithheld = 0;
  const failedCoins: string[] = [];
  const failedCoinErrors: Record<string, string> = {};
  const persistenceFailedCoins = new Set<string>();
  const persistenceFailures = new Set<string>();
  const tierBreakdown = { refresh: 0, t1: 0, t2: 0, t3: 0, dormant: 0, skipped: 0 };
  // Coins the verified-empty census held above dormant this run. Observability
  // for the cadence rule: a green deploy proves nothing about a 20h cadence.
  let censusCadenceHolds = 0;
  let windowedCoins = 0;
  let windowedDeploymentsDeferred = 0;
  // Deployments (and coins) left uncrawled because their stored census answer
  // is still complete and current. Observability for the due filter: the run is
  // supposed to get cheaper, not to skip unanswered scope.
  let outcomeCurrentCoins = 0;
  let outcomeCurrentDeployments = 0;
  let targetCursors = new Map<string, string>();
  let targetCursorsChanged = false;
  let resumedFromCheckpoint = false;
  let refreshPending = true;
  let pendingCandidates: DiscoveryRunCheckpoint["pendingCandidates"] = [];
  const completedCandidates = new Set<string>();
  const allUnresolvedChains = new Set<string>();
  const poolsBySource: Record<string, number> = {};
  const censusDiagnostics: DexDeploymentOutcomeWriteDiagnostics = {
    censusFlips: [],
    censusFlipReadFailed: false,
  };
  const countCensusFlipsByProvider = (): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const flip of censusDiagnostics.censusFlips) {
      for (const provider of new Set(flip.providers)) {
        counts[provider] = (counts[provider] ?? 0) + 1;
      }
    }
    return counts;
  };
  let stalePoolRefresh: StalePoolRefreshSummary | null = null;
  const dexScreenerRunState = createDexScreenerDiscoveryRunState();
  // Run-scoped: one Curve census read per chain serves every coin in this run.
  const curveCensusCache: CurveCensusRunCache = new Map();
  const sundaeSwapAdaUsdLoader = createSundaeSwapAdaUsdLoader({
    db,
    cgApiKey,
    deadlineMs,
    finalizationTailBudgetMs: DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
    signal,
  });
  const buildRunMetadata = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    coinsCrawled,
    poolsDiscovered,
    stagedRowsChanged,
    observedDeploymentOutcomesWritten,
    tierBreakdown,
    censusCadenceHolds,
    budgetExhausted,
    cleanupSkippedForBudget,
    cleanup,
    runSeq,
    resumedFromCheckpoint,
    continuationPending: pendingCandidates.length - completedCandidates.size,
    runBudgetMs: DEX_DISCOVERY_RUN_BUDGET_MS,
    deploymentOutcomesWritten,
    contradictedEmptyWithheld,
    windowedCoins,
    windowedDeploymentsDeferred,
    outcomeCurrentCoins,
    outcomeCurrentDeployments,
    stalePoolRefresh,
    persistenceFailedCoins: [...persistenceFailedCoins],
    persistenceFailures: [...persistenceFailures],
    censusFlipCount: censusDiagnostics.censusFlips.length,
    censusFlipProviderCounts: countCensusFlipsByProvider(),
    censusFlipReadFailed: censusDiagnostics.censusFlipReadFailed,
    censusFlipExamples: censusDiagnostics.censusFlips.slice(0, 10),
    dexscreener: {
      attemptedRequests: dexScreenerRunState.attemptedRequests,
      successfulRequests: dexScreenerRunState.successfulRequests,
      hardRefusal: dexScreenerRunState.hardRefusal,
    },
    ...(sundaeSwapAdaUsdLoader.getDiagnostic() ? { sundaeswapAdaUsd: sundaeSwapAdaUsdLoader.getDiagnostic() } : {}),
    ...extra,
  });

  const persistCheckpoint = async () => {
    const remaining = pendingCandidates.filter(({ stablecoinId }) => !completedCandidates.has(stablecoinId));
    try {
      await writeDiscoveryRunCheckpoint(
        db,
        remaining.length > 0 || refreshPending
          ? { runSeq, refreshPending, pendingCandidates: remaining }
          : null,
        targetCursorsChanged ? targetCursors : null,
        signal,
      );
      targetCursorsChanged = false;
    } catch (err) {
      rethrowIfAborted(err, signal);
      persistenceFailures.add("run-checkpoint");
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "dex_discovery.checkpoint_write_failed",
        job: "sync-dex-discovery",
        message: "Failed to persist discovery continuation",
        error: err,
      });
    }
  };
  const finalizeDexScreenerOutcome = async () => {
    try {
      await finalizeDexScreenerDiscoveryRun(db, dexScreenerRunState);
    } catch (err) {
      persistenceFailures.add("dexscreener-outcome");
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "dex_discovery.dexscreener_outcome_failed",
        job: "sync-dex-discovery",
        provider: "dexscreener",
        message: "Failed to record DexScreener run outcome",
        error: err,
      });
    }
  };

  try {
    throwIfAborted(signal);
    const validationReferences = await loadPriceValidationReferences(db);
    let marketPrices: Promise<DexValuationPrices | undefined> | undefined;
    const loadMarketPrices = () => marketPrices ??= import("../dex-liquidity/orchestrator-phases/lookups")
      .then(({ loadTrackedStablecoinMaps }) => loadTrackedStablecoinMaps(db, Math.floor(Date.now() / 1000)))
      .then(({ stablecoinPriceById }) => stablecoinPriceById)
      .catch((err) => {
        logWorkerEventArgs("handler", "warn", "DEX market marks unavailable", toErrorMessage(err));
        return undefined;
      });
    const priceMemo = createIndependentTokenPriceMemo();
    const valuePools = createCgPoolValuer(db, loadMarketPrices, buildSymbolLookups().chainAddressToId, chainRpcs, priceMemo);
    deploymentOutcomesWritten += await upsertDexDeploymentOutcomes(
      db,
      buildStaticInaccessibleDeploymentOutcomes(nowSec),
      signal,
    );

    const liquidityCoverage = await readLiquidityCoverage(db);
    const metaById = await readDiscoveryMeta(db, signal);
    const censusById = await readDiscoveryCensusSummaries(db, signal);
    const outcomeRowsById = new Map<string, DexDeploymentCensusRow[]>();
    for (const row of await readDiscoveryDeploymentOutcomes(
      db,
      nowSec - DEX_DISCOVERY_OUTCOME_REVISIT_SEC.verifiedNoPools,
      signal,
    )) {
      const rows = outcomeRowsById.get(row.stablecoin_id) ?? [];
      rows.push(row);
      outcomeRowsById.set(row.stablecoin_id, rows);
    }
    targetCursors = await readDiscoveryTargetCursors(db, signal);
    const checkpoint = await readDiscoveryRunCheckpoint(db, signal);
    resumedFromCheckpoint = checkpoint != null;
    runSeq = checkpoint?.runSeq ?? await incrementRunSeq(db, signal);
    const checkpointCandidates = new Map(
      checkpoint?.pendingCandidates.map((candidate) => [candidate.stablecoinId, candidate] as const) ?? [],
    );

    const eligibleCoins: DiscoveryCandidate[] = [];
    const activeIds = new Set<string>();
    for (const coin of WORKER_ACTIVE_STABLECOINS) {
      activeIds.add(coin.id);
      const coverage = liquidityCoverage.get(coin.id);
      const registeredTargets = [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])];
      const targets = isScrollPublicObservationUnavailable(nowSec)
        ? registeredTargets.filter(({ chain }) => canonicalExitRouteChain(chain) !== "scroll")
        : registeredTargets;
      // The static inaccessible census above owns closed deployments. Do not
      // spend target-window budget or record empty-provider misses on them.
      if (registeredTargets.length > 0 && targets.length === 0) {
        tierBreakdown.skipped += 1;
        continue;
      }
      const censusVerifiedEmpty = hasVerifiedEmptyCensus(targets, censusById.get(coin.id));
      if (
        censusVerifiedEmpty &&
        (metaById.get(coin.id)?.consecutiveMisses ?? 0) >= DISCOVERY_TIERS.BACKOFF_DORMANT_MISSES
      ) {
        censusCadenceHolds += 1;
      }
      const tier = checkpoint
        ? checkpointCandidates.get(coin.id)?.tier ?? "skip"
        : computeEffectiveTier(
        coin.id,
        coverage?.poolCount ?? 0,
        coverage?.chainCount ?? 0,
        metaById.get(coin.id),
        runSeq,
        nowSec,
        censusVerifiedEmpty,
        (coverage?.hasSupplementalCoverage === true ||
        ((coverage?.poolCount ?? 0) === 0 && targets.some((target) =>
          getDexDiscoveryProviders(target.chain, target.address).length > 0)) ||
        hasRemappedUnsupportedCensusRow(targets, censusById.get(coin.id))) &&
          isDiscoveryEvidenceRefreshDue(targets, metaById.get(coin.id), nowSec, censusVerifiedEmpty),
      );

      if (tier === "skip") {
        tierBreakdown.skipped += 1;
        continue;
      }

      // Keep the full footprint for cursor lookup. Only due deployments
      // enter the window used for the attempt fence, crawl and outcome write.
      const dueSelection = selectDueDiscoveryDeployments({
        targets,
        rows: outcomeRowsById.get(coin.id) ?? [],
        nowSec,
      });
      if (dueSelection.due.length === 0 && dueSelection.current.length > 0) {
        tierBreakdown.skipped += 1;
        outcomeCurrentCoins += 1;
        outcomeCurrentDeployments += dueSelection.current.length;
        continue;
      }
      outcomeCurrentDeployments += dueSelection.current.length;
      tierBreakdown[tier] += 1;
      eligibleCoins.push({
        stablecoinId: coin.id,
        tier,
        targets,
        current: dueSelection.current,
        meta: metaById.get(coin.id),
      });
    }

    if (checkpoint) {
      const candidateById = new Map(eligibleCoins.map((candidate) => [candidate.stablecoinId, candidate]));
      eligibleCoins.splice(0, eligibleCoins.length, ...checkpoint.pendingCandidates.flatMap(({ stablecoinId }) => {
        const candidate = candidateById.get(stablecoinId);
        return candidate ? [candidate] : [];
      }));
    } else {
      eligibleCoins.sort(
        (a, b) => discoveryTierPriority(a.tier) - discoveryTierPriority(b.tier) || compareDiscoveryMeta(a.meta, b.meta),
      );
    }
    pendingCandidates = eligibleCoins.map(({ stablecoinId, tier }) => ({ stablecoinId, tier }));
    // Admit the entire cohort before provider work. If the isolate disappears,
    // the same cohort is replayed rather than incrementing away its tail.
    if (!checkpoint) {
      await writeDiscoveryRunCheckpoint(db, { runSeq, refreshPending, pendingCandidates }, null, signal);
    }

    for (const stablecoinId of [...targetCursors.keys()]) {
      if (activeIds.has(stablecoinId)) continue;
      targetCursors.delete(stablecoinId);
      targetCursorsChanged = true;
    }

    const knownPoolIds = new Set<string>();
    await onProgress?.({
      stage: "queue-built",
      itemsDone: 0,
      itemsTotal: eligibleCoins.length,
      message: `Prepared ${eligibleCoins.length} eligible discovery candidate(s)`,
      metadata: {
        tierBreakdown,
        runSeq,
      },
    });

    // Refresh on every tick, continuation slices included. A cohort spans two to four six-hour
    // ticks, and the pass reads pools from 12h of age so that two ticks precede the 24h price
    // bound: once per cohort left priced pools past that bound between passes (2026-11-13).
    if (hasDiscoveryFinalizationWindow(deadlineMs)) {
      await onProgress?.({
        stage: "refresh-stale-pools",
        itemsDone: 0,
        itemsTotal: eligibleCoins.length,
        message: "Refreshing stale registry pool readings",
        metadata: { runSeq },
      });
      stalePoolRefresh = await refreshStaleRegistryPools({
        db,
        cgApiKey,
        stablecoins: WORKER_ACTIVE_STABLECOINS,
        nowSec,
        deadlineMs: deadlineMs - DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
        signal,
        references: validationReferences,
        valuePools,
      });
      refreshPending = false;
    }

    // A busy continuation can use the entire crawl window. Prune expired
    // staging after refresh while the optional coin crawl still has headroom.
    if (hasDiscoveryFinalizationWindow(deadlineMs)) {
      // An overload may wait out one D1 window, never the finalization tail.
      cleanup = await cleanupStaging(db, nowSec, signal,
        boundedWindowWait(deadlineMs - DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS));
    } else {
      cleanupSkippedForBudget = true;
      budgetExhausted = true;
    }

    for (let index = 0; index < eligibleCoins.length; index++) {
      const candidate = eligibleCoins[index];
      throwIfAborted(signal);
      // Yield once per coin so the slot fence's wall-clock heartbeat, the child
      // lease renewal timer and the queued D1 progress writes are serviced even
      // when the current coin's classification/parse work is CPU-bound. A sweep
      // that is busy but alive must never look like a dead isolate: the stale
      // slot sweep can only tell the difference through those writes.
      await yieldToEventLoop(signal);
      if (!hasDiscoveryFinalizationWindow(deadlineMs)) {
        budgetExhausted = true;
        break;
      }
      await onProgress?.({
        stage: "crawl-coin",
        itemsDone: index,
        itemsTotal: eligibleCoins.length,
        message: `Crawling ${candidate.stablecoinId} (${candidate.tier})`,
        metadata: {
          runSeq,
          tier: candidate.tier,
          coinsCrawled,
          poolsDiscovered,
        },
      });

      // A footprint whose bounded provider queries cannot finish inside the
      // per-coin budget is crawled one resumable window at a time. Without this
      // the first stage consumed the whole budget every run and the chains only a
      // later stage can serve were never queried at all.
      const targetWindow = selectDiscoveryTargetWindow({
        targets: candidate.targets,
        currentKeys: new Set(candidate.current.map(discoveryTargetCursorKey)),
        cursor: targetCursors.get(candidate.stablecoinId),
        budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
      });
      if (targetWindow.windowed) {
        windowedCoins += 1;
        windowedDeploymentsDeferred += candidate.targets.length - candidate.current.length - targetWindow.targets.length;
      }

      try {
        // Fence old empty evidence before attempting any provider work.
        await recordDiscoveryAttemptFence(db, candidate.stablecoinId, targetWindow.targets, nowSec, signal);
      } catch (err) {
        rethrowIfAborted(err, signal);
        persistenceFailedCoins.add(candidate.stablecoinId);
        failedCoins.push(candidate.stablecoinId);
        failedCoinErrors[candidate.stablecoinId] = summarizeDiscoveryError(err);
        continue;
      }
      try {
        const coinDeadline = Math.min(
          deadlineMs - DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
          Date.now() + DEX_DISCOVERY_PER_COIN_BUDGET_MS,
        );
        const result = await crawlCoin(
          db,
          candidate.stablecoinId,
          targetWindow.targets,
          cgApiKey,
          knownPoolIds,
          signal,
          coinDeadline,
          validationReferences,
          dexScreenerRunState,
          onProgress ? async (provider) => {
            await onProgress({
              // Reconciliation retains the stage even after clearing progress.
              stage: `crawl-${provider}:${candidate.stablecoinId}`,
              itemsDone: index,
              itemsTotal: eligibleCoins.length,
              message: `Crawling ${candidate.stablecoinId} via ${provider}`,
              metadata: { runSeq, tier: candidate.tier, coinsCrawled, poolsDiscovered },
            });
          } : undefined,
          loadMarketPrices,
          sundaeSwapAdaUsdLoader.load,
          curveCensusCache,
          valuePools,
        );
        const discoveredPools = result.pools.filter((pool) => pool.source !== "cg_tickers" && !isCgPoolRetirement(pool));
        const discoveredPoolCount = discoveredPools.length;

        try {
          stagedRowsChanged += await upsertStagedPools(db, result.pools, signal);
          const deploymentOutcomes = await withholdContradictedEmptyCensuses(
            db, result.deploymentOutcomes, Math.floor(Date.now() / 1000),
          );
          contradictedEmptyWithheld += result.deploymentOutcomes.length - deploymentOutcomes.length;
          const outcomesWritten = await upsertDexDeploymentOutcomes(db, deploymentOutcomes, signal, censusDiagnostics);
          deploymentOutcomesWritten += outcomesWritten;
          if (deploymentOutcomes.some((outcome) =>
            outcome.outcome === "observed_pools" || outcome.outcome === "verified_no_pools")) {
            observedDeploymentOutcomesWritten += outcomesWritten;
          }
          if (!hasDiscoveryFinalizationWindow(deadlineMs)) {
            // Preserve both completed provider outputs before deferring meta,
            // cursor advancement to the next run.
            budgetExhausted = true;
            break;
          }
          await updateDiscoveryMeta(db, candidate.stablecoinId, discoveredPoolCount, nowSec, signal);

          coinsCrawled += 1;
          poolsDiscovered += discoveredPoolCount;
          if (targetWindow.windowed) {
            const nextCursor = advanceDiscoveryTargetCursor(
              targetWindow.targets,
              new Set(result.checkedDeploymentKeys ?? []),
            );
            if (nextCursor != null && targetCursors.get(candidate.stablecoinId) !== nextCursor) {
              targetCursors.set(candidate.stablecoinId, nextCursor);
              targetCursorsChanged = true;
            }
          } else if (targetCursors.delete(candidate.stablecoinId)) {
            targetCursorsChanged = true;
          }
          for (const chain of result.unresolvedChains) {
            allUnresolvedChains.add(chain);
          }
          for (const pool of discoveredPools) {
            poolsBySource[pool.source] = (poolsBySource[pool.source] ?? 0) + 1;
          }
        } catch (persistErr) {
          rethrowIfAborted(persistErr, signal);
          // Persistence failed but crawl succeeded — do NOT record miss (H-3)
          // or a provider-inaccessible outcome. The pre-crawl attempt fence
          // already supersedes old empty evidence and correctly leaves this as
          // a discovery deferral rather than mislabeling a D1 failure as a
          // provider outage.
          logWorkerEventArgs("handler", "warn", "[dex-discovery] Persistence failed for", candidate.stablecoinId, persistErr);
          failedCoins.push(candidate.stablecoinId);
          persistenceFailedCoins.add(candidate.stablecoinId);
          failedCoinErrors[candidate.stablecoinId] = summarizeDiscoveryError(persistErr);
        }
      } catch (err) {
        rethrowIfAborted(err, signal);
        logWorkerEventArgs("handler", "warn", "[dex-discovery]", candidate.stablecoinId, err);
        failedCoins.push(candidate.stablecoinId);
        failedCoinErrors[candidate.stablecoinId] = summarizeDiscoveryError(err);
        try {
          deploymentOutcomesWritten += await fenceFailedDiscoveryAttempt(
            db, candidate, targetWindow.targets, nowSec, signal,
          );
        } catch (fenceErr) {
          rethrowIfAborted(fenceErr, signal);
          persistenceFailedCoins.add(candidate.stablecoinId);
          failedCoinErrors[candidate.stablecoinId] = summarizeDiscoveryError(fenceErr);
          continue;
        }
        // The window was attempted and fenced as inaccessible, so advance past it.
        // Holding the cursor here would let one failing window block the rest of
        // the footprint from ever being crawled again.
        const failedWindowCursor = targetWindow.windowed
          ? discoveryTargetCursorKey(targetWindow.targets[targetWindow.targets.length - 1]!)
          : null;
        if (failedWindowCursor != null && targetCursors.get(candidate.stablecoinId) !== failedWindowCursor) {
          targetCursors.set(candidate.stablecoinId, failedWindowCursor);
          targetCursorsChanged = true;
        }
        // Count crawl errors as misses so perpetually-failing coins get demoted
        // instead of staying at T1 and consuming budget every run.
        // Skip demotion for coins with existing pool coverage to avoid permanent
        // dormant state after transient crawl failures.
        const existingCoverage = liquidityCoverage.get(candidate.stablecoinId);
        if (!existingCoverage || existingCoverage.poolCount === 0) {
          try {
            await updateDiscoveryMeta(db, candidate.stablecoinId, 0, nowSec, signal);
          } catch (err) {
            rethrowIfAborted(err, signal);
            persistenceFailedCoins.add(candidate.stablecoinId);
            logWorkerEventArgs("handler", "warn", `[dex-discovery] Failed to update discovery meta for ${candidate.stablecoinId}: ${toErrorMessage(err)}`);
          }
        }
      }

      if (!persistenceFailedCoins.has(candidate.stablecoinId)) {
        completedCandidates.add(candidate.stablecoinId);
      }

      if (Date.now() >= deadlineMs) {
        budgetExhausted = true;
        break;
      }
    }

    await finalizeDexScreenerOutcome();
    await persistCheckpoint();
    try {
      await flushIndependentTokenPriceMemo(db, priceMemo, signal);
    } catch (error) {
      rethrowIfAborted(error, signal);
      logWorkerEventArgs("handler", "warn", "[dex-discovery] Failed to cache independent token prices", toErrorMessage(error));
    }

    await onProgress?.({
      stage: completedCandidates.size < eligibleCoins.length || refreshPending ? "deferred" : "complete",
      itemsDone: completedCandidates.size,
      itemsTotal: eligibleCoins.length,
      message: completedCandidates.size < eligibleCoins.length || refreshPending
        ? "Deferred unfinished DEX discovery work to the next cron tick"
        : "Completed DEX discovery sync",
      metadata: buildRunMetadata(),
    });

    const persistenceFailed = persistenceFailedCoins.size > 0 || persistenceFailures.size > 0;
    // Publishing a completed coin also advances the stale-first queue through
    // its persisted discovery meta (and deployment-window cursor, if present).
    const budgetMadeProgress = coinsCrawled > 0 && stagedRowsChanged > 0;
    const reason = persistenceFailed ? "dex-discovery-persistence-failed"
      : budgetExhausted && !budgetMadeProgress ? "dex-discovery-budget-exhausted"
        : cleanup?.error != null ? "dex-discovery-cleanup-failed"
          : stalePoolRefresh?.outcome === "failed" ? "dex-discovery-stale-pool-refresh-failed" : null;
    const qualityReasons = [
      ...(failedCoins.some((id) => !persistenceFailedCoins.has(id)) ? ["dex-discovery-coins-failed"] : []),
      ...(budgetExhausted && budgetMadeProgress ? ["dex-discovery-budget-exhausted"] : []),
    ];
    const censusCollapseProviders = Object.entries(countCensusFlipsByProvider())
      .filter(([, count]) => count >= DEX_DISCOVERY_CENSUS_COLLAPSE_MIN_FLIPS)
      .map(([provider]) => provider)
      .sort();
    for (const provider of censusCollapseProviders) {
      qualityReasons.push(`dex-discovery-census-collapse:${provider}`);
    }
    const censusCollapseReason = censusCollapseProviders.length > 0 ? "dex-discovery-census-collapse" : null;
    return {
      status: reason || censusCollapseReason ? "degraded" : "ok",
      itemCount: coinsCrawled,
      metadata: JSON.stringify(buildRunMetadata({
        outputPublishedAt: stagedRowsChanged > 0 || observedDeploymentOutcomesWritten > 0 || (stalePoolRefresh?.rowsWritten ?? 0) > 0
          ? nowSec
          : null,
        ...(reason || censusCollapseReason ? { reason: reason ?? censusCollapseReason } : {}),
        ...(qualityReasons.length > 0 ? { quality: { reasons: qualityReasons } } : {}),
        censusCollapseProviders,
        finalizationTailBudgetMs: DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
        failedCoins,
        failedCoinErrors: Object.keys(failedCoinErrors).length > 0 ? failedCoinErrors : undefined,
        unresolvedChains: allUnresolvedChains.size > 0 ? [...allUnresolvedChains] : undefined,
        poolsBySource: Object.keys(poolsBySource).length > 0 ? poolsBySource : undefined,
      })),
    };
  } catch (err) {
    await finalizeDexScreenerOutcome();
    const error = toErrorMessage(err);
    recordCronFailure("dex-discovery", err, { metadata: { stage: "orchestrator", fatal: true, runSeq } });
    return createCronResult({
      status: "error",
      itemCount: coinsCrawled,
      metadata: { ...buildRunMetadata({
        outputPublishedAt: null,
        finalizationTailBudgetMs: DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
        failedCoins,
        failedCoinErrors: Object.keys(failedCoinErrors).length > 0 ? failedCoinErrors : undefined,
        unresolvedChains: allUnresolvedChains.size > 0 ? [...allUnresolvedChains] : undefined,
        poolsBySource: Object.keys(poolsBySource).length > 0 ? poolsBySource : undefined,
        error,
      }) as CronMetadataRecord, reason: "dex-discovery-orchestrator-failed" },
    });
  }
}
