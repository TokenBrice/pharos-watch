"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, Info } from "lucide-react";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatUsd } from "@/lib/portfolio-workbench/format";
import {
  LOAN_COLLATERAL_CLASS_LABELS,
  LOAN_COLLATERAL_EXPOSURE_KIND_LABELS,
  LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS,
} from "@/lib/entities/labels";
import type { PortfolioLoanCollateralSummary } from "@/lib/portfolio-workbench/loan-collateral";

export function BorrowCollateralDrawer({
  summary,
}: {
  summary: PortfolioLoanCollateralSummary | null;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!summary || summary.rows.length === 0) return null;

  const protocolNameById = new Map(
    summary.protocols.map((protocol) => [protocol.protocolEntityId, protocol.protocolName] as const),
  );

  return (
    <Card className="pharos-card-shell pharos-print-avoid-break">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="pharos-label">Borrow-market collateral exposure</CardTitle>
            <span className="inline-flex items-center gap-1 rounded-full border border-state-info bg-state-info-subtle px-2.5 py-0.5 text-2xs font-medium text-state-info">
              <Info className="h-3 w-3" aria-hidden="true" />
              Informational · Non-scoring
            </span>
          </div>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className="pharos-focus-ring pharos-control-pill pharos-no-print inline-flex min-h-11 items-center gap-1.5 px-3 py-1 text-xs sm:min-h-8"
          >
            <span>{expanded ? "Hide market details" : `Inspect ${summary.rows.length} exposed holdings`}</span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none${
                expanded ? " rotate-180" : ""
              }`}
              aria-hidden="true"
            />
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          {summary.disclaimer}
        </p>
      </CardHeader>

      <CardContent className="space-y-4 pt-0">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-3.5 py-2.5">
          <div>
            <p className="pharos-label">Holdings with borrow-market collateral disclosures</p>
            <p className="pharos-numeric mt-0.5 text-base font-semibold text-foreground">
              {formatUsd(summary.exposedUsd)}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                ({summary.exposedSharePct.toFixed(1)}% of book across {summary.rows.length}{" "}
                {summary.rows.length === 1 ? "holding" : "holdings"})
              </span>
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {summary.protocols.map((protocol) => (
              <Link
                key={protocol.protocolEntityId}
                href={`/entities/${protocol.protocolEntityId}/`}
                prefetch={false}
                className="pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center gap-1.5 px-2.5 py-1 text-xs sm:min-h-7"
              >
                <span className="font-medium text-foreground">{protocol.protocolName}</span>
                <span className="pharos-numeric text-2xs text-muted-foreground">
                  {formatUsd(protocol.heldUsd)}
                </span>
              </Link>
            ))}
          </div>
        </div>

        <div className={expanded ? "space-y-3" : "hidden pharos-print-block space-y-3"}>
          {summary.rows.map((row) => {
            const meta = CLIENT_TRACKED_META_BY_ID.get(row.coinId);
            return (
              <div
                key={row.coinId}
                className="pharos-inset space-y-2 p-3"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Link
                      href={buildStablecoinUrl(row.coinId)}
                      className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm text-sm font-semibold text-foreground hover:text-brand-accent-text hover:underline sm:min-h-0"
                    >
                      {meta?.symbol ?? row.coinId}
                    </Link>
                    <span className="text-xs text-muted-foreground">{meta?.name}</span>
                  </div>
                  <span className="pharos-numeric text-xs font-semibold text-foreground">
                    {formatUsd(row.amountUsd)} ({row.weightPct.toFixed(1)}%)
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {row.collateralClasses.map((cls) => (
                    <span
                      key={cls}
                      className="rounded-sm border border-border/60 bg-background px-1.5 py-0.5 text-3xs font-medium text-foreground"
                    >
                      {LOAN_COLLATERAL_CLASS_LABELS[cls]}
                    </span>
                  ))}
                </div>

                <ul className="space-y-1 text-2xs text-muted-foreground">
                  {row.records.map((record, idx) => (
                    <li key={`${record.protocolEntityId}:${record.chain}:${idx}`}>
                      <Link
                        href={`/entities/${record.protocolEntityId}/`}
                        prefetch={false}
                        className="pharos-prose-link font-medium text-foreground"
                      >
                        {protocolNameById.get(record.protocolEntityId) ?? record.protocolEntityId}
                      </Link>{" "}
                      · {LOAN_COLLATERAL_EXPOSURE_KIND_LABELS[record.exposureKind]} on {record.chain} ·{" "}
                      {LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS[record.measurementBasis]} (as of {record.asOf})
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
