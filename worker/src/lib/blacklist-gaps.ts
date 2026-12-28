import { logWorkerEventArgs } from "./structured-log";
import { BLACKLIST_PROOF_CATCHUP_WINDOW_SEC, BLACKLIST_RECENT_WINDOW_SEC } from "@shared/lib/status-thresholds";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { assessFreshnessTimestamp } from "./api-freshness-age";
import { D1_HEAVY_STATEMENT_IDLE_RATIO, D1_RESOURCE_WINDOW_MS } from "./d1-overload-retry";
import { sleepWithSignal, throwIfAborted } from "./abort";
import { parseJsonObject } from "./json-parse";
import { isBlacklistAmountGapStatus } from "@shared/lib/blacklist";
import { BLACKLIST_AMOUNT_STATUS_VALUES } from "@shared/types/blacklist";
import { BLACKLIST_PUBLIC_EVENT_SQL } from "./blacklist/shared";
import {
  BLACKLIST_DERIVED_GENERATION_KEY,
  BLACKLIST_GAP_METRICS_CACHE_VERSION,
  getBlacklistGapMetricsCacheKey,
  type BlacklistGapMetricsCacheKind,
} from "./blacklist-cache-keys";

export interface BlacklistGapMetrics {
  totalEvents: number;
  missingAmounts: number;
  recentMissingAmounts: number;
  recentWindowSec: number;
  missingRatio: number;
  /** Internal status inputs; public counts retain all gaps and their ordinary recent window. */
  classificationMissingAmounts: number;
  classificationWatchCount: number;
  unrecoverableMissingAmounts: number;
  oldestRecoverableAgeSec: number | null;
  neverAttemptedCount: number;
  repeatedFailureCount: number;
  statusDistribution: Record<string, number>;
  sourceDistribution: Record<string, number>;
}

export interface BlacklistGapMetricsOptions {
  recentWindowSec?: number;
  includeDistributions?: boolean;
  producerSnapshotTtlSec?: number;
  cacheTtlSec?: number;
}

const DEFAULT_BLACKLIST_GAP_METRICS_CACHE_TTL_SEC = 300;
// A producer snapshot is accepted while its own materialization is inside the freshness budget the
// blacklist summary endpoint grades against. The row's `updated_at` is the oldest config's coverage
// clock, which one lagging config can hold back for days without making these counts old.
const DEFAULT_BLACKLIST_GAP_METRICS_PRODUCER_SNAPSHOT_TTL_SEC =
  API_FRESHNESS_MAX_AGE_SEC.blacklistSummary;

/** Starts a heavy D1 statement now, or once the statements queued before it allow. */
export type BlacklistStatementRunner = <T>(statement: () => Promise<T>) => Promise<T>;

const runImmediately: BlacklistStatementRunner = (statement) => statement();

/**
 * Run a cron tail's heavy ledger aggregates one at a time, idling after each for a multiple of its
 * wall time so the tail leaves D1's rolling resource window to concurrent producers. Work between
 * statements counts as idle time, and idling never runs past `idleUntilMs`. The first failure or
 * an abort refuses every queued statement, so a retry cannot overlap them; retry with a new runner.
 */
