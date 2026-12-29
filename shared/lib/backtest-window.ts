import { isDewsAlertBand, isThreatBand } from "./classification/risk";
import { DAY_SECONDS } from "./time-constants";
import { DEWS_CLOCKED_HISTORY_START_SEC, DEWS_DAILY_SUMMARY_START_SEC, DEWS_HISTORY_START_SEC } from "./backtest-anchors";

/** One `stress_signal_history` row. An absent or NULL clock or 0331 summary column is unknown. */
export interface BacktestDailyRow {
  snapshot_date: number;
  score: number | null;
  band: string | null;
  observed_at: number | null;
  max_score?: number | null;
  max_band?: string | null;
  max_observed_at?: number | null;
  first_alert_at?: number | null;
  first_alert_band?: string | null;
  sample_count?: number | null;
  /** `BACKTEST_DAY_RUNS_SQL`; absent on a row from before 0331. */
  day_runs?: number | null;
}

/**
 * Published DEWS runs of a row's day, for a read `FROM stress_signal_history AS history`. NULL
 * when the day has no 0331 ledger. The published clocks are the base, because an older Worker
 * publishes without a ledger row. The ledger adds the runs that share a clock with another run.
 */
export const BACKTEST_DAY_RUNS_SQL = `(
    SELECT NULLIF(COUNT(*), 0) - COUNT(DISTINCT folded.generation_at)
      FROM stress_signal_history_generations AS folded WHERE folded.snapshot_date = history.snapshot_date
  ) + (
    SELECT COUNT(*) FROM surface_publication_generations AS published
     WHERE published.surface = 'dews' AND published.state = 'published'
       AND published.started_at >= history.snapshot_date AND published.started_at < history.snapshot_date + 86400
  )`;

/**
 * `strict` scores only readings with a recorded clock. `prior-day-bounded` also
 * admits pre-0325 rows on full days before the onset. Every repository writer of
 * that era (9bfe79160 to 1c3e387ad) dated a row from the wall clock at write time,
 * after its generation was computed, so the reading happened before that UTC day
 * ended. It has no proven lower bound, so only a minimum lead time follows. Its
 * results are diagnostics and never join strict metrics.
 */
export type BacktestClockMode = "strict" | "prior-day-bounded";

export interface BacktestWindowEvaluation {
  availability: "available" | "partial" | "unavailable";
  reasons: string[];
  observedDays: number;
  expectedDays: number;
}

export interface BacktestWindowResult {
  evaluation: BacktestWindowEvaluation;
  /** First known alert of each scored day, oldest first. */
  alerts: { at: number; band: string }[];
  /** Highest score over the prior full days; null unless each one recorded its peak. */
  priorDayPeakScore: number | null;
  /** Days admitted on their date bound alone; always zero in strict mode. */
  boundedDays: number;
}

/** A reading counts only with a recognized band and a clock inside its row's own UTC day. */
function readClocked(row: BacktestDailyRow, at?: number | null, band?: string | null): { at: number; band: string }[] {
  return at != null && at >= row.snapshot_date && at < row.snapshot_date + DAY_SECONDS && band != null && isThreatBand(band)
    ? [{ at, band }]
    : [];
}

/** A summary without at least one folded sample is unknown. */
function hasDailySummary(row: BacktestDailyRow): boolean {
  return Number.isInteger(row.sample_count) && row.sample_count! > 0;
}

function readClockedReadings(row: BacktestDailyRow): { at: number; band: string }[] {
  return [
    ...readClocked(row, row.observed_at, row.band),
    ...(hasDailySummary(row) ? readClocked(row, row.first_alert_at, row.first_alert_band) : []),
    // A peak whose score is not valid evidence proves neither coverage nor an alert.
    ...(readPeakScore(row) != null ? readClocked(row, row.max_observed_at, row.max_band) : []),
  ];
}

