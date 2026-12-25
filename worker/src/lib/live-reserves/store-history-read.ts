import type { z } from "zod";
import { LIVE_RESERVE_STRUCTURAL_DEGRADED_WARNING_CODES } from "@shared/lib/live-reserve-reliability";
import { LIVE_RESERVE_WARNING_EFFECT_VALUES } from "@shared/types/live-reserve-core";
import { ReserveSyncAdapterReliabilitySchema, ReserveSyncStatusSchema, type ReserveSyncStatus } from "@shared/types/live-reserves";
import { getCaches, setCache } from "../db-cache";
import { sleepWithSignal } from "../abort";
import { D1_RESOURCE_WINDOW_MS, runWithOverloadRetry } from "../d1-overload-retry";
import { parseJson, parseJsonObject } from "../json-parse";
import { logWorkerEvent } from "../structured-log";
import { parseWarningsStrict } from "./store-row-decoding";
import { LIVE_RESERVE_HISTORY_RETENTION_SEC } from "./store-shared";

/**
 * Read surfaces for `reserve_sync_attempt_history`, the append-only per-attempt
 * ledger. The table retains ~46k rows over its 30-day retention window but had
 * no production read path; these two queries turn it from write-only forensics
 * into operator-facing triage and coverage-ranking signals.
 */

export interface ReserveSyncAttemptTimelineEntry {
  stablecoinId: string;
  attemptedAt: number;
  adapterKey: string;
  breakerKey: string;
  attemptId: string | null;
  status: ReserveSyncStatus;
  failureCategory: string | null;
  /** `null` when the stored warnings are unreadable; an attempt without warnings is an empty list. */
  warningCodes: string[] | null;
  lastError: string | null;
  /** Adapter/cron wall-clock instrumentation, read from current top-level metadata with legacy `metadata.diag` fallback. */
  durationMs: number | null;
  /** Present when the stored metadata is unreadable: the null category and duration are then unknown, not absent. */
  metadataUnavailable?: true;
}

interface AttemptHistoryRow {
  stablecoin_id: string;
  attempted_at: number;
  adapter_key: string;
  breaker_key: string;
  attempt_id: string | null;
  status: string;
  warnings: string | null;
  last_error: string | null;
  metadata: string | null;
}

interface ReliabilityRow {
  adapter_key: string;
  attempts: number;
  ok_count: number;
  degraded_count: number;
  degraded_by_design_count: number;
  error_count: number;
  skipped_count: number;
  transport_count: number;
  evidence_count: number;
  staleness_count: number;
  other_count: number;
}


function parseDiagDurationMs(metadata: Record<string, unknown>): number | null {
  const current = metadata.durationMs;
  if (typeof current === "number" && Number.isFinite(current) && current >= 0) return current;
  const diag = metadata.diag;
  if (diag == null || typeof diag !== "object" || Array.isArray(diag) || !("durationMs" in diag)) {
    return null;
  }
  const durationMs = diag.durationMs;
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
}

function parseWarningCodes(value: string | null | undefined): string[] | null {
  if (!value) return [];
  const parsed = parseJson(value, "reserve-sync-attempt-history.warnings");
  if (!parsed.ok || !Array.isArray(parsed.value)) return null;
  const codes: string[] = [];
  for (const item of parsed.value as unknown[]) {
    if (item == null || typeof item !== "object" || !("code" in item)) continue;
    const code = item.code;
    if (typeof code === "string") codes.push(code);
  }
  return codes;
}

