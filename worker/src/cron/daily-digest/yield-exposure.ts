import type { DigestInputData } from "@shared/types/digest";

type YieldAnomaly = NonNullable<DigestInputData["yieldAnomalies"]>[number];

/** Dollars that earn the rate: the venue's own TVL, never more than the coin's market cap. */
export function yieldExposureUsd(anomaly: Pick<YieldAnomaly, "mcapUsd" | "sourceTvlUsd">): number {
  return Math.min(anomaly.mcapUsd, anomaly.sourceTvlUsd ?? anomaly.mcapUsd);
}

export function yieldImpactScore(anomaly: YieldAnomaly): number {
  return (yieldExposureUsd(anomaly) / 1_000_000_000)
    * Math.max(1, Math.abs(anomaly.currentApy - anomaly.apy30d))
    + anomaly.warnings.length * 5;
}
