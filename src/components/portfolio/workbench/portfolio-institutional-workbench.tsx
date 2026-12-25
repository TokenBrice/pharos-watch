"use client";

import { useMemo } from "react";
import {
  useDexLiquidityTable,
  useRedemptionBackstops,
  useYieldRankingsSummary,
} from "@/hooks/api-hooks";
import { useDependencyGraph } from "@/hooks/use-dependency-graph";
import { useDependencyScenarios } from "@/hooks/use-dependency-scenarios";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import { formatUsd } from "@/app/portfolio/model";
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

export interface PortfolioInstitutionalWorkbenchProps {
  holdings: readonly PortfolioHolding[];
  totalUsd: number;
  safetyAggregateScore: number | null;
  safetyCardsById: ReadonlyMap<string, { grade: ReportCardGrade | null; score: number | null }>;
  reportCardsUpdatedAtSec?: number | null;
  workbenchData?: PortfolioWorkbenchStaticData;
  onMergeHoldings: (items: readonly PortfolioHolding[]) => Promise<number>;
}

export function PortfolioInstitutionalWorkbench({
  holdings,
  totalUsd,
  safetyAggregateScore,
  safetyCardsById,
  reportCardsUpdatedAtSec,
  workbenchData = EMPTY_PORTFOLIO_WORKBENCH_STATIC_DATA,
  onMergeHoldings,
}: PortfolioInstitutionalWorkbenchProps) {
  const hasPositiveHoldings = totalUsd > 0;

  const { data: scenariosData, isLoading: isScenariosLoading } = useDependencyScenarios(hasPositiveHoldings);
  const { data: graphData } = useDependencyGraph({ enabled: hasPositiveHoldings });
  const { data: redemptionsData, isLoading: isRedemptionsLoading } = useRedemptionBackstops({
    enabled: hasPositiveHoldings,
  });
  const { data: dexData, isLoading: isDexLoading } = useDexLiquidityTable();
  const { data: yieldData, isLoading: isYieldLoading } = useYieldRankingsSummary();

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

  const sourceClocks = useMemo(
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
      {/* Print-only Risk-Committee Tear-Sheet masthead */}
      {hasPositiveHoldings ? (
        <section className="pharos-print-only space-y-2 border-b border-border pb-4" aria-label="Risk-Committee Tear-Sheet summary">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="text-xl font-bold text-foreground">Pharos Risk-Committee Tear-Sheet</h2>
            <span className="pharos-numeric text-sm font-semibold text-foreground">
              Book size: {formatUsd(totalUsd)} ({holdings.length} holdings)
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Source clocks (UTC): Safety Scores {sourceClocks.reportCards ?? "unavailable"} · Dependency Graph{" "}
            {sourceClocks.dependencyGraph ?? "unavailable"} · Scenarios {sourceClocks.dependencyScenarios ?? "unavailable"} ·
            Redemption {sourceClocks.redemptionBackstops ?? "unavailable"} · Yield {sourceClocks.yieldRankings ?? "unavailable"}.
          </p>
          <p className="text-xs text-muted-foreground">
            Methodology disclosures (ADR-28/30/34): Unavailable or unmeasured values stay explicitly undisclosed and are
            never coerced to zero or split 1/N. Legal entities remain ring-fenced across jurisdictions; corporate group
            rollups and borrow-market collateral disclosures are informational and excluded from Safety Score weights and
            Dependency Map edges.
          </p>
        </section>
      ) : null}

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
