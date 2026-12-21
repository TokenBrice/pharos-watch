import type { HomepageSnapshot } from "@shared/types/homepage";

type IncidentCounts = HomepageSnapshot["incidents"]["data"];

export function getIncidentSplit(counts: IncidentCounts) {
  const recent = counts?.recentActiveDepegCount;
  const longRunning = counts?.longRunningActiveDepegCount;
  if (recent == null || longRunning == null || recent + longRunning !== counts?.activeDepegCount) return null;
  return { recent, longRunning };
}

export function getNavDepegBadge(counts: IncidentCounts) {
  const split = getIncidentSplit(counts);
  if (!split) return { recentDepegCount: null, depegSrText: null, depegTitle: null };
  const { recent, longRunning } = split;
  const recentLabel = `${recent} recent ${recent === 1 ? "depeg" : "depegs"}`;
  const longRunningLabel = `${longRunning} long-running`;
  const noun = longRunning === 1 ? "depeg" : "depegs";
  if (recent > 0) {
    return {
      recentDepegCount: recent,
      depegSrText: longRunning ? `, ${recentLabel}, ${longRunningLabel}` : `, ${recentLabel}`,
      depegTitle: longRunning ? `${recent} recent · ${longRunningLabel} (>30d) active depegs` : `${recent} recent active ${recent === 1 ? "depeg" : "depegs"}`,
    };
  }
  return {
    recentDepegCount: recent,
    depegSrText: longRunning ? `, 0 recent, ${longRunningLabel} active ${noun}` : null,
    depegTitle: longRunning ? `0 recent · ${longRunningLabel} (>30d) active ${noun}` : null,
  };
}
