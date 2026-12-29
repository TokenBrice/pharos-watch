import { toErrorMessage } from "@shared/lib/error-utils";
// Digest trigger poll slot (every 5 minutes, cron "*/5 * * * *"):
//   If `digest:force-run-request` cache key is set, run its daily or weekly job
//   under scheduled-event wall-clock (15 min). Each job's lease serializes
//   execution with its primary scheduled run; if the lease is held, we
//   preserve the intent for the next poll. Transient failures retain the
//   bounded intent with backoff, while permanent or exhausted failures remain
//   as dead letters for operator inspection. Success clears the intent and
//   persists a `digest:last-trigger-result` key.
//
// The manual trigger HTTP endpoint writes the intent synchronously and returns
// 202; this poll slot is the execution surface. See
// `2026-04-17-daily-digest-root-cause-and-fix-plan.md` for why HTTP
// `ctx.waitUntil` was abandoned.
import {
  buildTelegramCreds,
  buildTwitterCreds,
  missingTelegramCredentialNames,
  missingTwitterCredentialNames,
} from "../../lib/runtime-credentials";
import { drainTelegramDigestOutbox } from "../../telegram/outbox/digest-outbox";
import {
  classifyDigestFailure, DIGEST_TRIGGER_POLL_SURFACE, MAX_ATTEMPTS, processDigestForceRun,
} from "../../cron/digest/force-run-state";
import { DIGEST_DELIVERY_MAX_AGE_SEC } from "../../lib/digest-safety-context";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { formatIsoDate } from "@shared/lib/format";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import type { ScheduledRuntimeContext } from "./context";
import type { CronProgressReporter, CronResult } from "../../lib/cron-logger";
import { recordBudgetObservation, runObservedBudgetTask } from "./observed-budget-task";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  buildScheduledSlotSummary,
  summarizeCronResult,
  summarizeSkippedScheduledJob,
  summarizeThrownScheduledJob,
} from "./slot-summary";
import {
  DIGEST_META_TYPE_SQL,
  NON_BLOCKED_DIGEST_SQL_FILTER,
  NON_INTERNAL_DIGEST_SQL_FILTER,
} from "../../lib/digest-sql-filters";
import { dailyTwitterMarkerKey, reconcileAbandonedTwitterClaims, readRetryableTwitterKeys, weeklyTwitterMarkerKey } from "../../lib/twitter-digest-ledger";
import { runWeeklyRecapForRuntime } from "./weekly-recap-invocation";
import { SCHEDULED_SLOT_PLANS } from "@shared/lib/scheduled-runner-registry";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { SCHEDULED_EVENT_WALL_CLOCK_LIMIT_MS, SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS } from "../../lib/cron-timeouts";
import { runSafetyMapProducerKick } from "../../cron/safety-map-producer-kick";
import { runCronLivenessKickSurface } from "../../cron/cron-liveness-kick";
import { sweepStaleScheduledSlotExecutions } from "../../lib/scheduled-slot-fence";
import { runSlotCatchUpDetection } from "../../lib/scheduled-slot-catch-up";
import { retainUntilDeadline, settleAfterAbort } from "../../lib/cron-abort-settlement";

const TELEGRAM_DIGEST_OUTBOX_DRAIN_SURFACE = "telegram-digest-outbox-drain";
const SAFETY_MAP_PRODUCER_KICK_SURFACE = "safety-map-producer-kick";
const DIGEST_TRIGGER_POLL_BUDGET_ONLY_JOBS = SCHEDULED_SLOT_PLANS.digestTriggerPoll.budgetOnlyJobs?.length ?? 0;
/**
 * Weekly recap generations per edition day, counting the 08:33 slot. A failed
 * weekly (refusal, truncation, blocked quality gate) leaves no non-blocked row,
 * so without a cap every five-minute poll would regenerate and re-bill it for
 * the rest of Monday. Matches the three-attempt bound on forced daily runs.
 */
const WEEKLY_RECAP_MAX_RUNS_PER_EDITION = MAX_ATTEMPTS;
// Give the primary weekly invocation its full budget before recovery can claim its lease.
const WEEKLY_RECAP_RESUME_START_SEC = CRON_SCHEDULE_CADENCES.daily0810Utc.offsetSec
  + SCHEDULED_EVENT_WALL_CLOCK_LIMIT_MS / 1_000;

