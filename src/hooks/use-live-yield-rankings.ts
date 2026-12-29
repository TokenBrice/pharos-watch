"use client";

import { useMemo, useSyncExternalStore } from "react";
import type { ApiQueryWithMetaResult } from "@/hooks/use-api-query";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import { isYieldRankingSummary, type YieldWorkbenchRanking } from "@/lib/yield-row-types";
import { resolveYieldSourceAssessedAt } from "@/lib/yield-source-time";
import { isFiniteNumber } from "@shared/lib/type-guards";
import { isClocklessProviderSource } from "@shared/lib/yield-source-history";
import { compareYieldRankRows } from "@shared/lib/yield-rank-order";
import type { YieldRankingsResponse } from "@shared/types/yield";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";

const subscribeToNothing = () => () => {};

/** Summary consumers need delivery deadlines without the source explorer or its display calendars. */
export function useYieldDeliveryWindow(
  rows: YieldWorkbenchRanking[] | undefined,
  assessedAt: number | null,
  cohortValidUntil?: number,
) {
  const deadlines = useMemo(() => {
    return (rows ?? []).map((row) => {
      if (row.pharosYieldScore == null || row.provenance?.sourceFreshness !== "unknown") return undefined;
      if (row.dataSource !== "protocol-api" || !isClocklessProviderSource(row.provenance.sourceKey)) return null;
      const deliveredAt = row.provenance.sourceFetchedAt;
      const budget = row.provenance.sourceMaxAgeSeconds;
      if (!isFiniteNumber(deliveredAt) || deliveredAt <= 0 || (assessedAt != null && deliveredAt > assessedAt)
        || !isFiniteNumber(budget) || budget <= 0) return null;
      // Worker delivery-stale starts on the first whole second beyond the budget.
      return (Math.floor(deliveredAt + budget) + 1) * 1000;
    });
  }, [assessedAt, rows]);
  const cohortDeadline = cohortValidUntil === undefined ? undefined : cohortValidUntil * 1000;
  const expiresAtMs = useMemo(() => [...deadlines, cohortDeadline].filter(isFiniteNumber), [deadlines, cohortDeadline]);
  // Sample once when the browser first sees these deadlines, including a cached response on navigation.
  const getBrowserSnapshot = useMemo(() => {
    let sampledAtMs: number | undefined;
    return () => expiresAtMs.length > 0 ? (sampledAtMs ??= Date.now()) : undefined;
  }, [expiresAtMs]);
  const browserNowMs = useSyncExternalStore(subscribeToNothing, getBrowserSnapshot, () => undefined);
  return { deadlines, cohortDeadline, expiresAtMs, browserNowMs, assessedAt };
}

export function useProjectedYieldRankings<Row extends YieldWorkbenchRanking>(
  rows: Row[] | undefined,
  { deadlines, cohortDeadline, browserNowMs, assessedAt }: ReturnType<typeof useYieldDeliveryWindow>,
  boundaryMs: number | undefined,
  dataUpdatedAt: number,
  fullCohort = true,
) {
  const nowMs = Math.max(browserNowMs ?? 0, boundaryMs ?? 0, dataUpdatedAt ?? 0, (assessedAt ?? 0) * 1000);
  return useMemo(() => {
    if (!rows) return [];
    let changed = false;
    const projected = rows.map((row, index): Row => {
      const deadline = deadlines[index];
      if (deadline === undefined || (deadline !== null && nowMs < deadline)) return row;
      changed = true;
      return {
        ...row,
        pharosYieldScore: null,
        pysNullReason: deadline === null ? "source-freshness-unknown" : "source-stale",
        warningSignals: deadline === null ? row.warningSignals : [...row.warningSignals, "data-stale"],
        provenance: row.provenance && {
          ...row.provenance,
          scoreQualification: "NR",
          ...("scoreQualified" in row.provenance ? { scoreQualified: false } : {}),
          sourceFreshness: deadline === null ? "unknown" : "stale",
        },
      };
    });
    if (!changed && (cohortDeadline === undefined || nowMs < cohortDeadline)) return rows;
    if (fullCohort) projected.sort(compareYieldRankRows);
    // Movement requires the server's baseline assessment of the whole cohort.
    return projected.map((row, index): Row => isYieldRankingSummary(row)
      ? { ...row, rankDelta: undefined, rankChangeDriver: undefined, rankPysDelta: undefined }
      : { ...row, ...(fullCohort ? { liveRank: index + 1 } : { liveRank: undefined }), rankChangeAttribution: undefined });
  }, [rows, deadlines, nowMs, fullCohort, cohortDeadline]);
}

/** Apply delivery deadlines on routes that consume yield rankings. */
export function useLiveYieldRankings<Response extends YieldRankingsResponse | YieldRankingsSummaryResponse>(
  query: ApiQueryWithMetaResult<Response>,
): ApiQueryWithMetaResult<Response> {
  const { data, meta, dataUpdatedAt } = query;
  const assessedAt = resolveYieldSourceAssessedAt(data?._meta ?? meta, dataUpdatedAt);
  const delivery = useYieldDeliveryWindow(data?.rankings, assessedAt);
  const boundaryMs = useFreshnessBoundary([], true, delivery.expiresAtMs);
  const rankings = useProjectedYieldRankings<Response["rankings"][number]>(data?.rankings, delivery, boundaryMs, dataUpdatedAt);
  return data && rankings !== data.rankings ? { ...query, data: { ...data, rankings } } : query;
}
