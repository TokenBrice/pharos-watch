// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isCompleteAddress,
  resolveAddressCheck,
  parseFreezeWatchPageFilters,
  useFreezeWatchPageController,
} from "./view-model";
import { makeReportCardsV9Response, makeV9Card, makeV9Pillars } from "@/test/fixtures/safety-score-v9";

const {
  useBlacklistSummaryMock,
  useBlacklistEventsPageMock,
  replaceParamsMock,
  trackEventMock,
  trackSearchMock,
  useReportCardsV9Mock,
  useStablecoinsMock,
} = vi.hoisted(() => ({
  useBlacklistSummaryMock: vi.fn(),
  useBlacklistEventsPageMock: vi.fn(),
  replaceParamsMock: vi.fn(),
  trackEventMock: vi.fn(),
  trackSearchMock: vi.fn(),
  useReportCardsV9Mock: vi.fn(),
  useStablecoinsMock: vi.fn(),
}));

let currentSearch = "";

vi.mock("@/hooks/use-blacklist-events", () => ({
  useBlacklistSummary: useBlacklistSummaryMock,
  useBlacklistEventsPage: useBlacklistEventsPageMock,
}));

vi.mock("@/hooks/use-url-filters", () => ({
  useUrlFilters: () => {
    const search = currentSearch;
    return {
      searchParams: new URLSearchParams(search),
      replaceParams: (updater: (params: URLSearchParams) => void) => replaceParamsMock(updater, search),
    };
  },
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: trackEventMock,
  trackSearch: trackSearchMock,
}));

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: useStablecoinsMock,
}));

vi.mock("@/hooks/api-hooks", () => ({
  useReportCardsV9Table: useReportCardsV9Mock,
}));

describe("parseFreezeWatchPageFilters", () => {
  it("normalizes accepted values and falls back for invalid input", () => {
    const filters = parseFreezeWatchPageFilters(
      "?stablecoin=usdt&chain=tron&event=destroy&sortBy=event&sortDirection=asc&page=2&q=abc&status=yes",
    );

    expect(filters).toEqual({
      stablecoinFilter: "USDT",
      chainFilter: "tron",
      eventTypeFilter: "destroy",
      sortKey: "event",
      sortDirection: "asc",
      searchQuery: "abc",
      statusBucket: "yes",
    });
  });

  it("treats invalid filters and sentinel query values as defaults", () => {
    const filters = parseFreezeWatchPageFilters("?stablecoin=bad&page=0&q=all&status=unknown");

    expect(filters.stablecoinFilter).toBe("all");
    expect(filters).not.toHaveProperty("page");
    expect(filters.searchQuery).toBe("");
    expect(filters.statusBucket).toBeNull();
  });
});

