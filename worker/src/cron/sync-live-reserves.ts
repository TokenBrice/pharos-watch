import { logWorkerEvent, logWorkerEventArgs } from "../lib/structured-log";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { CronProgressReporter, CronResult } from "../lib/cron-logger";
import { sealAcceptedReserveGeneration } from "../lib/accepted-reserve-generation";
import { throwIfAborted } from "../lib/abort";
import { getCircuitRecordsForSources } from "../lib/circuit-breaker";
import { getReserveAdapter, type AdapterContext, type AdapterResult, type ReserveAdapterDefinition } from "./reserve-adapters/index";
import { getRequestResourceSnapshot } from "./reserve-adapters/request";
import { reportCronProgress } from "../lib/cron-progress";
import {
  loadReserveSyncStateMap,
  type ReserveSyncStateRecord,
} from "../lib/live-reserves/store";
import {
  createAdapterLatencyCollector,
  syncReserveCoin,
  type AdapterLatencyCollector,
  type AdapterTelemetryProgress,
} from "./sync-live-reserves-core";
import {
  breakerKeyForConfig,
  CONFIGURED_COINS,
  SYNC_ORDERED_CONFIGURED_COINS,
  type ConfiguredCoin,
  type LiveReserveBreakerOutcome,
  type LiveReserveConfig,
  type LiveReserveDeferredTailOutcome,
  type LiveReservePhaseTimings,
  type LiveReserveQueueCounts,
  LIVE_RESERVE_QUEUE_HASH,
} from "./sync-live-reserves-shared";
import { finalizeReserveSyncRun, type ReserveSyncAttemptFailureGroup } from "./sync-live-reserves-finalize";
import { createReserveAdapterRunner } from "./reserve-adapter-runner";
export { createReserveAdapterRunner } from "./reserve-adapter-runner";
import {
  recordDeferredTail,
  selectConfiguredCoinRunQueue,
} from "./sync-live-reserves-run-state";
import {
  resolveLiveReserveSyncBudgetConfig,
  type LiveReserveSyncBudgetConfig,
} from "./sync-live-reserves-config";
import {
  advanceLiveReserveCheckpoint,
  loadLiveReserveCheckpoint,
} from "../lib/reserve-checkpoint";
import type { ScheduledCheckpointIdentity } from "../lib/scheduled-checkpoint-primitives";
import {
  didReserveSyncAttemptBecomeAuthoritative,
} from "../lib/live-reserves/store";
import { createD1CostTracker } from "../lib/d1-cost";
import { resolveReserveFeedReviews } from "../lib/reserve-feed-reviews";

interface ReserveCoinQueueResult {
  degraded: number | null;
  counts: LiveReserveQueueCounts;
  warningMessages: string[];
  coinsWithErrors: string[];
  coinsWithWarnings: string[];
  breaker: LiveReserveBreakerOutcome;
  deferredTail: LiveReserveDeferredTailOutcome;
  attemptFailureSummaries: ReserveSyncAttemptFailureGroup[];
  persistedFailures: ReserveSyncStateRecord[];
  phaseTimings: Pick<LiveReservePhaseTimings, "adapter" | "d1CoinPersistence" | "stages">;
}

async function reportLiveReserveProgress(
  reportProgress: CronProgressReporter | undefined,
  update: {
    stage: string;
    message: string;
    itemsDone: number;
    itemsTotal: number;
    synced: number;
    failed: number;
    skipped: number;
    currentCoinId?: string;
    currentAdapter?: string;
    currentBreakerKey?: string;
    adapterTelemetryProgress: AdapterTelemetryProgress;
  },
): Promise<void> {
  await reportCronProgress(reportProgress, {
    stage: update.stage,
    message: update.message,
    itemsDone: update.itemsDone,
    itemsTotal: update.itemsTotal,
    metadata: {
      synced: update.synced,
      failed: update.failed,
      skipped: update.skipped,
      adapterTelemetryProgress: update.adapterTelemetryProgress,
      ...(update.currentCoinId ? { currentCoinId: update.currentCoinId } : {}),
      ...(update.currentAdapter ? { currentAdapter: update.currentAdapter } : {}),
      ...(update.currentBreakerKey ? { currentBreakerKey: update.currentBreakerKey } : {}),
    },
  });
}

