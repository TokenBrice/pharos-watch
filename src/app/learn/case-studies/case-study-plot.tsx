"use client";

import { useSupplyHistory } from "@/hooks/use-stablecoins";
import { PegDeviationChart } from "@/components/chart-primitives/peg-deviation-chart";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { getCaseStudyChartDays } from "@/lib/case-study-event-window";
import { ChartSkeleton } from "@/components/chart-skeleton";
import type { CaseStudyEventWindow } from "@shared/types/editorial-content";

export function CaseStudyChart({
  coinId,
  eventWindows,
}: {
  coinId: string;
  eventWindows: readonly CaseStudyEventWindow[];
}) {
  const { data, error, isLoading } = useSupplyHistory(coinId, getCaseStudyChartDays(eventWindows));
  const hasData = data.some((point) => point.price != null && point.price > 0);
  if (error && !hasData) return <QueryErrorNotice error={error} hasData={hasData} />;
  if (isLoading && !hasData) return <ChartSkeleton className="absolute inset-0" />;
  return (
    <div className="pharos-chart-stage rounded-lg p-0">
      <PegDeviationChart data={data} pegCurrency="USD" embedded />
    </div>
  );
}
