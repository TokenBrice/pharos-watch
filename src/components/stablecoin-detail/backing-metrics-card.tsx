"use client";

import type { ReactNode } from "react";
import { CircleDashed, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { EvidenceFooter, FooterStamp } from "@/components/stablecoin-detail/evidence-footer";
import { EvidenceModule } from "@/components/stablecoin-detail/evidence-module";
import { resolveFactValueStyle } from "@/components/stablecoin-detail/fact-grid";
import { RailMetricCard, type RailMetricSubMetric } from "@/components/stablecoin-detail/rail-card";
import { SECTION_SCROLL_MT } from "@/components/stablecoin-detail/section-title-class";
import { SourceLinkList } from "@/components/stablecoin-detail/source-link-list";
import { ShareMeter, ThresholdGauge } from "@/components/stablecoin-detail/threshold-gauge";
import type { MechanismBackingNote } from "@/lib/mechanism-backing";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";
import { COLLATERAL_COVERAGE_PILL_CLASSES } from "@shared/lib/classification";
import type { BackingMetricsSubMetric, BackingMetricsView } from "./backing-metrics-model";

export type { BackingMetricsInput } from "./backing-metrics-model";

/** The in-flow copy owns this id; the `xl+` rail copy stands in for it. */
const BACKING_METRICS_ANCHOR_ID = "collateralization";
/** Zero-height alias for the retired Backing mechanics module's anchor. */
const BACKING_METRICS_ALIAS_ANCHOR_ID = "backing-mechanics";

function coverageChipClass(coverage: NonNullable<BackingMetricsView["coverage"]>): string {
  return coverage.neutral ? SEVERITY_TONE_CLASS.neutral.pill : COLLATERAL_COVERAGE_PILL_CLASSES[coverage.tone];
}

const GAP_STATE_LABELS: Record<MechanismBackingNote["state"], string> = {
  "not-applicable": "Not applicable",
  unavailable: "Not disclosed",
};

// Both states are the absence of a reading, not a measured hazard, so both stay
// neutral; `unavailable` carries the dashed-circle glyph so the two differ by
// shape rather than hue.
const GAP_STATE_CLASSES: Record<MechanismBackingNote["state"], string> = {
  "not-applicable": "border-border/60 bg-muted/40 text-muted-foreground",
  unavailable: SEVERITY_TONE_CLASS.neutral.pill,
};

const HEADLINE_FIGURE_CLASS = "font-mono text-[2rem] font-semibold leading-none tracking-normal tabular-nums text-foreground";
const HEADLINE_TEXT_CLASS = "text-sm font-medium text-foreground";
const SUB_METRIC_LABEL_CLASS = "pharos-label";
const SUB_METRIC_VALUE_CLASS = "pharos-numeric text-sm font-semibold text-foreground";

function BackingSplitBar({ exogenousPct, reflexivePct }: { exogenousPct: number; reflexivePct: number }) {
  const exogenous = Math.max(exogenousPct, 0);
  const reflexive = Math.max(reflexivePct, 0);
  const total = exogenous + reflexive;
  const scale = total > 100 ? 100 / total : 1;
  const exogenousWidth = exogenous * scale;
  const reflexiveWidth = reflexive * scale;
  const unattributed = Math.max(0, 100 - exogenousWidth - reflexiveWidth);
  const format = (pct: number) => `${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%`;
  const label = [
    `Backing split: exogenous ${format(exogenousPct)}`,
    `reflexive ${format(reflexivePct)}`,
    unattributed >= 0.05 ? `unattributed ${format(unattributed)}` : null,
  ]
    .filter((part): part is string => part != null)
    .join(", ");

  return (
    <div>
      <div role="img" aria-label={`${label}.`} className="flex h-2 min-w-0 gap-px overflow-hidden rounded-full">
        {exogenousWidth > 0 ? (
          <span className="h-full bg-foreground/65" style={{ width: `${exogenousWidth}%` }} />
        ) : null}
        {reflexiveWidth > 0 ? (
          <span className="h-full bg-foreground/25" style={{ width: `${reflexiveWidth}%` }} />
        ) : null}
        {unattributed >= 0.05 ? (
          <span
            className="h-full rounded-r-full border border-dashed border-muted-foreground/50"
            style={{ width: `${unattributed}%` }}
          />
        ) : null}
      </div>
      <div aria-hidden="true" className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-sm bg-foreground/65" />
          Exogenous
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-sm bg-foreground/25" />
          Reflexive
        </span>
        {unattributed >= 0.05 ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-sm border border-dashed border-muted-foreground/60" />
            Unattributed
          </span>
        ) : null}
      </div>
    </div>
  );
}