function mapTimelineRow<Codes extends string[] | null>(
  row: AttemptHistoryRow,
  metadata: Record<string, unknown> | null,
  warningCodes: Codes,
): ReserveSyncAttemptTimelineEntry & { warningCodes: Codes } {
  return {
    stablecoinId: row.stablecoin_id,
    attemptedAt: row.attempted_at,
    adapterKey: row.adapter_key,
    breakerKey: row.breaker_key,
    attemptId: row.attempt_id ?? null,
    status: row.status as ReserveSyncStatus,
    failureCategory: typeof metadata?.failureCategory === "string" ? metadata.failureCategory : null,
    warningCodes,
    lastError: row.last_error ?? null,
    durationMs: metadata && parseDiagDurationMs(metadata),
    ...(metadata ? {} : { metadataUnavailable: true as const }),
  };
}

/**
 * Last-N attempt timeline for one coin, newest first. Served only through the
 * admin API; it is the first per-coin failure history the reserve lane exposes
 * without log grep.
 */
export async function loadReserveSyncAttemptTimeline(
  db: D1Database,
  stablecoinId: string,
  limit = 50,
): Promise<ReserveSyncAttemptTimelineEntry[]> {
  const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const result = await runWithOverloadRetry(() => db
    .prepare(
      `SELECT stablecoin_id, attempted_at, adapter_key, breaker_key, attempt_id,
              status, warnings, last_error, metadata
         FROM reserve_sync_attempt_history
        WHERE stablecoin_id = ?
        ORDER BY attempted_at DESC, id DESC
        LIMIT ?`,
    )
    .bind(stablecoinId, boundedLimit)
    .all<AttemptHistoryRow>());
  return (result.results ?? []).map((row) => mapTimelineRow(
    row,
    row.metadata ? parseJsonObject(row.metadata, "reserve-sync-attempt-history.metadata") : {},
    parseWarningCodes(row.warnings),
  ));
}

/** Circuit skips may inherit only the latest actual attempt, never an older matching failure. */
export async function loadLatestNonSkippedReserveAttempt(
  db: D1Database,
  stablecoinId: string,
): Promise<(ReserveSyncAttemptTimelineEntry & { warningCodes: string[] }) | null> {
  const row = await db.prepare(
    `SELECT stablecoin_id, attempted_at, adapter_key, breaker_key, attempt_id,
            status, warnings, warning_count, last_error, metadata
       FROM reserve_sync_attempt_history
      WHERE stablecoin_id = ? AND status != 'skipped'
      ORDER BY attempted_at DESC, id DESC LIMIT 1`,
  ).bind(stablecoinId).first<AttemptHistoryRow & { warning_count: number | null }>();
  if (!row || row.warning_count === null || !ReserveSyncStatusSchema.safeParse(row.status).success) return null;
  const metadata = parseJsonObject(row.metadata, "reserve-feed-review-attempt.metadata");
  if (!metadata || (metadata.uncertainWrite != null && metadata.uncertainWrite !== false)
    || (metadata.failureCategory != null && typeof metadata.failureCategory !== "string")) return null;
  const parsed = parseWarningsStrict(row.warnings, row.warning_count);
  if (!parsed.warnings || parsed.warnings.some((warning) => warning.effect === "fatal")) return null;
  return mapTimelineRow(row, metadata, parsed.warnings.map((warning) => warning.code));
}

const RESERVE_SYNC_RELIABILITY_ROLLUP_CACHE_KEY = "reserve-sync-reliability-rollup:v1";
const RELIABILITY_REFRESH_ATTEMPT_KEY = "reserve-sync-reliability-rollup:refresh-attempt:v1";
const RESERVE_SYNC_RELIABILITY_ROLLUP_MAX_AGE_SEC = 3_600;

interface ReliabilityRollupCachePayload {
  computedAt: number;
  windowSec: number;
  rows: z.output<typeof ReserveSyncAdapterReliabilitySchema>[];
}

// Retain observations across invocation-local D1 wrappers, never refresh authority.
const reliabilityRollups = new Map<number, ReliabilityRollupCachePayload>();

