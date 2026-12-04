"use client";

import { redemptionRouteId } from "@shared/lib/redemption-route-identity";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/table";
import { cn } from "@/lib/utils";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { SCORE_TIER_5_CLASSES, SCORE_TIER_5_POLICY, resolveScoreTier5 } from "@shared/lib/classification";
import {
  REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS,
  type RedemptionCoverageReasonCode,
} from "@shared/data/coverage-dispositions/redemption-coverage-dispositions";
import { formatPercent, formatV9PresentationUsd } from "@shared/lib/format";
import {
  REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS,
  REDEMPTION_ROUTE_FAMILY_CAPS,
} from "@shared/lib/redemption-backstop-scoring";
import { composeExitComponentScore } from "@shared/lib/exit-route-scoring";
import { resolveV9EffectiveScoringWeight } from "@shared/types/safety-score-v9-causes";
import { describeExitPayout, describeExitRouteVenue } from "@/lib/safety-score-reason-labels";
import { humanizeSafetyScoreV9Value } from "@/lib/stablecoin-safety-score-v9-presentation-helpers";
import { formatRedemption } from "@/lib/show-your-work-formatters";
import { METHODOLOGY_CONTEXT } from "@/lib/methodology-context";
import { useShowWorkMode } from "@/hooks/use-show-work-mode";
import { FeedbackModal } from "@/components/feedback-modal";
import { MethodologyHint } from "@/components/methodology-hint";
import { ScoreBadgeWrapper } from "@/components/score-badge-wrapper";
import { EvidenceFooter } from "@/components/stablecoin-detail/evidence-footer";
import { EvidenceModule, type EvidenceModuleVariant } from "@/components/stablecoin-detail/evidence-module";
import { FactGrid } from "@/components/stablecoin-detail/fact-grid";
import { ModuleDisclosure } from "@/components/stablecoin-detail/module-disclosure";
import { StationLabel } from "@/components/stablecoin-detail/rail-station";
import { RedemptionRouteRail } from "@/components/stablecoin-detail/redemption-route-rail";
import { ScoreBandSpectrum, type SpectrumBand } from "@/components/stablecoin-detail/score-band-spectrum";
import { ScorePill } from "@/components/stablecoin-detail/score-pill";
import { FreshnessIndicator } from "@/components/status/freshness-indicator";
import { deriveDataHealth } from "@/lib/data-health";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import type { StablecoinDetailStaleQuery } from "@/lib/stablecoin-detail-view-model-types";
import { buildRedemptionBackstopCardViewModel } from "./redemption-backstop-card-view-model";

type ExitBreakdown = NonNullable<SafetyScoreV9CurrentCard["breakdowns"]>["exit"];
type ExitScoredRoute = NonNullable<ExitBreakdown["primaryRoute"]>;
type ExitAlternativeRoute = ExitBreakdown["alternatives"][number];
type ExitComponentKey = ExitScoredRoute["components"][number]["key"];
type RouteComponentField =
  | "accessScore"
  | "settlementScore"
  | "executionCertaintyScore"
  | "capacityScore"
  | "outputAssetQualityScore"
  | "costScore";

/**
 * The six weighted route components, in policy order. `item` keys the view
 * model's breakdown, `weight` the shared component weights; the Exit pillar
 * scores the same six components under the same weights.
 */
const SCORE_COMPONENT_ROWS = [
  { item: "access", weight: "access", label: "Access" },
  { item: "settlement", weight: "settlement", label: "Settlement" },
  { item: "execution", weight: "executionCertainty", label: "Execution certainty" },
  { item: "capacity", weight: "capacity", label: "Capacity" },
  { item: "outputQuality", weight: "outputAssetQuality", label: "Output quality" },
  { item: "cost", weight: "cost", label: "Cost" },
] as const;

/** Exit component → the standalone entry field it re-scores, as named in prose. */
const EXIT_COMPONENT_ROUTE_FIELDS: Record<ExitComponentKey, { label: string; field: RouteComponentField }> = {
  access: { label: "access", field: "accessScore" },
  settlement: { label: "settlement", field: "settlementScore" },
  executionCertainty: { label: "execution", field: "executionCertaintyScore" },
  capacity: { label: "capacity", field: "capacityScore" },
  outputAssetQuality: { label: "output quality", field: "outputAssetQualityScore" },
  cost: { label: "cost", field: "costScore" },
};

/** Numeric redemption bands, worst → best, from the shared display policy. */
const REDEMPTION_SCORE_BANDS: readonly SpectrumBand[] = SCORE_TIER_5_POLICY.map(({ key, label }) => ({
  key, label, fillClass: SCORE_TIER_5_CLASSES[key].fill, textClass: SCORE_TIER_5_CLASSES[key].text,
}));
const REDEMPTION_SCORE_CUTOFFS = SCORE_TIER_5_POLICY.map(({ min }) => min);

const CHIP_CLASS = "border-border/60 bg-muted/30 text-xs";

