import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import type { CronResult } from "../lib/cron-logger";
import { CRON_TIMEOUT_MS } from "../lib/cron-timeouts";
import { D1_HEAVY_STATEMENT_IDLE_RATIO, runWithOverloadRetry } from "../lib/d1-overload-retry";
import { sleepWithSignal, throwIfAborted } from "../lib/abort";
import { parseJsonObject } from "../lib/json-parse";
import { SCHEDULED_SLOT_PLANS } from "@shared/lib/scheduled-runner-registry";
import { STALE_SLOT_ERROR } from "../lib/scheduled-slot-reconciliation";

/**
 * Duration-trend watchdog for status-tracked cron jobs with explicit app-level
 * timeouts (`CRON_TIMEOUT_MS`). sync-stablecoins already averages ~70% of its
 * 8-min ceiling and has hit the cap in production; adding the next provider
 * to a near-budget slot would tip it over with no warning. Records a finding when a
 * job's 7-day average crosses 80% of its ceiling or it hits the cap 3+ times
 * in a week, so capacity is budgeted before the timeout starts truncating
 * runs. Per-job stats are always emitted in cron metadata for trend review, and
 * the scheduled-runner contract requires every status-tracked job to appear in
 * the timeout map.
 */
const DURATION_ALERT_AVG_RATIO = 0.8;
const DURATION_ALERT_CAP_HITS = 3;
const DURATION_ALERT_BUDGET_TRUNCATIONS = 3;
const SLOT_ABANDONMENT_ALERT_COUNT = 3;
const SLOT_ABANDONMENT_ALERT_RATIO = 0.1;
const SLOT_ABANDONMENT_RECENT_WINDOW_SEC = 24 * 3600;
const RUNTIME_CAP_RECENT_WINDOW_SEC = 24 * 3600;
const LOOKBACK_SEC = 7 * 86400;
// Daily jobs can only accumulate seven scheduled samples in the lookback.
const MIN_DAILY_RUNS_FOR_TREND = 5;
const MIN_RUNS_FOR_TREND = 20;
const MIN_SLOTS_FOR_ABANDONMENT_TREND = 20;
const STALE_SLOT_CHILD_ERROR = "scheduled slot heartbeat stale; child job progress abandoned";
const STALE_SLOT_METADATA_REASON = "stale-slot-reconciled";

interface JobDurationStats {
  job: string;
  runs: number;
  avgMs: number;
  maxMs: number;
  capHits: number;
  recentCapHits: number;
  budgetTruncations: number;
  recentBudgetTruncations: number;
  latestCapHitAt: number | null;
  latestBudgetTruncationAt: number | null;
  timeoutMs: number;
  avgRatio: number;
}

interface DurationStageBreakdown {
  stage: string;
  runs: number;
  avgMs: number;
  maxMs: number;
  capHits: number;
  budgetTruncations: number;
}

interface DurationCapHitSample {
  startedAt: number;
  durationMs: number;
  status: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
}

interface DurationDiagnostic {
  job: string;
  timeoutMs: number;
  stageBreakdown: DurationStageBreakdown[];
  samples: DurationCapHitSample[];
}

interface SlotAbandonmentStats {
  scheduleKey: string;
  slots: number;
  errorSlots: number;
  abandonedSlots: number;
  notStartedSlots: number;
  latestAbandonedAt: number | null;
  abandonmentRatio: number;
}

interface StatsRow {
  n: number;
  avg_ms: number | null;
  max_ms: number | null;
  cap_hits: number | null;
  recent_cap_hits: number | null;
  budget_truncations: number | null;
  recent_budget_truncations: number | null;
  latest_cap_hit_at: number | null;
  latest_budget_truncation_at: number | null;
}

interface SlotStatsRow {
  slot_key: string;
  slots: number;
  error_slots: number | null;
  abandoned_slots: number | null;
  not_started_slots: number | null;
  latest_abandoned_at: number | null;
}

interface DurationStageBreakdownRow {
  stage_label: string | null;
  runs: number;
  avg_ms: number | null;
  max_ms: number | null;
  cap_hits: number | null;
  budget_truncations: number | null;
}

interface DurationSampleRow {
  started_at: number;
  duration_ms: number;
  status: string | null;
  error: string | null;
  metadata: string | null;
}

