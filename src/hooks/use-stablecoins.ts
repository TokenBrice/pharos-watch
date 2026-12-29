"use client";

import { useQuery } from "@tanstack/react-query";
import type { StablecoinListResponse, StablecoinMcapsResponse, SupplyHistoryPoint } from "@shared/types/supply";
import type { SupplyHistoryWindow } from "@shared/lib/api-query-history";
import {
  createRegisteredApiPollingQueryOptions,
  useRegisteredApiQuery,
  type QueryControlOverrides,
} from "./api-hooks";
import { unwrapApiQueryWithMetaResult } from "./use-api-query";
import { SUPPLY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/supply";

export type { SupplyHistoryPoint } from "@shared/types/supply";

export function useStablecoins(overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<StablecoinListResponse>(
    SUPPLY_API_QUERY_DESCRIPTORS.stablecoins,
    {
      // M1: home + screener filter/sort the cached list client-side, so keep the
      // prior payload visible during the 15-min background refetch instead of
      // wiping to a skeleton. The RefreshingBar signals the in-flight refresh.
      keepPreviousData: true,
      ...overrides,
    },
  );
}

export function useStablecoinMcaps(overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<StablecoinMcapsResponse>(
    SUPPLY_API_QUERY_DESCRIPTORS.stablecoinMcaps,
    {
      keepPreviousData: true,
      ...overrides,
    },
  );
}

export function supplyHistoryQueryOptions(
  id: string,
  window?: SupplyHistoryWindow,
  overrides?: QueryControlOverrides,
) {
  return createRegisteredApiPollingQueryOptions<SupplyHistoryPoint[]>(
    SUPPLY_API_QUERY_DESCRIPTORS.supplyHistory(id, window),
    { enabled: !!id, ...overrides },
  );
}

export function useSupplyHistory(
  id: string,
  window?: SupplyHistoryWindow,
  overrides?: QueryControlOverrides,
) {
  const query = unwrapApiQueryWithMetaResult(useQuery(supplyHistoryQueryOptions(id, window, overrides)));
  const meta = query.meta ?? {
    updatedAt: null,
    ageSeconds: null,
    status: "unknown" as const,
    reason: "producer-timestamp-unavailable",
  };

  return {
    data: query.data ?? [],
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isFetchedAfterMount: query.isFetchedAfterMount,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    dataUpdatedAt: query.dataUpdatedAt,
    meta,
  };
}
