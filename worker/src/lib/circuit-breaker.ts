/**
 * Circuit breaker for external data sources.
 * Tracks consecutive failures per source and prevents hammering downed APIs.
 * State is persisted in the D1 cache table under keys like "circuit:defillama-stablecoins".
 */

import {
  getCache,
  getCaches,
  readCacheWithPolicy,
  writeCacheWithPolicy,
  type CachePolicy,
  type CacheRetentionPolicy,
} from "./db-cache";
import { throwIfAborted } from "./abort";
import { CIRCUIT_OPEN_THRESHOLD, CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { assessFreshnessTimestamp } from "./api-freshness-age";
import { runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";
import { CIRCUIT_SOURCE } from "./constants";
import { WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES } from "@shared/lib/stablecoins/worker-runtime-registry";
import { z } from "zod";
import { CircuitRecordSchema, type CircuitRecord as SharedCircuitRecord } from "@shared/types/status/circuit";
import { parseJsonObjectWithSchema } from "./json-parse";
import { logWorkerEvent } from "./structured-log";

const PersistedCircuitRecordSchema = CircuitRecordSchema.extend({
  firstOpenedAt: z.number().nullable().optional(),
  probeAfter: z.number().int().nonnegative().optional(),
  stateToken: z.string().min(1).optional(),
});

export type CircuitRecord = SharedCircuitRecord & {
  firstOpenedAt?: number | null;
  probeAfter?: number;
  stateToken?: string;
};
export type CircuitState = CircuitRecord["state"];
export type CircuitOutcomeDecision = "success" | "failure" | "neutral";
export interface CircuitOutcomeRecord {
  before: CircuitRecord;
  after: CircuitRecord;
}

export interface CircuitProbeGeneration {
  stateToken: string | null;
  openedAt: number | null;
}

export type CircuitSettlementFence =
  | { kind: "closed-era" }
  | { kind: "half-open-probe"; probe: CircuitProbeGeneration };

export interface CircuitProbeClaimResult {
  admitted: boolean;
  state: CircuitState;
  probe: CircuitProbeGeneration | null;
  claimedHalfOpen: boolean;
  /** Pre-claim openedAt when this call transitioned open -> half-open, for unstarted-probe restoration. */
  preClaimOpenedAt?: number | null;
}

function nextCircuitStateToken(nowSec: number): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${nowSec}:${crypto.randomUUID()}`;
  }
  return `${nowSec}:${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

export function circuitProbeGenerationOf(record: CircuitRecord): CircuitProbeGeneration {
  return {
    stateToken: record.stateToken ?? null,
    openedAt: record.openedAt ?? null,
  };
}

export function matchesCircuitProbeGeneration(
  record: CircuitRecord,
  expected: CircuitProbeGeneration,
): boolean {
  if (expected.stateToken != null || record.stateToken != null) {
    return record.stateToken === expected.stateToken;
  }
  return record.openedAt === expected.openedAt;
}

const DEFAULT_RECORD: CircuitRecord = {
  state: "closed",
  consecutiveFailures: 0,
  lastFailureAt: null,
  lastSuccessAt: null,
  openedAt: null,
};
const CIRCUIT_RECORD_MEMO_POLICY = {
  storage: "isolate-memory",
  schemaId: "circuit-record:memo:v1",
  ttlSec: 5,
  stale: "reject",
  invalid: "delete",
} satisfies CacheRetentionPolicy;

/** An in-flight read belongs to one cancellation scope and wait bound; other callers start their own. */
interface PendingCircuitRead {
  promise: Promise<CircuitRecord>;
  signal: AbortSignal | undefined;
  retry: OverloadRetryOptions | undefined;
}

interface CircuitRecordMemoCache {
  records: Map<string, { record: CircuitRecord; expiresAtMs: number }>;
  reads: Map<string, PendingCircuitRead>;
  versions: Map<string, number>;
  /** Per-source clock of issued D1 reads, and the newest one the memo has accepted (it outlives the memo's TTL). */
  readSequences: Map<string, { issued: number; published: number }>;
}

let circuitRecordCacheByDb = new WeakMap<D1Database, CircuitRecordMemoCache>();

function cloneCircuitRecord(record: CircuitRecord): CircuitRecord {
  return { ...record };
}

function getCircuitRecordCache(db: D1Database): CircuitRecordMemoCache {
  let cache = circuitRecordCacheByDb.get(db);
  if (!cache) {
    cache = {
      records: new Map(),
      reads: new Map(),
      versions: new Map(),
      readSequences: new Map(),
    };
    circuitRecordCacheByDb.set(db, cache);
  }
  return cache;
}

function invalidateCircuitRecord(db: D1Database, source: string): void {
  const cache = getCircuitRecordCache(db);
  cache.records.delete(source);
  cache.reads.delete(source);
  cache.versions.set(source, (cache.versions.get(source) ?? 0) + 1);
}

function cacheKey(source: string): string {
  return `circuit:${source}`;
}

function circuitRecordPolicy(source: string): CachePolicy<CircuitRecord> {
  return {
    key: cacheKey(source),
    storage: "d1-kv",
    schemaId: "circuit-record:v1",
    ttlSec: null,
    stale: "accept",
    invalid: "retain",
    decode: (value) => {
      try {
        const parsed: unknown = JSON.parse(value);
        // Validate with the public contract while retaining forward-compatible cache fields.
        return PersistedCircuitRecordSchema.safeParse(parsed).success ? parsed as CircuitRecord : null;
      } catch {
        return null;
      }
    },
    encode: JSON.stringify,
  };
}

class InvalidCircuitRecordError extends Error {}

async function readCircuitRecordFromDb(
  db: D1Database, source: string, retry?: OverloadRetryOptions, signal?: AbortSignal,
): Promise<CircuitRecord> {
  const cached = await readCacheWithPolicy(db, circuitRecordPolicy(source), undefined, signal, retry);
  // A missing record intentionally permits first boot. Corrupt state must not
  // masquerade as that missing/closed record and admit reads.
  if (cached.state === "invalid") {
    throw new InvalidCircuitRecordError(`Invalid circuit record for ${source}`);
  }
  return cached.state === "fresh" || cached.state === "stale"
    ? cloneCircuitRecord(cached.value)
    : cloneCircuitRecord(DEFAULT_RECORD);
}

export async function getCircuitRecord(
  db: D1Database, source: string, retry?: OverloadRetryOptions, signal?: AbortSignal,
): Promise<CircuitRecord> {
  const cache = getCircuitRecordCache(db);
  const nowMs = Date.now();
  const memoized = cache.records.get(source);
  if (memoized && memoized.expiresAtMs > nowMs) {
    return cloneCircuitRecord(memoized.record);
  }

  const pending = cache.reads.get(source);
  if (pending && pending.signal === signal && pending.retry === retry) {
    return cloneCircuitRecord(await pending.promise);
  }

  const version = cache.versions.get(source) ?? 0;
  const sequences = cache.readSequences.get(source) ?? { issued: 0, published: 0 };
  cache.readSequences.set(source, sequences);
  let sequence = 0;
  // Callers with different scopes read concurrently and may settle in reverse, so
  // an older response must not replace a newer one. Each attempt takes a new
  // sequence: after an overload wait, the first attempt's order means nothing.
  const sequencedDb = {
    prepare: (sql: string) => {
      sequence = ++sequences.issued;
      return db.prepare(sql);
    },
  } as D1Database;
  const promise = readCircuitRecordFromDb(sequencedDb, source, retry, signal)
    .then((record) => {
      if ((cache.versions.get(source) ?? 0) === version && sequence > sequences.published) {
        sequences.published = sequence;
        cache.records.set(source, {
          record: cloneCircuitRecord(record),
          expiresAtMs: Date.now() + CIRCUIT_RECORD_MEMO_POLICY.ttlSec * 1_000,
        });
      }
      return record;
    })
    .finally(() => {
      if (cache.reads.get(source) === read) {
        cache.reads.delete(source);
      }
    });
  const read: PendingCircuitRead = { promise, signal, retry };
  cache.reads.set(source, read);
  return cloneCircuitRecord(await promise);
}

export interface CircuitRecordAdmission {
  record: CircuitRecord;
  /** The stored row was corrupt and was replaced with a fail-closed open record. */
  invalid: boolean;
}

/**
 * Read a circuit record for a decision that must not fail its caller. A corrupt
 * row is replaced, best-effort, by a fail-closed open record so the normal
 * open -> half-open probe can produce a measured outcome; this attempt is still
 * denied. `getCircuitRecord` stays strict for diagnostics.
 */
export async function getCircuitRecordForAdmission(
  db: D1Database,
  source: string,
  retry?: OverloadRetryOptions,
  signal?: AbortSignal,
): Promise<CircuitRecordAdmission> {
  try {
    return { record: await getCircuitRecord(db, source, retry, signal), invalid: false };
  } catch (error) {
    if (!(error instanceof InvalidCircuitRecordError)) throw error;
    return { record: await repairInvalidCircuitRecord(db, source, error, signal), invalid: true };
  }
}

/**
 * Persist a fail-closed open record via CAS so the normal probe interval has a
 * valid row to transition to half-open without overwriting a concurrent repair
 * or recovery from another isolate. A storage fault still yields the open
 * record for this read (and denies admission); the next invalid read retries.
 */
async function repairInvalidCircuitRecord(
  db: D1Database,
  source: string,
  error: unknown,
  signal?: AbortSignal,
  observedRow?: { value: string; updatedAt: number },
): Promise<CircuitRecord> {
  throwIfAborted(signal);
  const now = Math.floor(Date.now() / 1000);
  const record: CircuitRecord = {
    state: "open",
    consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
    // The corruption is the cause, not an observed provider failure; do not
    // invent a failure timestamp. openedAt still starts the probe interval.
    lastFailureAt: null,
    lastSuccessAt: null,
    openedAt: now,
    firstOpenedAt: now,
    stateToken: nextCircuitStateToken(now),
  };
  logWorkerEvent({
    scope: "lib", level: "warn", event: "circuit_record_invalid",
    message: "Circuit record invalid; replacing it with a fail-closed open record",
    provider: source, error, metadata: { state: "open" },
  });
  try {
    const freshRow = observedRow ?? await getCache(db, cacheKey(source), signal);
    throwIfAborted(signal);
    if (freshRow) {
      const freshTimestamp = assessFreshnessTimestamp(Math.floor(Date.now() / 1000), freshRow.updatedAt);
      const freshDecoded = freshTimestamp.reason == null ? circuitRecordPolicy(source).decode(freshRow.value) : null;
      if (!freshDecoded) {
        const repaired = await compareAndSwapCircuitRecord(
          db,
          source,
          freshRow.value,
          record,
          signal,
          freshRow.updatedAt,
        );
        if (!repaired) {
          invalidateCircuitRecord(db, source);
        }
      } else {
        invalidateCircuitRecord(db, source);
      }
    } else {
      invalidateCircuitRecord(db, source);
    }
  } catch (writeError) {
    throwIfAborted(signal);
    logWorkerEvent({
      scope: "lib", level: "warn", event: "circuit_record_repair_failed",
      message: "Failed to persist the fail-closed circuit record; denying this attempt",
      provider: source, error: writeError,
    });
  }
  return record;
}

async function setCircuitRecord(
  db: D1Database, source: string, record: CircuitRecord, signal?: AbortSignal,
): Promise<void> {
  invalidateCircuitRecord(db, source);
  try {
    await writeCacheWithPolicy(db, circuitRecordPolicy(source), record, undefined, signal);
  } finally {
    invalidateCircuitRecord(db, source);
  }
}

interface RawCircuitCasSnapshot {
  record: CircuitRecord;
  rawValue: string | null;
  invalid: boolean;
}

/** Reads the authoritative D1 row directly (bypassing the isolate memo) for CAS transitions. */
async function readRawCircuitRecordForCas(
  db: D1Database,
  source: string,
  signal?: AbortSignal,
): Promise<RawCircuitCasSnapshot> {
  const row = await getCache(db, cacheKey(source), signal);
  if (!row) {
    return { record: cloneCircuitRecord(DEFAULT_RECORD), rawValue: null, invalid: false };
  }
  const timestamp = assessFreshnessTimestamp(Math.floor(Date.now() / 1000), row.updatedAt);
  const decoded = timestamp.reason == null ? circuitRecordPolicy(source).decode(row.value) : null;
  if (!decoded) {
    const repaired = await repairInvalidCircuitRecord(
      db,
      source,
      new InvalidCircuitRecordError(`Invalid circuit record for ${source}`),
      signal,
      { value: row.value, updatedAt: row.updatedAt },
    );
    return { record: repaired, rawValue: null, invalid: true };
  }
  return { record: cloneCircuitRecord(decoded), rawValue: row.value, invalid: false };
}

async function compareAndSwapCircuitRecord(
  db: D1Database,
  source: string,
  expectedRawValue: string | null,
  record: CircuitRecord,
  signal?: AbortSignal,
  expectedUpdatedAt?: number,
): Promise<boolean> {
  invalidateCircuitRecord(db, source);
  const key = cacheKey(source);
  const encoded = circuitRecordPolicy(source).encode(record);
  const updatedAt = Math.floor(Date.now() / 1000);
  try {
    throwIfAborted(signal);
    const result = expectedRawValue === null
      ? await runWithOverloadRetry(
        () => db
          .prepare(
            `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO NOTHING`,
          )
          .bind(key, encoded, updatedAt)
          .run(),
        3,
        signal,
      )
      : expectedUpdatedAt !== undefined
        ? await runWithOverloadRetry(
          () => db
            .prepare(
              `UPDATE cache SET value = ?, updated_at = ?
               WHERE key = ? AND value = ? AND updated_at = ?`,
            )
            .bind(encoded, updatedAt, key, expectedRawValue, expectedUpdatedAt)
            .run(),
          3,
          signal,
        )
        : await runWithOverloadRetry(
          () => db
            .prepare(
              `UPDATE cache SET value = ?, updated_at = ?
               WHERE key = ? AND value = ?`,
            )
            .bind(encoded, updatedAt, key, expectedRawValue)
            .run(),
          3,
          signal,
        );
    throwIfAborted(signal);
    return (result.meta.changes ?? 0) > 0;
  } finally {
    invalidateCircuitRecord(db, source);
  }
}

const CIRCUIT_RECORD_READ_CHUNK_SIZE = 100;

/**
 * Read authoritative circuit rows for a bounded source allowlist. Status
 * surfaces use these rows so stale or missing secondary summaries cannot
 * report active circuit rows as closed.
 */
export async function getCircuitRecordsForSources(
  db: D1Database,
  sources: readonly string[],
): Promise<{ records: Record<string, CircuitRecord>; invalidSources: string[] }> {
  const records: Record<string, CircuitRecord> = {};
  const invalidSources: string[] = [];
  const uniqueSources = [...new Set(sources)].filter((source) => source.length > 0);
  for (let offset = 0; offset < uniqueSources.length; offset += CIRCUIT_RECORD_READ_CHUNK_SIZE) {
    const chunk = uniqueSources.slice(offset, offset + CIRCUIT_RECORD_READ_CHUNK_SIZE);
    const keys = chunk.map(cacheKey);
    const cached = await getCaches(db, keys);
    for (const source of chunk) {
      const row = cached.get(cacheKey(source));
      if (!row) continue;
      const timestamp = assessFreshnessTimestamp(Math.floor(Date.now() / 1000), row.updatedAt);
      const parsed = timestamp.reason == null ? circuitRecordPolicy(source).decode(row.value) : null;
      if (parsed) records[source] = cloneCircuitRecord(parsed);
      else invalidSources.push(source);
    }
  }
  return { records, invalidSources };
}

/**
 * Returns true if a fetch should be attempted for this source.
 * Transitions open -> half-open when the probe interval has elapsed.
 *
 * Half-open is probe-gated: the transition is persisted before the probe runs,
 * so a caller that aborts before `recordOutcome()` would otherwise leave the
 * breaker in a state that admits every request. A half-open record with no
 * recorded outcome for two probe intervals reverts to open.
 *
 * `allowHalfOpenProbe: false` is for consumers that never record an outcome
 * (e.g. Sui shadow gRPC): they only pass a closed circuit and never move
 * open -> half-open, so recovery stays with live Dwellir traffic.
 * "preview" checks eligibility without reserving a new probe. A planner
 * must repeat normal admission once the dependencies for a real read exist.
 * Corrupt records and abandoned probes still receive the usual repairs.
 * `retry` lets a scheduled caller wait out a D1 resource window within its own
 * deadline; request paths omit it and keep the short backoff. `signal` wakes
 * that wait, and an aborted caller throws before any repair or probe write: it
 * will never fetch, so it must not spend the probe.
 */
export async function shouldAttemptFetch(
  db: D1Database,
  source: string,
  options: {
    allowHalfOpenProbe?: boolean | "preview";
    retry?: OverloadRetryOptions;
    signal?: AbortSignal;
    onProbeClaim?: (probe: CircuitProbeGeneration) => void;
  } = {},
): Promise<boolean> {
  // DEX, Yield and the audit share one long provider cutoff across D1 handles.
  if (source === CIRCUIT_SOURCE.DL_YIELDS && (options.allowHalfOpenProbe ?? true) === true) {
    const claim = await claimCircuitProbe(db, source, options);
    if (claim.probe) options.onProbeClaim?.(claim.probe);
    return claim.admitted;
  }
  // Corrupt state must not admit a read (R2), but an admission predicate must
  // not fail its caller's request either: a public endpoint degrades to its
  // retained cache instead of a 500. The admission read persists a fail-closed
  // open row, so the next probe interval can produce a measured outcome.
  const { record, invalid } = await getCircuitRecordForAdmission(db, source, options.retry, options.signal);
  throwIfAborted(options.signal);
  if (invalid) return false;
  if (record.state === "closed") return true;
  if (options.allowHalfOpenProbe === false) return false;
  const now = Math.floor(Date.now() / 1000);

  if (record.state === "open") {
    if (record.probeAfter != null && now < record.probeAfter) return false;
    if (record.openedAt === null) {
      // Read fresh D1 state and CAS-repair the missing cooldown clock so a stale
      // memoized row never overwrites another isolate's recovery.
      const fresh = await readRawCircuitRecordForCas(db, source, options.signal);
      throwIfAborted(options.signal);
      if (fresh.invalid) return false;
      if (fresh.record.state === "closed") return true;
      if (fresh.record.state === "open" && fresh.record.openedAt === null) {
        fresh.record.openedAt = now;
        fresh.record.firstOpenedAt ??= now;
        fresh.record.stateToken = nextCircuitStateToken(now);
        const repaired = await compareAndSwapCircuitRecord(db, source, fresh.rawValue, fresh.record, options.signal);
        void repaired;
        return false;
      }
      if (fresh.record.state === "open") {
        if (fresh.record.openedAt !== null && now >= (fresh.record.probeAfter ?? 0) && now - fresh.record.openedAt >= CIRCUIT_PROBE_INTERVAL_SEC) {
          if (options.allowHalfOpenProbe === "preview") return true;
          fresh.record.firstOpenedAt ??= fresh.record.openedAt;
          fresh.record.state = "half-open";
          fresh.record.openedAt = now;
          fresh.record.stateToken = nextCircuitStateToken(now);
          const transitioned = await compareAndSwapCircuitRecord(db, source, fresh.rawValue, fresh.record, options.signal);
          if (transitioned) {
            logWorkerEvent({ scope: "lib", level: "info", event: "circuit_probe_allowed", message: "Circuit transitioned from open to half-open", provider: source, metadata: { state: "half-open" } });
          }
          return transitioned;
        }
        return false;
      }
      return true;
    }
    if (now - record.openedAt >= CIRCUIT_PROBE_INTERVAL_SEC) {
      if (options.allowHalfOpenProbe === "preview") return true;
      // Transition to half-open — allow one probe request and stamp probe admission time
      // so unresolved-probe expiry measures time since admission, not an ancient lastFailureAt.
      record.firstOpenedAt ??= record.openedAt;
      record.state = "half-open";
      record.openedAt = now;
      record.stateToken = nextCircuitStateToken(now);
      await setCircuitRecord(db, source, record, options.signal);
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_probe_allowed", message: "Circuit transitioned from open to half-open", provider: source, metadata: { state: "half-open" } });
      return true;
    }
    return false;
  }

  const probeReferenceAt = record.openedAt ?? record.lastFailureAt ?? 0;
  if (now - probeReferenceAt >= CIRCUIT_PROBE_INTERVAL_SEC * 2) {
    // Re-read authoritative D1 state and CAS-revert expired half-open probes so
    // a stale memoized row can never overwrite another isolate's recent recovery.
    const fresh = await readRawCircuitRecordForCas(db, source, options.signal);
    throwIfAborted(options.signal);
    if (fresh.invalid) return false;
    if (fresh.record.state === "closed") return true;
    if (fresh.record.state === "half-open") {
      const freshProbeRef = fresh.record.openedAt ?? fresh.record.lastFailureAt ?? 0;
      if (now - freshProbeRef >= CIRCUIT_PROBE_INTERVAL_SEC * 2) {
        fresh.record.firstOpenedAt ??= fresh.record.openedAt ?? now;
        fresh.record.state = "open";
        fresh.record.openedAt = now;
        fresh.record.stateToken = nextCircuitStateToken(now);
        const reverted = await compareAndSwapCircuitRecord(db, source, fresh.rawValue, fresh.record, options.signal);
        if (reverted) {
          logWorkerEvent({ scope: "lib", level: "warn", event: "circuit_probe_unresolved", message: "Circuit reverted from half-open to open after an unresolved probe", provider: source, metadata: { state: "open" } });
        }
        return false;
      }
      return true;
    }
    // fresh.record.state === "open"
    if (fresh.record.openedAt !== null && now >= (fresh.record.probeAfter ?? 0) && now - fresh.record.openedAt >= CIRCUIT_PROBE_INTERVAL_SEC) {
      return options.allowHalfOpenProbe === "preview";
    }
    return false;
  }
  // half-open: allow one probe
  return true;
}

/**
 * CAS-fenced probe admission for overlapping callers (e.g. live Dwellir traffic).
 * Transitions open -> half-open with a fresh `stateToken` via compare-and-swap
 * and returns the claimed probe generation so settlement is strictly fenced.
 * Never hands an active half-open token to a second overlapping caller.
 */
export async function claimCircuitProbe(
  db: D1Database,
  source: string,
  options: { signal?: AbortSignal } = {},
): Promise<CircuitProbeClaimResult> {
  const { record, rawValue, invalid } = await readRawCircuitRecordForCas(db, source, options.signal);
  throwIfAborted(options.signal);
  if (invalid) {
    return { admitted: false, state: "open", probe: null, claimedHalfOpen: false };
  }
  if (record.state === "closed") {
    return { admitted: true, state: "closed", probe: null, claimedHalfOpen: false };
  }

  const now = Math.floor(Date.now() / 1000);
  if (record.state === "open") {
    if (record.openedAt === null) {
      record.openedAt = now;
      record.firstOpenedAt ??= now;
      record.stateToken = nextCircuitStateToken(now);
      const repaired = await compareAndSwapCircuitRecord(db, source, rawValue, record, options.signal);
      void repaired;
      return { admitted: false, state: "open", probe: null, claimedHalfOpen: false };
    }
    if (now < (record.probeAfter ?? 0) || now - record.openedAt < CIRCUIT_PROBE_INTERVAL_SEC) {
      return { admitted: false, state: "open", probe: null, claimedHalfOpen: false };
    }
    const preClaimOpenedAt = record.openedAt;
    record.firstOpenedAt ??= record.openedAt;
    record.state = "half-open";
    record.openedAt = now;
    record.stateToken = nextCircuitStateToken(now);
    let swapped: boolean;
    try {
      swapped = await compareAndSwapCircuitRecord(db, source, rawValue, record, options.signal);
    } catch (error) {
      // D1 may have committed the claim just as its caller was cancelled.
      if (options.signal?.aborted) {
        await recordFencedOutcomeDecision(db, source, "neutral",
          { kind: "half-open-probe", probe: circuitProbeGenerationOf(record) }, { restoreOpenedAt: preClaimOpenedAt });
      }
      throw error;
    }
    if (!swapped) {
      return { admitted: false, state: "open", probe: null, claimedHalfOpen: false };
    }
    logWorkerEvent({
      scope: "lib",
      level: "info",
      event: "circuit_probe_allowed",
      message: "Circuit transitioned from open to half-open",
      provider: source,
      metadata: { state: "half-open" },
    });
    return {
      admitted: true,
      state: "half-open",
      probe: circuitProbeGenerationOf(record),
      claimedHalfOpen: true,
      preClaimOpenedAt,
    };
  }

  const probeReferenceAt = record.openedAt ?? record.lastFailureAt ?? 0;
  if (now - probeReferenceAt >= CIRCUIT_PROBE_INTERVAL_SEC * 2) {
    record.firstOpenedAt ??= record.openedAt ?? now;
    record.state = "open";
    record.openedAt = now;
    record.stateToken = nextCircuitStateToken(now);
    const reverted = await compareAndSwapCircuitRecord(db, source, rawValue, record, options.signal);
    if (reverted) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "circuit_probe_unresolved",
        message: "Circuit reverted from half-open to open after an unresolved probe",
        provider: source,
        metadata: { state: "open" },
      });
    }
    return { admitted: false, state: "open", probe: null, claimedHalfOpen: false };
  }
  // Exclusive probe ownership: never hand an active half-open token to another job.
  return {
    admitted: false,
    state: "half-open",
    probe: null,
    claimedHalfOpen: false,
  };
}