async function runTelegramDigestOutboxDrain(runtime: ScheduledRuntimeContext): Promise<void> {
  const startedMs = Date.now();
  const creds = buildTelegramCreds(runtime.env);
  if (!creds) {
    await recordBudgetObservation(runtime, TELEGRAM_DIGEST_OUTBOX_DRAIN_SURFACE, startedMs, {
      dueCount: 0,
      processedCount: 0,
      outcome: "skipped",
      skippedReason: "missing-telegram-credentials",
      metadata: { telegramCredentialsConfigured: false },
    });
    return;
  }
  try {
    await runObservedBudgetTask(
      runtime,
      TELEGRAM_DIGEST_OUTBOX_DRAIN_SURFACE,
      (signal) => drainTelegramDigestOutbox(runtime.db, creds, { signal }),
      (summary) => {
        const currentAttemptFailures = summary.pending
          + summary.executionUnknown
          + summary.failedPermanent;
        const unresolved = currentAttemptFailures > 0
          || (summary.retainedExecutionUnknown != null && summary.retainedExecutionUnknown > 0)
          || (summary.retainedFailedPermanent != null && summary.retainedFailedPermanent > 0);
        return {
          dueCount: summary.due,
          processedCount: summary.sent,
          outcome: unresolved ? "degraded" : "ok",
          error: unresolved
            ? `${summary.pending} retryable, ${summary.retainedExecutionUnknown} ambiguous, ${summary.retainedFailedPermanent} permanent`
            : null,
          metadata: { ...summary },
        };
      },
      startedMs,
    );
  } catch (err) {
    const error = toErrorMessage(err);
    logWorkerEvent({ scope: "handler", level: "error", event: "telegram_digest_outbox_drain_failed", message: "Telegram digest outbox drain failed", job: TELEGRAM_DIGEST_OUTBOX_DRAIN_SURFACE, error: err });
    await recordBudgetObservation(runtime, TELEGRAM_DIGEST_OUTBOX_DRAIN_SURFACE, startedMs, {
      dueCount: 0,
      processedCount: 0,
      outcome: "error",
      error,
    });
  }
}

/**
 * Pre-digest Safety Score map producer kick. Outside its window it makes no
 * reads and records nothing; its telemetry interval is therefore one day.
 */
async function runSafetyMapProducerKickSurface(runtime: ScheduledRuntimeContext): Promise<void> {
  const startedMs = Date.now();
  try {
    await runObservedBudgetTask(
      runtime,
      SAFETY_MAP_PRODUCER_KICK_SURFACE,
      (signal) => runSafetyMapProducerKick({
        db: runtime.db,
        nowSec: runtime.slotStartedAt,
        githubToken: runtime.env.GITHUB_PAT,
        signal,
      }),
      (result) => {
        if (result.outcome === null) return null;
        return {
          dueCount: result.action === "current" ? 0 : 1,
          processedCount: result.action === "dispatched" ? 1 : 0,
          outcome: result.outcome,
          skippedReason: result.outcome === "skipped" ? result.action : null,
          error: result.error,
          metadata: {
            action: result.action,
            date: result.date,
            manifestDate: result.manifestDate,
            manifestReason: result.manifestReason,
            dispatches: result.dispatches,
          },
        };
      },
      startedMs,
    );
  } catch (err) {
    logWorkerEvent({ scope: "handler", level: "error", event: "safety_map_producer_kick_failed", message: "Safety map producer kick failed", job: SAFETY_MAP_PRODUCER_KICK_SURFACE, error: err });
    await recordBudgetObservation(runtime, SAFETY_MAP_PRODUCER_KICK_SURFACE, startedMs, {
      dueCount: 0,
      processedCount: 0,
      outcome: "error",
      error: toErrorMessage(err),
    });
  }
}

/**
 * Leased daily-digest work with duplicate-safe recovery. When today already
 * has a publishable row — a prior run generated but left a channel
 * unresolved — delivery resumes from the stored edition; regenerating,
 * forced or not, would mint a duplicate edition. Only when no publishable
 * row exists does the full generation path run. Map availability only changes
 * attachment/prose; it never changes whether delivery is attempted.
 */
