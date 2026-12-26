"use client";

import Link from "next/link";
import { Skeleton } from "@/components/ui/skeleton";
import { LazySection } from "@/components/lazy-section";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { DigestIntelligencePanel } from "@/components/digest/digest-intelligence";
import { Term } from "@/components/term";
import { useDigestSnapshot } from "@/hooks/api-hooks";
import { useImageUnavailable } from "@/hooks/use-image-unavailable";
import { parseDigestSafetyMapCapture, type DigestSafetyMapArchiveTier as StoredSafetyMapTier } from "@shared/types/digest-safety-map-contract";
import { formatCurrency, formatAddress, formatPercentChange, formatScore } from "@shared/lib/format";
import { getNetColor } from "@shared/lib/classification/flows";
import { PSI_BAND_CLASSES, type ConditionBand } from "@shared/lib/classification";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { formatDegradedInputs, formatDigestDataNote } from "@shared/lib/digest-data-notes";
import type { DigestSnapshotInputData, DigestSnapshotResponse, DigestWeeklySnapshotSummary } from "@shared/types/digest";
import type { DepegEvent } from "@shared/types/peg";
import { Activity, ArrowDownUp, BarChart3, CheckCircle, Compass, ImageOff, Layers, Shield, ShieldBan, ShieldCheck, TrendingUp, TriangleAlert } from "lucide-react";
import { formatDigestDateLabel } from "@/lib/digest";
import { formatV9ReasonCodeLabel } from "@/lib/safety-score-reason-code-labels";
import { humanizeSafetyScoreV9Value } from "@/lib/stablecoin-safety-score-v9-presentation-helpers";
import { formatYieldWarningSignal } from "@/lib/yield-constants";
import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";
import { describePartialEvidence, formatPartialEvidenceGap } from "@/lib/safety-score-reason-labels";
import { cn } from "@/lib/utils";

/** Stored pillar scores are unrounded floats (53.239999999999995); readers get one decimal at most. */
function formatDigestScore(score: number | null | undefined): string {
  return score == null ? "—" : formatScore(score, { trimInteger: true });
}

function readOptionalStablecoinId(record: Record<string, unknown>): string | undefined {
  if (typeof record.stablecoinId === "string" && record.stablecoinId.length > 0) return record.stablecoinId;
  if (typeof record.id === "string" && record.id.length > 0) return record.id;
  return undefined;
}

function CoinLabel({
  id,
  symbol,
  className,
}: {
  id?: string;
  symbol: string;
  className?: string;
}) {
  if (!id) return <span className={className}>{symbol}</span>;
  return (
    <Link
      href={buildStablecoinUrl(id)}
      prefetch={false}
      className={cn("pharos-prose-link", className)}
    >
      {symbol}
    </Link>
  );
}

function SnapshotCard({
  title,
  icon,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border/50 p-3 space-y-1.5">
      <h3 className="pharos-label">
        <span className="flex items-center gap-1.5">
          {icon}
          {title}
        </span>
      </h3>
      {children}
    </div>
  );
}

function SnapshotUnavailable() {
  return (
    <section className="mt-8 space-y-3">
      <p className="pharos-label">The data behind this digest</p>
      <div className="rounded-lg border border-border/50 p-3 text-sm text-muted-foreground">
        Digest context is unavailable for this archive entry.
      </div>
    </section>
  );
}

function SafetyMapUnavailable() {
  return (
    <div className="pharos-card-shell p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <ImageOff className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="space-y-1.5">
          <p className="pharos-section-title">The map is not available right now</p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            This edition keeps its original map citation, but the poster bytes are currently unavailable.
            Every grade the map draws is available as live, sortable data on the{" "}
            <a href="/safety-scores/" className="pharos-prose-link">
              Safety Scores page
            </a>
            .
          </p>
        </div>
      </div>
    </div>
  );
}

