import type { DigestKind } from "@shared/types/digest";
import { setCache } from "./db-cache";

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
  requestId: string;
  attempts: number;
  nextAttemptAt: number;
  state: DigestForceRunState;
  lastError: string | null;
}

export async function enqueueDigestForceRun(db: D1Database, kind: DigestKind, requestedAt: number): Promise<string> {
  const requestId = `manual-digest-${crypto.randomUUID()}`;
  await setCache(
    db,
    DIGEST_FORCE_RUN_CACHE_KEY,
    JSON.stringify({
      kind,
      requestedAt,
      requestId,
      attempts: 0,
      nextAttemptAt: requestedAt,
      state: "pending",
      lastError: null,
    } satisfies DigestForceRunRequest),
  );
  return requestId;
}
