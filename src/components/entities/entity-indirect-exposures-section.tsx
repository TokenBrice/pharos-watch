import Link from "next/link";
import { getLogoSrc, logosById } from "@/lib/logos";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import {
  EXPOSURE_LAYER_LABELS,
  SURFACE_SHORT_LABELS,
} from "@/lib/entities/labels";
import type { EntityExposedCoinRow } from "@/lib/entities/hub-model";

const LIFECYCLE_STATUS_LABELS: Readonly<Record<string, string>> = {
  "pre-launch": "Pre-launch",
  frozen: "Frozen",
  delisted: "Delisted",
  quarantined: "Quarantined",
};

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
        mobileScrollHint
        density="compact"
      >
        <TableHeader>
          <TableRow>
            <TableHead>Stablecoin</TableHead>
            <TableHead>Exposure layer</TableHead>
            <TableHead>Surfaces</TableHead>
            <TableHead>Confidence</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => {
            const lifecycleLabel =
              row.status !== "active"
                ? (LIFECYCLE_STATUS_LABELS[row.status] ?? row.status)
                : null;

            return (
              <TableRow key={`${row.coinId}:${row.exposureLayer}:${index}`}>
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
                <TableCell>
                  <span className="inline-flex rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    {EXPOSURE_LAYER_LABELS[row.exposureLayer]}
                  </span>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {row.surfaces.map((surface) => (
                      <span
                        key={surface}
                        className="rounded-sm border border-border/60 bg-muted/30 px-1.5 py-0.5 text-2xs font-medium text-foreground"
                      >
                        {SURFACE_SHORT_LABELS[surface]}
                      </span>
                    ))}
                  </div>
                </TableCell>
                <TableCell>
                  <span className="inline-flex rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                    {row.confidence === "verified" ? "Verified" : "Probable"}
                  </span>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </TableFrame>
    </section>
  );
}
