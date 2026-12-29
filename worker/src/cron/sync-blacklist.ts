import { logWorkerEventArgs } from "../lib/structured-log";
import { createPacedBlacklistStatementRunner, materializeBlacklistGapMetrics, type BlacklistGapMetrics } from "../lib/blacklist-gaps";
import { materializeBlacklistSummarySnapshot } from "../lib/blacklist-summary-service";
import { captureBlacklistSummaryFence } from "../lib/blacklist-cache-invalidation";
import { type RateLimitedFetch, createRateLimiter } from "../lib/evm-logs";
import { type ChainRpcConfig } from "../lib/chain-registry";
import type { CronProgressReporter } from "../lib/cron-logger";
import { reportCronProgress, withBudgetMetadata } from "../lib/cron-progress";
import { D1_RESOURCE_WINDOW_MS, runWithOverloadRetry } from "../lib/d1-overload-retry";
import { backfillAmounts, type BlacklistAmountBackfillResult } from "../lib/blacklist/amount-recovery";
import {
  backfillBlacklistHistoricalUsdFromD1,
  type BlacklistD1HistoricalUsdBackfillResult,
} from "../lib/blacklist/d1-historical-usd";
import {
  backfillTronBlacklistAmounts,
  type TronAmountBackfillResult,
} from "../lib/blacklist/tron-amount-recovery";
import { resolveTronBlacklistOrder, type TronOrderBackfillResult } from "../lib/blacklist/tron-order-recovery";
import {
  blacklistRuntimeBudgetReached,
  blacklistSubrequestBudgetReached,
  createBlacklistRunBudget,
  createCappedBlacklistSubrequestBudget,
  type BlacklistRunBudget,
} from "../lib/blacklist/run-budget";
import { publishBlacklistEventCoverage } from "./blacklist/coverage";
import { deriveSyncBlacklistStatus } from "./blacklist/sync-support";
import { shouldAttemptFetch } from "../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { toErrorMessage } from "@shared/lib/error-utils";
import { getOldestBlacklistSuccessAt } from "../lib/blacklist/state";
import { DEFAULT_BLACKLIST_SHARD_COUNT } from "../lib/blacklist/sharding";
import { BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS, blockedEtherscanFetch, scanBlacklistConfigs } from "./blacklist/config-scan";
import type { DwellirNativeCapability } from "../lib/dwellir-native";
import { refreshBlacklistAmountRepairQueue } from "../lib/blacklist/amount-repair-queue";
import { reconcileBlacklistIdentities } from "../lib/blacklist/identity-reconciliation";
import { MAX_DEBT_DRAIN_CAPTURES, reconcileCurrentBalanceDebt, type CurrentBalanceDebtProgress } from "../lib/blacklist/current-balance-debt";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { BLACKLIST_CONFIG_STALE_AGE_SEC } from "./operator-watch-blacklist";

// Self-imposed, well inside the Workers paid 10,000-subrequest invocation limit;
// the scan and maintenance deadlines remain the binding bound on serial providers.
const SYNC_BLACKLIST_SUBREQUEST_LIMIT = 3_000;
// Reserve 1,000 of 3,000 subrequests for post-scan maintenance so onboarding log
// scans never starve amount repair: EVM backfillAmounts runs under a 2,600-capped
// shared-counter view, leaving 600 guaranteed subrequests for EVM amount repair
// plus 400 strictly preserved for Tron order, Tron replay, current-balance debt,
// and coverage publication.
const SYNC_BLACKLIST_MAINTENANCE_SUBREQUEST_RESERVE = 1_000;
const SYNC_BLACKLIST_SCAN_SUBREQUEST_LIMIT =
  SYNC_BLACKLIST_SUBREQUEST_LIMIT - SYNC_BLACKLIST_MAINTENANCE_SUBREQUEST_RESERVE;
const SYNC_BLACKLIST_POST_EVM_SUBREQUEST_RESERVE = 400;
const SYNC_BLACKLIST_EVM_REPAIR_SUBREQUEST_LIMIT =
  SYNC_BLACKLIST_SUBREQUEST_LIMIT - SYNC_BLACKLIST_POST_EVM_SUBREQUEST_RESERVE;
// The debt drain may use the rest of the tail but leaves these for coverage publication's header reads.
const SYNC_BLACKLIST_PUBLICATION_SUBREQUEST_RESERVE = 100;
const SYNC_BLACKLIST_RUNTIME_BUDGET_MS = 10 * 60_000;
const SYNC_BLACKLIST_MAINTENANCE_BUDGET_MS = 10 * 60_000 + 45_000;
const SYNC_BLACKLIST_MIN_CONFIG_WINDOW_MS = 60_000;
const BLACKLIST_AMOUNT_REPAIR_EXHAUSTED_SCAN_LIMIT = 10;
const BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS = 10_000;
// Preserve the existing maintenance-tail allowance for Tron/debt, plus snapshot publication.
const BLACKLIST_POST_EVM_REPAIR_RESERVE_MS = SYNC_BLACKLIST_MAINTENANCE_BUDGET_MS
  - SYNC_BLACKLIST_RUNTIME_BUDGET_MS + BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS;
