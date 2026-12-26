"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { Search, X } from "lucide-react";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { useReportCardsV9Table } from "@/hooks/api-hooks";
import { useCoinStates } from "@/hooks/use-coin-states";
import { useSortedPaginatedTable } from "@/hooks/use-sorted-paginated-table";
import type { TableSortState } from "@/hooks/use-sorted-table-rows";
import { buildV9SafetyTableMap } from "@/lib/safety-score-v9-consumers";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  buildSupplyObservationProvenance,
  classifySupplyAmountCoverage,
  type SupplyCoverage,
} from "@shared/lib/supply-provenance";
import { getReportCardGradeRank } from "@shared/lib/report-card-core";
import { formatCurrency, formatDateTimeLocale } from "@shared/lib/format";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import {
  GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES,
  GENIUS_STATUS_SHORT_LABELS,
} from "@shared/lib/genius";
import type { AliasSurface, EntityKind, EntityRole } from "@shared/types/entities";
import { getLogoSrc, logosById } from "@/lib/logos";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { SafetyGradeBadge } from "@/components/safety-scores/safety-grade-badge";
import { CoinStateChip } from "@/components/coin-state-chip";
import {
  DataTableEmptyRow,
  DataTableShell,
  type DataTableColumn,
} from "@/components/data-table-shell";
import { TableCell, TableRow } from "@/components/table";
import { Input } from "@/components/ui/input";
import {
  SURFACE_SHORT_LABELS,
  formatEntityShareLabel,
} from "@/lib/entities/labels";
import type { EntityUnifiedCoinRow } from "@/lib/entities/hub-model";

type ExposureSortKey = "coin" | "supply" | "grade" | "share";

interface SupplyRowObservation {
  value: number | null;
  coverage: SupplyCoverage;
  isFrozenSnapshot: boolean;
  frozenAt: string | null;
}

const SCALABILITY_THRESHOLD = 15;
const PAGE_SIZE = 25;

const SURFACE_FILTER_ORDER: readonly AliasSurface[] = [
  "custody-provider",
  "mica-issuer",
  "genius-issuer",
  "reserve-obligor",
  "reserve-intermediary",
  "attestor",
  "oracle-provider",
  "bridge-protocol",
  "infrastructure-tag",
];

const LIFECYCLE_STATUS_LABELS: Readonly<Record<string, string>> = {
  "pre-launch": "Pre-launch",
  frozen: "Frozen",
  delisted: "Delisted",
  quarantined: "Quarantined",
};

function cmpText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCoinIdentity(left: EntityUnifiedCoinRow, right: EntityUnifiedCoinRow): number {
  return (
    cmpText(left.symbol.toLowerCase(), right.symbol.toLowerCase()) ||
    cmpText(left.symbol, right.symbol) ||
    cmpText(left.coinId, right.coinId)
  );
}

function getSurfaceLabel(surface: AliasSurface, entityRoles: readonly EntityRole[]): string {
  if (surface === "bridge-protocol" && !entityRoles.includes("bridge-rail")) {
    return "Protocol rail";
  }
  return SURFACE_SHORT_LABELS[surface];
}

function formatRetainedTimestamp(updatedAtMs: number | undefined): string | null {
  if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
    return null;
  }
  return `${formatDateTimeLocale(Math.floor(updatedAtMs / 1000))} UTC`;
}

export interface EntityExposuresTableProps {
  entityName: string;
  entityRoles?: readonly EntityRole[];
  entityKind?: EntityKind;
  rows: readonly EntityUnifiedCoinRow[];
  screenerHref: string | null;
  screenerCustodyHref: string | null;
  hasOtherSections: boolean;
}

function ScreenerActionLinks({
  screenerHref,
  screenerCustodyHref,
}: {
  screenerHref: string | null;
  screenerCustodyHref: string | null;
}) {
  if (!screenerHref && !screenerCustodyHref) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {screenerHref ? (
        <Link
          href={screenerHref}
          prefetch={false}
          className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
        >
          Open in Screener
        </Link>
      ) : null}
      {screenerCustodyHref ? (
        <Link
          href={screenerCustodyHref}
          prefetch={false}
          className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center px-3 text-xs font-medium sm:min-h-8"
        >
          Custody coins in Screener
        </Link>
      ) : null}
    </div>
  );
}

