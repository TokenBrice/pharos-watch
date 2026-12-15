"use client";

import { useQuery } from "@tanstack/react-query";
import { HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR } from "@/lib/api-query-domains/homepage-snapshot";
import { STABILITY_INDEX_QUERY_DESCRIPTOR } from "@/lib/api-query-domains/stability-light";
import {
  createApiPollingQueryOptions,
  createApiPollingQueryOptionsWithMeta,
  unwrapApiQueryWithMetaResult,
  type ApiQueryOptions,
} from "./use-api-query";

export function useHomepageSnapshot() {
  const { queryKey, path, producerIntervalMs, schema } = HOMEPAGE_SNAPSHOT_QUERY_DESCRIPTOR;
  return useQuery(createApiPollingQueryOptions(queryKey, path, producerIntervalMs, { schema }));
}

export function useStabilityIndex(overrides?: Omit<ApiQueryOptions<unknown>, "schema" | "contractMode">) {
  const { queryKey, path, producerIntervalMs, schema } = STABILITY_INDEX_QUERY_DESCRIPTOR;
  const query = useQuery(createApiPollingQueryOptionsWithMeta(queryKey, path, producerIntervalMs, { ...overrides, schema }));
  return unwrapApiQueryWithMetaResult(query);
}