// EVM amount repair keeps 90 s before its 590 s cutoff, so neither scan writes nor queue admission may wait out
// a D1 resource window past 500 s.
const SYNC_BLACKLIST_EVM_REPAIR_START_MS = SYNC_BLACKLIST_MAINTENANCE_BUDGET_MS
  - BLACKLIST_POST_EVM_REPAIR_RESERVE_MS - 90_000;
// Scans, balance captures included, stop 30 s before that, which leaves the last config's writes and both queue
// statements room for D1 waits.
const SYNC_BLACKLIST_SCAN_RUNTIME_BUDGET_MS = SYNC_BLACKLIST_EVM_REPAIR_START_MS - 30_000;
// createRateLimiter is intentionally serial. Keep the declared live
// concurrency aligned with that implementation and the shared six-connection
// trigger budget; throughput is controlled independently by requests/second.
const BLACKLIST_PROVIDER_LIVE_CONCURRENCY = 1;
// TronGrid always runs at this rate; for Etherscan it is only the fallback the
// scheduled slot overrides with a faster injected limiter. Run metadata reports
// each limiter's own rate rather than this constant.
const BLACKLIST_PROVIDER_REQUESTS_PER_SECOND = 3;

type SyncBlacklistResult = {
  itemCount: number;
  metadata: string;
  status: "ok" | "degraded" | "error";
};

type RepairStageOutcome = {
  outcome: "ok" | "partial" | "failed" | "skipped";
  reason: string | null;
};

const REPAIR_OK: RepairStageOutcome = { outcome: "ok", reason: null };
const REPAIR_EXCEPTION_REASON = "repair-threw";

function skippedRepair(reason: string): RepairStageOutcome {
  return { outcome: "skipped", reason };
}

function measuredRepair(budgetReached: boolean): RepairStageOutcome {
  return budgetReached ? { outcome: "partial", reason: "blacklist-budget-exhausted" } : REPAIR_OK;
}

export interface SyncBlacklistOptions {
  db: D1Database;
  etherscanApiKey: string | null;
  trongridApiKey: string | null;
  drpcApiKey: string | null;
  externalEtherscanRL?: RateLimitedFetch;
  signal?: AbortSignal;
  onProgress?: CronProgressReporter;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  shardCount?: number;
}

