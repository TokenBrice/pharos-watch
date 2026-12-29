import { logWorkerEventArgs } from "../lib/structured-log";
import { raceWithTimeout } from "@shared/lib/timeout-signal";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError, RedemptionReadUnavailableError, type AdapterResult, type ReserveAdapterDefinition } from "./reserve-adapters/types";
import { shouldAttemptFetch } from "../lib/circuit-breaker";
import { toErrorMessage } from "@shared/lib/error-utils";
import { throwIfAborted } from "../lib/abort";
import type { ScheduledCheckpointIdentity } from "../lib/scheduled-checkpoint-primitives";
import {
  buildReserveSyncStateRecord,
  breakerKeyForConfig,
  classifyFailure,
  isReserveAdapterAttemptChainError,
  type ConfiguredCoin,
  type LiveReserveConfig,
  type ReserveAttemptFailureSummary,
  type LiveReservePhaseTimings,
} from "./sync-live-reserves-shared";
import {
  beginReserveSyncAttempt,
  createReserveSyncAttemptId,
  didReserveSyncSuccessBecomeAuthoritative,
  finalizeReserveSyncAttempt,
  finalizeReserveSyncSuccess,
  getReserveCompositionRow,
  type ReserveCompositionRecord,
  type ReserveSyncStateRecord,
} from "../lib/live-reserves/store";
import { parseReserveCompositionRow } from "../lib/live-reserves/store-row-decoding";
import type { ReserveSyncAttemptStartRecord } from "../lib/live-reserves/store-shared";
import { adapterFailureCategory, isTransportFailure } from "./reserve-adapters/errors";
import { evaluateReserveAttempt, type ReserveEvaluation } from "./sync-live-reserves-evaluate";
export { createAdapterLatencyCollector } from "./adapter-latency";

export type ReserveCoinSyncStatus = "synced" | "failed" | "skipped";

export interface ReserveCoinSyncResult {
  breakerKey: string;
  status: ReserveCoinSyncStatus;
  attemptStatus?: ReserveSyncStateRecord["lastStatus"];
  breakerOutcome?: boolean;
  /** Present only after this attempt's canonical composition was confirmed authoritative. */
  publishedAt?: number;
  /** Only an acknowledged durable attempt can qualify for a feed review. */
  persistedFailure?: ReserveSyncStateRecord;
  warningMessages: string[];
  hasWarnings: boolean;
  attemptFailureSummaries?: ReserveAttemptFailureSummary[];
  adapterDurationMs: number;
  d1DurationMs: number;
}

export type ReserveAdapterRunner = (
  coin: ConfiguredCoin,
  config: LiveReserveConfig,
  adapter: ReserveAdapterDefinition,
  deadlineMs?: number,
) => Promise<AdapterResult>;

interface ReserveCoinSyncArgs {
  db: D1Database;
  coin: ConfiguredCoin;
  signal: AbortSignal;
  adapter: ReserveAdapterDefinition | null | undefined;
  runAdapter: ReserveAdapterRunner;
  breakerCanFetch: Map<string, boolean>;
  previousState: ReserveSyncStateRecord | null;
  d1FinalizeTimeoutMs: number;
  deadlineMs?: number;
  checkpoint?: ScheduledCheckpointIdentity;
  checkpointProgress?: ReserveSyncAttemptStartRecord["checkpointProgress"];
  stageTimings?: NonNullable<LiveReservePhaseTimings["stages"]>;
  onAttemptStarted?: (attemptId: string) => Promise<void>;
  onAttemptPending?: (attemptId: string) => Promise<void>;
  onAuthoritativeWrite?: (attemptId: string) => Promise<void>;
}

function reserveAttemptBudget(args: ReserveCoinSyncArgs) {
  const deadlineMs = args.deadlineMs ?? Number.POSITIVE_INFINITY;
  const timeStage = async <T>(stage: keyof NonNullable<LiveReservePhaseTimings["stages"]> | null, operation: () => Promise<T>): Promise<T> => {
    if (Date.now() >= deadlineMs) throw new Error("run-budget-exhausted");
    const started = Date.now();
    try {
      const pending = operation();
      return stage === "authoritativeWrite" || !Number.isFinite(deadlineMs)
        ? await pending
        : await raceWithTimeout(pending, Math.max(1, deadlineMs - Date.now()), "run-budget-exhausted");
    } finally {
      if (stage && args.stageTimings) args.stageTimings[stage] += Date.now() - started;
    }
  };
  return { deadlineMs, timeStage };
}