/** Standalone caps and capacity penalties (`redemption-backstop-scoring.ts`). */
const STANDALONE_CAP_LABELS: Record<string, string> = {
  "settlement-delay-penalty": "Settlement-delay penalty on capacity",
  "queue-depth-penalty": "Queue-depth penalty on capacity",
  "minimum-size-penalty": "Minimum-size penalty on capacity",
  "live-holder-eligibility-penalty": "Holder-eligibility penalty on capacity",
  "zero-executable-capacity": "No executable capacity: score 0",
  "queue-route-cap": `Queue-redeem cap at ${REDEMPTION_ROUTE_FAMILY_CAPS.queueRedeem}`,
  "offchain-route-cap": `Offchain-issuer cap at ${REDEMPTION_ROUTE_FAMILY_CAPS.offchainIssuer}`,
  "config-cap": "Reviewed route cap",
  "cost-reference-unavailable": "Fiat cost reference unavailable: fallback cost score",
};

/** Why the Exit pillar evaluated this route but did not credit it, in at most eight words. */
const EXIT_EXCLUSION_NOTES: Record<string, (size: string) => string> = {
  "unsupported-same-notional-route": (size) => `No supported quote ${size}`,
  "missing-same-notional-route": (size) => `Not measured ${size}`,
  "unproven-settlement-bound": () => "No proven settlement time",
  "unresolved-exit-output": () => "Output asset unresolved",
  "missing-runtime-route-evidence": () => "Lacks current runtime evidence",
  "incomparable-route-requests": () => "Measured against a different request",
};

function MetadataBadgeList({ items }: { items: readonly { label: string; value: string }[] }) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {items.map((item) => (
        <Badge
          key={`${item.label}:${item.value}`}
          variant="outline"
          className="border-border/60 bg-background/60 text-2xs font-normal text-muted-foreground"
        >
          {item.label}: {item.value}
        </Badge>
      ))}
    </div>
  );
}

const NO_HOLDER_ROUTE_REASONS: Partial<Record<RedemptionCoverageReasonCode, string>> = {
  "pegkeeper-only": "Only PegKeeper contracts redeem; holders exit through markets.",
  "no-holder-route": "No issuer or protocol route lets ordinary holders redeem; holders exit through markets.",
  "borrower-repay-only": "Only borrowers repaying debt reclaim collateral; holders exit through markets.",
  "secondary-market-only": "Holders exit through secondary markets only.",
};

/**
 * Why the route has no score, without a "not rated" prefix: the header pill
 * says "Not rated", so the verdict states only the reason. The Exit pillar
 * can still score the same route from its own evidence.
 */
const NOT_RATED_REASONS: Record<Exclude<RedemptionBackstopEntry["resolutionState"], "resolved">, string> = {
  "missing-capacity": "No executable redemption capacity could be measured",
  "missing-cache": "The asset was missing from the current supply snapshot",
  impaired: "Current evidence contradicts par redemption on this route",
  failed: "The last route refresh failed",
};

const PHYSICAL_DELIVERY_EXCLUSION_NOTE = "Physical delivery: USD capacity not applicable";

/** A resolved route without a score has eventual capacity only; the route score reads immediate capacity. */
function notRatedReason(entry: RedemptionBackstopEntry): string {
  if (entry.resolutionState === "missing-capacity" && entry.outputAssetType === "physical-commodity-delivery") {
    return "Physical delivery has no USD redemption capacity to rate";
  }
  if (entry.resolutionState !== "resolved") return NOT_RATED_REASONS[entry.resolutionState];
  return entry.capacityScore == null
    ? "Only eventual capacity is published, and the route score needs immediate capacity"
    : "No route score is published for this route";
}

/**
 * The unrated route's one verdict line: why it has no score and, when the
 * Exit pillar does not count it either, why not. Exit's own figures stay in
 * the usage cells.
 */
function notRatedVerdict(entry: RedemptionBackstopEntry, usage: readonly ExitRouteUsageRow[] | null): string {
  const counted = usage?.find((row) => row.key === "counted");
  const exclusion = counted && counted.figure === null && counted.note
    ? entry.resolutionState === "missing-capacity" &&
      entry.outputAssetType === "physical-commodity-delivery" &&
      counted.note === PHYSICAL_DELIVERY_EXCLUSION_NOTE
      ? "; Exit does not count it either"
      : `; Exit does not count it either (${counted.note.startsWith("Exit ") ? counted.note : counted.note.charAt(0).toLowerCase() + counted.note.slice(1)})`
    : "";
  return `${notRatedReason(entry)}${exclusion}.`;
}

/** What the Exit pillar read to score a route the standalone score leaves unrated. */
const EXIT_CAPACITY_EVIDENCE_PHRASES: Record<ExitAlternativeRoute["capacityEvidenceTier"], string> = {
  "live-direct": "live capacity readings",
  "live-queue-proxy": "live queue readings",
  documented: "documented capacity terms",
  heuristic: "a capacity estimate",
  unknown: "its own capacity evidence",
};