async function runDailyDigestWithResume(
  runtime: ScheduledRuntimeContext,
  force: boolean,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
): Promise<CronResult> {
  const { generateDailyDigest, resumeDailyDigestDelivery } = await import("../../cron/daily-digest");
  const twitterCreds = buildTwitterCreds(runtime.env);
  const telegramCreds = buildTelegramCreds(runtime.env);
  const credentialDiagnostics = {
    twitterMissing: missingTwitterCredentialNames(runtime.env),
    telegramMissing: missingTelegramCredentialNames(runtime.env),
  };
  const resumed = await resumeDailyDigestDelivery(
    runtime.db,
    twitterCreds,
    telegramCreds,
    null,
    signal,
    reportProgress,
    credentialDiagnostics,
  );
  if (resumed.kind === "resumed") {
    return {
      itemCount: resumed.alreadyDelivered ? 0 : 1,
      ...(resumed.deliveryComplete ? {} : { status: "degraded" as const }),
      metadata: JSON.stringify({
        reason: resumed.deliveryComplete ? "delivery-completed" : "delivery-not-completed",
        channels: resumed.channels, degradedReasons: resumed.degradedReasons,
      }),
    };
  }
  return generateDailyDigest(
    runtime.db,
    runtime.env.ANTHROPIC_API_KEY ?? null,
    twitterCreds,
    force,
    telegramCreds,
    signal,
    reportProgress,
    credentialDiagnostics,
    // Checked-in daily LLM defaults; see daily-digest-slot.ts.
    undefined,
  );
}

async function hasWeeklyEdition(db: D1Database, dayStart: number): Promise<boolean> {
  const existing = await db
    .prepare(
      `SELECT 1 AS present
         FROM daily_digest
        WHERE generated_at >= ?
          AND generated_at < ?
          AND ${DIGEST_META_TYPE_SQL} = 'weekly'
          AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
          AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
        LIMIT 1`,
    )
    .bind(dayStart, dayStart + DAY_SECONDS)
    .first<{ present: number }>();
  return existing != null;
}

async function runWeeklyResumeIfDue(
  runtime: ScheduledRuntimeContext,
  startedMs: number,
): Promise<ReturnType<typeof buildScheduledSlotSummary> | null> {
  const slotDate = new Date(runtime.slotStartedAt * 1000);
  const secondsIntoDay = slotDate.getUTCHours() * 3_600
    + slotDate.getUTCMinutes() * 60
    + slotDate.getUTCSeconds();
  if (slotDate.getUTCDay() !== 1 || secondsIntoDay < WEEKLY_RECAP_RESUME_START_SEC) {
    return null;
  }
  const dayStart = bucketUnixSecondsToUtcDay(runtime.slotStartedAt);
  if (await hasWeeklyEdition(runtime.db, dayStart)) return null;
  // Window on the scheduled slot, not wall-clock start: a delayed Monday poll
  // executed after midnight still generates Monday's edition and must count.
  const priorRunRows = await runtime.db
    .prepare(
      `SELECT metadata, slot_started_at, started_at
         FROM cron_runs
        WHERE job = 'weekly-recap'
          AND started_at >= ?
          AND status NOT IN ('skipped_neutral', 'skipped_locked')
        ORDER BY started_at DESC
        LIMIT 20`,
    )
    .bind(dayStart)
    .all<{ metadata: string | null; slot_started_at: number | null; started_at: number }>();
  const priorRuns = (priorRunRows.results ?? []).filter((row) => {
    const effectiveAt = row.slot_started_at ?? row.started_at;
    return effectiveAt >= dayStart && effectiveAt < dayStart + DAY_SECONDS;
  });
  if (priorRuns.length >= WEEKLY_RECAP_MAX_RUNS_PER_EDITION
    || priorRuns.some(({ metadata }) => classifyDigestFailure(metadata ?? undefined) === "permanent")) return null;

  let result: CronResult | null = null;
  let caught: unknown = null;
  try {
    result = (await runtime.runLeasedCron("weekly-recap", (signal, reportProgress) =>
      runWeeklyRecapForRuntime(runtime, signal, reportProgress))) ?? null;
  } catch (error) {
    caught = error;
    logWorkerEvent({
      scope: "handler",
      level: "error",
      event: "weekly_recap_resume_failed",
      message: "Missed weekly recap resume failed",
      job: DIGEST_TRIGGER_POLL_SURFACE,
      error,
      metadata: { digestDate: formatIsoDate(runtime.slotStartedAt) },
    });
  }
  const leaseLocked = result?.status === "skipped_locked";
  await recordBudgetObservation(runtime, DIGEST_TRIGGER_POLL_SURFACE, startedMs, {
    dueCount: 1,
    processedCount: leaseLocked ? 0 : 1,
    outcome: caught
      ? "error"
      : leaseLocked
        ? "skipped"
        : result?.status === "degraded" || result?.status === "error"
          ? result.status
          : "ok",
    skippedReason: leaseLocked ? "weekly-recap-lease-locked" : null,
    error: caught ? toErrorMessage(caught) : null,
    metadata: {
      weeklyResume: true,
      digestDate: formatIsoDate(runtime.slotStartedAt),
    },
  });
  return buildScheduledSlotSummary([
    caught
      ? summarizeThrownScheduledJob("weekly-recap", caught)
      : summarizeCronResult("weekly-recap", result),
  ], { budgetOnlyJobs: DIGEST_TRIGGER_POLL_BUDGET_ONLY_JOBS });
}

