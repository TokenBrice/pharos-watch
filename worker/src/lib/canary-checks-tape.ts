import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "@shared/lib/status-thresholds";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { ZEPHYR_MAX_FUTURE_SKEW_SEC } from "./yield-source-adapters/zephyr";
import { throwIfAborted } from "./abort";
import { getCaches } from "./db-cache";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { parseProjectorWatermark, tapeProjectorCursorKey } from "./tape-event-store";
import { degradedResult, failedResult, okResult, skippedResult, unavailableResult } from "./canary-check-results";

/**
 * Per-class tape liveness. A projector that returns without throwing but emits
 * zero events looks like a quiet market; for snapshot-backed classes the
 * watermark still advances every run, so a cursor that lags a moving source
 * clock proves the class stopped projecting (an unknown band label, a broken
 * join, or a skipped registry entry).
 */
const TAPE_LAG_BUDGET_MULTIPLIER = 3;

interface TapeClassSource {
  eventClass: string;
  sourceMaxAgeSec: number;
}

const TAPE_CLASS_SOURCES: readonly TapeClassSource[] = [
  {
    eventClass: "psi.band_changed",
    sourceMaxAgeSec: CRON_INTERVALS["stability-index"] * 2,
  },
  {
    eventClass: "dews.escalated",
    sourceMaxAgeSec: CRON_INTERVALS["compute-dews"] * 2,
  },
  {
    eventClass: "dews.deescalated",
    sourceMaxAgeSec: CRON_INTERVALS["compute-dews"] * 2,
  },
  {
    eventClass: "score.upgraded",
    sourceMaxAgeSec: CRON_INTERVALS["snapshot-safety-grade-history"] * 2,
  },
  {
    eventClass: "score.downgraded",
    sourceMaxAgeSec: CRON_INTERVALS["snapshot-safety-grade-history"] * 2,
  },
  {
    eventClass: "yield.warning_emitted",
    sourceMaxAgeSec: CRON_INTERVALS["sync-yield-data"] * 2,
  },
  {
    eventClass: "yield.pys_dropped",
    sourceMaxAgeSec: CRON_INTERVALS["sync-yield-data"] * 2,
  },
] as const;

// Match SAFETY_SCORE_HISTORY_TAPE_SOURCE_SQL when selecting legacy rows.
const UNMIRRORED_SCORE_ROW_SQL = `legacy.prev_grade IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM safety_score_history_v2 v2
   WHERE v2.stablecoin_id = legacy.stablecoin_id AND v2.legacy_recorded_at = legacy.recorded_at
)`;

const DEWS_PUBLICATION_JOIN = `JOIN surface_publication_generations publication
        ON publication.surface = 'dews'
       AND publication.generation_id = 'dews:' || CAST(stress_signals.computed_at AS TEXT)
       AND publication.state = 'published'`;

// Methodology baselines share the snapshot day and never advance the cursor.
const SOURCE_CLOCK_SQL = `SELECT /* pharos:canary:tape-class-liveness */
  (SELECT MAX(stored_at) FROM stability_index_samples) AS psi_at,
  (SELECT MAX(computed_at) FROM stress_signals ${DEWS_PUBLICATION_JOIN}) AS dews_at,
  (SELECT MAX(legacy.recorded_at) FROM safety_grade_history legacy
    WHERE ${UNMIRRORED_SCORE_ROW_SQL}) AS score_legacy_at,
  (SELECT MAX(recorded_at)
     FROM safety_score_history_v2
    WHERE transition_kind = 'organic-grade-change'
      AND prev_grade IS NOT NULL) AS score_v2_at,
  (SELECT MAX(recorded_at) FROM yield_history WHERE is_best = 1) AS yield_history_at,
  (SELECT MAX(created_at) FROM yield_source_decisions) AS yield_decisions_at`;

function oldestUnprojectedScoreSql(cursorParameter: string): string {
  // Legacy-only rows have a UTC day bucket but no write clock. Give the entire
  // recorded day before starting the lag timer, and prefer V2 for mirrored rows.
  return `SELECT MIN(clock) FROM (
    SELECT MIN(legacy.recorded_at) - MIN(legacy.recorded_at) % ${DAY_SECONDS} + ${DAY_SECONDS} AS clock
      FROM safety_grade_history legacy
     WHERE legacy.recorded_at > ${cursorParameter} AND ${UNMIRRORED_SCORE_ROW_SQL}
    UNION ALL
    SELECT MIN(created_at) AS clock FROM safety_score_history_v2
      WHERE transition_kind = 'organic-grade-change' AND prev_grade IS NOT NULL AND recorded_at > ${cursorParameter}
  )`;
}

const UNPROJECTED_CLOCK_SQL = `SELECT /* pharos:canary:tape-oldest-unprojected */
  (SELECT MIN(stored_at) FROM stability_index_samples WHERE stored_at > ?1) AS "psi.band_changed",
  (SELECT MIN(computed_at) FROM stress_signals ${DEWS_PUBLICATION_JOIN} WHERE computed_at > ?2) AS "dews.escalated",
  (SELECT MIN(computed_at) FROM stress_signals ${DEWS_PUBLICATION_JOIN} WHERE computed_at > ?3) AS "dews.deescalated",
  (${oldestUnprojectedScoreSql("?4")}) AS "score.upgraded",
  (${oldestUnprojectedScoreSql("?5")}) AS "score.downgraded",
  (SELECT MIN(recorded_at) FROM yield_history WHERE is_best = 1 AND recorded_at > ?6) AS "yield.warning_emitted",
  (SELECT MIN(created_at) FROM yield_source_decisions WHERE created_at > ?7) AS "yield.pys_dropped"`;

