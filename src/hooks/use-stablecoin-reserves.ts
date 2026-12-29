"use client";

import { useQuery, type QueryFunctionContext } from "@tanstack/react-query";
import { fetchStablecoinReserves } from "@/lib/api";
import { getPollingWindow } from "@/hooks/use-api-query";
import { RESERVES_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/reserves";
import type { QueryRefetchFn } from "@/lib/query-refetch-group";
import type { StablecoinReservesResponse } from "@shared/types/live-reserves";

// Fallback/live-stale responses use an accelerated recovery polling policy.
const { staleTime: RECOVERY_STALE_TIME, refetchInterval: RECOVERY_REFETCH_INTERVAL } = getPollingWindow(60 * 1000);

export type StablecoinReserveResult = Omit<StablecoinReservesResponse, "stablecoinId">;

function hasActiveSyncIssue(data: StablecoinReservesResponse | null | undefined): boolean {
  return data?.mode === "live" && !!data.sync && (data.sync?.status !== "ok" || data.sync?.uncertainWrite === true);
}

function reserveQueryStaleTime(
  liveStaleTime: number,
  query: { state: { data?: StablecoinReservesResponse | null } },
): number {
  return query.state.data?.mode === "live" && !hasActiveSyncIssue(query.state.data)
    ? liveStaleTime
    : RECOVERY_STALE_TIME;
}

function reserveQueryRefetchInterval(
  liveRefetchInterval: number,
  query: { state: { data?: StablecoinReservesResponse | null } },
): number {
  return query.state.data?.mode === "live" && !hasActiveSyncIssue(query.state.data)
    ? liveRefetchInterval
    : RECOVERY_REFETCH_INTERVAL;
}

export interface StablecoinReservesQueryState {
  reserveResult: StablecoinReserveResult | null;
  error: unknown | null;
  refetch: QueryRefetchFn;
  isFetching: boolean;
  isLoading: boolean;
  dataUpdatedAt: number;
}

function toReserveResult(response: StablecoinReservesResponse): StablecoinReserveResult {
  const { stablecoinId: _stablecoinId, ...reserveResult } = response;
  return reserveResult;
}

/**
 * Fetches resolved reserve presentation data for a stablecoin from the API.
 * Returns `reserveResult = null` only when the coin is not live-enabled or unknown to the worker.
 */
export function useStablecoinReserves(stablecoinId: string, enabled: boolean): StablecoinReservesQueryState {
  const descriptor = RESERVES_API_QUERY_DESCRIPTORS.stablecoinReserves(stablecoinId);
  const { staleTime: liveStaleTime, refetchInterval: liveRefetchInterval } = getPollingWindow(
    descriptor.producerIntervalMs,
  );
  const { data, error, refetch, isFetching, isLoading, dataUpdatedAt } = useQuery<StablecoinReservesResponse | null>({
    queryKey: descriptor.queryKey,
    queryFn: (context: QueryFunctionContext) => fetchStablecoinReserves(stablecoinId, { signal: context.signal }),
    enabled,
    staleTime: (query) => reserveQueryStaleTime(liveStaleTime, query),
    refetchInterval: (query) => reserveQueryRefetchInterval(liveRefetchInterval, query),
    retry: 1,
  });

  return {
    reserveResult: data ? toReserveResult(data) : null,
    error: error ?? null,
    refetch,
    isFetching,
    isLoading,
    dataUpdatedAt,
  };
}