/** The ledger owns the send fence. Never generate copy or retry an ambiguous send here. */
async function drainTwitterRetries(runtime: ScheduledRuntimeContext, signal?: AbortSignal) {
  const twitterCreds = buildTwitterCreds(runtime.env);
  const now = Math.floor(Date.now() / 1000);
  await reconcileAbandonedTwitterClaims(runtime.db, now, signal);
  if (!twitterCreds) return [];
  const today = bucketUnixSecondsToUtcDay(now);
  const monday = today - ((new Date(today * 1000).getUTCDay() + 6) % 7) * DAY_SECONDS;
  const dailyKey = dailyTwitterMarkerKey(formatIsoDate(today));
  const weeklyKey = weeklyTwitterMarkerKey(formatIsoDate(monday));
  const due = await readRetryableTwitterKeys(runtime.db, [dailyKey, weeklyKey], signal);
  const results = [];
  for (const key of due) {
    signal?.throwIfAborted();
    const kind = key === weeklyKey ? "weekly" : "daily";
    const { readStoredDigest, recoverDigestEdition } = await import("../../cron/digest/publish");
    const row = await readStoredDigest(runtime.db, kind, kind === "weekly" ? monday : today);
    if (!row || now < row.generated_at || now - row.generated_at >= DIGEST_DELIVERY_MAX_AGE_SEC) continue;
    const recovery = await recoverDigestEdition({ db: runtime.db, kind, row, twitterCreds, telegramCreds: null, signal });
    results.push({ kind, ...recovery.channels.twitter });
  }
  return results;
}

async function finishSkippedDigestTriggerPoll(
  runtime: ScheduledRuntimeContext,
  startedMs: number,
  skippedReason: string,
  metadata: Record<string, unknown>,
  options: { neutral?: boolean; resumeWeekly?: boolean } = {},
) {
  if (options.resumeWeekly !== false) {
    const weeklyResume = await runWeeklyResumeIfDue(runtime, startedMs);
    if (weeklyResume) return weeklyResume;
  }
  await runObservedBudgetTask(runtime, DIGEST_TRIGGER_POLL_SURFACE,
    (signal) => drainTwitterRetries(runtime, signal),
    (retries) => ({
      dueCount: retries.length,
      processedCount: retries.length,
      outcome: retries.length ? retries.some(({ disposition }) => disposition !== "delivered") ? "degraded" : "ok" : "skipped",
      skippedReason: retries.length ? null : skippedReason,
      metadata: retries.length ? { ...metadata, twitterRetries: retries } : metadata,
    }),
    startedMs,
  );
  return buildScheduledSlotSummary([
    summarizeSkippedScheduledJob("digest-trigger-poll", skippedReason, options.neutral ? { neutral: true } : undefined),
  ], { budgetOnlyJobs: DIGEST_TRIGGER_POLL_BUDGET_ONLY_JOBS });
}


