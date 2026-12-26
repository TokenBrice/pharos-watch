"use client";

import { useMemo } from "react";
import {
  infiniteQueryOptions,
  keepPreviousData,
  useQuery,
  type QueryFunctionContext,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { mergeAbortSignals } from "@shared/lib/abort-signals";
import { apiFetch, apiFetchWithMeta, SiteSessionRequiredError, type ApiContractMode, type ApiMeta } from "@/lib/api";
import { type SchemaLikeSource } from "@shared/lib/schema-like";
import { getPollingWindow } from "@/lib/api-query-polling";

export { getPollingWindow } from "@/lib/api-query-polling";

const DEFAULT_RETRY_DELAY = (attempt: number) => Math.min(1000 * 2 ** attempt, 10000);
/** A missing browser session is recovered by its own refetch, so retrying the read only repeats the wait. */
const retryUnlessSessionRequired = (retry: number | boolean) =>
  retry === false || retry === 0
    ? retry
    : (failureCount: number, error: Error): boolean =>
        !(error instanceof SiteSessionRequiredError) && (typeof retry === "number" ? failureCount < retry : retry);
const NO_CLEANUP = (): void => {};
type ApiQueryFunction<T> = (context?: Pick<QueryFunctionContext<readonly unknown[]>, "signal">) => Promise<T>;
type PollingQueryFunction<T> = (context: Pick<QueryFunctionContext<readonly unknown[]>, "signal">) => Promise<T>;

export interface PollingQueryControlOptions {
  enabled?: boolean;
  retry?: number | boolean;
  retryDelay?: (attempt: number) => number;
  staleTime?: number;
  refetchInterval?: number | false;
  /**
   * Opt in to TanStack's stale-while-revalidate behavior (M1): keeps the prior
   * query result visible while a refetch is in flight instead of dropping to
   * `undefined`. Only useful for hooks that power filter/sort surfaces, where a
   * full skeleton wipe between data sets is jarring. Default false.
   */
  keepPreviousData?: boolean;
}

export interface ApiQueryOptions<T> extends PollingQueryControlOptions {
  schema?: SchemaLikeSource<T>;
  fetchInit?: RequestInit;
  contractMode?: ApiContractMode;
}

/**
 * Fold TanStack's per-attempt signal into the caller's `fetchInit`. The merge is
 * disposed once the request settles so a long-lived caller signal does not
 * accumulate one listener per refetch.
 */
function mergeFetchInitSignal(
  fetchInit: RequestInit | undefined,
  signal: AbortSignal | undefined,
): { requestInit: RequestInit | undefined; dispose: () => void } {
  if (!signal) return { requestInit: fetchInit, dispose: NO_CLEANUP };
  if (!fetchInit) return { requestInit: { signal }, dispose: NO_CLEANUP };
  if (!fetchInit.signal || fetchInit.signal === signal) {
    return { requestInit: { ...fetchInit, signal }, dispose: NO_CLEANUP };
  }
  const merged = mergeAbortSignals([fetchInit.signal, signal]);
  return { requestInit: { ...fetchInit, signal: merged.signal }, dispose: merged.dispose };
}

export function createApiQueryFn<T>(
  path: string,
  schema?: SchemaLikeSource<T>,
  fetchInit?: RequestInit,
  contractMode?: ApiContractMode,
  queryKey?: readonly unknown[],
): ApiQueryFunction<T> {
  return async (context) => {
    const { requestInit, dispose } = mergeFetchInitSignal(fetchInit, context?.signal);
    try {
      return await apiFetch<T>(path, schema, requestInit, contractMode, { bootstrapQueryKey: queryKey });
    } finally {
      dispose();
    }
  };
}

function createApiQueryFnWithMeta<T>(
  path: string,
  schema?: SchemaLikeSource<T>,
  fetchInit?: RequestInit,
  contractMode?: ApiContractMode,
  queryKey?: readonly unknown[],
): ApiQueryFunction<{ data: T; meta: ApiMeta | null }> {
  return async (context) => {
    const { requestInit, dispose } = mergeFetchInitSignal(fetchInit, context?.signal);
    try {
      return await apiFetchWithMeta<T>(path, schema, requestInit, contractMode, { bootstrapQueryKey: queryKey });
    } finally {
      dispose();
    }
  };
}

export function createPollingQueryOptions<T>(
  key: readonly unknown[],
  queryFn: PollingQueryFunction<T>,
  cronInterval: number,
  opts?: PollingQueryControlOptions,
): UseQueryOptions<T, Error, T, readonly unknown[]> {
  const { staleTime, refetchInterval } = getPollingWindow(cronInterval);
  return {
    queryKey: key,
    queryFn,
    staleTime: opts?.staleTime ?? staleTime,
    refetchInterval: opts?.refetchInterval ?? refetchInterval,
    retry: retryUnlessSessionRequired(opts?.retry ?? 2),
    retryDelay: opts?.retryDelay ?? DEFAULT_RETRY_DELAY,
    enabled: opts?.enabled,
    placeholderData: opts?.keepPreviousData ? keepPreviousData : undefined,
  };
}

export function createApiPollingQueryOptions<T>(
  key: readonly unknown[],
  path: string,
  cronInterval: number,
  opts?: ApiQueryOptions<T>,
): UseQueryOptions<T, Error, T, readonly unknown[]> {
  return createPollingQueryOptions(
    key,
    createApiQueryFn(path, opts?.schema, opts?.fetchInit, opts?.contractMode, key),
    cronInterval,
    opts,
  );
}

export function createApiPollingQueryOptionsWithMeta<T>(
  key: readonly unknown[],
  path: string,
  cronInterval: number,
  opts?: ApiQueryOptions<T>,
): UseQueryOptions<{ data: T; meta: ApiMeta | null }, Error, { data: T; meta: ApiMeta | null }, readonly unknown[]> {
  return createPollingQueryOptions(
    key,
    createApiQueryFnWithMeta(path, opts?.schema, opts?.fetchInit, opts?.contractMode, key),
    cronInterval,
    opts,
  );
}

export function createApiInfinitePollingQueryOptions<TPage>(
  queryKey: readonly unknown[],
  producerIntervalMs: number,
  schema: SchemaLikeSource<TPage>,
  buildPath: (cursor: string | null) => string,
  getNextCursor: (page: TPage) => string | null | undefined,
) {
  const { staleTime, refetchInterval } = getPollingWindow(producerIntervalMs);
  return infiniteQueryOptions({
    queryKey,
    initialPageParam: null as string | null,
    staleTime,
    refetchInterval,
    retry: retryUnlessSessionRequired(2),
    queryFn: async ({ pageParam, signal }) =>
      apiFetchWithMeta<TPage>(
        buildPath(pageParam),
        schema,
        { signal },
      ),
    getNextPageParam: (lastPage) => getNextCursor(lastPage.data) ?? undefined,
  });
}

export function useCursorPages<
  TEvent,
  TPage extends { events: TEvent[]; nextCursor?: string | null },
>(pages: readonly { data: TPage; meta: ApiMeta | null }[] | undefined) {
  return useMemo(() => {
    const events = pages?.flatMap((page) => page.data.events) ?? [];
    return {
      events,
      nextCursor: pages?.[pages.length - 1]?.data.nextCursor ?? null,
      meta: pages?.[0]?.meta ?? null,
    };
  }, [pages]);
}

export function usePollingQuery<T>(
  key: readonly unknown[],
  queryFn: PollingQueryFunction<T>,
  cronInterval: number,
  opts?: PollingQueryControlOptions,
): UseQueryResult<T, Error> {
  return useQuery<T, Error>(createPollingQueryOptions(key, queryFn, cronInterval, opts));
}

export function createStaticQueryOptions<T>(
  key: readonly unknown[],
  queryFn: () => Promise<T>,
  opts?: {
    enabled?: boolean;
    retry?: number | boolean;
    retryDelay?: (attempt: number) => number;
    staleTime?: number;
  },
): UseQueryOptions<T, Error, T, readonly unknown[]> {
  return {
    queryKey: key,
    queryFn,
    staleTime: opts?.staleTime ?? Infinity,
    refetchInterval: false as const,
    enabled: opts?.enabled,
    retry: retryUnlessSessionRequired(opts?.retry ?? 1),
    retryDelay: opts?.retryDelay ?? DEFAULT_RETRY_DELAY,
  };
}

export interface ApiQueryWithMetaResult<T> extends Omit<
  UseQueryResult<{ data: T; meta: ApiMeta | null }, Error>,
  "data"
> {
  data: T | undefined;
  meta: ApiMeta | null;
}

export function unwrapApiQueryWithMetaResult<T>(
  query: UseQueryResult<{ data: T; meta: ApiMeta | null }, Error>,
): ApiQueryWithMetaResult<T> {
  const { data, ...rest } = query;
  return {
    ...rest,
    data: data?.data,
    meta: data?.meta ?? null,
  };
}
