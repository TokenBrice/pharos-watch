import { getLatestSupplyPerimeterChange } from "@shared/lib/supply-perimeter-changes";
import { CORE_STABLECOIN_AGGREGATE_UNIVERSE } from "@shared/lib/stablecoins/aggregate-universe";
import type { DigestEventPeriod, DigestSafetyContext } from "@shared/types/digest";
import { isWatchdogCriticalDigestDegradedSource } from "../digest-input-quality";
import { rollupDigestInputs, type RollupSummary } from "../daily-digest/collectors-shared";
import {
  summarizeWeeklyBlacklistActivity,
  WEEKLY_BLACKLIST_QUERY_UNAVAILABLE,
  WEEKLY_BLACKLIST_UNPRICED,
  type WeeklyBlacklistActivity,
} from "./blacklist";
import type { DailyDigestSourceRow, WeeklyInputData, WeeklyParsedRow } from "./types";
import { parseDailyRows } from "./parse-daily-rows";
import { buildWeeklySpikeMetrics, collectWeeklyTopSignals, rankWeeklyRiskSignals } from "./rollup-signals";

function buildWeeklyWowDeltas(
  current: RollupSummary,
  priorParsed: WeeklyParsedRow[],
  priorPeriod: DigestEventPeriod | undefined,
): WeeklyInputData["weekOverWeekDeltas"] {
  if (priorParsed.length < 5) return null;
  const prior = rollupDigestInputs(priorParsed.map((d) => d.inputData), undefined, priorPeriod);
  return {
    mcap: {
      current: current.mcapEnd,
      prior: prior.mcapEnd,
      deltaPct: current.mcapEnd != null && prior.mcapEnd != null && prior.mcapEnd > 0
        ? ((current.mcapEnd - prior.mcapEnd) / prior.mcapEnd) * 100 : null,
    },
    psi: {
      current: current.psiMid,
      prior: prior.psiMid,
      delta: current.psiMid != null && prior.psiMid != null ? current.psiMid - prior.psiMid : null,
      ...(current.psiMid == null || prior.psiMid == null ? { unavailableReason: "psi-observations-missing" } : {}),
    },
    psiDominantBand: { current: current.psiDominantBand, prior: prior.psiDominantBand },
    activeDepegObservations: { current: current.activeDepegObs, prior: prior.activeDepegObs },
    uniqueDepegSignals: { current: current.uniqueDepegSignals, prior: prior.uniqueDepegSignals },
    gradeTransitions: { current: current.gradeTransitions, prior: prior.gradeTransitions },
    gauge: { current: current.gaugeMid, prior: prior.gaugeMid },
    dataCoverage: { currentDays: current.days, priorDays: prior.days, currentPsiDays: current.psiObservationDays, priorPsiDays: prior.psiObservationDays },
  };
}