/** The redemption band a score falls in ("65–79"), for the track's accessible name. */
function resolveScoreBandLabel(score: number): string {
  const tier = resolveScoreTier5(score);
  return SCORE_TIER_5_POLICY.find((band) => band.key === tier)?.label ?? "unbanded";
}

/**
 * The score printed over the spectrum's own marker, so the notch carries a
 * number; it anchors inward near either end so it never leaves the track.
 */
function SpectrumScoreLabel({ score }: { score: number }) {
  const left = Math.min(Math.max(score, 0), 100);
  return (
    <div aria-hidden="true" className="relative h-4">
      <span
        style={{ left: `${left}%` }}
        className={cn(
          "pharos-numeric absolute bottom-0 text-sm font-semibold leading-none text-foreground",
          left < 6 ? undefined : left > 94 ? "-translate-x-full" : "-translate-x-1/2",
        )}
      >
        {score}
      </span>
    </div>
  );
}

/** Opaque publication keys may change across generations; only typed identity joins routes. */
export function isEntryRoute(
  route: Pick<ExitAlternativeRoute, "routeId" | "lane">,
  entry: RedemptionBackstopEntry,
): boolean {
  return route.lane === "redemption" && route.routeId === redemptionRouteId(entry.stablecoinId, entry.routeFamily);
}

/** Missing evidence cannot be zero-filled into a displayed total or cap delta. */
function composeStandaloneScore(entry: RedemptionBackstopEntry): number | null {
  const {
    accessScore: access,
    settlementScore: settlement,
    executionCertaintyScore: executionCertainty,
    capacityScore: capacity,
    outputAssetQualityScore: outputAssetQuality,
    costScore: cost,
  } = entry;
  if (
    access == null || settlement == null || executionCertainty == null ||
    capacity == null || outputAssetQuality == null || cost == null
  ) return null;
  return composeExitComponentScore(
    { access, settlement, executionCertainty, capacity, outputAssetQuality, cost },
    REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS,
  );
}

/** 0.97 → "0.97", 0.9 → "0.9". */
function formatFactor(value: number): string {
  return String(Number(value.toFixed(2)));
}

/** The Exit cap that bound the route's score, as a short note. */
function exitCapNote(capsApplied: readonly string[], size: string): string | null {
  if (capsApplied.includes("zero-executable-capacity")) return `Clears nothing ${size}`;
  if (capsApplied.includes("immaterial-executable-capacity")) return `Clears too little ${size}`;
  if (capsApplied.includes("evidence-kind:documented-terms")) return "Documented-terms cap applies";
  const horizon = capsApplied.find((cap) => cap.startsWith("capacity-horizon:"));
  if (horizon) return `${sentenceCase(horizon.slice("capacity-horizon:".length))}-capacity cap applies`;
  if (capsApplied.includes("route-family:queue-redeem")) return "Queue-redeem cap applies";
  if (capsApplied.includes("route-family:offchain-issuer")) return "Offchain-issuer cap applies";
  const completion = capsApplied.find((cap) => cap.startsWith("insufficient-completion:"));
  if (completion) return `Fills too little; capped at ${completion.split(":")[1]}`;
  return null;
}

