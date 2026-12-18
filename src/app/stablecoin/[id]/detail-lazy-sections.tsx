"use client";

import dynamic from "next/dynamic";
import { lazy, Suspense, type ComponentProps } from "react";
import { ActiveDepegAlert } from "@/components/coin-notice";
import { LazySection } from "@/components/lazy-section";
import type { ActiveDepegOutlookProps } from "@/components/stablecoin-detail/depeg-resolver-card";
import { HistoryTabs as HistoryTabsShell } from "@/components/stablecoin-detail/history-tabs";
import { Skeleton } from "@/components/ui/skeleton";

// Each literal client import is a section boundary: requesting one section must
// not fetch unrelated sections. next.config.ts keeps Recharts in one vendor
// group, so splitting the section entries does not duplicate the chart stack.
export const FeedbackModal = dynamic(
  () => import("@/components/feedback-modal").then((mod) => mod.FeedbackModal),
  // Keep suspension local instead of collapsing the whole detail island.
  { ssr: false, loading: () => null },
);

// The caller keeps the same static fallback through the viewport and chunk waits.
export const ContagionSnapshot = dynamic(
  () => import("@/components/stablecoin-detail/contagion-snapshot").then((mod) => mod.ContagionSnapshot),
);
export const RedemptionRouteSection = dynamic(
  () => import("@/components/stablecoin-detail/redemption-backstop-card").then((mod) => mod.RedemptionRouteSection),
);
export const McapChart = dynamic(
  () => import("@/components/chart-primitives/mcap-chart").then((mod) => mod.McapChart),
  { loading: () => <Skeleton className="h-[420px] w-full rounded-xl" /> },
);
export const MarketDataSection = dynamic(
  () => import("@/components/stablecoin-detail/market-data-section").then((mod) => mod.MarketDataSection),
  { loading: () => <Skeleton className="h-[420px] w-full rounded-xl" /> },
);
export const DEWSDetail = dynamic(
  () => import("@/components/dews/dews-detail").then((mod) => mod.DEWSDetail),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const StablecoinSafetyScoreV9Card = dynamic(
  () => import("@/components/stablecoin-detail/stablecoin-safety-score-v9-card").then((mod) => mod.StablecoinSafetyScoreV9Card),
  { loading: () => <Skeleton className="min-h-[580px] w-full rounded-xl" /> },
);
export const ReservesSection = dynamic(
  () => import("@/components/stablecoin-detail/reserves-section").then((mod) => mod.ReservesSection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
const DeferredHistoryTabs = dynamic(
  () => import("@/components/stablecoin-detail/history-tabs").then((mod) => mod.HistoryTabs),
  { loading: () => <Skeleton className="h-[360px] w-full rounded-xl" /> },
);
// Keep the pilot's static slot synchronous and the other profiles' existing
// lazy boundary. The shell owns every live module's viewport and tab gates.
export function HistoryTabs(props: ComponentProps<typeof HistoryTabsShell>) {
  return props.depegHistoryPreview ? (
    <HistoryTabsShell {...props} />
  ) : (
    <LazySection minHeight={390}>
      <DeferredHistoryTabs {...props} />
    </LazySection>
  );
}
export const FlowsSection = dynamic(
  () => import("@/components/stablecoin-detail/flows-section").then((mod) => mod.FlowsSection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const FlowHistorySection = dynamic(
  () => import("@/components/stablecoin-detail/flows-section").then((mod) => mod.FlowHistorySection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const BlacklistSection = dynamic(
  () => import("@/components/stablecoin-detail/blacklist-section").then((mod) => mod.BlacklistSection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const BlacklistHistorySection = dynamic(
  () => import("@/components/stablecoin-detail/blacklist-section").then((mod) => mod.BlacklistHistorySection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const PegStabilityCard = dynamic(
  () => import("@/components/stablecoin-detail/peg-stability-card").then((mod) => mod.PegStabilityCard),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
export const YieldDetailSection = dynamic(
  () => import("@/components/yield/yield-detail-section"),
  { loading: () => <Skeleton className="h-[420px] w-full rounded-xl" /> },
);
export const DexLiquidityCard = dynamic(
  () => import("@/components/liquidity/dex-liquidity-card").then((mod) => mod.DexLiquidityCard),
  { loading: () => <Skeleton className="h-[360px] w-full rounded-xl" /> },
);
export const DistributionSection = dynamic(
  () => import("@/components/stablecoin-detail/distribution-section").then((mod) => mod.DistributionSection),
  { loading: () => <Skeleton className="h-[320px] w-full rounded-xl" /> },
);
// The first-fold DDR outlook during a live depeg. While its chunk loads, the
// plain depeg alert (symbol and live deviation, known synchronously) holds the
// panel's footprint: `dynamic`'s loading slot cannot read props, Suspense can.
const LazyActiveDepegOutlook = lazy(() =>
  import("@/components/stablecoin-detail/depeg-resolver-card").then((mod) => ({ default: mod.ActiveDepegOutlook })),
);
export function ActiveDepegOutlook(props: ActiveDepegOutlookProps) {
  return (
    <Suspense fallback={<ActiveDepegAlert symbol={props.symbol} deviationBps={props.deviationBps} forecast={{ read: "pending" }} />}>
      <LazyActiveDepegOutlook {...props} />
    </Suspense>
  );
}
export const StablecoinDepegResolverCard = dynamic(
  () => import("@/components/stablecoin-detail/depeg-resolver-card").then((mod) => mod.StablecoinDepegResolverCard),
  { loading: () => <Skeleton className="h-[420px] w-full rounded-xl" /> },
);

export const BackingMetricsCard = dynamic(
  () => import("@/components/stablecoin-detail/backing-metrics-card").then((mod) => mod.BackingMetricsCard),
  { loading: () => <Skeleton className="h-64 w-full rounded-xl" /> },
);

export const BridgingDeploymentsModule = dynamic(
  () => import("@/components/stablecoin-detail/bridging-card").then((mod) => mod.BridgingDeploymentsModule),
  { loading: () => <Skeleton className="h-56 w-full rounded-xl" /> },
);

export const FailureScenarioModule = dynamic(
  () => import("@/components/stablecoin-detail/failure-scenario/failure-scenario-module").then((mod) => mod.FailureScenarioModule),
  { loading: () => <Skeleton className="h-80 w-full rounded-xl" /> },
);

export const FreezeSeizureModule = dynamic(
  () => import("@/components/stablecoin-detail/freeze-seizure-card").then((mod) => mod.FreezeSeizureModule),
  { loading: () => <Skeleton className="h-64 w-full rounded-xl" /> },
);

export const MintAuthoritySection = dynamic(
  () => import("@/components/stablecoin-detail/mint-authority-section").then((mod) => mod.MintAuthoritySection),
  { loading: () => <Skeleton className="h-64 w-full rounded-xl" /> },
);

export const OracleLiquidationSection = dynamic(
  () => import("@/components/stablecoin-detail/oracle-liquidation-section").then((mod) => mod.OracleLiquidationSection),
  { loading: () => <Skeleton className="h-56 w-full rounded-xl" /> },
);
