// @vitest-environment jsdom
import { renderHook as renderHookWithProvider } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiMeta } from "@/lib/api";
import { isDetailSnapshotQuery, seedStablecoinDetailQueryCache } from "@/lib/detail-snapshot";
import { FRONTEND_API_QUERY_DESCRIPTORS, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS } from "@/lib/api-query-descriptors";
import { buildDetailStaleQueries } from "@/lib/stablecoin-detail-query-view-model";
import { StaleDataBanner } from "@/components/stale-data-banner";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { FROZEN_SNAPSHOTS_BY_ID } from "@shared/lib/stablecoins/frozen-snapshots";
import { projectFrozenSnapshotLiveSummary } from "@/lib/frozen-snapshot-live-summary";
import { DISABLED_DETAIL_QUERY_CONTROLS, queryResult } from "./use-stablecoin-detail-view-model.test-support";
import type * as DetailViewModelModule from "@/lib/stablecoin-detail-view-model";

const mocks = vi.hoisted(() => ({
  buildStablecoinDetailViewModel: vi.fn(), trackFreshDataReady: vi.fn(),
  useSupplyHistory: vi.fn(), usePegSummary: vi.fn(), useDexLiquidity: vi.fn(), useReportCardsV9: vi.fn(),
  useRegisteredApiQuery: vi.fn(), useYieldRankings: vi.fn(), useStressSignals: vi.fn(),
  useMintBurnFlows: vi.fn(), useBlacklistSummary: vi.fn(), useStablecoinReserves: vi.fn(),
  refetchSupply: vi.fn(), refetchList: vi.fn(), refetchPeg: vi.fn(), refetchLiquidity: vi.fn(),
  refetchReportCards: vi.fn(), refetchRedemptionBackstops: vi.fn(), refetchYieldRankings: vi.fn(),
  refetchStressSignals: vi.fn(), refetchFlows: vi.fn(), refetchBlacklist: vi.fn(), refetchReserves: vi.fn(),
}));

vi.mock("@/lib/analytics", () => ({ trackFreshDataReady: mocks.trackFreshDataReady }));
vi.mock("@/hooks/use-freshness-boundary", () => ({ useFreshnessBoundary: () => Date.now() }));
vi.mock("@/lib/stablecoin-detail-view-model", () => ({ buildStablecoinDetailViewModel: mocks.buildStablecoinDetailViewModel }));
vi.mock("@/hooks/use-stablecoins", () => ({ useSupplyHistory: mocks.useSupplyHistory }));
vi.mock("@/hooks/api-hooks", () => ({
  useDexLiquidityCoin: mocks.useDexLiquidity, usePegSummaryCoin: mocks.usePegSummary, useRegisteredApiQuery: mocks.useRegisteredApiQuery,
  useReportCardsV9Detail: mocks.useReportCardsV9, useStressSignalDetail: mocks.useStressSignals, useYieldRankingsCoin: mocks.useYieldRankings,
  useRedemptionBackstopCoin: () => queryResult({ refetch: mocks.refetchRedemptionBackstops }), useDepegResolver: () => queryResult({}),
}));
vi.mock("@/hooks/use-mint-burn-flows", () => ({ useMintBurnFlowsCoin: mocks.useMintBurnFlows }));
vi.mock("@/hooks/use-blacklist-events", () => ({ useBlacklistSummary: mocks.useBlacklistSummary }));
vi.mock("@/hooks/use-stablecoin-reserves", () => ({ useStablecoinReserves: mocks.useStablecoinReserves }));

import { useStablecoinDetailViewModel } from "./use-stablecoin-detail-view-model";

let queryClient: QueryClient;
const renderHook = <T,>(cb: () => T) => renderHookWithProvider(cb, {
  wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
});
const USDT = TRACKED_META_BY_ID.get("usdt-tether")!;
const ALL_REFETCHES = () => [
  mocks.refetchSupply, mocks.refetchList, mocks.refetchPeg, mocks.refetchLiquidity, mocks.refetchReportCards,
  mocks.refetchRedemptionBackstops, mocks.refetchYieldRankings, mocks.refetchStressSignals,
  mocks.refetchFlows, mocks.refetchBlacklist, mocks.refetchReserves,
];
const mockLiveSummaryResult = (result: unknown) => mocks.useRegisteredApiQuery.mockImplementation((d: { queryKey: readonly unknown[] }) =>
  d.queryKey[0] === "stablecoin-live-summary" ? result : queryResult({ refetch: mocks.refetchRedemptionBackstops }));
