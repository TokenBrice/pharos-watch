import type { DigestInputData } from "@shared/types/digest";

type YieldAnomaly = NonNullable<DigestInputData["yieldAnomalies"]>[number];
type YieldSize = Pick<YieldAnomaly, "mcapUsd" | "sourceTvlUsd">;

/** Dollars that earn the rate: the venue's own TVL, never more than the coin's market cap. Null when no TVL was read. */
export function yieldExposureUsd({ mcapUsd, sourceTvlUsd }: YieldSize): number | null {
  return sourceTvlUsd == null ? null : Math.min(mcapUsd, sourceTvlUsd);
}

/** Descending sort key that puts an unavailable exposure after every measured one, zero included. */
export function yieldExposureRank(anomaly: YieldSize, weight = 1): number {
  const exposureUsd = yieldExposureUsd(anomaly);
  return exposureUsd == null ? -1 : exposureUsd * weight;
}

/** Zero is the unranked floor for an unavailable exposure; every measured warning scores at least 5. */
export function yieldImpactScore(anomaly: YieldAnomaly): number {
  const exposureUsd = yieldExposureUsd(anomaly);
  if (exposureUsd == null) return 0;
  return (exposureUsd / 1_000_000_000)
    * Math.max(1, Math.abs(anomaly.currentApy - anomaly.apy30d))
    + anomaly.warnings.length * 5;
}