describe("useFreezeWatchPageController", () => {
  beforeEach(() => {
    currentSearch = "?stablecoin=usdt&chain=tron&event=destroy&sortBy=event&sortDirection=asc&page=2&q=abc&status=yes";
    useBlacklistSummaryMock.mockReset();
    useBlacklistEventsPageMock.mockReset();
    replaceParamsMock.mockReset();
    trackEventMock.mockReset();
    trackSearchMock.mockReset();
    useReportCardsV9Mock.mockReset();
    useReportCardsV9Mock.mockReturnValue({
      data: { cards: [] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    useStablecoinsMock.mockReset();
    useStablecoinsMock.mockReturnValue({
      data: { peggedAssets: [] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });
    useBlacklistSummaryMock.mockReturnValue({
      data: {
        chains: [
          { id: "tron", name: "Tron" },
          { id: "ethereum", name: "Ethereum" },
        ],
        stats: { totalEvents: 2 },
        chart: null,
      },
      isLoading: false,
      error: null,
      dataUpdatedAt: 123,
      refetch: vi.fn(),
      meta: { preset: "blacklist" },
    });
    useBlacklistEventsPageMock.mockImplementation((params) => {
      return {
        data: {
          events: Array.from({ length: 50 }, (_, index) => ({ id: `evt-${index}` })),
          total: 120,
          nextCursor: params.cursor === "page-2" ? null : params.cursor === "page-1" ? "page-2" : "page-1",
        },
        isLoading: false,
        error: null,
        dataUpdatedAt: 456,
        refetch: vi.fn(),
        meta: { preset: "blacklist" },
        params,
      };
    });
    replaceParamsMock.mockImplementation((updater: (params: URLSearchParams) => void, search: string) => {
      const params = new URLSearchParams(search);
      updater(params);
      currentSearch = params.toString() ? `?${params.toString()}` : "";
    });
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it("derives cursor page state and resets navigation when URL ledger filters change", () => {
    const { result, rerender } = renderHook(() => useFreezeWatchPageController());
    expect(useBlacklistEventsPageMock).toHaveBeenCalledWith(expect.objectContaining({
      stablecoin: "USDT", chainId: "tron", eventType: "destroy", query: "abc",
      sortBy: "event", sortDirection: "asc", limit: 50, cursor: undefined, includeTotal: true,
    }));
    expect(result.current.clampedPage).toBe(1);
    expect(result.current.totalPages).toBe(3);
    expect(result.current.rangeStart).toBe(1);
    expect(result.current.rangeEnd).toBe(50);
    act(() => result.current.handleNextPage());
    expect(result.current.clampedPage).toBe(2);
    expect(useBlacklistEventsPageMock).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "page-1" }));
    act(() => result.current.handlePreviousPage());
    expect(result.current.clampedPage).toBe(1);
    act(() => result.current.handleNextPage());
    act(() => result.current.handleStablecoinChange("all"));
    rerender();
    expect(result.current.clampedPage).toBe(1);
    expect(useBlacklistEventsPageMock).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined }));
    // Returning to the original filter must stay on page 1 instead of resurrecting the old cursor stack.
    act(() => result.current.handleStablecoinChange("USDT"));
    rerender();
    expect(result.current.clampedPage).toBe(1);
    expect(useBlacklistEventsPageMock).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined }));
    act(() => result.current.handleStablecoinChange("all"));
    rerender();
    const nextSearch = new URLSearchParams(currentSearch);
    expect(nextSearch.get("stablecoin")).toBeNull();
    expect(nextSearch.get("page")).toBeNull();
    expect(nextSearch.get("q")).toBe("abc");
    act(() => result.current.handleSortChange("date", "desc"));
    rerender();
    expect(result.current.canPreviousPage).toBe(false);
  });

  it.each(["", "?stablecoin=USDT&chain=tron&event=destroy&sortBy=event&sortDirection=asc&q=abc&status=yes"])(
    "selects both lattice filters in one replacement and resets the cursor from %s",
    (search) => {
      currentSearch = search;
      const { result, rerender } = renderHook(() => useFreezeWatchPageController());
      act(() => result.current.handleNextPage());
      expect(result.current.page).toBe(2);
      useBlacklistEventsPageMock.mockClear();
      act(() => result.current.handleLatticeSelection({ stablecoin: "USDC", chainId: "ethereum" }));
      expect(replaceParamsMock).toHaveBeenCalledOnce();
      rerender();
      const params = new URLSearchParams(currentSearch);
      expect(params.get("stablecoin")).toBe("USDC");
      expect(params.get("chain")).toBe("ethereum");
      expect(params.get("event")).toBe(search ? "destroy" : null);
      expect(params.get("q")).toBe(search ? "abc" : null);
      expect(params.get("status")).toBe(search ? "yes" : null);
      expect(result.current.page).toBe(1);
      expect(result.current.canPreviousPage).toBe(false);
      expect(useBlacklistEventsPageMock.mock.calls.every(([query]) =>
        query.stablecoin === "USDC" && query.chainId === "ethereum" && query.cursor === undefined,
      )).toBe(true);
      expect(trackEventMock).toHaveBeenCalledWith("filter_applied", {
        page: "freezewatch", filter_type: "stablecoin", filter_value: "USDC",
      });
      expect(trackEventMock).toHaveBeenCalledWith("filter_applied", {
        page: "freezewatch", filter_type: "chain", filter_value: "ethereum",
      });
    },
  );

  it("keeps the three critical freshness clocks bound to their own source and excludes optional reportCards", () => {
    const supplyMeta = { updatedAt: 1_700_000_000, status: "fresh", freshBudgetSec: 900, degradedBudgetSec: 1800 };
    const scoreMeta = { updatedAt: 1_699_900_000, status: "stale", freshBudgetSec: 86400 };
    const supplyError = new Error("supply refresh failed");
    const scoreError = new Error("scores refresh failed");
    useStablecoinsMock.mockReturnValue({
      data: { peggedAssets: [] }, dataUpdatedAt: 901, isLoading: false,
      error: supplyError, meta: supplyMeta, refetch: vi.fn(),
    });
    useReportCardsV9Mock.mockReturnValue({
      data: { cards: [] }, dataUpdatedAt: 902, isLoading: false,
      error: scoreError, meta: scoreMeta, refetch: vi.fn(),
    });
    const { result, rerender } = renderHook(() => useFreezeWatchPageController());
    const lanes = result.current.freshnessQueries;
    expect(lanes).toHaveLength(3);
    expect(lanes).toMatchObject([
      { preset: "blacklist", dataUpdatedAt: 123, error: null, hasData: true },
      { preset: "blacklist", dataUpdatedAt: 456, error: null, hasData: true },
      { preset: "stablecoins", dataUpdatedAt: 901, error: supplyError, hasData: true, isLoading: false },
    ]);
    expect(lanes[2].meta).toBe(supplyMeta);
    expect(lanes[2].catchUp).toBeUndefined();
    useStablecoinsMock.mockReturnValue({
      ...useStablecoinsMock.mock.results.at(-1)?.value, dataUpdatedAt: 999,
    });
    rerender();
    expect(result.current.freshnessQueries[2]).toMatchObject({ dataUpdatedAt: 999, meta: supplyMeta });
  });

  it("debounces search updates and scrolls the drilldown when the status bucket changes", () => {
    vi.useFakeTimers();
    const drilldownEl = document.createElement("div");
    drilldownEl.scrollIntoView = vi.fn();
    const drilldownRef = { current: drilldownEl };
    const { result, rerender } = renderHook(() => useFreezeWatchPageController(undefined, drilldownRef));

    act(() => {
      result.current.handleSearchChange("0xdeadbeef");
    });
    expect(result.current.searchInput).toBe("0xdeadbeef");
    expect(trackSearchMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(trackSearchMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(trackSearchMock).toHaveBeenCalledWith("freezewatch", "0xdeadbeef".length);
    expect(new URLSearchParams(currentSearch).get("q")).toBe("0xdeadbeef");

    currentSearch = "?status=possible";
    act(() => {
      rerender();
    });
    expect(drilldownEl.scrollIntoView).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });

  it.each([false, true])("keeps pending search current across navigation (browser: %s)", (browser) => {
    vi.useFakeTimers();
    try {
      currentSearch = "?coin=usdt&chainId=tron&page=2&q=abc&keep=yes";
      const { result, rerender } = renderHook(() => useFreezeWatchPageController());
      act(() => result.current.handleNextPage());
      act(() => result.current.handleSearchChange("address"));
      act(() => vi.advanceTimersByTime(299));
      if (browser) currentSearch = "?coin=usdt&chainId=ethereum&q=back&keep=yes";
      else act(() => result.current.handleChainChange("ethereum"));
      rerender();
      act(() => vi.advanceTimersByTime(1));
      rerender();
      const params = new URLSearchParams(currentSearch);
      expect(result.current.chainFilter).toBe("ethereum");
      expect(result.current.searchInput).toBe(browser ? "back" : "address");
      expect(params.get("q")).toBe(browser ? "back" : "address");
      expect(params.get("coin")).toBe("usdt");
      expect(params.get("keep")).toBe("yes");
      expect(params.get("page")).toBeNull();
      expect(result.current.page).toBe(1);
      expect(useBlacklistEventsPageMock).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined }));
      expect(replaceParamsMock).toHaveBeenCalledTimes(browser ? 0 : 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("walks beyond the former 25000 offset cap with cursors and keeps the exact total", () => {
    currentSearch = "?page=999";
    useBlacklistEventsPageMock.mockImplementation((params) => {
      expect(params).not.toHaveProperty("offset");
      const index = params.cursor ? Number(params.cursor.slice("cursor-".length)) : 0;
      return {
        data: {
          events: Array.from({ length: 50 }, (_, i) => ({ id: `evt-${index * 50 + i}` })),
          total: 30_000, totalExact: true, nextCursor: index < 599 ? `cursor-${index + 1}` : null,
        },
        isLoading: false, error: null, dataUpdatedAt: 456, refetch: vi.fn(),
      };
    });
    const { result } = renderHook(() => useFreezeWatchPageController());
    expect(result.current.page).toBe(1);
    for (let i = 0; i < 501; i++) act(() => result.current.handleNextPage());
    expect(result.current.page).toBe(502);
    expect(result.current.events[0].id).toBe("evt-25050");
    expect(result.current.total).toBe(30_000);
    expect(result.current.totalPages).toBe(600);
    expect(result.current.rangeStart).toBe(25_051);
    act(() => result.current.handlePreviousPage());
    expect(result.current.events[0].id).toBe("evt-25000");
  });

  it("returns zero range bounds when total is 0", () => {
    useBlacklistEventsPageMock.mockReturnValue({
      data: { events: [], total: 0 },
      isLoading: false,
      error: null,
      dataUpdatedAt: 456,
      refetch: vi.fn(),
      meta: { preset: "blacklist" },
    });
    const { result } = renderHook(() => useFreezeWatchPageController());
    expect(result.current.rangeStart).toBe(0);
    expect(result.current.rangeEnd).toBe(0);
  });

  it("projects the V9 score into the freezewatch drilldown row, not the legacy weighted-pillar mean", () => {
    const bindingCap = {
      kind: "parent",
      limit: 61,
      source: "parent" as const,
      reason: "The required parent limits the published score.",
      binding: true,
    };
    // The legacy weighted-pillar mean (qualityScore 88) and the V9 post-cap
    // published score (61) diverge; the drilldown row must carry the V9 one.
    const response = makeReportCardsV9Response({
      cards: [
        makeV9Card({
          id: "shared-freezewatch-asset",
          score: 61,
          grade: "C+",
          qualityScore: 88,
          pegAdjustedScore: 88,
          pillars: makeV9Pillars({ backing: 86, exit: 88, control: 90 }),
          caps: [bindingCap],
          bindingCap,
          dependencies: {
            serial: [{ upstreamAssetId: "required-parent", score: 61, blocked: false, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [] }],
            basket: [], cycleBlocked: false, reasonCodes: [],
          },
        }),
      ],
    });

    useReportCardsV9Mock.mockReturnValue({ data: response, isLoading: false });
    const { result } = renderHook(() => useFreezeWatchPageController());

    const row = result.current.reportCardMap?.["shared-freezewatch-asset"];
    expect(row?.score).toBe(61);
    expect(row?.grade).toBe("C+");
    expect(row?.pillars.backing.score).toBe(86);
    expect(row?.pillars.exit.score).toBe(88);
    expect(row?.pillars.control.score).toBe(90);
    expect(row?.weakestPillar).toEqual({ pillar: "backing", score: 86 });
    expect(row?.bindingCapReason).toBe(bindingCap.reason);
  });

  it("threads support-query failures into the page error and exposes the support retry", () => {
    const stablecoinsError = new Error("stablecoin list unavailable");
    const refetchStablecoins = vi.fn();
    const refetchReportCards = vi.fn();
    useStablecoinsMock.mockReturnValue({ data: undefined, isLoading: false, error: stablecoinsError, refetch: refetchStablecoins });
    useReportCardsV9Mock.mockReturnValue({ data: undefined, isLoading: false, error: new Error("report cards unavailable"), refetch: refetchReportCards });
    const { result } = renderHook(() => useFreezeWatchPageController());
    expect([result.current.error, result.current.stablecoinsError, result.current.blacklistStatusBuckets]).toEqual([stablecoinsError, stablecoinsError, null]);
    result.current.refetchSupport();
    expect(refetchStablecoins).toHaveBeenCalledOnce();
    expect(refetchReportCards).toHaveBeenCalledOnce();
  });

  it("does not raise a page-top error when optional reportCards fails while core reads resolve", () => {
    useReportCardsV9Mock.mockReturnValue({ data: undefined, isLoading: false, error: new Error("report cards unavailable"), refetch: vi.fn() });
    const { result } = renderHook(() => useFreezeWatchPageController());
    expect([result.current.error, result.current.stablecoinsError]).toEqual([null, null]);
  });

  it("auto-clears conflicting ledger filters when running a complete address check and supports resetting all filters", () => {
    currentSearch = "?stablecoin=usdt&chain=tron&event=destroy&sortBy=event&sortDirection=asc";
    const fullAddress = "0x" + "cd".repeat(20);
    const { result, rerender } = renderHook(() => useFreezeWatchPageController());
    act(() => result.current.handleHeroAddressChange(fullAddress));
    rerender();
    const params = new URLSearchParams(currentSearch);
    expect(["q", "stablecoin", "chain", "event", "sortBy", "sortDirection"].map((k) => params.get(k)))
      .toEqual([fullAddress, null, null, null, null, null]);
    expect(result.current.filtersClearedForAddressCheck).toBe(true);
    act(() => result.current.handleResetFilters());
    rerender();
    expect([currentSearch, result.current.searchInput, result.current.filtersClearedForAddressCheck]).toEqual(["", "", false]);
  });

  it("forwards the chain id when the summary (and its chain-name lookup) is unavailable", () => {
    currentSearch = "?chain=tron";
    useBlacklistSummaryMock.mockReturnValue({ data: undefined, isLoading: false, error: new Error("HTTP 503"), refetch: vi.fn() });
    const { result } = renderHook(() => useFreezeWatchPageController());
    const pageParams = useBlacklistEventsPageMock.mock.calls.at(-1)?.[0];
    expect(result.current.chainFilter).toBe("tron");
    expect(pageParams).toMatchObject({ chainId: "tron" });
    expect(pageParams).not.toHaveProperty("chainName");
  });

  it("forwards an unresolved chain id instead of silently querying every chain", () => {
    currentSearch = "?chain=bogus";
    const { result } = renderHook(() => useFreezeWatchPageController());
    expect(result.current.chainFilter).toBe("bogus");
    expect(useBlacklistEventsPageMock).toHaveBeenLastCalledWith(expect.objectContaining({ chainId: "bogus" }));
  });

  it("removes stale chainId alias when updating the chain filter", () => {
    currentSearch = "?chainId=ethereum&page=2";
    const { result, rerender } = renderHook(() => useFreezeWatchPageController());
    expect(result.current.chainFilter).toBe("ethereum");
    act(() => result.current.handleChainChange("all"));
    let nextParams = new URLSearchParams(currentSearch);
    expect([nextParams.get("chain"), nextParams.get("chainId"), nextParams.get("page")]).toEqual([null, null, null]);
    currentSearch = "?chainId=ethereum";
    rerender();
    act(() => result.current.handleChainChange("tron"));
    nextParams = new URLSearchParams(currentSearch);
    expect([nextParams.get("chain"), nextParams.get("chainId")]).toEqual(["tron", null]);
  });
});

const tron = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
it.each([["0x" + "a".repeat(40), true], [tron, true], ["0x" + "a".repeat(39), false], [tron.replace("Hq", "HQ"), false]])(
  "isCompleteAddress %s", (v, ok) => expect(isCompleteAddress(v)).toBe(ok));

it("rejects a case typo in the Tron checker and suppresses client-aged stale verdicts", () => {
  const events = [{ address: tron, stablecoin: "USDT", timestamp: 1 }];
  const nowSec = 1_700_000_000;
  const freshMeta = { status: "fresh", updatedAt: nowSec, ageSeconds: 0, freshBudgetSec: 60, degradedBudgetSec: 120 } as const;
  expect(resolveAddressCheck({ query: tron.replace("Hq", "HQ"), settled: true, meta: freshMeta, total: 1, events, nowMs: nowSec * 1000 })).toBeNull();
  expect(resolveAddressCheck({ query: tron, settled: true, meta: freshMeta, total: 0, events: [], nowMs: (nowSec + 121) * 1000 })).toBeNull();
  expect(resolveAddressCheck({ query: tron, settled: true, meta: freshMeta, total: 0, events: [], nowMs: (nowSec + 60) * 1000 })).toEqual({ kind: "none" });
});