interface CircuitFailureOptions {
  openImmediately?: boolean;
  cooldownSec?: number;
}

function applyCooldown(record: CircuitRecord, now: number, options?: CircuitFailureOptions): void {
  const seconds = Math.floor(options?.cooldownSec ?? 0);
  if (options?.openImmediately && seconds > 0 && Number.isSafeInteger(now + seconds)) {
    record.probeAfter = Math.max(record.probeAfter ?? 0, now + seconds);
  }
}

/**
 * Records the outcome of a fetch attempt and handles state transitions.
 *
 * DL Yields uses exclusive claims and fenced outcomes. For other legacy
 * callers there is a known TOCTOU window between shouldAttemptFetch() and
 * recordOutcome() — concurrent cron jobs can both read "half-open" and both
 * probe. That is accepted best-effort protection: the breaker reduces outage
 * load probabilistically and does not promise strict mutual exclusion. D1 is
 * not the limit — this module performs best-effort reads/writes by design.
 * Strict single-probe semantics would need an explicit SQL-fenced claim in the
 * same statement (the pattern used by `scheduled-slot-fence.ts` owner/
 * generation updates), which this breaker deliberately does not add.
 */
export async function recordOutcome(
  db: D1Database,
  source: string,
  success: boolean,
  options?: CircuitFailureOptions & { fence?: CircuitSettlementFence },
): Promise<CircuitOutcomeRecord> {
  if (options?.fence || source === CIRCUIT_SOURCE.DL_YIELDS) {
    // Producers pass their admission fence. The legacy boolean API must also
    // use CAS, and can recover only a currently admitted half-open probe.
    let fence = options?.fence;
    if (!fence) {
      const { record } = await readRawCircuitRecordForCas(db, source);
      fence = record.state === "half-open"
        ? { kind: "half-open-probe", probe: circuitProbeGenerationOf(record) }
        : { kind: "closed-era" };
    }
    const result = await recordFencedOutcomeDecision(db, source, success ? "success" : "failure", fence, options);
    if (result) return result;
    const { record } = await readRawCircuitRecordForCas(db, source);
    return { before: record, after: cloneCircuitRecord(record) };
  }
  // A corrupt row is repaired to a fail-closed open record before the measured
  // outcome is applied; it never falls back to a closed/default record.
  const { record } = await getCircuitRecordForAdmission(db, source);
  const before = { ...record };
  const now = Math.floor(Date.now() / 1000);

  if (success) {
    const wasOpen = record.state === "open" || record.state === "half-open";
    record.state = "closed";
    record.consecutiveFailures = 0;
    record.lastSuccessAt = now;
    record.openedAt = null;
    delete record.firstOpenedAt;
    delete record.probeAfter;
    delete record.stateToken;
    await setCircuitRecord(db, source, record);
    if (wasOpen) {
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_recovered", message: "Circuit closed after recovery", provider: source, metadata: { state: "closed" } });
    }
    return { before, after: { ...record } };
  }

  record.consecutiveFailures++;
  record.lastFailureAt = now;
  applyCooldown(record, now, options);

  if (record.state === "half-open") {
    record.firstOpenedAt ??= record.openedAt ?? now;
    record.state = "open";
    record.openedAt = now;
    record.stateToken = nextCircuitStateToken(now);
    logWorkerEvent({ scope: "lib", level: "info", event: "circuit_probe_failed", message: "Circuit reopened after a failed probe", provider: source, metadata: { state: "open", consecutiveFailures: record.consecutiveFailures } });
  } else if ((options?.openImmediately || record.consecutiveFailures >= CIRCUIT_OPEN_THRESHOLD) && record.state === "closed") {
    record.state = "open";
    record.openedAt = now;
    record.firstOpenedAt = now;
    record.stateToken = nextCircuitStateToken(now);
    logWorkerEvent({ scope: "lib", level: "info", event: "circuit_opened", message: "Circuit opened after upstream failure", provider: source, metadata: { state: "open", consecutiveFailures: record.consecutiveFailures } });
  } else if (record.state === "open") {
    record.firstOpenedAt ??= record.openedAt ?? now;
    record.stateToken ??= nextCircuitStateToken(now);
  }

  await setCircuitRecord(db, source, record);
  return { before, after: { ...record } };
}

