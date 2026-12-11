// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  useQueriesMock,
  useDexLiquidityMock,
  usePegSummaryMock,
  useRedemptionBackstopsMock,
  useReportCardsV9Mock,
  useStressSignalsMock,
  useYieldRankingsMock,
  useStablecoinsMock,
  useMintBurnFlowsMock,
  supplyHistoryQueryOptionsMock,
  mintBurnFlowsCoinQueryOptionsMock,
  useCoinStatesMock,
} = vi.hoisted(() => ({
  useQueriesMock: vi.fn(),
  useDexLiquidityMock: vi.fn(),
  usePegSummaryMock: vi.fn(),
  useRedemptionBackstopsMock: vi.fn(),
  useReportCardsV9Mock: vi.fn(),
  useStressSignalsMock: vi.fn(),
  useYieldRankingsMock: vi.fn(),
  useStablecoinsMock: vi.fn(),
  useMintBurnFlowsMock: vi.fn(),
  supplyHistoryQueryOptionsMock: vi.fn(),
  mintBurnFlowsCoinQueryOptionsMock: vi.fn(),
  useCoinStatesMock: vi.fn(),
}));

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query");
  return {
    ...actual,
    useQueries: useQueriesMock,
  };
});

vi.mock("../api-hooks", () => ({
  useDepegResolver: () => ({ data: undefined }),
  useDexLiquidity: useDexLiquidityMock,
  usePegSummary: usePegSummaryMock,
  useRedemptionBackstops: useRedemptionBackstopsMock,
  useReportCardsV9: useReportCardsV9Mock,
  useStressSignals: useStressSignalsMock,
  useYieldRankings: useYieldRankingsMock,
}));

vi.mock("../use-stablecoins", () => ({
  useStablecoins: useStablecoinsMock,
  supplyHistoryQueryOptions: supplyHistoryQueryOptionsMock,
}));

vi.mock("../use-mint-burn-flows", () => ({
  useMintBurnFlows: useMintBurnFlowsMock,
  mintBurnFlowsCoinQueryOptions: mintBurnFlowsCoinQueryOptionsMock,
}));

vi.mock("../use-coin-states", () => ({ useCoinStates: useCoinStatesMock }));

import { useCompareDataModel } from "../use-compare-data-model";
import { ApiFetchError } from "@/lib/api";
import { COMPARE_COLORS } from "@/lib/compare-config";
import { STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS } from "@/lib/api-query-descriptors";
import type { TimeRangeOption } from "@/lib/chart-time-range";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { makePegSummaryCoin } from "@/test-utils/peg-summary-fixtures";
import { loadClientStablecoinDetail } from "@shared/lib/stablecoins/client-detail";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";

vi.mock("@shared/lib/stablecoins/client-detail", () => ({ loadClientStablecoinDetail: vi.fn() }));

function makeQueryResult(overrides: Record<string, unknown> = {}) {
  return {
    data: undefined,
    dataUpdatedAt: 0,
    error: null,
    meta: null,
    refetch: vi.fn().mockResolvedValue({ status: "success", error: null }),
    ...overrides,
  };
}

function renderComparison(initialProps = ["usdc-circle", "usdt-tether"]) {
  return renderHook((selectedIds) => useCompareDataModel({
    selectedIds, flowHours: 24, radarCohort: "peg", range: "all",
  }), { initialProps });
}

