"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ExternalLink, Info } from "lucide-react";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { LoanCollateralClass } from "@shared/types/loan-collateral-exposure";
import { getLogoSrc, logosById } from "@/lib/logos";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { DisclosurePanel } from "@/components/disclosure-panel";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import { useTablePagination } from "@/hooks/use-table-pagination";
import { TablePagination } from "@/components/table-pagination";
import { buildTablePaginationProps } from "@/components/stablecoin-directory/data-table-helpers";
import { EntityCoinCell } from "./entity-coin-cell";
import {
  ENTITY_TABLE_PAGE_SIZE,
  ENTITY_TABLE_SEARCH_THRESHOLD,
  EntityTableFilter,
  EntityTableSearch,
} from "./entity-table-controls";
import {
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
} from "@/lib/entities/labels";
import type { EntityBorrowMarketRow } from "@/lib/entities/hub-model";

const FILTER_THRESHOLD = 12;
const MAX_INLINE_ASSETS = 4;

const DEFAULT_DISCLAIMER =
  "Borrow-market collateral records are informational and non-scoring. They are excluded from Safety Score backing weights and Dependency Map edges.";

const EMBEDDED_HEX_PATTERN = /0x[0-9a-fA-F]{12,}/g;

function cmpText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function shortenEmbeddedHex(label: string): string {
  return label.replace(
    EMBEDDED_HEX_PATTERN,
    (match) => `${match.slice(0, 6)}…${match.slice(-4)}`,
  );
}

function formatAssetLabel(label: string, sharePct: number | null): string {
  const compact = shortenEmbeddedHex(label);
  return sharePct !== null ? `${compact} (${sharePct.toFixed(1)}%)` : compact;
}

function CollateralAssetChip({
  asset,
}: {
  asset: EntityBorrowMarketRow["record"]["collateralAssets"][number];
}) {
  const displayText = formatAssetLabel(asset.label, asset.sharePct);
  const title = displayText !== asset.label ? asset.label : undefined;

  if (asset.trackedAssetId) {
    return (
      <Link
        href={buildStablecoinUrl(asset.trackedAssetId)}
        prefetch={false}
        title={title}
        className="pharos-focus-ring inline-flex max-w-full items-center gap-1 rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs text-foreground hover:border-border hover:text-brand-accent-text hover:underline"
      >
        <StablecoinLogo
          src={getLogoSrc(logosById, asset.trackedAssetId)}
          name={asset.label}
          size={14}
        />
        <span className="break-words">{displayText}</span>
      </Link>
    );
  }

  return (
    <span
      title={title}
      className="inline-flex max-w-full items-center rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs text-foreground"
    >
      <span className="break-words">{displayText}</span>
    </span>
  );
}

export interface EntityBorrowMarketDisplayRow extends EntityBorrowMarketRow {
  chainName?: string;
  explorerUrl?: string | null;
  contractRoleLabel?: "Vault contract" | "Coin contract";
}

export interface EntityBorrowMarketsSectionProps {
  entityName: string;
  rows: readonly EntityBorrowMarketDisplayRow[];
  disclaimer?: string;
}

