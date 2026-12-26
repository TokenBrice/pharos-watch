"use client";

import { useState, useCallback } from "react";
import { useUrlFilters } from "@/hooks/use-url-filters";
import type { SortDirection, SortState } from "@/lib/table-comparator";

export type { SortDirection, SortState } from "@/lib/table-comparator";

export interface UseSortReturn<K extends string> {
  sortKey: K;
  sortDirection: SortDirection;
  toggleSort: (key: K) => void;
  getAriaSortValue: (columnKey: string) => "ascending" | "descending" | "none";
  handleSortKeyDown: (e: React.KeyboardEvent, key: K) => void;
}

export function getNextSortState<K extends string>(previous: SortState<K>, key: K): SortState<K> {
  if (previous.key === key) {
    return {
      key,
      direction: previous.direction === "asc" ? "desc" : "asc",
    };
  }
  return {
    key,
    direction: "desc",
  };
}

export function shouldToggleSortOnKeyDown(key: string): boolean {
  return key === "Enter" || key === " ";
}

export function useSort<K extends string>(defaultKey: K, defaultDir: SortDirection): UseSortReturn<K> {
  const [sortState, setSortState] = useState<SortState<K>>({
    key: defaultKey,
    direction: defaultDir,
  });

  const toggleSort = useCallback((key: K) => {
    setSortState((prev) => getNextSortState(prev, key));
  }, []);

  const sortKey = sortState.key;
  const sortDirection = sortState.direction;

  const getAriaSortValue = useCallback(
    (columnKey: string): "ascending" | "descending" | "none" => {
      if (sortKey !== columnKey) return "none";
      return sortDirection === "asc" ? "ascending" : "descending";
    },
    [sortKey, sortDirection]
  );

  const handleSortKeyDown = useCallback(
    (e: React.KeyboardEvent, key: K) => {
      if (shouldToggleSortOnKeyDown(e.key)) {
        e.preventDefault();
        toggleSort(key);
      }
    },
    [toggleSort]
  );

  return { sortKey, sortDirection, toggleSort, getAriaSortValue, handleSortKeyDown };
}

export function useUrlSort<K extends string>(
  defaultKey: K,
  defaultDir: SortDirection,
  allowedKeys: readonly K[],
  options?: { sortParam?: string; dirParam?: string },
): UseSortReturn<K> {
  const sortParam = options?.sortParam ?? "sort";
  const dirParam = options?.dirParam ?? "dir";
  const { searchParams, replaceParams } = useUrlFilters();

  const rawSort = searchParams.get(sortParam);
  const sortKey: K = rawSort && allowedKeys.includes(rawSort as K) ? (rawSort as K) : defaultKey;
  const rawDir = searchParams.get(dirParam);
  const sortDirection: SortDirection = rawDir === "asc" || rawDir === "desc" ? rawDir : defaultDir;

  const toggleSort = useCallback(
    (key: K) => {
      replaceParams((params) => {
        const liveSort = params.get(sortParam);
        const currentKey: K = liveSort && allowedKeys.includes(liveSort as K) ? (liveSort as K) : defaultKey;
        const liveDir = params.get(dirParam);
        const currentDir: SortDirection = liveDir === "asc" || liveDir === "desc" ? liveDir : defaultDir;
        const next = getNextSortState({ key: currentKey, direction: currentDir }, key);
        if (next.key === defaultKey) params.delete(sortParam);
        else params.set(sortParam, next.key);
        if (next.direction === defaultDir) params.delete(dirParam);
        else params.set(dirParam, next.direction);
      });
    },
    [allowedKeys, defaultDir, defaultKey, dirParam, replaceParams, sortParam],
  );

  const getAriaSortValue = useCallback(
    (columnKey: string): "ascending" | "descending" | "none" => {
      if (sortKey !== columnKey) return "none";
      return sortDirection === "asc" ? "ascending" : "descending";
    },
    [sortKey, sortDirection],
  );

  const handleSortKeyDown = useCallback(
    (e: React.KeyboardEvent, key: K) => {
      if (shouldToggleSortOnKeyDown(e.key)) {
        e.preventDefault();
        toggleSort(key);
      }
    },
    [toggleSort],
  );

  return { sortKey, sortDirection, toggleSort, getAriaSortValue, handleSortKeyDown };
}
