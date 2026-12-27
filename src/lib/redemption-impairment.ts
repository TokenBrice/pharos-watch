import type { RedemptionBackstopEntry } from "@shared/types/redemption";

export function isRedemptionImpaired(entry: RedemptionBackstopEntry | null | undefined): boolean {
  const status = entry?.routeStatus;
  return entry?.resolutionState === "impaired" || status === "degraded" || status === "paused"
    || status === "suspended" || status === "cohort-limited";
}
