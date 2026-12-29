"use client";

import { useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type SavedSafetyAssessment } from "@/lib/api";
import { isDetailSnapshotQuery } from "@/lib/detail-snapshot";
import { trackFreshDataReady } from "@/lib/analytics";
import { deriveDataHealth } from "@/lib/data-health";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";
import { useDetailEvidence } from "@/lib/detail-evidence";
import {
  useDepegResolver,
  useDexLiquidityCoin,
  usePegSummaryCoin,
  useRegisteredApiQuery,
  useRedemptionBackstopCoin,
  useReportCardsV9Detail,
  useStressSignalDetail,
  useYieldRankingsCoin,
} from "@/hooks/api-hooks";
import { useSupplyHistory } from "@/hooks/use-stablecoins";
import { useMintBurnFlowsCoin } from "@/hooks/use-mint-burn-flows";
import { MINT_BURN_TRACKED_STABLECOIN_ID_SET } from "@/lib/stablecoin-static-data";
import { useStablecoinReserves } from "@/hooks/use-stablecoin-reserves";
import { useBlacklistSummary } from "@/hooks/use-blacklist-events";
import { useQuerySlice, type QueryResultLike } from "@/hooks/use-query-slice";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import { useUtcDayNowMs } from "@/hooks/use-utc-day-clock";
import { isDepegResolverEnabled } from "@/lib/feature-flags";
import { refetchQueryGroup, type QueryRefetchFn } from "@/lib/query-refetch-group";
import { hasBlacklistLedgerHistoryById } from "@shared/lib/blacklist-contract-specs";
import {
  buildStablecoinDetailViewModel,
  type StablecoinDetailSummary,
  type StablecoinDetailViewModel as BaseStablecoinDetailViewModel,
} from "@/lib/stablecoin-detail-view-model";
import type { ReadyDetailViewModel } from "@/lib/stablecoin-detail-view-model-types";
import type { StablecoinDetailCoinMeta } from "@/lib/stablecoin-detail-client-coin";
import { hasDetailFlowEntry, isAnnualUsdPerformanceEligible, resolveDetailGradeRead } from "@/lib/stablecoin-detail-query-view-model";
import {
  FRONTEND_API_QUERY_DESCRIPTORS,
  STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS,
} from "@/lib/api-query-descriptors";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { isDdrBookUsable, selectCurrentDdrVerdicts } from "@shared/lib/depeg-resolver/current-verdict";

export interface StablecoinDetailSupplementalQueryControls {
  liquidity?: boolean;
  reportCards?: boolean;
  redemption?: boolean;
  yield?: boolean;
  stress?: boolean;
  flows?: boolean;
  blacklist?: boolean;
  reserves?: boolean;
}

interface UseStablecoinDetailViewModelParams {
  id: string;
  coin: StablecoinDetailCoinMeta;
  summary: StablecoinDetailSummary | null;
  logoSrc?: string;
  /** Frozen coins only: archived list row used when the live detail row is unavailable. */
  archivedLiveSummary?: StablecoinLiveSummary | null;
  /** The build snapshot's dated scores-latest values, shown while live reads are pending or failed. */
  savedAssessment?: SavedSafetyAssessment | null;
  supplementalQueryControls?: StablecoinDetailSupplementalQueryControls;
}

export type StablecoinDetailViewModel =
  | Exclude<BaseStablecoinDetailViewModel, { status: "ready" }>
  | ReadyDetailViewModel;

export type { StablecoinDetailSummary };

function failedRetry(query: { error?: unknown; refetch: QueryRefetchFn }, enabled: boolean) {
  return enabled && query.error != null ? query.refetch : null;
}

/** Disabled supplemental lanes must hide cached data, health findings and retries together. */
function useDetailLane<TData>(
  query: QueryResultLike<TData> & { refetch: QueryRefetchFn },
  enabled: boolean,
) {
  const slice = useQuerySlice(query);
  const retry = failedRetry(query, enabled);
  return useMemo(
    () => enabled
      ? { ...slice, enabled, retry }
      : {
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          dataUpdatedAt: 0,
          meta: null,
          enabled,
          retry: null,
        },
    [enabled, slice, retry],
  );
}

