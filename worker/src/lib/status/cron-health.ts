import { parseJsonObject } from "../json-parse";
import { chunkArray } from "@shared/lib/collections";
import { mapWithConcurrency } from "@shared/lib/concurrency";
import {
  CRON_INTERVALS,
  getCronJobMeta,
  getCronStatusImpact,
  isProvenSatisfiedNeutralSkipReason,
  PROVEN_SATISFIED_NEUTRAL_SKIP_REASONS,
} from "@shared/lib/cron-jobs";
import {
  CONDITIONALLY_ADMITTED_SCHEDULED_TASKS,
  flattenScheduledSlotPlanJobs,
  isConditionallyAdmittedScheduledTask,
  SCHEDULED_SLOT_DISPATCH_OFFSET_SEC,
  SCHEDULED_SLOT_PLANS,
} from "@shared/lib/scheduled-runner-registry";
import { SLOT_CATCH_UP_SCHEDULE_KEYS, getSlotCatchUpCacheKey } from "@shared/lib/scheduled-slot-catch-up-policy";
import { SlotCatchUpStatusSchema, type SlotCatchUpStatus } from "@shared/types/slot-catch-up";
import { CronRunStatusSchema } from "@shared/types/status";
import { getPublicProducerGraceBudget } from "@shared/lib/public-health";
import type { CronEvent, CronInFlight, CronRunDetail, CronStaleArtifact, CronStatusDetail } from "@shared/types/status";
import { cronEventCacheKey } from "../cron-logger";
import { confirmedCronOutputAt, CONFIRMED_CRON_OUTPUT_AT_SQL } from "../cron-output";
import { staleSlotEventCacheKey } from "../scheduled-slot-reconciliation";
import { buildInClause } from "../db";
import { logWorkerEvent } from "../structured-log";
import { assessFreshnessTimestamp } from "../api-freshness-age";
import { classifyFreshness } from "./freshness-oracle";
import { projectCronRunOutcome } from "./cron-status-summary";

/** Job ids behind each cron finding count, so causes can name what to look at (R4). */
export interface CronFindingJobs {
  availabilityImpactingUnhealthy: string[];
  watchUnhealthy: string[];
  degraded: string[];
  availabilityImpactingErrors: string[];
  availabilityImpactingConsecutiveErrors: string[];
  watchErrors: string[];
}

export interface CronHealthSnapshot {
  /** Internal full-evidence records; `/api/status` serves `summarizeCronStatuses()` of these. */
  crons: Record<string, CronStatusDetail>;
  cronFindingJobs: CronFindingJobs;
  unhealthyCrons: number;
  availabilityImpactingUnhealthyCrons: number;
  watchUnhealthyCrons: number;
  degradedCronRuns: number;
  cronErrorCount: number;
  availabilityImpactingCronErrors: number;
  /** Count of availability-critical crons whose most recent 2+ runs are all `error`. */
  availabilityImpactingConsecutiveCronErrors: number;
  staleCronArtifacts: number;
  expiredCronLeases: number;
  orphanedCronProgressRows: number;
  cronHistoryQueryFailed: boolean;
  cronProgressQueryFailed: boolean;
  cronLeaseQueryFailed: boolean;
  scheduledSlotEventMarkerQueryFailed: boolean;
  scheduledSlots: ScheduledSlotHealthSummary;
  scheduledDeliveryLag: ScheduledDeliveryLagSummary;
}

/**
 * Ops-only platform delivery-lag signal: admin causes only, never public health.
 * A slot is late when its actual start trails its planned dispatch time (slot
 * clock plus the lane's registry-derived dispatch offset) by more than
 * `lateAfterSec`; the signal counts slots that started inside the trailing
 * `windowSec` and warns at `warnAtLateSlots`.
 */
export const SCHEDULED_DELIVERY_LAG_SIGNAL = {
  windowSec: 3_600,
  lateAfterSec: 5 * 60,
  warnAtLateSlots: 10,
} as const;

export interface ScheduledDeliveryLagSummary {
  /** Null when the read failed: unknown, not zero late slots. */
  startedSlots: number | null;
  lateSlots: number | null;
  maxLagSec: number | null;
  queryFailed: boolean;
}

export interface ScheduledSlotHealthSummary {
  /** Null when the global `cron_slot_executions` table was not scanned (e.g. scoped job queries). */
  runningSlots: number | null;
  /** Null when the global `cron_slot_executions` table was not scanned (e.g. scoped job queries). */
  staleCandidateSlots: number | null;
  oldestRunningAgeSec: number | null;
  oldestStaleAgeSec: number | null;
  /** Failed read from cron_slot_executions for currently running scheduled slots. */
  queryFailed: boolean;
  /** False when the global running-slot scan was intentionally skipped for a job-scoped query. */
  evaluated?: boolean;
}

const SEVERITY_RANK = { info: 0, warning: 1, error: 2 } as const;
const CRON_HISTORY_ROWS_PER_JOB = 10;
// Upper bound on one attempt's duration (scheduled invocations stop well within an hour).
const CRON_OUTPUT_LOOKBACK_DURATION_SLACK_SEC = 3_600;
const NEUTRAL_CRON_RUN_STATUS = "skipped_neutral";
// Skips record no executed attempt. Lease-held, duplicate and already-running
// skips must not stand in for the latest required attempt, hide a fresh error,
// reset the two-run error streak, or consume the two-row required retention.
const SKIPPED_CRON_RUN_STATUSES = [
  NEUTRAL_CRON_RUN_STATUS,
  "skipped_locked",
  "skipped_duplicate",
  "skipped_running",
] as const;
const SKIPPED_CRON_RUN_STATUS_SET: ReadonlySet<string> = new Set(SKIPPED_CRON_RUN_STATUSES);
function isExecutedCronRunStatus(status: string): boolean {
  return !SKIPPED_CRON_RUN_STATUS_SET.has(status);
}
/** Minimum progress age before a leased in-flight run reads stale. */
export const CRON_IN_FLIGHT_STALE_FLOOR_SEC = 300;
// D1's compound SELECT term limit is lower than upstream SQLite's default.
// Each per-job branch here contributes two SELECT terms because it wraps a
// latest-N subquery, so keep batches to five jobs or fewer.
const CRON_HISTORY_QUERY_JOB_BATCH_SIZE = 5;
// Smooth D1 read bursts so status-self-check stays under D1's 10-second resource window.
const CRON_HISTORY_READ_CONCURRENCY = 3;

const CRON_HISTORY_SELECT_COLUMNS =
  "job, started_at, duration_ms, status, error, item_count, metadata, schedule_key, degraded_reason, id";
const LEGACY_UNADMITTED_RECONCILIATION_SQL_FILTER = `NOT (
  status = 'error'
  AND COALESCE((${
    CONDITIONALLY_ADMITTED_SCHEDULED_TASKS.map(({ scheduleKey, job }) =>
      `(schedule_key = '${scheduleKey}' AND job = '${job}')`).join(" OR ")
  }), 0)
  AND CASE
    WHEN metadata IS NOT NULL AND json_valid(metadata)
      THEN COALESCE(json_extract(metadata, '$.reason') = 'stale-slot-reconciled', 0)
        AND COALESCE(json_extract(metadata, '$.childDisposition') = 'not_started', 0)
    ELSE 0
  END
)`;

