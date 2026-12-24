"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TableSkeletonColumn } from "@/components/table";
import {
  DIRECTORY_PAGE_SIZE,
  OVERVIEW_ICON_SIZE_PX,
  OVERVIEW_PAGE_SIZE,
  OVERVIEW_ROW_HEIGHT_ESTIMATE_PX,
  PINNED_COLUMN_MIN_WIDTH_PX,
  SKELETON_WIDTH_BY_COLUMN,
  STABLECOIN_HEADER_DEFS,
  getColumnMinWidthPx,
  getTableMinWidthPx,
  sameColumnSet,
  type StablecoinTableVisualVariant,
} from "@/components/stablecoin-directory/stablecoin-table-columns";
import {
  buildTrackedIdSet,
  exportStablecoinsCsv,
  filterStablecoins,
  prioritizePinnedStablecoins,
  resolveEffectiveSortKey,
  sortStablecoins,
  type StablecoinTableSortKey,
  type StablecoinTableSourceGenerations,
} from "@/components/stablecoin-directory/stablecoin-table-logic";
import { useElementWidth } from "@/hooks/use-element-width";
import { useFittedColumns } from "@/hooks/use-fitted-columns";
import { useIsMobile } from "@/hooks/use-is-mobile";
import {
  DEFAULT_VISIBLE_COLUMNS,
  MOBILE_DEFAULT_COLUMNS,
  normalizeVisibleColumns,
  usePreference,
  type ColumnId,
} from "@/hooks/use-preferences";
import { DENSITY_CONFIGS, useTableDensity, type TableDensity } from "@/hooks/use-table-density";
import type { DexLiquidityTableMap } from "@shared/types/dex-liquidity";
import type { FilterTag } from "@shared/types/stablecoin-meta-primitives";
import type { PegSummaryCoin } from "@shared/types/peg";
import type { StablecoinData } from "@shared/types/supply";
import type { V9SafetyTableRow } from "@/lib/safety-score-v9-consumers";

export interface StablecoinTableSort {
  key: StablecoinTableSortKey;
  direction: "asc" | "desc";
}

