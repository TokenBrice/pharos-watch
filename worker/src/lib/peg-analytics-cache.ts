import { logWorkerEvent, logWorkerEventArgs } from "./structured-log";
import { getCache, setCacheIfNewer, type CacheWriteResult } from "./db-cache";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { runFencedBestEffort } from "./db";
import { assessFreshnessTimestamp } from "./api-freshness-age";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import type { PegAnalyticsSnapshot } from "./peg-analytics";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { LastAdmittedDeviation } from "@shared/lib/peg-utils";
import { parseJson } from "./json-parse";
import {
  decodePegAnalyticsCacheRow,
  LastAdmittedDeviationsSchema,
  PEG_ANALYTICS_CACHE_KEY,
  PEG_ANALYTICS_CACHE_MAX_AGE_MS,
  type PegAnalyticsCacheLoadResult,
  type PegAnalyticsCachePayload,
} from "./peg-analytics-cache-decode";

export type {
  PegAnalyticsCacheLoadResult,
  PegAnalyticsCachePayload,
  PegAnalyticsOpenIncident,
} from "./peg-analytics-cache-decode";

export interface PegEventDayCounts {
  todayStartSec: number;
  today: number;
  yesterday: number;
}

/**
 * One authority for the "today"/"yesterday" UTC-day counters, shared by the
 * publish path and read-time re-bucketing.
 */
export function countPegEventDays(
  events: Iterable<{
    stablecoinId: string;
    startedAt: number;
    provenance?: { auditVerdict?: string | null } | null;
  }>,
  nowSec: number,
): PegEventDayCounts {
  const todayStartSec = bucketUnixSecondsToUtcDay(nowSec);
  const yesterdayStartSec = todayStartSec - DAY_SECONDS;
  let today = 0;
  let yesterday = 0;
  for (const event of events) {
    if (WORKER_TRACKED_META_BY_ID.get(event.stablecoinId)?.flags.navToken === true) continue;
    if (isDisputedAuditVerdict(event.provenance?.auditVerdict)) continue;
    if (event.startedAt >= todayStartSec) today += 1;
    else if (event.startedAt >= yesterdayStartSec) yesterday += 1;
  }
  return { todayStartSec, today, yesterday };
}

async function deleteInspectedPegAnalyticsCache(
  db: D1Database,
  row: { value: string; updatedAt: number },
): Promise<void> {
  await runWithOverloadRetry(() => runFencedBestEffort(
    db
      .prepare("DELETE FROM cache WHERE key = ? AND value = ? AND updated_at = ?")
      .bind(PEG_ANALYTICS_CACHE_KEY, row.value, row.updatedAt),
    "loser-is-noop",
  ));
}

async function writePegAnalyticsCache(
  db: D1Database,
  payload: PegAnalyticsCachePayload,
): Promise<CacheWriteResult> {
  const body = JSON.stringify(payload);
  const result = await setCacheIfNewer(db, PEG_ANALYTICS_CACHE_KEY, body, payload.computedAtSec);
  if (result.written || !result.skippedBecauseNewer) return result;
  // A row ahead of the writer clock would otherwise reject every later publish
  // until wall time catches up. The publish wins over a future-dated row.
  const existing = await getCache(db, PEG_ANALYTICS_CACHE_KEY);
  const existingTimestamp = existing
    ? assessFreshnessTimestamp(Math.floor(Date.now() / 1000), existing.updatedAt)
    : null;
  if (!existing || existingTimestamp?.reason !== "future-timestamp") return result;
  await deleteInspectedPegAnalyticsCache(db, existing);
  return setCacheIfNewer(db, PEG_ANALYTICS_CACHE_KEY, body, payload.computedAtSec);
}

/**
 * Publishes the request-hot aggregate at producer cadence: peg-summary and the
 * per-coin OG renderer would otherwise re-scan ~21K depeg_events rows per edge
 * miss to rebuild this exact snapshot.
 *
 * Read paths fall back to direct compute, so a failed publish degrades latency
 * and never correctness — it is reported, not thrown.
 */