// Reasons are code-owned identifiers inlined like the status literals, so each
// per-job branch binds only its job and freshness bound.
const PROVEN_SATISFIED_NEUTRAL_SKIP_SQL_FILTER = `status = '${NEUTRAL_CRON_RUN_STATUS}'
  AND CASE
    WHEN metadata IS NOT NULL AND json_valid(metadata)
      THEN COALESCE(json_extract(metadata, '$.reason') IN (${
        PROVEN_SATISFIED_NEUTRAL_SKIP_REASONS.map((reason) => `'${reason}'`).join(", ")
      }), 0)
    ELSE 0
  END`;
const REQUIRED_CRON_RUN_SQL_FILTER = `status NOT IN (${
  SKIPPED_CRON_RUN_STATUSES.map((status) => `'${status}'`).join(", ")
})`;

type CronHistoryQueryMode = "display" | "latest-required" | "latest-proven-satisfied";

const CRON_HISTORY_MODE_SQL_FILTER: Readonly<Record<CronHistoryQueryMode, string>> = {
  display: "",
  "latest-required": `AND ${REQUIRED_CRON_RUN_SQL_FILTER}`,
  // Only a fresh readback can satisfy availability, so bound the index range
  // scan to the job's freshness window.
  "latest-proven-satisfied": `AND started_at >= ? AND ${PROVEN_SATISFIED_NEUTRAL_SKIP_SQL_FILTER}`,
};

function parseMetadataObject(value: string | null | undefined): Record<string, unknown> | undefined {
  return parseJsonObject(value) ?? undefined;
}

function parseCronEvent(value: string | null | undefined): CronEvent | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.event !== "cron_event" ||
      typeof record.job !== "string" ||
      typeof record.eventType !== "string" ||
      (record.severity !== "info" && record.severity !== "warning" && record.severity !== "error") ||
      typeof record.message !== "string" ||
      typeof record.recordedAt !== "number" ||
      !Number.isFinite(record.recordedAt)
    ) {
      return null;
    }
    const metadata = record.metadata;
    return {
      event: "cron_event",
      job: record.job,
      eventType: record.eventType,
      severity: record.severity,
      message: record.message,
      ...(metadata && typeof metadata === "object" && !Array.isArray(metadata)
        ? { metadata: metadata as Record<string, unknown> }
        : {}),
      recordedAt: record.recordedAt,
    };
  } catch {
    return null;
  }
}


function parseCronRunStatus(status: string): CronRunDetail["status"] {
  const parsed = CronRunStatusSchema.safeParse(status);
  return parsed.success ? parsed.data : "error";
}

function isFreshCronRun(run: CronRunDetail | null | undefined, now: number, interval: number, maxAgeSec = interval * 2): run is CronRunDetail {
  if (run == null) return false;
  return classifyFreshness(
    {
      job: "status-run",
      lastSuccessAt: run.startedAt,
      lastRunAt: run.startedAt,
      expectedIntervalSec: interval,
      lastStatus: run.status,
    },
    { watchAt: { absoluteSec: maxAgeSec }, staleAt: { absoluteSec: maxAgeSec } },
    now,
  ).state === "fresh";
}

function hasFreshOutput(job: string, run: CronRunDetail | null, now: number, interval: number, maxAgeSec = interval * 2): boolean {
  if (!run) return false;
  // Control-plane jobs have no consumer output clock; a completed observation
  // remains available independently of its diagnostic finding.
  if (getCronJobMeta(job)?.freshnessSurface === "none") {
    return isFreshCronRun(run, now, interval, maxAgeSec) && (run.status === "ok" || run.status === "degraded");
  }
  if (run.status !== "ok" && run.status !== "degraded") return false;
  const outputAt = confirmedCronOutputAt(
    { status: run.status, itemCount: run.itemCount },
    run.metadata ?? null,
    run.startedAt + Math.ceil(run.durationMs / 1000),
  );
  return outputAt != null && outputAt <= now && now - outputAt <= maxAgeSec;
}

function hasLiveLeaseBlocker(job: string, run: CronRunDetail, now: number, interval: number): boolean {
  const blocker = run.metadata?.blockedBy;
  if (run.metadata?.reason !== "lease-locked" || !blocker || typeof blocker !== "object" || Array.isArray(blocker)) return false;
  const { leaseJob, leaseOwner, holderJob, observedAt, heartbeatAt, leaseUntil } = blocker as Record<string, unknown>;
  return leaseJob === job
    && typeof run.metadata.leaseOwner === "string" && run.metadata.leaseOwner.length > 0
    && typeof leaseOwner === "string" && leaseOwner.length > 0 && leaseOwner !== run.metadata?.leaseOwner
    && typeof holderJob === "string" && getCronJobMeta(holderJob) != null
    && typeof observedAt === "number" && Number.isFinite(observedAt)
    && observedAt >= run.startedAt && observedAt <= run.startedAt + Math.ceil(run.durationMs / 1000) && observedAt <= now
    && typeof heartbeatAt === "number" && Number.isFinite(heartbeatAt) && heartbeatAt > 0 && heartbeatAt <= observedAt
    // The holder renews on its own cadence: judge the heartbeat when the skip saw it;
    // current liveness comes from the unexpired lease and the fresh skip itself.
    && observedAt - heartbeatAt <= Math.max(CRON_IN_FLIGHT_STALE_FLOOR_SEC, interval)
    && typeof leaseUntil === "number" && Number.isFinite(leaseUntil) && leaseUntil >= now;
}

function buildCronHistoryQuery(jobCount: number, mode: CronHistoryQueryMode = "display"): string {
  if (jobCount <= 0) {
    throw new Error("buildCronHistoryQuery: jobCount must be positive");
  }
  const perJobQueries = Array.from({ length: jobCount }, () => (
    `SELECT ${CRON_HISTORY_SELECT_COLUMNS}
       FROM (
         SELECT ${CRON_HISTORY_SELECT_COLUMNS}
           FROM cron_runs
          WHERE job = ?
            AND ${LEGACY_UNADMITTED_RECONCILIATION_SQL_FILTER}
            ${CRON_HISTORY_MODE_SQL_FILTER[mode]}
          ORDER BY started_at DESC, id DESC
          LIMIT ${mode === "display" ? CRON_HISTORY_ROWS_PER_JOB : mode === "latest-required" ? 2 : 1}
       )`
  ));

  return `SELECT ${CRON_HISTORY_SELECT_COLUMNS}
          FROM (
            ${perJobQueries.join("\n            UNION ALL\n            ")}
          )
          ORDER BY started_at DESC, id DESC`;
}

interface CronHistoryRow {
  id?: number; // Parent-slot observations have no cron_runs identity.
  job: string;
  started_at: number;
  duration_ms: number;
  status: string;
  error: string | null;
  item_count: number | null;
  metadata: string | null;
  schedule_key: string | null;
  degraded_reason: string | null;
}