function sentenceCase(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * Why the Exit pillar's score for this same route differs from the standalone
 * route score, in at most eight words: the single largest published effect
 * pushing in the direction of the difference. Exit re-scores the six
 * components at its stress size, multiplies by evidence confidence, then
 * caps; the standalone score carries its own caps.
 */
function exitDivergenceNote(
  route: ExitScoredRoute,
  exitScore: number,
  entry: RedemptionBackstopEntry,
  routeScore: number,
  size: string,
): string | null {
  const direction = Math.sign(exitScore - routeScore);
  const ceiling = route.supportedComponentCeiling ?? exitScore;
  const confidence = route.confidenceFactor;
  const candidates: { effect: number; note: string }[] = [];

  for (const component of route.components) {
    const mapping = EXIT_COMPONENT_ROUTE_FIELDS[component.key];
    const standalone = entry[mapping.field];
    if (component.score === null || standalone == null) continue;
    const exitValue = Math.round(component.score);
    const routeValue = Math.round(standalone);
    if (exitValue === routeValue) continue;
    candidates.push({
      effect: resolveV9EffectiveScoringWeight(component) * (component.score - standalone),
      note: `${sentenceCase(mapping.label)} ${exitValue} (vs ${routeValue}) ${size}`,
    });
  }
  if (confidence < 1) {
    candidates.push({ effect: ceiling * (confidence - 1), note: `${formatFactor(confidence)} evidence-confidence factor` });
  }
  const capNote = exitCapNote(route.capsApplied, size);
  if (capNote) candidates.push({ effect: exitScore - ceiling * confidence, note: capNote });

  const standaloneCaps = entry.capsApplied ?? [];
  const routeCap = standaloneCaps.find((cap) => cap.endsWith("-cap"));
  if (routeCap) {
    const weighted = composeStandaloneScore(entry);
    if (weighted !== null) {
      candidates.push({
        effect: weighted - routeScore,
        note: `Route score carries its ${(STANDALONE_CAP_LABELS[routeCap] ?? humanizeSafetyScoreV9Value(routeCap)).toLowerCase()}`,
      });
    }
  }

  const best = candidates
    .filter((candidate) => Math.sign(candidate.effect) === direction && Math.abs(candidate.effect) >= 0.5)
    .sort((left, right) => Math.abs(right.effect) - Math.abs(left.effect))[0];
  return best?.note ?? null;
}

/** Why the Exit pillar evaluated this route but did not credit it. */
function exitExclusionNote(route: ExitAlternativeRoute, size: string, entry?: RedemptionBackstopEntry): string {
  if (route.capacity?.executableUsd === 0) return `Clears nothing ${size}`;
  if (route.exclusionReason === null) {
    if (entry?.outputAssetType === "physical-commodity-delivery" && !route.routeSuspension) {
      return PHYSICAL_DELIVERY_EXCLUSION_NOTE;
    }
    return "Evaluated, not counted";
  }
  const note = EXIT_EXCLUSION_NOTES[route.exclusionReason];
  return note ? note(size) : humanizeSafetyScoreV9Value(route.exclusionReason);
}

/** One cell of "How Exit uses this route": a score and/or words, then a why of at most eight words. */
export interface ExitRouteUsageRow {
  key: "counted" | "best";
  label: string;
  figure: number | null;
  value: string | null;
  note: string | null;
}

const SAME_SCORE_NOTE = "Same as the route score";
/** The one word for a route the Exit pillar leaves out, whatever the reason. */
const NOT_COUNTED = "Not counted";

/**
 * How the Exit pillar uses this route, as labelled cells built from the
 * published Exit breakdown: what Exit counts this route as (and why, when it
 * differs from the route score), and the best exit the pillar actually relies
 * on. The route score itself is stated once, by the header pill and its
 * track. Null without an Exit breakdown, or when no route qualifies and the
 * pillar publishes no score.
 */
export function buildExitRouteUsage(
  reportCard: SafetyScoreV9CurrentCard | null | undefined,
  entry: RedemptionBackstopEntry | null,
): ExitRouteUsageRow[] | null {
  const breakdown = reportCard?.breakdowns?.exit ?? null;
  if (reportCard == null || breakdown === null) return null;
  const notional = breakdown.stressRequest ? formatV9PresentationUsd(breakdown.stressRequest.requestedNotionalUsd) : null;
  const size = notional ? `for a ${notional} exit` : "at the Exit size";
  const ownRoute = entry === null ? null : (breakdown.alternatives.find((route) => isEntryRoute(route, entry)) ?? null);
  const primary = breakdown.primaryRoute;
  const primaryRawScore = primary?.score ?? null;
  const rows: ExitRouteUsageRow[] = [];
  const counted = (figure: number | null, value: string | null, note: string | null) =>
    rows.push({ key: "counted", label: "Counted in Exit", figure, value, note });
  const best = (figure: number | null, value: string, note: string | null) =>
    rows.push({ key: "best", label: "Exit's best route", figure, value, note });
  const evidenceNote = (tier: ExitAlternativeRoute["capacityEvidenceTier"]) =>
    `From ${EXIT_CAPACITY_EVIDENCE_PHRASES[tier]} ${size}`;

  if (primary === null || primaryRawScore === null) {
    const pillarScore = reportCard.pillars.exit.score;
    if (pillarScore === null) return null;
    if (entry !== null) {
      if (primary !== null && isEntryRoute(primary, entry)) counted(null, NOT_COUNTED, "Exit cannot score this route");
      else if (ownRoute === null) counted(null, NOT_COUNTED, "Not in the Exit evaluation");
      else if (ownRoute.included && ownRoute.score !== null) {
        counted(Math.round(ownRoute.score), null, entry.score == null ? evidenceNote(ownRoute.capacityEvidenceTier) : null);
      } else counted(null, NOT_COUNTED, exitExclusionNote(ownRoute, size, entry));
    }
    best(null, "None counted", `So the Exit pillar scores ${Math.round(pillarScore)}`);
    return rows;
  }

  const primaryScore = Math.round(primaryRawScore);
  if (entry === null) {
    best(primaryScore, describeExitRouteVenue(primary), describeExitPayout(primary.capacity?.payoutAssets));
    return rows;
  }
  if (isEntryRoute(primary, entry)) {
    const note = entry.score == null
      ? evidenceNote(primary.capacityEvidenceTier)
      : primaryScore === entry.score
        ? SAME_SCORE_NOTE
        : (exitDivergenceNote(primary, primaryRawScore, entry, entry.score, size) ?? `Re-scored ${size}`);
    counted(primaryScore, null, note);
    best(null, "This route", describeExitPayout(primary.capacity?.payoutAssets));
    return rows;
  }
  if (ownRoute !== null && ownRoute.included && ownRoute.score !== null) {
    const score = Math.round(ownRoute.score);
    counted(
      score,
      null,
      entry.score == null ? evidenceNote(ownRoute.capacityEvidenceTier) : score === entry.score ? SAME_SCORE_NOTE : `Re-scored ${size}`,
    );
  } else if (ownRoute !== null) {
    counted(null, NOT_COUNTED, exitExclusionNote(ownRoute, size, entry));
  } else {
    counted(null, NOT_COUNTED, "Not in the Exit evaluation");
  }
  best(primaryScore, describeExitRouteVenue(primary), describeExitPayout(primary.capacity?.payoutAssets));
  return rows;
}

/** A cell's score on top in mono, then its words, then the muted why. */
function ExitUsageValue({ row }: { row: ExitRouteUsageRow }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {row.figure !== null ? (
        <span className="pharos-numeric text-lg font-semibold leading-tight text-foreground">{row.figure}</span>
      ) : null}
      {row.value ? (
        <span className={row.figure !== null ? "text-xs text-foreground" : "text-sm font-medium leading-tight text-foreground"}>
          {row.value}
        </span>
      ) : null}
      {row.note ? <span className="text-2xs font-normal leading-snug text-muted-foreground">{row.note}</span> : null}
    </span>
  );
}

