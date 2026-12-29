import { d1All, d1First, runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";
import { throwIfAborted } from "./abort";
import { batchExecute, buildInClause } from "./d1-primitives";
import {
  getFreshnessSentinelCacheKey,
  getFreshnessSentinelProducerJob,
  type FreshnessSentinelBackedCacheKey,
} from "./freshness-sentinels";
import { logWorkerEvent } from "./structured-log";
import { assessFreshnessTimestamp, type FreshnessTimestampReason } from "./api-freshness-age";
import { parseJson } from "./json-parse";

export {
  boundedJson,
  decodeCachedJson,
  decodeJsonString,
  logMalformedJsonPath,
  parseObjectMetadata,
  shareCachedJsonParse,
  type CachedJsonRow,
  type JsonDecodeLogOptions,
  type JsonDecodeParseFailure,
  type JsonDecodeResult,
} from "./cache-json";

export type CacheStaleSemantics = "accept" | "fallback-only" | "reject";
export type CacheInvalidationSemantics = "retain" | "delete";

export interface CacheRetentionPolicy {
  storage: "d1-kv" | "domain-table" | "isolate-memory";
  /** Null means identity/schema controls validity and wall-clock age does not expire the value. */
  ttlSec: number | null;
  stale: CacheStaleSemantics;
  invalid: CacheInvalidationSemantics;
  schemaId: string;
}

export interface CachePolicy<T> extends CacheRetentionPolicy {
  key: string;
  decode(value: string): T | null;
  encode(value: T): string;
}

export type PolicyCacheRead<T> =
  | { state: "missing" | "invalid"; value: null; updatedAt: number | null; usable: false; reason?: FreshnessTimestampReason }
  | { state: "fresh" | "stale"; value: T; updatedAt: number; usable: boolean };

/** A versioned representation is valid only alongside its accepted base publication. */
export const MATCHING_CACHE_VERSION_KEY_SQL = `(SELECT COALESCE(version.key, base.key) FROM cache AS base
  LEFT JOIN cache AS version ON version.key = ? AND version.updated_at = base.updated_at WHERE base.key = ?)`;

export async function getCache(
  db: D1Database,
  key: string,
  signal?: AbortSignal,
  preferredVersionKey?: string,
  options?: OverloadRetryOptions,
): Promise<{ value: string; updatedAt: number } | null> {
  // SAFETY: both variants use static SQL and bind every cache key.
  const query = preferredVersionKey
    ? `SELECT value, updated_at FROM cache WHERE key = ${MATCHING_CACHE_VERSION_KEY_SQL}`
    : "SELECT value, updated_at FROM cache WHERE key = ?";
  const row = await d1First<{ value: string; updated_at: number }>(
    db,
    query,
    preferredVersionKey ? [preferredVersionKey, key] : [key],
    { signal, retry: options },
  );
  if (!row) return null;
  return { value: row.value, updatedAt: row.updated_at };
}

export interface GetCacheJsonSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

interface GetCacheJsonBaseOptions {
  signal?: AbortSignal;
  preferredVersionKey?: string;
  retry?: OverloadRetryOptions;
}

export type GetCacheJsonOptions<T = unknown> =
  | (GetCacheJsonBaseOptions & {
      /** Zod-compatible schema to validate the parsed JSON value. Mutually exclusive with `parse`. */
      schema: GetCacheJsonSchema<T>;
      parse?: never;
    })
  | (GetCacheJsonBaseOptions & {
      /** Custom validator returning `T | null` (`null` marks invalid; thrown errors propagate). Mutually exclusive with `schema`. */
      parse: (parsed: unknown) => T | null;
      schema?: never;
    })
  | (GetCacheJsonBaseOptions & {
      schema?: never;
      parse?: never;
    });

export type CacheJsonRead<T> =
  | { status: "missing"; value: null; updatedAt: null }
  | { status: "invalid"; value: null; updatedAt: number; raw: string }
  | { status: "ok"; value: T; updatedAt: number };

/**
 * Read and decode a JSON cache row while keeping missing and invalid states
 * distinct (ADR-28). Without a `schema` or `parse` validator, returns
 * `CacheJsonRead<unknown>` so callers cannot claim a typed shape without
 * runtime admission (ADR-29). Returning `null` from `parse` yields `invalid`;
 * throwing from `parse` propagates the error.
 */
export async function getCacheJson<T>(
  db: D1Database,
  key: string,
  options: GetCacheJsonBaseOptions & { schema: GetCacheJsonSchema<T>; parse?: never },
): Promise<CacheJsonRead<T>>;
export async function getCacheJson<T>(
  db: D1Database,
  key: string,
  options: GetCacheJsonBaseOptions & { parse: (parsed: unknown) => T | null; schema?: never },
): Promise<CacheJsonRead<T>>;
export async function getCacheJson(
  db: D1Database,
  key: string,
  options?: GetCacheJsonBaseOptions & { schema?: never; parse?: never },
): Promise<CacheJsonRead<unknown>>;
export async function getCacheJson<T>(
  db: D1Database,
  key: string,
  options: GetCacheJsonOptions<T> = {},
): Promise<CacheJsonRead<T | unknown>> {
  const row = await getCache(db, key, options.signal, options.preferredVersionKey, options.retry);
  if (row == null) return { status: "missing", value: null, updatedAt: null };
  const parsed = parseJson(row.value);
  if (!parsed.ok) return { status: "invalid", value: null, updatedAt: row.updatedAt, raw: row.value };
  if (options.schema) {
    const checked = options.schema.safeParse(parsed.value);
    if (!checked.success) return { status: "invalid", value: null, updatedAt: row.updatedAt, raw: row.value };
    return { status: "ok", value: checked.data, updatedAt: row.updatedAt };
  }
  if (options.parse) {
    const value = options.parse(parsed.value);
    if (value == null) return { status: "invalid", value: null, updatedAt: row.updatedAt, raw: row.value };
    return { status: "ok", value, updatedAt: row.updatedAt };
  }
  return { status: "ok", value: parsed.value, updatedAt: row.updatedAt };
}

/**
 * Reads up to 100 unique keys (D1's bound-parameter limit) in ONE query, so the
 * returned rows are a single consistent snapshot. Duplicate keys are collapsed;
 * larger key sets throw instead of silently splitting into several snapshots.
 * Callers with larger sets must chunk explicitly and must not treat the merged
 * result as one generation.
 */
export async function getCaches(
  db: D1Database,
  keys: readonly string[],
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<Map<string, { value: string; updatedAt: number }>> {
  throwIfAborted(signal);
  const uniqueKeys = [...new Set(keys)];
  const rowsByKey = new Map<string, { value: string; updatedAt: number }>();
  if (uniqueKeys.length === 0) return rowsByKey;

  const keyClause = buildInClause(uniqueKeys);
  const rows = await d1All<{ key: string; value: string; updated_at: number }>(
    db,
    `SELECT key, value, updated_at FROM cache WHERE key IN (${keyClause.sql})`,
    keyClause.binds,
    { signal, retry: options },
  );
  for (const row of rows) {
    rowsByKey.set(row.key, { value: row.value, updatedAt: row.updated_at });
  }
  return rowsByKey;
}

/**
 * Reads only updated_at for a cache key, avoiding the value-column transfer
 * for multi-megabyte payloads when the caller may not need the body.
 */
export async function getCacheUpdatedAt(db: D1Database, key: string): Promise<number | null> {
  const row = await d1First<{ updated_at: number }>(
    db,
    "SELECT updated_at FROM cache WHERE key = ?",
    [key],
  );
  return row?.updated_at ?? null;
}

export async function setCacheIfAbsent(
  db: D1Database,
  key: string,
  value: string,
  updatedAt: number,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  reportCacheRowSize(key, value);
  const result = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO NOTHING`,
        )
        .bind(key, value, updatedAt)
        .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return (result.meta.changes ?? 0) > 0;
}

/**
 * Claims `key` for the window opening at `windowStartSec`: writes only when the
 * row is absent or predates the window, so D1 grants at most one writer per
 * window. A retried claim whose first response was lost reads as not granted.
 * `updatedAt` must fall inside the window, or a granted row would leave the
 * window claimable again.
 */
export async function claimCacheWindow(
  db: D1Database,
  key: string,
  value: string,
  { updatedAt, windowStartSec, signal }: { updatedAt: number; windowStartSec: number; signal?: AbortSignal },
): Promise<boolean> {
  if (!(updatedAt >= windowStartSec)) {
    throw new RangeError(`claimCacheWindow updatedAt ${updatedAt} precedes window start ${windowStartSec}`);
  }
  throwIfAborted(signal);
  reportCacheRowSize(key, value);
  const result = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
           WHERE cache.updated_at < ?`,
        )
        .bind(key, value, updatedAt, windowStartSec)
        .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return (result.meta.changes ?? 0) > 0;
}

export interface CacheEntryWrite {
  key: string;
  value: string;
}

/** D1's documented ceiling for one string or row; a larger cache value fails its write. */
const D1_MAX_ROW_BYTES = 2_000_000;
const CACHE_ROW_WARN_BYTES = Math.floor(D1_MAX_ROW_BYTES * 0.9);
const utf8 = new TextEncoder();

/** Warn before a growing cache value reaches the D1 row ceiling; only near-limit values are measured. */
export function reportCacheRowSize(key: string, value: string): void {
  // UTF-8 needs at most 3 bytes per UTF-16 code unit, so shorter values cannot reach the threshold.
  if (value.length * 3 < CACHE_ROW_WARN_BYTES) return;
  const bytes = utf8.encode(value).byteLength;
  if (bytes < CACHE_ROW_WARN_BYTES) return;
  const exceeded = bytes + utf8.encode(key).byteLength >= D1_MAX_ROW_BYTES;
  logWorkerEvent({
    scope: "lib", level: exceeded ? "error" : "warn", event: "cache_row_size_near_limit",
    message: `Cache value ${exceeded ? "exceeds" : "approaches"} the D1 row size ceiling`,
    metadata: { key, bytes, limitBytes: D1_MAX_ROW_BYTES },
  });
}

type CacheUpsertMode = "replace" | "if-newer";
export function prepareCacheUpsert(
  db: D1Database,
  entry: CacheEntryWrite & { updatedAt: number }, mode: CacheUpsertMode = "replace",
): D1PreparedStatement {
  reportCacheRowSize(entry.key, entry.value);
  return db.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         ${mode === "if-newer" ? "WHERE cache.updated_at <= excluded.updated_at" : ""}`
  ).bind(entry.key, entry.value, entry.updatedAt);
}

export async function setCachesAt(
  db: D1Database, entries: readonly CacheEntryWrite[],
  updatedAt: number,
  { mode = "replace", signal, waitOutResourceWindow }: { mode?: CacheUpsertMode; signal?: AbortSignal; waitOutResourceWindow?: boolean } = {},
): Promise<void> {
  throwIfAborted(signal);
  if (entries.length === 0) return;
  await batchExecute(db, entries.map((entry) => prepareCacheUpsert(db, { ...entry, updatedAt }, mode)), { signal, waitOutResourceWindow });
}

async function setCacheAt(
  db: D1Database,
  key: string,
  value: string,
  updatedAt: number,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<void> {
  throwIfAborted(signal);
  await runWithOverloadRetry(() => prepareCacheUpsert(db, { key, value, updatedAt }).run(), 3, signal, options);
  throwIfAborted(signal);
}

export async function setCache(
  db: D1Database, key: string, value: string, signal?: AbortSignal, options?: OverloadRetryOptions,
): Promise<void> {
  await setCacheAt(db, key, value, Math.floor(Date.now() / 1000), signal, options);
}
export async function setCacheMany(
  db: D1Database, entries: readonly CacheEntryWrite[], signal?: AbortSignal, options?: OverloadRetryOptions,
): Promise<void> {
  return setCachesAt(db, entries, Math.floor(Date.now() / 1000), { signal, waitOutResourceWindow: options?.waitOutResourceWindow });
}

export async function deleteCache(db: D1Database, key: string, signal?: AbortSignal): Promise<void> {
  await runWithOverloadRetry(() => db.prepare("DELETE FROM cache WHERE key = ?").bind(key).run(), 3, signal);
}

export async function readCacheWithPolicy<T>(
  db: D1Database,
  policy: CachePolicy<T>,
  /** Omitted, age is judged after the read, so an overload wait cannot freeze the clock. */
  nowSec?: number,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<PolicyCacheRead<T>> {
  if (policy.storage !== "d1-kv") throw new Error(`cache policy ${policy.schemaId} is not backed by D1 key/value cache`);
  const cached = await getCache(db, policy.key, signal, undefined, options);
  if (!cached) return { state: "missing", value: null, updatedAt: null, usable: false };
  const timestamp = assessFreshnessTimestamp(nowSec ?? Math.floor(Date.now() / 1000), cached.updatedAt);
  if (timestamp.reason != null) {
    if (policy.invalid === "delete") await deleteCache(db, policy.key, signal);
    return { state: "invalid", value: null, updatedAt: cached.updatedAt, usable: false, reason: timestamp.reason };
  }
  let value: T | null;
  try {
    value = policy.decode(cached.value);
  } catch {
    value = null;
  }
  if (value == null) {
    if (policy.invalid === "delete") await deleteCache(db, policy.key, signal);
    return { state: "invalid", value: null, updatedAt: cached.updatedAt, usable: false };
  }
  const fresh = policy.ttlSec == null || timestamp.ageSeconds <= policy.ttlSec;
  if (fresh) return { state: "fresh", value, updatedAt: cached.updatedAt, usable: true };
  return {
    state: "stale",
    value,
    updatedAt: cached.updatedAt,
    usable: policy.stale === "accept",
  };
}

export async function writeCacheWithPolicy<T>(
  db: D1Database,
  policy: CachePolicy<T>,
  value: T,
  updatedAt = Math.floor(Date.now() / 1000),
  signal?: AbortSignal,
): Promise<void> {
  if (policy.storage !== "d1-kv") throw new Error(`cache policy ${policy.schemaId} is not backed by D1 key/value cache`);
  await setCacheAt(db, policy.key, policy.encode(value), updatedAt, signal);
}


export async function shouldSkipFreshCache(db: D1Database, key: string, maxAgeSec: number): Promise<boolean> {
  const cached = await getCache(db, key);
  if (!cached) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (assessFreshnessTimestamp(nowSec, cached.updatedAt).reason != null) {
    // A future-dated clock is not freshness, and the if-newer write would keep
    // rejecting the producer's current-clock repair, so drop the row.
    await deleteCache(db, key);
    return false;
  }
  return nowSec - cached.updatedAt < maxAgeSec;
}

export interface CacheWriteResult {
  written: boolean;
  skippedBecauseNewer: boolean;
}

/**
 * Compare-and-swap cache write: writes when the existing row's timestamp is not
 * newer than `syncStartSec` (`updated_at <= syncStartSec`). Equal-timestamp
 * replacement is intentional (a same-clock retry or re-publication lands); only
 * an older clock is rejected, so a slow cron run cannot overwrite a newer run's
 * data. The timestamp is not a unique generation identity: two writers sharing
 * one clock replace each other.
 */
export async function setCacheIfNewer(
  db: D1Database,
  key: string,
  value: string,
  syncStartSec: number,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<CacheWriteResult> {
  throwIfAborted(signal);
  const result = await runWithOverloadRetry(() => prepareCacheUpsert(db, { key, value, updatedAt: syncStartSec }, "if-newer").run(), 3, signal, options);
  throwIfAborted(signal);
  if (result.meta.changes === 0) {
    logWorkerEvent({ scope: "lib", level: "info", event: "cache_write_skipped_newer", message: "Skipped cache write because existing data is newer", metadata: { key, syncStartSec } });
    return { written: false, skippedBecauseNewer: true };
  }
  return { written: true, skippedBecauseNewer: false };
}

export async function writeFreshnessSentinel(
  db: D1Database,
  key: FreshnessSentinelBackedCacheKey,
  syncStartSec: number,
  generationId: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const entry = buildFreshnessSentinelEntry(key, syncStartSec, generationId);
  await setCacheIfNewer(db, entry.key, entry.value, syncStartSec, signal);
  throwIfAborted(signal);
}

/** The `ok` sentinel row a producer publishes, for callers that write it inside their own atomic batch. */
export function buildFreshnessSentinelEntry(
  key: FreshnessSentinelBackedCacheKey,
  syncStartSec: number,
  generationId: string,
): CacheEntryWrite {
  if (!generationId.trim()) throw new Error("Freshness sentinel generation identity is required");
  return {
    key: getFreshnessSentinelCacheKey(key),
    value: JSON.stringify({
      updatedAt: syncStartSec,
      source: getFreshnessSentinelProducerJob(key),
      publishStatus: "ok",
      generationId,
    }),
  };
}
