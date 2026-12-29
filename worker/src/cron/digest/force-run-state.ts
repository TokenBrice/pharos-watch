import { z } from "zod";
import { toErrorMessage } from "@shared/lib/error-utils";
import { DigestKindSchema, type DigestKind } from "@shared/types/digest";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import {
  DIGEST_FORCE_RUN_CACHE_KEY,
  isValidDigestForceRunRequestedAt,
  isValidDigestForceRunRequestedAtMs,
  type DigestForceRunRequest,
  type DigestForceRunState,
} from "../../lib/digest-force-run";
import { getCache, setCache } from "../../lib/db-cache";
import { logWorkerEvent } from "../../lib/structured-log";
import { parseJsonObjectWithSchema } from "../../lib/json-parse";
import type { BudgetSurfaceTelemetryInput } from "../../lib/budget-surface-telemetry";
import type { CronProgressReporter, CronResult } from "../../lib/cron-logger";
import type { ScheduledRuntimeContext } from "../../handlers/scheduled/context";

const DIGEST_LAST_TRIGGER_RESULT_CACHE_KEY = "digest:last-trigger-result";
export const DIGEST_TRIGGER_POLL_SURFACE = "digest-trigger-poll";
export const MAX_ATTEMPTS = 3;
/**
 * A `running` state is only reclaimable after the scheduled invocation budget.
 * Each start consumes its attempt durably before work, including starts whose
 * isolate terminates before the post-run handler.
 */
const DIGEST_FORCE_RUN_RUNNING_DEADLINE_SEC = 15 * 60;

function isDigestForceRunState(value: unknown): value is DigestForceRunState {
  return value === "pending"
    || value === "running"
    || value === "succeeded"
    || value === "failed_transient"
    || value === "dead_letter";
}

/** Persisted request envelope; every field is checked by hand below because legacy payloads omit the retry fields. */
const DigestForceRunPayloadSchema = z.object({
  kind: z.unknown().optional(),
  requestedAt: z.unknown().optional(),
  requestedAtMs: z.unknown().optional(),
  requestId: z.unknown().optional(),
  attempts: z.unknown().optional(),
  nextAttemptAt: z.unknown().optional(),
  state: z.unknown().optional(),
  lastError: z.unknown().optional(),
});

function parseForceRunPayload(value: string): DigestForceRunRequest | null {
  const parsed = parseJsonObjectWithSchema(value, DigestForceRunPayloadSchema);
  if (!parsed) return null;
  const kind = DigestKindSchema.safeParse(parsed.kind === undefined ? "daily" : parsed.kind);
  if (!kind.success || !isValidDigestForceRunRequestedAt(parsed.requestedAt)
    || typeof parsed.requestId !== "string"
    || parsed.requestId.length === 0) {
    return null;
  }
  const requestedAtMs = parsed.requestedAtMs === undefined
    ? undefined
    : isValidDigestForceRunRequestedAtMs(parsed.requestedAt, parsed.requestedAtMs)
      ? parsed.requestedAtMs
      : null;
  if (requestedAtMs === null) return null;
  if (parsed.attempts == null && parsed.nextAttemptAt == null && parsed.state == null && parsed.lastError == null) {
    return {
      kind: kind.data,
      requestedAt: parsed.requestedAt,
      ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
      requestId: parsed.requestId,
      attempts: 0,
      nextAttemptAt: parsed.requestedAt,
      state: "pending",
      lastError: null,
    };
  }
  if (typeof parsed.attempts !== "number"
    || !Number.isInteger(parsed.attempts)
    || parsed.attempts < 0
    || parsed.attempts > MAX_ATTEMPTS
    || typeof parsed.nextAttemptAt !== "number"
    || !Number.isFinite(parsed.nextAttemptAt)
    || !isDigestForceRunState(parsed.state)
    || (parsed.lastError !== null && typeof parsed.lastError !== "string")) {
    return null;
  }
  return {
    kind: kind.data,
    requestedAt: parsed.requestedAt,
    ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
    requestId: parsed.requestId,
    attempts: parsed.attempts,
    nextAttemptAt: parsed.nextAttemptAt,
    state: parsed.state,
    lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
  };
}