/** Admission readbacks live in the existing parent slot, never in child/lease
 * rows. Project them as zero-work neutral observations so the established
 * error/proof ordering remains attributable without renewing output freshness. */
async function fetchSnapshotAdmissionRows(db: D1Database, now: number): Promise<CronHistoryRow[]> {
  const lookbackSec = Math.max(
    CRON_INTERVALS["snapshot-psi"], CRON_INTERVALS["snapshot-public-dataset"],
  ) * 2;
  const result = await db.prepare(`
    WITH finished_slots AS (
      SELECT slot_started_at, finished_at, metadata
      FROM cron_slot_executions
      WHERE slot_key = 'quarterHourly' AND state = 'finished'
        AND slot_started_at >= ? AND slot_started_at <= ?
    )
    SELECT json_extract(admission.value, '$.job') AS job,
           MAX(json_extract(admission.value, '$.observedAt')) AS observed_at
    FROM finished_slots,
         json_each(CASE WHEN json_valid(finished_slots.metadata)
           THEN json_extract(finished_slots.metadata, '$.jobs') ELSE '[]' END) AS admission
    WHERE CASE WHEN admission.type = 'object' THEN
      json_extract(admission.value, '$.job') IN ('snapshot-psi', 'snapshot-public-dataset')
      AND json_extract(admission.value, '$.outcome') = 'skipped'
      AND json_extract(admission.value, '$.status') = 'skipped_neutral'
      AND json_extract(admission.value, '$.neutral') = 1
      AND json_extract(admission.value, '$.reason') = 'same_day_snapshot_exists'
      AND json_type(admission.value, '$.observedAt') = 'integer'
      AND json_extract(admission.value, '$.observedAt') >= finished_slots.slot_started_at
      AND json_extract(admission.value, '$.observedAt') <= finished_slots.finished_at
      AND json_extract(admission.value, '$.observedAt') <= ?
    ELSE 0 END
    GROUP BY json_extract(admission.value, '$.job')
  `).bind(now - lookbackSec, now, now).all<{ job: string; observed_at: number }>();
  return (result.results ?? []).filter(({ job, observed_at }) =>
    (job === "snapshot-psi" || job === "snapshot-public-dataset") &&
    Number.isSafeInteger(observed_at) && observed_at > 0 && observed_at <= now && now - observed_at <= lookbackSec,
  ).map(({ job, observed_at }) => ({
    job,
    started_at: observed_at,
    duration_ms: 0,
    status: NEUTRAL_CRON_RUN_STATUS,
    error: null,
    item_count: 0,
    metadata: JSON.stringify({
      reason: "same_day_snapshot_exists", source: "scheduled-slot-admission", outputPublishedAt: null,
    }),
    schedule_key: "quarterHourly",
    degraded_reason: "same_day_snapshot_exists",
  }));
}

interface CronLeaseRow {
  job: string;
  lease_owner: string;
  lease_until: number;
}

interface CronProgressRow {
  job: string;
  started_at: number;
  updated_at: number;
  stage: string | null;
  items_done: number | null;
  items_total: number | null;
  message: string | null;
  lease_owner: string | null;
  metadata: string | null;
  slot_started_at: number | null;
}

interface CronSlotEventRow {
  key: string;
  value: string | null;
  updated_at: number;
}

interface RunningCronSlotRow {
  slot_key: string;
  slot_started_at: number;
  execution_owner: string;
  started_at: number;
  updated_at: number;
  running_count?: number;
  stale_candidate_count: number;
}

// Stale windows are 5-6 minutes and the global reconciler runs every five, so
// a running slot silent for ten minutes should already have been swept.
const STATUS_RUNNING_SLOT_STALE_CANDIDATE_SEC = 10 * 60;