describe("useCompareDataModel", () => {
  beforeEach(() => {
    vi.mocked(loadClientStablecoinDetail).mockReset().mockResolvedValue(null);
    useQueriesMock.mockReset();
    useDexLiquidityMock.mockReset();
    usePegSummaryMock.mockReset();
    useRedemptionBackstopsMock.mockReset();
    useReportCardsV9Mock.mockReset();
    useStressSignalsMock.mockReset();
    useCoinStatesMock.mockReset().mockReturnValue({ byId: new Map(), liveReady: false });
    useYieldRankingsMock.mockReset();
    useStablecoinsMock.mockReset();
    useMintBurnFlowsMock.mockReset();
    supplyHistoryQueryOptionsMock.mockReset();
    mintBurnFlowsCoinQueryOptionsMock.mockReset();

    useQueriesMock.mockReturnValue([]);
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: [], fxFallbackRates: {} },
    }));
    usePegSummaryMock.mockReturnValue(makeQueryResult({
      data: { coins: [] },
    }));
    useDexLiquidityMock.mockReturnValue(makeQueryResult({
      data: {},
    }));
    useReportCardsV9Mock.mockReturnValue(makeQueryResult({
      data: { cards: [] },
    }));
    useRedemptionBackstopsMock.mockReturnValue(makeQueryResult({
      data: { coins: {} },
    }));
    useStressSignalsMock.mockReturnValue(makeQueryResult({
      data: { signals: {} },
    }));
    useYieldRankingsMock.mockReturnValue(makeQueryResult({
      data: { rankings: [] },
    }));
    useMintBurnFlowsMock.mockReturnValue(makeQueryResult({ data: { coins: [] } }));
    supplyHistoryQueryOptionsMock.mockReturnValue({});
    mintBurnFlowsCoinQueryOptionsMock.mockImplementation((id) => ({ queryKey: [id], retry: 2 }));
  });
  it.each([false, true])("isolates failed detail imports and fences superseded=%s batches", async (superseded) => {
    const ids = ["usdc-circle", "usdt-tether"];
    const detail = { ...CLIENT_TRACKED_META_BY_ID.get(ids[0])!, reserves: [] };
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    vi.mocked(loadClientStablecoinDetail).mockImplementation((id) => id === ids[0]
      ? pending.then(() => detail) : Promise.reject(new Error("detail import unavailable")));
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: ids.map((id) => makeStablecoin({ id })), fxFallbackRates: {} },
    }));
    const { result, rerender } = renderComparison(ids);
    expect(result.current.comparisonCoins.map((coin) => coin.meta))
      .toEqual(ids.map((id) => CLIENT_TRACKED_META_BY_ID.get(id)));
    if (superseded) {
      vi.mocked(loadClientStablecoinDetail).mockResolvedValue(null);
      await act(async () => rerender([ids[0]]));
    }
    await act(async () => { resolve(); await pending; });
    expect(result.current.comparisonCoins.map((coin) => coin.meta)).toEqual(superseded
      ? [CLIENT_TRACKED_META_BY_ID.get(ids[0])]
      : [detail, CLIENT_TRACKED_META_BY_ID.get(ids[1])]);
  });
  it("keeps the seven result reads off until two coins are selected", () => {
    const { result, rerender } = renderComparison([]);
    const metricHooks = [
      usePegSummaryMock, useDexLiquidityMock, useReportCardsV9Mock,
      useRedemptionBackstopsMock, useYieldRankingsMock, useStressSignalsMock,
    ];
    expect(useQueriesMock).toHaveBeenCalledWith({ queries: [] });
    for (const selectedIds of [[], ["usdc-circle"], ["usdc-circle", "usdt-tether"]]) {
      rerender(selectedIds);
      const enabled = selectedIds.length >= 2;
      for (const hook of metricHooks) expect(hook).toHaveBeenLastCalledWith({ enabled });
      expect(useMintBurnFlowsMock).toHaveBeenLastCalledWith(24, { enabled });
      expect(useCoinStatesMock).toHaveBeenLastCalledWith({ enabled: selectedIds.length > 0 });
      expect(result.current.freshnessQueries).toHaveLength(enabled ? 8 : 1);
    }
  });

  it("keeps notices and requires per-coin live observations to claim calm", () => {
    const selectedIds = ["iusd-initia", "usdc-circle"];
    useStablecoinsMock.mockReturnValue(makeQueryResult({ data: { peggedAssets: selectedIds.map((id) => makeStablecoin({ id })), fxFallbackRates: {} } }));
    const byId = new Map([["iusd-initia", [{ kind: "critical", notice: { type: "danger", title: "Halted" } }]]]);
    useCoinStatesMock.mockReturnValue({ byId, liveReady: false });
    const { result, rerender } = renderComparison(selectedIds);
    expect(result.current.comparisonCoins.map((coin) => coin.coinStates?.[0]?.kind ?? coin.coinStates)).toEqual(["critical", null]);
    expect(result.current.coinStatesById.get("iusd-initia")?.[0]?.kind).toBe("critical");
    useCoinStatesMock.mockReturnValue({ byId, liveReady: true });
    useStressSignalsMock.mockReturnValue(makeQueryResult({ data: { signals: { "usdc-circle": { band: "CALM" } } } }));
    rerender(selectedIds);
    expect(result.current.comparisonCoins[1]?.coinStates).toBeNull();
    usePegSummaryMock.mockReturnValue(makeQueryResult({ data: { coins: [makePegSummaryCoin()] } }));
    rerender(selectedIds);
    expect(result.current.comparisonCoins[1]?.coinStates).toEqual([]);
  });

  it("returns partial-failure freshness and symbol-bearing radar presentation models", () => {
    const stablecoinsMeta = { source: "stablecoins-fixture" };
    const dexError = new Error("liquidity unavailable");
    const reportCards = makeReportCardsV9Response({
      cards: [
        makeV9Card({ id: "usdc-circle" }),
        makeV9Card({ id: "usdt-tether" }),
      ],
    });
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: [], fxFallbackRates: {} },
      dataUpdatedAt: 101,
      meta: stablecoinsMeta,
    }));
    useDexLiquidityMock.mockReturnValue(makeQueryResult({
      data: {},
      error: dexError,
    }));
    useReportCardsV9Mock.mockReturnValue(makeQueryResult({
      data: reportCards,
      dataUpdatedAt: 202,
    }));

    const { result } = renderComparison();

    expect(result.current.freshnessQueries.map((query) => query.preset)).toEqual([
      "stablecoins",
      "pegSummary",
      "dexLiquidity",
      "reportCards",
      "redemptionBackstops",
      "yieldRankings",
      "stressSignals",
      "mintBurnFlows",
    ]);
    expect(result.current.freshnessQueries[0]).toMatchObject({
      dataUpdatedAt: 101,
      hasData: false,
      meta: stablecoinsMeta,
    });
    expect(result.current.hasPrimaryData).toBe(false);
    expect(result.current.globalError).toBe(dexError);
    expect(result.current.freshnessQueries[2]).toMatchObject({
      error: dexError,
      hasData: true,
    });
    expect(result.current.radarCards).toEqual([
      {
        card: reportCards.cards[0],
        identity: reportCards.safetyScoreIdentity,
        color: COMPARE_COLORS[0],
        symbol: "USDC",
      },
      {
        card: reportCards.cards[1],
        identity: reportCards.safetyScoreIdentity,
        color: COMPARE_COLORS[1],
        symbol: "USDT",
      },
    ]);
  });

  it("unwraps metadata-aware supply history before deriving comparison chart series", () => {
    useQueriesMock
      .mockReturnValueOnce([makeQueryResult({
        data: {
          data: [{ date: 1_700_000_000, circulatingUsd: 123 }],
          meta: { updatedAt: 1_700_000_000, ageSeconds: 0, status: "fresh" },
        },
      })])
      .mockReturnValueOnce([]);
    const { result } = renderComparison(["usdc-circle"]);
    expect(result.current.supplySeries).toEqual([
      expect.objectContaining({ id: "usdc-circle", data: [{ ts: 1_700_000_000_000, value: 123 }] }),
    ]);
  });

  it("requests a supply-history window that covers the chart range, including unbounded All", () => {
    const { rerender } = renderHook(
      ({ range }: { range: TimeRangeOption }) => useCompareDataModel({
        selectedIds: ["usdt-tether"], flowHours: 24, radarCohort: "peg", range,
      }),
      { initialProps: { range: "all" as TimeRangeOption } },
    );
    expect(supplyHistoryQueryOptionsMock).toHaveBeenLastCalledWith("usdt-tether", "all");

    rerender({ range: "1y" });
    expect(supplyHistoryQueryOptionsMock).toHaveBeenLastCalledWith("usdt-tether", 365);

    rerender({ range: "90d" });
    expect(supplyHistoryQueryOptionsMock).toHaveBeenLastCalledWith(
      "usdt-tether",
      STABLECOIN_DETAIL_SUPPLY_HISTORY_DAYS,
    );
  });

  it("skips unconfigured pairs and retains the selected color and zero for a covered peer", () => {
    const ids = ["susdt-spark", "susdc-spark"];
    const covered = "usdc-circle";
    useMintBurnFlowsMock.mockReturnValue(makeQueryResult({ data: {
      coins: [{ stablecoinId: covered, netFlow24hUsd: 0 }],
      publication: { legsScope: "non-admitted", admittedPairs: [[covered, "ethereum"]], legs: [] },
    } }));
    useQueriesMock.mockImplementation(({ queries }) => queries[0]?.queryKey ? [makeQueryResult({
      data: { data: { hourly: [{ hourTs: 12, netFlowUsd: 0, valuation: "complete" }] } },
    })] : []);
    const { result, rerender } = renderComparison(ids);
    expect(mintBurnFlowsCoinQueryOptionsMock).not.toHaveBeenCalled();
    expect(result.current.flowErrorNotice).toBeNull();
    rerender([ids[0], covered]);
    expect(mintBurnFlowsCoinQueryOptionsMock).toHaveBeenCalledExactlyOnceWith(covered, 24);
    expect(result.current.flowSeries).toMatchObject([{ id: covered, color: COMPARE_COLORS[1], data: [{ netFlowUsd: 0 }] }]);
    expect(result.current.flowCardData[0].netFlow24h.valueUsd).toBe(0);
    rerender([ids[0], "vusd-virtue"]);
    expect(mintBurnFlowsCoinQueryOptionsMock).toHaveBeenLastCalledWith("vusd-virtue", 24);
  });

  it("only suppresses retries for the per-coin handler's untracked response", async () => {
    const id = "usr-resolv";
    const untracked = new ApiFetchError("", 404, JSON.stringify({ error: `Stablecoin "${id}" is not tracked for mint/burn flows` }));
    const unsupported = makeQueryResult({ error: untracked, isError: true });
    const transient = makeQueryResult({ error: new Error("flow unavailable"), isError: true });
    useQueriesMock.mockImplementation(({ queries }) => queries[0]?.queryKey ? [unsupported, transient] : []);
    const { result } = renderComparison([id, "usdc-circle"]);
    const { retry, enabled } = useQueriesMock.mock.lastCall![0].queries[0];
    expect(enabled({ state: unsupported })).toBe(false);
    expect(enabled({ state: transient })).toBe(true);
    expect(retry(0, untracked)).toBe(false);
    expect(retry(0, new ApiFetchError("", 404, "Not found"))).toBe(true);
    expect(retry(1, transient.error)).toBe(true);
    expect(retry(2, transient.error)).toBe(false);
    expect(result.current.flowErrorNotice).toMatchObject({ error: transient.error, hasData: false });
    act(() => result.current.flowErrorNotice?.onRetry());
    await act(async () => { await result.current.handleRetry(); });
    expect(transient.refetch).toHaveBeenCalledTimes(2);
    expect(unsupported.refetch).not.toHaveBeenCalled();
  });

  it("keeps aggregate flow failure unavailable despite successful per-coin histories", () => {
    const error = new Error("aggregate unavailable");
    useMintBurnFlowsMock.mockReturnValue(makeQueryResult({ error, isError: true }));
    const histories = ["usdc-circle", "usdt-tether"].map(() => makeQueryResult({
      data: { data: { hourly: [{ hourTs: 1_700_000_000, netFlowUsd: 100, valuation: "complete" }] } },
    }));
    useQueriesMock.mockImplementation(({ queries }) => queries[0]?.queryKey ? histories : []);
    const { result } = renderComparison();
    expect(result.current.flowSeries).toHaveLength(2);
    expect(result.current.globalError).toBe(error);
    expect(result.current.flowCoverageCount).toBeNull();
    expect(result.current.freshnessQueries.find((query) => query.preset === "mintBurnFlows"))
      .toMatchObject({ error, hasData: false, dataUpdatedAt: 0 });
  });

  it("discloses a failed aggregate refresh with retained flow data and its producer metadata", () => {
    const error = new Error("aggregate refresh failed");
    const meta = { updatedAt: 1_700_000_000, status: "fresh" };
    useMintBurnFlowsMock.mockReturnValue(makeQueryResult({
      data: { coins: [] }, dataUpdatedAt: 1_700_000_010_000, meta, error, isError: true,
    }));
    const { result } = renderComparison();
    expect(result.current.globalError).toBe(error);
    expect(result.current.flowCoverageCount).toBeNull();
    expect(result.current.freshnessQueries.find((query) => query.preset === "mintBurnFlows"))
      .toMatchObject({ error, hasData: true, dataUpdatedAt: 1_700_000_010_000, meta });
  });

  it("stamps the flow generation from the producer meta, not the newest bucket start", () => {
    useMintBurnFlowsMock.mockReturnValue(makeQueryResult({
      data: { coins: [], updatedAt: 1_699_990_000 },
      meta: { updatedAt: 1_699_997_000, ageSeconds: 10, status: "fresh" },
    }));
    const { result } = renderComparison();
    expect(result.current.flowUpdatedAt).toBe(1_699_997_000);
  });

  it("reports one failed flow history while preserving another history and retrying both", () => {
    const error = new Error("USDC history failed");
    const histories = [
      makeQueryResult({ error, isError: true }),
      makeQueryResult({ data: { data: { hourly: [{ hourTs: 1_700_000_000, netFlowUsd: 100 }] } } }),
    ];
    useQueriesMock.mockImplementation(({ queries }) => queries[0]?.queryKey ? histories : []);
    const { result } = renderComparison();
    expect(result.current.flowSeries).toHaveLength(1);
    expect(result.current.flowErrorNotice).toMatchObject({ error, hasData: true });
    act(() => result.current.flowErrorNotice?.onRetry());
    for (const history of histories) expect(history.refetch).toHaveBeenCalledTimes(1);
  });

  it("stamps the share image from the oldest loaded producer generation", () => {
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: [makeStablecoin({ id: "usdc-circle" })], fxFallbackRates: {} },
      dataUpdatedAt: 9_000_000,
      meta: { updatedAt: 500, status: "fresh" },
    }));
    usePegSummaryMock.mockReturnValue(makeQueryResult({
      data: { coins: [] },
      dataUpdatedAt: 8_000_000,
      meta: { updatedAt: 400, status: "fresh" },
    }));
    useDexLiquidityMock.mockReturnValue(makeQueryResult({
      data: {},
      dataUpdatedAt: 7_000_000,
      meta: { updatedAt: 300, status: "fresh" },
    }));
    useReportCardsV9Mock.mockReturnValue(makeQueryResult({
      data: { cards: [] },
      dataUpdatedAt: 6_000_000,
      meta: { updatedAt: 200, status: "fresh" },
    }));

    const { result } = renderComparison(["usdc-circle"]);

    expect(result.current.shareAsOfUpdatedAt).toBe(200);
  });

  it("omits the share stamp when the stablecoins producer clock is unknown", () => {
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: [makeStablecoin({ id: "usdc-circle" })], fxFallbackRates: {} },
      dataUpdatedAt: 9_000_000,
      meta: { updatedAt: null, status: "unknown", reason: "producer-clock-unavailable" },
    }));
    usePegSummaryMock.mockReturnValue(makeQueryResult({
      data: { coins: [] },
      meta: { updatedAt: 400, status: "fresh" },
    }));
    useDexLiquidityMock.mockReturnValue(makeQueryResult({
      data: {},
      meta: { updatedAt: 300, status: "fresh" },
    }));
    useReportCardsV9Mock.mockReturnValue(makeQueryResult({
      data: { cards: [] },
      meta: { updatedAt: 200, status: "fresh" },
    }));

    const { result } = renderComparison(["usdc-circle"]);

    expect(result.current.shareAsOfUpdatedAt).toBeNull();
  });

  it("keeps an unknown loaded producer clock from overstating the share generation", () => {
    useStablecoinsMock.mockReturnValue(makeQueryResult({
      data: { peggedAssets: [makeStablecoin({ id: "usdc-circle" })], fxFallbackRates: {} },
      meta: { updatedAt: 500, status: "fresh" },
    }));
    usePegSummaryMock.mockReturnValue(makeQueryResult({
      data: { coins: [] },
      meta: { updatedAt: 400, status: "fresh" },
    }));
    useDexLiquidityMock.mockReturnValue(makeQueryResult({
      data: {},
      meta: { updatedAt: null, status: "unknown", reason: "producer-clock-unavailable" },
    }));
    useReportCardsV9Mock.mockReturnValue(makeQueryResult({
      data: { cards: [] },
      meta: { updatedAt: 200, status: "fresh" },
    }));

    const { result } = renderComparison(["usdc-circle"]);

    expect(result.current.shareAsOfUpdatedAt).toBeNull();
  });

});