/**
 * "How Exit uses this route": two labelled cells side by side in an inset.
 * A lone cell (Exit's best route for a route Exit does not use) reads as one
 * plain fact instead: no inset, no heading and no empty second column.
 */
function ExitRouteUsage({ rows, heading }: { rows: readonly ExitRouteUsageRow[]; heading: string }) {
  if (rows.length === 0) return null;
  if (rows.length === 1) {
    return (
      <FactGrid
        aria-label={heading}
        className="grid-cols-1"
        items={rows.map((row) => ({ key: row.key, label: row.label, valueStyle: "text", value: <ExitUsageValue row={row} /> }))}
      />
    );
  }
  return (
    <div className="pharos-inset space-y-2 px-3 py-2.5">
      <h4 className="text-xs font-semibold text-foreground">{heading}</h4>
      <FactGrid
        aria-label={heading}
        items={rows.map((row) => ({ key: row.key, label: row.label, valueStyle: "text", value: <ExitUsageValue row={row} /> }))}
      />
    </div>
  );
}

const methodologyHint = <MethodologyHint topic="redemptionBackstop" />;

/** The reviewed "no holder route" reason for a coin without a scored route, if one is published. */
function noHolderRouteReason(coinId: string) {
  const disposition = REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS.find((row) => row.id === coinId);
  const reason = disposition ? NO_HOLDER_ROUTE_REASONS[disposition.reasonCode] : undefined;
  return disposition && reason !== undefined ? { disposition, reason } : null;
}

/** The page's redemption health lane: endpoint generation, budgets, error and retention. */
type RedemptionFreshnessLane = Pick<StablecoinDetailStaleQuery, "dataUpdatedAt" | "error" | "hasData" | "meta">;

/** Whether `RedemptionRouteSection` renders anything for this coin. */
export function hasRedemptionRouteModule(entry: RedemptionBackstopEntry | null | undefined, coinId: string): boolean {
  return entry != null || noHolderRouteReason(coinId) !== null;
}

/**
 * Exit-evidence module: the scored redemption route, an explicit "No holder
 * redemption route" state from the reviewed coverage dispositions, or nothing.
 * Root keeps `id="redemption"` in every state (hero passport link target).
 *
 * The no-holder state has no route to draw, so it always renders in strip
 * form (plan §8a: a module whose visual degrades becomes a strip).
 */
export function RedemptionRouteSection({
  entry,
  reportCard,
  coinId,
  variant = "module",
  stripForm = false,
  freshness,
}: {
  entry: RedemptionBackstopEntry | null | undefined;
  reportCard: SafetyScoreV9CurrentCard | null | undefined;
  coinId: string;
  variant?: EvidenceModuleVariant;
  stripForm?: boolean;
  freshness?: RedemptionFreshnessLane;
}) {
  if (entry) {
    return (
      <RedemptionBackstopCard
        entry={entry}
        freshness={freshness}
        usage={buildExitRouteUsage(reportCard, entry)}
        variant={variant}
        stripForm={stripForm}
      />
    );
  }
  const noHolder = noHolderRouteReason(coinId);
  if (!noHolder) return null;
  const { disposition, reason } = noHolder;
  const usage = buildExitRouteUsage(reportCard, null);
  return (
    <EvidenceModule
      id="redemption"
      title="Redemption route"
      variant={variant}
      stripForm
      methodology={methodologyHint}
      headerRight={
        <ScorePill label="No holder route" title="No holder redemption route exists, so none is scored" className="font-sans" />
      }
      verdict={reason}
      footer={
        <EvidenceFooter
          notes={<p>{disposition.blocker}</p>}
          notesCount={1}
          sources={disposition.evidenceUrls.map((url) => ({ label: new URL(url).hostname, url }))}
          reviewed={disposition.reviewedDate}
        />
      }
    >
      {usage ? <ExitRouteUsage rows={usage} heading="Where the Exit pillar looks instead" /> : null}
    </EvidenceModule>
  );
}