function parseReliabilityRollupCache(value: string): ReliabilityRollupCachePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { computedAt, windowSec, rows } = parsed as Record<string, unknown>;
  if (typeof computedAt !== "number" || !Number.isFinite(computedAt)) return null;
  if (typeof windowSec !== "number" || !Number.isFinite(windowSec)) return null;
  const parsedRows = ReserveSyncAdapterReliabilitySchema.array().safeParse(rows);
  return parsedRows.success ? { computedAt, windowSec, rows: parsedRows.data } : null;
}

/** Status reads retain any-age observations and never claim, scan or write. */
export async function loadReserveSyncReliabilityRollup(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
  windowSec = LIVE_RESERVE_HISTORY_RETENTION_SEC,
): Promise<ReliabilityRollupCachePayload> {
  let memo = reliabilityRollups.get(windowSec);
  try {
    const cached = await getCaches(db, [RESERVE_SYNC_RELIABILITY_ROLLUP_CACHE_KEY]);
    const value = cached.get(RESERVE_SYNC_RELIABILITY_ROLLUP_CACHE_KEY)?.value;
    const stored = value ? parseReliabilityRollupCache(value) : null;
    if (stored?.windowSec === windowSec && stored.computedAt <= now
      && (!memo || stored.computedAt > memo.computedAt)) {
      memo = stored;
      reliabilityRollups.set(windowSec, memo);
    }
  } catch { /* A failed cache read cannot invalidate the retained observation. */ }
  if (!memo) throw new Error("Reserve sync reliability rollup unavailable");
  return memo;
}

/** Best-effort event tail; the durable marker admits at most one refresh/hour. */
export async function refreshReserveSyncReliabilityRollup(
  db: D1Database,
  deadlineMs: number,
  signal?: AbortSignal,
  now = Math.floor(Date.now() / 1000),
  windowSec = LIVE_RESERVE_HISTORY_RETENTION_SEC,
): Promise<ReliabilityRollupCachePayload | null> {
  // Leave five seconds for the ~1s scan, retried write and caller settlement.
  const minimumRemainingMs = D1_RESOURCE_WINDOW_MS + 5_000;
  let reason = "deadline-insufficient";
  let payload: ReliabilityRollupCachePayload | null = null;
  let error: unknown;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (signal?.aborted || deadlineMs - Date.now() < minimumRemainingMs) return null;
    const controller = new AbortController();
    deadlineTimer = setTimeout(() => controller.abort(), deadlineMs - Date.now());
    const refreshSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    reason = "marker-claim-failed";
    const claim = await runWithOverloadRetry(() => db.prepare(
      `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE cache.updated_at <= excluded.updated_at - ?`,
    ).bind(RELIABILITY_REFRESH_ATTEMPT_KEY, String(now), now, RESERVE_SYNC_RELIABILITY_ROLLUP_MAX_AGE_SEC).run(), 3, refreshSignal);
    reason = "refresh-interval-not-elapsed";
    if (claim.meta.changes !== 1) return null;
    reason = "deadline-insufficient";
    if (deadlineMs - Date.now() < minimumRemainingMs) return null;
    // Finalization/pruning/sealing can fill D1's rolling resource window.
    await sleepWithSignal(D1_RESOURCE_WINDOW_MS, refreshSignal);
    if (deadlineMs - Date.now() < 5_000) return null;
    reason = "scan-failed";
    payload = await scanReliabilityRollup(db, now, windowSec, refreshSignal);
    reliabilityRollups.set(windowSec, payload);
    reason = "memo-write-failed";
    await setCache(db, RESERVE_SYNC_RELIABILITY_ROLLUP_CACHE_KEY, JSON.stringify(payload), refreshSignal);
    reason = "refreshed";
    return payload;
  } catch (caught) {
    error = caught;
    return payload;
  } finally {
    clearTimeout(deadlineTimer);
    logWorkerEvent({
      scope: "lib",
      level: error ? "warn" : "info",
      event: "reserve_sync_reliability_rollup_refresh",
      message: "Reserve sync reliability rollup refresh outcome",
      error,
      metadata: { reason, computedAt: payload?.computedAt ?? null },
    });
  }
}