function BackingVisual({ view }: { view: BackingMetricsView }) {
  const { visual } = view;
  const { hint } = view.headline;
  if (!visual && !view.sharedBookNote && !hint) return null;

  return (
    <div className="space-y-2">
      {hint ? <p className="max-w-prose text-xs leading-snug text-muted-foreground">{hint}</p> : null}
      {/* Full width of its card: the in-flow twin spans its board's row. */}
      {visual?.kind === "coverage-ratio" ? (
        <ThresholdGauge
          valuePct={visual.valuePct}
          ariaLabel={visual.ariaLabel}
          threshold={visual.threshold}
          shutdown={visual.shutdown}
          showValueLabel={false}
          neutral={view.coverage?.neutral !== false}
        />
      ) : null}
      {visual?.kind === "share" ? (
        <ShareMeter valuePct={visual.valuePct} ariaLabel={visual.label} />
      ) : null}
      {visual?.kind === "backing-split" ? (
        <BackingSplitBar exogenousPct={visual.exogenousPct} reflexivePct={visual.reflexivePct} />
      ) : null}
      {visual?.kind === "duration-pair" ? (
        <ul aria-label="Loan book duration" className="flex flex-wrap gap-1.5">
          {[visual.maturity, visual.cadence].map((item) => (
            <li key={item}>
              <Badge variant="outline" className="h-6 rounded-full px-2.5 text-2xs font-medium text-foreground">
                {item}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {view.sharedBookNote ? (
        <p className="max-w-prose text-xs leading-snug text-muted-foreground">
          Covers the shared Sky/Maker balance sheet behind DAI and USDS; not additive across the two.
        </p>
      ) : null}
    </div>
  );
}

function CoverageChip({ coverage }: { coverage: NonNullable<BackingMetricsView["coverage"]> }) {
  return (
    <Badge variant="outline" className={cn("shrink-0 text-2xs font-medium", coverageChipClass(coverage))}>
      {coverage.label}
    </Badge>
  );
}

/** The figure, with a share meter only where a 0–100 track means something. */
function SubMetricValue({ row }: { row: BackingMetricsSubMetric }) {
  if (row.meterPct == null) return <>{row.value}</>;
  return (
    <span className="inline-flex items-center gap-2">
      <ShareMeter valuePct={row.meterPct} ariaLabel={row.label} className="w-12" />
      {row.value}
    </span>
  );
}

function BackingDetails({ view, withSources }: { view: BackingMetricsView; withSources: boolean }) {
  return (
    <>
      {view.details.length > 0 ? (
        <dl className="space-y-2">
          {view.details.map((row) => (
            <div key={row.key} className="flex items-baseline justify-between gap-3">
              <dt className="min-w-0">
                {row.label}
                {row.note ? <span className="block text-2xs text-muted-foreground">{row.note}</span> : null}
              </dt>
              <dd
                className={cn(
                  "text-right text-foreground",
                  resolveFactValueStyle(row.value) === "figure" ? "pharos-numeric shrink-0 font-semibold" : "min-w-0 font-medium",
                )}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {view.gaps.length > 0 ? (
        <div className={cn(view.details.length > 0 ? "border-t border-border/40 pt-2" : undefined)}>
          <p className="font-medium text-foreground">Reviewed gaps</p>
          <ul className="mt-1.5 space-y-2.5">
            {view.gaps.map((gap) => (
              <li key={gap.key}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 font-medium text-foreground">{gap.label}</span>
                  <Badge
                    variant="outline"
                    className={cn("h-5 shrink-0 gap-1 rounded-full px-2 text-2xs font-medium", GAP_STATE_CLASSES[gap.state])}
                  >
                    {gap.state === "unavailable" ? <CircleDashed className="h-3 w-3" aria-hidden="true" /> : null}
                    {GAP_STATE_LABELS[gap.state]}
                  </Badge>
                </div>
                <p className="mt-0.5 text-2xs leading-snug">
                  {gap.rationale}
                  {gap.sourceUrl ? (
                    <a
                      href={gap.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="pharos-focus-ring ml-1.5 inline-flex items-center gap-1 rounded-sm underline underline-offset-2 hover:text-foreground"
                    >
                      <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      Source
                    </a>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {withSources && view.sources.length > 0 ? (
        <SourceLinkList aria-label="Sources" sources={view.sources} className="space-y-1.5 border-t border-border/40 pt-2" />
      ) : null}
    </>
  );
}

/** The neutral live stamp; the shared page health banner owns material reserve staleness. */
function LiveStamp({ freshness }: { freshness: BackingMetricsView["freshness"] }) {
  if (!freshness.live) return null;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
      <FooterStamp text={freshness.live} />
    </span>
  );
}

function BackingFreshness({ freshness }: { freshness: BackingMetricsView["freshness"] }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <LiveStamp freshness={freshness} />
      {freshness.reviewedAt ? <span className="ml-auto whitespace-nowrap">Reviewed {freshness.reviewedAt}</span> : null}
    </span>
  );
}

/**
 * The in-flow summary layer at main-column density: the headline, its visual
 * across the full width, then the sub-metrics as one row of label · value
 * pairs beneath, wrapping only when they do not fit. A side column would
 * hold one or two short rows beside a 70 px gauge and leave the rest blank.
 */
function BackingModuleSummary({ view }: { view: BackingMetricsView }) {
  const headlineIsFigure = resolveFactValueStyle(view.headline.value) === "figure";
  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className={headlineIsFigure ? HEADLINE_FIGURE_CLASS : HEADLINE_TEXT_CLASS}>{view.headline.value}</span>
          <span className="text-xs text-muted-foreground">{view.headline.basis}</span>
        </p>
        <div className="mt-3 empty:hidden">
          <BackingVisual view={view} />
        </div>
      </div>
      {view.subMetrics.length > 0 ? (
        <dl className="flex flex-wrap gap-x-8 gap-y-2 border-t border-border/40 pt-3">
          {view.subMetrics.map((row) => (
            <div
              key={row.key}
              title={row.hint ?? undefined}
              className="flex min-w-0 items-baseline gap-3"
            >
              <dt className={SUB_METRIC_LABEL_CLASS}>
                {row.label}
                {row.hint ? <span className="sr-only">, {row.hint}</span> : null}
              </dt>
              <dd className={SUB_METRIC_VALUE_CLASS}>
                <SubMetricValue row={row} />
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

/**
 * The Backing KPI (plan §7): Collateralization and Backing mechanics merged.
 * Mount it twice with the same view:
 *
 * - in the `xl+` rail with `anchorTwin`: a `RailMetricCard` that stands in for
 *   both anchors while the in-flow copy is display-hidden;
 * - in flow below `xl` with `id`: an `EvidenceModule` tile in the Backing
 *   board, with the module header grammar (logo · ticker · title, status
 *   chip), one "Review notes & sources" fold and the module footer line. It
 *   fills its grid track; `stripForm` comes from the tile grid. It also
 *   renders the zero-height `#backing-mechanics` alias.
 */
export function BackingMetricsCard({
  view,
  id,
  anchorTwin = false,
  stripForm = false,
}: {
  view: BackingMetricsView;
  id?: string;
  anchorTwin?: boolean;
  /** In flow only: the lone last tile of its board renders in strip form. */
  stripForm?: boolean;
}) {
  const chip = view.coverage ? <CoverageChip coverage={view.coverage} /> : null;
  let body: ReactNode;

  if (id != null && !anchorTwin) {
    const notesCount = view.details.length + view.gaps.length;
    body = (
      <EvidenceModule
        id={id}
        title={view.title}
        variant="tile"
        stripForm={stripForm}
        headerRight={chip}
        // Folded on a phone without a coverage chip, the header still states
        // the headline figure ("1.5% loss absorption").
        foldedSummary={chip ? undefined : (
          <span className="inline-flex items-baseline gap-1.5 text-sm">
            <span className="pharos-numeric font-semibold text-foreground">{view.headline.value}</span>
            <span className="text-xs text-muted-foreground">{view.headline.basis}</span>
          </span>
        )}
        visual={<BackingModuleSummary view={view} />}
        footer={
          <EvidenceFooter
            notes={notesCount > 0 ? <BackingDetails view={view} withSources={false} /> : undefined}
            notesCount={notesCount}
            sources={view.sources}
            reviewed={view.freshness.reviewedAt ?? undefined}
          >
            {view.freshness.live ? <LiveStamp freshness={view.freshness} /> : null}
          </EvidenceFooter>
        }
      />
    );
  } else {
    const detailsCount = view.details.length + view.gaps.length + view.sources.length;
    body = (
      <RailMetricCard
        anchorTwin={anchorTwin ? BACKING_METRICS_ANCHOR_ID : undefined}
        title={view.title}
        chip={view.coverage ? { label: view.coverage.label, toneClass: coverageChipClass(view.coverage) } : null}
        value={view.headline.value}
        valueCaption={view.headline.basis}
        visual={view.visual || view.sharedBookNote || view.headline.hint ? <BackingVisual view={view} /> : undefined}
        subMetrics={view.subMetrics.map((row): RailMetricSubMetric => ({
          label: row.label,
          hint: row.hint ?? undefined,
          value: <SubMetricValue row={row} />,
        }))}
        details={detailsCount > 0 ? <BackingDetails view={view} withSources /> : undefined}
        detailsCount={detailsCount}
        freshness={view.freshness.live || view.freshness.reviewedAt ? <BackingFreshness freshness={view.freshness} /> : undefined}
      />
    );
  }

  if (!anchorTwin && id == null) return body;
  return (
    <div className="min-w-0">
      <span
        aria-hidden="true"
        className={cn("block h-0", SECTION_SCROLL_MT)}
        {...(anchorTwin ? { "data-anchor-twin": BACKING_METRICS_ALIAS_ANCHOR_ID } : { id: BACKING_METRICS_ALIAS_ANCHOR_ID })}
      />
      {body}
    </div>
  );
}