export function useStablecoinTableColumns({
  initialVisibleColumns,
  columnPreferenceNamespace,
  variant,
  showPinnedControls,
}: {
  initialVisibleColumns?: readonly ColumnId[];
  columnPreferenceNamespace: string;
  variant: StablecoinTableVisualVariant;
  showPinnedControls: boolean;
}) {
  const isOverview = variant === "figmaOverview";
  const isMobileColumns = useIsMobile(isOverview ? 768 : 1024);
  const [viewportRef, viewportWidth] = useElementWidth<HTMLDivElement>();
  const [density, setDensity] = useTableDensity();
  const densityConfig = DENSITY_CONFIGS[density];
  const deviceDefault = useMemo<ColumnId[]>(() => {
    if (isMobileColumns) return [...MOBILE_DEFAULT_COLUMNS];
    if (initialVisibleColumns?.length) return [...initialVisibleColumns];
    return [...DEFAULT_VISIBLE_COLUMNS];
  }, [initialVisibleColumns, isMobileColumns]);
  const preferenceKey = isMobileColumns
    ? `${columnPreferenceNamespace}-columns-mobile`
    : `${columnPreferenceNamespace}-columns`;
  const [visibleColumns, setVisibleColumns, resetColumns] = usePreference<ColumnId[]>(preferenceKey, deviceDefault, {
    decode: (raw) => normalizeVisibleColumns(raw, deviceDefault),
  });
  const previousDefaultColumnsRef = useRef<readonly ColumnId[]>(deviceDefault);

  useEffect(() => {
    setVisibleColumns((current) => {
      const previousDefault = previousDefaultColumnsRef.current;
      previousDefaultColumnsRef.current = deviceDefault;
      return sameColumnSet(current, previousDefault) ? [...deviceDefault] : current;
    });
  }, [deviceDefault, setVisibleColumns]);

  const getColumnWidth = useCallback((id: ColumnId) => getColumnMinWidthPx(id, variant), [variant]);
  const { renderedColumns, hiddenByFit, fitToWidth, setFitToWidth } = useFittedColumns({
    namespace: columnPreferenceNamespace,
    intent: visibleColumns,
    enabled: !isMobileColumns,
    containerWidth: viewportWidth,
    getColumnWidth,
    fixedWidth: showPinnedControls ? (isOverview ? 48 : PINNED_COLUMN_MIN_WIDTH_PX) : 0,
  });
  const renderedSet = useMemo(() => new Set(renderedColumns), [renderedColumns]);
  const isVisible = useCallback((id: ColumnId) => renderedSet.has(id), [renderedSet]);
  const tableMinWidthPx = useMemo(
    () => getTableMinWidthPx(renderedColumns, showPinnedControls, variant),
    [renderedColumns, showPinnedControls, variant],
  );
  const intentMinWidthPx = useMemo(
    () => getTableMinWidthPx(visibleColumns, showPinnedControls, variant),
    [showPinnedControls, variant, visibleColumns],
  );
  const skeletonColumns = useMemo<TableSkeletonColumn[]>(
    () => [
      ...(showPinnedControls
        ? [
            {
              id: "pinned",
              cellClassName: "w-[44px] text-center lg:w-[36px]",
              skeletonClassName: "mx-auto h-4 w-4 rounded-full",
            },
          ]
        : []),
      ...STABLECOIN_HEADER_DEFS.filter((column) => isVisible(column.id)).map((column) => ({
        id: column.id,
        cellClassName: column.className,
        skeletonClassName: SKELETON_WIDTH_BY_COLUMN[column.id] ?? "h-4 w-16",
      })),
    ],
    [isVisible, showPinnedControls],
  );
  const intentOverflows = viewportWidth > 0 && intentMinWidthPx > viewportWidth;
  // A custom column outside the phone summary still needs the full, scrollable table.
  const mobileSummary = isOverview && isMobileColumns && renderedColumns.every((id) => MOBILE_DEFAULT_COLUMNS.includes(id));
  const needsHorizontalScroll = !mobileSummary && (isMobileColumns || (!fitToWidth && intentOverflows));

  return {
    density,
    setDensity,
    densityConfig,
    deviceDefault,
    visibleColumns,
    setVisibleColumns,
    resetColumns,
    renderedSet,
    visibleSortColumns: STABLECOIN_HEADER_DEFS.filter((column) => renderedSet.has(column.id)),
    isVisible,
    tableMinWidthPx,
    visibleColumnCount: renderedColumns.length + (showPinnedControls ? 1 : 0),
    skeletonColumns,
    isMobileColumns,
    mobileSummary,
    needsHorizontalScroll,
    viewportRef,
    hiddenByFit,
    fitToWidth,
    setFitToWidth,
    showFitControl: !isMobileColumns && (hiddenByFit.length > 0 || (!fitToWidth && intentOverflows)),
  };
}