/** Each non-success gets one cause. Transport takes precedence over stale and financial evidence
 * when several warnings co-occur. Rates use all attempts, like successRate. */
async function scanReliabilityRollup(
  db: D1Database,
  now: number,
  windowSec: number,
  signal: AbortSignal,
): Promise<ReliabilityRollupCachePayload> {
  const cutoff = now - windowSec;
  const result = await runWithOverloadRetry(() => db
    .prepare(
      // Each warning member mirrors parseWarningsStrict(): a member that
      // decoder would reject (JS trim() whitespace included) is malformed and
      // disqualifies the attempt, and a missing `effect` defaults to `info` for
      // info severity, otherwise `degraded`. Code/effect vocabularies are bound
      // as JSON arrays (?2, ?3).
      `WITH attempts AS (
         SELECT id, adapter_key, status, warnings, warning_count,
                CASE WHEN status <> 'ok' AND json_valid(metadata) THEN json_extract(metadata, '$.failureCategory') END AS category,
                lower(last_error) AS error_text
           FROM reserve_sync_attempt_history
          WHERE attempted_at >= ?1
       ),
       members AS (
         SELECT a.id,
                w.type AS member_type,
                json_type(a.warnings, w.fullkey || '.code') AS code_type,
                trim(json_extract(a.warnings, w.fullkey || '.code'), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) AS code_trimmed,
                json_extract(a.warnings, w.fullkey || '.code') AS code,
                json_type(a.warnings, w.fullkey || '.message') AS message_type,
                trim(json_extract(a.warnings, w.fullkey || '.message'), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) AS message_trimmed,
                json_type(a.warnings, w.fullkey || '.severity') AS severity_type,
                json_extract(a.warnings, w.fullkey || '.severity') AS severity,
                json_type(a.warnings, w.fullkey || '.effect') AS effect_type,
                json_extract(a.warnings, w.fullkey || '.effect') AS effect
           FROM attempts a,
                json_each(CASE WHEN a.status <> 'ok' AND json_valid(a.warnings) THEN a.warnings END) w
       ),
       classified AS (
         SELECT id, code, effect,
                (member_type <> 'object'
                  OR COALESCE(code_type <> 'text' OR code_trimmed = '', 1)
                  OR COALESCE(message_type <> 'text' OR message_trimmed = '', 1)
                  OR (severity_type IS NOT NULL AND COALESCE(severity NOT IN ('info', 'warning'), 1))
                  OR (effect_type IS NOT NULL AND COALESCE(effect NOT IN (SELECT value FROM json_each(?3)), 1))) AS malformed,
                (CASE WHEN effect_type IS NOT NULL THEN effect
                      WHEN severity = 'info' THEN 'info' ELSE 'degraded' END) = 'degraded' AS degrading,
                COALESCE(code IN (SELECT value FROM json_each(?2)), 0) AS structural
           FROM members
       ),
       verdicts AS (
         SELECT id, COUNT(*) AS warning_total,
                MAX(malformed) AS malformed,
                MAX(effect IS 'fatal' OR (degrading AND NOT structural)) AS disqualifying,
                MAX(degrading AND structural) AS structural,
                MAX(code LIKE '%rate-limit%' OR code LIKE '%cooldown%' OR code LIKE '%timeout%'
                    OR code LIKE '%fetch-failed' OR code LIKE '%geo-restricted%' OR code LIKE '%http-%' OR code LIKE '%network%'
                    OR code IN ('http', 'circuit-open')) AS transport,
                MAX(code LIKE '%stale%' OR code LIKE '%freshness%' OR code LIKE '%source-timestamp%') AS staleness,
                MAX(code LIKE '%undercollateralized%' OR code LIKE '%reconcil%' OR code LIKE '%mismatch%'
                    OR code LIKE '%unmapped%' OR code LIKE '%envelope%' OR code LIKE '%shortfall%'
                    OR code IN ('self-referential-reserve', 'unknown-exposure')) AS evidence
           FROM classified
          GROUP BY id
       ),
       outcomes AS MATERIALIZED (
         SELECT a.adapter_key, a.status,
                CASE
                  WHEN a.status = 'ok' THEN 'ok'
                  WHEN a.warning_count IS NOT COALESCE(v.warning_total, 0) OR v.malformed
                    OR (a.warnings IS NOT NULL AND (CASE WHEN json_valid(a.warnings) THEN json_type(a.warnings) END) IS NOT 'array') THEN 'other'
                  WHEN a.status = 'degraded' AND v.disqualifying = 0 AND v.structural THEN 'structural'
                  WHEN v.transport OR a.category IN ('upstream-http', 'http', 'network', 'fetch', 'timeout', 'adapter-timeout',
                    'rate-limit', 'rate-limited', 'cooldown', 'circuit-open', 'geo-restricted-egress')
                    OR a.error_text GLOB '*http[ /_-][45][0-9][0-9]*'
                    OR (COALESCE(a.category, 'unknown') = 'unknown' AND (a.error_text LIKE '%network%'
                      OR a.error_text LIKE '%timed out%' OR a.error_text LIKE '%timeout%' OR a.error_text LIKE '%rate limit%')) THEN 'transport'
                  WHEN v.staleness OR a.category IN ('source-stale', 'staleness')
                    OR a.error_text LIKE '%source-date-out-of-bounds%'
                    OR a.error_text LIKE '%x-stale%' THEN 'staleness'
                  WHEN v.evidence OR a.category IN ('schema-shape', 'corroboration-mismatch', 'parser-drift', 'parse-failure')
                    OR a.error_text LIKE '%reconcil%' OR a.error_text LIKE '%envelope%'
                    OR (a.category = 'validation' AND a.warning_count = 0) THEN 'evidence'
                  ELSE 'other'
                END AS outcome
           FROM attempts a LEFT JOIN verdicts v ON v.id = a.id
       )
       SELECT a.adapter_key,
              COUNT(*) AS attempts,
              SUM(outcome = 'ok') AS ok_count,
              SUM(status = 'degraded') AS degraded_count,
              SUM(outcome = 'structural') AS degraded_by_design_count,
              SUM(status = 'error') AS error_count,
              SUM(status = 'skipped') AS skipped_count,
              SUM(outcome = 'transport') AS transport_count,
              SUM(outcome = 'evidence') AS evidence_count,
              SUM(outcome = 'staleness') AS staleness_count,
              SUM(outcome = 'other') AS other_count
         FROM outcomes a
        GROUP BY a.adapter_key
        ORDER BY attempts DESC, a.adapter_key ASC`,
    )
    .bind(
      cutoff,
      JSON.stringify(LIVE_RESERVE_STRUCTURAL_DEGRADED_WARNING_CODES),
      JSON.stringify(LIVE_RESERVE_WARNING_EFFECT_VALUES),
    )
    .all<ReliabilityRow>(), 3, signal);
  const rows = (result.results ?? []).map((row) => {
    const attempts = row.attempts;
    const share = (count: number) => ({ count, rate: attempts > 0 ? count / attempts : null });
    return {
      adapterKey: row.adapter_key,
      attempts,
      ok: row.ok_count,
      degraded: row.degraded_count,
      degradedByDesign: row.degraded_by_design_count,
      error: row.error_count,
      skipped: row.skipped_count,
      failureBreakdown: {
        transport: share(row.transport_count), evidence: share(row.evidence_count),
        staleness: share(row.staleness_count), other: share(row.other_count),
      },
      successRate: attempts > 0 ? (row.ok_count + row.degraded_by_design_count) / attempts : null,
    };
  });
  return { computedAt: now, windowSec, rows };
}
