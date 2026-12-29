"use client";

import { useMemo } from "react";
import { useTableSort, type SortDirection } from "@/hooks/use-sort";
import { sortTableRows, type TableSortState } from "@/hooks/use-sorted-table-rows";
import { useTablePagination } from "@/hooks/use-table-pagination";

export interface UseSortedPaginatedTableOptions<T, K extends string> {
  defaultKey: K;
  defaultDirection: SortDirection;
  initialDirections?: Partial<Record<K, SortDirection>>;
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

export function useTableView<T, K extends string>(
  rows: readonly T[],
  options: UseSortedPaginatedTableOptions<T, K>,
) {
  const {
    defaultKey,
    defaultDirection,
    initialDirections,
    compareRows,
    pageSize,
    resetPageOnTotalChange = false,
    urlSort,
  } = options;

  const sortControls = useTableSort<K>({
    defaultKey,
    defaultDirection,
    initialDirections,
    urlSort,
  });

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

export const useSortedPaginatedTable = useTableView;
