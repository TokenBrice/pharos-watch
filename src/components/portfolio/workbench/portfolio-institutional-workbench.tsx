"use client";

import { useLiveYieldRankings } from "@/hooks/use-yield-source-clock";
import { useEffect, useMemo } from "react";
import {
  useDexLiquidityTable,
  useRedemptionBackstops,
  useYieldRankingsSummary,
} from "@/hooks/api-hooks";
import { useDependencyGraph } from "@/hooks/use-dependency-graph";
import { useDependencyScenarios } from "@/hooks/use-dependency-scenarios";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import { computePortfolioComplianceReadiness } from "@/lib/portfolio-workbench/compliance-readiness";
import { computePortfolioEntityConcentration } from "@/lib/portfolio-workbench/entity-exposure";
import { computePortfolioExitYieldOverlay } from "@/lib/portfolio-workbench/exit-yield-overlay";
import { computePortfolioLoanCollateralExposure } from "@/lib/portfolio-workbench/loan-collateral";
import {
  EMPTY_PORTFOLIO_WORKBENCH_STATIC_DATA,
  type PortfolioWorkbenchStaticData,
} from "@/lib/portfolio-workbench/static-data";
import { BorrowCollateralDrawer } from "./borrow-collateral-drawer";
import { CommonModeConcentrationCard } from "./common-mode-concentration-card";
import { ComplianceReadinessStrip } from "./compliance-readiness-strip";
import { ContagionStressCard } from "./contagion-stress-card";
import { ExitYieldOverlayCard } from "./exit-yield-overlay-card";
import { ImportExportToolbar } from "./import-export-toolbar";

function formatClockIso(sec: number | null | undefined): string | null {
  return typeof sec === "number" && Number.isFinite(sec) && sec > 0
    ? new Date(sec * 1000).toISOString()
    : null;
}

export type PortfolioWorkbenchClocks = {
  reportCards: string | null;
  dependencyGraph: string | null;
  dependencyScenarios: string | null;
  redemptionBackstops: string | null;
  yieldRankings: string | null;
};

export interface PortfolioInstitutionalWorkbenchProps {
  holdings: readonly PortfolioHolding[];
  totalUsd: number;
  safetyAggregateScore: number | null;
  safetyCardsById: ReadonlyMap<string, { grade: ReportCardGrade | null; score: number | null }>;
  reportCardsUpdatedAtSec?: number | null;
  reportCardsGenerationId?: string | null;
  workbenchData?: PortfolioWorkbenchStaticData;
  onMergeHoldings: (items: readonly PortfolioHolding[]) => Promise<number>;
  onSourceClocksChange?: (clocks: PortfolioWorkbenchClocks) => void;
}

export function PortfolioInstitutionalWorkbench({
  holdings,
  totalUsd,
  safetyAggregateScore,
  safetyCardsById,
  reportCardsUpdatedAtSec,
  reportCardsGenerationId = null,
  workbenchData = EMPTY_PORTFOLIO_WORKBENCH_STATIC_DATA,
  onMergeHoldings,
  onSourceClocksChange,
}: PortfolioInstitutionalWorkbenchProps) {
  const hasPositiveHoldings = totalUsd > 0;

  const {
    data: scenariosData,
    isLoading: isScenariosLoading,
    isError: isScenariosError,
    nowSec: scenariosNowSec,
  } = useDependencyScenarios(hasPositiveHoldings);
  const { data: graphData } = useDependencyGraph({ enabled: hasPositiveHoldings });
  const { data: redemptionsData, isLoading: isRedemptionsLoading } = useRedemptionBackstops({
    enabled: hasPositiveHoldings,
  });
  const { data: dexData, isLoading: isDexLoading } = useDexLiquidityTable({
    enabled: hasPositiveHoldings,
  });
  const { data: yieldData, isLoading: isYieldLoading } = useLiveYieldRankings(useYieldRankingsSummary({
    enabled: hasPositiveHoldings,
  }));

  const compliance = useMemo(
    () => computePortfolioComplianceReadiness(holdings, workbenchData.complianceByCoinId),
    [holdings, workbenchData.complianceByCoinId],
  );
  const entityConcentration = useMemo(
    () => computePortfolioEntityConcentration(holdings, workbenchData, graphData),
    [holdings, workbenchData, graphData],
  );
  const loanCollateral = useMemo(
    () => computePortfolioLoanCollateralExposure(holdings, workbenchData),
    [holdings, workbenchData],
  );
  const exitYield = useMemo(
    () => computePortfolioExitYieldOverlay(holdings, redemptionsData, dexData, yieldData),
    [holdings, redemptionsData, dexData, yieldData],
  );

  const sourceClocks = useMemo<PortfolioWorkbenchClocks>(
    () => ({
      reportCards: formatClockIso(reportCardsUpdatedAtSec),
      dependencyGraph: formatClockIso(graphData?.asOfSec),
      dependencyScenarios: formatClockIso(scenariosData?.artifact?.computedAtSec),
      redemptionBackstops: formatClockIso(redemptionsData?.updatedAt),
      yieldRankings: formatClockIso(yieldData?.updatedAt),
    }),
    [
      reportCardsUpdatedAtSec,
      graphData?.asOfSec,
      scenariosData?.artifact?.computedAtSec,
      redemptionsData?.updatedAt,
      yieldData?.updatedAt,
    ],
  );

  useEffect(() => {
    onSourceClocksChange?.(sourceClocks);
  }, [onSourceClocksChange, sourceClocks]);

  const riskPackInput = useMemo(
    () => ({
      holdings,
      totalUsd,
      safetyAggregateScore,
      safetyCardsById,
      compliance,
      entityConcentration,
      loanCollateral,
      exitYield,
      sourceClocks,
    }),
    [
      holdings,
      totalUsd,
      safetyAggregateScore,
      safetyCardsById,
      compliance,
      entityConcentration,
      loanCollateral,
      exitYield,
      sourceClocks,
    ],
  );

  return (
    <div className="space-y-6">
      <ImportExportToolbar
        hasHoldings={holdings.length > 0}
        riskPackInput={riskPackInput}
        onMergeHoldings={onMergeHoldings}
      />

      {hasPositiveHoldings ? (
        <>
          <ComplianceReadinessStrip readiness={compliance} />

          <ContagionStressCard
            holdings={holdings}
            scenariosResponse={scenariosData}
            isLoading={isScenariosLoading}
            isError={isScenariosError}
            nowSec={scenariosNowSec}
            baselinePublicationGenerationId={reportCardsGenerationId ?? graphData?.publicationGenerationId ?? null}
            baselineScoresById={safetyCardsById}
          />

          <CommonModeConcentrationCard
            summary={entityConcentration}
            graphAsOfSec={graphData?.asOfSec}
          />

          <BorrowCollateralDrawer summary={loanCollateral} />

          <ExitYieldOverlayCard
            summary={exitYield}
            isLoading={isRedemptionsLoading || isDexLoading || isYieldLoading}
          />
        </>
      ) : null}
    </div>
  );
}
