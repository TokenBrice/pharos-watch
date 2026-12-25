"use client";

import { useMemo } from "react";
import { useSort, useUrlSort, type SortDirection } from "@/hooks/use-sort";
import { sortTableRows, type TableSortState } from "@/hooks/use-sorted-table-rows";
import { useTablePagination } from "@/hooks/use-table-pagination";

interface UseSortedPaginatedTableOptions<T, K extends string> {
  defaultKey: K;
  defaultDirection: SortDirection;
  compareRows: (a: T, b: T, sort: TableSortState<K>) => number;
  pageSize: number;
  resetPageOnTotalChange?: boolean;
  /** Optional URL persistence for sort key and direction (defaults omitted). */
  urlSort?: {
    allowedKeys: readonly K[];
    sortParam?: string;
    dirParam?: string;
  };
}

const EMPTY_KEYS: readonly never[] = [];

export function useSortedPaginatedTable<T, K extends string>(
  rows: readonly T[],
  options: UseSortedPaginatedTableOptions<T, K>,
) {
  const {
    defaultKey,
    defaultDirection,
    compareRows,
    pageSize,
    resetPageOnTotalChange = false,
    urlSort,
  } = options;

  const localSort = useSort<K>(defaultKey, defaultDirection);
  const urlBackedSort = useUrlSort<K>(
    defaultKey,
    defaultDirection,
    urlSort?.allowedKeys ?? EMPTY_KEYS,
    urlSort ? { sortParam: urlSort.sortParam, dirParam: urlSort.dirParam } : undefined,
  );
  const sortControls = urlSort ? urlBackedSort : localSort;

  const sort = useMemo<TableSortState<K>>(
    () => ({ key: sortControls.sortKey, direction: sortControls.sortDirection }),
    [sortControls.sortKey, sortControls.sortDirection],
  );
  const sortedRows = useMemo(() => sortTableRows(rows, sort, compareRows), [rows, compareRows, sort]);
  const pagination = useTablePagination(sortedRows, {
    pageSize,
    resetPageOnTotalChange,
  });

  return {
    ...sortControls,
    sort,
    sortedRows,
    ...pagination,
  };
}
