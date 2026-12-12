"use client";

import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { TableCell } from "@/components/table";
import { DataTableEmptyRow, DataTableShell, type DataTableColumn } from "@/components/data-table-shell";
import { StablecoinIdentity } from "@/components/stablecoin-identity";
import { InteractiveTableRow } from "@/components/interactive-table-row";
import { BalanceBar } from "@/components/liquidity/balance-bar";
import { Badge } from "@/components/ui/badge";
import { usePrefetchStablecoin } from "@/hooks/use-prefetch-stablecoin";
import { useSortedPaginatedTable } from "@/hooks/use-sorted-paginated-table";
import { formatCurrency, formatPercent } from "@shared/lib/format";
import { getNetColor } from "@shared/lib/classification/flows";
import { prettifyProtocol, PROTOCOL_LOGOS } from "@/lib/dex-display-constants";
import { formatLiquiditySourceMix, getLiquidityCoverageBadge } from "@/lib/liquidity-coverage";
import { getScoreColor, getDurabilityColor } from "@/lib/severity-colors";
import { TABLE_PAGE_SIZE } from "@/lib/constants";
import {
  compareLiquidityRows,
  computeDepthToMcapRatio,
  informativeVolumeLowerBound,
  LIQUIDITY_NR_REASON_LABELS,
  type LiquidityRow,
  type LiquiditySortKey,
} from "@/components/liquidity/liquidity-table-logic";
import { describeDexVolume } from "@/lib/dex-volume-display";
import { dexVolumeToTvlRatio } from "@shared/lib/dex-volume-availability";
import { MethodologyHint } from "@/components/methodology-hint";
import type { LiquidityScoreUnavailableReason } from "@shared/types/dex-liquidity";

export { type LiquidityRow, type LiquiditySortKey } from "@/components/liquidity/liquidity-table-logic";

interface LiquidityTableProps {
  rows: LiquidityRow[];
  logos: Record<string, string> | undefined;
  searchQuery: string;
  onRowClick: (id: string) => void;
  /** Workbench toolbar (filters + search + export) rendered inside the table shell header. */
  toolbar?: ReactNode;
  onClearFilters?: () => void;
}

// Let rank scroll away while the name stays beside every metric and its sort control.
const LIQUIDITY_IDENTITY_CLASS =
  "pharos-table-sticky-metric min-w-[122px] max-w-[122px] sm:min-w-[150px] sm:max-w-[150px] xl:min-w-[170px] xl:max-w-[170px]";
const LIQUIDITY_COLUMNS: readonly DataTableColumn<LiquiditySortKey>[] = [
  { id: "rank", label: "#", className: "w-9 px-2 text-right sm:w-12 sm:px-3" },
  { id: "name", label: "Name", className: LIQUIDITY_IDENTITY_CLASS },
  {
    id: "score",
    label: "Score",
    // Hidden below sm so "Score" fits the narrow phone column; the hero row keeps the hint.
    headerAdornment: <span className="hidden sm:inline-flex"><MethodologyHint topic="liquidityScore" /></span>,
    sortKey: "score",
    className: "isolate w-[5.25rem] text-right sm:w-[7.25rem]",
  },
  { id: "tvl", label: "DEX TVL", sortKey: "tvl", className: "w-[6.5rem] text-right" },
  {
    id: "depthRatio",
    label: "Depth/MCap",
    sortKey: "depthRatio",
    className: "w-[6.25rem] text-right",
    title: "DEX TVL divided by circulating supply",
  },
  { id: "tvlTrend", label: "TVL 7d", sortKey: "tvlTrend", className: "w-24 text-right" },
  { id: "volume", label: "24h vol", sortKey: "volume", className: "w-[6.5rem] text-right" },
  { id: "volume7d", label: "7d vol", sortKey: "volume7d", className: "w-[6.5rem] text-right" },
  { id: "vtRatio", label: "Vol/TVL", sortKey: "vtRatio", className: "w-24 text-right" },
  { id: "pools", label: "Pools", sortKey: "pools", className: "w-[4.75rem] text-right" },
  { id: "chains", label: "Chains", sortKey: "chains", className: "w-[5.25rem] text-right" },
  { id: "topProtocol", label: "Top protocol", className: "w-36 text-left" },
  { id: "balance", label: "Balance", sortKey: "balance", className: "w-28 text-right" },
  { id: "organic", label: "Organic", sortKey: "organic", className: "w-[5.5rem] text-right" },
  { id: "durability", label: "Durability", sortKey: "durability", className: "w-28 text-right" },
] as const;