export function mapCronStatusToCircuitOutcome(status: string | null | undefined): CircuitOutcomeDecision {
  if (status === "error") {
    return "failure";
  }
  if (status === "ok" || status == null) {
    return "success";
  }
  return "neutral";
}

/**
 * Reverts an admitted half-open probe back to open without incrementing
 * consecutiveFailures or fabricating a failure timestamp. Neutral outcomes
 * neither prove recovery nor indict the upstream, so closed/open circuits stay
 * untouched while an admitted half-open probe does not remain stranded.
 */
export async function settleHalfOpenNeutral(
  db: D1Database,
  source: string,
): Promise<CircuitOutcomeRecord | null> {
  const { record, invalid } = await getCircuitRecordForAdmission(db, source);
  if (invalid || record.state !== "half-open") return null;
  if (source === CIRCUIT_SOURCE.DL_YIELDS) {
    return recordFencedOutcomeDecision(db, source, "neutral", { kind: "half-open-probe", probe: circuitProbeGenerationOf(record) });
  }
  const before = { ...record };
  const now = Math.floor(Date.now() / 1000);
  record.firstOpenedAt ??= record.openedAt ?? now;
  record.state = "open";
  record.openedAt = now;
  record.stateToken = nextCircuitStateToken(now);
  await setCircuitRecord(db, source, record);
  logWorkerEvent({
    scope: "lib",
    level: "info",
    event: "circuit_probe_neutral",
    message: "Circuit reverted from half-open to open after a neutral probe",
    provider: source,
    metadata: { state: "open" },
  });
  return { before, after: { ...record } };
}