interface RouteInputLabels {
  routeFamilyLabel: string;
  accessLabel: string;
  settlementLabel: string;
  outputAssetLabel: string;
}

interface RouteScoreComponent {
  score: number | null;
  textClass: string;
  suffix?: string;
}

type RouteScoreComponents = Record<(typeof SCORE_COMPONENT_ROWS)[number]["item"], RouteScoreComponent>;

/** Route inputs, in the order the score reads them; unavailable is "–", never 0. */
function routeInputRows(entry: RedemptionBackstopEntry, viewModel: RouteInputLabels) {
  return [
    { label: "Route family", value: viewModel.routeFamilyLabel },
    { label: "Access model", value: viewModel.accessLabel },
    { label: "Settlement model", value: viewModel.settlementLabel },
    { label: "Execution model", value: humanizeSafetyScoreV9Value(entry.executionModel) },
    { label: "Output", value: viewModel.outputAssetLabel },
    { label: "Capacity confidence", value: humanizeSafetyScoreV9Value(entry.capacityConfidence) },
    {
      label: "Immediate capacity",
      value: entry.immediateCapacityUsd != null ? formatV9PresentationUsd(entry.immediateCapacityUsd) : "–",
    },
    {
      label: "Immediate capacity ratio",
      value: entry.immediateCapacityRatio != null ? formatPercent(entry.immediateCapacityRatio * 100, 1) : "–",
    },
    { label: "Fee", value: entry.feeBps != null ? `${entry.feeBps} bps` : "–" },
  ];
}

/**
 * The score inputs: each component × its weight = its contribution, the
 * standalone caps, the route inputs and the formula. It replaces the sitewide
 * show-your-work panel and its footer toggle, so the fold opens by default
 * while the sitewide "show work" mode is on.
 */