const DURATION_DIAGNOSTIC_METADATA_KEYS = [
  "stage",
  "phase",
  "runBudgetTruncated",
  "runBudgetTruncationCount",
  "runtimeBudgetHit",
  "deferredCoins",
  "nextCursorStablecoinId",
  "cursorStablecoinId",
  "budgetMs",
  "d1FinalizeTimeoutMs",
  "d1TailBudgetExhausted",
  "provider",
  "source",
  "breakerKey",
  "failureCategory",
] as const;

function isRecent(timestampSec: number | null, nowSec: number, windowSec: number): boolean {
  return timestampSec != null && timestampSec >= nowSec - windowSec;
}

function runtimeFiredRuleIds(stats: JobDurationStats, nowSec: number): string[] {
  const minRuns = CRON_INTERVALS[stats.job] >= 86400 ? MIN_DAILY_RUNS_FOR_TREND : MIN_RUNS_FOR_TREND;
  return [
    ...(stats.runs >= minRuns && stats.avgRatio >= DURATION_ALERT_AVG_RATIO ? ["duration-average"] : []),
    ...(stats.recentCapHits >= DURATION_ALERT_CAP_HITS
      && isRecent(stats.latestCapHitAt, nowSec, RUNTIME_CAP_RECENT_WINDOW_SEC) ? ["duration-cap-hits"] : []),
    ...(stats.recentBudgetTruncations >= DURATION_ALERT_BUDGET_TRUNCATIONS
      && isRecent(stats.latestBudgetTruncationAt, nowSec, RUNTIME_CAP_RECENT_WINDOW_SEC) ? ["duration-budget-truncations"] : []),
  ];
}

function isSlotAbandonmentBreaching(stats: SlotAbandonmentStats, nowSec: number): boolean {
  if (stats.slots < MIN_SLOTS_FOR_ABANDONMENT_TREND) return false;
  if (stats.latestAbandonedAt == null || stats.latestAbandonedAt < nowSec - SLOT_ABANDONMENT_RECENT_WINDOW_SEC) {
    return false;
  }
  return stats.abandonedSlots >= SLOT_ABANDONMENT_ALERT_COUNT && stats.abandonmentRatio >= SLOT_ABANDONMENT_ALERT_RATIO;
}

function readDiagnosticMetadata(value: string | null): Record<string, unknown> {
  if (!value) return {};
  const parsed = parseJsonObject(value);
  if (!parsed) return {};
  const picked: Record<string, unknown> = {};
  for (const key of DURATION_DIAGNOSTIC_METADATA_KEYS) {
    if (parsed[key] !== undefined) picked[key] = parsed[key];
  }
  const keys = Object.keys(parsed).sort();
  if (keys.length > 0) picked.metadataKeys = keys.slice(0, 40);
  return picked;
}

/**
 * Seven days of run metadata is well over 100 MB, so one batched pass spent
 * D1's rolling 10 s resource window and failed with an overload. Each read now
 * runs alone, outlasts one spent window, and idles for a multiple of its own
 * wall time (the yield-history precedent).
 */
async function pacedRead<T>(read: () => Promise<D1Result<T>>, signal?: AbortSignal): Promise<D1Result<T>> {
  let readMs = 0;
  const result = await runWithOverloadRetry(async () => {
    const startedMs = Date.now();
    const attempt = await read();
    // Pace on this attempt alone; a waited-out window is already idle time.
    readMs = Date.now() - startedMs;
    return attempt;
  }, 3, signal, { waitOutResourceWindow: true });
  await sleepWithSignal(Math.round(readMs * D1_HEAVY_STATEMENT_IDLE_RATIO), signal);
  return result;
}

