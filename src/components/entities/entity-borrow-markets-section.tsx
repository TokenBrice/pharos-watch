"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ExternalLink, Info } from "lucide-react";
import { buildExplorerUrl } from "@shared/lib/explorer";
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

const LIFECYCLE_STATUS_LABELS: Readonly<Record<string, string>> = {
  "pre-launch": "Pre-launch",
  frozen: "Frozen",
  delisted: "Delisted",
  quarantined: "Quarantined",
};

function formatAssetLabel(label: string, sharePct: number | null): string {
  return sharePct !== null ? `${label} (${sharePct.toFixed(1)}%)` : label;
}

export interface EntityBorrowMarketsSectionProps {
  entityName: string;
  rows: readonly EntityBorrowMarketRow[];
  disclaimer?: string;
}

export function EntityBorrowMarketsSection({
  entityName,
  rows,
  disclaimer = DEFAULT_DISCLAIMER,
}: EntityBorrowMarketsSectionProps) {
  const [selectedChain, setSelectedChain] = useState<string>("all");
  const [selectedClass, setSelectedClass] = useState<LoanCollateralClass | "all">("all");

  const showFilters = rows.length > FILTER_THRESHOLD;

  const chainOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.record.chain, (counts.get(row.record.chain) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort(
        (left, right) =>
          right[1] - left[1] ||
          (CHAIN_META[left[0]]?.name ?? left[0]).localeCompare(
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
          LOAN_COLLATERAL_CLASS_LABELS[left[0]].localeCompare(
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
    if (!showFilters) return rows;
    return rows.filter((row) => {
      if (selectedChain !== "all" && row.record.chain !== selectedChain) return false;
      if (
        selectedClass !== "all" &&
        !row.record.collateralClasses.includes(selectedClass)
      ) {
        return false;
      }
      return true;
    });
  }, [rows, showFilters, selectedChain, selectedClass]);

  if (rows.length === 0) return null;

  const isFiltered = showFilters && (selectedChain !== "all" || selectedClass !== "all");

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

      {showFilters ? (
        <div className="space-y-2">
          {chainOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter borrow markets by chain">
              <span className="pharos-label mr-1">Chain</span>
              <button
                type="button"
                aria-pressed={selectedChain === "all"}
                onClick={() => setSelectedChain("all")}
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
                    onClick={() => setSelectedChain(option.chain)}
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

          {classOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter borrow markets by collateral class">
              <span className="pharos-label mr-1">Collateral class</span>
              <button
                type="button"
                aria-pressed={selectedClass === "all"}
                onClick={() => setSelectedClass("all")}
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
                    onClick={() => setSelectedClass(option.cls)}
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
        mobileScrollHint
        density="compact"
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
          {filteredRows.length === 0 ? (
            <TableRow rowIntent="static">
              <TableCell colSpan={6} className="py-8 text-center text-xs text-muted-foreground">
                No borrow-market records match the selected filters.
              </TableCell>
            </TableRow>
          ) : (
            filteredRows.map((row, index) => {
              const chainName = CHAIN_META[row.record.chain]?.name ?? row.record.chain;
              const lifecycleLabel =
                row.status !== "active"
                  ? (LIFECYCLE_STATUS_LABELS[row.status] ?? row.status)
                  : null;
              const marketAddress = row.record.vaultOrMarketAddress;
              const marketExplorerUrl = marketAddress
                ? buildExplorerUrl({
                    chainKey: row.record.chain,
                    entityType: "contract",
                    value: marketAddress,
                  })
                : null;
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
                          title={marketAddress}
                          className="pharos-focus-ring pharos-numeric inline-flex items-center gap-1 rounded-sm text-2xs text-brand-accent-text underline-offset-4 hover:underline"
                        >
                          <span>{shortMarketAddress}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </a>
                      ) : marketAddress ? (
                        <span
                          className="pharos-numeric block text-2xs text-muted-foreground"
                          title={marketAddress}
                        >
                          {shortMarketAddress}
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

                  <TableCell className="text-xs">
                    <div className="space-y-1">
                      <div className="flex flex-wrap gap-1">
                        {inlineAssets.map((asset, assetIndex) => (
                          <span
                            key={`${asset.label}:${assetIndex}`}
                            className="rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs text-foreground"
                          >
                            {formatAssetLabel(asset.label, asset.sharePct)}
                          </span>
                        ))}
                      </div>
                      {overflowAssets.length > 0 ? (
                        <DisclosurePanel
                          variant="plain"
                          summary={`+${overflowAssets.length} more ${overflowAssets.length === 1 ? "asset" : "assets"}`}
                          summaryClassName="min-h-7 py-0.5 text-2xs"
                          contentClassName="mt-1"
                        >
                          <div className="flex flex-wrap gap-1">
                            {overflowAssets.map((asset, assetIndex) => (
                              <span
                                key={`${asset.label}:${assetIndex}`}
                                className="rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs text-foreground"
                              >
                                {formatAssetLabel(asset.label, asset.sharePct)}
                              </span>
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
