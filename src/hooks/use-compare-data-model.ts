"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import {
  useDexLiquidity,
  usePegSummary,
  useRedemptionBackstops,
  useReportCardsV9,
  useStressSignals,
  useYieldRankings,
} from "@/hooks/api-hooks";
import { useQuerySlice } from "@/hooks/use-query-slice";
import { useCoinStates } from "@/hooks/use-coin-states";
import { supplyHistoryQueryOptions, useStablecoins } from "@/hooks/use-stablecoins";
import type { TimeRangeOption } from "@/hooks/use-time-range-filter";
import { useLiveYieldRankings } from "@/hooks/use-yield-source-clock";
import { mintBurnFlowsCoinQueryOptions, useMintBurnFlows } from "@/hooks/use-mint-burn-flows";
import { COMPARE_COLORS } from "@/lib/compare-config";
import { ApiFetchError } from "@/lib/api";
import { STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS } from "@/lib/api-query-descriptors";
import { refetchQueryGroup } from "@/lib/query-refetch-group";
import { buildPegSummaryCoinMap } from "@/lib/stablecoin-lookups";
import {
  CLIENT_ACTIVE_IDS,
  CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/client-registry";
import { loadClientStablecoinDetail } from "@shared/lib/stablecoins/client-detail";
import type { StablecoinClientDetailMeta } from "@shared/types/stablecoin-client-meta";
import {
  buildCompareRadarCohortBaseline,
  deriveComparisonCoins,
  deriveSupplySeries,
  deriveFlowSeries,
  deriveFlowCardData,
} from "@/lib/compare-derive";
import type { ComparisonMeta } from "@/lib/compare-derive";
import type { StablecoinData } from "@shared/types/supply";
import type { V9ConsumerCard } from "@/lib/safety-score-v9-consumers";
import type { CompareRadarCohort } from "@/lib/compare-data-model-types";
import type { StaleQuery } from "@/lib/stale-query";

interface UseCompareDataModelOptions {
  selectedIds: string[];
  flowHours: 24 | 168 | 720;
  radarCohort: CompareRadarCohort;
  /** Chart range; the supply-history read must cover it so "All" is not truncated. */
  range: TimeRangeOption;
}

function toFreshnessQuery(
  preset: NonNullable<StaleQuery["preset"]>,
  query: Pick<StaleQuery, "dataUpdatedAt" | "error" | "meta">,
  hasData: boolean,
): StaleQuery {
  return {
    preset,
    dataUpdatedAt: query.dataUpdatedAt,
    error: query.error,
    hasData,
    meta: query.meta,
  };
}

function isProducerUpdatedAt(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

// The aggregate omits archived configurations. Only the per-coin handler's
// explicit unsupported response proves absence there, never a generic 404.
function isUntrackedFlow(id: string, error: unknown): boolean {
  if (!(error instanceof ApiFetchError) || error.status !== 404 || !error.bodyText) return false;
  try {
    const body: unknown = JSON.parse(error.bodyText);
    return typeof body === "object" && body !== null && "error" in body
      && body.error === `Stablecoin "${id}" is not tracked for mint/burn flows`;
  } catch {
    return false;
  }
}

function flowHistoryOptions(id: string, hours: number): ReturnType<typeof mintBurnFlowsCoinQueryOptions> {
  const options = mintBurnFlowsCoinQueryOptions(id, hours);
  const { retry } = options;
  return {
    ...options,
    enabled: (query) => !isUntrackedFlow(id, query.state.error),
    retry: (attempt, error) => {
      if (isUntrackedFlow(id, error)) return false;
      if (typeof retry === "function") return retry(attempt, error);
      return typeof retry === "number" ? attempt < retry : retry === true;
    },
  };
}

export function useCompareDataModel({

  selectedIds,
  flowHours,
  radarCohort,
  range,
}: UseCompareDataModelOptions) {
  const [clientDetailsById, setClientDetailsById] = useState<ReadonlyMap<string, StablecoinClientDetailMeta>>(
    new Map(),
  );
  const selectedIdsSignature = selectedIds.join("\u0000");

  useEffect(() => {
    let cancelled = false;
    const ids = selectedIdsSignature ? selectedIdsSignature.split("\u0000") : [];
    void Promise.all(ids.map((id) => loadClientStablecoinDetail(id).catch(() => null))).then((details) => {
      if (cancelled) return;
      setClientDetailsById(
        new Map(
          details
            .filter((detail): detail is StablecoinClientDetailMeta => detail != null)
            .map((detail) => [detail.id, detail]),
        ),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [selectedIdsSignature]);

  const comparisonMetaMap = useMemo<ReadonlyMap<string, ComparisonMeta>>(
    () =>
      new Map<string, ComparisonMeta>(
        [...TRACKED_META_BY_ID].map(([id, meta]) => [
          id,
          clientDetailsById.get(id) ? { ...meta, ...clientDetailsById.get(id) } : meta,
        ]),
      ),
    [clientDetailsById],
  );
  const listEnabled = selectedIds.length > 0;
  const listQuery = useStablecoins({ enabled: listEnabled });
  // The seven result-only reads feed the matrix, which renders from two coins.
  const metricsEnabled = selectedIds.length >= 2;
  const pegQuery = usePegSummary({ enabled: metricsEnabled });
  const dexQuery = useDexLiquidity({ enabled: metricsEnabled });
  const reportCardsQuery = useReportCardsV9({ enabled: metricsEnabled });
  const redemptionQuery = useRedemptionBackstops({ enabled: metricsEnabled });
  const yieldQuery = useLiveYieldRankings(useYieldRankings({ enabled: metricsEnabled }));
  const stressQuery = useStressSignals({ enabled: metricsEnabled });
  const flowQuery = useMintBurnFlows(24, { enabled: metricsEnabled });
  // Shares the peg-summary and stress entries above; adds the published DDR verdicts.
  // The selector badges read it from the first pick, before the matrix opens.
  const coinStates = useCoinStates({ enabled: selectedIds.length > 0 });

  const list = useQuerySlice(listQuery);
  const peg = useQuerySlice(pegQuery);
  const dex = useQuerySlice(dexQuery);
  const reportCards = useQuerySlice(reportCardsQuery);
  const redemption = useQuerySlice(redemptionQuery);
  const yieldRankings = useQuerySlice(yieldQuery);
  const stress = useQuerySlice(stressQuery);
  const flow = useQuerySlice(flowQuery);
  const flowData = flow.data;
  const listData = list.data;
  const pegSummary = peg.data;
  const dexData = dex.data;
  const reportCardsData = reportCards.data;

  const globalError = (listEnabled ? list.error : null) ?? (metricsEnabled
    ? peg.error ?? dex.error ?? reportCards.error
      ?? redemption.error ?? yieldRankings.error ?? stress.error ?? flow.error
    : null);
  const hasPrimaryData = !!listData?.peggedAssets?.length;

  // The share card is dated by the oldest producer generation among the payloads
  // it reads. A loaded payload without a clock, or an unknown stablecoins clock,
  // leaves the stamp off rather than dating the card by receipt time.
  const shareAsOfUpdatedAt = useMemo(() => {
    const stablecoinsUpdatedAt = list.meta?.updatedAt;
    if (listData === undefined || !isProducerUpdatedAt(stablecoinsUpdatedAt)) return null;
    const loadedGenerations: (number | null | undefined)[] = [stablecoinsUpdatedAt];
    if (pegSummary !== undefined) loadedGenerations.push(peg.meta?.updatedAt);
    if (dexData !== undefined) loadedGenerations.push(dex.meta?.updatedAt);
    if (reportCardsData !== undefined) loadedGenerations.push(reportCards.meta?.updatedAt);
    const knownGenerations = loadedGenerations.filter(isProducerUpdatedAt);
    if (knownGenerations.length !== loadedGenerations.length) return null;
    return Math.min(...knownGenerations);
  }, [dex, dexData, list, listData, peg, pegSummary, reportCards, reportCardsData]);

  const freshnessQueries = useMemo<StaleQuery[]>(() => [
    ...(listEnabled ? [toFreshnessQuery("stablecoins", list, hasPrimaryData)] : []),
    ...(metricsEnabled ? [
      toFreshnessQuery("pegSummary", peg, !!pegSummary?.coins?.length),
      toFreshnessQuery("dexLiquidity", dex, !!dexData),
      toFreshnessQuery("reportCards", reportCards, !!reportCardsData?.cards?.length),
      toFreshnessQuery("redemptionBackstops", redemption, !!redemption.data?.coins),
      toFreshnessQuery("yieldRankings", yieldRankings, !!yieldRankings.data?.rankings?.length),
      toFreshnessQuery("stressSignals", stress, !!stress.data?.signals),
      toFreshnessQuery("mintBurnFlows", flow, flowData !== undefined),
    ] : []),
  ], [dex, dexData, flow, flowData, hasPrimaryData, list, listEnabled, metricsEnabled, peg, pegSummary, redemption, reportCards, reportCardsData, stress, yieldRankings]);

  const cardMap = useMemo(() => {
    if (!reportCardsData?.cards) return new Map<string, V9ConsumerCard>();
    return new Map(reportCardsData.cards.map((card) => [card.id, card]));
  }, [reportCardsData]);

  const radarCards = useMemo(() => {
    return selectedIds
      .map((id, index) => {
        const card = cardMap.get(id);
        if (!card) return null;
        return {
          card,
          identity: reportCardsData!.safetyScoreIdentity,
          color: COMPARE_COLORS[index % COMPARE_COLORS.length],
          symbol: TRACKED_META_BY_ID.get(id)?.symbol ?? id,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry != null);
  }, [cardMap, reportCardsData, selectedIds]);

  const assetMap = useMemo(() => new Map<string, StablecoinData>(
    listData?.peggedAssets?.map((asset) => [asset.id, asset]),
  ), [listData]);

  const supplyHistoryWindow =
    range === "all" ? "all" : range === "1y" ? 365 : STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS;
  const detailQueries = useQueries({
    queries: selectedIds.map((id) => supplyHistoryQueryOptions(id, supplyHistoryWindow)),
  });

  const flowIds = useMemo(() => {
    if (!metricsEnabled || flow.isLoading) return [];
    // Only a complete active roster can rule out coverage. A failed aggregate
    // must not suppress independent history, including quarantined assets.
    const publication = flowData?.publication;
    if (!publication || flow.error || flow.isError
      || (publication.legsScope === "non-admitted" && !publication.admittedPairs)) return selectedIds;
    const configured = new Set(publication.legs.map((leg) => leg.stablecoinId));
    for (const [id] of publication.admittedPairs ?? []) configured.add(id);
    for (const coin of flowData.coins) configured.add(coin.stablecoinId);
    return selectedIds.filter((id) => !CLIENT_ACTIVE_IDS.has(id) || configured.has(id));
  }, [flow, flowData, metricsEnabled, selectedIds]);
  const flowHistories = useQueries({
    queries: flowIds.map((id) => flowHistoryOptions(id, flowHours)),
  });
  const flowHistoryById = useMemo(() => new Map(flowHistories.flatMap((query, i) =>
    isUntrackedFlow(flowIds[i], query.error) ? [] : [[flowIds[i], query] as const],
  )), [flowHistories, flowIds]);
  const flowCoinQueries = useMemo(() => Array.from(flowHistoryById.values()), [flowHistoryById]);

  const detailErrors = useMemo(() => {
    const errors = new Map<string, boolean>();
    selectedIds.forEach((id, index) => {
      if (detailQueries[index]?.isError && id !== "__proto__" && id !== "constructor" && id !== "prototype") {
        errors.set(id, true);
      }
    });
    return Object.fromEntries(errors);
  }, [detailQueries, selectedIds]);

  // pegCoinMap and flowCoinMap depend on different queries (pegSummary vs flowData)
  // and cannot be combined without introducing unnecessary re-computation.
  const pegCoinMap = useMemo(() => {
    return buildPegSummaryCoinMap(pegSummary?.coins);
  }, [pegSummary?.coins]);

  const flowCoinMap = useMemo(() => {
    if (!flowData?.coins) return new Map<string, NonNullable<typeof flowData>["coins"][number]>();
    return new Map(flowData.coins.map((c) => [c.stablecoinId, c] as const));
  }, [flowData]);

  const yieldMap = useMemo(() => {
    return new Map((yieldRankings.data?.rankings ?? []).map((row) => [row.id, row] as const));
  }, [yieldRankings.data?.rankings]);

  const comparisonCoins = useMemo(() => {
    return deriveComparisonCoins({
      selectedIds,
      assetMap,
      metaMap: comparisonMetaMap,
      pegCoinMap,
      dexData,
      cardMap,
      flowCoinMap,
      redemptionMap: redemption.data?.coins,
      yieldMap,
      stressMap: stress.data?.signals,
      coinStatesById: coinStates.byId,
      coinStatesReady: coinStates.liveReady,
    });
  }, [
    assetMap,
    cardMap,
    coinStates.byId,
    coinStates.liveReady,
    comparisonMetaMap,
    dexData,
    flowCoinMap,
    pegCoinMap,
    redemption.data?.coins,
    selectedIds,
    stress.data?.signals,
    yieldMap,
  ]);

  const supplySeries = useMemo(() => {
    return deriveSupplySeries({
      selectedIds,
      histories: selectedIds.map((_, index) => detailQueries[index]?.data?.data ?? []),
      metaMap: TRACKED_META_BY_ID,
    });
  }, [detailQueries, selectedIds]);

  const flowSeries = useMemo(() => {
    return deriveFlowSeries({
      selectedIds,
      flowDetails: selectedIds.map((id) => flowHistoryById.get(id)?.data?.data),
      metaMap: TRACKED_META_BY_ID,
    });
  }, [flowHistoryById, selectedIds]);

  const flowCardData = useMemo(() => {
    return deriveFlowCardData({
      selectedIds,
      flowCoinMap,
      metaMap: TRACKED_META_BY_ID,
    });
  }, [flowCoinMap, selectedIds]);

  const detailLoading = detailQueries.some((query) => query.isLoading);
  const cohortBaseline = useMemo(
    () => buildCompareRadarCohortBaseline(reportCardsData?.cards, radarCards, radarCohort),
    [radarCards, radarCohort, reportCardsData],
  );

  const retryFlowCoins = useCallback(() => {
    flowCoinQueries.forEach((query) => void query.refetch());
  }, [flowCoinQueries]);

  const failedFlowCoinQuery = flowCoinQueries.find((query) => query.isError);
  const flowErrorNotice = failedFlowCoinQuery
    ? {
        error: failedFlowCoinQuery.error as Error | null,
        hasData: flowCoinQueries.some((query) => query.data !== undefined),
        onRetry: retryFlowCoins,
      }
    : null;

  const handleRetry = useCallback(() => {
    return refetchQueryGroup([
      ...(listEnabled ? [listQuery.refetch] : []),
      ...(metricsEnabled ? [
        pegQuery.refetch,
        dexQuery.refetch,
        reportCardsQuery.refetch,
        redemptionQuery.refetch,
        yieldQuery.refetch,
        stressQuery.refetch,
        flowQuery.refetch,
      ] : []),
      ...detailQueries.map((query) => query.refetch),
      ...flowCoinQueries.map((query) => query.refetch),
    ], {
      warnLabel: "[refetch] Some queries failed to refresh",
    });
  }, [
    detailQueries,
    flowCoinQueries,
    flowQuery.refetch,
    dexQuery.refetch,
    listEnabled,
    listQuery.refetch,
    metricsEnabled,
    pegQuery.refetch,
    reportCardsQuery.refetch,
    redemptionQuery.refetch,
    stressQuery.refetch,
    yieldQuery.refetch,
  ]);

  return {
    coinStatesById: coinStates.byId,
    cohortBaseline,
    comparisonCoins,
    detailErrors,
    detailLoading,
    flowCardData,
    flowCoverageCount: flowData !== undefined && !flow.error && !flow.isError ? flowCardData.length : null,
    flowErrorNotice,
    flowScopeLabel: flowData?.scope?.label ?? "Configured issuance chains",
    flowSeries,
    // The producer's own generation clock (R3), not the newest closed-hour
    // bucket start carried in the body.
    flowUpdatedAt: flow.meta?.updatedAt ?? null,
    freshnessQueries,
    globalError,
    handleRetry,
    hasPrimaryData,
    radarCards,
    shareAsOfUpdatedAt,
    supplySeries,
  };
}
