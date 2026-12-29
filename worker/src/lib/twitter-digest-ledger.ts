import { getCache, getCaches } from "./db-cache";
import { z } from "zod";
import { throwIfAborted } from "./abort";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { toErrorMessage } from "@shared/lib/error-utils";
import { parseJsonObjectWithSchema } from "./json-parse";
import { logWorkerEvent } from "./structured-log";

const TWITTER_DIGEST_MAX_ATTEMPTS = 3;
const TWITTER_DIGEST_SENDING_TTL_SEC = 120;
const TWITTER_LEDGER_CLEANUP_WRITE_TIMEOUT_MS = 3_000;
const TWITTER_LEDGER_CLEANUP_READ_TIMEOUT_MS = 2_000;

export type TwitterDigestLedgerPersistencePhase = "pre-send" | "post-send";

export class TwitterDigestLedgerPersistenceError extends Error {
  readonly phase: TwitterDigestLedgerPersistencePhase;

  constructor(message: string, phase: TwitterDigestLedgerPersistencePhase = "post-send") {
    super(message);
    this.name = "TwitterDigestLedgerPersistenceError";
    this.phase = phase;
  }
}

export type TwitterDigestDeliveryState = "queued" | "sending" | "sent" | "execution_unknown" | "failed";

export interface TwitterDigestDeliveryRecord {
  schemaVersion: 1;
  state: TwitterDigestDeliveryState;
  editionNumber: number | null;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  sendingAt?: number;
  completedAt?: number;
  tweetId?: string;
  lastError?: string;
  /** Unique per claim attempt so a replayed write can be told from a new owner. */
  claimToken?: string;
}

interface TwitterDeliveryErrorShape {
  twitterDeliveryFailureKind?: unknown;
}

/**
 * Persisted ledger record, admitted whole: a stored value that misses any
 * declared field is unreadable, not a partial record. Records predating the
 * edition number omit it, so it normalises to the type's own `null`. Unknown
 * keys pass through because the claim path spreads a stored record into its
 * successor.
 */
const TwitterDigestDeliveryRecordSchema = z.object({
  schemaVersion: z.literal(1),
  state: z.enum(["queued", "sending", "sent", "execution_unknown", "failed"]),
  editionNumber: z.number().nullable().default(null),
  attempts: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
  sendingAt: z.number().optional(),
  completedAt: z.number().optional(),
  tweetId: z.string().optional(),
  lastError: z.string().optional(),
  claimToken: z.string().optional(),
}).passthrough();

const TwitterLegacyDeliveryMarkerSchema = z.object({
  state: z.unknown().optional(),
  sentAt: z.unknown().optional(),
});

export interface TwitterDigestPostResult {
  tweetId: string;
  mediaAttached: boolean;
}

export type TwitterDigestLedgerResult =
  | { status: "sent"; post: TwitterDigestPostResult }
  | { status: "skipped"; reason: "already-sent" | "execution-unknown" | "attempt-limit" | "in-flight" };

function parseRecord(value: string): TwitterDigestDeliveryRecord | null {
  return parseJsonObjectWithSchema(value, TwitterDigestDeliveryRecordSchema);
}

/** The pre-ledger same-day marker shapes are delivery evidence; anything else unreadable is not. */
function isLegacyDeliveryMarker(value: string): boolean {
  if (value === "sent") return true;
  const parsed = parseJsonObjectWithSchema(value, TwitterLegacyDeliveryMarkerSchema);
  if (!parsed) return false;
  return parsed.state === "sent" || (parsed.state == null && typeof parsed.sentAt === "number");
}

export async function readTwitterLedgerDelivered(db: D1Database, key: string, signal?: AbortSignal): Promise<boolean> {
  const marker = await getCache(db, key, signal, undefined, { waitOutResourceWindow: true });
  return marker != null && isLegacyDeliveryMarker(marker.value);
}

export function dailyTwitterMarkerKey(date: string): string {
  return `daily-digest:twitter-sent:${date}`;
}

export async function readRetryableTwitterKeys(db: D1Database, keys: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const rows = await getCaches(db, keys, signal);
  return [...rows].flatMap(([key, { value }]) => {
    const record = parseRecord(value);
    return record && (record.state === "queued" || record.state === "failed")
      && record.attempts < TWITTER_DIGEST_MAX_ATTEMPTS ? [key] : [];
  });
}

