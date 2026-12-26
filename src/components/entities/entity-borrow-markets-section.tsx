"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ExternalLink, Info, Search, X } from "lucide-react";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { canonicalTronAddress } from "@shared/lib/tron-address";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { CHAIN_META } from "@shared/types/chain-identity";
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
import { TablePagination } from "@/components/table-pagination";
import { Input } from "@/components/ui/input";
import {
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
} from "@/lib/entities/labels";
import type { EntityBorrowMarketRow } from "@/lib/entities/hub-model";

const FILTER_THRESHOLD = 12;
const SCALABILITY_THRESHOLD = 15;
const PAGE_SIZE = 25;
const MAX_INLINE_ASSETS = 4;

const DEFAULT_DISCLAIMER =
  "Borrow-market collateral records are informational and non-scoring. They are excluded from Safety Score backing weights and Dependency Map edges.";

const LIFECYCLE_STATUS_LABELS: Readonly<Record<string, string>> = {
  "pre-launch": "Pre-launch",
  frozen: "Frozen",
  delisted: "Delisted",
  quarantined: "Quarantined",
};

const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const TRON_BASE58_PATTERN = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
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

function buildFallbackExplorerUrl(chainKey: string, address: string | undefined): string | null {
  const trimmed = address?.trim();
  if (!trimmed) return null;
  const chainType = CHAIN_META[chainKey]?.type;
  if (chainType === "evm" && !EVM_ADDRESS_PATTERN.test(trimmed)) return null;
  if (
    chainType === "tron" &&
    (!TRON_BASE58_PATTERN.test(trimmed) || canonicalTronAddress(trimmed) === null)
  ) {
    return null;
  }
  return buildExplorerUrl({
    chainKey,
    entityType: "contract",
    value: trimmed,
  });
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
  const [page, setPage] = useState(0);

  const showFilters = rows.length > FILTER_THRESHOLD;
  const isLargeTable = rows.length > SCALABILITY_THRESHOLD;

  const chainOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.record.chain, (counts.get(row.record.chain) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort(
        (left, right) =>
          right[1] - left[1] ||
          cmpText(
            CHAIN_META[left[0]]?.name ?? left[0],
            CHAIN_META[right[0]]?.name ?? right[0],
          ),
      )
      .map(([chain, count]) => ({
        chain,
        label: CHAIN_META[chain]?.name ?? chain,
        count,
      }));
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
      .map(([cls, count]) => ({
        cls,
        label: LOAN_COLLATERAL_CLASS_LABELS[cls],
        count,
      }));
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

  if (rows.length === 0) return null;

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const effectivePage = Math.min(page, totalPages - 1);
  const rangeStart = filteredRows.length === 0 ? 0 : effectivePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min((effectivePage + 1) * PAGE_SIZE, filteredRows.length);
  const visibleRows = isLargeTable
    ? filteredRows.slice(effectivePage * PAGE_SIZE, (effectivePage + 1) * PAGE_SIZE)
    : filteredRows;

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
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter borrow markets by chain">
                <span className="pharos-label mr-1">Chain</span>
                <button
                  type="button"
                  aria-pressed={selectedChain === "all"}
                  onClick={() => {
                    setSelectedChain("all");
                    setPage(0);
                  }}
                  className={
                    selectedChain === "all"
                      ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                      : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                  }
                >
                  All chains ({rows.length})
                </button>
                {chainOptions.map((option) => {
                  const active = selectedChain === option.chain;
                  return (
                    <button
                      key={option.chain}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedChain(option.chain);
                        setPage(0);
                      }}
                      className={
                        active
                          ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                          : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                      }
                    >
                      {option.label} ({option.count})
                    </button>
                  );
                })}
              </div>
            ) : <div />}

            {isLargeTable ? (
              <div className="relative w-full sm:w-64">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setPage(0);
                  }}
                  placeholder="Filter by coin or collateral..."
                  aria-label="Filter borrow-market records by coin or collateral asset"
                  className="h-9 pl-8 pr-8 text-xs sm:h-8"
                />
                {searchQuery.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setPage(0);
                    }}
                    aria-label="Clear borrow-market search"
                    className="pharos-focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {showFilters && classOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter borrow markets by collateral class">
              <span className="pharos-label mr-1">Collateral class</span>
              <button
                type="button"
                aria-pressed={selectedClass === "all"}
                onClick={() => {
                  setSelectedClass("all");
                  setPage(0);
                }}
                className={
                  selectedClass === "all"
                    ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                    : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                }
              >
                All classes
              </button>
              {classOptions.map((option) => {
                const active = selectedClass === option.cls;
                return (
                  <button
                    key={option.cls}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setSelectedClass(option.cls);
                      setPage(0);
                    }}
                    className={
                      active
                        ? "pharos-focus-ring pharos-control-pill pharos-control-pill-active px-2.5 py-1 text-xs"
                        : "pharos-focus-ring pharos-control-pill px-2.5 py-1 text-xs"
                    }
                  >
                    {option.label} ({option.count})
                  </button>
                );
              })}
            </div>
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
              page={effectivePage}
              totalPages={totalPages}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              total={filteredRows.length}
              onPrevious={() => setPage((current) => Math.max(0, Math.min(current, totalPages - 1) - 1))}
              onNext={() =>
                setPage((current) => Math.min(totalPages - 1, Math.min(current, totalPages - 1) + 1))
              }
              showControls={totalPages > 1}
              noun="market records"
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
          {visibleRows.length === 0 ? (
            <TableRow rowIntent="static">
              <TableCell colSpan={6} className="py-8 text-center text-xs text-muted-foreground">
                No borrow-market records match the selected filters.
              </TableCell>
            </TableRow>
          ) : (
            visibleRows.map((row, index) => {
              const chainName = CHAIN_META[row.record.chain]?.name ?? row.record.chain;
              const lifecycleLabel =
                row.status !== "active"
                  ? (LIFECYCLE_STATUS_LABELS[row.status] ?? row.status)
                  : null;
              const marketAddress = row.record.vaultOrMarketAddress;
              const contractRoleLabel =
                row.contractRoleLabel ??
                (row.record.exposureKind === "lender-vault-collateral-book"
                  ? "Vault contract"
                  : "Coin contract");
              const marketExplorerUrl =
                row.explorerUrl !== undefined
                  ? row.explorerUrl
                  : buildFallbackExplorerUrl(row.record.chain, marketAddress);
              const shortMarketAddress =
                marketAddress && marketAddress.length > 16
                  ? `${marketAddress.slice(0, 8)}…${marketAddress.slice(-4)}`
                  : marketAddress;
              const inlineAssets = row.record.collateralAssets.slice(0, MAX_INLINE_ASSETS);
              const overflowAssets = row.record.collateralAssets.slice(MAX_INLINE_ASSETS);

              return (
                <TableRow key={`${row.coinId}:${row.record.chain}:${marketAddress ?? index}`}>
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
                      {lifecycleLabel ? (
                        <span className="inline-flex rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                          {lifecycleLabel}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>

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