async function loadDurationDiagnostics(
  db: D1Database,
  breachingStats: readonly JobDurationStats[],
  sinceSec: number,
  signal?: AbortSignal,
): Promise<DurationDiagnostic[]> {
  const diagnostics: DurationDiagnostic[] = [];
  for (const stats of breachingStats) {
    throwIfAborted(signal);
    const stageRows = await pacedRead(
      () =>
        db
          .prepare(
            `SELECT
             CASE
               WHEN json_valid(metadata) AND json_extract(metadata, '$.stage') IS NOT NULL
                 THEN CAST(json_extract(metadata, '$.stage') AS TEXT)
               WHEN json_valid(metadata) AND json_extract(metadata, '$.phase') IS NOT NULL
                 THEN CAST(json_extract(metadata, '$.phase') AS TEXT)
               WHEN json_valid(metadata) AND json_extract(metadata, '$.runBudgetTruncated') = 1
                 THEN 'run-budget-truncated'
               ELSE 'unknown'
             END AS stage_label,
             COUNT(*) AS runs,
             CAST(AVG(duration_ms) AS INT) AS avg_ms,
             MAX(duration_ms) AS max_ms,
             SUM(CASE WHEN duration_ms >= ? THEN 1 ELSE 0 END) AS cap_hits,
             SUM(
               CASE
                 WHEN json_valid(metadata) THEN
                   CASE WHEN json_extract(metadata, '$.runBudgetTruncated') = 1 THEN 1 ELSE 0 END
                 ELSE 0
               END
             ) AS budget_truncations
           FROM cron_runs
           WHERE job = ?
             AND started_at > ?
             AND (error IS NULL OR error <> ?)
             AND (
               metadata IS NULL
               OR CASE
                 WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata, '$.reason') <> ?, 1)
                 ELSE 1
               END
             )
             AND (
               NOT json_valid(metadata)
               OR COALESCE(json_extract(metadata, '$.schedulerTerminalSource'), '') <> 'synthetic'
             )
             AND (
               duration_ms >= ?
               OR (
                 json_valid(metadata)
                 AND json_extract(metadata, '$.runBudgetTruncated') = 1
               )
             )
           GROUP BY stage_label
           ORDER BY cap_hits DESC, budget_truncations DESC, max_ms DESC
           LIMIT 8`,
          )
          .bind(
            stats.timeoutMs,
            stats.job,
            sinceSec,
            STALE_SLOT_CHILD_ERROR,
            STALE_SLOT_METADATA_REASON,
            stats.timeoutMs,
          )
          .all<DurationStageBreakdownRow>(),
      signal,
    );
    throwIfAborted(signal);
    const sampleRows = await pacedRead(
      () =>
        db
          .prepare(
            `SELECT started_at, duration_ms, status, error, metadata
             FROM cron_runs
            WHERE job = ?
              AND started_at > ?
              AND (error IS NULL OR error <> ?)
              AND (
                metadata IS NULL
                OR CASE
                  WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata, '$.reason') <> ?, 1)
                  ELSE 1
                END
              )
              AND (
                NOT json_valid(metadata)
                OR COALESCE(json_extract(metadata, '$.schedulerTerminalSource'), '') <> 'synthetic'
              )
              AND (
                duration_ms >= ?
                OR (
                  json_valid(metadata)
                  AND json_extract(metadata, '$.runBudgetTruncated') = 1
                )
              )
            ORDER BY started_at DESC
            LIMIT 5`,
          )
          .bind(stats.job, sinceSec, STALE_SLOT_CHILD_ERROR, STALE_SLOT_METADATA_REASON, stats.timeoutMs)
          .all<DurationSampleRow>(),
      signal,
    );
    diagnostics.push({
      job: stats.job,
      timeoutMs: stats.timeoutMs,
      stageBreakdown: (stageRows.results ?? []).map((row) => ({
        stage: row.stage_label ?? "unknown",
        runs: row.runs,
        avgMs: row.avg_ms ?? 0,
        maxMs: row.max_ms ?? 0,
        capHits: row.cap_hits ?? 0,
        budgetTruncations: row.budget_truncations ?? 0,
      })),
      samples: (sampleRows.results ?? []).map((row) => ({
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        status: row.status,
        error: row.error,
        metadata: readDiagnosticMetadata(row.metadata),
      })),
    });
  }
  return diagnostics;
}

