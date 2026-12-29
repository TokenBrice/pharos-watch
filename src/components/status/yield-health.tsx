"use client";

import { formatCompactUsd, formatDateTimeLocale, formatElapsedSeconds, formatPercentFromRatio } from "@shared/lib/format";
import type {
  StatusSectionError,
} from "@shared/types/status/response";
import type {
  YieldCoverageAuditQueueItem,
  YieldHealthFieldStatus,
  YieldHealthSummary,
  YieldSourceRiskCoverageField,
  YieldSourceRiskFieldCoverage,
} from "@shared/types/status/yield-liquidity";
import { useStatus } from "@/hooks/admin-api-hooks";
import { StatTile } from "@/components/stat-tile";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusCardEmptyState } from "@/components/status/page-primitives";
import { getStatusTone } from "@/lib/status/dashboard-presentation";

const SOURCE_RISK_COVERAGE_FIELDS = [
  ["sourceRiskPenalty", "Penalty"],
  ["rewardShare", "Rewards"],
  ["sourceAgeSeconds", "Age"],
  ["sourceDepthRatio", "Depth"],
  ["venueRiskTier", "Venue tier"],
  ["sourceRiskScore", "Score"],
  ["observationCount30d", "Observations"],
  ["sourceSwitchCount30d", "Switches"],
  ["deploymentPlace", "Deployment place"],
  ["venueProtocol", "Venue protocol"],
  ["venueChain", "Venue chain"],
] satisfies Array<[YieldSourceRiskCoverageField, string]>;

function statusClassName(status: YieldHealthFieldStatus): string {
  // healthy/degraded/stale re-bin onto the dashboard's one status palette; the
  // fourth ("unknown") field state has no `StatusResponse` counterpart.
  if (status === "healthy" || status === "degraded" || status === "stale") {
    return getStatusTone(status).valueClassName;
  }
  return "text-muted-foreground";
}

function ageLabel(ageSec: number | null): string {
  return ageSec == null ? "unknown" : `${formatElapsedSeconds(ageSec)} ago`;
}

function supplementalSubtext(supplemental: YieldHealthSummary["supplemental"]): string {
  if (supplemental.familyCount && supplemental.familyCount > 0) {
    const fresh = supplemental.freshFamilyCount ?? 0;
    const degraded = supplemental.degradedFamilyCount ?? 0;
    const stale = supplemental.staleFamilyCount ?? 0;
    const missing = supplemental.missingFamilyCount ?? 0;
    return `${fresh}/${supplemental.familyCount} fresh · ${degraded} degraded · ${stale} stale · ${missing} missing`;
  }
  return ageLabel(supplemental.ageSec);
}

function benchmarkRegistrySubtext(registry: YieldHealthSummary["benchmarkRegistry"]): string {
  if (registry.usedBenchmarkCount === 0) return "no published benchmark usage";
  return `${registry.healthyBenchmarkCount}/${registry.usedBenchmarkCount} healthy · ${registry.degradedBenchmarkCount} degraded · ${registry.staleBenchmarkCount} stale · ${registry.unknownBenchmarkCount} unknown`;
}

function coverageStatus(
  field: YieldSourceRiskFieldCoverage | undefined,
  threshold: number,
): YieldHealthFieldStatus {
  if (!field || field.eligibleCount <= 0 || field.coverageRatio == null) return "unknown";
  return field.coverageRatio >= threshold ? "healthy" : "degraded";
}

function coverageRatioLabel(coverageRatio: number | null | undefined): string {
  return coverageRatio == null ? "n/a" : formatPercentFromRatio(coverageRatio, 0);
}

function coverageSubtext(health: YieldHealthSummary): string {
  // A missing rankings payload is unreadable evidence, not a validated empty cohort.
  if (health.rankingCount == null) return "rankings unavailable";
  const coverage = health.sourceRiskCoverage;
  if (coverage.totalRows <= 0) return "no ranking rows";
  return `${coverage.rowsWithSourceRisk}/${coverage.totalRows} rows with sourceRisk`;
}