/** NR plus the producer's reason; a row without a recorded reason says only NR. */
function NotRatedScore({ reason }: { reason: LiquidityScoreUnavailableReason | null }) {
  const label = reason && LIQUIDITY_NR_REASON_LABELS[reason];
  return (
    <span
      className="text-muted-foreground"
      data-reason-code={reason ?? undefined}
      title={label ?? undefined}
      aria-label={label ? `NR: ${label}` : "NR"}
    >
      NR
      {label ? <span className="block whitespace-normal text-2xs font-sans leading-tight">{label}</span> : null}
    </span>
  );
}

/**
 * A partial window shows its admitted sum as a muted lower bound, never as the
 * total (R1/R7). A bound of zero says nothing and reads like a measured zero, so
 * it stays an unavailable dash with the partial title.
 */
function VolumeCell({ volume }: { volume: ReturnType<typeof describeDexVolume> }) {
  if (volume.view.valueUsd != null) return volume.text;
  return <span className="text-muted-foreground">{informativeVolumeLowerBound(volume) ?? volume.text}</span>;
}

export function LiquidityTable({
  rows,
  logos,
  searchQuery,
  onRowClick,
  toolbar,
  onClearFilters,
}: LiquidityTableProps) {
  const {
    sortKey,
    sortDirection,
    toggleSort,
    getAriaSortValue,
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
  } = useSortedPaginatedTable<LiquidityRow, LiquiditySortKey>(rows, {
    defaultKey: "score",
    defaultDirection: "desc",
    compareRows: compareLiquidityRows,
    pageSize: TABLE_PAGE_SIZE,
    resetPageOnTotalChange: true,
  });
  const prefetch = usePrefetchStablecoin();

  return (
    <div className="space-y-2">
      <DataTableShell
        tableId="liquidity-leaderboard"
        testId="liquidity-leaderboard-table"
        columns={LIQUIDITY_COLUMNS}
        topSlot={toolbar ? <div className="pharos-table-toolbar">{toolbar}</div> : undefined}
        striped
        stickyHeader
        stickyMode="page"
        sort={{
          sortKey,
          sortDirection,
          toggleSort,
          getAriaSortValue,
        }}
        mobileScrollHint="Swipe sideways for volume, pools, chains, top protocol and pool quality."
        viewportClassName="@container scroll-pl-[122px] pb-[calc(var(--mobile-utility-safe-offset)-1rem)] sm:scroll-pl-[150px] sm:pb-0 xl:scroll-pl-[170px]"
        viewportProps={{ compactBottomPadding: false }}
        pagination={{
          page: effectivePage,
          totalPages,
          rangeStart,
          rangeEnd,
          total: totalRows,
          onPrevious: onPreviousPage,
          onNext: onNextPage,
          noun: "coins observed on DEX",
        }}
      >
        {paginated.map((row, index) => {
          const liq = row.liq;
          const depthRatio = computeDepthToMcapRatio(liq.totalTvlUsd, row.mcapUsd);
          const vtRatio = dexVolumeToTvlRatio(liq.totalVolume24hUsd, liq.totalTvlUsd);
          const volume24h = describeDexVolume(liq.totalVolume24hUsd, liq.volume24hAvailability);
          const volume7d = describeDexVolume(liq.totalVolume7dUsd, liq.volume7dAvailability);
          const topProtocol = Object.entries(liq.protocolTvl).sort((a, b) => b[1] - a[1])[0];
          const coverageBadge = getLiquidityCoverageBadge(liq.coverageClass, liq.unavailableReason);

          return (
            <InteractiveTableRow
              key={row.meta.id}
              onActivate={() => onRowClick(row.meta.id)}
              onHover={() => prefetch(row.meta.id)}
              className="h-11 sm:h-auto"
            >
              <TableCell className="px-2 text-right text-muted-foreground text-xs pharos-numeric sm:px-3">
                {/* NR rows are not ranked: their order within the NR group is the active column's. */}
                {liq.liquidityScore != null ? pageStartIndex + index + 1 : "—"}
              </TableCell>
              <TableCell className={LIQUIDITY_IDENTITY_CLASS}>
                <Link
                  href={buildStablecoinUrl(row.meta.id)}
                  prefetch={false}
                  aria-label={`Open ${row.meta.symbol} profile`}
                  className="pharos-focus-ring block min-w-0 rounded-md"
                >
                  <StablecoinIdentity
                    logoSrc={logos?.[row.meta.id]}
                    name={row.meta.name}
                    symbol={row.meta.symbol}
                    logoSize={24}
                    className="min-w-0"
                    textClassName="min-w-0"
                    symbolRowClassName="min-w-0 gap-1.5"
                    symbolClassName="truncate"
                    badge={
                      <Badge
                        variant="outline"
                        className={`text-3xs ${coverageBadge.className} ${coverageBadge.label === "Mixed" || coverageBadge.label === "Primary" ? "hidden sm:inline-flex" : ""}`}
                        title={liq.unavailableReason ?? formatLiquiditySourceMix(liq.sourceMix)}
                      >
                        {coverageBadge.label}
                      </Badge>
                    }
                    nameClassName="truncate max-w-[140px] text-xs text-muted-foreground hidden xl:inline"
                  />
                </Link>
                <Link
                  href={buildStablecoinUrl(row.meta.id, "#dex-liquidity")}
                  prefetch={false}
                  aria-label={`Open ${row.meta.symbol} liquidity detail`}
                  className="pharos-focus-ring ml-8 inline-flex min-h-6 items-center rounded-sm text-xs text-brand-accent-text underline-offset-2 hover:underline"
                >
                  Liquidity →
                </Link>
              </TableCell>
              <TableCell className="text-right pharos-numeric">
                {liq.liquidityScore != null ? (
                  <span className={getScoreColor(liq.liquidityScore)}>{liq.liquidityScore}</span>
                ) : (
                  <NotRatedScore reason={liq.liquidityScoreUnavailableReason ?? (liq.effectiveDepth?.coverage === "unavailable" ? "swap-availability-unverified" : null)} />
                )}
              </TableCell>
              <TableCell className="text-right pharos-numeric">{liq.totalTvlUsd == null ? "N/A" : formatCurrency(liq.totalTvlUsd)}</TableCell>
              <TableCell className="text-right pharos-numeric text-sm">
                {depthRatio != null ? (
                  depthRatio > 0 && depthRatio < 0.0005 ? "<0.1%" : formatPercent(depthRatio * 100, 1)
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="text-right pharos-numeric text-sm">
                {liq.tvlChange7d != null ? (
                  <span className={getNetColor(liq.tvlChange7d, { positiveInclusiveZero: true })}>
                    {liq.tvlChange7d >= 0 ? "\u2191" : "\u2193"}
                    {Math.abs(liq.tvlChange7d).toFixed(1)}%
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="text-right pharos-numeric" title={volume24h.title}>
                <VolumeCell volume={volume24h} />
              </TableCell>
              <TableCell className="text-right pharos-numeric" title={volume7d.title}>
                <VolumeCell volume={volume7d} />
              </TableCell>
              <TableCell className="text-right pharos-numeric text-sm">
                {vtRatio != null ? formatPercent(vtRatio * 100, 1) : <span className="text-muted-foreground">—</span>}
              </TableCell>
              <TableCell className="text-right pharos-numeric">{liq.poolCount}</TableCell>
              <TableCell className="text-right pharos-numeric">{liq.chainCount}</TableCell>
              <TableCell className="text-left text-sm text-muted-foreground">
                {topProtocol ? (
                  <span className="flex min-w-0 items-center gap-1.5">
                    {PROTOCOL_LOGOS[topProtocol[0]] && (
                      <Image
                        src={PROTOCOL_LOGOS[topProtocol[0]]}
                        alt=""
                        width={16}
                        height={16}
                        className="rounded-full shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{prettifyProtocol(topProtocol[0])}</span>
                  </span>
                ) : (
                  "—"
                )}
              </TableCell>
              <TableCell className="text-right">
                {liq.weightedBalanceRatio != null ? (
                  <BalanceBar ratio={liq.weightedBalanceRatio} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="text-right pharos-numeric">
                {liq.organicFraction != null ? `${Math.round(liq.organicFraction * 100)}%` : "—"}
              </TableCell>
              <TableCell className="text-right">
                {liq.durabilityScore != null ? (
                  <span className={`pharos-numeric ${getDurabilityColor(liq.durabilityScore)}`}>
                    {liq.durabilityScore}
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
            </InteractiveTableRow>
          );
        })}
        {sorted.length === 0 && (
          <DataTableEmptyRow colSpan={LIQUIDITY_COLUMNS.length} className="overflow-visible">
            <span className="sticky left-2 flex w-[calc(100cqw-1rem)] flex-col items-center gap-3 whitespace-normal">
              <span>
                {searchQuery
                  ? `Nothing matched "${searchQuery}". Try a symbol like USDT.`
                  : "No coins match. Loosen the filter."}
              </span>
              {onClearFilters ? (
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="pharos-focus-ring rounded-full border border-border/60 px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  Clear filters
                </button>
              ) : null}
            </span>
          </DataTableEmptyRow>
        )}
      </DataTableShell>
    </div>
  );
}