function readLedgerRow(db: D1Database, key: string, signal?: AbortSignal) {
  return runWithOverloadRetry(() =>
    db.prepare("SELECT value FROM cache WHERE key = ?").bind(key).first<{ value: string }>(), 3, signal);
}

/** Existing editions need durable evidence before another attempt is allowed. */
export async function readTwitterDigestDeliveryStatus(
  db: D1Database,
  key: string,
): Promise<Extract<TwitterDigestLedgerResult, { status: "skipped" }> | null> {
  const row = await db.prepare("SELECT value FROM cache WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return { status: "skipped", reason: "execution-unknown" };
  const record = parseRecord(row.value);
  if (!record) {
    // Marker presence alone never proves a tweet; only the known legacy marker
    // shapes (or a terminal sent row) are duplicate-safe.
    return { status: "skipped", reason: isLegacyDeliveryMarker(row.value) ? "already-sent" : "execution-unknown" };
  }
  if (record.state === "sent") return { status: "skipped", reason: "already-sent" };
  if (record.state === "execution_unknown") return { status: "skipped", reason: "execution-unknown" };
  if (record.state !== "sending" && record.attempts >= TWITTER_DIGEST_MAX_ATTEMPTS) {
    return { status: "skipped", reason: "attempt-limit" };
  }
  // The claim owner resolves live/expired sending and fences every attempt.
  return null;
}

async function replaceRecord(
  db: D1Database,
  key: string,
  previousValue: string,
  next: TwitterDigestDeliveryRecord,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const nextValue = JSON.stringify(next);
  const result = await runWithOverloadRetry(() =>
    db
      .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")
      .bind(nextValue, next.updatedAt, key, previousValue)
      .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
  if (Number(result.meta.changes ?? 0) === 1) return true;
  // A transport-ambiguous retry can replay an UPDATE this run already
  // committed and report zero changes because the WHERE now compares the
  // pre-write value. Read the row back: only the intended record (including
  // this claim's token) proves the write landed; a different record is a lost
  // fence.
  const row = await readLedgerRow(db, key, signal);
  throwIfAborted(signal);
  if (!row) throw new Error(`Twitter digest delivery ledger disappeared (${key})`);
  return row.value === nextValue;
}

function createClaimToken(nowSec: number): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return cryptoObj?.randomUUID?.() ?? `${nowSec}:${Math.random().toString(36).slice(2)}`;
}

export function weeklyTwitterMarkerKey(date: string): string {
  return `weekly-recap:twitter-sent:${date}`;
}

export async function queueTwitterDigestDelivery(
  db: D1Database,
  key: string,
  editionNumber: number | null,
  nowSec: number,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const queued: TwitterDigestDeliveryRecord = {
    schemaVersion: 1,
    state: "queued",
    editionNumber,
    attempts: 0,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
  const queuedValue = JSON.stringify(queued);
  const insert = await runWithOverloadRetry(() =>
    db
      .prepare("INSERT OR IGNORE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .bind(key, queuedValue, nowSec)
      .run(),
    3,
    signal,
  );

  return { queued, queuedValue, inserted: Number(insert.meta.changes ?? 0) === 1 };
}

async function reconcileSendingClaim(
  db: D1Database, key: string, candidateValue: string, candidate: TwitterDigestDeliveryRecord,
  nowSec: number, signal?: AbortSignal,
): Promise<TwitterDigestLedgerResult> {
  if (nowSec - (candidate.sendingAt ?? candidate.updatedAt) < TWITTER_DIGEST_SENDING_TTL_SEC) {
    return { status: "skipped", reason: "in-flight" };
  }
  const executionUnknown: TwitterDigestDeliveryRecord = {
    ...candidate,
    state: "execution_unknown",
    updatedAt: nowSec,
    completedAt: nowSec,
    lastError: "delivery_owner_lost",
  };
  if (!(await replaceRecord(db, key, candidateValue, executionUnknown, signal))) {
    return { status: "skipped", reason: "in-flight" };
  }
  logExecutionUnknown(key, candidate.attempts, "delivery_owner_lost");
  return { status: "skipped", reason: "execution-unknown" };
}

/** Settle abandoned claims even after the edition leaves the retry window. */
export async function reconcileAbandonedTwitterClaims(db: D1Database, nowSec: number, signal?: AbortSignal) {
  const cutoff = nowSec - TWITTER_DIGEST_SENDING_TTL_SEC;
  const rows = await db.prepare(`SELECT key, value FROM cache
    WHERE (key GLOB 'daily-digest:twitter-sent:*' OR key GLOB 'weekly-recap:twitter-sent:*')
      AND updated_at <= ?
      AND CASE WHEN json_valid(value) THEN
        json_extract(value, '$.state') = 'sending' AND COALESCE(json_extract(value, '$.sendingAt'), updated_at) <= ?
      END
    ORDER BY updated_at LIMIT 10`).bind(cutoff, cutoff).all<{ key: string; value: string }>();
  for (const { key, value } of rows.results) {
    const record = parseRecord(value);
    if (record?.state === "sending") await reconcileSendingClaim(db, key, value, record, nowSec, signal);
  }
}

async function withCleanupTimeout<T>(
  timeoutMs: number,
  fn: (cleanupSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = createTimeoutSignal({
    timeoutMs,
    timeoutReason: "twitter-ledger-cleanup-timeout",
  });
  let operation: Promise<T>;
  try {
    operation = fn(timeout.signal);
  } catch (error) {
    timeout.dispose();
    throw error;
  }
  // Absorb late rejections if a stalled D1 promise settles after timeout wins.
  operation.catch(() => undefined);
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        if (timeout.signal.aborted) {
          reject(timeout.signal.reason ?? new Error("twitter-ledger-cleanup-timeout"));
          return;
        }
        onAbort = () => reject(timeout.signal.reason ?? new Error("twitter-ledger-cleanup-timeout"));
        timeout.signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) timeout.signal.removeEventListener("abort", onAbort);
    timeout.dispose();
  }
}

function isRetryablePreSendRecord(record: TwitterDigestDeliveryRecord | null): boolean {
  return record != null
    && (record.state === "queued" || record.state === "failed")
    && record.attempts < TWITTER_DIGEST_MAX_ATTEMPTS;
}

async function confirmRetryablePreSendRow(
  db: D1Database,
  key: string,
): Promise<boolean> {
  try {
    const row = await withCleanupTimeout(
      TWITTER_LEDGER_CLEANUP_READ_TIMEOUT_MS,
      (cleanupSignal) => readLedgerRow(db, key, cleanupSignal),
    );
    return row != null && isRetryablePreSendRecord(parseRecord(row.value));
  } catch {
    return false;
  }
}

async function confirmOrQueuePreSendRetry(
  db: D1Database,
  key: string,
  editionNumber: number | null,
  nowSec: number,
): Promise<boolean> {
  try {
    const queued = await withCleanupTimeout(
      TWITTER_LEDGER_CLEANUP_WRITE_TIMEOUT_MS,
      (cleanupSignal) => queueTwitterDigestDelivery(db, key, editionNumber, nowSec, cleanupSignal),
    );
    if (queued.inserted) return true;
  } catch {
    // Fall through to readback: a retryable queued/failed row may already exist
    // or the insert may have committed before a lost acknowledgement.
  }
  return await confirmRetryablePreSendRow(db, key);
}

/**
 * Recover a failed pre-send claim transition (`candidateValue` -> `sendingValue`)
 * before `post()` is ever called. Uses separate bounded write and readback
 * deadlines raced against in-flight D1 calls so neither caller cancellation nor
 * an unresolved D1 response can hang cleanup. Only reverts when the row still
 * matches OUR exact unsent `sendingValue` (including our unique `claimToken`),
 * never a foreign claim; otherwise confirms a retryable queued/failed row exists.
 */
async function recoverUnsentClaim(
  db: D1Database,
  key: string,
  candidateValue: string,
  sendingValue: string,
  nowSec: number,
): Promise<boolean> {
  try {
    const reverted = await withCleanupTimeout(
      TWITTER_LEDGER_CLEANUP_WRITE_TIMEOUT_MS,
      (cleanupSignal) =>
        runWithOverloadRetry(
          () => db
            .prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")
            .bind(candidateValue, nowSec, key, sendingValue)
            .run(),
          3,
          cleanupSignal,
        ),
    );
    if (Number(reverted.meta?.changes ?? 0) === 1) return true;
  } catch {
    // Fall through to readback: the rollback may have committed before a lost
    // acknowledgement, or the original queued/failed row may still be intact.
  }
  return await confirmRetryablePreSendRow(db, key);
}

async function claimDelivery(
  db: D1Database,
  key: string,
  editionNumber: number | null,
  signal?: AbortSignal,
): Promise<{ record: TwitterDigestDeliveryRecord; value: string } | TwitterDigestLedgerResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  let queuedResult: Awaited<ReturnType<typeof queueTwitterDigestDelivery>>;
  try {
    queuedResult = await queueTwitterDigestDelivery(db, key, editionNumber, nowSec, signal);
  } catch (error) {
    const retryable = await confirmOrQueuePreSendRetry(db, key, editionNumber, nowSec);
    throw new TwitterDigestLedgerPersistenceError(
      `Twitter digest delivery ledger write failed (${key}): ${toErrorMessage(error)}`,
      retryable ? "pre-send" : "post-send",
    );
  }
  const { queued, queuedValue, inserted } = queuedResult;
  let candidate = queued;
  let candidateValue = queuedValue;
  if (!inserted) {
    let row: { value: string } | null;
    try {
      row = await readLedgerRow(db, key, signal);
    } catch (error) {
      const retryable = await confirmRetryablePreSendRow(db, key);
      throw new TwitterDigestLedgerPersistenceError(
        `Twitter digest delivery ledger read failed (${key}): ${toErrorMessage(error)}`,
        retryable ? "pre-send" : "post-send",
      );
    }
    if (!row) {
      // A conflicting row existed during INSERT OR IGNORE and then vanished;
      // never recreate a queue marker that could duplicate an earlier send.
      throw new TwitterDigestLedgerPersistenceError(
        `Twitter digest delivery ledger disappeared (${key})`,
        "post-send",
      );
    }
    candidateValue = row.value;
    const parsed = parseRecord(row.value);
    if (!parsed) {
      if (isLegacyDeliveryMarker(row.value)) return { status: "skipped", reason: "already-sent" };
      logExecutionUnknown(key, 0, "unreadable_ledger_record");
      return { status: "skipped", reason: "execution-unknown" };
    }
    candidate = parsed;

    if (candidate.state === "sent") return { status: "skipped", reason: "already-sent" };
    if (candidate.state === "execution_unknown") return { status: "skipped", reason: "execution-unknown" };
    if (candidate.state === "sending") {
      try {
        return await reconcileSendingClaim(db, key, candidateValue, candidate, nowSec, signal);
      } catch (error) {
        throw new TwitterDigestLedgerPersistenceError(
          `Twitter digest sending-claim reconciliation failed (${key}): ${toErrorMessage(error)}`,
          "post-send",
        );
      }
    }
    if (candidate.attempts >= TWITTER_DIGEST_MAX_ATTEMPTS) {
      logAttemptsExhausted(key, candidate.attempts);
      return { status: "skipped", reason: "attempt-limit" };
    }
  }

  const sending: TwitterDigestDeliveryRecord = {
    ...candidate,
    state: "sending",
    attempts: candidate.attempts + 1,
    updatedAt: nowSec,
    sendingAt: nowSec,
    completedAt: undefined,
    tweetId: undefined,
    lastError: undefined,
    claimToken: createClaimToken(nowSec),
  };
  const sendingValue = JSON.stringify(sending);
  // Settle the claim before observing cancellation in the pre-send path.
  if (signal?.aborted) {
    // `candidateValue` is already durably queued or retryable-failed in D1.
    throw new TwitterDigestLedgerPersistenceError(
      `Twitter digest delivery ledger claim aborted before write (${key})`,
      "pre-send",
    );
  }
  let claimed: boolean;
  try {
    claimed = await replaceRecord(db, key, candidateValue, sending);
  } catch (error) {
    const retryable = await recoverUnsentClaim(db, key, candidateValue, sendingValue, nowSec);
    throw new TwitterDigestLedgerPersistenceError(
      `Twitter digest delivery ledger claim failed (${key}): ${toErrorMessage(error)}`,
      retryable ? "pre-send" : "post-send",
    );
  }
  if (!claimed) {
    return { status: "skipped", reason: "in-flight" };
  }
  return { record: sending, value: sendingValue };
}

function logExecutionUnknown(key: string, attempts: number, error: string): void {
  logWorkerEvent({
    scope: "handler",
    level: "error",
    event: "twitter_digest_execution_unknown",
    job: key.startsWith("weekly-recap:") ? "weekly-recap" : "daily-digest",
    message: "Twitter digest delivery outcome is unknown; automatic retry is disabled pending manual reconciliation",
    metadata: {
      key,
      attempts,
      error,
      manualReconciliation: "Check the Twitter/X account for the dated digest, then repair the cache ledger state before retrying",
    },
  });
}

function logAttemptsExhausted(key: string, attempts: number): void {
  logWorkerEvent({
    scope: "handler",
    level: "error",
    event: "twitter_digest_attempts_exhausted",
    job: key.startsWith("weekly-recap:") ? "weekly-recap" : "daily-digest",
    message: "Twitter digest delivery attempts are exhausted; automatic retry is disabled",
    metadata: {
      key,
      attempts,
      maxAttempts: TWITTER_DIGEST_MAX_ATTEMPTS,
    },
  });
}

export async function deliverTwitterDigestWithLedger(
  db: D1Database,
  key: string,
  editionNumber: number | null,
  _generatedAt: number,
  post: () => Promise<TwitterDigestPostResult>,
  signal?: AbortSignal,
): Promise<TwitterDigestLedgerResult> {
  let claim: Awaited<ReturnType<typeof claimDelivery>>;
  try {
    claim = await claimDelivery(db, key, editionNumber, signal);
  } catch (error) {
    if (error instanceof TwitterDigestLedgerPersistenceError) throw error;
    throw new TwitterDigestLedgerPersistenceError(
      `Twitter digest delivery ledger write failed (${key}): ${toErrorMessage(error)}`,
      "post-send",
    );
  }
  if ("status" in claim) return claim;

  let posted: TwitterDigestPostResult;
  try {
    posted = await post();
  } catch (error) {
    const failureKind = (error as TwitterDeliveryErrorShape | null)?.twitterDeliveryFailureKind;
    const definitive = failureKind === "definitive_failure";
    const retryable = failureKind === "retryable_failure";
    const nowSec = Math.floor(Date.now() / 1000);
    const terminal: TwitterDigestDeliveryRecord = {
      ...claim.record,
      state: definitive || retryable ? "failed" : "execution_unknown",
      attempts: retryable && signal?.aborted ? claim.record.attempts - 1 : claim.record.attempts,
      updatedAt: nowSec,
      completedAt: nowSec,
      lastError: toErrorMessage(error).slice(0, 300),
    };
    let persisted: boolean;
    try {
      persisted = await replaceRecord(db, key, claim.value, terminal);
    } catch (persistenceError) {
      logExecutionUnknown(key, claim.record.attempts, "terminal_state_persistence_failed");
      throw new TwitterDigestLedgerPersistenceError(`Twitter digest terminal state write failed (${key}): ${toErrorMessage(persistenceError)}`);
    }
    if (!persisted) {
      logExecutionUnknown(key, claim.record.attempts, "terminal_state_persistence_lost");
      throw new TwitterDigestLedgerPersistenceError(`Twitter digest terminal state was not confirmed (${key}): ${toErrorMessage(error)}`);
    }
    if (!definitive && !retryable) logExecutionUnknown(key, claim.record.attempts, terminal.lastError ?? "unknown");
    throw error;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const sent: TwitterDigestDeliveryRecord = {
    ...claim.record,
    state: "sent",
    updatedAt: nowSec,
    completedAt: nowSec,
    tweetId: posted.tweetId,
  };
  let sentPersisted: boolean;
  try {
    sentPersisted = await replaceRecord(db, key, claim.value, sent);
  } catch (error) {
    logExecutionUnknown(key, claim.record.attempts, "accepted_tweet_persistence_failed");
    throw new TwitterDigestLedgerPersistenceError(`Twitter digest sent state write failed (${key}): ${toErrorMessage(error)}`);
  }
  if (!sentPersisted) {
    logExecutionUnknown(key, claim.record.attempts, "accepted_tweet_persistence_lost");
    throw new TwitterDigestLedgerPersistenceError(`Twitter digest sent state was not confirmed (${key})`);
  }
  return { status: "sent", post: posted };
}