/**
 * Generation-fenced CAS outcome settlement.
 * - `closed-era`: a delayed success never closes a circuit that opened or
 *   entered half-open after the job started; failures never disrupt a later
 *   half-open probe.
 * - `half-open-probe`: success, failure, and neutral settle ONLY if the circuit
 *   is still in `half-open` with the matching probe generation.
 */
export async function recordFencedOutcomeDecision(
  db: D1Database,
  source: string,
  decision: CircuitOutcomeDecision,
  fence: CircuitSettlementFence,
  options?: CircuitFailureOptions & { restoreOpenedAt?: number | null },
): Promise<CircuitOutcomeRecord | null> {
  let sawExistingRow = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { record, rawValue, invalid } = await readRawCircuitRecordForCas(db, source);
    if (invalid) return null;
    if (rawValue !== null) {
      sawExistingRow = true;
    } else if (sawExistingRow) {
      // An observed row disappeared mid-flight (e.g. operator DELETE/reset);
      // stop cleanly instead of recreating the deleted row via INSERT.
      return null;
    }

    if (fence.kind === "closed-era") {
      if (decision === "neutral") return null;
      if (decision === "success" && record.state !== "closed") return null;
      if (decision === "failure" && record.state === "half-open") return null;
    } else if (record.state !== "half-open" || !matchesCircuitProbeGeneration(record, fence.probe)) {
      return null;
    }

    const before = cloneCircuitRecord(record);
    const now = Math.floor(Date.now() / 1000);
    let eventName: "circuit_recovered" | "circuit_probe_failed" | "circuit_opened" | "circuit_probe_neutral" | null = null;

    if (decision === "success") {
      const wasOpen = record.state === "open" || record.state === "half-open";
      record.state = "closed";
      record.consecutiveFailures = 0;
      record.lastSuccessAt = now;
      record.openedAt = null;
      delete record.firstOpenedAt;
      delete record.probeAfter;
      delete record.stateToken;
      if (wasOpen) eventName = "circuit_recovered";
    } else if (decision === "failure") {
      record.consecutiveFailures++;
      record.lastFailureAt = now;
      applyCooldown(record, now, options);
      if (record.state === "half-open") {
        record.firstOpenedAt ??= record.openedAt ?? now;
        record.state = "open";
        record.openedAt = now;
        record.stateToken = nextCircuitStateToken(now);
        eventName = "circuit_probe_failed";
      } else if ((options?.openImmediately || record.consecutiveFailures >= CIRCUIT_OPEN_THRESHOLD) && record.state === "closed") {
        record.state = "open";
        record.openedAt = now;
        record.firstOpenedAt = now;
        record.stateToken = nextCircuitStateToken(now);
        eventName = "circuit_opened";
      } else if (record.state === "open") {
        record.firstOpenedAt ??= record.openedAt ?? now;
        record.stateToken ??= nextCircuitStateToken(now);
      }
    } else {
      record.firstOpenedAt ??= record.openedAt ?? now;
      record.state = "open";
      record.openedAt = options?.restoreOpenedAt != null ? options.restoreOpenedAt : now;
      record.stateToken = nextCircuitStateToken(now);
      eventName = "circuit_probe_neutral";
    }

    const swapped = await compareAndSwapCircuitRecord(db, source, rawValue, record);
    if (!swapped) continue;

    if (eventName === "circuit_recovered") {
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_recovered", message: "Circuit closed after recovery", provider: source, metadata: { state: "closed" } });
    } else if (eventName === "circuit_probe_failed") {
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_probe_failed", message: "Circuit reopened after a failed probe", provider: source, metadata: { state: "open", consecutiveFailures: record.consecutiveFailures } });
    } else if (eventName === "circuit_opened") {
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_opened", message: "Circuit opened after upstream failure", provider: source, metadata: { state: "open", consecutiveFailures: record.consecutiveFailures } });
    } else if (eventName === "circuit_probe_neutral") {
      logWorkerEvent({ scope: "lib", level: "info", event: "circuit_probe_neutral", message: "Circuit reverted from half-open to open after a neutral probe", provider: source, metadata: { state: "open" } });
    }
    return { before, after: cloneCircuitRecord(record) };
  }
  return null;
}

