// @vitest-environment jsdom

import { cleanupFrontendTest, queryWrapper } from "@/test-utils/frontend";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { describe, expect, it, afterEach, vi } from "vitest";
import { useQuerySlice, type QueryResultLike } from "@/hooks/use-query-slice";
import type { ApiMeta } from "@/lib/api";
import { QueryClient } from "@tanstack/react-query";
import { DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC, DEPENDENCY_SCENARIOS_INTERVAL_MS, type DependencyScenariosResponse } from "@shared/types/dependency-scenarios";
import { useDependencyScenarios } from "../use-dependency-scenarios";
import { selectDependencyScenario } from "@/app/dependency-map/dependency-scenario-view";
import * as apiQuery from "../use-api-query";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import { makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";
import { makeDeliveryOnlyYieldResponse } from "@/components/__tests__/yield-detail.test-support";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import { useYieldRankings, useYieldRankingsSummary } from "../api-hooks";
import { useLiveYieldRankings } from "../use-live-yield-rankings";

const META: ApiMeta = { updatedAt: 1_700_000_000, ageSeconds: 12, status: "fresh" };

/** Mirrors TanStack v5: a fresh result object on every render, stable field references. */
function makeQueryResult<TData>(overrides: Partial<QueryResultLike<TData>> = {}): QueryResultLike<TData> {
  return {
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    dataUpdatedAt: 0,
    meta: null,
    ...overrides,
  };
}

function useOptionalQueryGroup(enabled: boolean) {
  const optional = useQuerySlice({ dataUpdatedAt: 0, enabled });
  return useMemo(() => ({ optional }), [optional]);
}

function useQueryPair<TList, TPeg>(listQuery: QueryResultLike<TList>, pegQuery: QueryResultLike<TPeg>) {
  const list = useQuerySlice(listQuery);
  const peg = useQuerySlice(pegQuery);
  return useMemo(() => ({ list, peg }), [list, peg]);
}

describe("useQuerySlice", () => {
  it("produces a new identity when exactly one transported field changes", () => {
    const stableData = { n: 1 };
    const stableError = new Error("stable");
    const baseline: QueryResultLike<{ n: number }> = {
      data: stableData,
      isLoading: true,
      isError: true,
      error: stableError,
      dataUpdatedAt: 1,
      meta: META,
    };
    const { result, rerender } = renderHook(
      (props: QueryResultLike<{ n: number }>) => useQuerySlice(makeQueryResult(props)),
      { initialProps: baseline },
    );

    const baselineSlice = result.current;
    expect(baselineSlice.data).toBe(stableData);
    expect(baselineSlice.error).toBe(stableError);
    expect(baselineSlice.meta).toBe(META);

    // Change one input at a time so a new reference cannot mask a missing dependency.
    for (const changed of [
      { data: { n: 2 } },
      { dataUpdatedAt: 2 },
      { isLoading: false },
      { isError: false },
      { error: null },
      { meta: null },
    ] satisfies Partial<QueryResultLike<{ n: number }>>[]) {
      rerender({ ...baseline, ...changed });
      expect(result.current).not.toBe(baselineSlice);
      expect(result.current).toMatchObject(changed);

      // Unmoved members keep their exact identities across the rebuild.
      if (!("data" in changed)) expect(result.current.data).toBe(stableData);
      if (!("error" in changed)) expect(result.current.error).toBe(stableError);
      if (!("meta" in changed)) expect(result.current.meta).toBe(META);
    }
  });
});

describe("caller-local query groups", () => {
  it("preserves query enablement and updates it even when transport fields are unchanged", () => {
    const { result, rerender } = renderHook(
      ({ enabled }) => useOptionalQueryGroup(enabled),
      { initialProps: { enabled: false } },
    );

    expect(result.current.optional).toHaveProperty("enabled", false);
    const first = result.current;
    rerender({ enabled: true });
    expect(result.current).not.toBe(first);
    expect(result.current.optional).toHaveProperty("enabled", true);
  });

  it("keeps the container and every member stable while inputs are unchanged", () => {
    const listData = { peggedAssets: [] };
    const pegData = { coins: [] };
    const { result, rerender } = renderHook(() =>
      useQueryPair(
        makeQueryResult({ data: listData, dataUpdatedAt: 10, meta: META }),
        makeQueryResult({ data: pegData, dataUpdatedAt: 20 }),
      ),
    );

    const first = result.current;
    rerender();

    expect(result.current).toBe(first);
    expect(result.current.list).toBe(first.list);
    expect(result.current.peg).toBe(first.peg);
  });
});

describe("Dependency scenarios", () => {
  afterEach(() => { cleanupFrontendTest(); vi.restoreAllMocks(); });

  it("withdraws cached current numbers at the artifact budget before the next fetch", () => {
    const pollingOptions = vi.spyOn(apiQuery, "createApiPollingQueryOptions");
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const data: DependencyScenariosResponse = { artifact: { schemaVersion: 2, sourcePublicationGenerationId: "pub", sourceBaseInputGenerationId: `report-cards-input:v1:${"a".repeat(64)}`, methodologyVersion: "10.01", evaluationBuildDigest: "b".repeat(64), computedAtSec: 990, cohort: { rootIds: [], selection: "Top direct exposure" }, scenarios: [] }, freshness: { status: "current", reason: null, ageSec: 10, budgetSec: DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC, sourcePublicationGenerationId: "pub", acceptedPublicationGenerationId: "pub" } };
    client.setQueryData(["dependency-scenarios", "v2"], data);
    const Wrapper = queryWrapper(client);
    const { result } = renderHook(() => {
      const query = useDependencyScenarios();
      return selectDependencyScenario(query.data, [], "", "pub", query.isError, query.nowSec);
    }, { wrapper: Wrapper });
    expect(result.current.current).toBe(true);
    expect(pollingOptions).toHaveBeenCalledWith(
      ["dependency-scenarios", "v2"], expect.any(String), DEPENDENCY_SCENARIOS_INTERVAL_MS,
      expect.objectContaining({ enabled: true }),
    );
    const options = pollingOptions.mock.results[0]?.value;
    expect(options?.staleTime).toBe(DEPENDENCY_SCENARIOS_INTERVAL_MS);
    expect(options?.refetchInterval).toBe(2 * DEPENDENCY_SCENARIOS_INTERVAL_MS);
    act(() => { vi.advanceTimersByTime((DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC - 10) * 1000 + 1); });
    expect(result.current.current).toBe(false);
    expect(result.current.showNumbers).toBe(false);
    expect(result.current.state).toContain("Artifact exceeds its freshness budget");
    client.clear();
  });
});

function summaryPayload(topId: string): YieldRankingsSummaryResponse {
  return projectYieldRankingsSummary({
    rankings: [
      makeYieldRanking({
        id: topId,
        symbol: topId === "usdc-circle" ? "USDC" : "USDT",
        name: topId === "usdc-circle" ? "USD Coin" : "Tether USD",
      }),
    ],
    riskFreeRate: 4.25,
    scalingFactor: 1,
    medianApy: 5,
    updatedAt: 1_776_000_000,
    warnings: [],
  });
}

describe("useYieldRankingsSummary", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["defillama", "defillama-auto"] as const)("preserves %s rows without scoring them on a batch clock", (dataSource) => {
    const now = 1_776_000_000;
    vi.useFakeTimers({ now: now * 1000 });
    const data = makeDeliveryOnlyYieldResponse();
    const row = data.rankings[0]!;
    row.dataSource = dataSource;
    row.provenance!.sourceKey = `${dataSource}:test`;
    data.provenance!.dlPools = { mode: "dex-cache", updatedAt: now, ageSeconds: 0, poolCount: 1, fallbackMode: null };
    const client = new QueryClient();
    client.setQueryData(FRONTEND_API_QUERY_DESCRIPTORS.yieldRankings.queryKey, { data, meta: null });
    const { result } = renderHook(() => useLiveYieldRankings(useYieldRankings()), { wrapper: queryWrapper(client) });
    act(() => { vi.advanceTimersByTime(50); }); // Allow both hydration frames to run before restoring real timers.
    expect(result.current.data?.rankings[0]).toMatchObject({
      dataSource, currentApy: row.currentApy, pharosYieldScore: null, pysNullReason: "source-freshness-unknown",
    });
  });

  it("withdraws delivery-only scores from both cached live queries at the row deadline", () => {
    vi.useFakeTimers({ now: 1_776_000_000_000 });
    const peer = makeYieldRanking({ id: "usdt-tether", liveRank: 2, rankChangeAttribution: {
      previousRank: 3, rankDelta: 1, previousPys: 48, pysDelta: 2, primaryDriver: "apy", driverContributions: {},
    } });
    const data = makeDeliveryOnlyYieldResponse([peer]);
    const client = new QueryClient();
    const { yieldRankings, yieldRankingsSummary } = FRONTEND_API_QUERY_DESCRIPTORS;
    client.setQueryData(yieldRankings.queryKey, { data, meta: null });
    client.setQueryData(yieldRankingsSummary.queryKey, { data: projectYieldRankingsSummary(data), meta: null });
    const { result } = renderHook(() => [
      useLiveYieldRankings(useYieldRankings()), useLiveYieldRankings(useYieldRankingsSummary()),
    ] as const, { wrapper: queryWrapper(client) });

    act(() => { vi.advanceTimersByTime(50); });
    act(() => { vi.advanceTimersByTime(2949); });
    for (const query of result.current) expect(query.data?.rankings[0]?.pharosYieldScore).toBe(64);
    expect(result.current[0].data?.rankings[1]?.rankChangeAttribution?.rankDelta).toBe(1);
    expect(result.current[1].data?.rankings[1]?.rankDelta).toBe(1);
    act(() => { vi.advanceTimersByTime(1); });
    for (const query of result.current) {
      expect(query.data?.rankings).toMatchObject([
        { id: peer.id, pharosYieldScore: 50 },
        { id: "usdc-circle", pharosYieldScore: null, pysNullReason: "source-stale" },
      ]);
    }
    expect(result.current[0].data?.rankings[0]).toMatchObject({ liveRank: 1, rankChangeAttribution: undefined });
    expect(result.current[0].data?.rankings[1]?.provenance).toMatchObject({
      sourceAgeSeconds: null, scoreQualification: "NR", scoreQualified: false,
    });
    expect(result.current[1].data?.rankings[0]?.rankDelta).toBeUndefined();
    expect(client.getQueryData(yieldRankings.queryKey)).toMatchObject({ data });
  });

  it("keeps the previous rankings visible until a pending refetch replaces them", async () => {
    let fetchCount = 0;
    let releaseSecondFetch: ((payload: YieldRankingsSummaryResponse) => void) | null = null;
    mockFetch([
      {
        match: "/api/yield-rankings?projection=summary&sourceClock=1",
        respond: () => {
          fetchCount += 1;
          if (fetchCount === 1) return { body: summaryPayload("usdc-circle") };
          return new Promise<{ body: YieldRankingsSummaryResponse }>((resolve) => {
            releaseSecondFetch = (payload) => resolve({ body: payload });
          });
        },
      },
    ], { requireMatch: true });

    const wrapper = queryWrapper(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const { result } = renderHook(() => useLiveYieldRankings(useYieldRankingsSummary()), { wrapper });

    await waitFor(() => expect(result.current.data?.rankings[0]?.id).toBe("usdc-circle"));

    // A second fetch hangs; the served rankings must stay visible meanwhile.
    act(() => {
      void result.current.refetch();
    });
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.data?.rankings[0]?.id).toBe("usdc-circle");

    act(() => {
      releaseSecondFetch?.(summaryPayload("usdt-tether"));
    });
    await waitFor(() => expect(result.current.data?.rankings[0]?.id).toBe("usdt-tether"));
    expect(result.current.isFetching).toBe(false);
  });
});
