"use client";

import { memo, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { YieldCompareDrawer } from "@/components/yield/yield-compare-drawer";
import { YieldCompareTray } from "@/components/yield/yield-compare-tray";
import { YieldSourceSheet } from "@/components/yield/yield-source-sheet";
import { MobileMetricPill, MobileSortPanel, MobileSortPills } from "@/components/mobile-sort-pills";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useMediaQuery } from "@/hooks/use-is-mobile";
import { useYieldCompareSelection } from "@/hooks/use-yield-compare-selection";
import { YieldInstrumentBoard } from "@/components/yield/yield-instrument-board";
import {
  createYieldLeaderboardPayloadFrame,
  projectYieldLeaderboardRow,
  YieldLeaderboardProvider,
  type YieldLeaderboardBoardContextValue,
} from "@/components/yield/yield-leaderboard-context";
import { TableExportMenu } from "@/components/table-export-menu";
import { TablePagination } from "@/components/table-pagination";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { CoinStateChip } from "@/components/coin-state-chip";
import { YieldHistoryChart } from "@/components/yield/yield-history-chart";
import { TableSourceLink } from "@/components/table/client";
import { YieldSourceRiskBar } from "@/components/yield/yield-source-risk-bar";
import { YieldFreshnessLabel } from "@/components/yield/yield-freshness-label";
import { YieldWatchlistStar } from "@/components/yield/yield-watchlist-star";
import { usePrefetchStablecoin } from "@/hooks/use-prefetch-stablecoin";
import { getLogoSrc } from "@/lib/logos";
import { useYieldRankings } from "@/hooks/api-hooks";
import { useLiveYieldRankings, useYieldCoinRankings } from "@/hooks/use-yield-source-clock";
import type { YieldSourceDisplayClock } from "@/lib/yield-source-presentation";
import { useYieldLeaderboardController } from "@/hooks/use-yield-leaderboard-controller";
import type { YieldTableSortKey } from "@/components/yield/yield-table-logic";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { isOpportunityDerivedSafety } from "@shared/lib/yield-opportunity-provenance";
import { YIELD_TYPE_LABELS } from "@shared/lib/classification";
import { formatPercent, formatScore } from "@shared/lib/format";
import { formatYieldWarningSignal } from "@/lib/yield-constants";
import { YieldCohortChip } from "@/components/yield/yield-cohort-chip";
import { YieldZoneChip } from "@/components/yield/yield-zone-chip";
import { YieldWhyPysStrip } from "@/components/yield/yield-why-pys-strip";
import {
  YieldRankChangeChip,
  YieldSafetyBadge,
  YieldSignalsIndicator,
} from "@/components/yield/yield-row-metrics";
import { trackEvent } from "@/lib/analytics";
import type { YieldBenchmarkRegistry } from "@shared/types/yield";
import type { CsvColumn } from "@/lib/exports/csv";
import type { YieldViewModelRow } from "@/lib/yield-view-model";
import { YIELD_LEADERBOARD_CSV_COLUMNS } from "@/lib/yield-presentation";
import { selectRowInvestmentWarningSignals } from "@/lib/yield-warning-signals";

const SORT_KEY_LABELS: Record<YieldTableSortKey, string> = {
  pys: "PYS",
  apy30d: "APY (30d)",
  safetyScore: "Safety",
  tvl: "TVL",
  yieldStability: "Stability",
  yieldType: "Type",
  sourceCount: "Sources",
};

export interface YieldLeaderboardFilterSummary {
  visibleCount: number;
  totalCount: number;
  comparisonLabel: string;
  activeFilters: ReadonlyArray<{ key: string; label: string }>;
}