export async function recordOutcomeDecision(
  db: D1Database,
  source: string,
  outcome: CircuitOutcomeDecision,
): Promise<void> {
  if (outcome === "neutral") {
    await settleHalfOpenNeutral(db, source);
    return;
  }
  await recordOutcome(db, source, outcome === "success");
}

/**
 * When there are no candidates to probe and the breaker is non-closed,
 * record success so the breaker can transition toward closed on the next
 * read. Prevents sources whose candidate set temporarily empties from
 * staying open indefinitely.
 *
 * A corrupt row is only repaired here, never closed: the repair is not an
 * observed provider outcome, so the repaired open row waits for the measured
 * half-open probe (R2/ADR-29).
 */
export async function recoverBreakerOnNoCandidate(
  db: D1Database,
  source: string,
): Promise<void> {
  const { record, invalid } = await getCircuitRecordForAdmission(db, source);
  if (invalid || record.state === "closed") return;
  await recordOutcome(db, source, true);
}

/** No-candidate recovery is best-effort bookkeeping; a storage fault must not abort the caller's collected work. */
export async function recoverBreakerOnNoCandidateSafe(
  db: D1Database,
  source: string,
): Promise<void> {
  try {
    await recoverBreakerOnNoCandidate(db, source);
  } catch (err) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "circuit_outcome_write_failed", message: "Failed to record circuit outcome", provider: source, error: err });
  }
}

