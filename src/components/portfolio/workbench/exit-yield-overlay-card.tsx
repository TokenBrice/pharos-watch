"use client";

import Link from "next/link";
import { ArrowDownUp } from "lucide-react";
import { formatRedemptionRouteFamily, formatRedemptionRouteStatus } from "@shared/lib/classification";
import { formatCurrency } from "@shared/lib/format";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import { formatUsd } from "@/lib/portfolio-workbench/format";
import type { PortfolioExitYieldSummary } from "@/lib/portfolio-workbench/exit-yield-overlay";

export function ExitYieldOverlayCard({
  summary,
  isLoading,
}: {
  summary: PortfolioExitYieldSummary | null;
  isLoading: boolean;
}) {
  if (!summary) return null;

  return (
    <Card className="pharos-card-shell pharos-print-avoid-break">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ArrowDownUp className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="pharos-label">Exit capacity &amp; yield overlay</CardTitle>
          </div>
          {isLoading ? (
            <span className="pharos-meta" role="status">
              Refreshing live liquidity &amp; yield…
            </span>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Compares your holding sizes against immediate redemption capacity and computes blended 30d APY &amp; Pharos Yield Score across measured holdings only (unavailable never treated as 0%).
        </p>
      </CardHeader>

      <CardContent className="space-y-4 pt-0">
        <dl className="grid gap-3 sm:grid-cols-3">
          <div className="pharos-inset px-3 py-2.5">
            <dt className="pharos-label">Blended 30d APY (measured)</dt>
            <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
              {summary.blendedApy30d === null ? "Unavailable" : `${summary.blendedApy30d.toFixed(2)}%`}
            </dd>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              Covers {formatUsd(summary.apyCoverageUsd)} of {formatUsd(summary.totalUsd)}
            </p>
          </div>
          <div className="pharos-inset px-3 py-2.5">
            <dt className="pharos-label">Blended PYS (measured)</dt>
            <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
              {summary.blendedPys === null ? "Unavailable" : `${summary.blendedPys}/100`}
            </dd>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              Covers {formatUsd(summary.pysCoverageUsd)} of {formatUsd(summary.totalUsd)}
            </p>
          </div>
          <div className="pharos-inset px-3 py-2.5">
            <dt className="pharos-label">Exit capacity flags</dt>
            <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
              {summary.flaggedExitCount ?? "Unavailable"}
              {summary.flaggedExitCount !== null && (
                <span className="ml-1 text-xs font-normal text-muted-foreground">
                  of {summary.rows.length} holdings
                </span>
              )}
            </dd>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              Measured capacity on {formatUsd(summary.exitCapacityMeasuredUsd)}
            </p>
          </div>
        </dl>

        <TableFrame tableAriaLabel="Portfolio exit capacity and yield breakdown" mobileScrollHint>
          <TableHeader>
            <TableRow>
              <TableHead>Holding</TableHead>
              <TableHead className="text-right">Size</TableHead>
              <TableHead>Redemption route</TableHead>
              <TableHead className="text-right">Immediate capacity</TableHead>
              <TableHead className="text-right">Size / capacity</TableHead>
              <TableHead className="text-right">DEX score</TableHead>
              <TableHead className="text-right">30d APY</TableHead>
              <TableHead className="text-right">PYS</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {summary.rows.map((row) => {
              const meta = CLIENT_TRACKED_META_BY_ID.get(row.coinId);
              return (
                <TableRow key={row.coinId}>
                  <TableCell>
                    <Link
                      href={buildStablecoinUrl(row.coinId)}
                      className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline sm:min-h-8"
                    >
                      {meta?.symbol ?? row.coinId}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="pharos-numeric text-xs text-foreground">{formatUsd(row.amountUsd)}</span>
                  </TableCell>
                  <TableCell className="text-xs">
                    {row.routeFamily ? (
                      <span className="text-foreground">
                        {formatRedemptionRouteFamily(row.routeFamily)}
                        {row.routeStatus && row.routeStatus !== "open" ? (
                          <span className="ml-1.5 text-state-warn">
                            ({formatRedemptionRouteStatus(row.routeStatus)})
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Unmodeled</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="pharos-numeric text-xs text-foreground">
                      {row.immediateCapacityUsd === null
                        ? "Unmeasured"
                        : formatCurrency(row.immediateCapacityUsd)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span
                      className={
                        row.exitFlag === "exceeds-capacity" || row.exitFlag === "impaired-route"
                          ? "pharos-numeric text-xs font-semibold text-state-danger"
                          : row.exitFlag === "high-utilization"
                            ? "pharos-numeric text-xs font-semibold text-state-warn"
                            : "pharos-numeric text-xs text-muted-foreground"
                      }
                    >
                      {row.exitFlag === "impaired-route" ? "Impaired" : row.immediateCapacityUsd === 0
                        ? "Exceeds capacity"
                        : row.capacityUtilizationPct === null
                          ? "—"
                          : `${row.capacityUtilizationPct < 0.1 ? "<0.1" : row.capacityUtilizationPct.toFixed(1)}%`}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="pharos-numeric text-xs text-foreground">
                      {row.dexLiquidityScore === null ? "—" : Math.round(row.dexLiquidityScore)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="pharos-numeric text-xs text-foreground">
                      {row.apy30d !== null
                        ? `${row.apy30d.toFixed(2)}%`
                        : row.currentApy !== null
                          ? `${row.currentApy.toFixed(2)}%`
                          : "—"}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="pharos-numeric text-xs text-foreground">
                      {row.pysScore === null ? "—" : Math.round(row.pysScore)}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </TableFrame>
      </CardContent>
    </Card>
  );
}