export function EntityBorrowMarketsSection({
  entityName,
  rows,
  disclaimer = DEFAULT_DISCLAIMER,
}: EntityBorrowMarketsSectionProps) {
  const [selectedChain, setSelectedChain] = useState<string>("all");
  const [selectedClass, setSelectedClass] = useState<LoanCollateralClass | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const showFilters = rows.length > FILTER_THRESHOLD;
  const isLargeTable = rows.length > ENTITY_TABLE_SEARCH_THRESHOLD;

  const chainOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const row of rows) {
      const existing = counts.get(row.record.chain);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(row.record.chain, {
          label: row.chainName ?? row.record.chain,
          count: 1,
        });
      }
    }
    return [...counts.entries()]
      .sort(
        (left, right) =>
          right[1].count - left[1].count ||
          cmpText(left[1].label, right[1].label),
      )
      .map(([chain, meta]) => ({ value: chain, label: `${meta.label} (${meta.count})` }));
  }, [rows]);

  const classOptions = useMemo(() => {
    const counts = new Map<LoanCollateralClass, number>();
    for (const row of rows) {
      for (const cls of row.record.collateralClasses) {
        counts.set(cls, (counts.get(cls) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort(
        (left, right) =>
          right[1] - left[1] ||
          cmpText(
            LOAN_COLLATERAL_CLASS_LABELS[left[0]],
            LOAN_COLLATERAL_CLASS_LABELS[right[0]],
          ),
      )
      .map(([cls, count]) => ({ value: cls, label: `${LOAN_COLLATERAL_CLASS_LABELS[cls]} (${count})` }));
  }, [rows]);

  const filteredRows = useMemo(() => {
    const query = isLargeTable ? searchQuery.trim().toLowerCase() : "";
    if (!showFilters && query.length === 0) return rows;
    return rows.filter((row) => {
      if (showFilters && selectedChain !== "all" && row.record.chain !== selectedChain) {
        return false;
      }
      if (
        showFilters &&
        selectedClass !== "all" &&
        !row.record.collateralClasses.includes(selectedClass)
      ) {
        return false;
      }
      if (query.length > 0) {
        const matchesCoin =
          row.symbol.toLowerCase().includes(query) ||
          row.name.toLowerCase().includes(query) ||
          row.coinId.toLowerCase().includes(query);
        const matchesAsset = row.record.collateralAssets.some((asset) =>
          asset.label.toLowerCase().includes(query),
        );
        if (!matchesCoin && !matchesAsset) return false;
      }
      return true;
    });
  }, [rows, showFilters, isLargeTable, selectedChain, selectedClass, searchQuery]);

  const table = useTablePagination(filteredRows, {
    pageSize: ENTITY_TABLE_PAGE_SIZE,
    resetPageOnTotalChange: true,
  });

  if (rows.length === 0) return null;

  const isFiltered =
    (showFilters && (selectedChain !== "all" || selectedClass !== "all")) ||
    (isLargeTable && searchQuery.trim().length > 0);

  return (
    <section
      id="borrow-markets"
      className="scroll-mt-20 space-y-3"
      aria-label="Borrow-market collateral exposure"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="pharos-section-title text-lg">Borrow-market collateral exposure</h2>
            <span className="inline-flex items-center gap-1 rounded-full border border-state-info bg-state-info-subtle px-2.5 py-0.5 text-2xs font-medium text-state-info">
              <Info className="h-3 w-3" aria-hidden="true" />
              Non-scoring informational
            </span>
          </div>
          <span className="pharos-meta">
            {isFiltered
              ? `Showing ${filteredRows.length} of ${rows.length} market records`
              : isLargeTable
                ? `${rows.length} market records`
                : `Showing all ${rows.length} ${rows.length === 1 ? "market record" : "market records"}`}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Collateral assets listed per vault or market. Asset weights remain undisclosed unless pinned on-chain or published in a live lender-book snapshot.
        </p>
      </div>

      <p className="rounded-lg border border-state-info bg-state-info-subtle px-3.5 py-2.5 text-xs text-state-info-strong">
        {disclaimer}
      </p>

      {showFilters || isLargeTable ? (
        <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            {showFilters && chainOptions.length > 1 ? (
              <EntityTableFilter
                label="Chain"
                ariaLabel="Filter borrow markets by chain"
                options={[{ value: "all", label: `All chains (${rows.length})` }, ...chainOptions]}
                value={selectedChain}
                onChange={(chain) => {
                  setSelectedChain(chain);
                  table.onPageChange(0);
                }}
              />
            ) : <div />}

            {isLargeTable ? (
              <EntityTableSearch
                value={searchQuery}
                onChange={(query) => {
                  setSearchQuery(query);
                  table.onPageChange(0);
                }}
                placeholder="Filter by coin or collateral..."
                ariaLabel="Filter borrow-market records by coin or collateral asset"
                clearLabel="Clear borrow-market search"
              />
            ) : null}
          </div>

          {showFilters && classOptions.length > 1 ? (
            <EntityTableFilter<LoanCollateralClass | "all">
              label="Collateral class"
              ariaLabel="Filter borrow markets by collateral class"
              options={[{ value: "all", label: "All classes" }, ...classOptions]}
              value={selectedClass}
              onChange={(cls) => {
                setSelectedClass(cls);
                table.onPageChange(0);
              }}
            />
          ) : null}
        </div>
      ) : null}

      <TableFrame
        tableAriaLabel={`${entityName} non-scoring borrow-market collateral records`}
        mobileScrollHint="Swipe sideways for more columns"
        density="compact"
        footerSlot={
          isLargeTable && filteredRows.length > 0 ? (
            <TablePagination
              {...buildTablePaginationProps(table, { noun: "market records" })}
              showControls={table.totalPages > 1}
            />
          ) : null
        }
      >
        <TableHeader>
          <TableRow>
            <TableHead>Stablecoin</TableHead>
            <TableHead>Exposure kind</TableHead>
            <TableHead>Chain</TableHead>
            <TableHead>Collateral classes</TableHead>
            <TableHead>Collateral assets</TableHead>
            <TableHead>Basis &amp; as of</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {table.paginatedRows.length === 0 ? (
            <TableRow rowIntent="static">
              <TableCell colSpan={6} className="py-8 text-center text-xs text-muted-foreground">
                No borrow-market records match the selected filters.
              </TableCell>
            </TableRow>
          ) : (
            table.paginatedRows.map((row, index) => {
              const chainName = row.chainName ?? row.record.chain;
              const marketAddress = row.record.vaultOrMarketAddress;
              const contractRoleLabel =
                row.contractRoleLabel ??
                (row.record.exposureKind === "lender-vault-collateral-book"
                  ? "Vault contract"
                  : "Coin contract");
              const marketExplorerUrl = row.explorerUrl ?? null;
              const shortMarketAddress =
                marketAddress && marketAddress.length > 16
                  ? `${marketAddress.slice(0, 8)}…${marketAddress.slice(-4)}`
                  : marketAddress;
              const inlineAssets = row.record.collateralAssets.slice(0, MAX_INLINE_ASSETS);
              const overflowAssets = row.record.collateralAssets.slice(MAX_INLINE_ASSETS);

              return (
                <TableRow key={`${row.coinId}:${row.record.chain}:${marketAddress ?? index}`}>
                  <EntityCoinCell row={row} />

                  <TableCell className="text-xs">
                    <div className="space-y-0.5">
                      <p className="text-foreground">
                        {LOAN_COLLATERAL_EXPOSURE_KIND_LABELS[row.record.exposureKind]}
                      </p>
                      {marketAddress && marketExplorerUrl ? (
                        <a
                          href={marketExplorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`${contractRoleLabel}: ${marketAddress}`}
                          className="pharos-focus-ring inline-flex items-center gap-1 rounded-sm text-2xs text-brand-accent-text underline-offset-4 hover:underline"
                        >
                          <span>{contractRoleLabel}</span>
                          <span className="pharos-numeric text-muted-foreground">
                            ({shortMarketAddress})
                          </span>
                          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </a>
                      ) : marketAddress ? (
                        <span
                          className="block text-2xs text-muted-foreground"
                          title={marketAddress}
                        >
                          {contractRoleLabel}{" "}
                          <span className="pharos-numeric">({shortMarketAddress})</span>
                        </span>
                      ) : null}
                    </div>
                  </TableCell>

                  <TableCell className="text-xs text-muted-foreground">{chainName}</TableCell>

                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {row.record.collateralClasses.slice(0, 4).map((cls) => (
                        <span
                          key={cls}
                          className="rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-3xs font-medium text-foreground"
                        >
                          {LOAN_COLLATERAL_CLASS_LABELS[cls]}
                        </span>
                      ))}
                      {row.record.collateralClasses.length > 4 ? (
                        <span className="text-3xs text-muted-foreground">
                          +{row.record.collateralClasses.length - 4}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>

                  <TableCell className="max-w-sm whitespace-normal text-xs">
                    <div className="space-y-1">
                      <div className="flex flex-wrap gap-1">
                        {inlineAssets.map((asset, assetIndex) => (
                          <CollateralAssetChip
                            key={`${asset.label}:${assetIndex}`}
                            asset={asset}
                          />
                        ))}
                      </div>
                      {overflowAssets.length > 0 ? (
                        <DisclosurePanel
                          variant="plain"
                          summary={`+${overflowAssets.length} more ${overflowAssets.length === 1 ? "asset" : "assets"}`}
                          summaryClassName="py-0.5 text-2xs"
                          contentClassName="mt-1"
                        >
                          <div className="flex flex-wrap gap-1">
                            {overflowAssets.map((asset, assetIndex) => (
                              <CollateralAssetChip
                                key={`${asset.label}:${assetIndex}`}
                                asset={asset}
                              />
                            ))}
                          </div>
                        </DisclosurePanel>
                      ) : null}
                    </div>
                  </TableCell>

                  <TableCell className="text-xs text-muted-foreground">
                    <span>{LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS[row.record.measurementBasis]}</span>
                    <span className="pharos-numeric ml-1.5 text-2xs">({row.record.asOf})</span>
                  </TableCell>
                </TableRow>
              );
            })
          )}
        </TableBody>
      </TableFrame>
    </section>
  );
}
