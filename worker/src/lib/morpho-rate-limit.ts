import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { isRecord } from "@shared/lib/type-guards";

/** Legacy key remains the supplemental slot. Ignore foreign pre-split origins on read. */
export const MORPHO_RATE_LIMIT_CACHE_KEY = "yield:supplemental-sources:v1:morpho-backoff";
export const MORPHO_RATE_LIMIT_BACKOFF_REASON = "morpho-rate-limited-backoff";
const MORPHO_RATE_LIMIT_DEFAULT_BACKOFF_SEC = 600;
const MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC = 6 * 3_600;
const MORPHO_RATE_LIMIT_MAX_FUTURE_SKEW_SEC = 60;

type MorphoRateLimitBackoffSource = "retry-after" | "default";
type MorphoRateLimitOrigin = "yield-supplemental" | "yield-direct" | "reserve-adapter";

export function morphoRateLimitCacheKey(origin: MorphoRateLimitOrigin): string {
  return origin === "yield-supplemental" ? MORPHO_RATE_LIMIT_CACHE_KEY : `${MORPHO_RATE_LIMIT_CACHE_KEY}:${origin}`;
}

export interface MorphoRateLimitBackoff {
  backoffSec: number;
  source: MorphoRateLimitBackoffSource;
}

interface PersistedMorphoRateLimitBackoff {
  backoffUntilSec: number;
  reason: typeof MORPHO_RATE_LIMIT_BACKOFF_REASON;
  source: MorphoRateLimitBackoffSource;
  recordedAtSec: number;
  origin?: MorphoRateLimitOrigin;
}

export function resolveMorphoRateLimitBackoff(response: Response, nowMs: number): MorphoRateLimitBackoff {
  const retryAfterSec = parseRetryAfterSeconds(response.headers.get("Retry-After"), { nowMs });
  if (retryAfterSec != null && retryAfterSec > 0) {
    return {
      backoffSec: Math.min(retryAfterSec, MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC),
      source: "retry-after",
    };
  }
  return {
    backoffSec: MORPHO_RATE_LIMIT_DEFAULT_BACKOFF_SEC,
    source: "default",
  };
}

function buildMorphoRateLimitBackoffPayload(
  backoff: MorphoRateLimitBackoff,
  recordedAtSec: number,
  origin: MorphoRateLimitOrigin,
): string {
  return JSON.stringify({
    backoffUntilSec: recordedAtSec + Math.min(backoff.backoffSec, MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC),
    reason: MORPHO_RATE_LIMIT_BACKOFF_REASON,
    source: backoff.source,
    recordedAtSec,
    origin,
  } satisfies PersistedMorphoRateLimitBackoff);
}

export function parseMorphoRateLimitBackoff(
  raw: string | null | undefined,
  nowSec: number,
  consumer?: MorphoRateLimitOrigin,
): PersistedMorphoRateLimitBackoff | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const { backoffUntilSec, recordedAtSec } = parsed;
    if (
      typeof backoffUntilSec !== "number"
      || !Number.isInteger(backoffUntilSec)
      || backoffUntilSec <= nowSec
      || typeof recordedAtSec !== "number"
      || !Number.isSafeInteger(recordedAtSec)
      || recordedAtSec < 0
      || recordedAtSec > nowSec + MORPHO_RATE_LIMIT_MAX_FUTURE_SKEW_SEC
      || backoffUntilSec <= recordedAtSec
      || backoffUntilSec - recordedAtSec > MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC
    ) {
      return null;
    }
    if (consumer && parsed.origin != null && parsed.origin !== consumer) return null;
    const source: MorphoRateLimitBackoffSource = parsed.source === "retry-after" ? "retry-after" : "default";
    const origin: MorphoRateLimitOrigin | undefined =
      parsed.origin === "yield-supplemental" || parsed.origin === "yield-direct" || parsed.origin === "reserve-adapter"
        ? parsed.origin
        : undefined;
    return {
      backoffUntilSec,
      reason: MORPHO_RATE_LIMIT_BACKOFF_REASON,
      source,
      recordedAtSec,
      ...(origin ? { origin } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically persist the Morpho 429 cooldown while preserving whichever valid
 * row extends `backoffUntilSec` further into the future (replacing expired or
 * foreign rows so overlapping or delayed writes by the same reader never shorten
 * an active Retry-After window).
 */
export async function persistMorphoRateLimitBackoff(
  db: D1Database,
  backoff: MorphoRateLimitBackoff,
  recordedAtSec: number,
  origin: MorphoRateLimitOrigin,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<PersistedMorphoRateLimitBackoff> {
  const key = morphoRateLimitCacheKey(origin);
  const payload = buildMorphoRateLimitBackoffPayload(backoff, recordedAtSec, origin);
  const checkNowSec = Math.max(recordedAtSec, nowSec);
  const result = await db
    .prepare(
      "INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at "
      + "WHERE CASE "
      + "WHEN json_valid(cache.value) "
      + "AND COALESCE(json_extract(cache.value, '$.origin'), ?) = ? "
      + "AND json_type(cache.value, '$.backoffUntilSec') = 'integer' "
      + "AND json_type(cache.value, '$.recordedAtSec') = 'integer' "
      + "AND CAST(json_extract(cache.value, '$.recordedAtSec') AS INTEGER) >= 0 "
      + "AND CAST(json_extract(cache.value, '$.recordedAtSec') AS INTEGER) <= ? + 60 "
      + "AND CAST(json_extract(cache.value, '$.backoffUntilSec') AS INTEGER) > CAST(json_extract(cache.value, '$.recordedAtSec') AS INTEGER) "
      + "AND CAST(json_extract(cache.value, '$.backoffUntilSec') AS INTEGER) - CAST(json_extract(cache.value, '$.recordedAtSec') AS INTEGER) <= ? "
      + "THEN CAST(json_extract(cache.value, '$.backoffUntilSec') AS INTEGER) "
      + "ELSE 0 END < CAST(json_extract(excluded.value, '$.backoffUntilSec') AS INTEGER)",
    )
    .bind(key, payload, recordedAtSec, origin, origin, checkNowSec, MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC)
    .run();
  const attempted: PersistedMorphoRateLimitBackoff = {
    backoffUntilSec: recordedAtSec + Math.min(backoff.backoffSec, MORPHO_RATE_LIMIT_MAX_BACKOFF_SEC),
    reason: MORPHO_RATE_LIMIT_BACKOFF_REASON,
    source: backoff.source,
    recordedAtSec,
    origin,
  };
  if ((result.meta?.changes ?? 1) === 0) {
    const existing = await db
      .prepare("SELECT value FROM cache WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    const retained = parseMorphoRateLimitBackoff(existing?.value, checkNowSec, origin);
    if (retained) return retained;
  }
  return attempted;
}
