import { EntityCoinCell } from "./entity-coin-cell";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import { EXPOSURE_LAYER_LABELS } from "@/lib/entities/labels";
import type { EntityExposedCoinRow } from "@/lib/entities/hub-model";

export interface EntityIndirectExposuresSectionProps {
  entityName: string;
  rows: readonly EntityExposedCoinRow[];
}

export function EntityIndirectExposuresSection({
  entityName,
  rows,
}: EntityIndirectExposuresSectionProps) {
  if (rows.length === 0) return null;

  return (
    <section
      id="indirect-exposures"
      className="scroll-mt-20 space-y-3"
      aria-label="Indirect and look-through references"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="pharos-section-title text-lg">Indirect &amp; look-through references</h2>
            <span className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs font-medium text-muted-foreground">
              Non-custody · informational
            </span>
          </div>
          <span className="pharos-meta">
            {rows.length} {rows.length === 1 ? "reference" : "references"}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Look-through issuer and borrower-collateral aliases referencing {entityName}. These indirect links do not enter direct custody counts or Safety Score custody inputs.
        </p>
      </div>

      <TableFrame
        tableAriaLabel={`${entityName} indirect and look-through stablecoin references`}
        mobileScrollHint="Swipe sideways for more columns"
        density="compact"
      >
        <TableHeader>
          <TableRow>
            <TableHead>Stablecoin</TableHead>
            <TableHead>Exposure layer</TableHead>
            <TableHead>Confidence</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => (
            <TableRow key={`${row.coinId}:${row.exposureLayer}:${index}`}>
              <EntityCoinCell row={row} />
              <TableCell>
                <span className="inline-flex rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                  {EXPOSURE_LAYER_LABELS[row.exposureLayer]}
                </span>
              </TableCell>
              <TableCell>
                <span className="inline-flex rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                  {row.confidence === "verified" ? "Verified" : "Probable"}
                </span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </TableFrame>
    </section>
  );
}
