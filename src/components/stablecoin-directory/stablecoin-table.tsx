"use client";

import { useMemo, useCallback, useRef, type ReactNode, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { TableToolbar } from "../table-toolbar";
import type { StablecoinData } from "@shared/types/supply";
import type { FilterTag } from "@shared/types/stablecoin-meta-primitives";
import type { PegSummaryCoin } from "@shared/types/peg";
import type { DexLiquidityTableMap } from "@shared/types/dex-liquidity";
import type { V9SafetyTableRow } from "@/lib/safety-score-v9-consumers";
import type { CoinState } from "@shared/lib/coin-state";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { useSort } from "@/hooks/use-sort";
import { usePrefetchStablecoin } from "@/hooks/use-prefetch-stablecoin";
import type { ColumnId } from "@/hooks/use-preferences";
import { useRowCursor } from "@/hooks/use-row-cursor";
import { useSortColumnEvent } from "@/hooks/use-sort-column-event";
import { useWatchlist } from "@/hooks/use-watchlist";
import { buildLiveCompareUrl } from "@/lib/compare-links";
import type { StablecoinTableSortKey, StablecoinTableSourceGenerations } from "@/components/stablecoin-directory/stablecoin-table-logic";
import { ColumnFitToggle } from "@/components/stablecoin-directory/stablecoin-table-columns";
import { ColumnVisibilityDropdown } from "@/components/stablecoin-directory/stablecoin-table-column-visibility";
import { useStablecoinTableColumns, useStablecoinTableRows } from "@/components/stablecoin-directory/stablecoin-table-model";
import { StablecoinTableView, StablecoinOverviewSkeleton } from "@/components/stablecoin-directory/stablecoin-table-view";

export { StablecoinOverviewSkeleton };

const EMPTY_PINNED_STABLECOIN_IDS: readonly string[] = [];

interface StablecoinTableProps {
  data: StablecoinData[] | undefined;
  isLoading: boolean;
  activeFilters: readonly FilterTag[];
  /** True when the stablecoins read failed and retained nothing. */
  unavailable?: boolean;
  eligibleIds?: ReadonlySet<string>;
  toolbarActions?: ReactNode;
  filterPanel?: ReactNode;
  logos?: Record<string, string>;
  searchQuery?: string;
  onSearchChange?: (value: string) => void;
  pegScores?: Map<string, PegSummaryCoin>;
  dexLiquidity?: DexLiquidityTableMap;
  reportCards?: Record<string, V9SafetyTableRow>;
  /** Exceptional states by coin id (`useCoinStates`); each row leads with its highest. Omitted: no state column. */
  coinStates?: ReadonlyMap<string, readonly CoinState[]>;
  /** The loaded report-cards response's methodology version, for the CSV label. */
  reportCardsMethodologyVersion?: string | null;
  sourceGenerations?: StablecoinTableSourceGenerations;
  initialVisibleColumns?: readonly ColumnId[];
  columnPreferenceNamespace?: string;
  showHeaderMethodologyHints?: boolean;
  initialSort?: { key: StablecoinTableSortKey; direction: "asc" | "desc" };
  pinnedStablecoinIds?: readonly string[];
  onTogglePinnedStablecoin?: (stablecoinId: string) => void;
  onClearSearch?: () => void;
  onClearFilters?: () => void;
  toolbarEyebrow?: string;
  toolbarDescription?: string | null;
  toolbarTitleId?: string;
  toolbarMeta?: string;
  toolbarVariant?: "default" | "figmaOverview";
}

export function StablecoinTable({
  data,
  isLoading,
  activeFilters,
  unavailable,
  eligibleIds,
  toolbarActions,
  filterPanel,
  logos,
  searchQuery,
  onSearchChange,
  pegScores,
  dexLiquidity,
  reportCards,
  coinStates,
  reportCardsMethodologyVersion,
  sourceGenerations,
  initialVisibleColumns,
  columnPreferenceNamespace = "pharos-table",
  showHeaderMethodologyHints = true,
  initialSort,
  pinnedStablecoinIds = EMPTY_PINNED_STABLECOIN_IDS,
  onTogglePinnedStablecoin,
  onClearSearch,
  onClearFilters,
  toolbarEyebrow,
  toolbarDescription,
  toolbarTitleId,
  toolbarMeta,
  toolbarVariant = "default",
}: StablecoinTableProps) {
  const { sortKey, sortDirection, toggleSort } = useSort<StablecoinTableSortKey>(
    initialSort?.key ?? "mcap",
    initialSort?.direction ?? "desc",
  );
  const sort = useMemo(() => ({ key: sortKey, direction: sortDirection }), [sortKey, sortDirection]);
  const router = useRouter();
  const prefetch = usePrefetchStablecoin();
  const handleNavigate = useCallback(
    (coinId: string) => {
      router.push(buildStablecoinUrl(coinId));
    },
    [router],
  );
  const tableRef = useRef<HTMLDivElement>(null);
  const isFigmaOverview = toolbarVariant === "figmaOverview";
  const showPinnedControls = typeof onTogglePinnedStablecoin === "function";
  const columns = useStablecoinTableColumns({
    initialVisibleColumns,
    columnPreferenceNamespace,
    variant: toolbarVariant,
    showPinnedControls,
  });

  const rows = useStablecoinTableRows({
    data,
    activeFilters,
    eligibleIds,
    reportCards,
    reportCardsMethodologyVersion,
    searchQuery,
    sort,
    renderedSet: columns.renderedSet,
    pegScores,
    dexLiquidity,
    sourceGenerations,
    pinnedStablecoinIds,
    isOverview: isFigmaOverview,
    isMobileColumns: columns.isMobileColumns,
    density: columns.density,
    densityConfig: columns.densityConfig,
    surfaceRef: tableRef,
  });

  const fitControl = columns.showFitControl ? (
    <ColumnFitToggle
      fitToWidth={columns.fitToWidth}
      hiddenCount={columns.hiddenByFit.length}
      compact={isFigmaOverview}
      onToggle={() => columns.setFitToWidth(!columns.fitToWidth)}
    />
  ) : null;

  const columnVisibilityControl = (
    <ColumnVisibilityDropdown
      visibleColumns={columns.visibleColumns}
      setVisibleColumns={columns.setVisibleColumns}
      resetColumns={columns.resetColumns}
      defaultColumns={columns.deviceDefault}
      hiddenByFit={columns.hiddenByFit}
      onShowAllColumns={columns.hiddenByFit.length > 0 ? () => columns.setFitToWidth(false) : undefined}
      triggerClassName={isFigmaOverview ? "h-11 w-auto rounded-md px-2.5 sm:h-8 sm:px-3" : undefined}
      compactOnMobile={isFigmaOverview}
    />
  );

  const tableToolbar = (
    <TableToolbar
      density={columns.density}
      onDensityChange={columns.setDensity}
      columnVisibilityControl={columnVisibilityControl}
      onExport={rows.handleCsvExport}
      exportDisabled={rows.displayed.length === 0}
      additionalActions={
        fitControl ? (
          <>
            {fitControl}
            {toolbarActions}
          </>
        ) : (
          toolbarActions
        )
      }
      searchValue={searchQuery}
      onSearchChange={onSearchChange}
      searchPlaceholder={isFigmaOverview ? "Search" : undefined}
      eyebrow={toolbarEyebrow}
      description={toolbarDescription}
      titleId={toolbarTitleId}
      meta={toolbarMeta}
      variant={toolbarVariant}
    />
  );

  // P6 — j/k row cursor over the visible (post-pin) page rows, scoped to the table.
  // o/Enter opens the dossier, s toggles the watchlist, c adds to /compare.
  const watchlist = useWatchlist();
  const { activateCursorAtIndex, activeCursorIndex } = useRowCursor<StablecoinData>({
    rows: rows.displayedRows,
    getRowId: (coin) => coin.id,
    onOpen: (coin) => router.push(buildStablecoinUrl(coin.id)),
    onToggleStar: (coin) => watchlist.toggle(coin.id),
    onAddToCompare: (coin) => router.push(buildLiveCompareUrl([coin.id])),
    scopeRef: tableRef as RefObject<HTMLElement>,
  });

  // P8 — numeric column sort: providers broadcast the Nth visible column on
  // keys 1-9; map it to the matching sortable header and toggle its sort.
  useSortColumnEvent(columns.visibleSortColumns, toggleSort);

  return (
    <StablecoinTableView
      isLoading={isLoading}
      mobileSummary={columns.mobileSummary}
      needsHorizontalScroll={columns.needsHorizontalScroll}
      variant={toolbarVariant}
      density={columns.density}
      tableMinWidthPx={columns.tableMinWidthPx}
      viewportRef={columns.viewportRef}
      surfaceRef={tableRef}
      showPinnedControls={showPinnedControls}
      isVisible={columns.isVisible}
      skeletonColumns={columns.skeletonColumns}
      tableToolbar={tableToolbar}
      filterPanel={filterPanel}
      displayed={rows.displayed}
      displayedRows={rows.displayedRows}
      pageIndex={rows.pageIndex}
      pageCount={rows.pageCount}
      pageStart={rows.pageStart}
      pageEnd={rows.pageEnd}
      onPreviousPage={rows.onPreviousPage}
      onNextPage={rows.onNextPage}
      sort={{ sortKey, sortDirection, toggleSort, showHeaderMethodologyHints }}
      sortedRankById={rows.sortedRankById}
      densityConfig={rows.rowDensityConfig}
      logos={logos}
      pegScores={pegScores}
      dexLiquidity={dexLiquidity}
      reportCards={reportCards}
      coinStates={coinStates}
      pinnedStablecoinSet={rows.pinnedStablecoinSet}
      onTogglePinnedStablecoin={onTogglePinnedStablecoin}
      activeCursorIndex={activeCursorIndex}
      activateCursorAtIndex={activateCursorAtIndex}
      onNavigate={handleNavigate}
      onPrefetch={prefetch}
      searchQuery={searchQuery}
      activeFilters={activeFilters}
      data={data}
      unavailable={unavailable}
      onClearFilters={onClearFilters}
      onClearSearch={onClearSearch}
    />
  );
}
