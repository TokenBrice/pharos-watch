import type { DexLiquidityTableMap } from "@shared/types/dex-liquidity";
import type {
  RedemptionBackstopsResponse,
  RedemptionRouteFamily,
  RedemptionRouteStatus,
  RedemptionSettlementModel,
} from "@shared/types/redemption";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";
import { coverageFeature as redemptionCoverage } from "@/lib/coverage/redemption";
import type { PortfolioHolding } from "@/lib/portfolio-codec";

export interface HoldingExitYieldRow {
  coinId: string;
  amountUsd: number;
  weightPct: number;
  dexLiquidityScore: number | null;
  routeFamily: RedemptionRouteFamily | null;
  routeStatus: RedemptionRouteStatus | null;
  settlementModel: RedemptionSettlementModel | null;
  immediateCapacityUsd: number | null;
  /** holdingUsd / immediateCapacityUsd * 100 when immediateCapacityUsd > 0; null otherwise (ADR-28). */
  capacityUtilizationPct: number | null;
  exitFlag: "impaired-route" | "exceeds-capacity" | "high-utilization" | "ok" | "unmeasured";
  apy30d: number | null;
  currentApy: number | null;
  pysScore: number | null;
  yieldSource: string | null;
}

export interface PortfolioExitYieldSummary {
  totalUsd: number;
  /** Dollar-weighted 30d APY across holdings with measured 30d APY only (ADR-28: missing != 0). */
  blendedApy30d: number | null;
  apyCoverageUsd: number;
  apyExcludedCoinIds: string[];
  /** Dollar-weighted Pharos Yield Score across holdings with measured PYS only. */
  blendedPys: number | null;
  pysCoverageUsd: number;
  pysExcludedCoinIds: string[];
  /** Sum of holdings with a measured immediate redemption capacity. */
  exitCapacityMeasuredUsd: number;
  exitCapacityUnmeasuredUsd: number;
  flaggedExitCount: number | null;
  rows: HoldingExitYieldRow[];
}

export function computePortfolioExitYieldOverlay(
  holdings: readonly PortfolioHolding[],
  redemptions?: RedemptionBackstopsResponse | null,
  dexLiquidity?: DexLiquidityTableMap | null,
  yieldSummary?: YieldRankingsSummaryResponse | null,
): PortfolioExitYieldSummary | null {
  const positive = holdings.filter((h) => h.amount > 0);
  const totalUsd = positive.reduce((sum, h) => sum + h.amount, 0);
  if (totalUsd <= 0) return null;

  const yieldById = new Map(
    (yieldSummary?.rankings ?? []).map((ranking) => [ranking.id, ranking]),
  );

  let apyWeightedSum = 0;
  let apyCoverageUsd = 0;
  const apyExcludedCoinIds: string[] = [];

  let pysWeightedSum = 0;
  let pysCoverageUsd = 0;
  const pysExcludedCoinIds: string[] = [];

  let exitCapacityMeasuredUsd = 0;
  let exitCapacityUnmeasuredUsd = 0;

  const rows: HoldingExitYieldRow[] = positive.map((holding) => {
    const redemption = redemptions?.coins[holding.coinId];
    const dex = dexLiquidity?.[holding.coinId];
    const yld = yieldById.get(holding.coinId);

    const immediateCapacityUsd =
      redemption?.resolutionState === "resolved" && redemption.immediateCapacityUsd != null
        && Number.isFinite(redemption.immediateCapacityUsd) && redemption.immediateCapacityUsd >= 0
        ? redemption.immediateCapacityUsd
        : null;
    const capacityUtilizationPct =
      immediateCapacityUsd !== null && immediateCapacityUsd > 0
        ? (holding.amount / immediateCapacityUsd) * 100
        : null;

    if (immediateCapacityUsd !== null) {
      exitCapacityMeasuredUsd += holding.amount;
    } else {
      exitCapacityUnmeasuredUsd += holding.amount;
    }

    let exitFlag: HoldingExitYieldRow["exitFlag"] = "unmeasured";
    if (redemptionCoverage.resolve(redemption).kind === "impaired") {
      exitFlag = "impaired-route";
    } else if (immediateCapacityUsd !== null && holding.amount > immediateCapacityUsd) {
      exitFlag = "exceeds-capacity";
    } else if (capacityUtilizationPct !== null) {
      exitFlag = capacityUtilizationPct >= 25 ? "high-utilization" : "ok";
    }

    const apy30d =
      yld && typeof yld.apy30d === "number" && Number.isFinite(yld.apy30d) ? yld.apy30d : null;
    const currentApy =
      yld && typeof yld.currentApy === "number" && Number.isFinite(yld.currentApy)
        ? yld.currentApy
        : null;
    const effectiveApy = apy30d ?? currentApy;

    if (effectiveApy !== null) {
      apyWeightedSum += effectiveApy * holding.amount;
      apyCoverageUsd += holding.amount;
    } else {
      apyExcludedCoinIds.push(holding.coinId);
    }

    const pysScore =
      yld && typeof yld.pharosYieldScore === "number" && Number.isFinite(yld.pharosYieldScore)
        ? yld.pharosYieldScore
        : null;
    if (pysScore !== null) {
      pysWeightedSum += pysScore * holding.amount;
      pysCoverageUsd += holding.amount;
    } else {
      pysExcludedCoinIds.push(holding.coinId);
    }

    return {
      coinId: holding.coinId,
      amountUsd: holding.amount,
      weightPct: (holding.amount / totalUsd) * 100,
      dexLiquidityScore: dex?.liquidityScore ?? null,
      routeFamily: redemption?.routeFamily ?? null,
      routeStatus: redemption?.routeStatus ?? null,
      settlementModel: redemption?.settlementModel ?? null,
      immediateCapacityUsd,
      capacityUtilizationPct,
      exitFlag,
      apy30d,
      currentApy,
      pysScore,
      yieldSource: yld?.yieldSource ?? null,
    };
  });

  rows.sort((left, right) => right.amountUsd - left.amountUsd);

  return {
    totalUsd,
    blendedApy30d: apyCoverageUsd > 0 ? apyWeightedSum / apyCoverageUsd : null,
    apyCoverageUsd,
    apyExcludedCoinIds,
    blendedPys: pysCoverageUsd > 0 ? Math.round(pysWeightedSum / pysCoverageUsd) : null,
    pysCoverageUsd,
    pysExcludedCoinIds,
    exitCapacityMeasuredUsd,
    exitCapacityUnmeasuredUsd,
    flaggedExitCount: rows.some((row) => row.exitFlag === "unmeasured")
      ? null : rows.filter((row) => row.exitFlag !== "ok").length,
    rows,
  };
}