async function replaceForceRunRequest(
  db: D1Database,
  expectedValue: string,
  request: DigestForceRunRequest,
  timestamp: number,
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")
    .bind(JSON.stringify(request), timestamp, DIGEST_FORCE_RUN_CACHE_KEY, expectedValue)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

function boundedErrorMessage(value: string): string {
  return value.slice(0, 500);
}

const DigestFailureMetadata = z.object({
  reason: z.string().optional(),
  channels: z.record(z.string(), z.object({ status: z.string().optional(), disposition: z.string().optional() })).optional(),
});

export function classifyDigestFailure(metadata?: string, thrown?: unknown): "permanent" | "queued" | "transient" {
  if (thrown) {
    // Only actual thrown errors lack structured cron metadata. Never match
    // diagnostics, excerpts, numbers, or a sibling provider inside JSON.
    return /\b(?:validation|invalid|unauthorized|forbidden|authentication|permission denied|api key|bad request|40[013])\b/i.test(toErrorMessage(thrown))
      ? "permanent" : "transient";
  }
  const parsed = parseJsonObjectWithSchema(metadata, DigestFailureMetadata);
  const reason = parsed?.reason ?? "";
  const channels = Object.values(parsed?.channels ?? {});
  if (["blocking-quality-issues", "quality-gate", "anthropic-refusal", "unbound-safety-copy", "execution_unknown",
    "failed_permanent", "missing-api-key"].includes(reason)
    || channels.some(({ disposition, status }) => disposition === "terminal-unsent"
      || status?.includes("execution_unknown") || status?.includes("failed_permanent") || status === "skipped: quality-gate")) {
    return "permanent";
  }
  const queued = (value: string) => value.startsWith("queued:") || value === "outbox-pending" || value === "outbox-sending";
  if (queued(reason) || channels.some(({ status }) => queued(status ?? ""))) return "queued";
  return "transient";
}

function resultFailureMessage(result: CronResult | null, job: string): string {
  return parseJsonObjectWithSchema(result?.metadata, DigestFailureMetadata)?.reason
    ?? (result?.metadata || `${job} returned status ${result?.status ?? "unknown"}`);
}

function idle(reason: string, metadata: Record<string, unknown>, options?: { neutral?: boolean; resumeWeekly?: boolean }) {
  return { kind: "idle", reason, metadata, options } as const;
}

type ForceRunObservation = Omit<BudgetSurfaceTelemetryInput, "surface" | "producer" | "durationMs">;
type ForceRunOutcome =
  | ReturnType<typeof idle>
  | { kind: "malformed" }
  | { kind: "finished"; job: string; result: CronResult | null; caught: unknown; observation: ForceRunObservation };

/** Claim only inside the job lease and fence every transition against the exact prior intent. */
export async function processDigestForceRun(
  runtime: Pick<ScheduledRuntimeContext, "db" | "slotStartedAt" | "runLeasedCron">,
  execute: (kind: DigestKind, signal: AbortSignal, reportProgress: CronProgressReporter) => Promise<CronResult>,
): Promise<ForceRunOutcome> {
  const pending = await getCache(runtime.db, DIGEST_FORCE_RUN_CACHE_KEY);
  if (!pending) {
    return idle("no-pending-request", { pending: false }, { neutral: true });
  }

  const payload = parseForceRunPayload(pending.value);
  if (!payload) {
    const malformedPayload: DigestForceRunRequest = {
      kind: "daily",
      requestedAt: Math.floor(Date.now() / 1000),
      requestId: "malformed-digest-request",
      attempts: 0,
      nextAttemptAt: Math.floor(Date.now() / 1000),
      state: "dead_letter",
      lastError: "malformed-payload",
    };
    logWorkerEvent({ scope: "handler", level: "warn", event: "digest_force_run_payload_malformed", message: "Malformed digest force-run payload; retaining as dead letter", job: DIGEST_TRIGGER_POLL_SURFACE, metadata: { payloadPrefix: pending.value.slice(0, 200) } });
    await replaceForceRunRequest(runtime.db, pending.value, malformedPayload, malformedPayload.requestedAt);
    return { kind: "malformed" };
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.state === "succeeded" || payload.state === "dead_letter") {
    const skippedReason = payload.state === "dead_letter" ? "dead-letter" : "already-succeeded";
    return idle(skippedReason, {
      pending: true,
      requestId: payload.requestId,
      state: payload.state,
      attempts: payload.attempts,
    });
  }
  const requestedDay = bucketUnixSecondsToUtcDay(payload.requestedAt);
  if ((payload.kind === "weekly" && new Date(payload.requestedAt * 1_000).getUTCDay() !== 1)
      || requestedDay !== bucketUnixSecondsToUtcDay(now)
      || requestedDay !== bucketUnixSecondsToUtcDay(runtime.slotStartedAt)) {
    const reason = payload.kind === "weekly" ? "weekly-edition-expired" : "daily-edition-expired";
    await replaceForceRunRequest(runtime.db, pending.value, {
      ...payload,
      state: "dead_letter",
      nextAttemptAt: now,
      lastError: reason,
    }, now);
    return idle(reason, {
      pending: true,
      requestId: payload.requestId,
      kind: payload.kind,
      deadLettered: true,
    }, { resumeWeekly: false });
  }
  const cutoff = bucketUnixSecondsToUtcDay(payload.requestedAt) + CRON_SCHEDULE_CADENCES.daily0810Utc.offsetSec;
  if (payload.kind === "weekly" && runtime.slotStartedAt < cutoff) {
    await replaceForceRunRequest(runtime.db, pending.value, { ...payload, nextAttemptAt: Math.max(payload.nextAttemptAt, cutoff) }, now);
    return idle("weekly-event-cutoff-not-reached", { cutoff });
  }
  if (payload.nextAttemptAt > now) {
    return idle("retry-not-due", {
      pending: true,
      requestId: payload.requestId,
      state: payload.state,
      attempts: payload.attempts,
      nextAttemptAt: payload.nextAttemptAt,
    });
  }

  const job = payload.kind === "weekly" ? "weekly-recap" : "daily-digest";
  let result: CronResult | null = null;
  let caught: unknown = null;
  let claimedPayload: DigestForceRunRequest | null = null;
  let noStartReason: string | null = null;

  try {
    result = (await runtime.runLeasedCron(job, async (signal, reportProgress) => {
      const claimedAt = Math.floor(Date.now() / 1_000);
      if (payload.attempts >= MAX_ATTEMPTS) {
        const exhausted = await replaceForceRunRequest(runtime.db, pending.value, {
          ...payload,
          state: "dead_letter",
          nextAttemptAt: claimedAt,
          lastError: payload.lastError ?? "attempts-exhausted",
        }, claimedAt);
        noStartReason = exhausted ? "attempts-exhausted" : "intent-changed";
        return { status: "skipped_neutral", metadata: noStartReason };
      }
      const claim: DigestForceRunRequest = {
        ...payload,
        attempts: payload.attempts + 1,
        state: "running",
        nextAttemptAt: claimedAt + DIGEST_FORCE_RUN_RUNNING_DEADLINE_SEC,
      };
      if (!(await replaceForceRunRequest(runtime.db, pending.value, claim, claimedAt))) {
        noStartReason = "intent-changed";
        return { status: "skipped_neutral", metadata: noStartReason };
      }
      claimedPayload = claim;
      return execute(payload.kind, signal, reportProgress);
    })) ?? null;
  } catch (err) {
    caught = err;
    logWorkerEvent({ scope: "handler", level: "error", event: "digest_force_run_failed", message: "Forced digest failed", job: DIGEST_TRIGGER_POLL_SURFACE, error: err, metadata: { requestId: payload.requestId, kind: payload.kind } });
  }

  if (noStartReason) {
    return idle(noStartReason, {
      pending: true,
      requestId: payload.requestId,
      attempts: payload.attempts,
      deadLettered: noStartReason === "attempts-exhausted",
    });
  }

  const leaseLocked = result?.status === "skipped_locked";

  // Surface the outcome for the ops UI. Use a short, bounded payload — we only
  // need enough for operators to see whether their trigger landed.
  const finishedAt = Math.floor(Date.now() / 1000);
  const status = result?.status;
  const reason = parseJsonObjectWithSchema(result?.metadata, DigestFailureMetadata)?.reason;
  const failed = !leaseLocked && (Boolean(caught) || status === "error" || status === "degraded"
    || (status === "skipped_neutral" && (reason === "weekly-event-cutoff-not-reached"
      || reason === "weekly-daily-edition-pending" || reason === "missing-api-key")));
  const outcome = caught ? "error" : leaseLocked ? "skipped_locked"
    : status === "skipped_neutral" ? "skipped" : status === "degraded" || status === "error" ? status : "ok";
  const errorMessage = caught ? toErrorMessage(caught) : failed ? resultFailureMessage(result, job) : null;
  const failureClass = failed ? classifyDigestFailure(result?.metadata, caught) : null;
  const attemptPayload = claimedPayload ?? payload;
  const nextAttempts = failureClass === "queued" ? payload.attempts : attemptPayload.attempts;
  const retryAt = finishedAt + CRON_SCHEDULE_CADENCES.digestTriggerPoll.intervalSec
    * (failureClass === "queued" ? 1 : 2 * nextAttempts);
  const deadLettered = claimedPayload !== null && failed && (failureClass === "permanent" || nextAttempts >= MAX_ATTEMPTS);
  const finalState = claimedPayload === null
    ? payload.state
    : failed
      ? deadLettered ? "dead_letter" : "failed_transient"
      : "succeeded";
  let intentCleared = false;
  if (claimedPayload !== null) {
    if (!failed) {
      try {
        const succeeded: DigestForceRunRequest = {
          ...attemptPayload,
          state: "succeeded",
          nextAttemptAt: finishedAt,
          lastError: null,
        };
        if (await replaceForceRunRequest(runtime.db, JSON.stringify(attemptPayload), succeeded, finishedAt)) {
          const cleared = await runtime.db
            .prepare("DELETE FROM cache WHERE key = ? AND value = ?")
            .bind(DIGEST_FORCE_RUN_CACHE_KEY, JSON.stringify(succeeded))
            .run();
          intentCleared = (cleared.meta.changes ?? 0) === 1;
        }
      } catch (err) {
        logWorkerEvent({ scope: "handler", level: "warn", event: "digest_trigger_state_persistence_failed", message: "Failed to persist succeeded digest trigger state", job: DIGEST_TRIGGER_POLL_SURFACE, error: err, metadata: { requestId: payload.requestId } });
      }
    } else {
      const lastError = boundedErrorMessage(errorMessage ?? resultFailureMessage(result, job));
      const nextAttemptAt = deadLettered ? finishedAt : retryAt;
      try {
        await replaceForceRunRequest(runtime.db, JSON.stringify(attemptPayload), {
          ...attemptPayload,
          attempts: nextAttempts,
          nextAttemptAt,
          state: deadLettered ? "dead_letter" : "failed_transient",
          lastError,
        }, finishedAt);
      } catch (err) {
        logWorkerEvent({ scope: "handler", level: "warn", event: "digest_trigger_state_persistence_failed", message: "Failed to persist failed digest trigger state", job: DIGEST_TRIGGER_POLL_SURFACE, error: err, metadata: { requestId: payload.requestId, attempts: nextAttempts } });
      }
    }
  }
  try {
    await setCache(
      runtime.db,
      DIGEST_LAST_TRIGGER_RESULT_CACHE_KEY,
      JSON.stringify({
        kind: payload.kind,
        requestId: payload.requestId,
        requestedAt: payload.requestedAt,
        finishedAt,
        outcome,
        error: errorMessage ? errorMessage.slice(0, 500) : null,
        state: finalState,
        attempts: nextAttempts,
      }),
    );
  } catch (err) {
    logWorkerEvent({ scope: "handler", level: "warn", event: "digest_trigger_result_persistence_failed", message: "Failed to persist digest trigger result", job: DIGEST_TRIGGER_POLL_SURFACE, error: err });
  }

  const telemetryOutcome =
    outcome === "skipped_locked" || outcome === "skipped" ? "skipped" : outcome;
  const observation: ForceRunObservation = {
    dueCount: 1,
    processedCount: claimedPayload === null ? 0 : 1,
    outcome: telemetryOutcome,
    skippedReason: outcome === "skipped_locked"
      ? `${job}-lease-locked`
      : outcome === "skipped"
        ? `${job}-skipped`
        : null,
    error: errorMessage,
    metadata: {
      pending: true,
      requestId: payload.requestId,
      requestedAt: payload.requestedAt,
      kind: payload.kind,
      ...(payload.kind === "daily" ? { dailyDigestOutcome: outcome } : { weeklyRecapOutcome: outcome }),
      state: finalState,
      attempts: nextAttempts,
      nextAttemptAt: claimedPayload !== null && failed && !deadLettered
        ? retryAt
        : null,
      intentCleared,
      deadLettered,
    },
  };
  return { kind: "finished", job, result, caught, observation };
}
