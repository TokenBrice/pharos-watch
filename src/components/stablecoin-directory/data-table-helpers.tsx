"use client";

import type { ComponentProps, ReactNode } from "react";
import Link from "next/link";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { TableCell } from "@/components/table";
import { DataTableEmptyRow, type DataTableShell } from "@/components/data-table-shell";
import { StablecoinIdentity } from "@/components/stablecoin-identity";

export interface PaginatedTableState {
  effectivePage: number;
  totalPages: number;
  rangeStart: number;
  rangeEnd: number;
  totalRows: number;
  onPreviousPage: () => void;
  onNextPage: () => void;
}

export function buildTablePaginationProps(
  state: PaginatedTableState,
  options: { noun: string; total?: number },
): NonNullable<ComponentProps<typeof DataTableShell>["pagination"]> {
  return {
    page: state.effectivePage,
    totalPages: state.totalPages,
    rangeStart: state.rangeStart,
    rangeEnd: state.rangeEnd,
    total: options.total ?? state.totalRows,
    onPrevious: state.onPreviousPage,
    onNext: state.onNextPage,
    noun: options.noun,
  };
}

export function TableIdentityCell({
  id,
  name,
  symbol,
  logoSrc,
  className,
  textClassName,
  symbolClassName,
  nameClassName,
  badge,
  details,
  anchor,
  anchorLabel,
  anchorAriaLabel,
}: {
  id: string;
  name: string;
  symbol: string;
  logoSrc?: string;
  className: string;
  textClassName: string;
  symbolClassName: string;
  nameClassName?: string;
  badge?: ReactNode;
  details?: ReactNode;
  anchor: string;
  anchorLabel: string;
  anchorAriaLabel: string;
}) {
  return (
    <TableCell className={className}>
      <Link
        href={buildStablecoinUrl(id)}
        prefetch={false}
        aria-label={`Open ${symbol} profile`}
        className="pharos-focus-ring block min-w-0 rounded-md"
      >
        <StablecoinIdentity
          logoSrc={logoSrc}
          name={name}
          symbol={symbol}
          logoSize={24}
          className="min-w-0"
          textClassName={textClassName}
          symbolRowClassName="min-w-0 gap-1.5"
          symbolClassName={symbolClassName}
          nameClassName={nameClassName}
          badge={badge}
          details={details}
        />
      </Link>
      <Link
        href={buildStablecoinUrl(id, anchor)}
        prefetch={false}
        aria-label={anchorAriaLabel}
        className="pharos-focus-ring ml-8 inline-flex min-h-6 items-center rounded-sm text-xs text-brand-accent-text underline-offset-2 hover:underline"
      >
        {anchorLabel}
      </Link>
    </TableCell>
  );
}

export function DataTableFilterEmptyRow({
  colSpan,
  message,
  onClearFilters,
}: {
  colSpan: number;
  message: ReactNode;
  onClearFilters?: () => void;
}) {
  return (
    <DataTableEmptyRow colSpan={colSpan} className="overflow-visible">
      <div className="sticky left-2 flex w-[calc(100cqw-1rem)] flex-col items-center gap-3 whitespace-normal">
        <span>{message}</span>
        {onClearFilters ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="pharos-focus-ring rounded-full border border-border/60 px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            Clear filters
          </button>
        ) : null}
      </div>
    </DataTableEmptyRow>
  );
}