export function useStablecoinTableRows({
  data,
  activeFilters,
  eligibleIds,
  reportCards,
  reportCardsMethodologyVersion,
  searchQuery,
  sort,
  renderedSet,
  pegScores,
  dexLiquidity,
  pinnedStablecoinIds,
  sourceGenerations,
  isOverview,
  isMobileColumns,
  density,
  densityConfig,
  surfaceRef,
}: {
  data: StablecoinData[] | undefined;
  activeFilters: readonly FilterTag[];
  eligibleIds?: ReadonlySet<string>;
  reportCards?: Record<string, V9SafetyTableRow>;
  reportCardsMethodologyVersion?: string | null;
  searchQuery?: string;
  sort: StablecoinTableSort;
  renderedSet: ReadonlySet<ColumnId>;
  pegScores?: Map<string, PegSummaryCoin>;
  dexLiquidity?: DexLiquidityTableMap;
  sourceGenerations?: StablecoinTableSourceGenerations;
  pinnedStablecoinIds: readonly string[];
  isOverview: boolean;
  isMobileColumns: boolean;
  density: TableDensity;
  densityConfig: { rowHeight: number; iconSize: number };
  surfaceRef?: RefObject<HTMLDivElement | null>;
}) {
  const effectiveSortKey = useMemo(
    () => resolveEffectiveSortKey(sort.key, renderedSet, isMobileColumns),
    [isMobileColumns, renderedSet, sort.key],
  );
  const trackedIds = useMemo(
    () => buildTrackedIdSet(activeFilters, reportCards, eligibleIds),
    [activeFilters, eligibleIds, reportCards],
  );
  const filtered = useMemo(() => filterStablecoins(data, trackedIds, searchQuery), [data, searchQuery, trackedIds]);
  const sorted = useMemo(
    () =>
      sortStablecoins({
        filtered,
        sort,
        effectiveSortKey,
        pegScores,
        dexLiquidity,
        reportCards,
      }),
    [dexLiquidity, effectiveSortKey, filtered, pegScores, reportCards, sort],
  );
  const displayed = useMemo(
    () => prioritizePinnedStablecoins(sorted, pinnedStablecoinIds),
    [pinnedStablecoinIds, sorted],
  );
  const sortedRankById = useMemo(() => new Map(sorted.map((coin, index) => [coin.id, index + 1] as const)), [sorted]);
  const pinnedStablecoinSet = useMemo(() => new Set(pinnedStablecoinIds), [pinnedStablecoinIds]);
  const pageSize = isOverview ? OVERVIEW_PAGE_SIZE : DIRECTORY_PAGE_SIZE;
  const [pageIndex, setPageIndex] = useState(0);
  const pageCount = Math.max(1, Math.ceil(displayed.length / pageSize));

  // Navigation belongs to the reader's controls, not refreshed dataset identity.
  // Serialize control values so equivalent newly allocated props do not reset it.
  const eligibilityKey = useMemo(
    () => eligibleIds ? JSON.stringify([...eligibleIds].sort()) : null,
    [eligibleIds],
  );
  const navigationKey = JSON.stringify([
    [...activeFilters].sort(),
    eligibilityKey,
    searchQuery ?? "",
    sort.key,
    sort.direction,
    effectiveSortKey,
    pinnedStablecoinIds,
  ]);
  const [syncedNavigationKey, setSyncedNavigationKey] = useState(navigationKey);
  if (syncedNavigationKey !== navigationKey) {
    setSyncedNavigationKey(navigationKey);
    if (pageIndex !== 0) setPageIndex(0);
  }
  const effectivePageIndex = syncedNavigationKey === navigationKey ? Math.min(pageIndex, pageCount - 1) : 0;
  if (syncedNavigationKey === navigationKey && effectivePageIndex !== pageIndex) {
    setPageIndex(effectivePageIndex);
  }

  const pageStart = effectivePageIndex * pageSize;
  const pageEnd = Math.min(displayed.length, pageStart + pageSize);
  const displayedRows = useMemo(
    () => displayed.slice(pageStart, pageEnd),
    [displayed, pageEnd, pageStart],
  );

  const rowDensityConfig = useMemo(
    () => ({
      ...densityConfig,
      rowHeight: isOverview ? OVERVIEW_ROW_HEIGHT_ESTIMATE_PX[density] : densityConfig.rowHeight,
      iconSize: isOverview ? OVERVIEW_ICON_SIZE_PX : densityConfig.iconSize,
    }),
    [density, densityConfig, isOverview],
  );

  const handleCsvExport = useCallback(() => {
    exportStablecoinsCsv(
      displayed,
      sortedRankById,
      pegScores,
      dexLiquidity,
      reportCards,
      sourceGenerations,
      reportCardsMethodologyVersion,
    );
  }, [dexLiquidity, displayed, pegScores, reportCards, reportCardsMethodologyVersion, sortedRankById, sourceGenerations]);
  const scrollTopIntoView = useCallback(() => {
    const top = surfaceRef?.current?.getBoundingClientRect().top;
    if (top != null && top < 0 && typeof surfaceRef?.current?.scrollIntoView === "function") {
      surfaceRef.current.scrollIntoView({ block: "start" });
    }
  }, [surfaceRef]);
  const onPreviousPage = useCallback(() => {
    setPageIndex((current) => Math.max(0, current - 1));
    scrollTopIntoView();
  }, [scrollTopIntoView]);
  const onNextPage = useCallback(() => {
    setPageIndex((current) => Math.min(pageCount - 1, current + 1));
    scrollTopIntoView();
  }, [pageCount, scrollTopIntoView]);

  return {
    displayed,
    displayedRows,
    sortedRankById,
    pinnedStablecoinSet,
    pageIndex: effectivePageIndex,
    pageCount,
    pageStart,
    pageEnd,
    rowDensityConfig,
    handleCsvExport,
    onPreviousPage,
    onNextPage,
  };
}