function supplementalFamilyLabel(
  family: NonNullable<YieldHealthSummary["supplemental"]["families"]>[string],
): string {
  const count = family.sourceCount == null ? "unknown" : `${family.sourceCount}`;
  // A fresh family that found nothing is the visible shape of a wiped snapshot.
  const emptyFlag = family.status === "healthy" && family.sourceCount === 0 ? " · fresh but empty" : "";
  // SRC-SUPP-1: a retained row is the previous snapshot, kept because this
  // run's fetch ended degraded (named in `supplemental.degradedFamilies`).
  const retainedFlag = family.retained ? " · retained" : "";
  return `${count} sources (${ageLabel(family.ageSec)})${emptyFlag}${retainedFlag}`;
}

function auditQueueSubtext(coverageAudit: YieldHealthSummary["coverageAudit"]): string {
  // Either side missing means the audit's queue counts are not a measured zero.
  if (coverageAudit.headlineGapCount == null || coverageAudit.recommendationCandidateCount == null) {
    return "queue unavailable";
  }
  const stale = coverageAudit.staleAutoLendingOverrideCount ?? 0;
  const staleVenue = coverageAudit.staleVenueRiskScoreCount ?? 0;
  const budget = coverageAudit.queueBudget;
  const suppressed = coverageAudit.queueTotals?.suppressedItemCount ?? 0;
  const parts = [
    ...(stale > 0 ? [`${stale} stale overrides`] : []),
    ...(staleVenue > 0 ? [`${staleVenue} venue reviews`] : []),
    ...(suppressed > 0 ? [`${suppressed} suppressed`] : []),
    ...(coverageAudit.queueTotals?.truncated ? ["truncated"] : []),
    ...(budget ? [`budget ${budget.headlineGaps}/${budget.recommendationCandidates}`] : []),
  ];
  const suffix = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  return `${coverageAudit.headlineGapCount} gaps · ${coverageAudit.recommendationCandidateCount} candidates${suffix}`;
}

function MonthlyAuditRun() {
  // Subscribe to the workspace snapshot without starting a second polling loop.
  const { data, isError } = useStatus({ enabled: false });
  const head = data?.producerHeads?.find((row) => row.job === "yield-coverage-audit");
  let detail = "Producer history unavailable";
  if (!isError && !data?.sectionErrors.producerHistory && head) {
    if (head.observed) {
      const time = head.lastCompletedAt != null
        ? `Last completed ${formatDateTimeLocale(head.lastCompletedAt)} UTC`
        : "Completion time unavailable";
      detail = `${time} · ${head.lastOutcome ?? "Outcome unavailable"}`;
    } else {
      detail = "No invocation recorded";
    }
  }
  return <span className="mb-2 block text-xs text-muted-foreground">Monthly audit · {detail}</span>;
}

function rankingSubtext(health: YieldHealthSummary): string {
  const age = ageLabel(health.rankingAgeSec);
  if (health.rankingCountDelta == null || health.previousRankingCount == null) return age;
  const sign = health.rankingCountDelta > 0 ? "+" : "";
  return `${age} · ${sign}${health.rankingCountDelta} vs ${health.previousRankingCount}`;
}

function queueItemMeta(item: YieldCoverageAuditQueueItem): string {
  if (item.tvlUsd != null) {
    const apy = item.apy != null ? ` · ${item.apy.toFixed(2)}% APY` : "";
    return `${formatCompactUsd(item.tvlUsd)} TVL${apy}`;
  }
  if (item.totalTvlUsd != null) {
    const pools = item.poolCount != null ? ` · ${item.poolCount} pools` : "";
    return `${formatCompactUsd(item.totalTvlUsd)} TVL${pools}`;
  }
  if (item.stablecoinIds?.length) {
    return item.stablecoinIds.join(", ");
  }
  return item.kind.replaceAll("-", " ");
}