/** Non-blocking circuit telemetry write for best-effort callers. */
export async function recordOutcomeSafe(
  db: D1Database,
  source: string,
  success: boolean,
): Promise<CircuitOutcomeRecord | null> {
  try {
    return await recordOutcome(db, source, success);
  } catch (err) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "circuit_outcome_write_failed", message: "Failed to record circuit outcome", provider: source, error: err });
    return null;
  }
}

/** Read all known circuit states for health/status endpoints */
export async function getCircuitStates(db: D1Database): Promise<Record<string, CircuitRecord>> {
  const result = await db
    // Rowid order keeps the listing (and the health payload built from it) in the order the old table scan returned.
    .prepare("SELECT key, value FROM cache WHERE key >= 'circuit:' AND key < 'circuit;' ORDER BY rowid")
    .all<{ key: string; value: string }>();
  const states: Record<string, CircuitRecord> = {};
  for (const row of result.results ?? []) {
    const source = row.key.replace("circuit:", "");
    const decoded = parseJsonObjectWithSchema(row.value, PersistedCircuitRecordSchema);
    if (decoded) states[source] = decoded;
    else if (getActiveCircuitSources().has(source)) throw new InvalidCircuitRecordError(`Invalid circuit record for ${source}`);
  }
  return states;
}

// The runtime registry is static per isolate — memoize to avoid recomputing on
// every /health or /public-status-history request.
let _activeCircuitSources: Set<string> | undefined;