function DigestSafetyMapCard({ inputData }: { inputData: DigestSnapshotInputData }) {
  const map = parseDigestSafetyMapCapture(inputData.safetyMap, "archive-compatible");
  const { unavailable, checkAlreadyFailed, onError } = useImageUnavailable();
  if (!map) return null;
  if (unavailable) return <SafetyMapUnavailable />;

  const summary = map.manifest.mapSummary;
  const byTier = new Map(summary.tiers.map((tier) => [tier.tier, tier]));
  const aTier = byTier.get("A");
  const outerTiers = ["C", "D", "F"]
    .map((tier) => byTier.get(tier as StoredSafetyMapTier["tier"]))
    .filter((tier): tier is StoredSafetyMapTier => tier !== undefined);
  if (!aTier || outerTiers.length !== 3) return null;
  const outerCount = outerTiers.reduce((sum, tier) => sum + tier.count, 0);
  const outerMcapUsd = outerTiers.reduce((sum, tier) => sum + tier.mcapUsd, 0);
  // The archive reader admits only a positive total; never divide by a zero or invalid one (NaN%/Infinity%).
  const hasShareDenominator = Number.isFinite(summary.totalMcapUsd) && summary.totalMcapUsd > 0;
  const formatTierShare = (mcapUsd: number) =>
    hasShareDenominator ? `${((mcapUsd / summary.totalMcapUsd) * 100).toFixed(1)}%` : "—";
  const aSharePct = formatTierShare(aTier.mcapUsd);
  const outerSharePct = formatTierShare(outerMcapUsd);
  const mapDateLabel = formatDigestDateLabel(map.manifest.date, "long");
  const freshnessLabel = map.freshness === "current"
    ? `Dated ${mapDateLabel} map`
    : `Carried from the ${mapDateLabel} map${map.ageDays != null ? ` (${map.ageDays}d old)` : ""}`;

  return (
    <section aria-labelledby="digest-safety-map" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="pharos-label">Safety Map</p>
          <h3 id="digest-safety-map" className="text-base font-semibold text-foreground">
            The dated market census behind this edition
          </h3>
        </div>
        <p className="pharos-meta">{freshnessLabel}</p>
      </div>
      <div className="grid gap-3 rounded-lg border border-border/60 bg-muted/10 p-3 sm:grid-cols-[minmax(0,1.6fr)_minmax(12rem,0.8fr)] sm:items-stretch">
        <figure className="overflow-hidden rounded-md border border-border/50 bg-[#05070d]">
          <img
            ref={checkAlreadyFailed}
            src={map.imageUrl}
            alt={`Pharos Safety Score Map for ${mapDateLabel}; ${summary.gradedCount} graded coins across A, B, C, D, and F tiers.`}
            width={3200}
            height={1800}
            className="aspect-[16/9] w-full object-contain"
            onError={onError}
          />
          <figcaption className="border-t border-white/10 px-2.5 py-2 text-[0.68rem] leading-relaxed text-white/70">
            V{summary.methodologyVersion.replace(/^v/i, "")} · {summary.notRatedCount} not rated · as of {mapDateLabel}
          </figcaption>
        </figure>
        <div className="flex flex-col justify-center gap-2 rounded-md border border-border/50 bg-background/45 p-3">
          <p className="pharos-label">
            {freshnessLabel}
          </p>
          <div className="space-y-1.5 text-sm text-foreground/90">
            <p>Graded supply: <span className="font-medium">{formatCurrency(summary.totalMcapUsd, 1)}</span> across {summary.gradedCount} coins (incl. tracked variants)</p>
            <p>A tier: <span className="font-medium">{aTier.count} coins</span> · {aSharePct}</p>
            <p>C/D/F tiers: <span className="font-medium">{outerCount} coins</span> · {outerSharePct}</p>
          </div>
          <a
            href={map.imageUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="pharos-focus-ring mt-1 inline-flex w-fit rounded-sm text-xs font-medium text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
          >
            Open the dated poster&nbsp;&rarr;
          </a>
        </div>
      </div>
    </section>
  );
}

function WeeklySummaryAtAGlance({ summary }: { summary: DigestWeeklySnapshotSummary }) {
  const pills: Array<{ label: string; value: string; toneClass?: string }> = [];
  if (summary.psiRange && summary.psiRange.min != null && summary.psiRange.max != null) {
    const band = summary.psiRange.dominantBand;
    pills.push({
      label: "Weekly PSI",
      value: `${formatScore(summary.psiRange.min)}–${formatScore(summary.psiRange.max)}${band ? ` ${band}` : ""}`,
      toneClass: band && band in PSI_BAND_CLASSES ? PSI_BAND_CLASSES[band as ConditionBand] : undefined,
    });
  }
  if (summary.mcapRange?.changeUsd != null) {
    const sign = summary.mcapRange.changeUsd >= 0 ? "+" : "";
    const pct = summary.mcapRange.changePct != null
      ? ` (${summary.mcapRange.changePct >= 0 ? "+" : ""}${summary.mcapRange.changePct.toFixed(2)}%)`
      : "";
    pills.push({
      label: "Weekly mcap",
      value: `${sign}${formatCurrency(summary.mcapRange.changeUsd)}${pct}`,
      toneClass: getNetColor(summary.mcapRange.changeUsd),
    });
  }
  if (summary.uniqueDepegSignals != null) {
    pills.push({
      label: "Unique depegs",
      value: String(summary.uniqueDepegSignals),
    });
  }
  if (summary.gaugeRange) {
    pills.push({
      label: "Gauge range",
      value: `${formatScore(summary.gaugeRange.min)} to ${formatScore(summary.gaugeRange.max)}`,
    });
  }
  if (summary.blacklistSummary?.totalEvents != null) {
    pills.push({
      label: "Weekly freezes",
      value: `${summary.blacklistSummary.totalEvents} events`,
    });
  }
  if (pills.length === 0) return null;

  return (
    <section aria-label="Weekly rollup at a glance" className="space-y-2 rounded-xl border border-border/60 bg-muted/15 px-4 py-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="pharos-label">
          Week of {formatDigestDateLabel(summary.weekStart, "short")} – {formatDigestDateLabel(summary.weekEnd, "short")}
        </p>
        <p className="pharos-meta">{summary.dailyEditionCount} daily editions</p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {pills.map((pill) => (
          <div key={pill.label} className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1 text-2xs">
            <span className="mr-1.5 text-muted-foreground">{pill.label}</span>
            <span className={cn("font-mono font-semibold text-foreground", pill.toneClass)}>{pill.value}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function WeeklySummaryPanel({ summary }: { summary: DigestWeeklySnapshotSummary }) {
  const psi = summary.psiRange;
  const mcap = summary.mcapRange;
  const bl = summary.blacklistSummary;
  const sb = summary.forwardLookScoreboard;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="pharos-label">
          Weekly rollup · {formatDigestDateLabel(summary.weekStart, "short")} – {formatDigestDateLabel(summary.weekEnd, "short")}
        </p>
        <p className="pharos-meta">{summary.dailyEditionCount} daily edition{summary.dailyEditionCount === 1 ? "" : "s"}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {psi && (
          <SnapshotCard title="Weekly PSI Range" icon={<Activity className="h-4 w-4" aria-hidden="true" />}>
            {psi.min != null && psi.max != null ? (
              <>
                <p className="text-sm text-foreground/90">
                  Range: <span className="font-mono font-medium">{formatScore(psi.min)} – {formatScore(psi.max)}</span>
                  {psi.dominantBand && (
                    <span className={cn("ml-2 font-medium", psi.dominantBand in PSI_BAND_CLASSES ? PSI_BAND_CLASSES[psi.dominantBand as ConditionBand] : "text-muted-foreground")}>
                      {psi.dominantBand}
                    </span>
                  )}
                </p>
                {psi.start != null && psi.end != null && (
                  <p className="text-xs text-muted-foreground">
                    Start → end: {formatScore(psi.start)} → {formatScore(psi.end)} (
                    {psi.observedDays == null ? "observation count not recorded" : `${psi.observedDays}d observed`})
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                PSI unavailable ({psi.observedDays == null ? "observation count not recorded" : `${psi.observedDays}d observed`})
              </p>
            )}
          </SnapshotCard>
        )}

        {mcap && (
          <SnapshotCard title="Weekly Market Cap" icon={<BarChart3 className="h-4 w-4" aria-hidden="true" />}>
            {mcap.startUsd != null && mcap.endUsd != null ? (
              <>
                <p className="text-sm text-foreground/90">
                  <span className="font-medium">{formatCurrency(mcap.startUsd)}</span>
                  {" → "}
                  <span className="font-medium">{formatCurrency(mcap.endUsd)}</span>
                </p>
                {mcap.changeUsd != null && (
                  <p className={cn("text-xs font-medium", getNetColor(mcap.changeUsd))}>
                    {mcap.changeUsd >= 0 ? "+" : ""}{formatCurrency(mcap.changeUsd)}
                    {mcap.changePct != null && ` (${mcap.changePct >= 0 ? "+" : ""}${mcap.changePct.toFixed(2)}%)`}
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                {mcap.unavailableReason ?? "Weekly supply range unavailable"}
              </p>
            )}
          </SnapshotCard>
        )}

        {(summary.gaugeRange || summary.uniqueDepegSignals != null) && (
          <SnapshotCard title="Weekly Risk Signals" icon={<TriangleAlert className="h-4 w-4" aria-hidden="true" />}>
            {summary.uniqueDepegSignals != null && (
              <p className="text-sm text-foreground/90">
                Unique depeg signals: <span className="font-mono font-medium">{summary.uniqueDepegSignals}</span>
              </p>
            )}
            {summary.gaugeRange && (
              <p className="text-xs text-muted-foreground">
                Bank Run Gauge range: <span className="font-mono">{formatScore(summary.gaugeRange.min)} to {formatScore(summary.gaugeRange.max)}</span>
              </p>
            )}
          </SnapshotCard>
        )}

        {bl && (
          <SnapshotCard title="Weekly Blacklist Coverage" icon={<ShieldBan className="h-4 w-4" aria-hidden="true" />}>
            {bl.totalEvents != null ? (
              <p className="text-sm text-foreground/90">
                <span className="font-medium">{bl.totalEvents}</span> event{bl.totalEvents === 1 ? "" : "s"} across the week
                <span className="text-muted-foreground">
                  {bl.knownAmountUsd == null
                    ? "; USD valuation unavailable"
                    : bl.coverageComplete
                      ? ` totaling ${formatCurrency(bl.knownAmountUsd)}`
                      : `; known subtotal ${formatCurrency(bl.knownAmountUsd)}`}
                </span>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Weekly blacklist total unavailable</p>
            )}
            {bl.unavailableReason && (
              <p className="text-xs text-muted-foreground">{bl.unavailableReason}</p>
            )}
          </SnapshotCard>
        )}

        {sb && (
          <SnapshotCard title="Weekly Watch Tally" icon={<Compass className="h-4 w-4" aria-hidden="true" />}>
            <p className="font-mono text-xs text-foreground/90">
              Hit {sb.hit} · Missed {sb.missed} · Expired {sb.expired} · Pending {sb.pending} · Unavailable {sb.unavailable}
            </p>
            <p className="text-[11px] text-muted-foreground">
              Per-edition daily evaluations (not deduplicated across days).
            </p>
          </SnapshotCard>
        )}

        {summary.topRiskSignals && summary.topRiskSignals.length > 0 && (
          <div className="sm:col-span-2">
            <SnapshotCard title="Weekly Risk Board" icon={<Layers className="h-4 w-4" aria-hidden="true" />}>
              <ul className="space-y-1">
                {summary.topRiskSignals.map((signal) => (
                  <li key={signal.id} className="text-xs leading-relaxed text-foreground/85">
                    {signal.date && (
                      <>
                        <span className="font-mono text-muted-foreground">{signal.date}</span>{" "}
                      </>
                    )}
                    <span className="rounded border border-border/60 px-1 py-0.5 font-mono text-3xs text-muted-foreground">
                      {signal.kind}
                    </span>{" "}
                    <span>{signal.label}</span>
                    {signal.carriedOver && (
                      <span className="ml-1.5 text-muted-foreground">(carried over)</span>
                    )}
                  </li>
                ))}
              </ul>
            </SnapshotCard>
          </div>
        )}
      </div>
    </div>
  );
}

interface VisibleDepeg {
  key: string;
  stablecoinId?: string;
  symbol: string;
  bps: number;
  direction: string | null;
  mcapUsd: number | null;
  peakBps: number;
  peakBasis?: DepegEvent["peakBasis"];
  currentAvailable: boolean;
}

/**
 * The edition's own capture. Day-overlap episodes from the archive API describe the UTC day,
 * not what this edition published, so they never replace `activeDepegCount`/`topDepegs`.
 */
function getCapturedDepegs(inputData: DigestSnapshotInputData): { count: number | null; rows: VisibleDepeg[] } {
  const inputTopDepegs = inputData.topDepegs ?? [];
  return {
    count: inputData.degradedSources?.includes("active-depegs-query") ? null : inputData.activeDepegCount ?? null,
    rows: inputTopDepegs.slice(0, 5).map((depeg) => ({
      key: `${depeg.stablecoinId ?? depeg.symbol}-${depeg.startedAt ?? depeg.bps}`,
      stablecoinId: depeg.stablecoinId,
      symbol: depeg.symbol,
      bps: depeg.severityBasis === "current" && depeg.currentBps != null ? depeg.currentBps : depeg.bps,
      direction: depeg.severityBasis === "current" && depeg.currentBps != null
        ? (depeg.currentBps >= 0 ? "above" : "below")
        : depeg.direction ?? (depeg.bps >= 0 ? "above" : "below"),
      peakBps: depeg.bps,
      peakBasis: depeg.peakBasis,
      currentAvailable: depeg.severityBasis === "current" && depeg.currentBps != null,
      mcapUsd: depeg.mcapUsd,
    })),
  };
}

function DepegRowList({ rows }: { rows: VisibleDepeg[] }) {
  return (
    <ul className="space-y-0.5">
      {rows.map((d) => (
        <li key={d.key} className="text-xs text-muted-foreground">
          <CoinLabel id={d.stablecoinId} symbol={d.symbol} className="font-medium text-foreground/90" />
          : {d.bps > 0 ? "+" : ""}
          {d.bps} bps {d.direction ? `${d.direction} ${!d.currentAvailable && d.peakBasis ? "the peer median" : "peg"}` : "off peg"}
          {d.mcapUsd != null ? ` (${formatCurrency(d.mcapUsd)})` : ""}
          {d.currentAvailable
            ? ` (historical peak ${d.peakBps} bps${d.peakBasis ? ` ${d.peakBps < 0 ? "below" : "above"} the peer median` : ""})`
            : " (historical peak; current unavailable)"}
        </li>
      ))}
    </ul>
  );
}

function ActiveDepegsCard({
  inputData,
  depegEvents,
  isWeekly,
}: {
  inputData: DigestSnapshotInputData;
  depegEvents: DigestSnapshotResponse["depegEvents"];
  isWeekly: boolean;
}) {
  const { count, rows } = getCapturedDepegs(inputData);
  const dayRows: VisibleDepeg[] = isWeekly ? [] : depegEvents.slice(0, 5).map((depeg) => ({
    key: `${depeg.stablecoinId}-${depeg.startedAt}`,
    stablecoinId: depeg.stablecoinId,
    symbol: depeg.symbol,
    bps: depeg.peakDeviationBps,
    direction: depeg.direction,
    mcapUsd: null,
    peakBps: depeg.peakDeviationBps,
    currentAvailable: false,
  }));
  if (count === 0 && dayRows.length === 0) return null;
  return (
    <SnapshotCard
      title="Active Depegs"
      icon={<TriangleAlert className="h-4 w-4" aria-hidden="true" />}
    >
      {count == null ? (
        <p className="text-sm text-muted-foreground">Active depeg count unavailable for this edition</p>
      ) : count > 0 ? (
        <>
          <p className="text-sm text-foreground/90">
            <span className="font-medium">{count}</span>{" "}
            active depeg{count !== 1 ? "s" : ""} at publication
          </p>
          {rows.length > 0 && <DepegRowList rows={rows} />}
        </>
      ) : (
        <p className="text-sm text-foreground/90">No active depegs at publication</p>
      )}
      {dayRows.length > 0 && (
        <div className="space-y-0.5 border-t border-border/40 pt-1.5">
          <p className="text-xs font-medium text-foreground/80">
            Episodes active at any point this day
          </p>
          <DepegRowList rows={dayRows} />
          <p className="text-[11px] text-muted-foreground/80">
            Day-overlap sample from the archive query, not this edition&rsquo;s count.
          </p>
        </div>
      )}
    </SnapshotCard>
  );
}

/**
 * Eager above-the-fold At-a-Glance Strip for digest article pages. Shares the
 * TanStack Query cache with `<DigestSnapshot />` below the article so only one
 * snapshot request is ever issued.
 */
export function DigestAtAGlanceStrip({ date }: { date: string }) {
  const { data } = useDigestSnapshot(date);
  if (!data) return null;
  if (data.weeklySummary) {
    return <WeeklySummaryAtAGlance summary={data.weeklySummary} />;
  }
  if (!data.inputData) return null;
  return (
    <DigestIntelligencePanel
      variant="strip"
      riskTape={data.inputData.riskTape}
      standingConditions={data.inputData.standingConditions}
      forwardLookOutcomes={data.inputData.forwardLookOutcomes}
      nextTriggers={data.inputData.nextTriggers}
    />
  );
}

export function DigestSnapshot({ date, hideAtAGlance = false }: { date: string; hideAtAGlance?: boolean }) {
  return (
    <LazySection minHeight={240} rootMargin="0px" placeholder={<Skeleton className="mt-8 h-[240px] w-full rounded-xl" />}>
      <DigestSnapshotContent date={date} hideAtAGlance={hideAtAGlance} />
    </LazySection>
  );
}

function DigestSnapshotContent({ date, hideAtAGlance }: { date: string; hideAtAGlance: boolean }) {
  // A dated snapshot is immutable: a failed refetch never withdraws retained inputData.
  const { data, isLoading } = useDigestSnapshot(date);

  if (isLoading) {
    return (
      <section className="mt-8 space-y-3">
        <p className="pharos-label">The data behind this digest</p>
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </section>
    );
  }

  if (!data?.inputData && !data?.weeklySummary) {
    return <SnapshotUnavailable />;
  }

  const { inputData, prevInputData, weeklySummary, comparison, depegEvents, blacklistEvents, blacklistSummary } = data;
  const isWeekly = date.endsWith("-weekly") && weeklySummary != null;
  const prev = prevInputData ?? undefined;
  const coverage = inputData?.supplyCoverage;
  const totalMcapUsd = coverage?.observedCount === 0 ? null : inputData?.totalMcapUsd ?? null;
  // Archived snapshots may still list operational advisories; keep investment warnings only.
  const investmentYieldAnomalies = (inputData?.yieldAnomalies ?? []).flatMap((anomaly) => {
    const warnings = selectInvestmentWarningSignals(anomaly.warnings);
    return warnings.length === 0 ? [] : [{ ...anomaly, warnings }];
  });
  const mcap7dCoverage = inputData?.mcap7dDeltaCoverage;
  const mcap7dDelta = mcap7dCoverage && mcap7dCoverage.coveredCoins > 0 ? inputData?.mcap7dDelta ?? null : null;
  const prevTotalMcapUsd = prev?.totalMcapUsd ?? null;
  const mcapDelta = comparison?.supplyComparable && totalMcapUsd != null && prevTotalMcapUsd != null
    ? totalMcapUsd - prevTotalMcapUsd : null;
  const coveredMcapUsd = mcap7dCoverage?.coveredMcapUsd;
  const mcap7dPercent = coveredMcapUsd != null && mcap7dDelta != null && coveredMcapUsd - mcap7dDelta > 0
    ? formatPercentChange(coveredMcapUsd, coveredMcapUsd - mcap7dDelta) : null;

  const dataNotes = inputData?.dataNotes ?? [];
  const degradedSources = weeklySummary?.degradedSources ?? inputData?.degradedSources ?? [];
  const gradeTransitions = Array.isArray(inputData?.gradeTransitions) ? inputData.gradeTransitions : [];
  const redemptionBackstops = inputData?.redemptionBackstops ?? [];
  const chainRotation = inputData?.chainSupplyRotation ?? [];

  return (
    <section className="mt-8 space-y-4 animate-in fade-in duration-300">
      <p className="pharos-label">
        The data behind this digest
      </p>

      {weeklySummary && <WeeklySummaryPanel summary={weeklySummary} />}

      {inputData && (
        <DigestIntelligencePanel
          variant={hideAtAGlance ? "changes-only" : "full"}
          changeSummary={inputData.changeSummary}
          nextTriggers={inputData.nextTriggers}
          forwardLookOutcomes={inputData.forwardLookOutcomes}
          standingConditions={inputData.standingConditions}
          riskTape={inputData.riskTape}
        />
      )}

      {inputData && <DigestSafetyMapCard inputData={inputData} />}

      {inputData && (
        <DisclosurePanel
          variant="inset"
          summary={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{isWeekly ? "End-of-week evidence & data notes" : "Evidence & data notes"}</span>
              {dataNotes.length > 0 && (
                <span className="text-xs font-normal text-muted-foreground">
                  ({dataNotes.length} coverage note{dataNotes.length === 1 ? "" : "s"})
                </span>
              )}
            </span>
          }
        >
          <div className="space-y-4">
            {(dataNotes.length > 0 || degradedSources.length > 0) && (
              <div className="rounded-lg border border-border/50 bg-muted/20 p-3 space-y-1.5">
                <p className="pharos-label">Data notes &amp; coverage caveats</p>
                {dataNotes.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted-foreground">
                    {dataNotes.map((note, index) => (
                      <li key={index}>{formatDigestDataNote(note)}</li>
                    ))}
                  </ul>
                )}
                {degradedSources.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Incomplete inputs at capture: {formatDegradedInputs(degradedSources).join(", ")}
                  </p>
                )}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              {/* 1. Market Snapshot — always shown */}
              <SnapshotCard
                title="Market Snapshot"
                icon={<BarChart3 className="h-4 w-4" aria-hidden="true" />}
              >
                <p className="text-sm text-foreground/90">
                  {coverage?.complete && coverage.observedCount > 0 ? "Total mcap" : "Known mcap subtotal"}:{" "}
                  {totalMcapUsd == null ? (
                    <span className="text-muted-foreground">Not captured for this edition</span>
                  ) : (
                    <>
                      <span className="font-medium">
                        {formatCurrency(totalMcapUsd)}
                      </span>
                      {" "}{coverage
                        ? `(${coverage.observedCount}/${coverage.observedCount + coverage.unavailableCount + (coverage.carriedCount ?? 0)} coins observed)`
                        : "(coverage unproven)"}
                    </>
                  )}
                  {mcapDelta != null && (
                    <span className={getNetColor(mcapDelta)}>
                      {" "}({mcapDelta >= 0 ? "+" : ""}
                      {formatCurrency(mcapDelta)} from {comparison?.fromDate} to {comparison?.toDate})
                    </span>
                  )}
                </p>
                <p className="text-sm text-muted-foreground">
                  7d matched-cohort change:{" "}
                  {mcap7dDelta == null ? (
                    <span>—</span>
                  ) : (
                    <>
                      <span className={`font-medium ${getNetColor(mcap7dDelta)}`}>
                        {formatCurrency(mcap7dDelta)}
                      </span>
                      {mcap7dPercent != null && (
                        <span className={getNetColor(mcap7dDelta)}>
                          {" "}
                          ({mcap7dPercent})
                        </span>
                      )}
                    </>
                  )}
                </p>
              </SnapshotCard>

              {inputData.stabilityIndex && (
                <SnapshotCard
                  title="Stability Index"
                  icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                >
                  <p className="text-sm text-foreground/90">
                    Score:{" "}
                    {prev?.stabilityIndex && (
                      <span className="text-muted-foreground">
                        {formatScore(prev.stabilityIndex.score)} &rarr;{" "}
                      </span>
                    )}
                    <span className="font-medium">
                      {formatScore(inputData.stabilityIndex.score)}
                    </span>
                  </p>
                  <p className="text-sm">
                    Band:{" "}
                    <span
                      className={
                        PSI_BAND_CLASSES[inputData.stabilityIndex.band as ConditionBand] ??
                        "text-muted-foreground"
                      }
                    >
                      {inputData.stabilityIndex.band}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Severity {formatScore(inputData.stabilityIndex.components.severity)}
                    {" / "}
                    Breadth {formatScore(inputData.stabilityIndex.components.breadth)}
                    {" / "}
                    Trend {formatScore(inputData.stabilityIndex.components.trend)}
                  </p>
                </SnapshotCard>
              )}

              {inputData.biggestSupplyChange && (
                <SnapshotCard
                  title="Biggest Supply Mover"
                  icon={<TrendingUp className="h-4 w-4" aria-hidden="true" />}
                >
                  <p className="text-sm text-foreground/90">
                    <CoinLabel
                      id={inputData.biggestSupplyChange.id}
                      symbol={inputData.biggestSupplyChange.symbol}
                      className="font-medium"
                    />{" "}
                    <span className="text-muted-foreground">
                      {inputData.biggestSupplyChange.name}
                    </span>
                  </p>
                  <p className="text-sm text-foreground/90">
                    7d change:{" "}
                    <span className={`font-medium ${getNetColor(inputData.biggestSupplyChange.changeUsd)}`}>
                      {inputData.biggestSupplyChange.changeUsd >= 0 ? "+" : ""}
                      {formatCurrency(inputData.biggestSupplyChange.changeUsd)}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Current mcap:{" "}
                    {formatCurrency(inputData.biggestSupplyChange.currentMcap)}
                  </p>
                </SnapshotCard>
              )}

              <ActiveDepegsCard inputData={inputData} depegEvents={depegEvents} isWeekly={isWeekly} />

              {/* Daily Blacklist Activity — omitted on weekly rollups that already render true weekly coverage */}
              {!isWeekly && blacklistEvents.length > 0 && (
                <div className="sm:col-span-2">
                  <SnapshotCard
                    title="Blacklist Activity"
                    icon={<ShieldBan className="h-4 w-4" aria-hidden="true" />}
                  >
                    <p className="text-sm text-foreground/90">
                      {blacklistSummary ? (
                        <>
                          <span className="font-medium">{blacklistSummary.totalEvents}</span>{" "}
                          event{blacklistSummary.totalEvents !== 1 ? "s" : ""} on this day
                          <span className="text-muted-foreground">
                            {blacklistSummary.knownAmountUsd === null
                              ? "; USD valuation unavailable"
                              : blacklistSummary.unavailableAmountEvents > 0
                                ? `; known subtotal ${formatCurrency(blacklistSummary.knownAmountUsd)} (${blacklistSummary.unavailableAmountEvents} unvalued)`
                                : ` totaling ${formatCurrency(blacklistSummary.knownAmountUsd)}`}
                          </span>
                        </>
                      ) : (
                        <span>Daily event count and valuation unavailable</span>
                      )}
                    </p>
                    <ul className="space-y-0.5">
                      {blacklistEvents.slice(0, 5).map((e) => (
                        <li key={`${e.timestamp}-${e.address}`} className="text-xs text-muted-foreground">
                          {e.stablecoin} on {e.chainName} · {e.eventType}
                          {e.amountUsdAtEvent != null ? (
                            <span> ({formatCurrency(e.amountUsdAtEvent)})</span>
                          ) : e.amountNative != null ? (
                            <span> ({e.amountNative.toLocaleString(undefined, { maximumFractionDigits: 4 })} native)</span>
                          ) : null}
                          <span className="ml-1">{formatAddress(e.address)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="text-xs text-muted-foreground mt-1">
                      Showing latest {Math.min(5, blacklistEvents.length)} of{" "}
                      {blacklistSummary?.totalEvents ?? "unknown total"} events
                    </p>
                  </SnapshotCard>
                </div>
              )}

              {inputData.safetyScores && (
                <SnapshotCard
                  title="Safety Scores"
                  icon={<Shield className="h-4 w-4" aria-hidden="true" />}
                >
                  {inputData.safetyScores.model === "v9" ? (
                    <>
                      {inputData.safetyScores.mentionedCoins.length > 0 && (
                        <ul className="space-y-1">
                          {inputData.safetyScores.mentionedCoins.map((coin, index, coins) => {
                            const partial = describePartialEvidence(coin);
                            const coinId = readOptionalStablecoinId(coin as Record<string, unknown>);
                            return (
                              // Symbols are not unique (several USDA coins), so the row keys by position.
                              <li key={`${coin.symbol}-${index}`} className="text-xs text-foreground/90">
                                <CoinLabel id={coinId} symbol={coin.symbol} className="font-medium" />
                                {coins.filter((other) => other.symbol === coin.symbol).length > 1 && typeof coin.name === "string" ? (
                                  <span className="text-muted-foreground"> ({coin.name})</span>
                                ) : null}
                                :{" "}
                                <span className="font-medium">{coin.grade === null ? "Pipeline gap" : coin.grade}</span>{" "}
                                <span className="text-muted-foreground">
                                  ({formatDigestScore(coin.score)}; <Term slug="backing">backing</Term> {formatDigestScore(coin.pillars.backing.score)},{" "}
                                  <Term slug="exit">exit</Term> {formatDigestScore(coin.pillars.exit.score)}, <Term slug="economicControl">control</Term> {formatDigestScore(coin.pillars.control.score)})
                                </span>
                                {partial ? (
                                  <span className="block text-muted-foreground" title={partial.summary}>
                                    {partial.gaps.map(formatPartialEvidenceGap).join(" · ")}
                                  </span>
                                ) : null}
                                {coin.bindingCap && (
                                  <span className="block text-muted-foreground">
                                    {humanizeSafetyScoreV9Value(coin.bindingCap.kind)} cap at {coin.bindingCap.limit}: {coin.bindingCap.reason}
                                  </span>
                                )}
                                {coin.reasonCodes.length > 0 && (
                                  <span className="block text-muted-foreground">
                                    {coin.reasonCodes.map(formatV9ReasonCodeLabel).join(" · ")}
                                  </span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      <p className="text-xs text-muted-foreground">
                        V{inputData.safetyScores.provenance.methodologyVersion.replace(/^v/i, "").split(".")[0]} distribution:{" "}
                        {Object.entries(inputData.safetyScores.gradeDistribution)
                          .map(([grade, count]) => `${grade} ${count}`)
                          .join(", ")}
                      </p>
                    </>
                  ) : (
                    <>
                      {inputData.safetyScores.mentionedCoins.length > 0 && (
                        <ul className="space-y-0.5">
                          {inputData.safetyScores.mentionedCoins.map((coin, index) => {
                            const coinId = readOptionalStablecoinId(coin as Record<string, unknown>);
                            return (
                              <li key={`${coin.symbol}-${index}`} className="text-xs text-foreground/90">
                                <CoinLabel id={coinId} symbol={coin.symbol} className="font-medium" />:{" "}
                                <span className="font-medium">{coin.grade ?? "n/a"}</span>{" "}
                                <span className="text-muted-foreground">
                                  ({formatDigestScore(coin.score)}
                                  {coin.peg != null && `, peg ${formatDigestScore(coin.peg)}`}
                                  {coin.liq != null && `, liquidity ${formatDigestScore(coin.liq)}`})
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      <p className="text-xs text-muted-foreground">
                        Median {inputData.safetyScores.medianGrade},{" "}
                        {inputData.safetyScores.aboveBCount} above B,{" "}
                        {inputData.safetyScores.fCount} rated F
                      </p>
                    </>
                  )}
                </SnapshotCard>
              )}

              {gradeTransitions.length > 0 && (
                <SnapshotCard title="Grade Transitions" icon={<Shield className="h-4 w-4" aria-hidden="true" />}>
                  <ul className="space-y-0.5">
                    {gradeTransitions.map((transition, index) => {
                      const rec = transition as Record<string, unknown>;
                      const symbol = typeof rec.symbol === "string" ? rec.symbol : "";
                      const fromGrade = typeof rec.fromGrade === "string" ? rec.fromGrade : "?";
                      const toGrade = typeof rec.toGrade === "string" ? rec.toGrade : "?";
                      const mcapUsd = typeof rec.mcapUsd === "number" ? rec.mcapUsd : null;
                      const coinId = readOptionalStablecoinId(rec);
                      if (!symbol) return null;
                      return (
                        <li key={`${symbol}-${index}`} className="text-xs text-foreground/90">
                          <CoinLabel id={coinId} symbol={symbol} className="font-medium" />:{" "}
                          <span className="font-mono">{fromGrade} → {toGrade}</span>
                          {mcapUsd != null && (
                            <span className="text-muted-foreground"> ({formatCurrency(mcapUsd)})</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </SnapshotCard>
              )}

              {investmentYieldAnomalies.length > 0 && (
                <SnapshotCard title="Yield Anomalies" icon={<TrendingUp className="h-4 w-4" aria-hidden="true" />}>
                  {investmentYieldAnomalies.map((y, index) => {
                    const coinId = readOptionalStablecoinId(y as Record<string, unknown>);
                    return (
                      <div key={`${y.symbol}-${index}`} className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                        <CoinLabel id={coinId} symbol={y.symbol} className="font-mono font-medium" />
                        <span className="text-muted-foreground">
                          {y.currentApy.toFixed(2)}% APY ({y.apy7d != null ? `7d: ${y.apy7d.toFixed(2)}%, ` : ""}30d: {y.apy30d.toFixed(2)}%)
                        </span>
                        <span className="text-xs text-amber-600 dark:text-amber-400">
                          {y.warnings.map(formatYieldWarningSignal).join(" · ")}
                        </span>
                      </div>
                    );
                  })}
                </SnapshotCard>
              )}

              {inputData.liquidityShifts && inputData.liquidityShifts.length > 0 && (
                <SnapshotCard title="DEX Liquidity Shifts" icon={<BarChart3 className="h-4 w-4" aria-hidden="true" />}>
                  {inputData.liquidityShifts.map((l, index) => {
                    const coinId = readOptionalStablecoinId(l as Record<string, unknown>);
                    return (
                      <div key={`${l.symbol}-${index}`} className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                        <CoinLabel id={coinId} symbol={l.symbol} className="font-mono font-medium" />
                        <span className={getNetColor(l.scoreDelta)}>
                          {l.previousScore} → {l.currentScore} ({l.scoreDelta > 0 ? "+" : ""}{l.scoreDelta})
                        </span>
                        <span className="text-xs text-muted-foreground">
                          TVL {formatCurrency(l.currentTvl)}
                        </span>
                      </div>
                    );
                  })}
                </SnapshotCard>
              )}

              {redemptionBackstops.length > 0 && (
                <SnapshotCard title="Redemption Backstops" icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />}>
                  <ul className="space-y-1">
                    {redemptionBackstops.map((backstop) => (
                      <li key={backstop.stablecoinId} className="text-xs text-foreground/90">
                        <CoinLabel id={backstop.stablecoinId} symbol={backstop.symbol} className="font-medium" />
                        {backstop.effectiveExitScore != null && (
                          <span className="ml-1 font-mono text-muted-foreground">
                            exit {formatDigestScore(backstop.effectiveExitScore)}
                          </span>
                        )}
                        {backstop.immediateCapacityUsd != null && (
                          <span className="text-muted-foreground">
                            {" · "}immediate {formatCurrency(backstop.immediateCapacityUsd)}
                          </span>
                        )}
                        {backstop.slippage1mBps != null && (
                          <span className="text-muted-foreground">
                            {" · "}$1M slip {backstop.slippage1mBps} bps
                          </span>
                        )}
                        {backstop.queueEnabled && (
                          <span className="text-muted-foreground"> · queued</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </SnapshotCard>
              )}

              {inputData.supplyVelocity && inputData.supplyVelocity.length > 0 && (
                <SnapshotCard
                  title="Supply Velocity"
                  icon={<ArrowDownUp className="h-4 w-4" aria-hidden="true" />}
                >
                  <ul className="space-y-0.5">
                    {inputData.supplyVelocity.map((v) => {
                      const coinId = readOptionalStablecoinId(v as Record<string, unknown>);
                      return (
                        <li key={v.coin} className="text-xs text-foreground/90">
                          <CoinLabel id={coinId} symbol={v.coin} className="font-medium" />:{" "}
                          <span className={getNetColor(v.change1d)}>
                            {v.change1d >= 0 ? "+" : ""}{formatCurrency(v.change1d)}/1d
                          </span>{" "}
                          <span className="text-muted-foreground">
                            vs {v.change7d >= 0 ? "+" : ""}{formatCurrency(v.change7d)}/7d
                          </span>{" "}
                          <span className="text-muted-foreground italic">{v.signal}</span>
                        </li>
                      );
                    })}
                  </ul>
                </SnapshotCard>
              )}

              {chainRotation.length > 0 && (
                <SnapshotCard title="Chain Supply Rotation (7d)" icon={<Layers className="h-4 w-4" aria-hidden="true" />}>
                  <ul className="space-y-1">
                    {chainRotation.slice(0, 5).map((chain) => (
                      <li key={chain.chainId} className="text-xs text-foreground/90">
                        <span className="font-medium">{chain.chainId}</span>:{" "}
                        <span className={getNetColor(chain.change7dUsd)}>
                          {chain.change7dUsd >= 0 ? "+" : ""}{formatCurrency(chain.change7dUsd)}
                        </span>
                        {chain.change7dPct != null && (
                          <span className="text-muted-foreground">
                            {" "}({chain.change7dPct >= 0 ? "+" : ""}{chain.change7dPct.toFixed(1)}%)
                          </span>
                        )}
                        {chain.topMovers && chain.topMovers.length > 0 && (
                          <span className="text-muted-foreground">
                            {" · "}
                            {chain.topMovers.slice(0, 2).map((mover, idx) => (
                              <span key={`${chain.chainId}-${mover.symbol}-${idx}`}>
                                {idx > 0 && ", "}
                                <CoinLabel id={mover.stablecoinId} symbol={mover.symbol} />
                              </span>
                            ))}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </SnapshotCard>
              )}

              {inputData.resolvedDepegs && inputData.resolvedDepegs.length > 0 && (
                <SnapshotCard
                  title="Resolved Depegs"
                  icon={<CheckCircle className="h-4 w-4" aria-hidden="true" />}
                >
                  <ul className="space-y-0.5">
                    {inputData.resolvedDepegs.map((r) => {
                      const coinId = readOptionalStablecoinId(r as Record<string, unknown>);
                      return (
                        <li key={`${r.symbol}-${r.peakBps}`} className="text-xs text-foreground/90">
                          <CoinLabel id={coinId} symbol={r.symbol} className="font-medium" />{" "}
                          recovered from {r.peakBps.toLocaleString("en-US")} bps after {r.durationHours}h{" "}
                          <span className="text-muted-foreground">
                            ({formatCurrency(r.mcapUsd)} mcap)
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </SnapshotCard>
              )}
            </div>
          </div>
        </DisclosurePanel>
      )}
    </section>
  );
}