async function runReserveCoinQueue(args: {
  db: D1Database;
  signal: AbortSignal;
  orderedCoins: readonly ConfiguredCoin[];
  runStartedMs: number;
  runAdapter: (
    coin: ConfiguredCoin,
    config: LiveReserveConfig,
    adapter: ReserveAdapterDefinition,
    deadlineMs?: number,
  ) => Promise<AdapterResult>;
  syncStates: Map<string, ReserveSyncStateRecord>;
  budgetConfig: LiveReserveSyncBudgetConfig;
  reportProgress?: CronProgressReporter;
  checkpoint?: ScheduledCheckpointIdentity;
  startIndex: number;
  recovering: boolean;
  fullQueue: readonly ConfiguredCoin[];
  telemetry: AdapterLatencyCollector;
}): Promise<ReserveCoinQueueResult> {
  let degraded: number | null = 0;
  const counts: LiveReserveQueueCounts = {
    synced: 0,
    failed: 0,
    persistenceFailed: 0,
    skipped: 0,
    circuitSkipped: 0,
    deferredSkipped: 0,
    deferredCoins: 0,
    attemptedCoins: 0,
  };
  let deferredTail: LiveReserveDeferredTailOutcome = {
    nextCursorStablecoinId: null,
    cursorTailState: null,
    cursorRecordedAt: null,
    cursorTailCompletedAt: null,
    cursorTailFailedAt: null,
    cursorTailError: null,
    runBudgetTruncationCount: 0,
  };
  const warningMessages: string[] = [];
  const coinsWithErrors: string[] = [];
  const coinsWithWarnings: string[] = [];
  const attemptFailureSummaries: ReserveCoinQueueResult["attemptFailureSummaries"] = [];
  const persistedFailures: ReserveSyncStateRecord[] = [];
  const reviewCandidates = resolveReserveFeedReviews(Math.floor(Date.now() / 1000)).activeById;
  const breakerKeys = new Set<string>();
  const breakerOutcomes = new Map<string, boolean>();
  const breakerCanFetch = new Map<string, boolean>();
  // One authoritative allowlist read per slice. Only closed or successfully
  // observed missing rows bypass per-key reads; open/half-open/invalid records
  // still use shouldAttemptFetch at admission, including its probe mutations.
  const configuredBreakerKeys = [...new Set(args.orderedCoins.map((coin) => breakerKeyForConfig(coin.liveReservesConfig!)))];
  const breakerReadStartedMs = Date.now();
  try {
    const { records, invalidSources } = await getCircuitRecordsForSources(args.db, configuredBreakerKeys);
    const invalidBreakerKeys = new Set(invalidSources);
    for (const key of configuredBreakerKeys) {
      if (!invalidBreakerKeys.has(key) && (!records[key] || records[key].state === "closed")) {
        breakerCanFetch.set(key, true);
      }
    }
  } catch (error) {
    throwIfAborted(args.signal);
    // A failed bulk read grants nothing: use the original per-key admission.
    logWorkerEventArgs("handler", "warn",
      `[sync-live-reserves] Breaker preload failed; retaining per-key admission: ${toErrorMessage(error)}`);
  }
  const breakerPreloadMs = Date.now() - breakerReadStartedMs;
  const total = args.orderedCoins.length;
  const phaseTimings = { adapter: 0, d1CoinPersistence: 0, stages: {
    checkpoint: 0, breakerRead: breakerPreloadMs, beginWrite: 0, failureWrite: 0, authoritativeWrite: 0, progress: 0,
  } };
  let lastProgressAtMs = 0;
  let lastProgressItemsDone = -1;
  let checkpointBoundaryAdvanced = false;

  const queueStartedMs = Date.now();
  for (const [index, coin] of args.orderedCoins.entries()) {
    throwIfAborted(args.signal);
    const globalIndex = args.startIndex + index;
    const elapsedMs = Date.now() - args.runStartedMs;
    const budgetRemaining = args.budgetConfig.runBudgetMs - elapsedMs;
    // A slice that reserves admission headroom (the four-hourly producer) stops
    // here, leaving its untouched suffix on the checkpoint frontier.
    const workRemaining = args.budgetConfig.workBudgetMs - elapsedMs;
    const observedMsPerCoin = counts.attemptedCoins > 0
      ? (Date.now() - queueStartedMs) / counts.attemptedCoins
      : 0;
    const admissionMarginMs = Math.max(args.budgetConfig.minimumAttemptBudgetMs, observedMsPerCoin * 2
      + args.budgetConfig.d1FinalizeTimeoutMs + args.budgetConfig.finalizationMarginMs);
    // Only a real run-budget/deadline stop is a truncation. The four-hourly
    // producer stops earlier by design and hands the suffix to continuation.
    const workBudgetYield = budgetRemaining >= admissionMarginMs
      && workRemaining < admissionMarginMs
      && counts.attemptedCoins < args.budgetConfig.maxCoinsPerSlice;
    if (budgetRemaining < admissionMarginMs || workRemaining < admissionMarginMs
      || counts.attemptedCoins >= args.budgetConfig.maxCoinsPerSlice) {
      if (workBudgetYield) {
        logWorkerEventArgs("handler", "info",
          `[sync-live-reserves] Work budget horizon reached at coin ${index}/${total}, deferring remaining to continuation`,
        );
      } else {
        logWorkerEventArgs("handler", "warn",
          `[sync-live-reserves] Run budget exhausted at coin ${index}/${total}, deferring remaining`,
        );
      }
      if (args.checkpoint) {
        const checkpointStartedMs = Date.now();
        await advanceLiveReserveCheckpoint(args.db, args.checkpoint, {
          nextItemKey: coin.id,
          itemsDone: globalIndex,
          ...(args.recovering
            ? { recoveryLeaseUntil: Math.floor(Date.now() / 1000) + 15 * 60 }
            : {}),
        });
        phaseTimings.stages.checkpoint += Date.now() - checkpointStartedMs;
        checkpointBoundaryAdvanced = true;
      }
      const remainingCoins = args.orderedCoins.slice(index);
      const attemptedAt = Math.floor(Date.now() / 1000);
      if (args.checkpoint) {
        // The frontier is the only continuation ledger. Untouched coins are
        // not failed/skipped attempts and must retain their prior source health.
        counts.deferredCoins = remainingCoins.length;
        deferredTail = {
          ...deferredTail,
          nextCursorStablecoinId: coin.id,
          cursorRecordedAt: attemptedAt,
          runBudgetTruncationCount: workBudgetYield ? 0 : 1,
        };
        break;
      }
      try {
        const deferred = await recordDeferredTail(
          args.db,
          remainingCoins,
          attemptedAt,
          args.signal,
        );
        for (const key of deferred.additionalBreakerKeys) {
          breakerKeys.add(key);
        }
        counts.deferredCoins = deferred.counts.deferredCoins;
        deferredTail = deferred.deferredTail;
      } catch (error) {
        for (const remaining of remainingCoins) {
          breakerKeys.add(breakerKeyForConfig(remaining.liveReservesConfig!));
        }
        counts.deferredCoins = remainingCoins.length;
        deferredTail = {
          nextCursorStablecoinId: remainingCoins[0]?.id ?? null,
          cursorTailState: "incomplete",
          cursorRecordedAt: attemptedAt,
          cursorTailCompletedAt: null,
          cursorTailFailedAt: Math.floor(Date.now() / 1000),
          cursorTailError: toErrorMessage(error),
          runBudgetTruncationCount: remainingCoins.length > 0 ? 1 : 0,
        };
      }
      counts.skipped += counts.deferredCoins;
      counts.deferredSkipped += counts.deferredCoins;
      break;
    }

    const config = coin.liveReservesConfig!;
    const breakerKey = breakerKeyForConfig(config);
    breakerKeys.add(breakerKey);

    const shouldReportProgress =
      index === 0
      || globalIndex - lastProgressItemsDone >= 10
      || Date.now() - lastProgressAtMs >= 15_000;
    if (shouldReportProgress) {
      const progressStartedMs = Date.now();
      await reportLiveReserveProgress(args.reportProgress, {
        stage: "syncing",
        message: `Syncing ${coin.id}`,
        itemsDone: globalIndex,
        itemsTotal: args.fullQueue.length,
        synced: counts.synced,
        failed: counts.failed,
        skipped: counts.skipped,
        currentCoinId: coin.id,
        currentAdapter: config.adapter,
        currentBreakerKey: breakerKey,
        adapterTelemetryProgress: args.telemetry.progress(),
      });
      lastProgressAtMs = Date.now();
      phaseTimings.stages.progress += Date.now() - progressStartedMs;
      lastProgressItemsDone = globalIndex;
    }

    const result = await syncReserveCoin({
      db: args.db,
      coin,
      signal: args.signal,
      adapter: getReserveAdapter(config.adapter),
      breakerCanFetch,
      runAdapter: (attemptCoin, attemptConfig, adapter, deadlineMs) =>
        args.runAdapter(attemptCoin, attemptConfig, adapter, (deadlineMs ?? Infinity) - args.budgetConfig.d1FinalizeTimeoutMs),
      previousState: args.syncStates.get(coin.id) ?? null,
      d1FinalizeTimeoutMs: args.budgetConfig.d1FinalizeTimeoutMs,
      deadlineMs: args.runStartedMs + Math.min(
        args.budgetConfig.runBudgetMs - args.budgetConfig.finalizationMarginMs,
        args.budgetConfig.workBudgetMs,
      ),
      checkpoint: args.checkpoint,
      stageTimings: phaseTimings.stages,
      checkpointProgress: args.checkpoint ? {
        itemsDone: globalIndex,
        itemsTotal: args.fullQueue.length,
        ...(args.recovering
          ? { recoveryLeaseUntil: Math.floor(Date.now() / 1000) + 15 * 60 }
          : {}),
      } : undefined,
    });
    counts.attemptedCoins++;
    // A warning may be informational. Older producers omit the persisted status on sync.
    const attemptStatus = result.persistedFailure?.lastStatus ?? result.attemptStatus;
    if (attemptStatus === "degraded" && degraded != null) degraded++;
    if (attemptStatus == null && result.status === "synced" && result.hasWarnings) degraded = null;
    phaseTimings.adapter += result.adapterDurationMs;
    phaseTimings.d1CoinPersistence += result.d1DurationMs;
    if (result.persistedFailure && reviewCandidates.has(coin.id)) persistedFailures.push(result.persistedFailure);

    if (result.status === "synced") {
      counts.synced++;
      if (result.publishedAt != null) {
        counts.latestPublishedAt = Math.max(counts.latestPublishedAt ?? 0, result.publishedAt);
      }
    } else if (result.status === "skipped") {
      counts.skipped++;
      counts.circuitSkipped++;
    } else {
      counts.failed++;
      // Only confirmed feed failures qualify for the share budget; uncertain
      // writes and operational budget failures retain their execution grading.
      const failure = result.persistedFailure;
      if (!failure || failure.metadata.uncertainWrite === true
        || failure.metadata.failureCategory === "storage-write"
        || failure.metadata.failureCategory === "run-budget-exhausted") {
        counts.persistenceFailed++;
      }
      coinsWithErrors.push(coin.id);
      if (result.attemptFailureSummaries) {
        attemptFailureSummaries.push({
          stablecoinId: coin.id,
          adapter: config.adapter,
          attempts: result.attemptFailureSummaries,
        });
      }
    }

    if (result.hasWarnings) {
      coinsWithWarnings.push(coin.id);
      warningMessages.push(...result.warningMessages);
    }

    if (
      result.breakerOutcome === false
      || (result.breakerOutcome === true && breakerOutcomes.get(breakerKey) !== false)
    ) {
      breakerOutcomes.set(breakerKey, result.breakerOutcome);
    }

  }

  if (args.checkpoint && args.orderedCoins.length > 0 && !checkpointBoundaryAdvanced) {
    const checkpointStartedMs = Date.now();
    await advanceLiveReserveCheckpoint(args.db, args.checkpoint, {
      nextItemKey: null,
      itemsDone: args.startIndex + args.orderedCoins.length,
      ...(args.recovering
        ? { recoveryLeaseUntil: Math.floor(Date.now() / 1000) + 15 * 60 }
        : {}),
    });
    phaseTimings.stages.checkpoint += Date.now() - checkpointStartedMs;
  }

  return {
    degraded,
    counts,
    warningMessages,
    coinsWithErrors,
    coinsWithWarnings,
    breaker: { breakerKeys, breakerOutcomes },
    deferredTail,
    attemptFailureSummaries,
    persistedFailures,
    phaseTimings,
  };
}