async function fetchCronHistoryRows(
  db: D1Database,
  cronJobs: string[],
  now: number,
): Promise<{
  value: CronHistoryRow[] | null;
  error: string | null;
  freshOutputJobs?: Set<string>;
  freshOkOutputJobs?: Set<string>;
  /** Newest confirmed output clock per job among the rows/lookbacks read here. */
  confirmedOutputAtByJob?: Map<string, number>;
}> {
  try {
    // Each batch is an independent SELECT, so a few run at once instead of serialising the round-trips.
    const batches = chunkArray(cronJobs, CRON_HISTORY_QUERY_JOB_BATCH_SIZE);
    const batchResults = await mapWithConcurrency(batches, CRON_HISTORY_READ_CONCURRENCY,
      async (jobBatch) => {
        const batchJobSet = new Set(jobBatch);
        const batchRows = await db
          .prepare(buildCronHistoryQuery(jobBatch.length))
          .bind(...jobBatch)
          .all<CronHistoryRow>();
        return (batchRows.results ?? []).filter((row) => batchJobSet.has(row.job));
      },
    );
    const rows = batchResults.flat();
    const requiredCounts = new Map<string, number>();
    for (const row of rows) {
      if (isExecutedCronRunStatus(parseCronRunStatus(row.status))) {
        requiredCounts.set(row.job, (requiredCounts.get(row.job) ?? 0) + 1);
      }
    }
    const jobsWithProvenSatisfiedSkip = new Set(rows
      .filter((row) => parseCronRunStatus(row.status) === NEUTRAL_CRON_RUN_STATUS
        && isProvenSatisfiedNeutralSkipReason(parseMetadataObject(row.metadata)?.reason))
      .map((row) => row.job));
    const historyCounts = new Map<string, number>();
    for (const row of rows) historyCounts.set(row.job, (historyCounts.get(row.job) ?? 0) + 1);
    const jobsMissingRequiredRun = cronJobs.filter((job) => (requiredCounts.get(job) ?? 0) < 2
      && (historyCounts.get(job) ?? 0) >= CRON_HISTORY_ROWS_PER_JOB);
    const jobsMissingProvenSkip = jobsMissingRequiredRun.filter((job) => !jobsWithProvenSatisfiedSkip.has(job));
    // Admission skips must not evict the two attempts needed for error streaks.
    // Only those jobs need older required attempts and, when the window
    // holds no proven readback either, the latest fresh proven-satisfied skip:
    // generic admissions after a period boundary must not evict the readback
    // that superseded an earlier error. Both lookups preserve the indexed
    // per-job LIMIT and compound-query batch bound of the display-history read.
    const [requiredBatches, provenBatches] = await Promise.all([
      mapWithConcurrency(chunkArray(jobsMissingRequiredRun, CRON_HISTORY_QUERY_JOB_BATCH_SIZE), CRON_HISTORY_READ_CONCURRENCY, async (jobBatch) => {
        const jobSet = new Set(jobBatch);
        const result = await db
          .prepare(buildCronHistoryQuery(jobBatch.length, "latest-required"))
          .bind(...jobBatch)
          .all<CronHistoryRow>();
        return (result.results ?? []).filter((row) => jobSet.has(row.job)
          && isExecutedCronRunStatus(parseCronRunStatus(row.status)));
      }),
      mapWithConcurrency(chunkArray(jobsMissingProvenSkip, CRON_HISTORY_QUERY_JOB_BATCH_SIZE), CRON_HISTORY_READ_CONCURRENCY, async (jobBatch) => {
        const jobSet = new Set(jobBatch);
        const result = await db
          .prepare(buildCronHistoryQuery(jobBatch.length, "latest-proven-satisfied"))
          .bind(...jobBatch.flatMap((job) => [job, now - CRON_INTERVALS[job] * 2]))
          .all<CronHistoryRow>();
        return (result.results ?? []).filter((row) => jobSet.has(row.job)
          && parseCronRunStatus(row.status) === NEUTRAL_CRON_RUN_STATUS
          && isProvenSatisfiedNeutralSkipReason(parseMetadataObject(row.metadata)?.reason));
      }),
    ]);
    const seenRuns = new Set(rows.map((row) => row.id));
    for (const row of [...requiredBatches.flat(), ...provenBatches.flat()]) {
      if (!seenRuns.has(row.id)) {
        seenRuns.add(row.id);
        rows.push(row);
      }
    }
    if (cronJobs.includes("snapshot-psi") || cronJobs.includes("snapshot-public-dataset")) {
      rows.push(...(await fetchSnapshotAdmissionRows(db, now)).filter(({ job }) => cronJobs.includes(job)));
    }
    const freshOutputJobs = new Set<string>();
    const freshOkOutputJobs = new Set<string>();
    const confirmedOutputAtByJob = new Map<string, number>();
    const recordConfirmedOutput = (job: string, outputAt: number) => {
      confirmedOutputAtByJob.set(job, Math.max(confirmedOutputAtByJob.get(job) ?? 0, outputAt));
    };
    for (const row of rows) {
      if (row.status !== "ok" && row.status !== "degraded") continue;
      const outputAt = confirmedCronOutputAt(
        { status: row.status, itemCount: row.item_count ?? undefined },
        parseMetadataObject(row.metadata) ?? null,
        row.started_at + Math.ceil(row.duration_ms / 1000),
      );
      if (outputAt != null && outputAt <= now) recordConfirmedOutput(row.job, outputAt);
      if (outputAt != null && outputAt <= now && now - outputAt <= CRON_INTERVALS[row.job] * 2) {
        freshOutputJobs.add(row.job);
        if (row.status === "ok") freshOkOutputJobs.add(row.job);
      }
    }
    // Display history can contain an entire day of successful no-op attempts.
    // Recover the actual output clock independently, without renewing it from
    // an admission/readback attempt or expanding the UI's ten-row window.
    await mapWithConcurrency(cronJobs.filter((job) =>
      (historyCounts.get(job) ?? 0) >= CRON_HISTORY_ROWS_PER_JOB
      && !freshOkOutputJobs.has(job)
      && getCronJobMeta(job)?.freshnessSurface !== "none",
    ), CRON_HISTORY_READ_CONCURRENCY, async (job) => {
      // output_at never exceeds the attempt's completion, so attempts that started before
      // the freshness window (less a run-duration slack) cannot contribute; keep an index range scan.
      const windowStart = now - CRON_INTERVALS[job] * 2 - CRON_OUTPUT_LOOKBACK_DURATION_SLACK_SEC;
      const result = await db.prepare(`
        SELECT MAX(output_at) AS output_at, MAX(CASE WHEN status = 'ok' THEN output_at END) AS ok_output_at FROM (
          SELECT status, ${CONFIRMED_CRON_OUTPUT_AT_SQL} AS output_at
          FROM cron_runs WHERE job = ? AND started_at >= ?
        ) WHERE output_at <= ?
      `).bind(job, windowStart, now).first<{ output_at: number | null; ok_output_at: number | null }>();
      if (result?.output_at != null) recordConfirmedOutput(job, result.output_at);
      if (result?.output_at != null && now - result.output_at <= CRON_INTERVALS[job] * 2) {
        freshOutputJobs.add(job);
      }
      if (result?.ok_output_at != null && now - result.ok_output_at <= CRON_INTERVALS[job] * 2) {
        freshOkOutputJobs.add(job);
      }
    });
    rows.sort((a, b) => b.started_at - a.started_at || (b.id ?? 0) - (a.id ?? 0));
    return { value: rows, error: null, freshOutputJobs, freshOkOutputJobs, confirmedOutputAtByJob };
  } catch (err) {
    logWorkerEvent({
      scope: "status",
      level: "error",
      event: "cron_history_query_failed",
      route: "status",
      source: "cron_runs",
      message: "Failed to query cron history",
      error: err,
    });
    return { value: null, error: "cron-history-query-failed" };
  }
}

async function readOptionalCronRows<Row>(
  query: () => Promise<{ results?: Row[] }>,
  failure: { event: string; source: string; message: string },
): Promise<{ rows: Row[]; failed: boolean }> {
  try {
    const result = await query();
    return { rows: result.results ?? [], failed: false };
  } catch (error) {
    logWorkerEvent({ scope: "status", level: "warn", route: "status", ...failure, error });
    return { rows: [], failed: true };
  }
}

async function fetchCronLeaseRows(
  db: D1Database,
  cronJobInClause: { sql: string; binds: unknown[] },
): Promise<{ rows: CronLeaseRow[]; failed: boolean }> {
  return readOptionalCronRows(
    () => db
      .prepare(
        `SELECT job, lease_owner, lease_until
           FROM cron_leases
           WHERE job IN (${cronJobInClause.sql})`,
      )
      .bind(...cronJobInClause.binds)
      .all<CronLeaseRow>(),
    { event: "cron_leases_unavailable", source: "cron_leases", message: "Cron leases unavailable" },
  );
}

async function fetchCronProgressRows(
  db: D1Database,
  cronJobInClause: { sql: string; binds: unknown[] },
): Promise<{ rows: CronProgressRow[]; failed: boolean }> {
  return readOptionalCronRows(
    () => db
      .prepare(
        `SELECT job, started_at, updated_at, stage, items_done, items_total, message, lease_owner, metadata, slot_started_at
           FROM cron_run_progress
           WHERE job IN (${cronJobInClause.sql})`,
      )
      .bind(...cronJobInClause.binds)
      .all<CronProgressRow>(),
    { event: "cron_run_progress_unavailable", source: "cron_run_progress", message: "Cron run progress unavailable" },
  );
}

async function fetchCronSlotEventRows(
  db: D1Database,
  eventKeyInClause: { sql: string; binds: unknown[] },
): Promise<{ rows: CronSlotEventRow[]; failed: boolean }> {
  return readOptionalCronRows(
    () => db
      .prepare(
        `SELECT key, value, updated_at
           FROM cache
           WHERE key IN (${eventKeyInClause.sql})`,
      )
      .bind(...eventKeyInClause.binds)
      .all<CronSlotEventRow>(),
    { event: "cron_slot_events_unavailable", source: "cache", message: "Cron slot event markers unavailable" },
  );
}