function createReserveAttempt(args: ReserveCoinSyncArgs) {
  const { db, coin, previousState } = args;
  const config = coin.liveReservesConfig!;
  const breakerKey = breakerKeyForConfig(config);
  const prevSuccessAt = previousState?.lastSuccessAt ?? null;
  const prevSuccessAttemptId = previousState?.lastSuccessAttemptId ?? null;
  const attemptId = createReserveSyncAttemptId(coin.id);
  const attemptStartedAt = Math.floor(Date.now() / 1000);
  let adapterDurationMs = 0;
  let d1DurationMs = 0;
  let persistedFailure: ReserveSyncStateRecord | undefined;
  const { deadlineMs, timeStage } = reserveAttemptBudget(args);
  const timedResult = (
    result: Omit<ReserveCoinSyncResult, "adapterDurationMs" | "d1DurationMs">,
  ): ReserveCoinSyncResult => ({
    ...result,
    ...(result.status !== "synced" && persistedFailure ? { persistedFailure } : {}),
    adapterDurationMs, d1DurationMs,
  });

  const recordFailure = async (
    status: ReserveSyncStateRecord["lastStatus"],
    lastError: string | null,
    reason: string,
    warnings: ReserveSyncStateRecord["warnings"] = [],
    metadataExtras?: Record<string, unknown>,
  ) => {
    if (Date.now() >= deadlineMs) return { finalized: false };
    const d1StartedMs = Date.now();
    try {
      const state = buildReserveSyncStateRecord({
        stablecoinId: coin.id,
        config,
        breakerKey,
        previousLastSuccessAt: prevSuccessAt,
        previousLastSuccessAttemptId: prevSuccessAttemptId,
        attemptId,
        now: attemptStartedAt,
        status,
        lastError,
        warnings,
        metadata: {
          reason,
          failureCategory: metadataExtras?.failureCategory ?? classifyFailure(reason, lastError),
          ...(metadataExtras ?? {}),
        },
      });
      const result = await timeStage("failureWrite", () => finalizeReserveSyncAttempt(db, state, args.deadlineMs));
      if (result.finalized) persistedFailure = state;
      return result;
    } catch (error) {
      if (Date.now() < deadlineMs && toErrorMessage(error) !== "run-budget-exhausted") throw error;
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Failure write exceeded budget for ${coin.id}`, error);
      return { finalized: false };
    } finally {
      d1DurationMs += Date.now() - d1StartedMs;
    }
  };

  return {
    args, db, coin, config, breakerKey, attemptId, attemptStartedAt, previousState,
    timeStage, deadlineMs, recordFailure, timedResult,
    addD1Time(startedMs: number) { d1DurationMs += Date.now() - startedMs; },
    setAdapterTime(elapsed: number) { adapterDurationMs = elapsed; },
  };
}

type ReserveAttempt = ReturnType<typeof createReserveAttempt>;

async function beginAttempt(attempt: ReserveAttempt) {
  const { db, coin, args, config, breakerKey, attemptStartedAt, attemptId, timeStage } = attempt;
  // Scheduled begins order checkpoint CAS and domain pending in one transaction.
  // Standalone hooks still precede begin; no adapter runs until durable admission.
  await timeStage("checkpoint", async () => { await args.onAttemptStarted?.(attemptId); });
  const beginStartedMs = Date.now();
  try {
    await timeStage("beginWrite", () => beginReserveSyncAttempt(db, {
      stablecoinId: coin.id,
      adapterKey: config.adapter,
      breakerKey,
      attemptedAt: attemptStartedAt,
      attemptId,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
      deadlineMs: args.deadlineMs,
      checkpoint: args.checkpoint,
      checkpointProgress: args.checkpointProgress,
    }, args.signal));
  } finally {
    attempt.addD1Time(beginStartedMs);
  }
  await timeStage("checkpoint", async () => { await args.onAttemptPending?.(attemptId); });
  // A begin can commit as the job loses its lease; leave it pending for recovery, never read.
  throwIfAborted(args.signal);
}

function retainedSnapshotReader(attempt: ReserveAttempt) {
  const { timeStage, db, coin, previousState } = attempt;
  let retained: ReserveCompositionRecord | null | undefined;
  const readRetained = async () => {
    if (retained !== undefined) return retained;
    const started = Date.now();
    try {
      const row = await timeStage(null, () => getReserveCompositionRow(db, coin.id));
      retained = row ? parseReserveCompositionRow(row, previousState).record : null;
      return retained;
    } finally {
      attempt.addD1Time(started);
    }
  };
  return readRetained;
}

async function persistReserveEvaluation(
  attempt: ReserveAttempt, evaluation: ReserveEvaluation, durationMs: number,
): Promise<ReserveCoinSyncResult> {
  const { args, db, coin, timeStage, deadlineMs, attemptId, breakerKey, recordFailure, timedResult } = attempt;
  if (evaluation.kind !== "publish") {
    const { attemptStatus: status, message, reason, warnings, metadata, kind } = evaluation;
    const { finalized } = await recordFailure(status, message, reason, warnings, metadata);
    if (kind === "withhold" && !finalized) {
      return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
    }
    return timedResult({
      breakerKey,
      status: kind === "withhold" && status === "degraded" ? "synced" : "failed",
      ...(kind === "withhold" ? { attemptStatus: status } : {}),
      ...(finalized && (kind === "withhold" || reason === "source-stale") ? { breakerOutcome: true } : {}),
      warningMessages: warnings.map((warning) => `${coin.id}:${warning.code}`),
      hasWarnings: true,
    });
  }
  const { compositionRecord, successState } = evaluation;
  const { warnings } = compositionRecord;
  let finalizeSucceeded = false;
  let failureAlreadyRecorded = false;
  const finalizeStartedMs = Date.now();
  try {
    throwIfAborted(args.signal);
    const finalizeResult = await timeStage("authoritativeWrite", () => raceWithTimeout(
      finalizeReserveSyncSuccess(
        db,
        compositionRecord,
        successState,
        Math.min(Date.now() + args.d1FinalizeTimeoutMs, deadlineMs),
        args.onAuthoritativeWrite ? () => args.onAuthoritativeWrite!(attemptId) : undefined,
      ),
      Math.max(1, Math.min(args.d1FinalizeTimeoutMs, deadlineMs - Date.now())),
      `D1 write timeout for ${coin.id}`,
    ));
    finalizeSucceeded = finalizeResult.finalized;
  } catch (error) {
    const timeoutMessage = `D1 write timeout for ${coin.id}`;
    if (!(error instanceof Error) || error.message !== timeoutMessage) {
      throw error;
    }

    if (
      await didReserveSyncSuccessBecomeAuthoritative(
        db,
        compositionRecord.stablecoinId,
        compositionRecord.fetchedAt,
        compositionRecord.attemptId,
      )
    ) {
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${timeoutMessage}; authoritative success confirmed by readback`);
      finalizeSucceeded = true;
    }

    if (!finalizeSucceeded) {
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${timeoutMessage}; clearing pending attempt authority`);
      await recordFailure("error", timeoutMessage, "storage-write-timeout", warnings, {
        uncertainWrite: true,
        durationMs,
      });
      failureAlreadyRecorded = true;
    }
  } finally {
    attempt.addD1Time(finalizeStartedMs);
  }

  if (!finalizeSucceeded) {
    if (!failureAlreadyRecorded) {
      await recordFailure(
        "error",
        `Authoritative live reserve finalize rejected for ${coin.id}`,
        "success-finalize-rejected",
        warnings,
        { uncertainWrite: true, durationMs },
      );
    }
    return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
  }

  const warningMessages = warnings.map((warning) => `${coin.id}:${warning.code}`);

  return timedResult({
    breakerKey,
    status: "synced",
    attemptStatus: successState.lastStatus,
    breakerOutcome: true,
    publishedAt: compositionRecord.fetchedAt,
    warningMessages,
    hasWarnings: warningMessages.length > 0,
  });
}

export async function syncReserveCoin(args: ReserveCoinSyncArgs): Promise<ReserveCoinSyncResult> {
  throwIfAborted(args.signal);
  const attempt = createReserveAttempt(args);
  const { coin, db, config, breakerKey, attemptStartedAt, attemptId, previousState, recordFailure, timedResult, timeStage } = attempt;
  const { adapter, runAdapter, breakerCanFetch } = args;
  const prevSuccessAttemptId = previousState?.lastSuccessAttemptId;
  let adapterStartMs: number | null = null;
  let failureStage: "adapter-exception" | "storage-exception" = "storage-exception";
  await beginAttempt(attempt);
  try {
    const canFetch = breakerCanFetch.get(breakerKey)
      ?? await timeStage("breakerRead", () => shouldAttemptFetch(db, breakerKey));
    breakerCanFetch.set(breakerKey, canFetch);
    if (!canFetch) {
      await recordFailure("skipped", null, "circuit-open");
      return timedResult({ breakerKey, status: "skipped", warningMessages: [], hasWarnings: false });
    }

    if (!adapter) {
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Unknown adapter "${config.adapter}" for ${coin.id}`);
      await recordFailure("error", `Unknown adapter: ${config.adapter}`, "unknown-adapter");
      return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
    }

    adapterStartMs = Date.now();
    failureStage = "adapter-exception";
    const result = await runAdapter(coin, config, adapter, args.deadlineMs);
    failureStage = "storage-exception";
    const durationMs = Date.now() - adapterStartMs;
    attempt.setAdapterTime(durationMs);
    const evaluation = await evaluateReserveAttempt({
      coin, adapter, result, durationMs, attemptStartedAt, attemptId, breakerKey, previousState,
      signal: args.signal, readRetained: retainedSnapshotReader(attempt),
    });
    return await persistReserveEvaluation(attempt, evaluation, durationMs);
  } catch (error) {
    logWorkerEventArgs("handler", "error", `[sync-live-reserves] Failed for ${coin.id}:`, error);
    const category = failureStage === "storage-exception" ? "storage-write"
      : isReserveAdapterAttemptChainError(error) ? error.category : adapterFailureCategory(error);
    const extras: Record<string, unknown> = { failureCategory: category };
    let attemptFailureSummaries: ReserveAttemptFailureSummary[] | undefined;
    if (isReserveAdapterAttemptChainError(error)) {
      extras.attemptSummaries = error.attemptSummaries;
      attemptFailureSummaries = error.attemptSummaries;
    }
    if (adapterStartMs !== null) {
      const elapsed = Date.now() - adapterStartMs;
      if (failureStage === "adapter-exception") attempt.setAdapterTime(elapsed);
      extras.durationMs = elapsed;
    }
    // Never revive an older success across an intervening adverse attempt.
    const measured = isReserveAdapterAttemptChainError(error) ? error.cause : error;
    if (measured instanceof RedemptionHoldBlockedError) {
      extras.redemptionHoldBlocked = true;
    } else if (failureStage === "adapter-exception" && adapter?.redemptionTelemetry?.capacity !== "none" &&
        prevSuccessAttemptId && previousState &&
        (previousState.lastAttemptId === prevSuccessAttemptId || previousState.metadata.redemptionReadFailed === true)) {
      const readUnavailableLimited = measured instanceof RedemptionHoldLimitedError
        && measured.cause instanceof RedemptionReadUnavailableError;
      if (measured instanceof RedemptionReadUnavailableError || readUnavailableLimited || isTransportFailure(category)) {
        extras.redemptionReadFailed = true;
      }
      if (extras.redemptionReadFailed && measured instanceof RedemptionHoldLimitedError) {
        // The book failed, but its sibling probe may have disproved the packet a hold would keep serving.
        // A packet that cannot be read back cannot be cleared either.
        let disproved = true;
        try {
          const { exceedsRedemptionLimits } = await import("../lib/redemption-backstop/reserve-reading");
          const row = await timeStage(null, () => getReserveCompositionRow(db, coin.id));
          const packet = row && parseReserveCompositionRow(row, previousState).record?.metadata.redemption;
          disproved = !!packet && exceedsRedemptionLimits(packet, measured.limits);
        } catch (readError) {
          logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Previous redemption unavailable for ${coin.id}`, readError);
        }
        if (disproved) {
          delete extras.redemptionReadFailed;
          extras.redemptionHoldBlocked = true;
        }
      }
    }
    await recordFailure("error", toErrorMessage(error), failureStage, [], extras);
    return timedResult({
      breakerKey,
      status: "failed",
      ...(failureStage === "adapter-exception" && !args.signal.aborted && isTransportFailure(category) ? { breakerOutcome: false } : {}),
      warningMessages: [],
      hasWarnings: false,
      ...(attemptFailureSummaries ? { attemptFailureSummaries } : {}),
    });
  }
}