export function createPacedBlacklistStatementRunner(options: {
  idleUntilMs: number;
  signal?: AbortSignal;
}): BlacklistStatementRunner {
  let queue: Promise<void> = Promise.resolve();
  let readyAtMs = 0;
  let failure: { error: unknown } | undefined;
  return (statement) => {
    const run = queue.then(async () => {
      if (failure) throw failure.error;
      try {
        const idleMs = Math.min(readyAtMs, options.idleUntilMs) - Date.now();
        if (idleMs > 0) await sleepWithSignal(idleMs, options.signal);
        throwIfAborted(options.signal);
        const startedAtMs = Date.now();
        const result = await statement();
        const endedAtMs = Date.now();
        readyAtMs = endedAtMs + Math.min(D1_RESOURCE_WINDOW_MS, (endedAtMs - startedAtMs) * D1_HEAVY_STATEMENT_IDLE_RATIO);
        return result;
      } catch (error) {
        failure = { error };
        throw error;
      }
    });
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
}

interface CachedBlacklistGapMetricsPayload {
  version: typeof BLACKLIST_GAP_METRICS_CACHE_VERSION;
  materializedAt?: number;
  includeDistributions: boolean;
  recentWindowSec: number;
  metrics: BlacklistGapMetrics;
}

function normalizeOptions(input: number | BlacklistGapMetricsOptions | undefined): Required<BlacklistGapMetricsOptions> {
  if (typeof input === "number") {
    return {
      recentWindowSec: input,
      includeDistributions: true,
      producerSnapshotTtlSec: 0,
      cacheTtlSec: 0,
    };
  }
  return {
    recentWindowSec: input?.recentWindowSec ?? BLACKLIST_RECENT_WINDOW_SEC,
    includeDistributions: input?.includeDistributions ?? true,
    producerSnapshotTtlSec: input?.producerSnapshotTtlSec ?? 0,
    cacheTtlSec: input?.cacheTtlSec ?? 0,
  };
}

function isMetricsPayload(value: unknown): value is BlacklistGapMetrics {
  if (typeof value !== "object" || value == null || Array.isArray(value)) return false;
  const candidate = value as Partial<BlacklistGapMetrics>;
  return (
    typeof candidate.totalEvents === "number"
    && typeof candidate.missingAmounts === "number"
    && typeof candidate.recentMissingAmounts === "number"
    && typeof candidate.recentWindowSec === "number"
    && typeof candidate.missingRatio === "number"
    && typeof candidate.classificationMissingAmounts === "number"
    && typeof candidate.classificationWatchCount === "number"
    && typeof candidate.unrecoverableMissingAmounts === "number"
    && (typeof candidate.oldestRecoverableAgeSec === "number" || candidate.oldestRecoverableAgeSec == null)
    && typeof candidate.neverAttemptedCount === "number"
    && typeof candidate.repeatedFailureCount === "number"
    && typeof candidate.statusDistribution === "object"
    && candidate.statusDistribution != null
    && !Array.isArray(candidate.statusDistribution)
    && typeof candidate.sourceDistribution === "object"
    && candidate.sourceDistribution != null
    && !Array.isArray(candidate.sourceDistribution)
  );
}

function parseCachedMetrics(
  value: string,
  options: Required<BlacklistGapMetricsOptions>,
): { metrics: BlacklistGapMetrics; materializedAt: number | null } | null {
  const payload = parseJsonObject<Partial<CachedBlacklistGapMetricsPayload>>(value);
  if (
    !payload
    || payload.version !== BLACKLIST_GAP_METRICS_CACHE_VERSION
    || payload.includeDistributions !== options.includeDistributions
    || payload.recentWindowSec !== options.recentWindowSec
    || !isMetricsPayload(payload.metrics)
  ) {
    return null;
  }
  return {
    metrics: payload.metrics,
    materializedAt: typeof payload.materializedAt === "number" && Number.isFinite(payload.materializedAt)
      ? payload.materializedAt
      : null,
  };
}

function ageCachedMetrics(metrics: BlacklistGapMetrics, cachedAt: number, now: number): BlacklistGapMetrics | null {
  // A future-dated cache clock cannot age the cached metrics: reject the entry
  // so the caller recomputes live instead of publishing a clamped age.
  const cachedAgeSec = assessFreshnessTimestamp(now, cachedAt).ageSeconds;
  if (cachedAgeSec == null) return null;
  if (metrics.oldestRecoverableAgeSec == null) return metrics;
  return {
    ...metrics,
    oldestRecoverableAgeSec: metrics.oldestRecoverableAgeSec + cachedAgeSec,
  };
}

async function readCachedMetrics(
  db: D1Database,
  now: number,
  options: Required<BlacklistGapMetricsOptions>,
  kind: BlacklistGapMetricsCacheKind,
): Promise<BlacklistGapMetrics | null> {
  const ttlSec = kind === "producer" ? options.producerSnapshotTtlSec : options.cacheTtlSec;
  if (ttlSec <= 0) return null;
  const row = await db
    .prepare("/* blacklist-gap-metrics-cache-read */ SELECT value, updated_at FROM cache WHERE key = ?")
    .bind(getBlacklistGapMetricsCacheKey(options, kind))
    .first<{ value: string; updated_at: number }>();
  if (!row) return null;
  const parsed = parseCachedMetrics(row.value, options);
  if (!parsed) return null;
  const materializedAt = parsed.materializedAt ?? row.updated_at;
  return now - materializedAt > ttlSec ? null : ageCachedMetrics(parsed.metrics, materializedAt, now);
}

async function writeCachedMetrics(
  db: D1Database,
  now: number,
  options: Required<BlacklistGapMetricsOptions>,
  metrics: BlacklistGapMetrics,
): Promise<void> {
  if (options.cacheTtlSec <= 0) return;
  await prepareMetricsCacheRow(db, now, options, metrics, "request").run();
}

/** With `fence`, the row lands only while the derived generation is still the one captured before the reads. */
function prepareMetricsCacheRow(
  db: D1Database,
  freshnessAt: number,
  options: Pick<Required<BlacklistGapMetricsOptions>, "recentWindowSec" | "includeDistributions">,
  metrics: BlacklistGapMetrics,
  kind: BlacklistGapMetricsCacheKind,
  materializedAt = freshnessAt,
  fence?: { generation: string | null },
): D1PreparedStatement {
  const payload: CachedBlacklistGapMetricsPayload = {
    version: BLACKLIST_GAP_METRICS_CACHE_VERSION,
    materializedAt,
    includeDistributions: options.includeDistributions,
    recentWindowSec: options.recentWindowSec,
    metrics,
  };
  return db
    .prepare(`/* blacklist-gap-metrics-cache-write */ INSERT INTO cache (key, value, updated_at)
      SELECT ?, ?, ? WHERE ${fence ? "(SELECT value FROM cache WHERE key = ?) IS ?" : "1"}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(getBlacklistGapMetricsCacheKey(options, kind), JSON.stringify(payload), freshnessAt,
      ...(fence ? [BLACKLIST_DERIVED_GENERATION_KEY, fence.generation] : []));
}

// Derived from the shared enum — never hardcode these strings in SQL.
const PERMANENTLY_UNAVAILABLE_STATUS = BLACKLIST_AMOUNT_STATUS_VALUES.find(
  (s) => s === "permanently_unavailable",
)!;
const REPEATED_FAILURE_STATUSES = BLACKLIST_AMOUNT_STATUS_VALUES.filter(
  (s) => s === "provider_failed" || s === "ambiguous",
);

async function queryLiveBlacklistGapMetrics(
  db: D1Database,
  now: number,
  options: Required<BlacklistGapMetricsOptions>,
  runStatement: BlacklistStatementRunner = runImmediately,
): Promise<BlacklistGapMetrics> {
  const gapStatuses = BLACKLIST_AMOUNT_STATUS_VALUES.filter((status) =>
    isBlacklistAmountGapStatus(status),
  );
  const gapStatusSql = gapStatuses.map((status) => `'${status}'`).join(", ");
  const awaitingProofSql = `amount_status = 'recoverable_pending'
    AND chain_id != 'tron' AND event_type = 'blacklist' AND timestamp >= ?`;
  const rowPromise = runStatement(() => db
    .prepare(
      `/* blacklist-gap-aggregate */
         SELECT
           COUNT(*) as total,
           SUM(CASE WHEN amount_status IN (${gapStatusSql}) THEN 1 ELSE 0 END) as missing,
           SUM(CASE WHEN amount_status IN (${gapStatusSql}) AND timestamp >= ? THEN 1 ELSE 0 END) as missing_recent,
           SUM(
             CASE
               WHEN amount_status IN (${gapStatusSql})
                 AND NOT (${awaitingProofSql})
               THEN 1
               ELSE 0
             END
           ) as classification_missing,
           SUM(
             CASE
               WHEN amount_status IN (${gapStatusSql})
                 AND (timestamp >= ? OR (${awaitingProofSql}))
               THEN 1
               ELSE 0
             END
           ) as classification_watch,
           MAX(
             CASE
               WHEN amount_status IN (${gapStatusSql})
               THEN ? - timestamp
               ELSE NULL
             END
           ) as oldest_gap_age_sec,
           SUM(
             CASE
               WHEN amount_status IN (${gapStatusSql})
                 AND COALESCE(amount_attempt_count, 0) = 0
               THEN 1
               ELSE 0
             END
           ) as never_attempted,
           SUM(
             CASE
               WHEN amount_status IN (${REPEATED_FAILURE_STATUSES.map((s) => `'${s}'`).join(", ")})
                 AND COALESCE(amount_attempt_count, 0) >= 3
               THEN 1
               ELSE 0
             END
           ) as repeated_failures,
           SUM(
             CASE
               WHEN amount_status = '${PERMANENTLY_UNAVAILABLE_STATUS}'
               THEN 1
               ELSE 0
             END
           ) as unrecoverable
         FROM blacklist_events
         WHERE event_type IN ('blacklist', 'destroy')
           AND ${BLACKLIST_PUBLIC_EVENT_SQL}`,
    )
    .bind(
      now - options.recentWindowSec,
      now - BLACKLIST_PROOF_CATCHUP_WINDOW_SEC,
      now - options.recentWindowSec,
      now - BLACKLIST_PROOF_CATCHUP_WINDOW_SEC,
      now,
    )
    .first<{
      total: number;
      missing: number | null;
      missing_recent: number | null;
      classification_missing: number | null;
      classification_watch: number | null;
      oldest_gap_age_sec: number | null;
      never_attempted: number | null;
      repeated_failures: number | null;
      unrecoverable: number | null;
    }>());

  const statusRowsPromise = options.includeDistributions
    ? runStatement(() => db
      .prepare(
        `/* blacklist-gap-status-distribution */
         SELECT amount_status, COUNT(*) AS n
         FROM blacklist_events
         WHERE event_type IN ('blacklist', 'destroy')
           AND ${BLACKLIST_PUBLIC_EVENT_SQL}
         GROUP BY amount_status`,
      )
      .all<{ amount_status: string | null; n: number }>())
    : Promise.resolve({ results: [] as Array<{ amount_status: string | null; n: number }> });

  const sourceRowsPromise = options.includeDistributions
    ? runStatement(() => db
      .prepare(
        `/* blacklist-gap-source-distribution */
         SELECT amount_source, COUNT(*) AS n
         FROM blacklist_events
         WHERE event_type IN ('blacklist', 'destroy')
           AND ${BLACKLIST_PUBLIC_EVENT_SQL}
         GROUP BY amount_source`,
      )
      .all<{ amount_source: string | null; n: number }>())
    : Promise.resolve({ results: [] as Array<{ amount_source: string | null; n: number }> });

  const [row, statusRows, sourceRows] = await Promise.all([
    rowPromise,
    statusRowsPromise,
    sourceRowsPromise,
  ]);

  if (row == null) throw new Error("blacklist-gap-aggregate-missing");
  const totalEvents = row.total;
  const missingAmounts = row.missing ?? 0;
  const recentMissingAmounts = row.missing_recent ?? 0;
  const statusDistribution = Object.fromEntries(
    (statusRows.results ?? []).map((statusRow) => [statusRow.amount_status ?? "unknown", statusRow.n]),
  );
  const sourceDistribution = Object.fromEntries(
    (sourceRows.results ?? []).map((sourceRow) => [sourceRow.amount_source ?? "unknown", sourceRow.n]),
  );

  const metrics: BlacklistGapMetrics = {
    totalEvents,
    missingAmounts,
    recentMissingAmounts,
    recentWindowSec: options.recentWindowSec,
    missingRatio: totalEvents > 0 ? missingAmounts / totalEvents : 0,
    classificationMissingAmounts: row.classification_missing ?? missingAmounts,
    classificationWatchCount: row.classification_watch ?? recentMissingAmounts,
    unrecoverableMissingAmounts: row.unrecoverable ?? 0,
    oldestRecoverableAgeSec: row.oldest_gap_age_sec ?? null,
    neverAttemptedCount: row.never_attempted ?? 0,
    repeatedFailureCount: row.repeated_failures ?? 0,
    statusDistribution,
    sourceDistribution,
  };
  return metrics;
}

export async function queryBlacklistGapMetrics(
  db: D1Database,
  now: number,
  optionsInput?: number | BlacklistGapMetricsOptions,
): Promise<BlacklistGapMetrics> {
  const options = normalizeOptions(optionsInput);
  const producerSnapshot = await readCachedMetrics(db, now, options, "producer");
  if (producerSnapshot) return producerSnapshot;

  const requestCached = await readCachedMetrics(db, now, options, "request");
  if (requestCached) return requestCached;

  const metrics = await queryLiveBlacklistGapMetrics(db, now, options);
  await writeCachedMetrics(db, now, options, metrics).catch((error) => {
    logWorkerEventArgs("lib", "warn", "[blacklist-gaps] Failed to write cached metrics:", error);
  });
  return metrics;
}

/**
 * Read the live gap aggregate once and publish it as the producer snapshots. The returned metrics
 * let the same run build its summary without repeating the scan. A null freshness clock (no config
 * has ever proven coverage) reads the metrics but publishes nothing. Neither does a repair that
 * rotates the derived generation after the reads began: `written` counts the rows that landed.
 */
export async function materializeBlacklistGapMetrics(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
  recentWindowSec = BLACKLIST_RECENT_WINDOW_SEC,
  producerFreshnessAt: number | null = now,
  runStatement: BlacklistStatementRunner = runImmediately,
): Promise<{ written: number; metrics: BlacklistGapMetrics }> {
  const fullOptions = normalizeOptions({
    recentWindowSec,
    includeDistributions: true,
  });
  // Pacing leaves room for a foreign repair between the reads, so capture its fence before the first.
  const generation = await db
    .prepare("/* blacklist-gap-generation-capture */ SELECT value FROM cache WHERE key = ?")
    .bind(BLACKLIST_DERIVED_GENERATION_KEY)
    .first<{ value: string }>();
  const fence = { generation: generation?.value ?? null };
  const fullMetrics = await queryLiveBlacklistGapMetrics(db, now, fullOptions, runStatement);
  if (producerFreshnessAt == null) return { written: 0, metrics: fullMetrics };
  const freshnessAt = Math.min(now, Math.max(0, Math.floor(producerFreshnessAt)));
  const coreOptions = normalizeOptions({
    recentWindowSec,
    includeDistributions: false,
  });
  const coreMetrics: BlacklistGapMetrics = {
    ...fullMetrics,
    statusDistribution: {},
    sourceDistribution: {},
  };

  const results = await db.batch([
    prepareMetricsCacheRow(db, freshnessAt, fullOptions, fullMetrics, "producer", now, fence),
    prepareMetricsCacheRow(db, freshnessAt, coreOptions, coreMetrics, "producer", now, fence),
  ]);

  return { written: results.reduce((sum, { meta }) => sum + meta.changes, 0), metrics: fullMetrics };
}

export const BLACKLIST_GAP_METRICS_DIAGNOSTIC_CACHE_TTL_SEC = DEFAULT_BLACKLIST_GAP_METRICS_CACHE_TTL_SEC;
export const BLACKLIST_GAP_METRICS_PRODUCER_SNAPSHOT_TTL_SEC =
  DEFAULT_BLACKLIST_GAP_METRICS_PRODUCER_SNAPSHOT_TTL_SEC;
