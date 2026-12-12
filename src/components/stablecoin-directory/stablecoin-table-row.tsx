"use client";

import { memo } from "react";
import { TableRow } from "@/components/table";
import { StablecoinTableRowCells } from "@/components/stablecoin-directory/stablecoin-table-row-cells";
import { buildStablecoinTableRowModel } from "@/components/stablecoin-directory/stablecoin-table-row-model";
import type { StablecoinVirtualRowProps } from "@/components/stablecoin-directory/stablecoin-table-row-types";
import { isRowActivation } from "@/lib/row-activation";
import { cn } from "@/lib/utils";

function StablecoinVirtualRowBase({
  virtualIndex,
  isStriped,
  onNavigate,
  isCursor = false,
  onCursorMouseEnter,
  measureElement,
  ...row
}: StablecoinVirtualRowProps) {
  const variant = row.variant ?? "default";
  const model = buildStablecoinTableRowModel({
    coin: row.coin,
    pegScores: row.pegScores,
    dexLiquidity: row.dexLiquidity,
    reportCards: row.reportCards,
    density: row.density,
    variant,
  });

  return (
    <TableRow
      ref={measureElement}
      className={cn(
        "group cursor-pointer data-[cursor=true]:bg-muted/40 data-[cursor=true]:shadow-[inset_3px_0_0_0_var(--brand-accent)]",
        model.riskClass,
        row.mobileSummary && "grid items-center gap-x-2 pr-3 [&>td]:p-0",
        row.mobileSummary && (row.showPinnedControl ? "grid-cols-[auto_auto_minmax(0,1fr)_fit-content(50%)]" : "grid-cols-[auto_minmax(0,1fr)_fit-content(50%)] pl-3"),
        row.mobileSummary && (model.isCompactDensity ? "py-1" : "py-2"),
      )}
      style={measureElement ? { height: row.densityConfig.rowHeight } : undefined}
      data-cursor={isCursor ? "true" : undefined}
      data-index={virtualIndex}
      rowIntent="interactive"
      data-row-striped={isStriped ? "true" : undefined}
      tabIndex={isCursor ? 0 : undefined}
      onClick={(event) => {
        if (isRowActivation(event)) onNavigate(row.coin.id);
      }}
      onMouseEnter={() => {
        if (virtualIndex != null) onCursorMouseEnter?.(virtualIndex);
        row.onPrefetch(row.coin.id);
      }}
    >
      <StablecoinTableRowCells row={row} model={model} />
    </TableRow>
  );
}

export const StablecoinVirtualRow = memo(StablecoinVirtualRowBase);
StablecoinVirtualRow.displayName = "StablecoinVirtualRow";