export function buildWeeklyInputData(
  currentDailyRows: DailyDigestSourceRow[],
  priorDailyRows: DailyDigestSourceRow[] = [],
  safetyContext?: DigestSafetyContext,
  gradeTransitionPeriods?: WeeklyInputData["gradeTransitionPeriods"],
  eventPeriods?: WeeklyInputData["eventPeriods"],
  blacklist?: { current: WeeklyBlacklistActivity | null; prior: WeeklyBlacklistActivity | null },
): WeeklyInputData | null {
  const currentParsed = parseDailyRows(currentDailyRows, safetyContext, gradeTransitionPeriods?.current);
  const prior = parseDailyRows(priorDailyRows, safetyContext, gradeTransitionPeriods?.prior);
  const parsed = currentParsed.parsed;
  const priorParsed = prior.parsed;
  if (parsed.length < 5) return null;

  const psiScores = parsed.map((d) => d.inputData.stabilityIndex?.score).filter((s): s is number => s != null);
  const coreMarketInputs = parsed.filter((day) => day.inputData.aggregateUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE);
  const perimeterChangedAt = getLatestSupplyPerimeterChange(parsed[0].generatedAt, parsed[parsed.length - 1].generatedAt);
  const marketInputs = (coreMarketInputs.length > 0 ? coreMarketInputs : parsed)
    .filter((day) => perimeterChangedAt == null || day.generatedAt >= perimeterChangedAt);
  const marketCoverageComplete = marketInputs.every((day) =>
    day.inputData.supplyCoverage?.complete === true && Number.isFinite(day.inputData.totalMcapUsd));
  const mcaps = marketCoverageComplete ? marketInputs.map((day) => day.inputData.totalMcapUsd) : [];
  // A weekly change needs two comparable observations; one complete day has no
  // comparison pair and is not a flat week.
  const mcapRangeAvailable = marketCoverageComplete && mcaps.length >= 2;
  const gauges = parsed.map((d) => d.inputData.mintBurnFlows?.gaugeScore).filter((g): g is number => g != null);

  if (psiScores.length === 0) return null;

  const current = rollupDigestInputs(parsed.map((d) => d.inputData), undefined, gradeTransitionPeriods?.current);
  const dominantBand = current.psiDominantBand;

  const depegPeriod = eventPeriods?.current ?? {
    start: Math.floor(Date.parse(`${parsed[0].date}T00:00:00Z`) / 1_000),
    end: parsed[parsed.length - 1].generatedAt + 1,
  };
  const { allDepegObservations, rankedDepegSignals, ...topSignalsResult } = collectWeeklyTopSignals(parsed, depegPeriod);
  const {
    topDepegSignals,
    topSupplySignals,
    topDewsChanges,
    maxAlertPlusMcapUsd,
    totalDewsBandChanges,
    topPressureSignals,
    topGradeTransitions,
    topYieldAnomalies,
    topLiquidityShifts,
  } = topSignalsResult;

  const spikeMetrics = buildWeeklySpikeMetrics(parsed, allDepegObservations);

  const riskSignals = rankWeeklyRiskSignals({
    parsed,
    depegs: rankedDepegSignals,
    blacklist: blacklist?.current ?? null,
  });

  const weekOverWeekDeltas = buildWeeklyWowDeltas(current, priorParsed, gradeTransitionPeriods?.prior);
  if (weekOverWeekDeltas && getLatestSupplyPerimeterChange(priorParsed[priorParsed.length - 1].generatedAt, parsed[parsed.length - 1].generatedAt) != null) {
    weekOverWeekDeltas.mcap = { current: current.mcapEnd, prior: null, deltaPct: null };
  }
  // Forward-look accountability: publishing the hit rate creates pressure
  // toward falsifiable near-term triggers (the corpus ran at ~4% hits).
  // Each settled evaluation counts once per source edition; a still-open
  // trigger counts as pending only from the latest edition, not once per day.
  const outcomeCounts = { hit: 0, missed: 0, pending: 0, expired: 0, unavailable: 0 };
  const latest = parsed[parsed.length - 1];
  const seenOutcomes = new Set<string>();
  for (const day of parsed) {
    for (const outcome of day.inputData.forwardLookOutcomes ?? []) {
      const key = `${outcome.triggerId}|${outcome.sourceDate ?? day.date}`;
      if (!(outcome.status in outcomeCounts) || seenOutcomes.has(key)) continue;
      if (outcome.status === "pending" && day !== latest) continue;
      seenOutcomes.add(key);
      outcomeCounts[outcome.status] += 1;
    }
  }
  const forwardLookScoreboard =
    outcomeCounts.hit + outcomeCounts.missed + outcomeCounts.pending + outcomeCounts.expired + outcomeCounts.unavailable > 0
      ? outcomeCounts
      : null;
  // Only current-window reads can support a "this week" claim; prior-window
  // degradation stays in the persisted union as provenance of the comparison.
  const degradedSourcesThisWeek = [
    ...currentParsed.degradedSources,
    ...parsed.flatMap((day) => day.inputData.degradedSources ?? []),
    ...(blacklist?.current === null ? [WEEKLY_BLACKLIST_QUERY_UNAVAILABLE] : []),
    ...(blacklist?.current?.coverage.reason === "weekly-blacklist-coverage-query" ? [blacklist.current.coverage.reason] : []),
  ];
  const degradedSources = [
    ...degradedSourcesThisWeek,
    ...prior.degradedSources,
    ...priorParsed.flatMap((day) => day.inputData.degradedSources ?? []),
    ...(blacklist?.prior === null ? [WEEKLY_BLACKLIST_QUERY_UNAVAILABLE] : []),
    ...(blacklist?.prior?.coverage.reason === "weekly-blacklist-coverage-query" ? [blacklist.prior.coverage.reason] : []),
  ];
  const currentBlacklist = summarizeWeeklyBlacklistActivity(blacklist?.current);
  const blacklistCountReason = currentBlacklist
    ? currentBlacklist.coverage.reason
    : blacklist ? WEEKLY_BLACKLIST_QUERY_UNAVAILABLE : "weekly-blacklist-event-period-unavailable";
  const blacklistUsdReason = blacklistCountReason ??
    ((currentBlacklist?.unpricedEventCount ?? 0) > 0 ? WEEKLY_BLACKLIST_UNPRICED : null);

  return {
    weekStartDate: parsed[0].date,
    weekEndDate: parsed[parsed.length - 1].date,
    periodType: "trailing-daily-editions",
    ...(eventPeriods ? { eventPeriods } : {}),
    ...(gradeTransitionPeriods ? { gradeTransitionPeriods } : {}),
    ...(safetyContext ? { safetyContext } : {}),
    ...(degradedSources.length > 0 ? { degradedSources: [...new Set(degradedSources)] } : {}),
    ...(degradedSourcesThisWeek.length > 0
      ? { degradedSourcesThisWeek: [...new Set(degradedSourcesThisWeek)] }
      : {}),
    ...(degradedSourcesThisWeek.some(isWatchdogCriticalDigestDegradedSource)
      ? { criticalDegradedSourcesThisWeek: [...new Set(degradedSourcesThisWeek.filter(isWatchdogCriticalDigestDegradedSource))] }
      : {}),
    dailyDigests: parsed,
    psiRange: {
      min: Math.min(...psiScores),
      max: Math.max(...psiScores),
      start: parsed[0]?.inputData.stabilityIndex?.score ?? null,
      end: parsed[parsed.length - 1]?.inputData.stabilityIndex?.score ?? null,
      observationDays: current.psiObservationDays,
      dominantBand,
    },
    mcapRange: {
      start: mcapRangeAvailable ? mcaps[0] : null,
      end: mcapRangeAvailable ? mcaps[mcaps.length - 1] : null,
      netChange: mcapRangeAvailable ? mcaps[mcaps.length - 1] - mcaps[0] : null,
      pctChange: mcapRangeAvailable && mcaps[0] > 0
        ? ((mcaps[mcaps.length - 1] - mcaps[0]) / mcaps[0]) * 100
        : null,
      ...(!marketCoverageComplete
        ? { unavailableReason: "supply-coverage-incomplete" }
        : !mcapRangeAvailable ? { unavailableReason: "insufficient-market-observations" } : {}),
    },
    activeDepegObservationsThisWeek: current.activeDepegObs,
    uniqueDepegSignalsThisWeek: current.uniqueDepegSignals,
    totalBlacklistEventsThisWeek: blacklistCountReason == null ? currentBlacklist?.eventCount ?? null : null,
    totalBlacklistAmountUsd: blacklistUsdReason == null ? currentBlacklist?.knownAmountUsd ?? null : null,
    blacklistUnpricedEventCount: blacklistCountReason == null ? currentBlacklist?.unpricedEventCount ?? null : null,
    ...(blacklist ? { blacklistLedgerObservations: {
      current: currentBlacklist,
      prior: summarizeWeeklyBlacklistActivity(blacklist.prior),
    } } : {}),
    metricUnavailableReasons: {
      ...current.unavailableReasons,
      ...(blacklistCountReason == null ? {} : { blacklistEvents: [blacklistCountReason] }),
      ...(blacklistUsdReason == null ? {} : { blacklistUsd: [blacklistUsdReason] }),
    },
    gradeTransitionCount: current.gradeTransitions,
    gaugeRange: gauges.length >= 3 ? { min: Math.min(...gauges), max: Math.max(...gauges) } : null,
    spikeMetrics,
    weeklySignals: {
      riskLeaderboard: riskSignals.slice(0, 7),
      blockedLeads: riskSignals.filter((signal) => signal.suppressReason || signal.corroborated === false)
        .map(({ id, kind, symbols }) => ({ id, kind, symbols })),
      topDepegSignals,
      topSupplySignals,
      topDewsChanges,
      maxAlertPlusMcapUsd,
      totalDewsBandChanges,
      topPressureSignals,
      topBlacklistEvents: blacklist?.current?.topEvents ?? [],
      topGradeTransitions,
      topYieldAnomalies,
      topLiquidityShifts,
    },
    forwardLookScoreboard,
    weekOverWeekDeltas,
  };
}
