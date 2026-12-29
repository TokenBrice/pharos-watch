import type { DigestKind } from "@shared/types/digest";
import { sleepWithSignal } from "./abort";
import { d1RetryDisposition } from "./d1-overload-retry";
import { getCacheJson } from "./db-cache";

/**
 * Cache key used by `digest-trigger-poll` to decide whether to run the digest
 * out-of-band on its next scheduled tick. The JSON value is a bounded retry
 * intent, with no TTL so dead letters remain visible for operator inspection.
 */
export const DIGEST_FORCE_RUN_CACHE_KEY = "digest:force-run-request";

export type DigestForceRunState =
  | "pending"
  | "running"
  | "succeeded"
  | "failed_transient"
  | "dead_letter";

export interface DigestForceRunRequest {
  kind: DigestKind;
  requestedAt: number;
  /** Millisecond enqueue ordering watermark used to fence refusal retries against newer intents. */
  requestedAtMs?: number;
  requestId: string;
  attempts: number;
  nextAttemptAt: number;
  state: DigestForceRunState;
  lastError: string | null;
}

export type EnqueueDigestForceRunResult =
  | { status: "confirmed"; requestId: string }
  | { status: "superseded"; requestId: string }
  | { status: "unconfirmed"; requestId: string };

function parseForceRunRequestId(value: unknown): { requestId: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const requestId = (value as Record<string, unknown>).requestId;
  return typeof requestId === "string" && requestId.length > 0 ? { requestId } : null;
}

const ENQUEUE_MAX_REFUSAL_RETRIES = 3;
const MAX_DIGEST_FORCE_RUN_REQUESTED_AT_SEC = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

export function isValidDigestForceRunRequestedAt(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_DIGEST_FORCE_RUN_REQUESTED_AT_SEC;
}

export function isValidDigestForceRunRequestedAtMs(requestedAt: number, value: unknown): value is number {
  return isValidDigestForceRunRequestedAt(requestedAt)
    && typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && Math.floor(value / 1000) === requestedAt;
}

/**
 * Enqueue a manual digest force-run intent without blindly replaying ambiguous
 * commits or clobbering newer requests during refusal backoff. Retries only
 * definite pre-execution D1 refusals, fences updates against strictly newer
 * `requestedAt`/`requestedAtMs` intents, and reads back on ambiguous completion
 * so any interleaved newer request or already-claimed poller state is preserved.
 */
export async function enqueueDigestForceRun(
  db: D1Database,
  kind: DigestKind,
  requestedAt: number,
  options: { requestedAtMs?: number; signal?: AbortSignal } = {},
): Promise<EnqueueDigestForceRunResult> {
  if (!isValidDigestForceRunRequestedAt(requestedAt)) {
    throw new RangeError("requestedAt must be a nonnegative safe integer Unix timestamp in seconds");
  }
  const { signal } = options;
  let requestedAtMs: number;
  if (options.requestedAtMs !== undefined) {
    if (!isValidDigestForceRunRequestedAtMs(requestedAt, options.requestedAtMs)) {
      throw new RangeError(
        "requestedAtMs must be a nonnegative safe integer matching Math.floor(requestedAtMs / 1000) === requestedAt",
      );
    }
    requestedAtMs = options.requestedAtMs;
  } else {
    const nowMs = Date.now();
    requestedAtMs = Math.floor(nowMs / 1000) === requestedAt ? nowMs : requestedAt * 1000;
  }
  const requestId = `manual-digest-${crypto.randomUUID()}`;
  const payload = JSON.stringify({
    kind,
    requestedAt,
    requestedAtMs,
    requestId,
    attempts: 0,
    nextAttemptAt: requestedAt,
    state: "pending",
    lastError: null,
  } satisfies DigestForceRunRequest);

  // Extracted outside the refusal-retry loop so the single fenced upsert is
  // clearly a bounded retry rather than an unbatched multi-row loop write.
  const attemptFencedUpsert = (attempt: number) => {
    // On attempt 0 allow replacing equal-ms or older intents; on refusal retries
    // require strictly older stored intents so a same-ms or newer concurrent enqueue wins.
    // Malformed or timestamp-inconsistent rows (for example, mismatched requestedAtMs)
    // are always replaceable so corrupted state cannot permanently block triggers.
    const maxExistingMs = attempt === 0 ? requestedAtMs : requestedAtMs - 1;
    return db
      .prepare(
        `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE NOT json_valid(cache.value)
            OR json_type(cache.value) != 'object'
            OR json_type(cache.value, '$.requestedAt') IS NULL
            OR json_type(cache.value, '$.requestedAt') NOT IN ('integer', 'real')
            OR json_extract(cache.value, '$.requestedAt') < 0
            OR json_extract(cache.value, '$.requestedAt') > ?
            OR CAST(json_extract(cache.value, '$.requestedAt') AS INTEGER) != json_extract(cache.value, '$.requestedAt')
            OR (
                 json_type(cache.value, '$.requestedAtMs') IS NOT NULL
                 AND (
                   json_type(cache.value, '$.requestedAtMs') NOT IN ('integer', 'real')
                   OR json_extract(cache.value, '$.requestedAtMs') < 0
                   OR json_extract(cache.value, '$.requestedAtMs') > ?
                   OR CAST(json_extract(cache.value, '$.requestedAtMs') AS INTEGER) != json_extract(cache.value, '$.requestedAtMs')
                   OR CAST(json_extract(cache.value, '$.requestedAtMs') AS INTEGER) / 1000 != CAST(json_extract(cache.value, '$.requestedAt') AS INTEGER)
                 )
               )
            OR COALESCE(
                 CAST(json_extract(cache.value, '$.requestedAtMs') AS INTEGER),
                 CAST(json_extract(cache.value, '$.requestedAt') AS INTEGER) * 1000
               ) <= ?`,
      )
      .bind(
        DIGEST_FORCE_RUN_CACHE_KEY,
        payload,
        Math.floor(Date.now() / 1000),
        MAX_DIGEST_FORCE_RUN_REQUESTED_AT_SEC,
        Number.MAX_SAFE_INTEGER,
        maxExistingMs,
      )
      .run();
  };

  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await attemptFencedUpsert(attempt);
      if ((result.meta?.changes ?? 0) === 0) {
        return { status: "superseded", requestId };
      }
      return { status: "confirmed", requestId };
    } catch (err) {
      const disposition = d1RetryDisposition(err);
      if (disposition === "rejected" && attempt < ENQUEUE_MAX_REFUSAL_RETRIES) {
        const delayMs = Math.round(150 * 2 ** attempt * (0.5 + Math.random() * 0.5));
        await sleepWithSignal(delayMs, signal);
        continue;
      }
      if (disposition === "ambiguous") {
        // Never overwrite after an ambiguous commit: check whether our requestId landed
        // (including if the poller already claimed it as running/succeeded/etc.).
        try {
          const readBack = await getCacheJson(db, DIGEST_FORCE_RUN_CACHE_KEY, {
            signal,
            parse: parseForceRunRequestId,
          });
          if (readBack.status === "ok" && readBack.value.requestId === requestId) {
            return { status: "confirmed", requestId };
          }
        } catch {
          // Read-back failed; outcome remains unconfirmed without overwriting.
        }
        return { status: "unconfirmed", requestId };
      }
      throw err;
    }
  }
}