/** @internal Reset per-isolate memoized state so test files can share a process. */
export function resetCircuitBreakerStateForTests(): void {
  circuitRecordCacheByDb = new WeakMap<D1Database, CircuitRecordMemoCache>();
  _activeCircuitSources = undefined;
}

function getActiveCircuitSources(): Set<string> {
  if (!_activeCircuitSources) {
    _activeCircuitSources = new Set([...Object.values(CIRCUIT_SOURCE), ...WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES]);
  }
  return _activeCircuitSources;
}

export function listActiveCircuitSources(): string[] {
  return [...getActiveCircuitSources()].sort();
}

export function filterStaleLiveReserveCircuitStates(
  circuits: Record<string, CircuitRecord>,
): Record<string, CircuitRecord> {
  const configuredLiveReserveSources = new Set(WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES);
  return Object.fromEntries(
    Object.entries(circuits).filter(
      ([source]) => !source.startsWith("live-reserves:") || configuredLiveReserveSources.has(source),
    ),
  );
}

export function filterInactiveCircuitStates(circuits: Record<string, CircuitRecord>): Record<string, CircuitRecord> {
  const activeCircuitSources = getActiveCircuitSources();
  return Object.fromEntries(Object.entries(circuits).filter(([source]) => activeCircuitSources.has(source)));
}