async function fetchRunningCronSlotRows(
  db: D1Database,
  now: number,
): Promise<{ rows: RunningCronSlotRow[]; failed: boolean }> {
  return readOptionalCronRows(
    () => db
      .prepare(
        `SELECT slot_key, slot_started_at, execution_owner, started_at, updated_at,
                COUNT(*) OVER () AS running_count,
                SUM(CASE WHEN updated_at <= ? THEN 1 ELSE 0 END) OVER () AS stale_candidate_count
           FROM cron_slot_executions
           WHERE state = 'running'
           ORDER BY updated_at ASC
           LIMIT 25`,
      )
      .bind(now - STATUS_RUNNING_SLOT_STALE_CANDIDATE_SEC)
      .all<RunningCronSlotRow>(),
    { event: "cron_slot_running_unavailable", source: "cron_slot_executions", message: "Running scheduled slot rows unavailable" },
  );
}

function summarizeRunningCronSlots(
  rows: readonly RunningCronSlotRow[],
  now: number,
  queryFailed: boolean,
): ScheduledSlotHealthSummary {
  let oldestRunningAgeSec: number | null = null;
  let oldestStaleAgeSec: number | null = null;
  for (const row of rows) {
    const ageSec = assessFreshnessTimestamp(now, row.updated_at).ageSeconds;
    if (ageSec == null) continue;
    oldestRunningAgeSec = Math.max(oldestRunningAgeSec ?? 0, ageSec);
    if (ageSec >= STATUS_RUNNING_SLOT_STALE_CANDIDATE_SEC) {
      oldestStaleAgeSec = Math.max(oldestStaleAgeSec ?? 0, ageSec);
    }
  }
  return {
    runningSlots: rows[0]?.running_count ?? rows.length,
    staleCandidateSlots: rows[0]?.stale_candidate_count ?? 0,
    oldestRunningAgeSec,
    oldestStaleAgeSec,
    queryFailed,
  };
}

interface ScheduledDeliveryLagRow {
  started_slots: number | null;
  late_slots: number | null;
  max_lag_sec: number | null;
}

// Planned dispatch offsets (for example :05 triggers for :00 slots) are not
// late delivery; lag is measured from each lane's own dispatch time.
const DISPATCH_OFFSET_ENTRIES = Object.entries(SCHEDULED_SLOT_DISPATCH_OFFSET_SEC).filter(([, offsetSec]) => offsetSec > 0);
const DISPATCH_OFFSET_SQL = DISPATCH_OFFSET_ENTRIES.length > 0
  ? `CASE slot_key ${DISPATCH_OFFSET_ENTRIES.map(() => "WHEN ? THEN ?").join(" ")} ELSE 0 END`
  : "0";

async function fetchScheduledDeliveryLag(db: D1Database, now: number): Promise<ScheduledDeliveryLagSummary> {
  const result = await readOptionalCronRows(
    () => db
      .prepare(
        `WITH slot_lag AS (
           SELECT started_at - slot_started_at - ${DISPATCH_OFFSET_SQL} AS lag_sec
             FROM cron_slot_executions
             WHERE started_at > ? AND started_at <= ?
         )
         SELECT COUNT(*) AS started_slots,
                SUM(CASE WHEN lag_sec > ? THEN 1 ELSE 0 END) AS late_slots,
                MAX(lag_sec) AS max_lag_sec
           FROM slot_lag`,
      )
      .bind(
        ...DISPATCH_OFFSET_ENTRIES.flat(),
        now - SCHEDULED_DELIVERY_LAG_SIGNAL.windowSec,
        now,
        SCHEDULED_DELIVERY_LAG_SIGNAL.lateAfterSec,
      )
      .all<ScheduledDeliveryLagRow>(),
    { event: "cron_slot_delivery_lag_unavailable", source: "cron_slot_executions", message: "Scheduled slot delivery lag unavailable" },
  );
  const row = result.rows[0];
  if (result.failed || !row || !Number.isFinite(row.started_slots)) {
    return { startedSlots: null, lateSlots: null, maxLagSec: null, queryFailed: true };
  }
  return {
    startedSlots: row.started_slots!,
    lateSlots: row.late_slots ?? 0,
    maxLagSec: row.max_lag_sec,
    queryFailed: false,
  };
}

export interface LoadCronHealthOptions {
  /** Restrict history/lease/progress reads and records to these canonical jobs (per-job detail). */
  jobs?: readonly string[];
  /** Actual read clock when the surrounding assessment retains an earlier run-start clock. */
  readNow?: number;
}