/** The seal's clock says nothing about the peak, so the peak needs valid evidence of its own. */
function readPeakScore(row: BacktestDailyRow): number | null {
  return hasDailySummary(row) && row.max_score != null && row.max_score >= 0 && row.max_score <= 100
    && readClocked(row, row.max_observed_at, row.max_band).length > 0 ? row.max_score : null;
}

/** The coin missed at least one published run of the day, or its summary cannot prove otherwise. */
function isPartlyObserved(row: BacktestDailyRow): boolean {
  if (row.sample_count == null) return row.day_runs != null || row.snapshot_date >= DEWS_DAILY_SUMMARY_START_SEC;
  return row.day_runs == null || row.sample_count < row.day_runs;
}

/**
 * Score the UTC days of `[windowStart, windowEnd]`. Every full day before the
 * cutoff's own day is required. The cutoff day is still open at the cutoff: it is
 * scored only on readings up to the cutoff and never counts as a gap. A partly
 * observed day keeps its known alerts, but the window is then not complete.
 */
export function evaluateBacktestWindow(
  rows: readonly BacktestDailyRow[],
  windowStart: number,
  windowEnd: number,
  clockMode: BacktestClockMode = "strict",
): BacktestWindowResult {
  const firstDay = Math.ceil(windowStart / DAY_SECONDS) * DAY_SECONDS;
  const cutoffDay = Math.floor(windowEnd / DAY_SECONDS) * DAY_SECONDS;
  const expectedDays = Math.max(0, (cutoffDay - firstDay) / DAY_SECONDS);
  const bounded = clockMode === "prior-day-bounded";
  const scoped = rows.filter((row) =>
    row.snapshot_date >= firstDay && (bounded ? row.snapshot_date < cutoffDay : row.snapshot_date <= cutoffDay));

  const wellFormedDays = new Set<number>();
  const observedDays = new Set<number>();
  const alerts = new Map<number, { at: number; band: string }>();
  const peaks = new Map<number, number>();
  const gaps = new Set<string>();
  let boundedDays = 0;
  for (const row of scoped) {
    const day = row.snapshot_date;
    if (day % DAY_SECONDS !== 0 || row.band == null || !isThreatBand(row.band)) continue;
    if (row.score != null && !(row.score >= 0 && row.score <= 100)) continue;
    if (day < cutoffDay) wellFormedDays.add(day);
    let readings = readClockedReadings(row).filter((reading) => reading.at <= windowEnd);
    if (readings.length === 0 && bounded && row.observed_at == null
      && day >= DEWS_HISTORY_START_SEC && day < DEWS_CLOCKED_HISTORY_START_SEC) {
      readings = [{ at: day + DAY_SECONDS, band: row.band }];
      boundedDays++;
    }
    if (readings.length === 0) {
      if (day < cutoffDay) gaps.add(row.observed_at == null ? "observation-clock-unavailable" : "observation-clock-outside-day");
      continue;
    }
    observedDays.add(day);
    if (day < cutoffDay && isPartlyObserved(row)) gaps.add("partly-observed-day");
    for (const reading of readings) {
      const first = alerts.get(day);
      if (isDewsAlertBand(reading.band) && (!first || reading.at < first.at)) alerts.set(day, reading);
    }
    const peak = readPeakScore(row);
    if (day < cutoffDay && peak != null) peaks.set(day, peak);
  }

  const complete = expectedDays > 0 && !gaps.has("partly-observed-day")
    && [...observedDays].filter((day) => day < cutoffDay).length === expectedDays;
  if (wellFormedDays.size < expectedDays) gaps.add("incomplete-daily-history");
  return {
    evaluation: {
      availability: complete ? "available" : observedDays.size > 0 ? "partial" : "unavailable",
      reasons: complete ? [] : scoped.length === 0 ? ["history-unavailable"] : [...gaps],
      observedDays: observedDays.size,
      expectedDays,
    },
    alerts: [...alerts.values()].sort((left, right) => left.at - right.at),
    priorDayPeakScore: complete && peaks.size === expectedDays ? Math.max(...peaks.values()) : null,
    boundedDays,
  };
}