export async function runDigestTriggerPollSlot(runtime: ScheduledRuntimeContext) {
  const startedMs = Date.now();
  // DB-only control-plane stage, independent of reserve replay/admission.
  // No trigger or fetch capacity is added; every poll gets a bounded turn.
  const sweepDeadlineMs = Math.min(runtime.deadline.platformDeadlineMs, startedMs + 30_000);
  const sweepSignal = AbortSignal.any([
    AbortSignal.timeout(Math.max(0, sweepDeadlineMs - Date.now())),
    ...(runtime.slotSignal ? [runtime.slotSignal] : []),
  ]);
  const sweep = sweepStaleScheduledSlotExecutions(runtime.db, { limit: 10, signal: sweepSignal });
  const observedSweep = sweep.catch((error: unknown) => {
    logWorkerEvent({ scope: "handler", level: "warn", event: "scheduled-slot-sweep-failed",
      message: "Bounded global stale-slot sweep did not complete", metadata: { reason: "scheduled-slot-sweep-failed" }, error });
  });
  const sweepOutcome = await settleAfterAbort(() => sweep, sweepSignal, { platformDeadlineMs: sweepDeadlineMs });
  if (sweepOutcome.status === "aborted") {
    runtime.ctx.waitUntil(retainUntilDeadline(observedSweep,
      Math.min(runtime.deadline.platformDeadlineMs, sweepDeadlineMs + SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS)));
    logWorkerEvent({ scope: "handler", level: "warn", event: "scheduled-slot-sweep-deadline",
      message: "Global stale-slot sweep reached its bounded deadline",
      metadata: { reason: "scheduled-slot-sweep-deadline", sweepDeadlineMs } });
  }
  if (sweepOutcome.status === "fulfilled") {
    logWorkerEvent({ scope: "handler", level: "info", event: "scheduled-slot-sweep",
      message: "Global stale-slot sweep completed", metadata: { ...sweepOutcome.value } });
  }
  runtime.slotSignal?.throwIfAborted();
  // Zero-fetch, after the sweep: a just-reconciled abandonment is armed in the same poll.
  await runSlotCatchUpDetection(runtime.env, {
    host: "digest-poll",
    invocationId: runtime.invocationId ?? `scheduled:digestTriggerPoll:${runtime.slotStartedAt}`,
    signal: runtime.slotSignal,
  });
  runtime.slotSignal?.throwIfAborted();
  await runTelegramDigestOutboxDrain(runtime);
  await runSafetyMapProducerKickSurface(runtime);
  await runCronLivenessKickSurface(runtime);
  const attempt = await processDigestForceRun(runtime, (kind, signal, reportProgress) => kind === "weekly"
    ? runWeeklyRecapForRuntime(runtime, signal, reportProgress)
    : runDailyDigestWithResume(runtime, true, signal, reportProgress));
  if (attempt.kind === "idle") {
    return finishSkippedDigestTriggerPoll(runtime, startedMs, attempt.reason, attempt.metadata, attempt.options);
  }
  if (attempt.kind === "malformed") {
    await recordBudgetObservation(runtime, DIGEST_TRIGGER_POLL_SURFACE, startedMs, {
      dueCount: 1, processedCount: 1, outcome: "error", error: "malformed-payload",
      metadata: { pending: true, deadLettered: true },
    });
    return buildScheduledSlotSummary([
      summarizeSkippedScheduledJob("digest-trigger-poll", "malformed-payload"),
    ], { budgetOnlyJobs: DIGEST_TRIGGER_POLL_BUDGET_ONLY_JOBS });
  }
  await recordBudgetObservation(runtime, DIGEST_TRIGGER_POLL_SURFACE, startedMs, attempt.observation);
  return buildScheduledSlotSummary([
    attempt.caught
      ? summarizeThrownScheduledJob(attempt.job, attempt.caught)
      : summarizeCronResult(attempt.job, attempt.result),
  ], { budgetOnlyJobs: DIGEST_TRIGGER_POLL_BUDGET_ONLY_JOBS });
}