const renderDetail = (coin = USDT, extra: Partial<Parameters<typeof useStablecoinDetailViewModel>[0]> = {}) =>
  renderHook(() => useStablecoinDetailViewModel({ id: coin.id, coin, summary: null, supplementalQueryControls: DISABLED_DETAIL_QUERY_CONTROLS, ...extra }));
const lastBuildParams = () => mocks.buildStablecoinDetailViewModel.mock.calls.at(-1)![0];

describe("useStablecoinDetailViewModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = new QueryClient();
    for (const fn of ALL_REFETCHES()) { fn.mockReset(); fn.mockResolvedValue({ status: "success" }); }
    mocks.useSupplyHistory.mockReturnValue(queryResult({ data: [], refetch: mocks.refetchSupply }));
    mocks.usePegSummary.mockReturnValue(queryResult({ refetch: mocks.refetchPeg }));
    mocks.useDexLiquidity.mockReturnValue(queryResult({ refetch: mocks.refetchLiquidity }));
    mocks.useReportCardsV9.mockReturnValue(queryResult({ refetch: mocks.refetchReportCards }));
    mockLiveSummaryResult(queryResult({ refetch: mocks.refetchList }));
    mocks.useYieldRankings.mockReturnValue({ ...queryResult({ data: { rankings: [] }, refetch: mocks.refetchYieldRankings }), dataUpdatedAt: 1 });
    mocks.useStressSignals.mockReturnValue({ ...queryResult({ data: { signals: {} }, refetch: mocks.refetchStressSignals }), dataUpdatedAt: 1 });
    mocks.useMintBurnFlows.mockReturnValue(queryResult({ refetch: mocks.refetchFlows }));
    mocks.useBlacklistSummary.mockReturnValue(queryResult({ refetch: mocks.refetchBlacklist }));
    mocks.useStablecoinReserves.mockReturnValue(queryResult({ reserveResult: null, isFetching: false, refetch: mocks.refetchReserves }));
    mocks.buildStablecoinDetailViewModel.mockImplementation((p) => ({ status: "loading", handleRetryAll: p.core.handleRetryAll }));
  });
  afterEach(() => queryClient.clear());

  it.each(["fetching", "failed", "stale", "paused", "idle", "fresh", "non-seeded"] as const)(
    "evaluates a five-hour seed only after its first live read settles (%s)",
    async (outcome) => {
      const old = Date.now() - 5 * 3600_000;
      const summaryKey = FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(USDT.id).queryKey;
      const supplyKey = FRONTEND_API_QUERY_DESCRIPTORS.supplyHistory(USDT.id, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS).queryKey;
      const data = { price: 1, circulating: { peggedUSD: 100 } } as unknown as StablecoinLiveSummary;
      seedStablecoinDetailQueryCache(queryClient, {
        version: 1, stablecoinId: USDT.id, generatedAt: Date.now(),
        updatedAt: { liveSummary: old, supplyHistory: Date.now() - 13 * 86400_000 },
        lanes: { liveSummary: data, supplyHistory: [{ date: old / 1000, circulatingUsd: 100, price: 1 }] },
      });
      const read = (queryKey: readonly unknown[]) => {
        const s = queryClient.getQueryState<{ data: unknown; meta: ApiMeta }>(queryKey)!;
        return { ...queryResult(), ...s.data, dataUpdatedAt: s.dataUpdatedAt, error: s.error, isError: s.status === "error", isFetching: s.fetchStatus === "fetching", fetchStatus: s.fetchStatus };
      };
      mocks.useRegisteredApiQuery.mockImplementation(() => read(summaryKey));
      mocks.useSupplyHistory.mockImplementation((_id: string, days: number) => days === STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS ? read(supplyKey) : queryResult());
      if (outcome === "non-seeded") for (const k of [summaryKey, supplyKey]) queryClient.setQueryData(k, queryClient.getQueryData(k));
      const res = Promise.withResolvers<{ data: StablecoinLiveSummary; meta: ApiMeta }>(), supRes = Promise.withResolvers<{ data: unknown; meta: ApiMeta }>();
      const pending = queryClient.fetchQuery({ queryKey: summaryKey, queryFn: () => res.promise, retry: false });
      const supPending = queryClient.fetchQuery({ queryKey: supplyKey, queryFn: () => supRes.promise, retry: false });
      const settled = Promise.allSettled([pending, supPending]);
      const { rerender } = renderDetail();
      const entries = () => buildDetailStaleQueries(lastBuildParams().queries, lastBuildParams().supplemental, USDT.id).filter((q) => ["Detail snapshot", "Supply history"].includes(q.label ?? ""));
      const banner = () => renderToStaticMarkup(<StaleDataBanner queries={entries()} onRetry={() => {}} />);
      expect(banner()).toEqual(outcome === "non-seeded" ? expect.stringContaining("Showing an older snapshot") : "");
      expect(mocks.trackFreshDataReady).not.toHaveBeenCalled();
      if (["fetching", "non-seeded"].includes(outcome)) return;
      if (outcome === "paused" || outcome === "idle") {
        for (const k of [summaryKey, supplyKey]) queryClient.getQueryCache().find({ queryKey: k })!.setState({ fetchStatus: outcome });
        rerender();
        expect([banner(), entries().every((q) => !q.awaitingLiveRead)]).toEqual([expect.stringContaining("Showing an older snapshot"), true]);
        return;
      }
      if (outcome === "failed") {
        const err = new Error("refresh failed");
        res.reject(err); supRes.reject(err);
        await settled;
        expect(queryClient.getQueryState(summaryKey)?.errorUpdateCount).toBe(1);
      } else {
        res.resolve({ data, meta: { updatedAt: (outcome === "fresh" ? Date.now() : old) / 1000, ageSeconds: 0, status: "fresh" } });
        supRes.resolve({ ...queryClient.getQueryData<{ data: unknown; meta: ApiMeta }>(supplyKey)!, meta: { updatedAt: Date.now() / 1000, ageSeconds: 0, status: "fresh" } });
        await Promise.all([pending, supPending]);
      }
      rerender();
      expect([isDetailSnapshotQuery(queryClient, summaryKey), isDetailSnapshotQuery(queryClient, supplyKey), entries().every((q) => !q.awaitingLiveRead)]).toEqual([false, false, true]);
      if (outcome === "fresh") {
        expect(banner()).toBe("");
        rerender();
        expect(mocks.trackFreshDataReady).toHaveBeenCalledExactlyOnceWith("detail-summary");
      } else {
        expect(banner()).toContain("Showing an older snapshot");
        expect(mocks.trackFreshDataReady).not.toHaveBeenCalled();
        if (outcome === "failed") { expect(banner()).toContain("Retry"); expect(entries().every((q) => q.error instanceof Error)).toBe(true); }
      }
    },
  );

  it("retains the ready projection across parent renders until query data changes", () => {
    mocks.buildStablecoinDetailViewModel.mockImplementation(() => ({ status: "ready" }));
    const { result, rerender } = renderDetail(), initial = result.current;
    rerender(); expect(result.current).toBe(initial);
    mocks.usePegSummary.mockReturnValue(queryResult({ data: {}, refetch: mocks.refetchPeg }));
    rerender(); expect(result.current).not.toBe(initial);
  });

  it.each(["live", "prefetched", "seed", "stale", "failed", "missing-clock", "fetching"])(
    "reports fresh readiness only for admitted fresh live summary (%s)",
    (state) => {
      const updatedAt = Date.now() / 1000;
      const data = { price: 1, circulating: { peggedUSD: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, nativeSupply: { current: 100, prevWeek: 100, prevMonth: 100 } } as unknown as StablecoinLiveSummary;
      if (state === "seed") seedStablecoinDetailQueryCache(queryClient, { version: 1, stablecoinId: USDT.id, generatedAt: Date.now(), updatedAt: { liveSummary: updatedAt * 1000 }, lanes: { liveSummary: data } });
      mockLiveSummaryResult({
        ...queryResult({ data, error: state === "failed" ? new Error("refresh failed") : null, isFetching: state === "fetching", meta: { updatedAt: state === "missing-clock" ? null : updatedAt, ageSeconds: 0, status: state === "stale" ? "stale" : "fresh" } }),
        isFetchedAfterMount: state !== "prefetched",
      });
      renderDetail();
      expect(mocks.trackFreshDataReady).toHaveBeenCalledTimes(["live", "prefetched"].includes(state) ? 1 : 0);
    },
  );

  it("resolves the hero annual USD metric from an independent annual observation without expanding the chart", async () => {
    const { buildStablecoinDetailViewModel } = await vi.importActual<typeof DetailViewModelModule>("@/lib/stablecoin-detail-view-model");
    const coin = TRACKED_META_BY_ID.get("eurc-circle")!, nowMs = 1_800_000_000_000, now = nowMs / 1000;
    const initial = [{ date: now - 30 * 86400, circulatingUsd: 100, price: 1.1 }];
    let annual = queryResult({ data: [], isLoading: true, refetch: mocks.refetchSupply });
    mocks.useSupplyHistory.mockImplementation((_id: string, days: number) => days === 90 ? queryResult({ data: initial, refetch: mocks.refetchSupply }) : annual);
    mockLiveSummaryResult(queryResult({
      data: { price: 1.2, priceSource: "coingecko", priceConfidence: "single-source", circulating: { peggedEUR: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, nativeSupply: { current: 100, prevWeek: 100, prevMonth: 100 } },
      refetch: mocks.refetchList,
    }));
    mocks.buildStablecoinDetailViewModel.mockImplementation((p) => buildStablecoinDetailViewModel({ ...p, supplemental: { ...p.supplemental, nowMs } }));
    const { result, rerender } = renderDetail(coin);
    expect(mocks.useSupplyHistory).toHaveBeenCalledWith(coin.id, 380, { enabled: true });
    expect(result.current.status).toBe("ready");
    if (result.current.status !== "ready") throw new Error("Expected ready dossier");
    expect(result.current.hero.tertiaryMetrics.find((metric) => metric.key === "performance-vs-usd")).toBeUndefined();
    annual = queryResult({ data: [{ date: now - 365 * 86400, circulatingUsd: 100, price: 1 }, ...initial], refetch: mocks.refetchSupply });
    rerender();
    if (result.current.status !== "ready") throw new Error("Expected ready dossier");
    expect(result.current.hero.tertiaryMetrics.find((metric) => metric.key === "performance-vs-usd")?.display.value).toBe("+20.00%");
    expect(result.current.hero.tertiaryMetrics.find((m) => m.key === "performance-vs-usd")).toBeDefined();
    expect(result.current.supplyHistory).toEqual(initial);
  });

  it.each([true, false])("projects restored supply provenance into the hero coin data (%s)", (restored) => {
    mockLiveSummaryResult(queryResult({
      data: { price: null, priceSource: null, priceConfidence: null, priceUpdatedAt: null, priceObservedAt: null, supplyObservedAt: 1_790_793_000, supplyRestored: restored, circulating: { peggedUSD: 100 }, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {}, nativeSupply: { current: null, prevWeek: null, prevMonth: null } },
      refetch: mocks.refetchList,
    }));
    renderDetail();
    const coinData = lastBuildParams().queries.liveSummary.data;
    expect([coinData.supplyRestored === true, coinData.supplyObservedAt]).toEqual([restored, 1_790_793_000]);
  });

  it("masks cached supplemental data while controls are disabled", () => {
    mocks.useMintBurnFlows.mockReturnValue(queryResult({ data: { gauge: { score: 0 }, coins: [{ stablecoinId: USDT.id }], hourly: [] }, isLoading: true, refetch: mocks.refetchFlows }));
    mocks.useBlacklistSummary.mockReturnValue(queryResult({ data: { stats: { perCoinTotalEvents: { USDT: 1 } } }, isLoading: true, refetch: mocks.refetchBlacklist }));
    mocks.useStablecoinReserves.mockReturnValue(queryResult({ reserveResult: { mode: "live", reserves: [] }, error: new Error("cached reserve error"), isFetching: true, refetch: mocks.refetchReserves }));
    renderDetail(USDT, { supplementalQueryControls: { flows: false, blacklist: false, reserves: false } });
    expect(mocks.buildStablecoinDetailViewModel).toHaveBeenCalledWith(expect.objectContaining({
      supplemental: expect.objectContaining({
        flows: expect.objectContaining({ data: undefined, isLoading: false, enabled: false }),
        blacklist: expect.objectContaining({ summary: undefined, isLoading: false, enabled: false }),
        reserves: expect.objectContaining({ live: null, error: null, enabled: false }),
      }),
    }));
  });

  it("retries only failed enabled lanes", async () => {
    mocks.usePegSummary.mockReturnValue(queryResult({ error: new Error("peg failed"), refetch: mocks.refetchPeg }));
    mocks.useReportCardsV9.mockReturnValue(queryResult({ error: new Error("report cards failed"), refetch: mocks.refetchReportCards }));
    const { result } = renderDetail(USDT, { supplementalQueryControls: { reportCards: false, flows: false, blacklist: false, reserves: false } });
    await result.current.handleRetryAll();
    expect(mocks.refetchPeg).toHaveBeenCalled();
    for (const fn of ALL_REFETCHES().filter((f) => f !== mocks.refetchPeg)) expect(fn).not.toHaveBeenCalled();
  });

  it("includes enabled supplemental queries in retry-all", async () => {
    mocks.useMintBurnFlows.mockReturnValue(queryResult({ error: new Error("flows failed"), refetch: mocks.refetchFlows }));
    mocks.useBlacklistSummary.mockReturnValue(queryResult({ error: new Error("blacklist failed"), refetch: mocks.refetchBlacklist }));
    mocks.useStablecoinReserves.mockReturnValue(queryResult({ error: new Error("reserves failed"), refetch: mocks.refetchReserves }));
    const { result } = renderDetail(USDT, { supplementalQueryControls: { flows: true, blacklist: true, reserves: true } });
    await result.current.handleRetryAll();
    for (const fn of [mocks.refetchFlows, mocks.refetchBlacklist, mocks.refetchReserves]) expect(fn).toHaveBeenCalled();
  });

  describe("frozen archive fallback", () => {
    const coin = TRACKED_META_BY_ID.get("usnd-nerite")!;
    const archived = projectFrozenSnapshotLiveSummary(FROZEN_SNAPSHOTS_BY_ID.get(coin.id)!)!;
    const renderedSummary = () => { renderDetail(coin, { archivedLiveSummary: archived }); return lastBuildParams().queries.liveSummary; };

    it("backs the page with the archived row when the live detail row is gone", () => {
      mockLiveSummaryResult(queryResult({ isError: true, error: new Error("HTTP 404"), refetch: mocks.refetchList }));
      const summary = renderedSummary();
      expect(summary).toMatchObject({ isLoading: false, error: null, enabled: false, dataUpdatedAt: 0, meta: null });
      expect(summary.data).toMatchObject({ price: archived.price, circulating: archived.circulating, supplyObservedAt: archived.supplyObservedAt });
    });

    it("selects the archive directly even when a cached live detail row exists", () => {
      mockLiveSummaryResult(queryResult({ data: { ...archived, price: 0.42 }, dataUpdatedAt: 100, meta: { updatedAt: 0.005, ageSeconds: 0, status: "fresh" }, refetch: mocks.refetchList } as Parameters<typeof queryResult>[0]));
      const summary = renderedSummary();
      expect(summary).toMatchObject({ enabled: false, dataUpdatedAt: 0, meta: null, error: null, isLoading: false });
      expect([summary.data.price, summary.data.supplyObservedAt]).toEqual([archived.price, archived.supplyObservedAt]);
      expect(mocks.useRegisteredApiQuery.mock.calls.find(([d]) => d.queryKey[0] === "stablecoin-live-summary")?.[1]).toMatchObject({ enabled: false });
    });

    it("disables every current-only lane, health entry and retry despite open viewport controls", async () => {
      const failing = { error: new Error("would retry"), isError: true };
      mocks.useDexLiquidity.mockReturnValue(queryResult({ ...failing, refetch: mocks.refetchLiquidity }));
      mocks.useReportCardsV9.mockReturnValue(queryResult({ ...failing, refetch: mocks.refetchReportCards }));
      mocks.useYieldRankings.mockReturnValue(queryResult({ ...failing, refetch: mocks.refetchYieldRankings }));
      mocks.useStressSignals.mockReturnValue(queryResult({ ...failing, refetch: mocks.refetchStressSignals }));
      mocks.useMintBurnFlows.mockReturnValue(queryResult({ data: { coins: [{ stablecoinId: coin.id }] }, refetch: mocks.refetchFlows } as Parameters<typeof queryResult>[0]));
      mocks.usePegSummary.mockReturnValue(queryResult({ ...failing, refetch: mocks.refetchPeg }));
      renderDetail(coin, { archivedLiveSummary: archived, supplementalQueryControls: { liquidity: true, reportCards: true, redemption: true, yield: true, stress: true, flows: true, blacklist: true, reserves: true } });
      const params = lastBuildParams();
      // The recorded supply history is read only when the build snapshot did not carry it.
      const supplyControls = () => mocks.useSupplyHistory.mock.calls.filter((c) => c[1] === STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS).at(-1)?.[2];
      expect(supplyControls()).toEqual({ enabled: true });
      for (const m of [mocks.usePegSummary, mocks.useDexLiquidity, mocks.useReportCardsV9, mocks.useYieldRankings]) expect(m.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
      expect(mocks.useMintBurnFlows.mock.calls.at(-1)?.[2]).toMatchObject({ enabled: false });
      expect(mocks.useStressSignals.mock.calls.at(-1)?.[2]).toMatchObject({ enabled: false });
      expect([params.queries.dexLiquidity.enabled, params.queries.reportCards.enabled, params.queries.redemptionBackstops.enabled, params.supplemental.yieldRankings.enabled, params.supplemental.stressSignals.enabled, params.supplemental.reserves.enabled]).toEqual([false, false, false, false, false, false]);
      expect(params.supplemental.flows).toMatchObject({ enabled: false, data: undefined, historyEligible: true });
      const health = buildDetailStaleQueries(params.queries, params.supplemental, coin.id);
      expect(health.map((e) => e.preset ?? e.label)).not.toEqual(expect.arrayContaining(["stablecoins", "dexLiquidity", "reportCards", "redemptionBackstops", "yieldRankings", "stressSignals", "mintBurnFlows", "Live Reserves", "Detail snapshot"]));
      await params.core.handleRetryAll();
      for (const fn of [mocks.refetchPeg, mocks.refetchLiquidity, mocks.refetchReportCards, mocks.refetchYieldRankings, mocks.refetchStressSignals, mocks.refetchFlows, mocks.refetchList, mocks.refetchReserves]) expect(fn).not.toHaveBeenCalled();
      queryClient.setQueryData(FRONTEND_API_QUERY_DESCRIPTORS.supplyHistory(coin.id, STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS).queryKey, { data: [], meta: null });
      renderDetail(coin, { archivedLiveSummary: archived });
      expect(supplyControls()).toEqual({ enabled: false });
    });

    it("claims no flow history without retained membership and fetches none to recover it", () => {
      mocks.useMintBurnFlows.mockReturnValue(queryResult({ refetch: mocks.refetchFlows }));
      renderedSummary();
      expect(lastBuildParams().supplemental.flows.historyEligible).toBe(false);
    });
  });
});
