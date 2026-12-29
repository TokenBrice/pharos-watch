"use client";

import { useState, useCallback } from "react";
import { useUrlFilters } from "@/hooks/use-url-filters";
import type { SortDirection, SortState } from "@/lib/table-comparator";

export type { SortDirection, SortState } from "@/lib/table-comparator";

export type AriaSortValue = "ascending" | "descending" | "none";

export function getAriaSort(
  currentSortKey: string,
  sortDirection: SortDirection,
  columnKey: string,
): AriaSortValue {
  if (currentSortKey !== columnKey) return "none";
  return sortDirection === "asc" ? "ascending" : "descending";
}

export interface UseSortReturn<K extends string> {
  sortKey: K;
  sortDirection: SortDirection;
  toggleSort: (key: K) => void;
  /** @deprecated SortableTableHead computes `aria-sort` internally; kept only for sibling-owned tables. */
  getAriaSortValue: (columnKey: string) => AriaSortValue;
}

export interface UseSortOptions<K extends string> {
  initialDirections?: Partial<Record<K, SortDirection>>;
}

export interface UseUrlSortOptions<K extends string> extends UseSortOptions<K> {
  sortParam?: string;
  dirParam?: string;
  /** Disable URL history subscriptions while preserving unconditional hook order. */
  enabled?: boolean;
}

export function getNextSortState<K extends string>(
  previous: SortState<K>,
  key: K,
  initialDirections?: Partial<Record<K, SortDirection>>,
): SortState<K> {
  if (previous.key === key) {
    return {
      key,
      direction: previous.direction === "asc" ? "desc" : "asc",
    };
  }
  return {
    key,
    direction: initialDirections?.[key] ?? "desc",
  };
}

export function useSort<K extends string>(
  defaultKey: K,
  defaultDir: SortDirection,
  options?: UseSortOptions<K>,
): UseSortReturn<K> {
  const initialDirections = options?.initialDirections;
  const [sortState, setSortState] = useState<SortState<K>>({
    key: defaultKey,
    direction: defaultDir,
  });

  const toggleSort = useCallback(
    (key: K) => {
      setSortState((prev) => getNextSortState(prev, key, initialDirections));
    },
    [initialDirections],
  );

  const sortKey = sortState.key;
  const sortDirection = sortState.direction;

  const getAriaSortValue = useCallback(
    (columnKey: string): AriaSortValue => getAriaSort(sortKey, sortDirection, columnKey),
    [sortKey, sortDirection],
  );

  return { sortKey, sortDirection, toggleSort, getAriaSortValue };
}

export function useUrlSort<K extends string>(
  defaultKey: K,
  defaultDir: SortDirection,
  allowedKeys: readonly K[],
  options?: UseUrlSortOptions<K>,
): UseSortReturn<K> {
  const enabled = options?.enabled ?? true;
  const sortParam = options?.sortParam ?? "sort";
  const dirParam = options?.dirParam ?? "dir";
  const initialDirections = options?.initialDirections;
  const { searchParams, replaceParams } = useUrlFilters({ enabled });

  const rawSort = enabled ? searchParams.get(sortParam) : null;
  const sortKey: K = rawSort && allowedKeys.includes(rawSort as K) ? (rawSort as K) : defaultKey;
  const rawDir = enabled ? searchParams.get(dirParam) : null;
  const sortDirection: SortDirection = rawDir === "asc" || rawDir === "desc" ? rawDir : defaultDir;

  const toggleSort = useCallback(
    (key: K) => {
      if (!enabled) return;
      replaceParams((params) => {
        const liveSort = params.get(sortParam);
        const currentKey: K = liveSort && allowedKeys.includes(liveSort as K) ? (liveSort as K) : defaultKey;
        const liveDir = params.get(dirParam);
        const currentDir: SortDirection = liveDir === "asc" || liveDir === "desc" ? liveDir : defaultDir;
        const next = getNextSortState({ key: currentKey, direction: currentDir }, key, initialDirections);
        if (next.key === defaultKey) params.delete(sortParam);
        else params.set(sortParam, next.key);
        if (next.direction === defaultDir) params.delete(dirParam);
        else params.set(dirParam, next.direction);
      });
    },
    [allowedKeys, defaultDir, defaultKey, dirParam, enabled, initialDirections, replaceParams, sortParam],
  );

  const getAriaSortValue = useCallback(
    (columnKey: string): AriaSortValue => getAriaSort(sortKey, sortDirection, columnKey),
    [sortKey, sortDirection],
  );

  return { sortKey, sortDirection, toggleSort, getAriaSortValue };
}

const EMPTY_ALLOWED_KEYS: readonly never[] = [];

export interface UseTableSortOptions<K extends string> extends UseSortOptions<K> {
  defaultKey: K;
  defaultDirection: SortDirection;
  urlSort?: {
    allowedKeys: readonly K[];
    sortParam?: string;
    dirParam?: string;
  };
}

/**
 * Unified local-or-URL table sort hook. Always preserves unconditional hook
 * order while disabling URL history subscriptions when `urlSort` is omitted.
 */
export function useTableSort<K extends string>({
  defaultKey,
  defaultDirection,
  initialDirections,
  urlSort,
}: UseTableSortOptions<K>): UseSortReturn<K> {
  const localSort = useSort<K>(defaultKey, defaultDirection, { initialDirections });
  const urlBackedSort = useUrlSort<K>(
    defaultKey,
    defaultDirection,
    urlSort?.allowedKeys ?? EMPTY_ALLOWED_KEYS,
    {
      enabled: Boolean(urlSort),
      sortParam: urlSort?.sortParam,
      dirParam: urlSort?.dirParam,
      initialDirections,
    },
  );
  return urlSort ? urlBackedSort : localSort;
}