function QueueItems({
  title,
  items,
}: {
  title: string;
  items: YieldCoverageAuditQueueItem[];
}) {
  return (
    <div className="min-w-0 space-y-2">
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((item) => (
            <div key={item.id} className="rounded-md border border-border/40 p-2">
              <div className="flex min-w-0 items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">{item.title}</div>
                  <div className="truncate text-2xs text-muted-foreground">{item.detail}</div>
                </div>
                <div className="shrink-0 rounded-sm border border-border/50 px-1.5 py-0.5 text-3xs text-muted-foreground">
                  {item.actionHint}
                </div>
              </div>
              <div className="mt-1 truncate font-mono text-2xs text-muted-foreground">
                {queueItemMeta(item)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-md border border-border/40 p-2 text-xs text-muted-foreground">No current items</div>
      )}
    </div>
  );
}

export function YieldHealthCard({
  health,
  error,
}: {
  health: YieldHealthSummary | null;
  error?: StatusSectionError;
}) {
  if (!health) {
    return (
      <StatusCardEmptyState title="Yield health">
        {error ? `Yield health loader failed: ${error.message}` : "No yield health data available yet."}
        <MonthlyAuditRun />
      </StatusCardEmptyState>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle as="h3" className="text-base">Yield health</CardTitle>
          <a
            href={health.runbookUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Runbook
          </a>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
          <StatTile
            label="Rankings"
            value={<span className={statusClassName(health.rankingStatus)}>{health.rankingCount ?? "-"}</span>}
            subtext={rankingSubtext(health)}
          />
          <StatTile
            label="Safety coverage"
            value={
              <span className={statusClassName(health.safetyCoverage.status)}>
                {formatPercentFromRatio(health.safetyCoverage.coverageRatio, 1)}
              </span>
            }
            subtext={
              health.safetyCoverage.coveredCount == null || health.safetyCoverage.trackedCount == null
                ? "unknown"
                : `${health.safetyCoverage.coveredCount}/${health.safetyCoverage.trackedCount}`
            }
          />
          <StatTile
            label="Supplemental"
            value={<span className={statusClassName(health.supplemental.status)}>{health.supplemental.status}</span>}
            subtext={supplementalSubtext(health.supplemental)}
          />
          <StatTile
            label="Benchmarks"
            value={
              <span className={statusClassName(health.benchmarkRegistry.status)}>
                {health.benchmarkRegistry.status}
              </span>
            }
            subtext={benchmarkRegistrySubtext(health.benchmarkRegistry)}
          />
          <StatTile
            label="Source risk"
            value={
              <span className={statusClassName(health.sourceRiskCoverage.status)}>
                {health.sourceRiskCoverage.status}
              </span>
            }
            subtext={coverageSubtext(health)}
          />
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <div className="mb-2 text-xs font-medium text-muted-foreground">Published benchmark health</div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {Object.values(health.benchmarkRegistry.benchmarks).map((benchmark) => (
              <div key={benchmark.key} className="flex min-w-0 items-center justify-between gap-3 text-xs">
                <span className="min-w-0 truncate text-muted-foreground">
                  {benchmark.key} · {benchmark.rowCount} row{benchmark.rowCount === 1 ? "" : "s"}
                  {benchmark.proxySelectionRowCount ? ` · ${benchmark.proxySelectionRowCount} proxy-selected` : ""}
                </span>
                <span className={`shrink-0 font-mono font-semibold ${statusClassName(benchmark.status)}`}>
                  {benchmark.status} · {ageLabel(benchmark.ageSec)}
                </span>
              </div>
            ))}
          </div>
          {health.benchmarkRegistry.unusedBenchmarkKeys?.length ? (
            <div className="mt-2 truncate text-2xs text-muted-foreground">
              Fetched but unused:{" "}
              {health.benchmarkRegistry.unusedBenchmarkKeys
                .map((entry) => `${entry.key} (${entry.source ?? "no feed"}, observed ${ageLabel(entry.recordAgeSec)})`)
                .join(" · ")}
            </div>
          ) : null}
          {health.benchmarkRegistry.unknownKeys?.length ? (
            <div className="mt-1 truncate text-2xs text-destructive">
              Unknown published keys: {health.benchmarkRegistry.unknownKeys.join(", ")} (
              {health.benchmarkRegistry.unknownKeyRowCount ?? 0} rows)
            </div>
          ) : null}
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <div className="mb-2 text-xs font-medium text-muted-foreground">Supplemental source families</div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {Object.entries(health.supplemental.families ?? {}).map(([family, row]) => (
              <div key={family} className="flex min-w-0 items-center justify-between gap-3 text-xs">
                <span className="min-w-0 truncate text-muted-foreground">{family}</span>
                <span className={`shrink-0 font-mono ${statusClassName(row.status)}`}>
                  {supplementalFamilyLabel(row)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-muted-foreground">Source-risk coverage</div>
            <div className="text-xs text-muted-foreground">
              Warn below {formatPercentFromRatio(health.sourceRiskCoverage.threshold, 0)} of eligible rows
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {SOURCE_RISK_COVERAGE_FIELDS.map(([field, label]) => {
              const coverage = health.sourceRiskCoverage.fields[field];
              const fieldStatus = coverageStatus(coverage, health.sourceRiskCoverage.threshold);
              return (
                <div key={field} className="flex items-center justify-between gap-3 text-xs">
                  <span className="text-muted-foreground">
                    {label}
                    {coverage ? ` · ${coverage.populatedCount}/${coverage.eligibleCount}` : ""}
                  </span>
                  <span className={`font-mono font-semibold ${statusClassName(fieldStatus)}`}>
                    {coverage ? coverageRatioLabel(coverage.coverageRatio) : "-"}
                    {coverage
                      ? ` (best ${coverageRatioLabel(coverage.bestCoverageRatio)} / alt ${coverageRatioLabel(coverage.altCoverageRatio)})`
                      : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rounded-lg border border-border/50 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-muted-foreground">Coverage audit operator queue</div>
            <div className="text-xs text-muted-foreground">
              Review vocabulary: {health.coverageAudit.allowedActions.join(", ")} (display-only)
            </div>
          </div>
          <MonthlyAuditRun />
          <div className="grid gap-3 xl:grid-cols-2">
            <QueueItems title="Headline gaps" items={health.coverageAudit.headlineGaps} />
            <QueueItems title="Recommendation candidates" items={health.coverageAudit.recommendationCandidates} />
          </div>
          {health.coverageAudit.queueTotals ? (
            <div className="mt-2 text-2xs text-muted-foreground">
              {health.coverageAudit.queueTotals.totalItemCount ?? "unknown"} total visible ·{" "}
              {health.coverageAudit.queueTotals.publishedItemCount ?? "unknown"} producer-published ·{" "}
              {health.coverageAudit.queueTotals.truncatedItemCount ?? "unknown"} producer-truncated ·{" "}
              {health.coverageAudit.headlineGaps.length + health.coverageAudit.recommendationCandidates.length} shown here.
              {" "}By-kind {health.coverageAudit.queueTotals.byKindScope === "full-visible" ? "full visible totals" : "published sample only"}:{" "}
              {Object.entries(health.coverageAudit.queueTotals.byKind)
                .map(([kind, count]) => `${kind} ${count}`)
                .join(" · ") || "none"}
              {" · "}
              {health.coverageAudit.queueTotals.suppressedItemCount} suppressed
              {health.coverageAudit.queueTotals.truncated ? " · producer-truncated" : ""}
            </div>
          ) : null}
          <div className="mt-2 text-2xs text-muted-foreground">
            Queue state: {health.coverageAudit.queuePersistence}
          </div>
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <span>
            Coverage audit:{" "}
            <span className={statusClassName(health.coverageAudit.status)}>
              {health.coverageAudit.status}
            </span>{" "}
            ({ageLabel(health.coverageAudit.ageSec)})
          </span>
          <span>
            Coverage queue: {auditQueueSubtext(health.coverageAudit)}
          </span>
          {health.liveSafetyHydration ? (
            <span>
              Live safety hydration:{" "}
              <span className={statusClassName(health.liveSafetyHydration.status)}>
                {health.liveSafetyHydration.status}
              </span>
              {health.liveSafetyHydration.reason ? ` (${health.liveSafetyHydration.reason})` : ""}
              {health.liveSafetyHydration.fallback ? ` · ${health.liveSafetyHydration.fallback}` : ""}
              {" · "}yield {ageLabel(health.liveSafetyHydration.cachedAgeSec)} / safety {ageLabel(health.liveSafetyHydration.safetyAgeSec ?? null)}
              {" · "}fallback budget {formatElapsedSeconds(health.liveSafetyHydration.staleCoherentMaxAgeSec)}
            </span>
          ) : null}
          {health.pysInputs ? (
            <span>
              PYS inputs:{" "}
              <span className={statusClassName(health.pysInputs.status)}>
                {health.pysInputs.persistedCount ?? "unknown"}
              </span>{" "}
              persisted · {health.pysInputs.nullCount ?? "unknown"} null
              {" · "}{health.pysInputs.status}
              {health.pysInputs.reason ? ` (${health.pysInputs.reason})` : ""}
            </span>
          ) : null}
          <span>
            Status impact: {health.statusImpact === "public-critical" ? "public critical" : "admin watch"}
          </span>
          <span>Latest cron: {health.latestCronStatus ?? "unknown"}</span>
        </div>
      </CardContent>
    </Card>
  );
}
