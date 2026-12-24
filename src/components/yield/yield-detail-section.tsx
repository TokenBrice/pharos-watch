"use client";

import { useMemo, type ReactNode } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, ChevronDown, Info } from "lucide-react";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { StaleDataBanner } from "@/components/stale-data-banner";
import { MODULE_FOLD_RHYTHM_CLASS, ModuleDisclosure } from "@/components/stablecoin-detail/module-disclosure";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { StablecoinModuleTitle } from "@/components/stablecoin-detail/module-title";
import {
  DETAIL_MODULE_BODY_CLASS,
  DETAIL_MODULE_HEADER_CLASS,
  DETAIL_MODULE_SHELL_CLASS,
  DETAIL_MODULE_TITLE_CLASS,
} from "@/components/stablecoin-detail/section-title-class";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";
import { buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { useYieldHistory } from "@/hooks/api-hooks";
import { getYieldWorkbenchLink } from "@/lib/yield-workbench-link";
import { YieldSourceIdentity } from "@/components/yield/yield-row-metrics";
import { YieldFreshnessLabel } from "@/components/yield/yield-freshness-label";
import { resolveYieldScoreQualification } from "@/lib/yield-constants";
import { YIELD_SOURCE_CONFIDENCE_STYLES } from "@/lib/yield-source-risk";
import { formatYieldWarningSignal, formatYieldWarningSignalDescription } from "@/lib/yield-constants";
import {
  YIELD_RANK_CHANGE_DRIVER_LABELS,
  YIELD_SOURCE_CONFIDENCE_DEFINITIONS,
} from "@/lib/yield-source-risk";
import { DIRECTION_TONE_CLASSES } from "@shared/lib/classification";
import { formatPercent } from "@shared/lib/format";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { YieldRankChangeAttribution } from "@shared/types/yield-evidence-schemas";
import { MethodologyLabel } from "@/components/methodology-hint";
import { EvidenceFooter } from "@/components/stablecoin-detail/evidence-footer";
import { FrozenDataNote } from "@/components/stablecoin-detail/frozen-data-note";
import { useYieldDetailSectionModel } from "@/components/yield/yield-detail-section-model";
import { YieldHistoryChart } from "@/components/yield/yield-history-chart";
import { YieldDetailSectionAltSources } from "@/components/yield/yield-detail-section-alt-sources";
import { PysBreakdown } from "@/components/yield/pys-breakdown";
import { YieldSourceRiskCard } from "@/components/yield/yield-source-risk-card";
import { YieldDecisionLedgerCard } from "@/components/yield/yield-decision-ledger-card";
import { classifyApyChange } from "@/lib/yield-change-attribution";
import {
  formatSignedPysDelta, formatYieldBenchmarkSpread, formatYieldBenchmarkSpreadChip,
  formatYieldDriverContext,
  YIELD_SOURCE_FACT_LABELS, YIELD_CALCULATION_MODE_LABELS, YIELD_SCORE_QUALIFICATION_LABELS, isIssuerOwnYieldVenue,
} from "@/lib/yield-presentation";

/**
 * Inline facts separated by a dot that never ends or starts a wrapped line:
 * each later item draws its dot in the gap before it, and the row clips the
 * dot of whichever item opens a line (padding keeps focus rings unclipped).
 */
const DOT_SEPARATED_ROW_CLASS =
  "-mx-1 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 overflow-x-clip px-1 [&>*+*]:relative [&>*+*]:before:absolute [&>*+*]:before:-left-2.5 [&>*+*]:before:text-muted-foreground/60 [&>*+*]:before:content-['·']";
/** One label row and one numeric style across the three stat tiles, so their figures share a baseline. */
const STAT_LABEL_CLASS = "pharos-label flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1";
const STAT_VALUE_CLASS = "font-mono text-xl leading-7 tabular-nums text-foreground";

interface YieldDetailSectionProps {
  stablecoinId: string;
}

function YieldDetailSectionFrame({ headerEnd, children }: { headerEnd?: ReactNode; children: ReactNode }) {
  return (
    <TooltipProvider>
      <section aria-labelledby="yield-intelligence-heading">
        <Card className={DETAIL_MODULE_SHELL_CLASS}>
          <CardHeader className={DETAIL_MODULE_HEADER_CLASS}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <StablecoinModuleTitle id="yield-intelligence-heading" className={DETAIL_MODULE_TITLE_CLASS}>
                  <MethodologyLabel topic="pys">Yield Intelligence</MethodologyLabel>
                </StablecoinModuleTitle>
              </div>
              {headerEnd}
            </div>
          </CardHeader>
          <CardContent className={cn(DETAIL_MODULE_BODY_CLASS, "space-y-4", MODULE_FOLD_RHYTHM_CLASS)}>{children}</CardContent>
        </Card>
      </section>
    </TooltipProvider>
  );
}

export default function YieldDetailSection({ stablecoinId }: YieldDetailSectionProps) {
  const view = useYieldDetailSectionModel(stablecoinId);
  // 640px matches the sm breakpoint; server snapshot renders the chart so
  // desktop-first crawls keep it, phones fold it after hydration. Called
  // before the status early-returns to keep hook order stable.
  const isMobileViewport = useIsMobile(640, false);
  const historyQuery = useYieldHistory(stablecoinId, { days: 30, mode: "best" });
  const rankingForAttribution = view.status === "ready" ? view.ranking : null;
  const attribution = useMemo(
    () =>
      rankingForAttribution && historyQuery.data
        ? classifyApyChange({
            history: historyQuery.data.history,
            decisionLedger: rankingForAttribution.decisionLedger ?? null,
            yieldStability: rankingForAttribution.yieldStability ?? null,
          })
        : null,
    [historyQuery.data, rankingForAttribution],
  );

  if (view.status === "hidden") {
    return null;
  }

  if (view.status === "loading") {
    return (
      <YieldDetailSectionFrame>
        <Skeleton className="h-[300px] rounded-xl" />
        <Skeleton className="h-9 w-48" />
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="rounded-xl border border-border/60 bg-muted/20 p-3">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="mt-3 h-8 w-24" />
            </div>
          ))}
        </div>
      </YieldDetailSectionFrame>
    );
  }

  if (view.status === "frozen") {
    return (
      <YieldDetailSectionFrame>
        {view.frozenAt ? <FrozenDataNote frozenAt={view.frozenAt} /> : null}
      </YieldDetailSectionFrame>
    );
  }

  if (view.status === "unavailable") {
    return (
      <YieldDetailSectionFrame>
        {view.shouldHaveYieldData ? (
          <div className="rounded-xl border border-border/60 bg-muted/20 p-4 text-sm text-muted-foreground">
            Yield tracking is expected for this stablecoin, but the latest ranking snapshot is not available yet.
          </div>
        ) : null}
      </YieldDetailSectionFrame>
    );
  }

  if (view.status === "error") {
    return (
      <YieldDetailSectionFrame>
        <QueryErrorNotice error={view.error} hasData={false} />
      </YieldDetailSectionFrame>
    );
  }

  const { ranking } = view;
  const totalSourceCount = 1 + ranking.altSources.length;
  const workbenchLink = getYieldWorkbenchLink(stablecoinId);
  const hasWorkbench = workbenchLink.isWorkbench;
  const qualification = resolveYieldScoreQualification(ranking);
  const qualificationLabel = view.isTokenizedFund && qualification === "NR"
    ? "Not graded"
    : YIELD_SCORE_QUALIFICATION_LABELS[qualification as keyof typeof YIELD_SCORE_QUALIFICATION_LABELS];
  const isExternal = ranking.sourceRole === "external-opportunity";
  const issuerVenue = isExternal && isIssuerOwnYieldVenue(ranking);
  const rolePrefix = ranking.sourceRole === "canonical-holder"
    ? YIELD_SOURCE_FACT_LABELS.holder
    : isExternal
      ? issuerVenue ? YIELD_SOURCE_FACT_LABELS.issuerOptIn : YIELD_SOURCE_FACT_LABELS.external
      : ranking.sourceRole === "fallback-proxy" && qualification === "estimated"
        ? YIELD_SOURCE_FACT_LABELS.estimated : null;
  // The role, not the yield-type abbreviation, is what a reader needs first:
  // whether holding the coin earns this rate at all. A category: neutral.
  const headerEnd = (
    <span className={cn("rounded-full border px-2 py-0.5 text-xs font-medium", SEVERITY_TONE_CLASS.neutral.pill)}>
      {rolePrefix ?? view.yieldTypeLabel}
    </span>
  );
  const confidence = ranking.provenance?.confidenceTier;
  const freshness = view.sourceExplorer.selectedSource.freshness;
  const chainKey = ranking.sourceRisk?.venueChain;
  const chain = chainKey ? CHAIN_META[chainKey.toLowerCase()]?.name ?? chainKey : null;
  const deployment = ranking.sourceRisk?.deploymentPlace;
  const calculationMode = ranking.provenance?.calculationMode;
  const excessYield = view.benchmarkRate == null ? null : ranking.excessYield;
  // An unmeasured stability is no tile at all, never a dash.
  const hasStability = ranking.yieldStability != null;
  // An excess that prints as ±0.00% (|excess| below half of the last displayed
  // 0.01% digit) is a hurdle match, not a miss; the hurdle label is
  // schema-optional and needs a spoken default (E20).
  const excessWithinDisplayPrecision = excessYield != null && Math.abs(excessYield) < 0.005;
  const benchmarkHurdleLabel = view.ranking.benchmarkLabel ?? "benchmark";
  const publishedBenchmarkRate = view.ranking.benchmarkRate ?? null;
  // Verdict first, from published figures: the 30-day APY and its spread over
  // the benchmark hurdle. Prose spells the spread unit out; chips keep "pp".
  const apyClause = view.ranking.apy30d != null ? `${formatPercent(view.ranking.apy30d)} APY over 30 days` : null;
  const spreadClause = excessYield != null
    ? formatYieldBenchmarkSpread(excessYield, benchmarkHurdleLabel, publishedBenchmarkRate).replace(" pp ", " percentage points ")
    : null;
  const verdict = apyClause
    ? `${rolePrefix && !isExternal ? `${rolePrefix}: ` : ""}${apyClause}${spreadClause ? `, ${spreadClause}` : ""}.`
    : "APY trend against the current benchmark hurdle rate and peer median.";
  const historyChart = (
    <YieldHistoryChart
      stablecoinId={stablecoinId}
      defaultDays={30}
      benchmarkRate={view.benchmarkRate}
      benchmarkLabel={view.benchmarkLabel}
      benchmarkIsFallback={view.benchmarkIsFallback}
      medianApy={view.medianApy}
      availableSources={view.historySources}
      hideSourceSelector={view.historySources.length > 1}
      externalSourceKeys={view.externalSourceKeys}
    />
  );

  return (
    <YieldDetailSectionFrame headerEnd={headerEnd}>
      <QueryErrorNotice error={view.refreshError} hasData />
      <StaleDataBanner
        queries={[{
          preset: "yieldRankings",
          dataUpdatedAt: view.dataUpdatedAt,
          error: view.refreshError,
          hasData: true,
          meta: view.apiMeta,
        }]}
      />
      <div className="space-y-3">
        {/* An external opportunity is a deposit somewhere else, not the coin's
            own yield: say so before any figure, in words, not only a chip. */}
        {isExternal ? (
          <p className="flex items-start gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              <span className="font-medium text-foreground">Not yield from simply holding {ranking.symbol}.</span>{" "}
              {issuerVenue
                ? `This rate requires opting in: depositing ${ranking.symbol} in ${view.sourceExplorer.selectedSource.displayLabel}, part of the issuer's own protocol.`
                : `This rate requires depositing ${ranking.symbol} with the third-party venue below.`}
            </span>
          </p>
        ) : null}
        <p className="text-sm text-foreground">{verdict}</p>
        <div className={cn(DOT_SEPARATED_ROW_CLASS, "text-xs text-muted-foreground")}>
          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span>Source</span>
            <YieldSourceIdentity
              displayLabel={view.sourceExplorer.selectedSource.displayLabel}
              url={view.sourceExplorer.selectedSource.url}
              confidenceStyle={confidence ? YIELD_SOURCE_CONFIDENCE_STYLES[confidence] : null}
              confidenceLabel={confidence ? YIELD_SOURCE_CONFIDENCE_DEFINITIONS[confidence].label : null}
              sourceChanged={view.sourceExplorer.sourceSwitch.changed}
            />
          </span>
          {chain ? <span>{chain}</span> : null}
          {deployment && deployment !== "price-derived" && deployment !== "rate-derived" ? (
            <span>{deployment.replaceAll("-", " ")}</span>
          ) : null}
          <span>via {view.dataSourceMeta.label}</span>
          {freshness ? <span><YieldFreshnessLabel freshness={freshness} /></span> : null}
          {calculationMode === "price-return" ? <span>{YIELD_SOURCE_FACT_LABELS.priceReturn}</span>
            : ranking.sourceRole === "fallback-proxy" && calculationMode
              ? <span>{YIELD_CALCULATION_MODE_LABELS[calculationMode]}</span> : null}
        </div>

      {view.warningSignals.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {view.warningSignals.map((signal) => (
              <span
                key={signal}
                className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium", SEVERITY_TONE_CLASS.caution.pill)}
              >
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                {formatYieldWarningSignal(signal)}
              </span>
            ))}
          </div>
          <ModuleDisclosure label="What these warnings mean" count={view.warningSignals.length}>
            <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-muted-foreground">
              {view.warningSignals.map((signal) => (
                <li key={signal}>
                  <span className="font-medium text-foreground">{formatYieldWarningSignal(signal)}:</span>{" "}
                  {formatYieldWarningSignalDescription(signal)}
                </li>
              ))}
            </ul>
          </ModuleDisclosure>
        </div>
      ) : null}

      {/* One stat strip, not three tall cards: label, figure, one qualifier. */}
      <dl className={cn("rounded-xl border border-border/60", hasStability ? "grid grid-cols-2 sm:grid-cols-3" : "grid sm:grid-cols-2")}>
        <div className={cn("min-w-0 px-4 py-3", hasStability ? "border-r border-border/60" : "border-b border-border/60 sm:border-b-0 sm:border-r")}>
          <dt className={STAT_LABEL_CLASS}>30-day APY</dt>
          <dd className="mt-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className={STAT_VALUE_CLASS}>
                {formatPercent(view.ranking.apy30d)}
              </span>
              {excessYield !== null ? (
                // One text run, not a flex row: a wrapped "vs benchmark" returns to
                // the left edge instead of hanging under the figure after the arrow.
                <span
                  aria-label={formatYieldBenchmarkSpread(excessYield, benchmarkHurdleLabel, publishedBenchmarkRate)}
                  title="Spread over the benchmark, in percentage points"
                  className={cn(
                    "font-mono text-2xs tabular-nums",
                    excessWithinDisplayPrecision
                      ? "text-muted-foreground"
                      : excessYield > 0 ? DIRECTION_TONE_CLASSES.up : DIRECTION_TONE_CLASSES.down,
                  )}
                >
                  {excessWithinDisplayPrecision ? null : (
                    <span aria-hidden="true">{excessYield >= 0 ? "▲\u00a0" : "▼\u00a0"}</span>
                  )}
                  {/* Breaks only between "+3.55 pp" and "vs benchmark" in a narrow cell. */}
                  {formatYieldBenchmarkSpreadChip(excessYield).replace(" pp", "\u00a0pp").replace("vs ", "vs\u00a0")}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              Current {formatPercent(view.ranking.currentApy)}
              {view.benchmarkSubtitle ? ` · ${view.benchmarkSubtitle}` : ""}
            </p>
          </dd>
        </div>
        {/* Phones: APY and Stability share the first row; the score's
            breakdown control needs the full width below them. */}
        <div className={cn("min-w-0 px-4 py-3", hasStability && "order-last col-span-2 border-t border-border/60 sm:order-none sm:col-span-1 sm:border-r sm:border-t-0")}>
          {/* The qualifier sits with the label so the score shares the other figures' baseline. */}
          <dt className={STAT_LABEL_CLASS}>
            <MethodologyLabel topic="pys">Pharos Yield Score</MethodologyLabel>
            {qualificationLabel ? <span className="rounded-full border px-2 py-0.5 text-3xs font-normal text-muted-foreground">{qualificationLabel}</span> : null}
          </dt>
          <dd className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <PysBreakdown
              mode="inline"
              score={view.ranking.pharosYieldScore}
              pysNullReason={ranking.pysNullReason}
              toneClass={view.pysColor}
              apy30d={view.ranking.apy30d}
              effectiveYield={view.pysBreakdown.effectiveYield}
              benchmarkAdjustment={view.pysBreakdown.benchmarkAdjustment}
              benchmarkSpread={view.pysBreakdown.benchmarkSpread}
              hurdleRebase={view.pysBreakdown.hurdleRebase}
              benchmarkLabel={view.ranking.benchmarkLabel}
              benchmarkSelectionMode={view.ranking.benchmarkSelectionMode}
              sourceRiskPenalty={view.pysBreakdown.sourceRiskPenalty}
              adjustedRiskPenalty={view.pysBreakdown.adjustedRiskPenalty}
              sustainabilityMult={view.pysBreakdown.sustainabilityMult}
              grade={view.ranking.safetyGrade}
              safetyScore={view.ranking.safetyScore}
              tokenizedFund={view.isTokenizedFund}
              sourceRiskDrivers={view.sourceRiskDrivers}
              scalingFactor={view.pysBreakdown.scalingFactor}
            />
            {view.isTokenizedFund ? (
              <p className="w-full text-2xs text-muted-foreground">Not graded · tokenized fund</p>
            ) : view.ranking.provenance?.usedDefaultSafety ? (
              <p className="w-full text-2xs text-state-warn-bright">Default safety inputs</p>
            ) : null}
          </dd>
        </div>
        {hasStability ? (
          <div className="min-w-0 px-4 py-3">
            <dt className={STAT_LABEL_CLASS}>
              <MethodologyLabel topic="yieldStability">Stability</MethodologyLabel>
            </dt>
            <dd className={cn("mt-1", STAT_VALUE_CLASS)}>{view.stabilityValue}</dd>
          </div>
        ) : null}
      </dl>

        {/* The chart folds behind a disclosure on phones (owner feedback: it
            dominated the mobile module while rarely being the key read). */}
        {isMobileViewport ? (
          <ModuleDisclosure label="APY trend" deferredChildren={<div className="mt-2">{historyChart}</div>}>
            <></>
          </ModuleDisclosure>
        ) : historyChart}
      </div>


      {/* ── Detail layer: diagnostics fold behind the standard disclosure —
             active warnings, the chart, and the three stat tiles stay above ── */}
      <ModuleDisclosure label="Yield diagnostics">
      <div className="mt-3 space-y-4">
      {attribution ? <p className="text-sm text-muted-foreground">{attribution.headline}</p> : null}

      <YieldRankMovementCard attribution={ranking.rankChangeAttribution} />

      <YieldSourceRiskCard
        sourceLabel={view.sourceExplorer.selectedSource.displayLabel}
        sourceRisk={view.sourceExplorer.selectedSource.sourceRisk}
        sourceTvlUsd={view.sourceExplorer.selectedSource.sourceTvlUsd}
        sourceTvlBasis={view.sourceExplorer.selectedSource.sourceTvlBasis}
        sourceDepthLens={view.sourceExplorer.selectedSource.depthLens}
        yieldType={view.sourceExplorer.selectedSource.yieldType}
        sourceRole={view.sourceExplorer.selectedSource.sourceRole}
        sourceRiskDrivers={view.sourceExplorer.selectedSource.sourceRiskDrivers}
        sourceChanged={view.sourceExplorer.sourceSwitch.changed}
        confidenceTier={view.sourceExplorer.selectedSource.confidenceTier}
        freshness={view.sourceExplorer.selectedSource.freshness}
        sourceFreshness={ranking.provenance?.sourceFreshness}
        warningSignals={ranking.warningSignals}
        compact
      />

      <YieldDecisionLedgerCard ledger={ranking.decisionLedger} />
      {view.historySources.length > 1 ? (
        <button type="button" onClick={view.showChosenSource}
          className="pharos-focus-ring rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
          Show chosen source history
        </button>
      ) : null}


      {view.sourceExplorer.retainedAlternates.length > 0 ? (
        <YieldDetailSectionAltSources
          altSources={view.sourceExplorer.retainedAlternates}
          bestApy={view.ranking.apy30d}
          bestSourceKey={view.sourceExplorer.selectedSource.sourceKey}
          totalSourceCount={totalSourceCount}
          onSelectSource={(sourceKey) => {
            view.toggleSource(sourceKey);
            document.getElementById("yield")?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
          selectedSourceKeys={view.selectedSourceKeys}
          showAll={view.showAllSources}
          onShowAll={() => view.setShowAllSources(true)}
        />
      ) : null}
      </div>
      </ModuleDisclosure>

      {hasWorkbench ? <nav
        aria-label="More yield analysis"
        className={cn(DOT_SEPARATED_ROW_CLASS, "text-xs text-muted-foreground")}
      >
        <span className="pharos-label">More on yield</span>
        <Link
          href={buildYieldWorkbenchUrl(stablecoinId, "", "#warning-signals")}
          className="pharos-focus-ring rounded-sm underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          Warning timeline
        </Link>
        <Link
          href={buildYieldWorkbenchUrl(stablecoinId, "", "#source-switches")}
          className="pharos-focus-ring rounded-sm underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          Source switches
        </Link>
        <Link
          href={buildYieldWorkbenchUrl(stablecoinId, "", "#source-comparison")}
          className="pharos-focus-ring rounded-sm underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          Source comparison
        </Link>
      </nav> : null}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border/50 pt-3 text-xs text-muted-foreground">
        {hasWorkbench ? <Link
          href={workbenchLink.href}
          className="pharos-focus-ring inline-flex items-center gap-1 rounded-sm font-medium underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          {workbenchLink.label}
          <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
        </Link> : null}
        <EvidenceFooter topic="pys" className="border-t-0 pt-0" />
      </div>
    </YieldDetailSectionFrame>
  );
}


function formatSignedRankDelta(delta: number): string {
  if (delta === 0) return "0";
  // Backend contract: previousRank - liveRank. Positive means rank improved.
  return delta > 0 ? `+${delta}` : `-${Math.abs(delta)}`;
}

const DRIVER_CONTRIBUTION_TO_DRIVER_KEY: Record<
  keyof NonNullable<YieldRankChangeAttribution["driverContributions"]>,
  keyof typeof YIELD_RANK_CHANGE_DRIVER_LABELS
> = {
  apy: "apy",
  benchmark: "benchmark",
  stablecoinSafety: "stablecoin-safety",
  sourceRisk: "source-risk",
  sourceSwitch: "source-switch",
  freshness: "freshness",
  volatility: "volatility",
  tvlDepth: "tvl-depth",
};

export function YieldRankMovementCard({ attribution }: { attribution: YieldRankChangeAttribution | null | undefined }) {
  const rankDelta = attribution?.rankDelta ?? null;
  const pysDelta = attribution?.pysDelta ?? null;
  const previousRank = attribution?.previousRank ?? null;
  const primaryDriver = attribution?.primaryDriver ?? null;
  const driverContributions = attribution?.driverContributions ?? null;

  // Undefined attribution covers both missing comparisons and expired assessments.
  const allZero = (rankDelta === null || rankDelta === 0) && (pysDelta === null || Math.abs(pysDelta) < 0.005);
  if (attribution === undefined) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/20 px-4 py-3">
        <p className="pharos-label">
          Movement vs last publication
        </p>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Current movement unavailable
        </p>
      </div>
    );
  }
  if (allZero) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/20 px-4 py-3">
        <p className="pharos-label">
          Movement vs last publication
        </p>
        <p className="mt-1.5 text-sm text-muted-foreground">Stable: no movement since last publication.</p>
      </div>
    );
  }
  const arrow = rankDelta == null ? "■" : rankDelta > 0 ? "▲" : rankDelta < 0 ? "▼" : "■";
  const rankColor =
    rankDelta != null && rankDelta > 0
      ? DIRECTION_TONE_CLASSES.up
      : rankDelta != null && rankDelta < 0
        ? DIRECTION_TONE_CLASSES.down
        : "text-muted-foreground";

  const driverLabel = primaryDriver != null ? (YIELD_RANK_CHANGE_DRIVER_LABELS[primaryDriver]?.short ?? null) : null;

  // Different units are never ranked against each other. Primary first, then
  // the stable presentation order, with explicit heuristic context.
  const topDrivers = driverContributions
    ? (Object.keys(DRIVER_CONTRIBUTION_TO_DRIVER_KEY) as Array<keyof typeof driverContributions>)
        .filter((key) => driverContributions[key] != null && driverContributions[key] !== 0)
        .sort((a, b) => Number(DRIVER_CONTRIBUTION_TO_DRIVER_KEY[b] === primaryDriver)
          - Number(DRIVER_CONTRIBUTION_TO_DRIVER_KEY[a] === primaryDriver))
        .map((key) => [key, driverContributions[key]] as const)
    : [];

  return (
    <div className="rounded-xl border border-border/60 bg-muted/20 px-4 py-3">
      <p className="pharos-label">
        Movement vs last publication
      </p>
      <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          className={cn("font-mono text-2xl tabular-nums", rankColor)}
          aria-label={
            rankDelta != null
              ? rankDelta > 0
                ? `Rank improved by ${Math.abs(rankDelta)} places`
                : rankDelta < 0
                  ? `Rank fell by ${Math.abs(rankDelta)} places`
                  : "Rank unchanged"
              : "Rank delta unavailable"
          }
        >
          {arrow} {rankDelta != null ? `${formatSignedRankDelta(rankDelta)} places` : "—"}
        </span>
        {pysDelta != null ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {formatSignedPysDelta(pysDelta)}
            {driverLabel ? ` (${driverLabel})` : ""}
          </span>
        ) : null}
      </div>
      {previousRank != null ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Previous rank <span className="font-mono tabular-nums text-foreground">#{previousRank}</span>
          {rankDelta != null ? (
            <>
              {" "}
              → current rank <span className="font-mono tabular-nums text-foreground">#{previousRank - rankDelta}</span>
            </>
          ) : null}
          .
        </p>
      ) : null}
      {topDrivers.length > 0 ? (
        <details className="group/drivers mt-2 text-xs text-muted-foreground">
          <summary className="pharos-focus-ring inline-flex min-h-6 cursor-pointer list-none select-none items-center gap-1.5 rounded-sm underline-offset-4 hover:text-foreground hover:underline [&::-webkit-details-marker]:hidden">
            <span>{YIELD_SOURCE_FACT_LABELS.heuristicDrivers}</span>
            <ChevronDown
              aria-hidden="true"
              className="h-3 w-3 shrink-0 transition-transform motion-reduce:transition-none group-open/drivers:rotate-180"
            />
          </summary>
          <ul className="mt-1.5 space-y-0.5">
            {topDrivers.map(([key, value]) => {
              const driverKey = DRIVER_CONTRIBUTION_TO_DRIVER_KEY[key];
              const label = driverKey ? YIELD_RANK_CHANGE_DRIVER_LABELS[driverKey] : null;
              if (!label || value == null) return null;
              return (
                <li key={key}>
                  <span className="text-foreground">{label.short}</span>:{" "}
                  <span className="font-mono tabular-nums text-foreground">{formatYieldDriverContext(key, value)}</span>{" "}
                  <span className="text-muted-foreground/80">· {label.long}</span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