function RouteScoreBreakdown({
  entry,
  viewModel,
}: {
  entry: RedemptionBackstopEntry;
  viewModel: RouteInputLabels & { scoreBreakdown: RouteScoreComponents };
}) {
  const { enabled: showWork } = useShowWorkMode();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const rows = SCORE_COMPONENT_ROWS.map((row) => {
    const item = viewModel.scoreBreakdown[row.item];
    const weight = REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS[row.weight];
    return { ...row, item, weight, contribution: item.score == null ? null : item.score * weight };
  });
  const weightedSum = composeStandaloneScore(entry);
  const caps = entry.capsApplied ?? [];
  const versionLabel = METHODOLOGY_CONTEXT.redemptionBackstop.versionLabel;

  return (
    <ModuleDisclosure label="Scoring breakdown" defaultOpen={showWork}>
      <div className="mt-2 grid gap-x-10 gap-y-5 pb-1 text-xs text-muted-foreground @4xl/evidence:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <TableFrame
            tableId="redemption-route-score-breakdown"
            chrome="bare"
            density="compact"
            caption="Route score: component score × weight = contribution"
            captionClassName="sr-only"
            tableClassName="border-collapse text-xs"
            viewportProps={{ mobileScrollHint: false, compactBottomPadding: false }}
          >
            <TableHeader>
              <TableRow rowIntent="static" className="border-border/50 text-left">
                <TableHead scope="col" className="h-auto px-0 py-1.5 pr-3 font-normal">Component</TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 pr-3 text-right font-normal">Score</TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 pr-3 text-right font-normal">Weight</TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-normal">Contribution</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.label} rowIntent="static" className="border-border/30">
                  <TableHead scope="row" className="h-auto whitespace-normal px-0 py-1.5 pr-3 font-normal text-foreground">
                    {row.label}
                    {row.item.suffix ? <span className="text-muted-foreground">{row.item.suffix}</span> : null}
                  </TableHead>
                  <TableCell className={cn("pharos-numeric px-0 py-1.5 pr-3 text-right", row.item.score == null ? undefined : row.item.textClass)}>
                    {row.item.score ?? "–"}
                  </TableCell>
                  <TableCell className="pharos-numeric px-0 py-1.5 pr-3 text-right">{formatPercent(row.weight * 100, 0)}</TableCell>
                  <TableCell className="pharos-numeric px-0 py-1.5 text-right text-foreground">
                    {row.contribution == null ? "–" : row.contribution.toFixed(1)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
            <tfoot>
              <TableRow rowIntent="static" className="border-b-0 border-t border-border/30">
                <TableHead scope="row" colSpan={3} className="h-auto px-0 pt-2 pr-3 font-normal">Weighted sum</TableHead>
                <TableCell className="pharos-numeric px-0 py-0 pt-2 text-right text-foreground">{weightedSum == null ? "–" : weightedSum.toFixed(1)}</TableCell>
              </TableRow>
              <TableRow rowIntent="static" className="border-b-0">
                <TableHead scope="row" colSpan={3} className="h-auto px-0 pt-1 pr-3 font-medium text-foreground">Route score</TableHead>
                <TableCell className={cn("pharos-numeric px-0 py-0 pt-1 text-right text-sm font-semibold", entry.score == null ? undefined : "text-foreground")}>
                  {entry.score ?? "Not rated"}
                </TableCell>
              </TableRow>
            </tfoot>
          </TableFrame>
          {caps.length > 0 ? (
            <p>
              <span className="text-foreground">Caps applied:</span>{" "}
              {caps.map((cap) => STANDALONE_CAP_LABELS[cap] ?? humanizeSafetyScoreV9Value(cap)).join(" · ")}
            </p>
          ) : null}
        </div>

        <div className="min-w-0 space-y-3">
          <dl className="grid gap-x-6 @2xl/evidence:grid-cols-2">
            {routeInputRows(entry, viewModel).map((row) => (
              <div key={row.label} className="flex items-baseline justify-between gap-3 border-b border-border/30 py-1.5">
                <dt>{row.label}</dt>
                <dd className="text-right text-foreground">{row.value}</dd>
              </div>
            ))}
          </dl>
          <p className="max-w-prose leading-relaxed text-pretty">{formatRedemption(entry).formula}</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {versionLabel ? <span>Methodology {versionLabel}</span> : null}
            <button
              type="button"
              onClick={() => setFeedbackOpen(true)}
              className="pharos-focus-ring -my-2 inline-flex min-h-8 items-center rounded-sm underline decoration-dashed underline-offset-2 transition-colors hover:text-foreground"
            >
              Report a discrepancy
            </button>
          </p>
          <FeedbackModal
            open={feedbackOpen}
            onOpenChange={setFeedbackOpen}
            defaultType="data-correction"
            stablecoinId={entry.stablecoinId}
          />
        </div>
      </div>
    </ModuleDisclosure>
  );
}

function RedemptionBackstopCard({
  entry,
  usage,
  variant,
  stripForm,
  freshness,
}: {
  entry: RedemptionBackstopEntry;
  usage: ExitRouteUsageRow[] | null;
  variant: EvidenceModuleVariant;
  stripForm: boolean;
  freshness?: RedemptionFreshnessLane;
}) {
  const viewModel = buildRedemptionBackstopCardViewModel(entry);
  // The shared public verdict (ADR-42) ages the served generation without a refetch.
  const healthInput = {
    ...DATA_HEALTH_PRESETS.redemptionBackstops,
    dataUpdatedAt: freshness?.dataUpdatedAt ?? entry.updatedAt * 1000,
    error: freshness?.error ?? null,
    hasData: freshness?.hasData ?? true,
    meta: freshness?.meta ?? null,
  };
  const nowMs = useFreshnessBoundary([healthInput]);
  const health = deriveDataHealth(healthInput, nowMs ?? healthInput.dataUpdatedAt);
  // A rated route needs no verdict: the track and the rail already draw its
  // access, settlement and output. An unrated one gets one line saying why.
  const unrated = viewModel.score == null;
  const verdict = unrated ? notRatedVerdict(entry, usage) : null;
  // The verdict carries Exit's exclusion of an unrated route, so only Exit's
  // own figures stay as cells (Exit's best route, promoted).
  const usageRows = unrated ? usage?.filter((row) => row.key !== "counted" || row.figure !== null) ?? null : usage;
  // One active-state chip at most, and only for a real non-open state
  // (degraded, paused, suspended, cohort limited): an unknown status or an
  // unresolved snapshot is a gap the not-rated verdict already states.
  const stateLabel = viewModel.showRouteStatusBadge ? viewModel.routeStatusLabel : null;
  // The vocabulary is lower case; chips read sentence case.
  const stateChip = stateLabel ? `${stateLabel.charAt(0).toUpperCase()}${stateLabel.slice(1)}` : null;

  // Score track and route side by side once the module is wide enough for
  // both (a full-width module at lg+); stacked, track first and full width,
  // below that.
  const visual = (
    <div className="@container/route">
      <div className="flex flex-col gap-4 @4xl/route:flex-row @4xl/route:items-start @4xl/route:gap-8">
        {viewModel.score != null ? (
          <div className="flex w-full min-w-0 flex-col gap-1 @4xl/route:w-72 @4xl/route:shrink-0">
            <StationLabel>Route score</StationLabel>
            <SpectrumScoreLabel score={viewModel.score} />
            <ScoreBandSpectrum
              mode="range"
              bands={REDEMPTION_SCORE_BANDS}
              cutoffs={REDEMPTION_SCORE_CUTOFFS}
              activeKey={resolveScoreTier5(viewModel.score) ?? ""}
              score={viewModel.score}
              ariaLabel={`Route score ${viewModel.score} of 100, in the ${resolveScoreBandLabel(viewModel.score)} band of the redemption score track.`}
            />
          </div>
        ) : null}
        <div className="min-w-0 flex-1">
          <RedemptionRouteRail
            accessModel={viewModel.accessModel}
            holderEligibility={viewModel.holderEligibility}
            accessLabel={viewModel.accessLabel}
            settlementLabel={viewModel.settlementLabel}
            outputAssetLabel={viewModel.outputAssetLabel}
            routeFamilyLabel={viewModel.routeFamilyLabel}
          />
        </div>
      </div>
    </div>
  );

  return (
    <EvidenceModule
      id="redemption"
      title={viewModel.title}
      variant={variant}
      stripForm={stripForm}
      methodology={methodologyHint}
      headerRight={
        // A low-confidence score keeps the broken outline so it does not read
        // as firm as a well-evidenced one.
        <ScoreBadgeWrapper topic="redemptionBackstop" variant="tooltip-only">
          <Badge
            variant="outline"
            title={viewModel.score == null
              ? `Not rated: ${notRatedReason(entry)}.`
              : "This route's own score. Tone follows the 80/65/50/35 cutoffs on the track below."}
            className={cn(
              "px-2 py-0.5 text-sm",
              viewModel.scoreToneClass,
              viewModel.isLowConfidence && "border-dashed",
            )}
          >
            {viewModel.score == null ? "Not rated" : (
              <>
                Route score <span className="pharos-numeric">{viewModel.score}</span>
              </>
            )}
          </Badge>
        </ScoreBadgeWrapper>
      }
      visual={visual}
      verdict={verdict}
      chipRow={
        <>
          <Badge variant="outline" className={CHIP_CLASS}>
            {viewModel.sourceModeLabel}
          </Badge>
          <Badge variant="outline" className={CHIP_CLASS}>
            {viewModel.modelConfidenceLabel}
          </Badge>
          {stateChip ? (
            <Badge variant="outline" className={cn("text-xs", SEVERITY_TONE_CLASS.caution.pill)}>
              {stateChip}
            </Badge>
          ) : null}
        </>
      }
      folds={
        <>
          <RouteScoreBreakdown entry={entry} viewModel={viewModel} />
          <ModuleDisclosure label="Capacity, fees & confidence">
            <div className="mt-2 grid items-start gap-3 xl:grid-cols-2">
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <p className="pharos-label">
                  {viewModel.capacitySummary.title}
                </p>
                <p className="mt-1 text-sm font-medium">{viewModel.capacitySummary.headline}</p>
                <p className="mt-1 text-xs text-muted-foreground">{viewModel.capacitySummary.detail}</p>
                {viewModel.routeExitCorrelationLabel ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Exit correlation: <span className="text-foreground">{viewModel.routeExitCorrelationLabel}</span>
                  </p>
                ) : null}
                {viewModel.telemetryContext.length > 0 ? <MetadataBadgeList items={viewModel.telemetryContext} /> : null}
              </div>

              {/* Fee and confidence stack to balance the capacity column's height. */}
              <div className="grid content-start gap-3">
                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="pharos-label">Redemption fee</p>
                  <p className="mt-1 text-sm font-medium">{viewModel.feeSummary.headline}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{viewModel.feeSummary.detail}</p>
                  {viewModel.costScenarioContext.length > 0 ? (
                    <MetadataBadgeList items={viewModel.costScenarioContext} />
                  ) : null}
                </div>

                {viewModel.confidenceContext.length > 0 ? (
                  <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                    <p className="pharos-label">Confidence detail</p>
                    <MetadataBadgeList items={viewModel.confidenceContext} />
                    {viewModel.confidenceReasons.length > 0 ? (
                      <p className="mt-2 text-xs text-muted-foreground">{viewModel.confidenceReasons.join(". ")}</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {viewModel.filteredNotes.length > 0 ? (
              <div className="mt-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
                {viewModel.filteredNotes.join(". ")}
              </div>
            ) : null}
          </ModuleDisclosure>
        </>
      }
      footer={
        <EvidenceFooter
          notes={viewModel.resolutionSummary ? <p>{viewModel.resolutionSummary}</p> : undefined}
          notesCount={viewModel.resolutionSummary ? 1 : undefined}
          sources={viewModel.docSources.map((source) => ({
            label: source.label,
            url: source.url,
            note: source.supports ? `Supports ${source.supports}` : undefined,
          }))}
          sourcesFootnote={viewModel.docsProvenanceLabel ? <p>{viewModel.docsProvenanceLabel}</p> : null}
          reviewed={viewModel.docsReviewedAt ?? undefined}
        >
          {/* Live-data freshness as plain footer text on the left; the docs
              review date sits right. Amber follows the shared public verdict. */}
          <FreshnessIndicator
            updatedAtMs={health.dataUpdatedAt}
            staleAfterMs={healthInput.staleTime}
            health={health}
            labelPrefix="Updated"
            className="border-transparent bg-transparent px-0 py-0 text-xs font-normal"
          />
        </EvidenceFooter>
      }
    >
      {usageRows ? <ExitRouteUsage rows={usageRows} heading="How Exit uses this route" /> : null}
    </EvidenceModule>
  );
}
