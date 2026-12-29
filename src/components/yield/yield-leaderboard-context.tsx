"use client";

import { createContext, useContext } from "react";
import type { YieldBenchmarkRegistry } from "@shared/types/yield";
import { resolveYieldRowBenchmark } from "@/lib/yield-benchmark";
import { resolveYieldDisplaySafety } from "@/lib/yield-presentation";
import { buildYieldPresentationContext, type YieldPresentationContext } from "@/lib/yield-presentation-context";
import { deriveYieldRowDisplay } from "@/lib/yield-row-display";
import type { YieldSourceDisplayClock } from "@/lib/yield-source-presentation";
import type { YieldViewModelRow } from "@/lib/yield-view-model";
import { getYieldWorkbenchLink } from "@/lib/yield-workbench-link";

export interface YieldLeaderboardPayloadFrame {
  logos: Record<string, string>;
  riskFreeRate: number | null;
  medianApy: number | null;
  scalingFactor: number;
  benchmarks: YieldBenchmarkRegistry | null;
  methodologyVersion: string | null;
  sourceClock: YieldSourceDisplayClock | null;
  presentationContext: YieldPresentationContext;
}

export interface YieldLeaderboardBoardContextValue extends YieldLeaderboardPayloadFrame {
  compareHas: (stablecoinId: string) => boolean;
  compareCanAdd: boolean;
  onPrefetch: (stablecoinId: string) => void;
  onHoverRow?: (stablecoinId: string | null) => void;
  onToggleExpanded: (stablecoinId: string) => void;
  onOpenSourceSheet: (stablecoinId: string) => void;
  onToggleCompare: (stablecoinId: string) => void;
}

const YieldLeaderboardContext = createContext<YieldLeaderboardBoardContextValue | null>(null);

export const YieldLeaderboardProvider = YieldLeaderboardContext.Provider;

export function useYieldLeaderboardContext(): YieldLeaderboardBoardContextValue | null {
  return useContext(YieldLeaderboardContext);
}

export function createYieldLeaderboardPayloadFrame({
  logos,
  riskFreeRate,
  medianApy,
  scalingFactor,
  benchmarks = null,
  methodologyVersion = null,
  sourceClock = null,
}: {
  logos: Record<string, string>;
  riskFreeRate: number | null;
  medianApy: number | null;
  scalingFactor: number;
  benchmarks?: YieldBenchmarkRegistry | null;
  methodologyVersion?: string | null;
  sourceClock?: YieldSourceDisplayClock | null;
}): YieldLeaderboardPayloadFrame {
  return {
    logos,
    riskFreeRate,
    medianApy,
    scalingFactor,
    benchmarks,
    methodologyVersion,
    sourceClock,
    presentationContext: buildYieldPresentationContext({
      methodologyVersion,
      riskFreeRate,
      benchmarks,
      scalingFactor,
      sourceClock,
    }),
  };
}

/**
 * Shared display projection consumed by both `YieldInstrumentRow` (desktop) and
 * `YieldMobileCard` (mobile) so benchmark, safety, and workbench-link semantics
 * cannot drift across layouts.
 */
export function projectYieldLeaderboardRow(
  row: YieldViewModelRow,
  frame: Pick<YieldLeaderboardPayloadFrame, "presentationContext" | "benchmarks" | "riskFreeRate">,
) {
  return {
    display: deriveYieldRowDisplay(row, frame.presentationContext),
    resolvedBenchmark: resolveYieldRowBenchmark(row, frame.benchmarks, frame.riskFreeRate),
    workbenchLink: getYieldWorkbenchLink(row.id),
    displaySafety: resolveYieldDisplaySafety(row),
  };
}
