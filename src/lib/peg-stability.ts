import type { DepegEvent } from "@shared/types/peg";
import { formatTrackingSpanSeconds } from "@shared/lib/format";
import { computePegScore } from "@shared/lib/peg-score";
import { DAY_SECONDS } from "@/lib/constants";
import { WEEK_SECONDS } from "@shared/lib/time-constants";
import { classifyDepegClosure, isDepegRecovery, type DepegClosureClassification } from "@shared/lib/depeg-closure";
import { isScoredPegEvent } from "@shared/lib/peg-utils";
import { hasUnverifiedAnalyticRecovery } from "./depeg-event-display";

interface PegStabilityMetrics {
  /** Record-derived peg occupancy estimate (0–100), not proof of continuous observation */
  pegPct: number | null;
  /** Human-readable tracking span (e.g. "3y 8m") */
  trackingSpan: string;
  /** Whether tracking history is < 7 days */
  limited: boolean;
  eventCount: number;
  /** Worst (most extreme) peak deviation in bps, signed */
  worstDeviationBps: number | null;
  /** Days since the latest recorded recovery, not a continuously observed at-peg streak */
  currentStreakDays: number | null;
  /** Latest terminal boundary, including non-recovery tracking closures */
  latestClosure: DepegClosureClassification | null;
  depeggedNow: boolean;
}

export interface ComputePegStabilityOptions {
  pegCurrency?: string;
  /** Admitted live primary deviation (bps) for blind-open corroboration, matching API PegScore. */
  liveDeviationBps?: number | null;
  /** Optional API-computed pegPct override so detail history stays aligned with `/api/peg-summary`. */
  pegPctOverride?: number | null;
}

/**
 * Compute peg stability metrics from depeg events and tracking history.
 *
 * @param events       Depeg events for this stablecoin
 * @param earliestDate Producer history observation boundary, not a display/chart window
 * @param now          Current time in seconds (defaults to Date.now()/1000)
 * @param options      Optional live-quote context / API pegPct alignment
 */
export function computePegStability(
  events: DepegEvent[],
  earliestDate: number | null,
  now?: number,
  options?: ComputePegStabilityOptions,
): PegStabilityMetrics | null {
  const nowSec = now ?? Math.floor(Date.now() / 1000);

  // Producer coverage can be scoring-window bounded; every loaded incident is
  // nevertheless observed history. Include the oldest incident, never a chart seed.
  const earliestSec = events.reduce(
    (earliest, event) => Math.min(earliest, event.startedAt),
    earliestDate != null ? Math.floor(earliestDate) : Infinity,
  );

  if (!Number.isFinite(earliestSec)) return null;

  const historySpanSec = nowSec - earliestSec;
  if (historySpanSec <= 0) return null;

  // Shared peg-score logic is the single source for pegPct, eventCount, worst deviation, and active-depeg state.
  const pegMetrics = computePegScore(
    events,
    earliestSec,
    nowSec,
    options?.pegCurrency,
    options?.liveDeviationBps,
  );
  const limited = historySpanSec < WEEK_SECONDS;

  // Inspect the latest terminal boundary before considering recovery; never skip
  // a tracking closure and resurrect an older recovered episode. Reviewed
  // disputes are not counted evidence, matching computePegScore's exclusion.
  const depeggedNow = pegMetrics.activeDepeg;
  let latestClosed: DepegEvent | null = null;
  for (const event of events) {
    if (!isScoredPegEvent(event)) continue;
    if (event.endedAt == null || event.endedAt > nowSec) continue;
    if (latestClosed == null || event.endedAt >= latestClosed.endedAt!) {
      latestClosed = event;
    }
  }
  const latestClosure = latestClosed == null ? null :
    hasUnverifiedAnalyticRecovery(latestClosed) ? "unknown_closed" : classifyDepegClosure(latestClosed);
  const recovered = isDepegRecovery(latestClosure);
  const currentStreakDays = !depeggedNow && recovered && latestClosed
    ? Math.floor((nowSec - (latestClosed.analyticRecoveryAt ?? latestClosed.endedAt!)) / DAY_SECONDS)
    : null;

  return {
    pegPct: options?.pegPctOverride !== undefined ? options.pegPctOverride : pegMetrics.pegPct,
    trackingSpan: formatTrackingSpanSeconds(historySpanSec),
    limited,
    eventCount: pegMetrics.eventCount,
    worstDeviationBps: pegMetrics.worstDeviationBps,
    currentStreakDays,
    latestClosure,
    depeggedNow,
  };
}