export async function syncLiveReserves(
  db: D1Database,
  signal: AbortSignal,
  adapterCtx?: AdapterContext,
  reportProgress?: CronProgressReporter,
  budgetOverrides?: Partial<LiveReserveSyncBudgetConfig>,
  checkpointIdentity?: ScheduledCheckpointIdentity,
): Promise<CronResult> {
  const d1Cost = createD1CostTracker(db, ["outer-cron-lifecycle-excluded"]);
  db = d1Cost.db;
  const runStartedAt = Math.floor(Date.now() / 1000);
  const runStartedMs = Date.now();
  const budgetConfig = resolveLiveReserveSyncBudgetConfig(budgetOverrides);
  let checkpoint = checkpointIdentity
    ? await loadLiveReserveCheckpoint(db, checkpointIdentity)
    : null;
  if (checkpointIdentity && !checkpoint) {
    throw new Error("live reserve checkpoint missing");
  }
  if (checkpoint && checkpoint.queueHash !== LIVE_RESERVE_QUEUE_HASH) {
    throw new Error(
      `live reserve queue hash changed (${checkpoint.queueHash} -> ${LIVE_RESERVE_QUEUE_HASH}); refusing unsafe suffix replay`,
    );
  }
  let checkpointResumeId = checkpoint?.nextItemKey ?? null;
  if (checkpoint && checkpointResumeId && checkpoint.currentDomainAttemptId) {
    const authoritative = await didReserveSyncAttemptBecomeAuthoritative(
      db,
      checkpointResumeId,
      checkpoint.currentDomainAttemptId,
    );
    if (authoritative) {
      const completedIndex = SYNC_ORDERED_CONFIGURED_COINS.findIndex((coin) => coin.id === checkpointResumeId);
      if (completedIndex < 0) {
        throw new Error(`live reserve checkpoint item ${checkpointResumeId} no longer exists in the queue`);
      }
      checkpointResumeId = SYNC_ORDERED_CONFIGURED_COINS[completedIndex + 1]?.id ?? null;
      await advanceLiveReserveCheckpoint(db, checkpointIdentity!, {
        nextItemKey: checkpointResumeId,
        itemsDone: completedIndex + 1,
        ...(checkpoint.state === "recovering"
          ? { recoveryLeaseUntil: Math.floor(Date.now() / 1000) + 15 * 60 }
          : {}),
      });
      checkpoint = { ...checkpoint, nextItemKey: checkpointResumeId, currentDomainAttemptId: null, itemsDone: completedIndex + 1 };
    }
  }
  // A checkpoint's next-item pointer is the sole run-level resume mechanism.
  // A resumed run processes only the deferred suffix and does not wrap back to
  // the high-priority head; once the suffix completes, checkpoint finalization
  // clears the pointer and the next scheduled run starts from the queue head.
  const fullQueueTotal = SYNC_ORDERED_CONFIGURED_COINS.length;
  const checkpointResumeIndex = checkpointResumeId
    ? SYNC_ORDERED_CONFIGURED_COINS.findIndex((coin) => coin.id === checkpointResumeId)
    : checkpoint && checkpoint.itemsDone >= fullQueueTotal
      ? fullQueueTotal
      : 0;
  if (checkpointResumeId && checkpointResumeIndex < 0) {
    throw new Error(`live reserve checkpoint item ${checkpointResumeId} no longer exists in the queue`);
  }
  const startIndex = checkpointResumeIndex;
  const effectiveResumeId = startIndex > 0
    ? SYNC_ORDERED_CONFIGURED_COINS[startIndex]?.id ?? null
    : null;
  const orderedCoins = startIndex >= fullQueueTotal
    ? []
    : selectConfiguredCoinRunQueue(SYNC_ORDERED_CONFIGURED_COINS, effectiveResumeId);
  const syncStates = await loadReserveSyncStateMap(db, CONFIGURED_COINS.map((coin) => coin.id));
  const setupPhaseMs = Date.now() - runStartedMs;
  const telemetry = createAdapterLatencyCollector();
  const requestCache = adapterCtx?.requestCache ?? new Map<string, Promise<unknown>>();
  const previousRequestCacheObserver = adapterCtx?.onRequestCache;
  const effectiveAdapterCtx: AdapterContext = {
    db,
    ...(adapterCtx ?? {}),
    requestCache,
    onRequestCache: (event) => {
      if (event.hit) telemetry.recordRequestCacheHit();
      else telemetry.recordRequestCacheMiss();
      previousRequestCacheObserver?.(event);
    },
  };
  if (effectiveAdapterCtx.db && effectiveAdapterCtx.db !== db) {
    effectiveAdapterCtx.db = d1Cost.wrapDatabase(effectiveAdapterCtx.db);
  }
  const resourceAwareReporter: CronProgressReporter | undefined = reportProgress
    ? (update) => reportProgress({
      ...update,
      metadata: {
        ...(update.metadata ?? {}),
        resourcePressure: getRequestResourceSnapshot(effectiveAdapterCtx, update.stage ?? "reserve-sync"),
      },
    }) : undefined;
  const cohortTotal = orderedCoins.length;

  await reportLiveReserveProgress(resourceAwareReporter, {
    stage: "setup",
    message: effectiveResumeId
      ? `Loaded live reserve sync state (resuming at ${effectiveResumeId})`
      : "Loaded live reserve sync state",
    itemsDone: Math.max(0, startIndex),
    itemsTotal: fullQueueTotal,
    synced: 0,
    failed: 0,
    skipped: 0,
    adapterTelemetryProgress: telemetry.progress(),
  });

  const runAdapter = createReserveAdapterRunner({
    signal,
    adapterCtx: effectiveAdapterCtx,
    adapterTimeoutMs: budgetConfig.adapterTimeoutMs,
    telemetry,
  });
  const queueResult = await runReserveCoinQueue({
    db,
    signal,
    orderedCoins,
    runStartedMs,
    runAdapter,
    syncStates,
    budgetConfig,
    reportProgress: resourceAwareReporter,
    checkpoint: checkpointIdentity,
    startIndex: Math.max(0, startIndex),
    recovering: checkpoint?.state === "recovering",
    fullQueue: SYNC_ORDERED_CONFIGURED_COINS,
    telemetry,
  });

  const result = await finalizeReserveSyncRun({
    db,
    signal,
    total: cohortTotal,
    runStartedAt,
    runStartedMs,
    reportProgress: resourceAwareReporter,
    budgetConfig,
    ...queueResult,
    phaseTimings: {
      setup: setupPhaseMs,
      queue: Date.now() - runStartedMs - setupPhaseMs,
      ...queueResult.phaseTimings,
    },
    cohortItemsDoneBeforeRun: Math.max(0, startIndex),
    cohortGradingBeforeRun: checkpoint?.cohortGrading,
    checkpointIdentity,
    checkpointOwned: checkpointIdentity != null,
    adapterLatency: telemetry.finalize(),
    adapterTelemetryProgress: telemetry.progress(),
  });
  const parsedMetadata: unknown = JSON.parse(result.metadata ?? "{}");
  const metadata: Record<string, unknown> = parsedMetadata && typeof parsedMetadata === "object" && !Array.isArray(parsedMetadata)
    ? Object.fromEntries(Object.entries(parsedMetadata))
    : {};
  const finalizationDeadlineMs = typeof metadata.finalizationDeadlineMs === "number" ? metadata.finalizationDeadlineMs : undefined;
  if (checkpointIdentity && queueResult.counts.deferredCoins === 0) {
    const accepted = await sealAcceptedReserveGeneration(
      db, checkpointIdentity, LIVE_RESERVE_QUEUE_HASH, CONFIGURED_COINS.map((coin) => coin.id), result,
      undefined, { signal, deadlineMs: finalizationDeadlineMs },
    );
    if (accepted) {
      metadata.acceptedReserveGenerationId = accepted.generationId;
      metadata.acceptedReserveContentSha256 = accepted.contentSha256;
    }
  }
  const { attemptedCoins, synced, failed, circuitSkipped, deferredCoins } = queueResult.counts;
  logWorkerEvent({
    scope: "handler", level: "info", job: "sync-live-reserves", event: "reserve_sync_slice_complete",
    message: "Live reserve sync slice completed", status: result.status,
    metadata: {
      wallTimeMs: Date.now() - runStartedMs, startIndex, coinCount: cohortTotal, admitted: attemptedCoins,
      synced, degraded: queueResult.degraded, errors: failed, circuitSkipped, deferredCoins,
    },
  });
  return {
    ...result,
    metadata: JSON.stringify({
      ...metadata,
      d1Cost: d1Cost.snapshot(),
      resourcePressure: getRequestResourceSnapshot(effectiveAdapterCtx, "terminal"),
    }),
  };
}
