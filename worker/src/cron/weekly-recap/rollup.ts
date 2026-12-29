import { DigestGradeTransitionAccountingSchema, type DigestEventPeriod, type DigestInputData } from "@shared/types/digest";
import { CORE_STABLECOIN_AGGREGATE_UNIVERSE } from "@shared/lib/stablecoins/aggregate-universe";

/** Daily editions a full weekly rollup window is expected to observe. */
export const WEEKLY_ROLLUP_EXPECTED_DAYS = 7;

export interface RollupSummary {
  mcapEnd: number | null;
  psiMid: number | null;
  psiDominantBand: string | null;
  psiObservationDays: number;
  /**
   * Cross-day sums. Null below full coverage: a total labelled "this week"
   * must not be the sum of however many editions happened to be readable.
   */
  activeDepegObs: number | null;
  uniqueDepegSignals: number | null;
  unavailableReasons: Partial<Record<"mcapEnd" | "activeDepegObs" | "uniqueDepegSignals" | "blacklistEvents" | "blacklistUsd" | "gradeTransitions", string[]>>;
  gradeTransitions: number | null;
  gaugeMid: number | null;
  days: number;
  expectedDays: number;
}

/**
 * Roll up the per-day digest inputs the weekly recap consumes into the
 * scalar aggregates used for both the current-week summary block and the
 * week-over-week delta computation. Mirrors the fields previously produced
 * inline in `weekly-recap.ts` so prior- and current-week paths share one
 * implementation.
 */
export function rollupDigestInputs(
  inputs: DigestInputData[],
  expectedDays: number = WEEKLY_ROLLUP_EXPECTED_DAYS,
  gradeTransitionPeriod?: DigestEventPeriod,
): RollupSummary {
  const coreInputs = inputs.filter((input) => input.aggregateUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE);
  const aggregateInputs = coreInputs.length > 0 ? coreInputs : inputs;
  const psiScores = inputs.map((d) => d.stabilityIndex?.score).filter((s): s is number => s != null && Number.isFinite(s));
  const latestInput = aggregateInputs[aggregateInputs.length - 1];
  const mcapEnd = latestInput?.supplyCoverage?.complete === true && Number.isFinite(latestInput.totalMcapUsd)
    ? latestInput.totalMcapUsd
    : null;
  const psiBands = inputs.flatMap(({ stabilityIndex }) =>
    stabilityIndex?.band && Number.isFinite(stabilityIndex.score) ? [stabilityIndex.band] : []);
  const bandFreq = new Map<string, number>();
  for (const b of psiBands) bandFreq.set(b, (bandFreq.get(b) ?? 0) + 1);
  const psiDominantBand = psiBands.length >= 3
    ? [...bandFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null : null;
  const gauges = aggregateInputs.map((d) => d.mintBurnFlows?.gaugeScore).filter((g): g is number => g != null);
  const depegKeys = new Set<string>();
  for (const input of aggregateInputs) {
    for (const key of input.depegSignalKeys?.active ?? []) depegKeys.add(key);
    for (const key of input.depegSignalKeys?.resolved ?? []) depegKeys.add(key);
  }
  const complete = aggregateInputs.length >= expectedDays;
  const unavailableReasons: RollupSummary["unavailableReasons"] = {};
  const observed = (metric: keyof RollupSummary["unavailableReasons"], sourceKeys: string[], missing: (input: DigestInputData) => boolean = () => false): boolean => {
    const reasons = new Set<string>();
    if (!complete) reasons.add("daily-editions-incomplete");
    for (const input of aggregateInputs) {
      for (const source of input.degradedSources ?? []) {
        if (sourceKeys.some((key) => source === key || source.startsWith(`${key}:`))) reasons.add(source);
      }
      if (missing(input)) reasons.add(`${metric}-observation-missing`);
    }
    if (reasons.size > 0) unavailableReasons[metric] = [...reasons];
    return reasons.size === 0;
  };
  const activeObserved = observed("activeDepegObs", ["active-depegs-query"], (input) => input.activeDepegCount == null);
  const signalsObserved = observed(
    "uniqueDepegSignals",
    ["active-depegs-query", "resolved-depegs-query"],
    (input) => input.depegSignalKeys?.active == null || input.depegSignalKeys?.resolved == null,
  );
  const gradesObserved = observed("gradeTransitions", ["grade-transitions-query", "safety-canonical-snapshot"], (input) =>
    !DigestGradeTransitionAccountingSchema.safeParse(input.gradeTransitionAccounting).data?.complete &&
      !(input.degradedSources ?? []).some((source) => source.startsWith("safety-canonical-snapshot")));
  const gradeIds = new Set<string>();
  if (!gradeTransitionPeriod && gradesObserved) {
    unavailableReasons.gradeTransitions = [
      ...(unavailableReasons.gradeTransitions ?? []), "grade-transition-period-missing",
    ];
  } else if (gradesObserved && gradeTransitionPeriod) {
    for (const input of aggregateInputs) {
      const accounting = input.gradeTransitionAccounting;
      if (!accounting?.complete) continue;
      for (const entry of accounting.identities) {
        if (entry.recordedAt >= gradeTransitionPeriod.start && entry.recordedAt < gradeTransitionPeriod.end) {
          gradeIds.add(entry.historyId);
        }
      }
    }
    let coveredUntil = gradeTransitionPeriod.start;
    const windows = aggregateInputs.flatMap((input) =>
      input.gradeTransitionAccounting?.complete ? [input.gradeTransitionAccounting.window] : [])
      .sort((a, b) => a.start - b.start);
    for (const window of windows) {
      if (window.start > coveredUntil) break;
      coveredUntil = Math.max(coveredUntil, window.end);
    }
    if (coveredUntil < gradeTransitionPeriod.end) {
      unavailableReasons.gradeTransitions = ["grade-transition-period-coverage-incomplete"];
    }
  }
  if (mcapEnd == null) unavailableReasons.mcapEnd = ["supply-coverage-incomplete"];
  return {
    mcapEnd,
    psiMid: psiScores.length > 0 ? psiScores.reduce((s, v) => s + v, 0) / psiScores.length : null,
    psiDominantBand,
    psiObservationDays: psiScores.length,
    activeDepegObs: activeObserved ? aggregateInputs.reduce((sum, d) => sum + d.activeDepegCount!, 0) : null,
    uniqueDepegSignals: signalsObserved ? depegKeys.size : null,
    unavailableReasons,
    gradeTransitions: gradesObserved && gradeTransitionPeriod && !unavailableReasons.gradeTransitions ? gradeIds.size : null,
    gaugeMid: gauges.length >= 3 ? gauges.reduce((s, v) => s + v, 0) / gauges.length : null,
    days: aggregateInputs.length,
    expectedDays,
  };
}
