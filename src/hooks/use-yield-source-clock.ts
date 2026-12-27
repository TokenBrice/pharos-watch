"use client";

import { useMemo } from "react";
import { useProjectedYieldRankings, useYieldDeliveryWindow } from "@/hooks/use-live-yield-rankings";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import type { YieldWorkbenchRanking } from "@/lib/yield-row-types";
import { getYieldRankingSourceClockInputs } from "@/lib/yield-source-explorer-model";
import {
  getYieldSourceDisplayHealthInput,
  resolveYieldSourceAssessedAt,
  type YieldSourceClockInput,
  type YieldSourceDisplayClock,
} from "@/lib/yield-source-presentation";
import type { YieldRankingsCoinResponse, YieldRankingsResponse, YieldSourceInputMeta } from "@shared/types/yield";

export { useLiveYieldRankings } from "@/hooks/use-live-yield-rankings";

/**
 * Parent-owned source-age clock: one boundary render at the next public-gate
 * crossing of any listed source, never a poll or per-row timer. Callers pass a
 * memoized source list; a changed list or assessment re-anchors the schedule.
 */
export function useYieldSourceClock(
  sources: readonly YieldSourceClockInput[],
  assessedAt: number | null,
  expiresAtMs?: readonly number[],
): YieldSourceDisplayClock {
  const inputs = useMemo(
    () => sources.map((source) => getYieldSourceDisplayHealthInput(source, { assessedAt })),
    [assessedAt, sources],
  );
  const nowMs = useFreshnessBoundary(inputs, true, expiresAtMs);
  return useMemo(() => ({ assessedAt, nowMs }), [assessedAt, nowMs]);
}

/** Age delivery-based scores on the source clock while the response is cached. */
export function useYieldDeliveryScores<Row extends YieldWorkbenchRanking>(
  rows: Row[] | undefined,
  pools: YieldSourceInputMeta | undefined,
  sources: readonly YieldSourceClockInput[],
  assessedAt: number | null,
  dataUpdatedAt: number,
  fullCohort = true,
  cohortValidUntil?: number,
) {
  const delivery = useYieldDeliveryWindow(rows, pools, assessedAt, cohortValidUntil);
  const sourceClock = useYieldSourceClock(sources, assessedAt, delivery.expiresAtMs);
  const rankings = useProjectedYieldRankings(rows, delivery, sourceClock.nowMs, dataUpdatedAt, fullCohort);
  return { rankings, sourceClock };
}

/** The selected coin's source labels share a timer with the detailed response's delivery deadlines. */
export function useYieldCoinRankings(
  data: (YieldRankingsResponse & { projection?: never }) | YieldRankingsCoinResponse | undefined,
  stablecoinId: string | null,
  responseMeta: object | null | undefined,
  dataUpdatedAt: number,
) {
  const response = stablecoinId === null ? undefined : data;
  const selected = response?.rankings.find((row) => row.id === stablecoinId);
  const sources = useMemo(() => (selected ? getYieldRankingSourceClockInputs(selected) : []), [selected]);
  const assessedAt = resolveYieldSourceAssessedAt(response?._meta ?? responseMeta, dataUpdatedAt);
  const scoped = response?.projection !== undefined ? response : undefined;
  const { rankings, sourceClock } = useYieldDeliveryScores(
    response?.rankings, response?.provenance?.dlPools, sources, assessedAt, dataUpdatedAt,
    !scoped, scoped?.cohortValidUntil,
  );
  const agedData = useMemo(
    () => response && (rankings === response.rankings ? response : { ...response, rankings }),
    [response, rankings],
  );
  return { data: agedData, sourceClock };
}