interface TapeSourceClocksRow {
  psi_at: number | null;
  dews_at: number | null;
  score_legacy_at: number | null;
  score_v2_at: number | null;
  yield_history_at: number | null;
  yield_decisions_at: number | null;
}

function maxClock(left: number | null, right: number | null): number | null {
  if (left == null) return right;
  if (right == null) return left;
  return Math.max(left, right);
}

function sourceClockFor(eventClass: string, row: TapeSourceClocksRow): number | null {
  switch (eventClass) {
    case "psi.band_changed": return row.psi_at;
    case "dews.escalated":
    case "dews.deescalated": return row.dews_at;
    case "score.upgraded":
    case "score.downgraded": return maxClock(row.score_legacy_at, row.score_v2_at);
    case "yield.warning_emitted": return row.yield_history_at;
    case "yield.pys_dropped": return row.yield_decisions_at;
    default: return null;
  }
}

export async function checkTapeClassLiveness(
  db: D1Database,
  observedAt: number,
  _context: unknown,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  try {
    const clockRow = await runWithOverloadRetry(() =>
      db.prepare(SOURCE_CLOCK_SQL).first<TapeSourceClocksRow>(),
    );
    if (!clockRow) return unavailableResult(new Error("tape source clocks unavailable"));

    const cursorRows = await getCaches(
      db,
      TAPE_CLASS_SOURCES.map((source) => tapeProjectorCursorKey(source.eventClass)),
    );
    const cursorReadAt = Math.floor(Date.now() / 1000);
    const allowedFutureSkewSec = ZEPHYR_MAX_FUTURE_SKEW_SEC + STATUS_ALLOWED_FUTURE_SKEW_SEC;
    const lagBudgetSec = CRON_INTERVALS["project-tape"] * TAPE_LAG_BUDGET_MULTIPLIER;
    const sourceStates = TAPE_CLASS_SOURCES.map((source) => {
      const sourceMax = sourceClockFor(source.eventClass, clockRow);
      const cursor = parseProjectorWatermark(
        cursorRows.get(tapeProjectorCursorKey(source.eventClass))?.value,
      );
      const sourceAgeSec = sourceMax == null ? null : Math.max(0, observedAt - sourceMax);
      const evaluated = sourceMax != null
        && sourceMax > 0
        && sourceAgeSec != null
        && sourceAgeSec <= source.sourceMaxAgeSec;
      const lagSec = sourceMax == null ? null : Math.max(0, sourceMax - cursor);
      return {
        eventClass: source.eventClass,
        cursor,
        sourceMax,
        lagSec,
        sourceAgeSec,
        lagBudgetSec,
        evaluated,
      };
    });
    const needsUnprojectedClock = sourceStates.some((entry) =>
      entry.evaluated && entry.sourceMax != null && entry.cursor < entry.sourceMax,
    );
    const unprojectedClocks = needsUnprojectedClock
      ? await runWithOverloadRetry(() =>
        db.prepare(UNPROJECTED_CLOCK_SQL)
          .bind(...sourceStates.map((entry) => entry.cursor))
          .first<Record<string, number | null>>(),
      )
      : null;
    const classes = sourceStates.map((entry) => {
      const behind = entry.lagSec != null && entry.lagSec > 0;
      const oldestUnprojectedAt = behind ? unprojectedClocks?.[entry.eventClass] ?? null : null;
      if (entry.evaluated && behind && oldestUnprojectedAt == null) {
        throw new Error(`tape unprojected source clock unavailable: ${entry.eventClass}`);
      }
      const waitingSec = !entry.evaluated ? null : behind
        ? oldestUnprojectedAt == null ? null : Math.max(0, observedAt - oldestUnprojectedAt)
        : entry.sourceMax == null ? null : 0;
      return {
        ...entry,
        oldestUnprojectedAt,
        waitingSec,
        reason: entry.evaluated
          ? entry.cursor > cursorReadAt + allowedFutureSkewSec ? "cursor-future"
            : waitingSec != null && waitingSec > lagBudgetSec ? "cursor-lag" : null
          : "source-stale-or-unavailable",
      };
    });
    const lagging = classes.filter((entry) => entry.evaluated && entry.reason === "cursor-lag");
    const evaluatedCount = classes.filter((entry) => entry.evaluated).length;
    const metadata = {
      cursorReadAt,
      allowedFutureSkewSec,
      lagBudgetSec,
      scoreLegacyWaitClock: "end-of-recorded-utc-day",
      evaluatedCount,
      classes,
    };
    if (classes.some((entry) => entry.reason === "cursor-future")) {
      return failedResult("cursor-future", metadata);
    }
    if (lagging.length > 0) {
      return degradedResult(
        `tape projector cursor lag exceeds ${lagBudgetSec}s: ` +
          lagging.map((entry) => `${entry.eventClass} (${entry.waitingSec}s waiting)`).join(", "),
        metadata,
      );
    }
    if (evaluatedCount === 0) {
      return skippedResult("tape-source-stale", metadata);
    }
    return okResult(metadata);
  } catch (error) {
    return unavailableResult(error);
  }
}
