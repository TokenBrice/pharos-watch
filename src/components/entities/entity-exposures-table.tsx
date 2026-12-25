"use client";

import { useMemo } from "react";
import Link from "next/link";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { useReportCardsV9Table } from "@/hooks/api-hooks";
import { buildV9SafetyTableMap } from "@/lib/safety-score-v9-consumers";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { formatCurrency } from "@shared/lib/format";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { GENIUS_STATUS_SHORT_LABELS, GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES } from "@shared/lib/genius";
import { logosById } from "@/lib/logos";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { SafetyGradeBadge } from "@/components/safety-scores/safety-grade-badge";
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
  formatEntityShareLabel,
} from "@/lib/entities/labels";
import type { EntityRoleExposureGroup } from "@/lib/entities/hub-model";

export function EntityExposuresTable({
  entityName,
  roleGroups,
}: {
  entityName: string;
  roleGroups: readonly EntityRoleExposureGroup[];
}) {
  const { data: stablecoinsData } = useStablecoins();
  const { data: reportData } = useReportCardsV9Table();

  const supplyById = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const asset of stablecoinsData?.peggedAssets ?? []) {
      map.set(asset.id, getCirculatingRawOrNull(asset));
    }
    return map;
  }, [stablecoinsData]);

  const safetyById = useMemo(() => {
    const projection = reportData
      ? buildV9SafetyTableMap(reportData, reportData.safetyScoreIdentity)
      : null;
    return projection?.status === "available" ? projection.value : {};
  }, [reportData]);

  if (roleGroups.length === 0) {
    return (
      <section className="pharos-card-shell p-5" aria-label="Exposed stablecoins">
        <h2 className="pharos-section-title text-base">Exposed stablecoins</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          No direct registry exposure links are recorded for {entityName} outside borrow-market collateral disclosures.
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-4" aria-label="Exposed stablecoins by role">
      <div className="space-y-1">
        <h2 className="pharos-section-title text-lg">Exposed stablecoins by role</h2>
        <p className="text-xs text-muted-foreground">
          Exact registry bindings only. Unmeasured provider percentages stay explicitly undisclosed (never split 1/N or coerced to 0%).
        </p>
      </div>

      {roleGroups.map((group) => (
        <div key={group.surface} className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="pharos-label">{group.label}</h3>
            <span className="pharos-meta">
              Showing all {group.rows.length} {group.rows.length === 1 ? "coin" : "coins"}
            </span>
          </div>

          <TableFrame
            tableAriaLabel={`${entityName} ${group.label} stablecoin exposures`}
            mobileScrollHint
          >
            <TableHeader>
              <TableRow>
                <TableHead>Stablecoin</TableHead>
                <TableHead>Layer</TableHead>
                <TableHead>Share</TableHead>
                <TableHead className="text-right">Live supply</TableHead>
                <TableHead>Safety grade</TableHead>
                <TableHead>MiCA</TableHead>
                <TableHead>GENIUS</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {group.rows.map((row) => {
                const supply = supplyById.get(row.coinId) ?? null;
                const safety = safetyById[row.coinId];
                const shareLabel = formatEntityShareLabel(
                  row.sharePct,
                  row.shareBasis,
                  row.wholeBookSingleProvider,
                );
                const micaBadge = row.micaStatus ? MICA_STATUS_BADGE_STYLES[row.micaStatus] : null;
                const geniusBadge = row.geniusStatus
                  ? GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[row.geniusStatus]
                  : null;
                const geniusShort = row.geniusStatus ? GENIUS_STATUS_SHORT_LABELS[row.geniusStatus] : null;

                return (
                  <TableRow key={`${group.surface}:${row.coinId}:${row.exposureLayer}`}>
                    <TableCell>
                      <Link
                        href={row.href}
                        prefetch={false}
                        className="pharos-focus-ring inline-flex min-h-8 items-center gap-2 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
                      >
                        <StablecoinLogo src={logosById[row.coinId]} name={row.name} size={20} />
                        <span>{row.symbol}</span>
                        <span className="text-xs font-normal text-muted-foreground">{row.name}</span>
                      </Link>
                    </TableCell>
                    <TableCell>
                      <span
                        className={
                          row.exposureLayer === "direct"
                            ? "inline-flex rounded-sm border border-state-info bg-state-info-subtle px-1.5 py-0.5 text-2xs font-medium text-state-info"
                            : "inline-flex rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground"
                        }
                      >
                        {EXPOSURE_LAYER_LABELS[row.exposureLayer]}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span
                        className={
                          row.sharePct !== null
                            ? "pharos-numeric text-xs font-semibold text-foreground"
                            : "text-xs text-muted-foreground"
                        }
                      >
                        {shareLabel}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <span className="pharos-numeric text-xs text-foreground">
                        {supply === null ? "—" : formatCurrency(supply)}
                      </span>
                    </TableCell>
                    <TableCell>
                      {safety?.grade ? (
                        <SafetyGradeBadge grade={safety.grade} score={safety.score} showScore size="sm" />
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {micaBadge ? (
                        <span className={`inline-flex rounded-sm border px-1.5 py-0.5 text-2xs font-medium ${micaBadge.cls}`}>
                          {micaBadge.label}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">Unassessed</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {geniusBadge && geniusShort ? (
                        <span className={`inline-flex rounded-sm border px-1.5 py-0.5 text-2xs font-medium ${geniusBadge.cls}`}>
                          {geniusShort}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">Unassessed</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </TableFrame>
        </div>
      ))}
    </section>
  );
}