function LeaderboardHeading({
  summary,
  sortKey,
  sortDirection,
  exportRows,
  updatedAt,
  sourceClock,
  methodologyLabel,
}: {
  summary: YieldLeaderboardFilterSummary;
  sortKey: YieldTableSortKey;
  sortDirection: "asc" | "desc";
  exportRows: readonly YieldViewModelRow[];
  updatedAt: number;
  sourceClock: YieldSourceDisplayClock | null;
  methodologyLabel: string;
}) {
  const { copied, copy } = useCopyToClipboard();
  const filterSummaryHintId = useId();
  const sourceAssessedAt = sourceClock?.assessedAt;
  const sourceAssessedISO =
    typeof sourceAssessedAt === "number" && Number.isFinite(sourceAssessedAt) && sourceAssessedAt > 0
      ? new Date(sourceAssessedAt * 1000).toISOString()
      : undefined;
  const sortLabel = SORT_KEY_LABELS[sortKey] ?? sortKey;
  const arrow = sortDirection === "asc" ? "↑" : "↓";
  const appended = summary.comparisonLabel ? `, ${summary.comparisonLabel} rows` : "";
  const sentence = `Showing ${summary.visibleCount} of ${summary.totalCount} rows · sorted by ${sortLabel}${arrow}${appended}`;

  const handleCopy = useCallback(async () => {
    await copy(window.location.href);
  }, [copy]);
  const exportData = useMemo(
    () => exportRows.map((row) => ({ rank: row.viewRank, row })),
    [exportRows],
  );
  const handleExportComplete = useCallback(() => {
    trackEvent("yield_exported", { scope: "ranking", row_count: exportData.length });
  }, [exportData.length]);

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-baseline sm:justify-between">
      <div className="space-y-1">
        <p className="pharos-label">Leaderboard</p>
        <h2 id="leaderboard-heading" className="pharos-section-title">
          Yield Leaderboard
        </h2>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="pharos-focus-ring inline-flex min-h-11 min-w-0 items-center rounded-md py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground sm:min-h-8 sm:py-1"
              aria-describedby={filterSummaryHintId}
            >
              <span className="truncate">{sentence}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-auto max-w-[320px] border border-border bg-popover p-3 text-foreground">
            <p className="pharos-label">
              Active filters
            </p>
            {summary.activeFilters.length > 0 ? (
              <ul className="mt-1 space-y-0.5 text-2xs text-foreground">
                {summary.activeFilters.map((filter) => (
                  <li key={filter.key}>{filter.label}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-2xs text-muted-foreground">No filters applied.</p>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="pharos-focus-ring relative mt-2 inline-flex items-center rounded-sm px-1 py-0.5 text-2xs font-medium text-foreground underline underline-offset-2 hover:text-muted-foreground"
            >
              <span
                className={`pharos-copy-icon ${copied ? "text-state-positive" : ""}`}
                aria-live="polite"
              >
                {copied ? "Copied!" : "Copy URL"}
              </span>
              {copied ? <span key="copy-ring" className="pharos-copy-ring" aria-hidden="true" /> : null}
            </button>
          </PopoverContent>
        </Popover>
        <span id={filterSummaryHintId} className="sr-only">
          Filter summary; open for active filter details
        </span>
        <TableExportMenu
          data={exportData}
          columns={YIELD_EXPORT_COLUMNS}
          filename="pharos-yield-rankings"
          asOfISO={new Date(updatedAt * 1000).toISOString()}
          endpoint="yield-rankings"
          methodologyLabel={methodologyLabel}
          sourceGenerations={sourceAssessedISO ? { sourceAssessed: sourceAssessedISO } : undefined}
          disabled={exportRows.length === 0}
          onExportComplete={handleExportComplete}
        />
      </div>
    </div>
  );
}

interface YieldExportRow {
  rank: number;
  row: YieldViewModelRow;
}

const YIELD_EXPORT_COLUMNS: CsvColumn<YieldExportRow>[] = [
  { header: "Rank", accessor: (entry) => entry.rank },
  ...YIELD_LEADERBOARD_CSV_COLUMNS.map((column): CsvColumn<YieldExportRow> => ({
    header: column.header,
    accessor: (entry, index) => column.accessor(entry.row, index),
  })),
];

const MOBILE_SORT_OPTIONS: Array<{ key: YieldTableSortKey; label: string }> = [
  { key: "pys", label: "PYS" },
  { key: "apy30d", label: "APY" },
  { key: "safetyScore", label: "Safety" },
  { key: "tvl", label: "TVL" },
  { key: "yieldStability", label: "Stability" },
];

export interface YieldLeaderboardHandle {
  revealRow: (id: string) => void;
}

interface YieldLeaderboardProps {
  ref?: Ref<YieldLeaderboardHandle>;
  rows: YieldViewModelRow[];
  logos: Record<string, string>;
  riskFreeRate: number;
  medianApy: number | null;
  scalingFactor: number;
  /**
   * Benchmark registry from the payload. Lets a row with no published rate
   * resolve its zone-chip benchmark from its own benchmarkKey instead of the
   * chart-wide USD frame.
   */
  benchmarks?: YieldBenchmarkRegistry | null;
  /** Payload methodology version; gates the v8.43 re-base reference during a deploy window. */
  methodologyVersion?: string | null;
  /** Parent-sampled source clock; rows re-derive source-age display at its crossings. */
  sourceClock?: YieldSourceDisplayClock | null;
  emptyMessage?: string;
  filterSummary?: YieldLeaderboardFilterSummary;
  comparisonRows?: readonly YieldViewModelRow[];
  updatedAt?: number;
  methodologyLabel?: string;
  highlightedRowId?: string | null;
  onHoverRow?: (stablecoinId: string | null) => void;
}

export function YieldLeaderboard({
  ref,
  rows,
  logos,
  riskFreeRate,
  medianApy,
  scalingFactor,
  benchmarks = null,
  methodologyVersion = null,
  sourceClock = null,
  emptyMessage,
  filterSummary,
  comparisonRows = rows,
  updatedAt,
  methodologyLabel = "Pharos Yield Score current",
  highlightedRowId = null,
  onHoverRow,
}: YieldLeaderboardProps) {
  // Only the visible layout mounts. `null` (server HTML and hydration) keeps
  // both, so CSS picks one until the viewport is known.
  const isDesktop = useMediaQuery("(min-width: 48rem)", null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Mirrors `expandedId` so the memoized cards keep one toggle callback.
  const expandedIdRef = useRef<string | null>(null);
  const [sheetRankingId, setSheetRankingId] = useState<string | null>(null);
  const [compareDrawerOpen, setCompareDrawerOpen] = useState(false);
  const compare = useYieldCompareSelection();
  const initialCompareDeepLink = useRef(compare.ids.length >= 2);
  const initialCompareProcessed = useRef(false);
  const rowsById = useMemo(() => new Map(comparisonRows.map((row) => [row.id, row] as const)), [comparisonRows]);
  const detailedRankings = useLiveYieldRankings(useYieldRankings({ enabled: sheetRankingId !== null }));
  const effectiveUpdatedAt = updatedAt ?? Math.floor(detailedRankings.dataUpdatedAt / 1000);
  const { data: sheetRankings, sourceClock: sheetSourceClock } = useYieldCoinRankings(
    detailedRankings.data, sheetRankingId, detailedRankings.meta, detailedRankings.dataUpdatedAt,
  );
  const sheetRanking = sheetRankings?.rankings.find((row) => row.id === sheetRankingId) ?? null;

  const {
    sortKey,
    sortDirection,
    toggleSort,
    sortedRows: sorted,
    effectivePage,
    totalPages,
    paginatedRows: paginated,
    pageStartIndex,
    rangeStart,
    rangeEnd,
    totalRows,
    onPreviousPage,
    onNextPage,
    revealRow,
  } = useYieldLeaderboardController(rows);
  useImperativeHandle(ref, () => ({ revealRow }), [revealRow]);
  const prefetch = usePrefetchStablecoin();
  const visibleExpandedId = useMemo(
    () => (expandedId !== null && paginated.some((row) => row.id === expandedId) ? expandedId : null),
    [expandedId, paginated],
  );
  const handleToggleExpanded = useCallback(
    (stablecoinId: string) => {
      const opening = expandedIdRef.current !== stablecoinId;
      if (opening) {
        const row = rowsById.get(stablecoinId);
        trackEvent("yield_row_action", {
          action: "history_opened",
          coin_id: stablecoinId,
          warning_count: selectRowInvestmentWarningSignals(row?.warningSignals, Boolean(row?.isTokenizedFund)).length,
        });
      }
      expandedIdRef.current = opening ? stablecoinId : null;
      setExpandedId(expandedIdRef.current);
    },
    [rowsById],
  );
  const handleOpenSourceSheet = useCallback(
    (stablecoinId: string) => {
      const row = rowsById.get(stablecoinId);
      trackEvent("yield_row_action", {
        action: "source_opened",
        coin_id: stablecoinId,
        warning_count: selectRowInvestmentWarningSignals(row?.warningSignals, Boolean(row?.isTokenizedFund)).length,
      });
      setSheetRankingId(stablecoinId);
    },
    [rowsById],
  );
  const handleToggleSort = useCallback(
    (key: YieldTableSortKey) => {
      const direction = sortKey === key && sortDirection === "desc" ? "asc" : "desc";
      trackEvent("yield_sort_changed", { sort_by: key, direction });
      toggleSort(key);
    },
    [sortDirection, sortKey, toggleSort],
  );
  const handleOpenCompare = useCallback(() => {
    setCompareDrawerOpen(true);
    trackEvent("yield_compare_opened", { source: "tray", coin_count: compare.ids.length });
  }, [compare.ids.length]);

  useEffect(() => {
    if (initialCompareProcessed.current) return;
    initialCompareProcessed.current = true;
    if (!initialCompareDeepLink.current) return;
    queueMicrotask(() => setCompareDrawerOpen(true));
    trackEvent("yield_compare_opened", { source: "deep_link", coin_count: compare.ids.length });
  }, [compare.ids.length]);

  const boardContext = useMemo<YieldLeaderboardBoardContextValue>(
    () => ({
      ...createYieldLeaderboardPayloadFrame({
        logos,
        riskFreeRate,
        medianApy,
        scalingFactor,
        benchmarks,
        methodologyVersion,
        sourceClock,
      }),
      compareHas: compare.has,
      compareCanAdd: compare.canAdd,
      onPrefetch: prefetch,
      onHoverRow,
      onToggleExpanded: handleToggleExpanded,
      onOpenSourceSheet: handleOpenSourceSheet,
      onToggleCompare: compare.toggle,
    }),
    [
      benchmarks,
      compare.canAdd,
      compare.has,
      compare.toggle,
      handleOpenSourceSheet,
      handleToggleExpanded,
      logos,
      medianApy,
      methodologyVersion,
      onHoverRow,
      prefetch,
      riskFreeRate,
      scalingFactor,
      sourceClock,
    ],
  );

  return (
    <TooltipProvider>
      <YieldLeaderboardProvider value={boardContext}>
      {filterSummary ? (
        <LeaderboardHeading
          summary={filterSummary}
          sortKey={sortKey}
          sortDirection={sortDirection}
          exportRows={sorted}
          updatedAt={effectiveUpdatedAt}
          sourceClock={sourceClock}
          methodologyLabel={methodologyLabel}
        />
      ) : null}
      {isDesktop !== true ? (
        <div className="space-y-3 md:hidden">
          <MobileSortPanel kicker="Sort leaderboard">
            <MobileSortPills
              options={MOBILE_SORT_OPTIONS}
              sortKey={sortKey}
              sortDirection={sortDirection}
              onSort={handleToggleSort}
              ariaLabel="Sort yield leaderboard"
            />
          </MobileSortPanel>

          {sorted.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 bg-background/35 px-4 py-8 text-center text-sm text-muted-foreground">
              {emptyMessage ?? "No yield data available."}
            </div>
          ) : (
            <>
              <div className="space-y-3">
                {paginated.map((row) => {
                  const isCompared = compare.has(row.id);
                  const compareDisabled = !isCompared && !compare.canAdd;
                  return (
                    <YieldMobileCard
                      key={row.id}
                      row={row}
                      logo={getLogoSrc(logos, row.id)}
                      riskFreeRate={riskFreeRate}
                      medianApy={medianApy}
                      scalingFactor={scalingFactor}
                      benchmarks={benchmarks}
                      methodologyVersion={methodologyVersion}
                      sourceClock={sourceClock}
                      expanded={visibleExpandedId === row.id}
                      highlighted={highlightedRowId === row.id}
                      isCompared={isCompared}
                      compareDisabled={compareDisabled}
                      onToggleExpanded={handleToggleExpanded}
                      onOpenSourceSheet={handleOpenSourceSheet}
                      onToggleCompare={compare.toggle}
                    />
                  );
                })}
              </div>
              <TablePagination
                page={effectivePage}
                totalPages={totalPages}
                rangeStart={rangeStart}
                rangeEnd={rangeEnd}
                total={totalRows}
                onPrevious={onPreviousPage}
                onNext={onNextPage}
                noun="coins"
                className="pharos-table-shell"
                bordered={false}
              />
            </>
          )}
        </div>
      ) : null}

      {isDesktop !== false ? (
        <div className="hidden md:block">
          <YieldInstrumentBoard
            rows={paginated}
            pageStartIndex={pageStartIndex}
            sortKey={sortKey}
            sortDirection={sortDirection}
            onToggleSort={handleToggleSort}
            pagination={
              sorted.length > 0
                ? {
                    page: effectivePage,
                    totalPages,
                    rangeStart,
                    rangeEnd,
                    total: totalRows,
                    onPrevious: onPreviousPage,
                    onNext: onNextPage,
                    noun: "coins",
                  }
                : undefined
            }
            expandedId={visibleExpandedId}
            highlightedRowId={highlightedRowId}
            emptyMessage={emptyMessage}
          />
        </div>
      ) : null}
      <YieldSourceSheet
        ranking={sheetRanking}
        loading={detailedRankings.isLoading}
        error={detailedRankings.error}
        onRetry={() => { void detailedRankings.refetch(); }}
        logo={sheetRankingId ? getLogoSrc(logos, sheetRankingId) : undefined}
        riskFreeRate={riskFreeRate}
        medianApy={medianApy}
        benchmarks={benchmarks}
        sourceClock={sheetSourceClock}
        open={sheetRankingId !== null}
        onOpenChange={(open) => {
          if (!open) setSheetRankingId(null);
        }}
      />
      <YieldCompareTray rows={comparisonRows} logos={logos} onOpenDrawer={handleOpenCompare} />
      {compare.ids.length > 0 ? <div className="h-20 sm:hidden" aria-hidden="true" /> : null}
      <YieldCompareDrawer
        open={compareDrawerOpen}
        onOpenChange={setCompareDrawerOpen}
        rows={comparisonRows}
        logos={logos}
        sourceClock={sourceClock}
        updatedAt={effectiveUpdatedAt}
        methodologyLabel={methodologyLabel}
      />
      </YieldLeaderboardProvider>
    </TooltipProvider>
  );
}

interface YieldMobileCardProps {
  row: YieldViewModelRow;
  logo?: string;
  riskFreeRate: number;
  medianApy: number | null;
  /** Payload scaling factor; threaded so any PYS reuse matches the board. */
  scalingFactor: number;
  /**
   * Benchmark registry from the payload. Lets a row with no published rate
   * resolve its zone-chip benchmark from its own benchmarkKey instead of the
   * chart-wide USD frame.
   */
  benchmarks?: YieldBenchmarkRegistry | null;
  /** Payload methodology version; gates the v8.43 re-base reference during a deploy window. */
  methodologyVersion?: string | null;
  /** Parent-sampled source clock; rows re-derive source-age display at its crossings. */
  sourceClock?: YieldSourceDisplayClock | null;
  expanded: boolean;
  highlighted?: boolean;
  isCompared: boolean;
  compareDisabled: boolean;
  onToggleExpanded: (stablecoinId: string) => void;
  onOpenSourceSheet: (stablecoinId: string) => void;
  onToggleCompare: (stablecoinId: string) => void;
}

/** Every refilter restamps these on fresh row objects, and the card prints neither. */
const RANK_STAMP_KEYS: ReadonlySet<string> = new Set(["viewRank", "rankLabel"]);

function hasSameFields(a: object, b: object, ignored?: ReadonlySet<string>): boolean {
  const previous = a as Record<string, unknown>;
  const next = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    if (!ignored?.has(key) && !Object.is(previous[key], next[key])) return false;
  }
  return true;
}

function hasSameCardRow(a: YieldViewModelRow, b: YieldViewModelRow): boolean {
  if (a === b) return true;
  const { cohortPercentile: previousCohort, ...previous } = a;
  const { cohortPercentile: nextCohort, ...next } = b;
  return hasSameFields(previous, next, RANK_STAMP_KEYS) && hasSameFields(previousCohort ?? {}, nextCohort ?? {});
}

/** Skips cards whose coin did not change, so typing a filter renders only the rows that enter. */
export const YieldMobileCard = memo(function YieldMobileCard({
  row,
  logo,
  riskFreeRate,
  medianApy,
  scalingFactor,
  benchmarks = null,
  methodologyVersion = null,
  sourceClock = null,
  expanded,
  highlighted = false,
  isCompared,
  compareDisabled,
  onToggleExpanded,
  onOpenSourceSheet,
  onToggleCompare,
}: YieldMobileCardProps) {
  const {
    display: {
      pysColor,
      grade,
      safetyScore,
      stabilityPct,
      safetySrLabel,
      tvlIsNative,
      tvlLabel,
      depthDisplay,
      warningCount,
      sourceRiskSummary,
      confidenceLabel,
      freshness,
      sourceRiskScore,
      sourceRiskDrivers,
      rankChip,
      pysNullReasonText,
      availableSources,
      altSourceCount,
      benchmarkReferenceText,
      breakdown: { adjustedRiskPenalty, benchmarkSpread, sourceRiskPenalty, sustainabilityMult },
    },
    resolvedBenchmark,
    workbenchLink,
    displaySafety,
  } = useMemo(
    () =>
      projectYieldLeaderboardRow(
        row,
        createYieldLeaderboardPayloadFrame({
          logos: {},
          riskFreeRate,
          medianApy,
          scalingFactor,
          benchmarks,
          methodologyVersion,
          sourceClock,
        }),
      ),
    [row, scalingFactor, methodologyVersion, riskFreeRate, medianApy, benchmarks, sourceClock],
  );

  return (
    <article
      data-yield-row-display={row.id}
      data-yield-grade={grade ?? ""}
      data-yield-safety-score={safetyScore ?? ""}
      data-yield-pys={row.pharosYieldScore ?? ""}
      data-yield-source-risk={sourceRiskScore ?? ""}
      data-yield-freshness={freshness?.displayText ?? ""}
      data-yield-warning-count={warningCount}
      data-yield-benchmark={benchmarkReferenceText}
      data-highlighted={highlighted ? "true" : undefined}
      className={`pharos-card-shell rounded-xl p-4 ${warningCount >= 2 ? "border-l-2 border-l-state-warn-solid/60" : ""} ${highlighted ? "ring-2 ring-brand-accent-text/60 bg-accent/25" : ""}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            href={buildStablecoinUrl(row.id)}
            className="pharos-focus-ring flex min-w-0 items-center gap-2 rounded-md"
          >
            <StablecoinLogo src={logo} name={row.name} size={30} />
            <span className="min-w-0">
              <span className="flex items-baseline gap-2">
                <span className="font-semibold text-foreground">{row.symbol}</span>
                <span className="truncate text-xs text-muted-foreground">{row.name}</span>
              </span>
            </span>
          </Link>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-mono text-lg font-semibold leading-none tabular-nums text-foreground">
            {formatPercent(row.apy30d)}
          </p>
          <p className={`mt-1 inline-flex items-center justify-end gap-1 font-mono text-xs tabular-nums ${pysColor}`}>
            {row.pharosYieldScore !== null ? (
              <>
                <span>PYS {formatScore(row.pharosYieldScore)}</span>
                {rankChip ? <YieldRankChangeChip rankChip={rankChip} compact /> : null}
                <YieldCohortChip cohort={row.cohortPercentile} />
              </>
            ) : pysNullReasonText ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" className="pharos-focus-ring cursor-help rounded-xs">
                    PYS —
                  </button>
                </TooltipTrigger>
                <TooltipContent className="max-w-[220px] text-2xs">{pysNullReasonText}</TooltipContent>
              </Tooltip>
            ) : (
              <span>PYS —</span>
            )}
          </p>
        </div>
      </div>
      <p className="mt-1.5 truncate text-2xs text-muted-foreground">{row.yieldSource}</p>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {row.coinStates?.[0] ? <CoinStateChip state={row.coinStates[0]} /> : null}
        <YieldSafetyBadge
          grade={grade}
          safetyScore={safetyScore}
          safetySrLabel={safetySrLabel}
          opportunityDerived={isOpportunityDerivedSafety(row.provenance?.safetyProvenance)}
          usedDefaultSafety={displaySafety.usedDefaultSafety}
          tokenizedFund={row.isTokenizedFund}
          compact
        />
        <YieldZoneChip
          safetyScore={displaySafety.safetyScore}
          apy30d={row.apy30d}
          benchmarkRate={resolvedBenchmark.rate}
        />
        <span className="text-3xs font-medium text-muted-foreground">
          {YIELD_TYPE_LABELS[row.yieldType] ?? row.yieldType}
        </span>
        {confidenceLabel ? (
          <span className="text-3xs font-medium text-muted-foreground">{confidenceLabel}</span>
        ) : null}
        <MobileMetricPill>
          TVL{" "}
          <span className={tvlIsNative ? "text-muted-foreground" : "font-mono tabular-nums text-foreground"}>
            {tvlLabel}
          </span>
        </MobileMetricPill>
        {stabilityPct !== null ? (
          <MobileMetricPill>
            Stability <span className="font-mono tabular-nums text-foreground">{stabilityPct}%</span>
          </MobileMetricPill>
        ) : null}
        {freshness ? (
          <YieldFreshnessLabel
            freshness={freshness}
            render={({ className, label }) => <MobileMetricPill className={className}>{label}</MobileMetricPill>}
          />
        ) : null}
        <YieldSignalsIndicator
          row={row}
          sourceRiskSummary={sourceRiskSummary}
          variant="mobile"
        />
      </div>

      <div className="mt-3 pharos-inset px-3 py-2 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <p>{benchmarkReferenceText}</p>
          <YieldSourceRiskBar score={sourceRiskScore} compact tooltip />
        </div>
        <p className="mt-1" title={depthDisplay.description}>
          {depthDisplay.isNativeUnmeasured ? depthDisplay.phrase : `Depth: ${depthDisplay.label}`}
        </p>
        {sourceRiskSummary ? (
          <p className="mt-1 font-mono text-2xs tabular-nums text-state-warn-bright">
            {sourceRiskSummary}
          </p>
        ) : null}
      </div>

      {warningCount > 0 ? (
        <ul className="mt-3 space-y-1 text-xs text-state-warn-bright">
          {selectRowInvestmentWarningSignals(row.warningSignals, Boolean(row.isTokenizedFund)).slice(0, 2).map((signal) => (
            <li key={signal}>{formatYieldWarningSignal(signal)}</li>
          ))}
        </ul>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <YieldWatchlistStar stablecoinId={row.id} symbol={row.symbol} className="h-11 w-11 min-w-11" />
        <button
          type="button"
          aria-pressed={isCompared}
          disabled={compareDisabled}
          onClick={() => onToggleCompare(row.id)}
          aria-label={`Add ${row.symbol} to compare`}
          className="pharos-focus-ring inline-flex h-11 w-11 min-w-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span
            aria-hidden="true"
            className={`h-4 w-4 rounded-sm border ${
              isCompared
                ? "border-foreground bg-foreground ring-2 ring-inset ring-background"
                : "border-border/70 bg-background/60"
            }`}
          />
        </button>
        <button
          type="button"
          onClick={() => onToggleExpanded(row.id)}
          className="pharos-focus-ring inline-flex min-h-11 items-center rounded-full border border-border/60 bg-background/60 px-4 py-2 text-xs font-medium text-foreground hover:bg-accent"
          aria-expanded={expanded}
        >
          {expanded ? "Hide history" : "Show history"}
        </button>
        <button
          type="button"
          onClick={() => onOpenSourceSheet(row.id)}
          className="pharos-focus-ring inline-flex min-h-11 items-center rounded-full border border-border/60 bg-background/60 px-4 py-2 text-xs font-medium text-foreground hover:bg-accent"
        >
          {altSourceCount > 0 ? `${1 + altSourceCount} sources` : "Source"}
        </button>
        <TableSourceLink
          href={row.yieldSourceUrl}
          onClick={() => {
            trackEvent("yield_row_action", {
              action: "provider_opened",
              coin_id: row.id,
              warning_count: warningCount,
            });
          }}
          className="min-h-11 rounded-full border border-border/60 bg-background/60 px-4 py-2 text-xs font-medium"
          iconClassName="h-3.5 w-3.5"
        >
          Provider
        </TableSourceLink>
        <Link
          href={workbenchLink.href}
          prefetch={false}
          onClick={() => {
            trackEvent("yield_row_action", {
              action: "deep_dive_opened",
              coin_id: row.id,
              warning_count: warningCount,
            });
          }}
          aria-label={
            workbenchLink.isWorkbench
              ? `Deep dive — ${workbenchLink.label} for ${row.symbol}`
              : `${workbenchLink.label} for ${row.symbol}`
          }
          className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-full border border-border/60 bg-background/60 px-4 py-2 text-xs font-medium text-foreground hover:bg-accent"
        >
          <span>{workbenchLink.isWorkbench ? "Deep dive" : workbenchLink.label}</span>
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      </div>

      {expanded ? (
        <div className="mt-4 pharos-inset px-3 py-3">
          {row.pharosYieldScore !== null ? (
            <YieldWhyPysStrip
              benchmarkSpread={benchmarkSpread}
              benchmarkLabel={row.benchmarkLabel}
              benchmarkRate={resolvedBenchmark.publishedRate}
              stabilityPct={stabilityPct}
              sustainabilityMult={sustainabilityMult}
              grade={grade}
              safetyScore={safetyScore}
              tokenizedFund={row.isTokenizedFund}
              adjustedRiskPenalty={adjustedRiskPenalty}
              sourceRiskPenalty={sourceRiskPenalty}
              sourceRiskDriverLabel={sourceRiskDrivers[0]?.label ?? null}
            />
          ) : null}
          <YieldHistoryChart
            stablecoinId={row.id}
            benchmarkRate={resolvedBenchmark.rate}
            benchmarkLabel={resolvedBenchmark.label}
            benchmarkIsFallback={resolvedBenchmark.isFallback}
            medianApy={medianApy}
            compact
            availableSources={availableSources}
          />
        </div>
      ) : null}
    </article>
  );
}, ({ row: previousRow, ...previous }, { row: nextRow, ...next }) =>
  hasSameCardRow(previousRow, nextRow) && hasSameFields(previous, next));
