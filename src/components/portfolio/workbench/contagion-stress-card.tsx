"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Zap } from "lucide-react";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { DependencyScenariosResponse } from "@shared/types/dependency-scenarios";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SafetyGradeBadge } from "@/components/safety-scores/safety-grade-badge";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import { formatUsd } from "@/app/portfolio/model";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import {
  formatShockLabel,
  rankScenariosForPortfolio,
  simulatePortfolioContagionScenario,
} from "@/lib/portfolio-workbench/contagion-simulator";

const QUICK_HUB_PRIORITY = ["usdc-circle", "usdt-tether", "usde-ethena", "usds-sky", "dai-makerdao"];

export function ContagionStressCard({
  holdings,
  scenariosResponse,
  isLoading,
  baselineScoresById,
}: {
  holdings: readonly PortfolioHolding[];
  scenariosResponse?: DependencyScenariosResponse | null;
  isLoading: boolean;
  baselineScoresById: ReadonlyMap<string, { score: number | null; grade: ReportCardGrade | null }>;
}) {
  const artifact = scenariosResponse?.artifact ?? null;
  const freshness = scenariosResponse?.freshness ?? null;

  const rankedScenarios = useMemo(
    () => (artifact ? rankScenariosForPortfolio(artifact, holdings) : []),
    [artifact, holdings],
  );

  const [selectedId, setSelectedId] = useState<string>("");

  const activeScenario = useMemo(() => {
    if (rankedScenarios.length === 0) return null;
    return rankedScenarios.find((s) => s.id === selectedId) ?? rankedScenarios[0] ?? null;
  }, [rankedScenarios, selectedId]);

  const quickPicks = useMemo(() => {
    if (!artifact) return [];
    const seenRoots = new Set<string>();
    const picks: typeof rankedScenarios = [];
    for (const rootId of QUICK_HUB_PRIORITY) {
      const match = rankedScenarios.find((scenario) => scenario.rootId === rootId);
      if (match && !seenRoots.has(match.rootId)) {
        seenRoots.add(match.rootId);
        picks.push(match);
      }
    }
    for (const scenario of rankedScenarios) {
      if (picks.length >= 6) break;
      if (!seenRoots.has(scenario.rootId)) {
        seenRoots.add(scenario.rootId);
        picks.push(scenario);
      }
    }
    return picks;
  }, [artifact, rankedScenarios]);

  const simulation = useMemo(
    () =>
      activeScenario
        ? simulatePortfolioContagionScenario(activeScenario, holdings, baselineScoresById)
        : null,
    [activeScenario, holdings, baselineScoresById],
  );

  const computedIso = artifact
    ? new Date(artifact.computedAtSec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC"
    : null;

  return (
    <Card className="pharos-card-shell pharos-print-avoid-break">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="pharos-label">Contagion stress-test simulator</CardTitle>
          </div>
          {freshness ? (
            <span
              className={
                freshness.status === "current"
                  ? "inline-flex items-center rounded-full border border-state-positive bg-state-positive-subtle px-2 py-0.5 text-2xs font-medium text-state-positive"
                  : freshness.status === "earlier-generation" || freshness.status === "stale"
                    ? "inline-flex items-center rounded-full border border-state-warn bg-state-warn-subtle px-2 py-0.5 text-2xs font-medium text-state-warn"
                    : "inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
              }
            >
              {freshness.status === "current"
                ? "Current scenarios"
                : freshness.reason
                  ? `${freshness.status} (${freshness.reason})`
                  : freshness.status}
            </span>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Pre-computed hub shock replays from Pharos dependency scenarios ({rankedScenarios.length} modeled shocks).
          {computedIso ? ` Snapshot: ${computedIso}.` : ""}
        </p>
      </CardHeader>

      <CardContent className="space-y-4 pt-0">
        {isLoading && !artifact ? (
          <p className="text-xs text-muted-foreground" role="status">
            Loading pre-computed contagion scenarios…
          </p>
        ) : !artifact || rankedScenarios.length === 0 ? (
          <p className="pharos-empty-note border-dashed px-3.5 py-3 text-xs">
            Pre-computed contagion scenarios are currently unavailable
            {freshness?.reason ? ` (${freshness.reason})` : ""}. No shock impact is estimated when the scenario artifact is absent.
          </p>
        ) : (
          <>
            <div className="pharos-no-print flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick hub shock presets">
                {quickPicks.map((scenario) => {
                  const rootSymbol = CLIENT_TRACKED_META_BY_ID.get(scenario.rootId)?.symbol ?? scenario.rootId;
                  const isSelected = activeScenario?.id === scenario.id;
                  return (
                    <button
                      key={scenario.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedId(scenario.id)}
                      className={`pharos-focus-ring pharos-control-pill min-h-11 px-2.5 py-1 text-xs sm:min-h-8${
                        isSelected ? " pharos-control-pill-active" : ""
                      }`}
                    >
                      If {rootSymbol} shocks
                    </button>
                  );
                })}
              </div>

              <select
                aria-label="Select contagion stress scenario"
                value={activeScenario?.id ?? ""}
                onChange={(event) => setSelectedId(event.target.value)}
                className="pharos-focus-ring min-h-11 max-w-full rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground sm:ml-auto sm:min-h-8"
              >
                {rankedScenarios.map((scenario) => {
                  const sym = CLIENT_TRACKED_META_BY_ID.get(scenario.rootId)?.symbol ?? scenario.rootId;
                  return (
                    <option key={scenario.id} value={scenario.id}>
                      {sym}: {formatShockLabel(scenario.shock)}
                    </option>
                  );
                })}
              </select>
            </div>

            {simulation ? (
              <>
                <dl className="grid gap-3 sm:grid-cols-4">
                  <div className="pharos-inset px-3 py-2.5">
                    <dt className="pharos-label">Baseline score</dt>
                    <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
                      {simulation.beforeWeightedScore === null ? "Unavailable" : `${simulation.beforeWeightedScore}/100`}
                    </dd>
                  </div>
                  <div className="pharos-inset px-3 py-2.5">
                    <dt className="pharos-label">Stressed score</dt>
                    <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
                      {simulation.afterWeightedScore === null ? "Unavailable" : `${simulation.afterWeightedScore}/100`}
                      {simulation.deltaWeightedScore !== null && simulation.deltaWeightedScore !== 0 ? (
                        <span
                          className={
                            simulation.deltaWeightedScore < 0
                              ? "ml-1.5 text-xs font-semibold text-state-danger"
                              : "ml-1.5 text-xs font-semibold text-state-positive"
                          }
                        >
                          {simulation.deltaWeightedScore > 0 ? "+" : ""}
                          {simulation.deltaWeightedScore}
                        </span>
                      ) : null}
                    </dd>
                  </div>
                  <div className="pharos-inset px-3 py-2.5">
                    <dt className="pharos-label">Impacted exposure</dt>
                    <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
                      {formatUsd(simulation.impactedUsd)}
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                        ({simulation.impactedSharePct.toFixed(1)}%)
                      </span>
                    </dd>
                  </div>
                  <div className="pharos-inset px-3 py-2.5">
                    <dt className="pharos-label">Downgraded holdings</dt>
                    <dd className="pharos-numeric mt-1 text-lg font-semibold text-foreground">
                      {simulation.downgradedCount}
                      <span className="ml-1 text-xs font-normal text-muted-foreground">
                        of {simulation.rows.length}
                      </span>
                    </dd>
                  </div>
                </dl>

                <TableFrame tableAriaLabel="Contagion stress-test holding re-grades" mobileScrollHint>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Holding</TableHead>
                      <TableHead className="text-right">Exposure</TableHead>
                      <TableHead>Before</TableHead>
                      <TableHead>After shock</TableHead>
                      <TableHead className="text-right">Delta</TableHead>
                      <TableHead>Path</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {simulation.rows.map((row) => {
                      const meta = CLIENT_TRACKED_META_BY_ID.get(row.coinId);
                      return (
                        <TableRow key={row.coinId}>
                          <TableCell>
                            <Link
                              href={buildStablecoinUrl(row.coinId)}
                              className="pharos-focus-ring inline-flex min-h-8 items-center rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
                            >
                              {meta?.symbol ?? row.coinId}
                            </Link>
                          </TableCell>
                          <TableCell className="text-right">
                            <span className="pharos-numeric text-xs text-foreground">
                              {formatUsd(row.amountUsd)}
                            </span>
                          </TableCell>
                          <TableCell>
                            {row.publishedGrade ? (
                              <SafetyGradeBadge grade={row.publishedGrade} score={row.publishedScore} showScore size="sm" />
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            {row.modeledGrade ? (
                              <SafetyGradeBadge grade={row.modeledGrade} score={row.modeledScore} showScore size="sm" />
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <span
                              className={
                                row.deltaScore !== null && row.deltaScore < 0
                                  ? "pharos-numeric text-xs font-semibold text-state-danger"
                                  : "pharos-numeric text-xs text-muted-foreground"
                              }
                            >
                              {row.deltaScore === null
                                ? "—"
                                : row.deltaScore === 0
                                  ? "0"
                                  : `${row.deltaScore > 0 ? "+" : ""}${row.deltaScore}`}
                            </span>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {row.coinId === simulation.rootId
                              ? "Shock root"
                              : row.inScenario
                                ? `${row.minHop !== null ? `${row.minHop}-hop` : "Modeled"}${row.roles.length ? ` · ${row.roles.slice(0, 2).join(", ")}` : ""}`
                                : "Unaffected in scenario"}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </TableFrame>

                {simulation.excludedCoinIds.length > 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    Excluded from weighted aggregate (score unavailable):{" "}
                    {simulation.excludedCoinIds
                      .map((id) => CLIENT_TRACKED_META_BY_ID.get(id)?.symbol ?? id)
                      .join(", ")}
                    .
                  </p>
                ) : null}
              </>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