export function EntityExposuresTable({
  entityName,
  entityRoles = [],
  entityKind = "legal-entity",
  rows,
  screenerHref,
  screenerCustodyHref,
  hasOtherSections,
}: EntityExposuresTableProps) {
  const [selectedSurface, setSelectedSurface] = useState<AliasSurface | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const {
    data: stablecoinsData,
    isLoading: stablecoinsLoading,
    isError: stablecoinsError,
    dataUpdatedAt: stablecoinsUpdatedAt,
  } = useStablecoins({ enabled: rows.length > 0 });
  const {
    data: reportData,
    isLoading: reportLoading,
    isError: reportError,
    dataUpdatedAt: reportUpdatedAt,
  } = useReportCardsV9Table({ enabled: rows.length > 0 });
  const { byId: coinStatesById } = useCoinStates({ enabled: rows.length > 0 });

  const showDirectScreenerLinks = entityKind !== "protocol-network";

  const supplyById = useMemo(() => {
    const map = new Map<string, SupplyRowObservation>();
    for (const asset of stablecoinsData?.peggedAssets ?? []) {
      map.set(asset.id, {
        value: getCirculatingRawOrNull(asset),
        coverage: classifySupplyAmountCoverage(buildSupplyObservationProvenance(asset)),
        isFrozenSnapshot: asset.frozen === true,
        frozenAt: typeof asset.frozenAt === "string" ? asset.frozenAt : null,
      });
    }
    return map;
  }, [stablecoinsData]);

  const safetyById = useMemo(() => {
    const projection = reportData
      ? buildV9SafetyTableMap(reportData, reportData.safetyScoreIdentity)
      : null;
    return projection?.status === "available" ? projection.value : {};
  }, [reportData]);

  const surfaceCounts = useMemo(() => {
    const counts = new Map<AliasSurface, number>();
    for (const row of rows) {
      for (const surface of row.surfaces) {
        counts.set(surface, (counts.get(surface) ?? 0) + 1);
      }
    }
    return SURFACE_FILTER_ORDER.filter((surface) => counts.has(surface)).map((surface) => ({
      surface,
      count: counts.get(surface) ?? 0,
    }));
  }, [rows]);

  const showRoleFilters = surfaceCounts.length > 1;
  const isLargeTable = rows.length > SCALABILITY_THRESHOLD;

  const filteredRows = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return rows.filter((row) => {
      if (selectedSurface !== "all" && !row.surfaces.includes(selectedSurface)) {
        return false;
      }
      if (query.length > 0) {
        const matchesSymbol = row.symbol.toLowerCase().includes(query);
        const matchesName = row.name.toLowerCase().includes(query);
        const matchesId = row.coinId.toLowerCase().includes(query);
        if (!matchesSymbol && !matchesName && !matchesId) return false;
      }
      return true;
    });
  }, [rows, selectedSurface, searchQuery]);

  const showCustodyColumn = useMemo(
    () => rows.some((row) => row.hasCustodySurface),
    [rows],
  );
  const showMicaColumn = useMemo(
    () => rows.some((row) => row.micaStatus !== null),
    [rows],
  );
  const showGeniusColumn = useMemo(
    () => rows.some((row) => row.geniusStatus !== null),
    [rows],
  );

  const compareRows = useCallback(
    (left: EntityUnifiedCoinRow, right: EntityUnifiedCoinRow, sort: TableSortState<ExposureSortKey>) => {
      if (sort.key === "coin") {
        const cmp = compareCoinIdentity(left, right);
        return sort.direction === "asc" ? cmp : -cmp;
      }

      if (sort.key === "supply") {
        const getSortableLiveSupply = (row: EntityUnifiedCoinRow): number | null => {
          if (row.status === "frozen") return null;
          const obs = supplyById.get(row.coinId);
          if (!obs || obs.isFrozenSnapshot || obs.coverage !== "complete") return null;
          return obs.value !== null && Number.isFinite(obs.value) ? obs.value : null;
        };

        const leftSupply = getSortableLiveSupply(left);
        const rightSupply = getSortableLiveSupply(right);
        if (leftSupply === null && rightSupply === null) {
          const leftActive = left.status === "active";
          const rightActive = right.status === "active";
          if (leftActive !== rightActive) return leftActive ? -1 : 1;
          return compareCoinIdentity(left, right);
        }
        if (leftSupply === null) return 1;
        if (rightSupply === null) return -1;
        if (leftSupply !== rightSupply) {
          return sort.direction === "asc" ? leftSupply - rightSupply : rightSupply - leftSupply;
        }
        return compareCoinIdentity(left, right);
      }

      if (sort.key === "grade") {
        const getSortableGradeRank = (row: EntityUnifiedCoinRow): number | null => {
          const grade = safetyById[row.coinId]?.grade;
          if (grade == null || grade === "NR") return null;
          return getReportCardGradeRank(grade);
        };

        const leftRank = getSortableGradeRank(left);
        const rightRank = getSortableGradeRank(right);
        if (leftRank === null && rightRank === null) {
          return compareCoinIdentity(left, right);
        }
        if (leftRank === null) return 1;
        if (rightRank === null) return -1;
        if (leftRank !== rightRank) {
          return sort.direction === "asc" ? leftRank - rightRank : rightRank - leftRank;
        }

        const leftScore = safetyById[left.coinId]?.score ?? null;
        const rightScore = safetyById[right.coinId]?.score ?? null;
        if (leftScore !== null && rightScore !== null && leftScore !== rightScore) {
          return sort.direction === "asc" ? leftScore - rightScore : rightScore - leftScore;
        }
        if (leftScore === null && rightScore !== null) return 1;
        if (leftScore !== null && rightScore === null) return -1;
        return compareCoinIdentity(left, right);
      }

      const leftShare = left.hasCustodySurface ? left.custodySharePct : null;
      const rightShare = right.hasCustodySurface ? right.custodySharePct : null;
      if (leftShare === null && rightShare === null) {
        if (left.hasCustodySurface !== right.hasCustodySurface) {
          return left.hasCustodySurface ? -1 : 1;
        }
        return compareCoinIdentity(left, right);
      }
      if (leftShare === null) return 1;
      if (rightShare === null) return -1;
      if (leftShare !== rightShare) {
        return sort.direction === "asc" ? leftShare - rightShare : rightShare - leftShare;
      }
      return compareCoinIdentity(left, right);
    },
    [safetyById, supplyById],
  );

  const table = useSortedPaginatedTable<EntityUnifiedCoinRow, ExposureSortKey>(filteredRows, {
    defaultKey: "supply",
    defaultDirection: "desc",
    compareRows,
    pageSize: isLargeTable ? PAGE_SIZE : Math.max(rows.length, PAGE_SIZE),
    resetPageOnTotalChange: true,
  });

  const columns = useMemo<DataTableColumn<ExposureSortKey>[]>(() => {
    const cols: DataTableColumn<ExposureSortKey>[] = [
      { id: "coin", label: "Stablecoin", sortKey: "coin", sortLabel: "Stablecoin" },
      { id: "roles", label: "Role" },
    ];
    if (showCustodyColumn) {
      cols.push({
        id: "share",
        label: "Custody share",
        sortKey: "share",
        sortLabel: "Custody share",
      });
    }
    cols.push(
      {
        id: "supply",
        label: "Live supply",
        sortKey: "supply",
        sortLabel: "Live supply",
        className: "text-right",
      },
      {
        id: "grade",
        label: "Safety grade",
        sortKey: "grade",
        sortLabel: "Safety grade",
      },
    );
    if (showMicaColumn) {
      cols.push({ id: "mica", label: "MiCA" });
    }
    if (showGeniusColumn) {
      cols.push({ id: "genius", label: "GENIUS" });
    }
    return cols;
  }, [showCustodyColumn, showMicaColumn, showGeniusColumn]);

  if (rows.length === 0) {
    return (
      <section
        id="exposures"
        className="pharos-card-shell scroll-mt-20 space-y-2 p-5"
        aria-label="Direct stablecoin exposures"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="pharos-section-title text-base">Direct exposures</h2>
          {showDirectScreenerLinks ? (
            <ScreenerActionLinks
              screenerHref={screenerHref}
              screenerCustodyHref={screenerCustodyHref}
            />
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          {hasOtherSections
            ? `No direct registry exposure links are recorded for ${entityName}. See the other sections on this page for indirect or protocol-level references.`
            : `No direct registry exposure links are currently recorded for ${entityName}.`}
        </p>
      </section>
    );
  }

  const isSupplyLoading = stablecoinsLoading && !stablecoinsData;
  const isSupplyUnavailable = stablecoinsError && !stablecoinsData;
  const isSupplyStaleRefreshFailed = stablecoinsError && Boolean(stablecoinsData);
  const supplyRetainedAt = isSupplyStaleRefreshFailed
    ? formatRetainedTimestamp(stablecoinsUpdatedAt)
    : null;

  const isGradeLoading = reportLoading && !reportData;
  const isGradeUnavailable = reportError && !reportData;
  const isGradeStaleRefreshFailed = reportError && Boolean(reportData);
  const gradeRetainedAt = isGradeStaleRefreshFailed
    ? formatRetainedTimestamp(reportUpdatedAt)
    : null;

  const statusNotices: string[] = [];
  if (isSupplyUnavailable) {
    statusNotices.push(
      "Live supply unavailable — circulating supply figures could not be loaded and are shown as —.",
    );
  } else if (isSupplyStaleRefreshFailed) {
    statusNotices.push(
      `Live supply refresh failed — showing retained figures${supplyRetainedAt ? ` (last updated ${supplyRetainedAt})` : ""}.`,
    );
  }
  if (isGradeUnavailable) {
    statusNotices.push(
      "Safety grades unavailable — current ratings could not be loaded and are shown as —.",
    );
  } else if (isGradeStaleRefreshFailed) {
    statusNotices.push(
      `Safety grade refresh failed — showing retained ratings${gradeRetainedAt ? ` (last updated ${gradeRetainedAt})` : ""}.`,
    );
  }

  const isFiltered = selectedSurface !== "all" || searchQuery.trim().length > 0;

  return (
    <section
      id="exposures"
      className="scroll-mt-20 space-y-3"
      aria-label="Direct stablecoin exposures"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <h2 className="pharos-section-title text-lg">Direct exposures</h2>
            <span className="pharos-meta">
              {isFiltered
                ? `Showing ${filteredRows.length} of ${rows.length} ${rows.length === 1 ? "coin" : "coins"}`
                : `${rows.length} ${rows.length === 1 ? "coin" : "coins"}`}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Exact canonical bindings only. Unmeasured custody shares stay explicitly undisclosed (never split 1/N or coerced to 0%).
          </p>
        </div>
        {showDirectScreenerLinks ? (
          <ScreenerActionLinks
            screenerHref={screenerHref}
            screenerCustodyHref={screenerCustodyHref}
          />
        ) : null}
      </div>

      {showRoleFilters || isLargeTable ? (
        <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          {showRoleFilters ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter exposures by role">
              <button
                type="button"
                aria-pressed={selectedSurface === "all"}
                onClick={() => setSelectedSurface("all")}
                className={
                  selectedSurface === "all"
                    ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                    : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                }
              >
                All ({rows.length})
              </button>
              {surfaceCounts.map(({ surface, count }) => {
                const active = selectedSurface === surface;
                return (
                  <button
                    key={surface}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedSurface(surface)}
                    className={
                      active
                        ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                        : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                    }
                  >
                    {getSurfaceLabel(surface, entityRoles)} ({count})
                  </button>
                );
              })}
            </div>
          ) : null}

          {isLargeTable ? (
            <div className="relative w-full sm:w-64">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Filter by coin symbol or name..."
                aria-label="Filter exposed stablecoins by symbol or name"
                className="h-9 pl-8 pr-8 text-xs sm:h-8"
              />
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear coin filter"
                  className="pharos-focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {statusNotices.length > 0 ? (
        <div
          role="status"
          className="space-y-1 rounded-lg border border-state-warn bg-state-warn-subtle px-3 py-2 text-xs text-state-warn-strong"
        >
          {statusNotices.map((notice) => (
            <p key={notice}>{notice}</p>
          ))}
        </div>
      ) : null}

      <DataTableShell<ExposureSortKey>
        columns={columns}
        sort={{
          sortKey: table.sortKey,
          sortDirection: table.sortDirection,
          toggleSort: table.toggleSort,
          getAriaSortValue: table.getAriaSortValue,
        }}
        tableProps={{
          "aria-label": `${entityName} direct stablecoin exposures`,
        }}
        mobileScrollHint="Swipe sideways for more columns"
        density="compact"
        pagination={
          isLargeTable
            ? {
                page: table.effectivePage,
                totalPages: table.totalPages,
                rangeStart: table.rangeStart,
                rangeEnd: table.rangeEnd,
                total: table.totalRows,
                onPrevious: table.onPreviousPage,
                onNext: table.onNextPage,
                showControls: table.totalPages > 1,
                noun: "stablecoins",
              }
            : undefined
        }
      >
        {table.paginatedRows.length === 0 ? (
          <DataTableEmptyRow colSpan={columns.length}>
            No exposed stablecoins match the current filters.
          </DataTableEmptyRow>
        ) : (
          table.paginatedRows.map((row) => {
            const supplyObs = supplyById.get(row.coinId) ?? null;
            const isFrozenRow = row.status === "frozen" || supplyObs?.isFrozenSnapshot === true;
            const safety = safetyById[row.coinId];
            const coinStates = coinStatesById.get(row.coinId) ?? [];
            const leadState = coinStates[0] ?? null;
            const fallbackLifecycleLabel =
              row.status !== "active" && !coinStates.some((state) => state.kind === row.status)
                ? (LIFECYCLE_STATUS_LABELS[row.status] ?? row.status)
                : null;
            const micaBadge = row.micaStatus ? MICA_STATUS_BADGE_STYLES[row.micaStatus] : null;
            const geniusBadge = row.geniusStatus
              ? GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[row.geniusStatus]
              : null;
            const geniusShort = row.geniusStatus
              ? GENIUS_STATUS_SHORT_LABELS[row.geniusStatus]
              : null;

            return (
              <TableRow key={row.coinId}>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Link
                      href={row.href}
                      prefetch={false}
                      className="pharos-focus-ring inline-flex min-h-8 items-center gap-2 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
                    >
                      <StablecoinLogo
                        src={getLogoSrc(logosById, row.coinId)}
                        name={row.name}
                        size={20}
                      />
                      <span>{row.symbol}</span>
                      <span className="text-xs font-normal text-muted-foreground">{row.name}</span>
                    </Link>
                    {leadState ? <CoinStateChip state={leadState} /> : null}
                    {fallbackLifecycleLabel ? (
                      <span className="inline-flex rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                        {fallbackLifecycleLabel}
                      </span>
                    ) : null}
                    {row.confidence === "probable" ? (
                      <span
                        title="Probable canonical entity match — awaiting primary legal filing confirmation"
                        className="inline-flex rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                      >
                        Probable
                      </span>
                    ) : null}
                  </div>
                </TableCell>

                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {row.surfaces.map((surface) => (
                      <span
                        key={surface}
                        className="rounded-sm border border-border/60 bg-muted/35 px-1.5 py-0.5 text-2xs font-medium text-foreground"
                      >
                        {getSurfaceLabel(surface, entityRoles)}
                      </span>
                    ))}
                  </div>
                </TableCell>

                {showCustodyColumn ? (
                  <TableCell>
                    {row.hasCustodySurface ? (
                      <span
                        className={
                          row.custodySharePct !== null
                            ? "pharos-numeric text-xs font-semibold text-foreground"
                            : "text-xs text-muted-foreground"
                        }
                      >
                        {formatEntityShareLabel(
                          row.custodySharePct,
                          row.custodyShareBasis,
                          row.custodyWholeBookSingleProvider,
                        )}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        —<span className="sr-only">Not applicable</span>
                      </span>
                    )}
                  </TableCell>
                ) : null}

                <TableCell className="text-right">
                  {isSupplyLoading ? (
                    <span
                      data-nosnippet
                      className="inline-block h-4 w-16 animate-pulse rounded-sm bg-muted align-middle"
                      aria-label="Loading live supply"
                    />
                  ) : isFrozenRow ? (
                    supplyObs && supplyObs.value !== null ? (
                      <span
                        className="pharos-numeric text-xs text-muted-foreground"
                        title={
                          supplyObs.frozenAt
                            ? `Archived frozen snapshot from ${supplyObs.frozenAt} — excluded from live supply`
                            : "Archived frozen snapshot — excluded from live supply"
                        }
                      >
                        {formatCurrency(supplyObs.value)}
                        <span className="pharos-meta ml-1 font-normal">(archived)</span>
                      </span>
                    ) : (
                      <span
                        className="pharos-numeric text-xs text-muted-foreground"
                        title="Archived frozen coin — no live supply"
                      >
                        —
                      </span>
                    )
                  ) : !supplyObs || supplyObs.value === null ? (
                    <span
                      className="pharos-numeric text-xs text-muted-foreground"
                      title="Live supply unavailable"
                    >
                      —
                    </span>
                  ) : supplyObs.coverage !== "complete" ? (
                    <span
                      className="pharos-numeric text-xs text-muted-foreground"
                      title={
                        supplyObs.coverage === "partial"
                          ? "Partial-chain supply remainder — one or more chains unavailable"
                          : "Supply chain coverage unverified"
                      }
                    >
                      {formatCurrency(supplyObs.value)}
                      <span className="pharos-meta ml-1 font-normal">
                        ({supplyObs.coverage === "partial" ? "partial" : "unverified"})
                      </span>
                    </span>
                  ) : (
                    <span className="pharos-numeric text-xs text-foreground">
                      {formatCurrency(supplyObs.value)}
                    </span>
                  )}
                </TableCell>

                <TableCell>
                  {isGradeLoading ? (
                    <span
                      data-nosnippet
                      className="inline-block h-5 w-14 animate-pulse rounded-sm bg-muted align-middle"
                      aria-label="Loading safety grade"
                    />
                  ) : safety?.grade ? (
                    <SafetyGradeBadge
                      grade={safety.grade}
                      score={safety.score}
                      showScore
                      size="sm"
                    />
                  ) : (
                    <span
                      className="text-xs text-muted-foreground"
                      title={isGradeUnavailable ? "Safety grade unavailable" : "Not rated"}
                    >
                      —
                    </span>
                  )}
                </TableCell>

                {showMicaColumn ? (
                  <TableCell>
                    {micaBadge ? (
                      <span
                        className={`inline-flex rounded-sm border px-1.5 py-0.5 text-2xs font-medium ${micaBadge.cls}`}
                      >
                        {micaBadge.label}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        —<span className="sr-only">Unassessed</span>
                      </span>
                    )}
                  </TableCell>
                ) : null}

                {showGeniusColumn ? (
                  <TableCell>
                    {geniusBadge && geniusShort ? (
                      <span
                        className={`inline-flex rounded-sm border px-1.5 py-0.5 text-2xs font-medium ${geniusBadge.cls}`}
                      >
                        {geniusShort}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        —<span className="sr-only">Unassessed</span>
                      </span>
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })
        )}
      </DataTableShell>
    </section>
  );
}
