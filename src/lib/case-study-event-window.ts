import { DAY_MS } from "@/lib/constants";
import { STABLECOIN_HISTORY_QUERY_CONTRACTS } from "@shared/lib/api-query-history";

export const CASE_STUDY_CHART_MAX_DAYS =
  STABLECOIN_HISTORY_QUERY_CONTRACTS.supply.maxDays;

export function getCaseStudyChartDays(
  windows: readonly { readonly startISO: string }[],
  nowMs = Date.now(),
): number {
  const earliestStart = Math.min(
    ...windows.map((window) => Date.parse(window.startISO)).filter(Number.isFinite),
  );
  if (!Number.isFinite(earliestStart)) return 1;

  const daysThroughStart = Math.ceil((nowMs - earliestStart) / DAY_MS) + 1;
  return Math.min(
    CASE_STUDY_CHART_MAX_DAYS,
    Math.max(1, daysThroughStart),
  );
}
