"use client";

import Link from "next/link";
import { Landmark } from "lucide-react";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatUsd } from "@/lib/portfolio-workbench/format";
import type {
  ComplianceBucketTone,
  PortfolioComplianceReadiness,
  RegimeReadinessStrip,
} from "@/lib/portfolio-workbench/compliance-readiness";

const TONE_BAR_CLASS: Record<ComplianceBucketTone, string> = {
  positive: "bg-state-positive-solid",
  warn: "bg-state-warn-solid",
  danger: "bg-state-danger-solid",
  info: "bg-state-info-solid",
  neutral: "bg-meter-neutral",
};

function RegimeBar({ strip }: { strip: RegimeReadinessStrip }) {
  const assessedPct = strip.totalUsd > 0 ? (strip.assessedUsd / strip.totalUsd) * 100 : 0;

  return (
    <div className="space-y-2.5" data-testid={`portfolio-compliance-${strip.regime}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="text-xs font-semibold text-foreground">{strip.title}</p>
          <p className="text-2xs text-muted-foreground">{strip.subtitle}</p>
        </div>
        <span className="pharos-numeric text-2xs text-muted-foreground">
          {assessedPct.toFixed(0)}% assessed
        </span>
      </div>

      <div
        className="flex h-2.5 w-full overflow-hidden rounded-full border border-meter-track-border bg-meter-track"
        role="img"
        aria-label={`${strip.title} dollar-weighted breakdown`}
      >
        {strip.buckets.map((bucket) => (
          <div
            key={bucket.key}
            className={`h-full min-w-1 ${TONE_BAR_CLASS[bucket.tone]}`}
            style={{ width: `${bucket.sharePct}%` }}
            title={`${bucket.label}: ${bucket.sharePct.toFixed(1)}% (${formatUsd(bucket.amountUsd)})`}
          />
        ))}
        {strip.unassessedUsd > 0 ? (
          <div
            className="h-full min-w-1 border-l border-dashed border-muted-foreground/60 bg-muted/60"
            style={{ width: `${strip.unassessedSharePct}%` }}
            title={`Unassessed: ${strip.unassessedSharePct.toFixed(1)}% (${formatUsd(strip.unassessedUsd)})`}
          />
        ) : null}
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground">
        {strip.buckets.map((bucket) => (
          <span key={bucket.key} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`inline-block size-2 shrink-0 rounded-full ${TONE_BAR_CLASS[bucket.tone]}`}
            />
            <span className="font-medium text-foreground">{bucket.label}</span>
            <span className="pharos-numeric">{bucket.sharePct.toFixed(1)}%</span>
          </span>
        ))}
        {strip.unassessedUsd > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2 shrink-0 rounded-full border border-dashed border-muted-foreground/70 bg-muted"
            />
            <span>
              Unassessed (
              {strip.unassessedIds
                .slice(0, 4)
                .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
                .join(", ")}
              {strip.unassessedIds.length > 4 ? ` +${strip.unassessedIds.length - 4}` : ""})
            </span>
            <span className="pharos-numeric">{strip.unassessedSharePct.toFixed(1)}%</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function ComplianceReadinessStrip({
  readiness,
}: {
  readiness: PortfolioComplianceReadiness | null;
}) {
  if (!readiness) return null;

  return (
    <Card className="pharos-card-shell pharos-print-avoid-break">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Landmark className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="pharos-label">Regulatory readiness (EU MiCA &amp; US GENIUS)</CardTitle>
          </div>
          <Link
            href="/compliance/"
            className="pharos-focus-ring pharos-no-print inline-flex min-h-9 items-center rounded-sm text-xs font-medium text-brand-accent-text underline-offset-4 hover:underline sm:min-h-7"
          >
            Full compliance tracker{"\u00a0\u2192"}
          </Link>
        </div>
        <p className="text-xs text-muted-foreground">
          Dollar-weighted regulatory standing across your entered book. Unassessed coins remain separate from assessed shares.
        </p>
      </CardHeader>
      <CardContent className="grid gap-5 pt-0 md:grid-cols-2">
        <RegimeBar strip={readiness.mica} />
        <RegimeBar strip={readiness.genius} />
      </CardContent>
    </Card>
  );
}