export async function publishPegAnalyticsCache(
  db: D1Database,
  pegAnalytics: Pick<PegAnalyticsSnapshot, "nowSec" | "allEvents" | "pegDataById" | "openIncidents" | "openIncidentCandidates" | "lastAdmittedDeviations">,
): Promise<boolean> {
  const { today, yesterday } = countPegEventDays(pegAnalytics.allEvents ?? [], pegAnalytics.nowSec);
  try {
    const result = await writePegAnalyticsCache(db, {
      computedAtSec: pegAnalytics.nowSec,
      depegEventsToday: today,
      depegEventsYesterday: yesterday,
      pegData: [...pegAnalytics.pegDataById.values()],
      ...(pegAnalytics.openIncidents !== undefined ? { openIncidents: pegAnalytics.openIncidents } : {}),
      ...(pegAnalytics.openIncidentCandidates !== undefined && Object.keys(pegAnalytics.openIncidentCandidates).length > 0
        ? { openIncidentCandidates: pegAnalytics.openIncidentCandidates }
        : {}),
      ...(pegAnalytics.lastAdmittedDeviations !== undefined && { lastAdmittedDeviations: pegAnalytics.lastAdmittedDeviations }),
    });
    return result.written;
  } catch (error) {
    logWorkerEventArgs("lib", "warn",
      "[peg-analytics-cache] publish failed (read paths fall back to direct compute):",
      toErrorMessage(error),
    );
    return false;
  }
}

/**
 * Last admitted deviations of the previous publish, at any age: an outage outlives the cache budget.
 * An absent cache row or absent sidecar field holds nothing (`{}`); corrupt JSON or a malformed
 * sidecar fails closed by throwing so scoring never raises a score on lost state.
 * Only explicit cron publisher recovery (`allowCorruptRecovery: true`) quarantines a corrupt row
 * with a structured warning and returns `{}` so the next scheduled sync can overwrite it cleanly.
 */
export async function loadLastAdmittedDeviations(
  db: D1Database,
  { allowCorruptRecovery = false }: { allowCorruptRecovery?: boolean } = {},
): Promise<Record<string, LastAdmittedDeviation>> {
  const row = await runWithOverloadRetry(() => db
    .prepare(`SELECT /* pharos:peg-analytics:last-admitted-deviations */
        json_valid(value) AS valid_json,
        CASE WHEN json_valid(value) THEN json_type(value, '$.lastAdmittedDeviations') END AS held_type,
        CASE WHEN json_valid(value) THEN json_extract(value, '$.lastAdmittedDeviations') END AS held
      FROM cache WHERE key = ?`)
    .bind(PEG_ANALYTICS_CACHE_KEY)
    .first<{ valid_json: number | null; held_type: string | null; held: string | null }>());
  if (!row) return {};
  const handleCorrupt = (reason: string, message: string): Record<string, LastAdmittedDeviation> => {
    if (!allowCorruptRecovery) throw new Error(message);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "peg_analytics_corrupt_sidecar_quarantined",
      message,
      metadata: { key: PEG_ANALYTICS_CACHE_KEY, reason },
    });
    return {};
  };
  if (row.valid_json !== 1) {
    return handleCorrupt(
      "corrupt-row-json",
      "[peg-analytics-cache] Corrupt JSON in peg-analytics cache row while loading lastAdmittedDeviations",
    );
  }
  if (row.held_type == null) return {};
  if (row.held_type !== "object" || typeof row.held !== "string") {
    return handleCorrupt(
      "corrupt-sidecar-type",
      `[peg-analytics-cache] Corrupt lastAdmittedDeviations sidecar type: ${row.held_type}`,
    );
  }
  const decoded = parseJson(row.held, "peg-analytics:lastAdmittedDeviations");
  if (!decoded.ok) {
    return handleCorrupt(
      "corrupt-sidecar-json",
      "[peg-analytics-cache] Failed to parse lastAdmittedDeviations sidecar JSON",
    );
  }
  const parsed = LastAdmittedDeviationsSchema.safeParse(decoded.value);
  if (!parsed.success) {
    return handleCorrupt(
      "invalid-sidecar-payload",
      `[peg-analytics-cache] Invalid lastAdmittedDeviations sidecar payload: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

export async function loadPegAnalyticsCache(
  db: D1Database,
  { maxAgeMs = PEG_ANALYTICS_CACHE_MAX_AGE_MS, requireCurrentUtcDay = false }: {
    maxAgeMs?: number;
    /** Reject day-scoped counters published on a previous UTC day. */
    requireCurrentUtcDay?: boolean;
  } = {},
): Promise<PegAnalyticsCacheLoadResult> {
  const row = await getCache(db, PEG_ANALYTICS_CACHE_KEY);
  const result = decodePegAnalyticsCacheRow(row, Date.now(), { maxAgeMs, requireCurrentUtcDay });
  if (row && result.kind === "miss" && result.reason === "future-timestamp") {
    // The row can never age out ahead of its own clock and would reject every
    // later publish; drop only the inspected row, preserving any replacement.
    await deleteInspectedPegAnalyticsCache(db, row);
  }
  return result;
}
