import Link from "next/link";
import { Info } from "lucide-react";
import { CHAIN_META } from "@shared/types/chain-identity";
import { LOAN_COLLATERAL_DISCLAIMER } from "@shared/lib/loan-collateral-exposure";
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
  type EntityBorrowMarketRow,
} from "@/lib/entities/hub-model";

export function EntityBorrowMarketsSection({
  entityName,
  rows,
}: {
  entityName: string;
  rows: readonly EntityBorrowMarketRow[];
}) {
  if (rows.length === 0) return null;

  return (
    <section className="space-y-3" aria-label="Borrow-market collateral exposure">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="pharos-section-title text-lg">Borrow-market collateral exposure</h2>
          <span className="inline-flex items-center gap-1 rounded-full border border-state-info bg-state-info-subtle px-2.5 py-0.5 text-2xs font-medium text-state-info">
            <Info className="h-3 w-3" aria-hidden="true" />
            Non-scoring informational
          </span>
        </div>
        <span className="pharos-meta">
          Showing all {rows.length} {rows.length === 1 ? "market record" : "market records"}
        </span>
      </div>

      <p className="rounded-lg border border-state-info bg-state-info-subtle px-3.5 py-2.5 text-xs text-state-info-strong">
        {LOAN_COLLATERAL_DISCLAIMER}
      </p>

      <TableFrame
        tableAriaLabel={`${entityName} non-scoring borrow-market collateral records`}
        mobileScrollHint
      >
        <TableHeader>
          <TableRow>
            <TableHead>Stablecoin</TableHead>
            <TableHead>Exposure kind</TableHead>
            <TableHead>Chain</TableHead>
            <TableHead>Collateral classes</TableHead>
            <TableHead>Collateral weights</TableHead>
            <TableHead>Basis &amp; as of</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => {
            const chainName = CHAIN_META[row.record.chain]?.name ?? row.record.chain;
            const measuredAssets = row.record.collateralAssets.filter((asset) => asset.sharePct !== null);
            const unmeasuredCount = row.record.collateralAssets.length - measuredAssets.length;

            return (
              <TableRow key={`${row.coinId}:${row.record.chain}:${row.record.vaultOrMarketAddress ?? index}`}>
                <TableCell>
                  <Link
                    href={row.href}
                    prefetch={false}
                    className="pharos-focus-ring inline-flex min-h-8 items-center gap-1.5 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
                  >
                    <span>{row.symbol}</span>
                    <span className="text-xs font-normal text-muted-foreground">{row.name}</span>
                  </Link>
                </TableCell>
                <TableCell className="text-xs text-foreground">
                  {LOAN_COLLATERAL_EXPOSURE_KIND_LABELS[row.record.exposureKind]}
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
                  {measuredAssets.length > 0 ? (
                    <span className="pharos-numeric text-foreground">
                      {measuredAssets
                        .slice(0, 2)
                        .map((asset) => `${asset.label} ${asset.sharePct!.toFixed(1)}%`)
                        .join(" · ")}
                      {unmeasuredCount > 0 ? ` (+${unmeasuredCount} unmeasured)` : ""}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">Share undisclosed</span>
                  )}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  <span>{LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS[row.record.measurementBasis]}</span>
                  <span className="pharos-numeric ml-1.5 text-2xs">({row.record.asOf})</span>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </TableFrame>
    </section>
  );
}