export async function syncBlacklist(opts: SyncBlacklistOptions): Promise<SyncBlacklistResult> {
  const { db, etherscanApiKey, trongridApiKey, drpcApiKey, externalEtherscanRL, signal, onProgress, chainRpcs } = opts;
  const etherscanLimiter = externalEtherscanRL ?? createRateLimiter(BLACKLIST_PROVIDER_REQUESTS_PER_SECOND);
  const tronLimiter = createRateLimiter(BLACKLIST_PROVIDER_REQUESTS_PER_SECOND);
  const runStartedAtMs = Date.now();
  const runBudget = createBlacklistRunBudget({
    subrequestLimit: SYNC_BLACKLIST_SUBREQUEST_LIMIT,
    runtimeBudgetMs: SYNC_BLACKLIST_RUNTIME_BUDGET_MS,
    minimumConfigWindowMs: SYNC_BLACKLIST_MIN_CONFIG_WINDOW_MS,
  });
  const preRepairWaitLimitMs = runStartedAtMs + SYNC_BLACKLIST_EVM_REPAIR_START_MS;
  const scanRunBudget: BlacklistRunBudget = {
    ...runBudget,
    deadlineMs: runStartedAtMs + SYNC_BLACKLIST_SCAN_RUNTIME_BUDGET_MS,
    windowWaitLimitMs: preRepairWaitLimitMs,
    subrequestBudget: createCappedBlacklistSubrequestBudget(
      runBudget.subrequestBudget,
      SYNC_BLACKLIST_SCAN_SUBREQUEST_LIMIT,
    ),
  };
  const maintenanceRunBudget: BlacklistRunBudget = {
    ...runBudget,
    deadlineMs: runStartedAtMs + SYNC_BLACKLIST_MAINTENANCE_BUDGET_MS,
    minimumConfigWindowMs: 0,
  };
  const evmRepairRunBudget: BlacklistRunBudget = {
    ...maintenanceRunBudget,
    subrequestBudget: createCappedBlacklistSubrequestBudget(
      maintenanceRunBudget.subrequestBudget,
      SYNC_BLACKLIST_EVM_REPAIR_SUBREQUEST_LIMIT,
    ),
  };
  const budget = runBudget.subrequestBudget;
  const summaryFence = await captureBlacklistSummaryFence(db);
  const coverageGeneration = summaryFence.generation;
  const scan = await scanBlacklistConfigs({
    db,
    etherscanApiKey,
    trongridApiKey,
    drpcApiKey,
    etherscanLimiter,
    tronLimiter,
    runBudget: scanRunBudget,
    signal,
    onProgress,
    chainRpcs,
    dwellirNative: opts.dwellirNative,
    shardCount: opts.shardCount ?? DEFAULT_BLACKLIST_SHARD_COUNT,
  });
  // Capture scan-ceiling saturation before maintenance consumes reserved subrequests.
  const scanSubrequestsUsed = budget.count;
  const scanSubrequestBudgetReached = blacklistSubrequestBudgetReached(scanRunBudget);
  const {
    totalFetchedEvents,
    contractsSkipped,
    apiErrors,
    rpcLogConfigs,
    providerCircuitSkips,
    incompleteRuntimeConfigs,
    counters,
    apiErrorClasses,
    apiErrorConfigs,
    configsAttempted,
    configsSucceeded,
    stateConflicts,
    blacklistProviderCalls,
    maxProviderSplitDepth,
    coverageOutcomeCounts,
    configStates,
    zeroCursorConfigs,
    etherscanCircuitAllowed,
  } = scan;
  let { runtimeBudgetHit, etherscanCircuitSkips, tronGridCircuitSkips } = scan;
  let producerGapMetricSnapshots = 0;
  let producerSummarySnapshot = false;
  let producerSnapshotSkipped = false;
  let producerSnapshotAttempts = 0;
  let producerSnapshotError: string | null = null;
  let producerSnapshotErrorOperation: string | null = null;
  let producerSnapshotReason: "superseded" | null = null;
  // Null until a stage returns: a throw or an admission skip is not observed zero work.
  let amountBackfill: BlacklistAmountBackfillResult | null = null;
  let tronAmountBackfill: TronAmountBackfillResult | null = null;
  let tronOrderBackfill: TronOrderBackfillResult | null = null;
  let balanceDebt: CurrentBalanceDebtProgress | null = null;
  let historicalUsdBackfill: BlacklistD1HistoricalUsdBackfillResult | null = null;
  let amountRepair: RepairStageOutcome = REPAIR_OK;
  let tronOrderRepair: RepairStageOutcome = REPAIR_OK;
  let tronAmountRepair: RepairStageOutcome = REPAIR_OK;
  let debtRepair: RepairStageOutcome = REPAIR_OK;
  let historicalUsdRepair: RepairStageOutcome = REPAIR_OK;
  // Amount-gap rows this run inserted must reach the durable repair queue even
  // when the maintenance tail loses its window to scan overruns, circuits or
  // budgets: queue admission is bookkeeping, not a provider repair attempt.
  // Without it, a skipped tail leaves zero-attempt events absent from the
  // queue the repair lane and the operator runbook read.
  let queueRefreshed = false;
  try {
    await refreshBlacklistAmountRepairQueue(db, Math.floor(Date.now() / 1000), signal, preRepairWaitLimitMs);
    queueRefreshed = true;
  } catch (err) {
    logWorkerEventArgs("handler", "warn", "[sync-blacklist] Amount repair queue refresh failed:", err);
  }

  // Historical amount repair and Tron freeze-amount replay are maintenance work.
  // They run only after every admissible event source has had its turn. A short,
  // separately capped tail window lets the durable repair queue make progress
  // after scan-budget exhaustion without taking time away from event scans.
  const scanBudgetExhausted = blacklistRuntimeBudgetReached(runBudget);
  // Destroy proofs require explorer receipts. While the breaker is open, freeze and release
  // proofs still run on RPC chains, and blocked rows spend no repair attempt.
  if (!etherscanCircuitAllowed) etherscanCircuitSkips++;
  if (
    !blacklistRuntimeBudgetReached(maintenanceRunBudget) &&
    !blacklistSubrequestBudgetReached(maintenanceRunBudget)
  ) {
    try {
      amountBackfill = await backfillAmounts(
        db,
        etherscanCircuitAllowed ? etherscanApiKey : null,
        etherscanCircuitAllowed ? etherscanLimiter : blockedEtherscanFetch,
        evmRepairRunBudget,
        signal,
        {
          ...(scanBudgetExhausted ? { maxRows: BLACKLIST_AMOUNT_REPAIR_EXHAUSTED_SCAN_LIMIT } : {}),
          attemptDeadlineMs: maintenanceRunBudget.deadlineMs - BLACKLIST_POST_EVM_REPAIR_RESERVE_MS,
          attemptSubrequestLimit: SYNC_BLACKLIST_EVM_REPAIR_SUBREQUEST_LIMIT,
          queueRefreshed,
          explorerAllowed: etherscanCircuitAllowed,
          queueWaitLimitMs: preRepairWaitLimitMs,
          drpcApiKey,
          chainRpcs,
        },
      );
      runtimeBudgetHit ||= amountBackfill.runtimeBudgetReached;
      amountRepair = amountBackfill.repairWindowExhausted
        ? { outcome: "partial", reason: "maintenance-tail-reserved" }
        : !etherscanCircuitAllowed && !amountBackfill.runtimeBudgetReached
          ? { outcome: "partial", reason: "provider-circuit-open" }
          : measuredRepair(amountBackfill.runtimeBudgetReached);
    } catch (err) {
      amountRepair = { outcome: "failed", reason: REPAIR_EXCEPTION_REASON };
      logWorkerEventArgs("handler", "warn", "[sync-blacklist] Backfill failed:", err);
    }
  } else {
    amountRepair = skippedRepair(
      blacklistRuntimeBudgetReached(maintenanceRunBudget)
        ? "maintenance-budget-exhausted"
        : "subrequest-budget-exhausted",
    );
  }

  // Tron freeze amounts need TronGrid only, so the replay tail runs even when the
  // Etherscan circuit is open, but it must respect the TronGrid circuit the scan
  // lane already consults. It keeps the same maintenance window and the same
  // subrequest budget as every other tail lane.
  const tronGridCircuitAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.TRONGRID);
  if (tronGridCircuitAllowed && !blacklistRuntimeBudgetReached(maintenanceRunBudget) && !blacklistSubrequestBudgetReached(maintenanceRunBudget)) {
    let tronOrderResolved = false;
    try {
      tronOrderBackfill = await resolveTronBlacklistOrder(db, {
        apiKey: trongridApiKey,
        limiter: tronLimiter,
        budget,
        signal,
        pagesFetched: { count: 0 },
      }, maintenanceRunBudget, summaryFence);
      tronOrderResolved = true;
    } catch (err) {
      tronOrderRepair = { outcome: "failed", reason: REPAIR_EXCEPTION_REASON };
      tronAmountRepair = skippedRepair("tron-order-repair-failed");
      logWorkerEventArgs("handler", "warn", "[sync-blacklist] Tron order repair failed:", err);
    }
    if (tronOrderResolved) {
      try {
        tronAmountBackfill = await backfillTronBlacklistAmounts(db, {
          trongridApiKey,
          limiter: tronLimiter,
          runBudget: maintenanceRunBudget,
          signal,
        });
        runtimeBudgetHit ||= tronAmountBackfill.runtimeBudgetReached;
        tronAmountRepair = tronAmountBackfill.pageCapReached
          ? { outcome: "partial", reason: "blacklist-tron-amount-repair-page-cap" }
          : measuredRepair(tronAmountBackfill.runtimeBudgetReached);
      } catch (err) {
        tronAmountRepair = { outcome: "failed", reason: REPAIR_EXCEPTION_REASON };
        logWorkerEventArgs("handler", "warn", "[sync-blacklist] Tron amount replay failed:", err);
      }
    }
  } else {
    const skipReason = !tronGridCircuitAllowed ? "provider-circuit-open"
      : blacklistRuntimeBudgetReached(maintenanceRunBudget) ? "maintenance-budget-exhausted"
      : "subrequest-budget-exhausted";
    tronOrderRepair = skippedRepair(skipReason);
    tronAmountRepair = skippedRepair(skipReason);
    if (!tronGridCircuitAllowed) {
      tronGridCircuitSkips++;
      logWorkerEventArgs("handler", "warn", "[sync-blacklist] TronGrid circuit open, skipping Tron amount replay");
    }
  }
  // Stop before the historical-USD pass and publication lose their windows.
  const debtRunBudget: BlacklistRunBudget = {
    ...maintenanceRunBudget,
    deadlineMs: maintenanceRunBudget.deadlineMs - 3 * BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS,
    subrequestBudget: createCappedBlacklistSubrequestBudget(
      maintenanceRunBudget.subrequestBudget,
      SYNC_BLACKLIST_SUBREQUEST_LIMIT - SYNC_BLACKLIST_PUBLICATION_SUBREQUEST_RESERVE,
    ),
  };
  if (!blacklistRuntimeBudgetReached(debtRunBudget) && !blacklistSubrequestBudgetReached(debtRunBudget)) {
    try {
      balanceDebt = await reconcileCurrentBalanceDebt(db, {
        etherscanApiKey: etherscanCircuitAllowed ? etherscanApiKey : null,
        etherscanLimiter: etherscanCircuitAllowed ? etherscanLimiter : blockedEtherscanFetch,
        drpcApiKey, trongridApiKey, tronLimiter,
        runBudget: debtRunBudget, signal, chainRpcs,
      }, { tronGridAllowed: tronGridCircuitAllowed });
    } catch (err) {
      debtRepair = { outcome: "failed", reason: REPAIR_EXCEPTION_REASON };
      logWorkerEventArgs("handler", "warn", "[sync-blacklist] Current-balance debt reconciliation failed:", err);
    }
  } else {
    debtRepair = skippedRepair(
      blacklistRuntimeBudgetReached(debtRunBudget)
        ? "maintenance-budget-exhausted"
        : "subrequest-budget-exhausted",
    );
  }
  // The pass pages through every candidate, so it must stop while publication still has its window.
  const historicalUsdBudget = { deadlineMs: maintenanceRunBudget.deadlineMs - 2 * BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS };
  if (!blacklistRuntimeBudgetReached(historicalUsdBudget)) {
    try {
      historicalUsdBackfill = await backfillBlacklistHistoricalUsdFromD1(db, historicalUsdBudget, signal, summaryFence);
      historicalUsdRepair = measuredRepair(historicalUsdBackfill.runtimeBudgetReached);
    } catch (err) {
      historicalUsdRepair = { outcome: "failed", reason: REPAIR_EXCEPTION_REASON };
      logWorkerEventArgs("handler", "warn", "[sync-blacklist] D1 historical USD backfill failed:", err);
    }
  } else {
    historicalUsdRepair = skippedRepair("maintenance-budget-exhausted");
  }
  const prePublicationSubrequestBudgetReached =
    scanSubrequestBudgetReached || blacklistSubrequestBudgetReached(maintenanceRunBudget);
  runtimeBudgetHit ||= counters.currentBalanceCacheCounters.budgetExhausted;
  const coverageFailures = Object.values(scan.coverageVerdicts).filter((verdict) => verdict === "failed").length;
  const assessedAt = Math.floor(Date.now() / 1000);
  const isolatedPartial = coverageFailures === 1 && apiErrors === 1 && contractsSkipped === 0
    && !prePublicationSubrequestBudgetReached && !runtimeBudgetHit && !blacklistRuntimeBudgetReached(runBudget)
    && providerCircuitSkips === 0 && stateConflicts === 0
    ? configStates.find((state) => {
      const failure = apiErrorConfigs.find((entry) => entry.configKey === state.configKey);
      const successClock = assessFreshnessTimestamp(assessedAt, state.lastSucceededAt);
      return state.lastOutcome === "partial" && state.consecutiveFailures === 1
        && successClock.reason === null && successClock.ageSeconds <= BLACKLIST_CONFIG_STALE_AGE_SEC
        && failure?.reason === "partial-coverage" && failure.topicCount != null && failure.topicCount > 0
        && failure.coveredTopicCount === failure.topicCount
        && failure.frontier != null && failure.safeHead != null && failure.previousCursor != null
        && Number.isSafeInteger(failure.frontier) && Number.isSafeInteger(failure.safeHead)
        && failure.frontier > failure.previousCursor && failure.frontier < failure.safeHead
        && configStates.some((peer) => peer.config.chain.chainId === state.config.chain.chainId
          && scan.coverageVerdicts[peer.configKey] === "covered");
    }) : undefined;
  const derivedStatus = deriveSyncBlacklistStatus(apiErrors - (isolatedPartial ? 1 : 0), runtimeBudgetHit, {
    contractsSkipped,
    totalConfigs: scan.shardConfigStates.length,
    incompleteRuntimeConfigs,
    subrequestBudgetHit: prePublicationSubrequestBudgetReached,
  });
  const { oldestSuccessAt, neverSucceeded, onboardingConfigCount } = getOldestBlacklistSuccessAt(configStates);
  const coverageLaggingWithinTolerance = Object.values(scan.coverageVerdicts)
    .filter((verdict) => verdict === "lagging-within-tolerance").length;
  const scanStatus: SyncBlacklistResult["status"] =
    derivedStatus === "ok" &&
    (providerCircuitSkips > 0 || coverageFailures > (isolatedPartial ? 1 : 0) || stateConflicts > 0 || neverSucceeded > 0)
      ? "degraded"
      : derivedStatus;
  const producerSnapshotWindowUnavailable =
    Date.now() + BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS >= maintenanceRunBudget.deadlineMs;

  // Refresh observed totals during catch-up without advancing the full-coverage freshness clock.
  // Neither a scan that ran to its deadline nor a bounded repair tail withholds publication while these checks pass.
  // Scan exhaustion leaves the maintenance reserve intact. Planned config stops are
  // coverage backlog and do not by themselves exhaust the scan budget.
  if (
    blacklistRuntimeBudgetReached(maintenanceRunBudget) ||
    blacklistSubrequestBudgetReached(maintenanceRunBudget) ||
    producerSnapshotWindowUnavailable
  ) {
    producerSnapshotSkipped = true;
  } else {
    let operation = "materializeBlacklistGapMetrics";
    const snapshotNow = Math.floor(Date.now() / 1000);
    const runStartedAtSec = Math.floor(runStartedAtMs / 1000);
    const isShardedRun = scan.shardSelection.shardCount > 1;
    // Configs that did not reach their safe head this run (or off-shard configs
    // beyond the full-cycle SLA) hold the coverage clock back.
    const behindConfigs = configStates
      .filter((state) => {
        if (state.lastSucceededAt == null) return true;
        if (!isShardedRun || scan.shardSelection.selectedKeys.has(state.configKey)) {
          return state.lastSucceededAt < runStartedAtSec;
        }
        return runStartedAtSec - state.lastSucceededAt > CRON_INTERVALS["sync-blacklist"];
      })
      .map((state) => ({
        configKey: state.configKey,
        symbol: state.config.stablecoin,
        chainName: state.config.chain.chainName,
        lastSucceededAt: state.lastSucceededAt,
      }));
    let publicationFailure: { error: unknown } | undefined;
    let gapMetrics: BlacklistGapMetrics | undefined;
    try {
      const failed = await runWithOverloadRetry(async () => {
        if (producerSnapshotAttempts > 0 &&
          Date.now() + BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS >= maintenanceRunBudget.deadlineMs) {
          return publicationFailure;
        }
        producerSnapshotAttempts++;
        operation = "materializeBlacklistGapMetrics";
        const runStatement = createPacedBlacklistStatementRunner({
          idleUntilMs: maintenanceRunBudget.deadlineMs - BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS, signal,
        });
        try {
          if (!gapMetrics) {
            // One gap scan serves both snapshots. It follows this run's repairs and duplicate folding, and the
            // summary fence predates it, so a foreign repair after it supersedes the summary.
            await reconcileBlacklistIdentities(db, signal);
            const gapSnapshot = await materializeBlacklistGapMetrics(
              db, snapshotNow, undefined, oldestSuccessAt, runStatement,
            );
            producerGapMetricSnapshots = gapSnapshot.written;
            gapMetrics = gapSnapshot.metrics;
          }
          operation = "materializeBlacklistSummarySnapshot";
          const summarySnapshot = await materializeBlacklistSummarySnapshot(
            db, snapshotNow, oldestSuccessAt, behindConfigs, summaryFence, onboardingConfigCount,
            { gapMetrics, runStatement },
          );
          producerSummarySnapshot = summarySnapshot.written;
          producerSnapshotReason = summarySnapshot.reason ?? null;
        } catch (error) {
          publicationFailure = { error };
          // Reserve the helper's full resource-window wait, including its maximum jitter.
          if (signal?.aborted || Date.now() + D1_RESOURCE_WINDOW_MS + 1_000 +
            BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS >= maintenanceRunBudget.deadlineMs) {
            return publicationFailure;
          }
          throw error;
        }
      }, 1, signal, { waitOutResourceWindow: true });
      if (failed) throw failed.error;
    } catch (err) {
      producerSnapshotError = toErrorMessage(err);
      producerSnapshotErrorOperation = operation;
      await reportCronProgress(
        onProgress,
        {
          stage: "producer-snapshots",
          itemsDone: configStates.length,
          itemsTotal: configStates.length,
          message: "Failed to materialize blacklist producer snapshots",
          metadata: {
            producerSnapshotError,
            producerSnapshotErrorOperation,
            errorMessage: producerSnapshotError,
          },
        },
        budget,
      );
    }
  }

  let coveragePublicationFailed = false;
  try {
    await publishBlacklistEventCoverage(db, scan, coverageGeneration, maintenanceRunBudget, chainRpcs, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    coveragePublicationFailed = true;
    logWorkerEventArgs("handler", "warn", "[sync-blacklist] Failed to publish blacklist event coverage", error);
  }

  // Recompute after coverage publication so a 2,999 -> 3,000 transition during
  // finalized-header reads is reflected accurately in final run metadata.
  const subrequestBudgetReached =
    scanSubrequestBudgetReached || blacklistSubrequestBudgetReached(maintenanceRunBudget);

  // Final status: publication and repair throws raise ok to degraded, never lower error.
  const failureReasons = [
    ...(coveragePublicationFailed ? ["blacklist-coverage-publication-failed"] : []),
    ...(producerSnapshotReason != null ? [producerSnapshotReason] : []),
    ...(producerSnapshotError != null ? ["blacklist-snapshot-publication-failed"] : []),
    ...(amountRepair.outcome === "failed" ? ["blacklist-evm-amount-repair-failed"] : []),
    ...(tronOrderRepair.outcome === "failed" ? ["blacklist-tron-order-repair-failed"] : []),
    ...(tronAmountRepair.outcome === "failed" ? ["blacklist-tron-amount-repair-failed"] : []),
    ...(debtRepair.outcome === "failed" ? ["blacklist-current-balance-debt-repair-failed"] : []),
    ...(historicalUsdRepair.outcome === "failed" ? ["blacklist-historical-usd-repair-failed"] : []),
  ];
  const status: SyncBlacklistResult["status"] =
    scanStatus === "ok" && failureReasons.length > 0 ? "degraded" : scanStatus;
  const scanReason = scanStatus === "ok" ? null
    : stateConflicts > 0 ? "blacklist-state-conflict"
    : runtimeBudgetHit || prePublicationSubrequestBudgetReached ? "blacklist-budget-exhausted"
    : providerCircuitSkips > 0 ? "blacklist-provider-circuit-open"
    : "blacklist-source-coverage-incomplete";
  const reasons = [...new Set([...(scanReason ? [scanReason] : []), ...failureReasons])];

  const decodeRetryRows = await runWithOverloadRetry(
    () => db.prepare(`
      SELECT substr(remainder, 1, instr(remainder, ':') - 1) AS configKey,
        COUNT(*) FILTER (WHERE quarantined = 0) AS pending,
        COUNT(*) FILTER (WHERE quarantined = 1) AS exhausted
      FROM (SELECT substr(key, length('blacklist:decode-retry:') + 1) AS remainder,
        CASE WHEN json_valid(value) THEN json_extract(value, '$.quarantined') IS 1 ELSE 0 END AS quarantined
        FROM cache WHERE key >= 'blacklist:decode-retry:' AND key < 'blacklist:decode-retry;')
      GROUP BY configKey
    `).all<{ configKey: string; pending: number; exhausted: number }>(),
    3,
    signal,
    { waitOutResourceWindow: true },
  );
  const decodeCounts = (field: "pending" | "exhausted") => Object.fromEntries(
    (decodeRetryRows.results ?? []).filter((row) => row[field] > 0).map((row) => [row.configKey, row[field]]),
  );

  logWorkerEventArgs("handler", "info", `[sync-blacklist] Completed with ${budget.count}/${budget.limit} subrequests`);
  await reportCronProgress(
    onProgress,
    {
      stage: "complete",
      itemsDone: configStates.length,
      itemsTotal: configStates.length,
      message: "Completed blacklist sync",
      metadata: {
        rowsWritten: counters.totalInsertedRows,
        eventsFetched: totalFetchedEvents,
        contractsSkipped,
        apiErrors,
        configsAttempted,
        configsSucceeded,
        coverageFailures,
        stateConflicts,
      },
    },
    budget,
  );
  return {
    status,
    itemCount: counters.totalInsertedRows,
    metadata: JSON.stringify(
      withBudgetMetadata(budget, {
        ...(isolatedPartial || tronAmountBackfill?.pageCapReached ? { quality: {
          reason: isolatedPartial ? "blacklist-isolated-partial-coverage" : tronAmountRepair.reason,
          ...(isolatedPartial ? { configKey: isolatedPartial.configKey } : {}),
        } } : {}),
        outputPublishedAt: status !== "error" && (counters.totalInsertedRows > 0 || configsSucceeded > 0)
          ? oldestSuccessAt : null,
        shardCount: scan.shardSelection.shardCount,
        shardSelectedConfigs: scan.shardConfigStates.length,
        shardBaseQuotaCount: scan.shardSelection.baseQuotaCount,
        shardOverdueCatchUpCount: scan.shardSelection.overdueCatchUpCount,
        shardOnboardingSelectedCount: scan.shardSelection.onboardingSelectedCount,
        totalRosterConfigs: scan.shardSelection.totalRosterCount,
        ...(status !== "ok" ? {
          reason: reasons[0] ?? "blacklist-source-coverage-incomplete",
          ...(failureReasons.length > 0 ? { reasons } : {}),
        } : {}),
        rowsWritten: counters.totalInsertedRows,
        eventsFetched: totalFetchedEvents,
        decodeRetryCounts: decodeCounts("pending"),
        decodeQuarantineCounts: decodeCounts("exhausted"),
        contractsSkipped,
        apiErrors,
        apiErrorConfigs,
        zeroCursorConfigCount: zeroCursorConfigs.length,
        zeroCursorConfigs: zeroCursorConfigs.slice(0, 10),
        configsAttempted,
        configsSucceeded,
        coverageFailures,
        coverageFailureConfigs: scan.coverageFailureConfigs,
        coverageVerdicts: scan.coverageVerdicts,
        coverageLaggingWithinTolerance,
        coverageLagToleranceBlocks: BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS,
        stateConflicts,
        rpcLogConfigs,
        tronRpc: scan.tronRpc,
        providerCircuitSkips,
        etherscanCircuitSkips,
        tronGridCircuitSkips,
        apiErrorClasses,
        coverageOutcomeCounts,
        configLag: scan.configLag,
        blacklistProviderCalls,
        maxProviderSplitDepth,
        providerLimiterLiveConcurrency: BLACKLIST_PROVIDER_LIVE_CONCURRENCY,
        etherscanLimiterRequestsPerSecond: etherscanLimiter.requestsPerSecond ?? null,
        tronLimiterRequestsPerSecond: tronLimiter.requestsPerSecond ?? null,
        amountRepairOutcome: amountRepair.outcome,
        amountRepairReason: amountRepair.reason,
        amountRepairAttempted: amountBackfill?.attempted ?? null,
        amountRepairResolved: amountBackfill?.resolved ?? null,
        amountRepairRetried: amountBackfill?.retried ?? null,
        amountRepairUnrecoverable: amountBackfill?.unrecoverable ?? null,
        amountRepairTailWindowUsed: scanBudgetExhausted,
        amountRepairTailLimit: scanBudgetExhausted ? BLACKLIST_AMOUNT_REPAIR_EXHAUSTED_SCAN_LIMIT : null,
        tronAmountRepairOutcome: tronAmountRepair.outcome,
        tronAmountRepairReason: tronAmountRepair.reason,
        tronAmountRepairAttempted: tronAmountBackfill?.attempted ?? null,
        tronAmountRepairResolved: tronAmountBackfill?.resolved ?? null,
        tronAmountRepairRetried: tronAmountBackfill?.retried ?? null,
        tronAmountRepairParked: tronAmountBackfill?.parked ?? null,
        tronAmountRepairUnrecoverable: tronAmountBackfill?.unrecoverable ?? null,
        tronAmountRepairLimit: tronAmountBackfill?.limit ?? null,
        tronOrderOutcome: tronOrderRepair.outcome,
        tronOrderReason: tronOrderRepair.reason,
        tronOrderBlocksAttempted: tronOrderBackfill?.blocksAttempted ?? null,
        tronOrderPositionsResolved: tronOrderBackfill?.positionsResolved ?? null,
        tronOrderBlocksDeferred: tronOrderBackfill?.blocksDeferred ?? null,
        currentBalanceDebtOutcome: debtRepair.outcome,
        currentBalanceDebtReason: debtRepair.reason,
        currentBalanceDebtPending: balanceDebt?.pending ?? null,
        currentBalanceDebtDrained: balanceDebt?.drained ?? null,
        currentBalanceDebtOldestAgeSec: balanceDebt?.oldestAgeSec ?? null,
        currentBalanceDebtCaptureLimit: MAX_DEBT_DRAIN_CAPTURES,
        currentBalanceDebtWarning: balanceDebt?.warning ?? null,
        historicalUsdRepairOutcome: historicalUsdRepair.outcome,
        historicalUsdRepairReason: historicalUsdRepair.reason,
        historicalUsdUpdated: historicalUsdBackfill?.updated ?? null,
        historicalUsdUnpriced: historicalUsdBackfill?.unpriced ?? null,
        maintenanceRuntimeBudgetMs: SYNC_BLACKLIST_MAINTENANCE_BUDGET_MS,
        scanSubrequestsUsed,
        scanSubrequestBudgetLimit: SYNC_BLACKLIST_SCAN_SUBREQUEST_LIMIT,
        maintenanceSubrequestReserve: SYNC_BLACKLIST_MAINTENANCE_SUBREQUEST_RESERVE,
        runtimeBudgetReached: runtimeBudgetHit,
        scanSubrequestBudgetReached,
        subrequestBudgetReached,
        runtimeBudgetMs: SYNC_BLACKLIST_RUNTIME_BUDGET_MS,
        scanRuntimeBudgetMs: SYNC_BLACKLIST_SCAN_RUNTIME_BUDGET_MS,
        incompleteRuntimeConfigs,
        oldestConfigSuccessAt: oldestSuccessAt,
        oldestConfigSuccessAgeSec:
          oldestSuccessAt == null ? null : Math.max(0, Math.floor(Date.now() / 1000) - oldestSuccessAt),
        configsNeverSucceeded: neverSucceeded,
        onboardingConfigCount,
        enrichAttempted: counters.enrichCounters.attempted,
        enrichSucceeded: counters.enrichCounters.succeeded,
        enrichFailed: counters.enrichCounters.failed,
        currentBalanceCacheUpdated: counters.currentBalanceCacheCounters.updated,
        currentBalanceCacheFailed: counters.currentBalanceCacheCounters.failed,
        currentBalanceCacheSkippedDueBudget: counters.currentBalanceCacheCounters.skippedDueBudget,
        currentBalanceCacheBudgetExhausted: counters.currentBalanceCacheCounters.budgetExhausted,
        currentBalanceCacheDeferredToDebt: counters.currentBalanceCacheCounters.deferredToDebt,
        producerGapMetricSnapshots,
        producerSummarySnapshot,
        producerSnapshotSkipped,
        producerSnapshotAttempts,
        producerSnapshotError,
        producerSnapshotErrorOperation,
        producerSnapshotReason,
        producerSnapshotWindowMs: BLACKLIST_PRODUCER_SNAPSHOT_MIN_WINDOW_MS,
        producerSnapshotWindowUnavailable,
      }),
    ),
  };
}