export async function runCronDurationWatchdog(
  db: D1Database,
  signal?: AbortSignal,
): Promise<CronResult> {
  throwIfAborted(signal);
  const nowSec = Math.floor(Date.now() / 1000);
  const sinceSec = nowSec - LOOKBACK_SEC;
  const runtimeRecentSinceSec = nowSec - RUNTIME_CAP_RECENT_WINDOW_SEC;
  const watchedJobs = Object.entries(CRON_TIMEOUT_MS);

  const statements = watchedJobs.map(([job, timeoutMs]) =>
    db
      .prepare(
        `SELECT
           COUNT(*) AS n,
           CAST(AVG(duration_ms) AS INT) AS avg_ms,
           MAX(duration_ms) AS max_ms,
           SUM(CASE WHEN duration_ms >= ? THEN 1 ELSE 0 END) AS cap_hits,
           SUM(CASE WHEN duration_ms >= ? AND started_at > ? THEN 1 ELSE 0 END) AS recent_cap_hits,
           MAX(CASE WHEN duration_ms >= ? THEN started_at ELSE NULL END) AS latest_cap_hit_at,
           -- A budget truncation whose deferral cursor persisted
           -- (cursorTailState = 'complete') is the designed graceful-deferral
           -- path: the next run drains the tail. Only truncations that failed
           -- to persist their cursor (work actually lost until the next full
           -- cycle) count toward the runtime-breaching alert.
           SUM(
             CASE
               WHEN json_valid(metadata) THEN
                 CASE
                   WHEN json_extract(metadata, '$.runBudgetTruncated') = 1
                    AND COALESCE(json_extract(metadata, '$.cursorTailState'), '') <> 'complete'
                   THEN 1 ELSE 0
                 END
               ELSE 0
             END
           ) AS budget_truncations,
           SUM(
             CASE
               WHEN json_valid(metadata) AND started_at > ? THEN
                 CASE
                   WHEN json_extract(metadata, '$.runBudgetTruncated') = 1
                    AND COALESCE(json_extract(metadata, '$.cursorTailState'), '') <> 'complete'
                   THEN 1 ELSE 0
                 END
               ELSE 0
             END
           ) AS recent_budget_truncations,
           MAX(
             CASE
               WHEN json_valid(metadata)
                AND json_extract(metadata, '$.runBudgetTruncated') = 1
                AND COALESCE(json_extract(metadata, '$.cursorTailState'), '') <> 'complete'
                 THEN started_at
               ELSE NULL
             END
           ) AS latest_budget_truncation_at
         FROM cron_runs
         WHERE job = ?
           AND started_at > ?
           AND status IN ('ok', 'degraded', 'error')
           AND (error IS NULL OR error <> ?)
           AND (
             metadata IS NULL
             OR CASE
               WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata, '$.reason') <> ?, 1)
               ELSE 1
             END
           )
           AND (
             NOT json_valid(metadata)
             OR COALESCE(json_extract(metadata, '$.schedulerTerminalSource'), '') <> 'synthetic'
           )`,
      )
      .bind(
        timeoutMs,
        timeoutMs,
        runtimeRecentSinceSec,
        timeoutMs,
        runtimeRecentSinceSec,
        job,
        sinceSec,
        STALE_SLOT_CHILD_ERROR,
        STALE_SLOT_METADATA_REASON,
      ),
  );
  const results: D1Result<StatsRow>[] = [];
  for (const statement of statements) results.push(await pacedRead(() => statement.all<StatsRow>(), signal));
  throwIfAborted(signal);

  const stats: JobDurationStats[] = watchedJobs.map(([job, timeoutMs], index) => {
    const row = results[index]?.results?.[0];
    const avgMs = row?.avg_ms ?? 0;
    return {
      job,
      runs: row?.n ?? 0,
      avgMs,
      maxMs: row?.max_ms ?? 0,
      capHits: row?.cap_hits ?? 0,
      recentCapHits: row?.recent_cap_hits ?? 0,
      budgetTruncations: row?.budget_truncations ?? 0,
      recentBudgetTruncations: row?.recent_budget_truncations ?? 0,
      latestCapHitAt: row?.latest_cap_hit_at ?? null,
      latestBudgetTruncationAt: row?.latest_budget_truncation_at ?? null,
      timeoutMs,
      avgRatio: timeoutMs > 0 ? avgMs / timeoutMs : 0,
    };
  });

  const slotRows = await pacedRead(
    () =>
      db
        .prepare(
          `SELECT
             slot_key,
             COUNT(*) AS slots,
             SUM(CASE WHEN result_status = 'error' THEN 1 ELSE 0 END) AS error_slots,
             SUM(CASE WHEN is_abandoned = 1 THEN 1 ELSE 0 END) AS abandoned_slots,
             SUM(CASE WHEN not_started_runs > 0 THEN 1 ELSE 0 END) AS not_started_slots,
             MAX(CASE WHEN is_abandoned = 1 THEN slot_started_at ELSE NULL END) AS latest_abandoned_at
           FROM (
             SELECT
               slot_key,
               slot_started_at,
               result_status,
               -- Several recoveries can describe one slot. Keep a single flag for each observation.
               CASE WHEN json_valid(metadata) THEN MAX(
                 COALESCE(CAST(json_extract(metadata, '$.staleSlotReconciliation.notStartedCronRuns') AS INTEGER), 0),
                 COALESCE(CAST(json_extract(metadata, '$.staleSlotTakeover.reconciliation.notStartedCronRuns') AS INTEGER), 0),
                 COALESCE(CAST(json_extract(metadata, '$.catchUp.recoveredFrom.notStartedCronRuns') AS INTEGER), 0)
               ) ELSE 0 END AS not_started_runs,
               CASE
                 WHEN NOT json_valid(metadata) THEN 0
                 WHEN json_type(metadata, '$.staleSlotTakeover.reconciliation') = 'object' THEN 1
                 WHEN json_extract(metadata, '$.catchUp.recoveredFrom.error') = ? THEN 1
                 WHEN result_status IN ('error', 'degraded') AND json_extract(metadata, '$.error') = ? THEN 1
                 ELSE 0
               END AS is_abandoned
             -- GROUP BY otherwise favors the slot-key index and scans all retained history.
             FROM cron_slot_executions INDEXED BY idx_cron_slot_executions_slot_started_at_prune
             WHERE slot_started_at > ?
           )
           GROUP BY slot_key`,
        )
        .bind(STALE_SLOT_ERROR, STALE_SLOT_ERROR, sinceSec)
        .all<SlotStatsRow>(),
    signal,
  );
  throwIfAborted(signal);

  const slotStatsByKey = new Map((slotRows.results ?? []).map((row) => [row.slot_key, row]));
  const slotStats: SlotAbandonmentStats[] = Object.keys(SCHEDULED_SLOT_PLANS).map((scheduleKey) => {
    const row = slotStatsByKey.get(scheduleKey);
    const slots = row?.slots ?? 0;
    const abandonedSlots = row?.abandoned_slots ?? 0;
    return {
      scheduleKey,
      slots,
      errorSlots: row?.error_slots ?? 0,
      abandonedSlots,
      notStartedSlots: row?.not_started_slots ?? 0,
      latestAbandonedAt: row?.latest_abandoned_at ?? null,
      abandonmentRatio: slots > 0 ? abandonedSlots / slots : 0,
    };
  });

  const runtimeBreaching = stats.filter((entry) => runtimeFiredRuleIds(entry, nowSec).length > 0);
  const slotAbandonmentBreaching = slotStats.filter((entry) => isSlotAbandonmentBreaching(entry, nowSec));
  const durationDiagnostics = await loadDurationDiagnostics(db, runtimeBreaching, sinceSec, signal);

  if (runtimeBreaching.length === 0 && slotAbandonmentBreaching.length === 0) {
    return {
      status: "ok",
      itemCount: stats.length + slotStats.length,
      metadata: JSON.stringify({
        firedRuleIds: [],
        stats,
        slotStats,
        slotAbandonmentRecentWindowSec: SLOT_ABANDONMENT_RECENT_WINDOW_SEC,
        runtimeCapRecentWindowSec: RUNTIME_CAP_RECENT_WINDOW_SEC,
        runtimeBreaching: [],
        durationDiagnostics,
        slotAbandonmentBreaching: [],
        breaching: [],
      }),
    };
  }

  return {
    status: "ok",
    itemCount: stats.length + slotStats.length,
    metadata: JSON.stringify({
      quality: { reason: "cron-duration-findings" },
      firedRuleIds: [...new Set([
        ...runtimeBreaching.flatMap((entry) => runtimeFiredRuleIds(entry, nowSec)),
        ...(slotAbandonmentBreaching.length > 0 ? ["slot-abandonment"] : []),
      ])],
      stats,
      durationDiagnostics,
      slotStats,
      slotAbandonmentRecentWindowSec: SLOT_ABANDONMENT_RECENT_WINDOW_SEC,
      runtimeCapRecentWindowSec: RUNTIME_CAP_RECENT_WINDOW_SEC,
      runtimeBreaching: runtimeBreaching.map((entry) => entry.job),
      slotAbandonmentBreaching: slotAbandonmentBreaching.map((entry) => entry.scheduleKey),
      breaching: [
        ...runtimeBreaching.map((entry) => entry.job),
        ...slotAbandonmentBreaching.map((entry) => entry.scheduleKey),
      ],
    }),
  };
}