export function useStablecoinDetailViewModel({
  id,
  coin,
  summary,
  logoSrc,
  archivedLiveSummary = null,
  savedAssessment = null,
  supplementalQueryControls,
}: UseStablecoinDetailViewModelParams): StablecoinDetailViewModel {
  const queryClient = useQueryClient();
  // A frozen archive has no current evidence to read: current-only lanes stay disabled
  // (no requests, health entries or retries) whatever the viewport controls say.
  const current = coin.status !== "frozen";
  const liquidityEnabled = current && (supplementalQueryControls?.liquidity ?? true);
  const reportCardsEnabled = current && (supplementalQueryControls?.reportCards ?? true);
  const redemptionEnabled = current && (supplementalQueryControls?.redemption ?? true);
  const yieldEnabled = current && (supplementalQueryControls?.yield ?? true);
  const stressEnabled = current && !coin.flags.navToken && (supplementalQueryControls?.stress ?? true);
  const flowsSupported = MINT_BURN_TRACKED_STABLECOIN_ID_SET.has(id);
  const flowsEnabled = current && flowsSupported && (supplementalQueryControls?.flows ?? true);
  // The archive's chart needs its recorded history once; the build snapshot normally carries it.
  const supplyKey = FRONTEND_API_QUERY_DESCRIPTORS.supplyHistory(id, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS).queryKey;
  const supplyEnabled = current || queryClient.getQueryData(supplyKey) === undefined;
  const supplyQuery = useSupplyHistory(id, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS, { enabled: supplyEnabled });
  const annualPriceEnabled = current && isAnnualUsdPerformanceEligible(coin);
  // Include the 14-day anchor tolerance without fetching the full five-year chart.
  const annualPriceQuery = useSupplyHistory(id, 380, { enabled: annualPriceEnabled });
  const liveSummaryQuery = useRegisteredApiQuery<StablecoinLiveSummary>(
    FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(id),
    { enabled: current },
  );
  const summaryIsSnapshot = isDetailSnapshotQuery(queryClient, FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(id).queryKey);
  const displayedSummary = useDetailEvidence(id, liveSummaryQuery, summaryIsSnapshot || liveSummaryQuery.isError);
  const summaryRetry = failedRetry(liveSummaryQuery, current);
  const liveSummary = useMemo(() => {
    // Live detail wins when present (as in sync-stablecoins intake). A frozen coin's detail row
    // is never refreshed, so once that row is gone the archived row backs the page; it has no freshness clock.
    // A frozen coin selects its archive directly, with its original dates and no live metadata.
    const summaryData = current ? displayedSummary.data ?? archivedLiveSummary : archivedLiveSummary;
    const usingArchive = !current || (displayedSummary.data == null && archivedLiveSummary != null);
    return {
      data: summaryData ?? undefined,
      isLoading: !usingArchive && !displayedSummary.data && liveSummaryQuery.isLoading,
      error: usingArchive ? null : liveSummaryQuery.error,
      dataUpdatedAt: usingArchive ? 0 : displayedSummary.isRetained
        ? (displayedSummary.meta?.updatedAt ?? 0) * 1000 : liveSummaryQuery.dataUpdatedAt,
      meta: usingArchive ? null : displayedSummary.meta ?? {
        updatedAt: null,
        ageSeconds: null,
        status: "unknown" as const,
        reason: "producer-timestamp-unavailable",
      },
      enabled: !usingArchive,
      retry: summaryRetry,
      awaitingLiveRead: summaryIsSnapshot && liveSummaryQuery.fetchStatus === "fetching",
    };
  }, [archivedLiveSummary, displayedSummary.data, displayedSummary.meta, displayedSummary.isRetained,
    liveSummaryQuery.dataUpdatedAt, liveSummaryQuery.error, liveSummaryQuery.isLoading,
    summaryIsSnapshot, liveSummaryQuery.fetchStatus, current, summaryRetry]);
  useEffect(() => {
    // Early prefetch may finish before this observer mounts; explicit admitted
    // live provenance, not isFetchedAfterMount, distinguishes it from a seed.
    if (liveSummaryQuery.isFetching || liveSummaryQuery.isError
      || liveSummaryQuery.error || !liveSummaryQuery.data || summaryIsSnapshot
      || liveSummaryQuery.meta?.updatedAt == null) return;
    const health = deriveDataHealth({
      ...DATA_HEALTH_PRESETS.stablecoins,
      dataUpdatedAt: liveSummaryQuery.dataUpdatedAt,
      hasData: true,
      meta: liveSummaryQuery.meta,
    });
    if (health.state === "fresh") trackFreshDataReady("detail-summary");
  }, [liveSummaryQuery.data, liveSummaryQuery.dataUpdatedAt, liveSummaryQuery.error,
    liveSummaryQuery.isError, liveSummaryQuery.isFetching, liveSummaryQuery.meta, summaryIsSnapshot]);
  const pegQuery = usePegSummaryCoin(id, { enabled: current });
  // The open incident's published DDR verdict, from the book the first-fold outlook reads (one shared query).
  const liveDepeg = current && !coin.flags.navToken
    && pegQuery.data?.coins?.some((candidate) => candidate.id === id && candidate.activeDepeg) === true;
  const resolverQuery = useDepegResolver({ enabled: liveDepeg && isDepegResolverEnabled() });
  const resolverData = liveDepeg ? resolverQuery.data : undefined;
  // The shared book gate and row choice (the frozen forecast of the active event), as coin-state chips use.
  const ddrVerdict = useMemo(
    () => (isDdrBookUsable(resolverData) ? selectCurrentDdrVerdicts(resolverData!.rows).get(id) ?? null : null),
    [id, resolverData],
  );
  // Deadline states read the reader's day clock, so they appear only after hydration.
  const dayNowMs = useUtcDayNowMs();
  const nowSec = dayNowMs === null ? null : Math.floor(dayNowMs / 1000);
  const liquidityQuery = useDexLiquidityCoin(id, { enabled: liquidityEnabled });
  const reportCardsQuery = useReportCardsV9Detail(id, { enabled: reportCardsEnabled });
  const redemptionBackstopsQuery = useRedemptionBackstopCoin(id, { enabled: redemptionEnabled });
  const yieldRankingsQuery = useYieldRankingsCoin(id, { enabled: yieldEnabled });
  const stressSignalsQuery = useStressSignalDetail(id, 1, { enabled: stressEnabled });
  const blacklistSupported = hasBlacklistLedgerHistoryById(id);
  const blacklistEnabled = blacklistSupported && (supplementalQueryControls?.blacklist ?? true);
  const reservesEnabled = current && !!coin?.liveReservesConfig && (supplementalQueryControls?.reserves ?? true);
  const flowsQuery = useMintBurnFlowsCoin(id, 24, { enabled: flowsEnabled });
  const blacklistQuery = useBlacklistSummary({ enabled: blacklistEnabled });
  const liveReserves = useStablecoinReserves(id, reservesEnabled);

  const liquidity = useDetailLane(liquidityQuery, liquidityEnabled);
  const reportCards = useDetailLane(reportCardsQuery, reportCardsEnabled);
  const redemptionBackstops = useDetailLane(redemptionBackstopsQuery, redemptionEnabled);
  const yieldRankings = useDetailLane(yieldRankingsQuery, yieldEnabled);
  const stressSignals = useDetailLane(stressSignalsQuery, stressEnabled);

  const supplySlice = useQuerySlice(supplyQuery);
  const supplyAwaitingLiveRead = isDetailSnapshotQuery(queryClient, supplyKey) && supplyQuery.isFetching;
  const supplyRetry = failedRetry(supplyQuery, supplyEnabled);
  const supplyHistory = useMemo(
    () => ({ ...supplySlice, awaitingLiveRead: supplyAwaitingLiveRead, enabled: supplyEnabled, retry: supplyRetry }),
    [supplySlice, supplyAwaitingLiveRead, supplyEnabled, supplyRetry],
  );
  const annualPriceHistory = useDetailLane(annualPriceQuery, annualPriceEnabled);
  const pegSummary = useDetailLane(pegQuery, current);
  const queries = useMemo(
    () => ({
      supplyHistory,
      annualPriceHistory,
      liveSummary,
      pegSummary,
      dexLiquidity: liquidity,
      reportCards,
      redemptionBackstops,
    }),
    [supplyHistory, annualPriceHistory, liveSummary, pegSummary, liquidity, reportCards, redemptionBackstops],
  );
  const flowsSlice = useDetailLane(flowsQuery, flowsEnabled);
  const blacklistSlice = useDetailLane(blacklistQuery, blacklistEnabled);
  const reserveSlice = useDetailLane({ ...liveReserves, data: liveReserves.reserveResult }, reservesEnabled);

  // Frozen archives retain cached flow membership without enabling a recovery fetch.
  const historyEligible = !current && hasDetailFlowEntry(flowsQuery.data, id);
  const flows = useMemo(() => ({ ...flowsSlice, historyEligible }), [flowsSlice, historyEligible]);
  const blacklist = useMemo(() => ({ ...blacklistSlice, summary: blacklistSlice.data }), [blacklistSlice]);
  const reserves = useMemo(() => ({ ...reserveSlice, live: reserveSlice.data ?? null }), [reserveSlice]);

  const dexExpiresAt = liveSummary.data?.currentPeg?.dexPriceCheckExpiresAt;
  const boundaryNowMs = useFreshnessBoundary([], current, dexExpiresAt == null ? [] : [dexExpiresAt * 1000]);
  const nowMs = dexExpiresAt == null ? undefined : boundaryNowMs;
  const viewModel = useMemo(
    () => {
      const lanes = [...Object.values(queries), yieldRankings, stressSignals, flows, blacklist, reserves];
      const handleRetryAll = () => refetchQueryGroup(
        lanes.flatMap(({ retry }) => retry ? [retry] : []),
        { warnLabel: "[refetch] Some queries failed to refresh" },
      );
      return buildStablecoinDetailViewModel({
        core: { id, coin, summary, logoSrc, handleRetryAll, savedAssessment },
        queries,
        supplemental: { yieldRankings, stressSignals, flows, blacklist, reserves, nowMs, ddrVerdict, nowSec },
      });
    },
    [
      id,
      coin,
      summary,
      logoSrc,
      savedAssessment,
      queries,
      yieldRankings,
      stressSignals,
      flows,
      blacklist,
      reserves,
      nowMs,
      ddrVerdict,
      nowSec,
    ],
  );

  return useMemo(() => viewModel.status === "ready" ? {
    ...viewModel,
    gradeRead: resolveDetailGradeRead(viewModel.reportCard, reportCards),
    refetchReserves: reservesEnabled ? liveReserves.refetch : null,
    isFetchingReserves: liveReserves.isFetching,
  } : viewModel, [viewModel, reportCards, reservesEnabled, liveReserves.refetch, liveReserves.isFetching]);
}