export async function loadCronHealth(
  db: D1Database,
  now: number,
  options: LoadCronHealthOptions = {},
): Promise<CronHealthSnapshot> {
  const progressReadNow = options.readNow ?? now;
  const scopedToJobs = options.jobs != null;
  const cronJobs = options.jobs ? [...options.jobs] : Object.keys(CRON_INTERVALS);
  const cronJobSet = new Set(cronJobs);
  const cronJobInClause = buildInClause(cronJobs);
  const allScheduleKeys = Object.keys(SCHEDULED_SLOT_PLANS) as Array<keyof typeof SCHEDULED_SLOT_PLANS>;
  const scheduleKeys = scopedToJobs
    ? allScheduleKeys.filter((scheduleKey) =>
        flattenScheduledSlotPlanJobs(SCHEDULED_SLOT_PLANS[scheduleKey]).some((job) => cronJobSet.has(job)))
    : allScheduleKeys;
  const relevantScheduleKeySet = new Set(scheduleKeys);
  const slotEventKeys = scheduleKeys.map(staleSlotEventCacheKey);
  const corroborationEventKey = cronEventCacheKey("sync-stablecoins", "price-corroboration");
  const includeCorroboration = !scopedToJobs || cronJobSet.has("sync-stablecoins");
  const catchUpKeys = new Map(
    SLOT_CATCH_UP_SCHEDULE_KEYS
      .filter((key) => !scopedToJobs || relevantScheduleKeySet.has(key))
      .map((key) => [getSlotCatchUpCacheKey(key), key] as const),
  );
  const eventKeys = [
    ...slotEventKeys,
    ...(includeCorroboration ? [corroborationEventKey] : []),
    ...catchUpKeys.keys(),
  ];
  const scheduleKeyByEventKey = new Map(slotEventKeys.map((key, index) => [key, scheduleKeys[index]]));

  // Fire independent query groups concurrently. The lease→progress
  // dependency is purely an in-memory post-fetch step, so only the raw fetches
  // run in parallel; the dependent processing below preserves the original
  // ordering. Per-job detail requests skip global slot-table scans and narrow
  // slot-event markers to the lanes owning the requested job(s) (6→4 queries).
  const [historyResult, leaseResult, progressResult, slotEventResult, runningSlotResult, scheduledDeliveryLag] = await Promise.all([
    fetchCronHistoryRows(db, cronJobs, now),
    fetchCronLeaseRows(db, cronJobInClause),
    fetchCronProgressRows(db, cronJobInClause),
    eventKeys.length > 0
      ? fetchCronSlotEventRows(db, buildInClause(eventKeys))
      : Promise.resolve({ rows: [] as CronSlotEventRow[], failed: false }),
    scopedToJobs
      ? Promise.resolve({ rows: [] as RunningCronSlotRow[], failed: false })
      : fetchRunningCronSlotRows(db, now),
    scopedToJobs
      ? Promise.resolve<ScheduledDeliveryLagSummary>({ startedSlots: null, lateSlots: null, maxLagSec: null, queryFailed: false })
      : fetchScheduledDeliveryLag(db, progressReadNow),
  ]);
  const scheduledSlotEventMarkerQueryFailed = slotEventResult.failed;
  const scheduledSlots: ScheduledSlotHealthSummary = scopedToJobs
    ? {
        runningSlots: null,
        staleCandidateSlots: null,
        oldestRunningAgeSec: null,
        oldestStaleAgeSec: null,
        queryFailed: false,
        evaluated: false,
      }
    : summarizeRunningCronSlots(runningSlotResult.rows, now, runningSlotResult.failed);

  const cronRows: { results?: CronHistoryRow[] } = { results: historyResult.value ?? [] };
  const cronHistoryQueryError = historyResult.error;
  const cronHistoryQueryFailed = cronHistoryQueryError != null;

  const cronLeaseQueryFailed = leaseResult.failed;
  const cronLeaseRows = leaseResult.rows;
  const cronLeaseByJob: Map<string, { leaseOwner: string; leaseUntil: number }> | null =
    cronLeaseQueryFailed
      ? null
      : new Map(
          cronLeaseRows.map((row) => [row.job, {
            leaseOwner: row.lease_owner,
            leaseUntil: row.lease_until,
          }]),
        );

  let cronProgressByJob = new Map<string, CronInFlight>();
  const cronProgressQueryFailed = progressResult.failed;
  const staleArtifactsByJob = new Map<string, CronStaleArtifact[]>();
  const latestEventByJob = new Map<string, CronEvent>();

  if (!cronProgressQueryFailed) {
    const progressArtifacts: CronStaleArtifact[] = [];
    const filteredProgressRows = progressResult.rows.filter((row) => {
      if (cronLeaseQueryFailed || cronLeaseByJob == null) {
        return true;
      }
      if (!row.lease_owner) {
        progressArtifacts.push({
          kind: "orphaned-progress",
          job: row.job,
          progressUpdatedAt: row.updated_at,
          ...(row.stage ? { progressStage: row.stage } : {}),
          slotStartedAt: row.slot_started_at,
        });
        return false;
      }

      const lease = cronLeaseByJob.get(row.job);
      const active = lease != null && lease.leaseOwner === row.lease_owner && lease.leaseUntil >= now;
      if (!active) {
        progressArtifacts.push({
          kind: "orphaned-progress",
          job: row.job,
          leaseOwner: row.lease_owner,
          ...(lease?.leaseUntil != null ? { leaseUntil: lease.leaseUntil } : {}),
          progressUpdatedAt: row.updated_at,
          ...(row.stage ? { progressStage: row.stage } : {}),
          slotStartedAt: row.slot_started_at,
        });
      }
      return active;
    });

    if (progressArtifacts.length > 0) {
      for (const artifact of progressArtifacts) {
        const artifacts = staleArtifactsByJob.get(artifact.job) ?? [];
        artifacts.push(artifact);
        staleArtifactsByJob.set(artifact.job, artifacts);
      }
    }

    cronProgressByJob = new Map(
      filteredProgressRows.map((row) => {
        const parsedMeta = parseMetadataObject(row.metadata);

        return [row.job, {
          startedAt: row.started_at,
          updatedAt: row.updated_at,
          ...(row.stage ? { stage: row.stage } : {}),
          ...(row.items_done != null ? { itemsDone: row.items_done } : {}),
          ...(row.items_total != null ? { itemsTotal: row.items_total } : {}),
          ...(row.message ? { message: row.message } : {}),
          ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
          ...(parsedMeta ? { metadata: parsedMeta } : {}),
          stale: false,
        } satisfies CronInFlight];
      }),
    );
  }

  if (!cronLeaseQueryFailed) {
    for (const lease of cronLeaseRows) {
      if (lease.lease_until >= now) continue;
      const artifacts = staleArtifactsByJob.get(lease.job) ?? [];
      artifacts.push({
        kind: "expired-lease",
        job: lease.job,
        leaseOwner: lease.lease_owner,
        leaseUntil: lease.lease_until,
      });
      staleArtifactsByJob.set(lease.job, artifacts);
    }
  }

  const catchUpsByJob = new Map<string, SlotCatchUpStatus[]>();
  for (const row of slotEventResult.rows) {
    const lane = catchUpKeys.get(row.key);
    if (lane) {
      const marker = SlotCatchUpStatusSchema.safeParse(parseMetadataObject(row.value));
      if (marker.success && marker.data.scheduleKey === lane) {
        for (const job of flattenScheduledSlotPlanJobs(SCHEDULED_SLOT_PLANS[lane])) {
          const markers = catchUpsByJob.get(job) ?? [];
          markers.push(marker.data);
          catchUpsByJob.set(job, markers);
        }
      }
      continue;
    }
    const scheduleKey = scheduleKeyByEventKey.get(row.key);
    const event = parseCronEvent(row.value);
    if (!event) continue;
    const isCorroboration = row.key === corroborationEventKey
      && event.job === "sync-stablecoins" && event.eventType === "price-corroboration";
    const jobs = scheduleKey ? flattenScheduledSlotPlanJobs(SCHEDULED_SLOT_PLANS[scheduleKey])
      : isCorroboration ? ["sync-stablecoins"] : [];
    for (const job of jobs) {
      const previous = latestEventByJob.get(job);
      if (!previous || previous.recordedAt < event.recordedAt
        || (previous.recordedAt === event.recordedAt && SEVERITY_RANK[event.severity] > SEVERITY_RANK[previous.severity])) {
        latestEventByJob.set(job, event);
      }
    }
  }

  const cronByJob = new Map<string, CronRunDetail[]>();
  for (const row of cronRows.results ?? []) {
    const parsedMeta = parseMetadataObject(row.metadata);
    // Compatibility for false failures written before conditional admissions
    // were excluded from not-started reconciliation. The SQL predicate
    // preserves the ten useful history rows; this in-memory guard also keeps
    // mocked/adapted D1 implementations honest.
    if (
      row.status === "error"
      && isConditionallyAdmittedScheduledTask(row.schedule_key, row.job)
      && parsedMeta?.reason === "stale-slot-reconciled"
      && parsedMeta.childDisposition === "not_started"
    ) {
      continue;
    }
    const runs = cronByJob.get(row.job) ?? [];
    const parsedStatus = parseCronRunStatus(row.status);
    // Keep the two required attempts independently of the display bound.
    // Fresh proven readback remains attributable when newer than the attempt.
    const requiredRunCount = runs.reduce((count, run) => count + Number(isExecutedCronRunStatus(run.status)), 0);
    if (runs.length < CRON_HISTORY_ROWS_PER_JOB
      || (isExecutedCronRunStatus(parsedStatus) && requiredRunCount < 2)
      || (parsedStatus === NEUTRAL_CRON_RUN_STATUS && requiredRunCount === 0
        && isProvenSatisfiedNeutralSkipReason(parsedMeta?.reason)
        && !runs.some((run) => isProvenSatisfiedNeutralSkipReason(run.metadata?.reason)))) {
      runs.push({
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        status: parsedStatus,
        ...(row.error ? { error: row.error } : {}),
        ...(row.degraded_reason?.trim() ? { degradedReason: row.degraded_reason.trim() } : {}),
        ...(row.item_count != null ? { itemCount: row.item_count } : {}),
        ...(parsedStatus !== row.status ? { rawStatus: row.status } : {}),
        ...projectCronRunOutcome(parsedMeta),
        ...(parsedMeta ? { metadata: parsedMeta } : {}),
      });
      cronByJob.set(row.job, runs);
    }
  }

  // Retention can empty cron_runs while a producer still has durable evidence.
  // Consult only the compact heads/counters, never scan invocation history.
  const bootstrapCandidates = new Set(cronJobs.filter((job) => {
    const runs = cronByJob.get(job) ?? [];
    return !cronHistoryQueryFailed && getCronStatusImpact(job) === "watch"
      && (runs.length === 0 || (runs.length === 1 && runs[0].status === NEUTRAL_CRON_RUN_STATUS));
  }));
  const retained = bootstrapCandidates.size ? await readOptionalCronRows(
    () => db.prepare(`SELECT job, schedule_key, last_invoked_at, last_completed_at, last_outcome,
        COALESCE(last_publication_at, CASE WHEN job = 'yield-coverage-audit'
          AND last_productive_invocation_id = last_invocation_id
          THEN (SELECT json_extract(value, '$.reportedAt') FROM cache WHERE key = 'yield-coverage-audit' AND json_valid(value)) END) AS output_at
      FROM worker_producer_heads
      WHERE last_outcome <> 'skipped_neutral' OR last_productive_at IS NOT NULL OR last_publication_at IS NOT NULL
      UNION ALL SELECT job, NULL, NULL, NULL, NULL, NULL FROM worker_producer_retained_counts
      GROUP BY job HAVING SUM(invocation_count) > 1 OR SUM(productive_count) > 0
      ORDER BY last_invoked_at DESC`).all<{
        job: string; schedule_key: string | null; last_invoked_at: number | null; last_completed_at: number | null;
        last_outcome: string | null; output_at: number | null;
      }>(),
    { event: "cron_producer_history_unavailable", source: "worker_producer_heads",
      message: "Could not verify watch-tier bootstrap" },
  ) : { rows: [], failed: false };
  const establishedJobs = new Set(retained.rows.map(({ job }) => job));

  // Monthly attempts outlive cron_runs. The audit publishes reportedAt in
  // its cache, without a surface-publication record. Never renew it from completion.
  for (const head of retained.rows) {
    const { job, last_invoked_at: startedAt, last_completed_at: completedAt, last_outcome: outcome } = head;
    if (job !== "yield-coverage-audit" || !bootstrapCandidates.has(job) || cronByJob.has(job)
      || head.schedule_key !== getCronJobMeta(job)?.scheduleKey || startedAt == null || completedAt == null
      || completedAt < startedAt || completedAt > now || outcome == null) continue;
    const status = parseCronRunStatus(outcome);
    const outputPublishedAt = status === "ok" || status === "degraded"
      ? confirmedCronOutputAt({ status }, { outputPublishedAt: head.output_at }, completedAt) : null;
    cronByJob.set(job, [{ startedAt, durationMs: (completedAt - startedAt) * 1000, status,
      metadata: { outputPublishedAt, source: "worker_producer_heads" },
      ...(status !== outcome ? { rawStatus: outcome } : {}) }]);
    if (outputPublishedAt != null) historyResult.confirmedOutputAtByJob?.set(job, outputPublishedAt);
  }

  const crons: Record<string, CronStatusDetail> = {};
  let unhealthyCrons = 0;
  let availabilityImpactingUnhealthyCrons = 0;
  let watchUnhealthyCrons = 0;
  let degradedCronRuns = 0;
  let cronErrorCount = 0;
  let availabilityImpactingCronErrors = 0;
  let availabilityImpactingConsecutiveCronErrors = 0;
  let staleCronArtifacts = 0;
  let expiredCronLeases = 0;
  let orphanedCronProgressRows = 0;
  const cronFindingJobs: CronFindingJobs = {
    availabilityImpactingUnhealthy: [],
    watchUnhealthy: [],
    degraded: [],
    availabilityImpactingErrors: [],
    availabilityImpactingConsecutiveErrors: [],
    watchErrors: [],
  };

  for (const job of cronJobs) {
    const interval = CRON_INTERVALS[job];
    const runs = cronByJob.get(job) ?? [];
    const lastRun = runs.length > 0 ? runs[0] : null;
    const inFlight = cronProgressByJob.get(job);
    const telemetryUnknownReason = cronHistoryQueryError ??
      (retained.failed && bootstrapCandidates.has(job) ? "cron-producer-history-unavailable" : null);
    const telemetryUnknown = telemetryUnknownReason != null;
    const progressStartedAt = inFlight ? assessFreshnessTimestamp(progressReadNow, inFlight.startedAt) : null;
    const progressUpdatedAt = inFlight ? assessFreshnessTimestamp(progressReadNow, inFlight.updatedAt) : null;
    const progressTimestampReason = progressStartedAt?.reason ?? progressUpdatedAt?.reason ?? null;
    const inFlightFresh = inFlight != null && progressTimestampReason == null
      && progressUpdatedAt?.ageSeconds != null && progressUpdatedAt.ageSeconds <= Math.max(CRON_IN_FLIGHT_STALE_FLOOR_SEC, interval);
    const isFresh = isFreshCronRun(lastRun, now, interval);
    const nonNeutralRuns = runs.filter((run) => run.status !== NEUTRAL_CRON_RUN_STATUS);
    const executedRuns = nonNeutralRuns.filter((run) => isExecutedCronRunStatus(run.status));
    const latestExecutedRun = executedRuns[0] ?? null;
    const latestExecutedRunFresh = isFreshCronRun(latestExecutedRun, now, interval);
    const hasFreshOk = historyResult.freshOkOutputJobs?.has(job) === true
      || runs.some((run) => run.status === "ok" && hasFreshOutput(job, run, now, interval));
    // A neutral skip whose machine-readable reason proves the period's
    // write-once artifact exists (PROVEN_SATISFIED_NEUTRAL_SKIP_REASONS) is
    // fresh positive evidence that the period's requirement is satisfied: the
    // precheck read succeeded and found the artifact. It therefore both
    // satisfies availability and supersedes an earlier fresh error for the
    // same period — one transient precheck read failure must not keep a
    // write-once daily artifact's producer red all day. Generic admission
    // skips prove nothing and keep inheriting the latest required run.
    // A later generic neutral admission does not erase a still-fresh artifact
    // readback. Conversely, a required attempt after that proof supersedes it.
    const satisfiedRun = runs.find((run) => run.status === NEUTRAL_CRON_RUN_STATUS
      && isProvenSatisfiedNeutralSkipReason(run.metadata?.reason));
    const periodSatisfiedSinceRequiredAttempt = isFreshCronRun(satisfiedRun, now, interval)
      && (latestExecutedRun == null || runs.indexOf(satisfiedRun) < runs.indexOf(latestExecutedRun));
    const hasFreshConfirmedOutput = historyResult.freshOutputJobs?.has(job) === true;
    const latestExecutedAttemptCompleted = latestExecutedRun?.status === "ok" || latestExecutedRun?.status === "degraded";
    const hasFreshRequiredAvailability = latestExecutedRunFresh && latestExecutedAttemptCompleted
      && (hasFreshOutput(job, latestExecutedRun, now, interval) || hasFreshConfirmedOutput);
    // A live sibling can own the shared lease across multiple poll slots; it
    // proves bounded contention, never a new completion or publication clock.
    const producerGraceSec = getPublicProducerGraceBudget(interval).delayedAfterSec;
    const liveContentionWithinGrace = lastRun?.status === "skipped_locked"
      && hasLiveLeaseBlocker(job, lastRun, now, interval)
      && latestExecutedRun?.status === "ok"
      && isFreshCronRun(latestExecutedRun, now, interval, producerGraceSec)
      && hasFreshOutput(job, latestExecutedRun, now, interval, producerGraceSec);
    const availabilityHealthyFromLastRun =
      isFresh &&
      lastRun != null &&
      (((lastRun.status === "ok" || lastRun.status === "degraded")
          && (hasFreshOutput(job, lastRun, now, interval) || hasFreshConfirmedOutput)) ||
        (lastRun.status === NEUTRAL_CRON_RUN_STATUS && (hasFreshRequiredAvailability || periodSatisfiedSinceRequiredAttempt)) ||
        (lastRun.status === "skipped_locked" && (hasFreshOk || liveContentionWithinGrace)));
    const statusImpact = getCronStatusImpact(job);
    const watchBootstrap = !telemetryUnknown && bootstrapCandidates.has(job) && !establishedJobs.has(job);
    // A failed history read proves nothing about the job (rule R2): publish an
    // explicit unknown with its reason rather than a positive claim.
    const healthy = telemetryUnknown
      ? null
      : inFlightFresh || availabilityHealthyFromLastRun || watchBootstrap;
    const availabilityUnhealthy = healthy === false;

    if (availabilityUnhealthy) {
      unhealthyCrons++;
      if (statusImpact === "critical") {
        availabilityImpactingUnhealthyCrons++;
        cronFindingJobs.availabilityImpactingUnhealthy.push(job);
      } else {
        watchUnhealthyCrons++;
        cronFindingJobs.watchUnhealthy.push(job);
      }
    }
    if (
      !telemetryUnknown
      && ((lastRun?.status === "degraded" && isFresh)
        || (lastRun != null && !isExecutedCronRunStatus(lastRun.status)
          && latestExecutedRun?.status === "degraded" && latestExecutedRunFresh))
    ) {
      degradedCronRuns++;
      cronFindingJobs.degraded.push(job);
    }
    const latestErrorRunFresh =
      (lastRun?.status === "error" && isFresh)
      || (lastRun != null
        && !isExecutedCronRunStatus(lastRun.status)
        && latestExecutedRun?.status === "error"
        && latestExecutedRunFresh
        && !periodSatisfiedSinceRequiredAttempt);
    if (!telemetryUnknown && latestErrorRunFresh && !inFlightFresh) {
      cronErrorCount++;
      if (statusImpact === "critical") {
        availabilityImpactingCronErrors++;
        cronFindingJobs.availabilityImpactingErrors.push(job);
      } else {
        cronFindingJobs.watchErrors.push(job);
      }
      // Consecutive-error streak: only counts if the two most-recent runs are
      // both in-error. Generic neutral skips do not reset the streak because
      // they are not required attempts; a proven-satisfied skip supersedes the
      // earlier error entirely (see periodSatisfiedSinceRequiredAttempt). A single
      // transient error surfaces as `degraded` in availability evaluation;
      // only 2+ consecutive escalate to `stale`.
      if (
        statusImpact === "critical"
        && executedRuns.length >= 2
        && executedRuns[0]?.status === "error"
        && executedRuns[1]?.status === "error"
      ) {
        availabilityImpactingConsecutiveCronErrors++;
        cronFindingJobs.availabilityImpactingConsecutiveErrors.push(job);
      }
    }

    // Serve the ten-run display window plus the inheritance evidence the
    // history read appends behind an all-neutral window (the latest required
    // attempt and a newer proven readback). Without the appended rows the
    // summary can count a job in degradedCronRuns or cronErrors, or clear an
    // inherited error, while every served run is a generic neutral skip,
    // leaving the verdict unattributable in the admin cron table.
    crons[job] = {
      runs,
      expectedIntervalSec: interval,
      confirmedOutputAt: telemetryUnknown ? null : historyResult.confirmedOutputAtByJob?.get(job) ?? null,
      healthy,
      telemetryUnknown,
      ...(telemetryUnknownReason ? { telemetryUnknownReason } : {}),
      ...(inFlight && progressTimestampReason ? {
        inFlightUnavailable: (() => {
          const { metadata: _metadata, ...progress } = inFlight;
          return { ...progress, stale: true, timestampReason: progressTimestampReason };
        })(),
      } : {}),
      inFlight: (() => {
        if (!inFlight || progressTimestampReason != null) return null;
        return {
          ...inFlight,
          stale: !inFlightFresh,
        };
      })(),
      ...(staleArtifactsByJob.has(job) ? { staleArtifacts: staleArtifactsByJob.get(job) } : {}),
      ...(catchUpsByJob.has(job) ? { slotCatchUp: catchUpsByJob.get(job) } : {}),
      ...(latestEventByJob.has(job) ? { latestEvent: latestEventByJob.get(job) } : {}),
      ...(watchBootstrap ? { bootstrap: true } : {}),
    };

    for (const artifact of staleArtifactsByJob.get(job) ?? []) {
      staleCronArtifacts++;
      if (artifact.kind === "expired-lease") {
        expiredCronLeases++;
      } else {
        orphanedCronProgressRows++;
      }
    }
  }

  return {
    crons,
    cronFindingJobs,
    unhealthyCrons,
    availabilityImpactingUnhealthyCrons,
    watchUnhealthyCrons,
    degradedCronRuns,
    cronErrorCount,
    availabilityImpactingCronErrors,
    availabilityImpactingConsecutiveCronErrors,
    staleCronArtifacts,
    expiredCronLeases,
    orphanedCronProgressRows,
    cronHistoryQueryFailed: cronHistoryQueryFailed || retained.failed,
    cronProgressQueryFailed,
    cronLeaseQueryFailed,
    scheduledSlotEventMarkerQueryFailed,
    scheduledSlots,
    scheduledDeliveryLag,
  };
}
