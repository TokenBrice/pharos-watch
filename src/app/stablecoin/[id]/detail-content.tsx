"use client";

import { useDetailRail } from "@/hooks/use-is-mobile";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import type { ReactNode, Ref, RefObject } from "react";
import { ChartPie, Droplet, Flag, HeartPulse, Hourglass, Scale, Sparkles, Unlink } from "lucide-react";
import { AiSummary } from "@/components/ai-summary/ai-summary";
import { BackToSource } from "@/components/back-to-source";
import { NoticeStack, placeCoinNotices, ScopedDeadlineLink } from "@/components/coin-notice";
import { LongformScrollspyNav } from "@/components/longform-scrollspy-nav";
import { OpsStatusChip } from "@/components/ops-status-chip";
import { SafetyPublicationNotice } from "@/components/safety-scores/publication-notice";
import { useSafetyScoreFreshness } from "@/hooks/use-safety-score-freshness";
import { QueryFreshnessNotices } from "@/components/query-freshness-notices";
import { ContractDeployments } from "@/components/stablecoin-detail/contract-deployments";
import { KeyLinksCard } from "@/components/stablecoin-detail/key-links-card";
import { FrozenDataNote } from "@/components/stablecoin-detail/frozen-data-note";
import { FrozenStateBanner } from "@/components/stablecoin-detail/frozen-state-banner";
import { HeroCard, HeroCaseStudyCallout, HeroIdentityHeader } from "@/components/stablecoin-detail/hero-card";
import { MobileStickySummary } from "@/components/stablecoin-detail/mobile-sticky-summary";
import { ListingStateBanner } from "@/components/stablecoin-detail/listing-state-banner";
import { ParentVariantsCard } from "@/components/stablecoin-detail/parent-variants-card";
import { PriceTransparencyCard } from "@/components/stablecoin-detail/price-transparency-card";
import { AccessPosturePanel } from "@/components/stablecoin-detail/access-posture-panel";
import { BackingMetricsCard } from "./detail-lazy-sections";
import type { BackingMetricsInput } from "@/components/stablecoin-detail/backing-metrics-card";
import { ControlRoleTag } from "@/components/stablecoin-detail/control-role-tag";
import { EvidenceStateStrip } from "@/components/stablecoin-detail/evidence-module";
import { RailCard } from "@/components/stablecoin-detail/rail-card";
import { RegulatoryStandingCard } from "@/components/stablecoin-detail/regulatory-standing-card";
import { SECTION_SCROLL_MT } from "@/components/stablecoin-detail/section-title-class";
import { Badge } from "@/components/ui/badge";
import {
  deriveDataHealth,
  formatDataHealthTimestamp,
  isPublicWarning,
  mergeHealthStates,
  type DataHealthInfo,
} from "@/lib/data-health";
import { DATA_HEALTH_PRESETS } from "@/lib/data-health-config";
import type { StaleQuery } from "@/lib/stale-query";
import type { HeroPassportItemViewModel } from "@/lib/stablecoin-detail-passport";
import type { MechanismBackingView } from "@/lib/mechanism-backing";
import type { MechanismCollateralizationView } from "@/lib/mechanism-collateralization";
import type { MechanismReviewView } from "@/lib/mechanism-review";
import type { TransferReviewView } from "@/lib/transfer-review";
import { RailSafetySummary } from "@/components/stablecoin-detail/rail-safety-summary";
import { UnderlyingAssetCard } from "@/components/stablecoin-detail/underlying-asset-card";
import { TapeForCoinTeaser } from "@/components/tape/tape-for-coin-teaser";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import { useHydrated } from "@/hooks/use-hydrated";
import type { ReadyDetailViewModel } from "@/lib/stablecoin-detail-view-model-types";
import { useUtcDayNowMs } from "@/hooks/use-utc-day-clock";
import { formatLiveCardAsOf } from "@/lib/stablecoin-detail-hero-metrics";
import { alignAnchorAfterHydration, readLocationHashId, revealDeferredSectionsThroughAnchor } from "@/lib/anchor-reveal";
import { SiteSessionRequiredError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { buildStaticAiSummaryClaimValues } from "@shared/lib/ai-summary-claims";
import { formatElapsedSeconds } from "@shared/lib/format";
import { scoreToGrade } from "@shared/lib/report-card-core";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { AiSummaryClaimValues } from "@shared/types/editorial";
import {
  buildDetailSharedModules,
  type DetailSharedModules,
  type EvidenceIndexGroup,
  type EvidenceIndexRow,
} from "./detail-shared-modules";
import { DetailHistoryExploreSections } from "./detail-history-explore-sections";
import { activityZoneLabel, DetailLiquidityActivitySections } from "./detail-liquidity-activity-sections";
import { ActiveDepegOutlook, FeedbackModal } from "./detail-lazy-sections";
import { DetailRiskContextSections, type DetailFailureScenario } from "./detail-risk-context-sections";

// Labels use searchers' words (Google lists these tabs as in-page links); the
// zone ids stay fixed so existing deep links keep working. The Activity pill
// takes its per-coin label from `activityZoneLabel`.
const DETAIL_SECTIONS = [
  { id: "overview", label: "Risk", icon: Scale },
  { id: "how-it-breaks", label: "How it breaks", icon: Unlink },
  { id: "context", label: "Dependencies", icon: ChartPie },
  { id: "liquidity", label: "Supply & Liquidity", icon: Droplet },
  { id: "activity", label: "Yield & Blacklist", icon: HeartPulse },
  { id: "history", label: "History", icon: Hourglass },
  { id: "explore", label: "Explore", icon: Sparkles },
] as const;

const DETAIL_SECTION_IDS = DETAIL_SECTIONS.map((section) => section.id);

interface DetailContentProps {
  activeBannerId: string;
  activityGateRef: Ref<HTMLDivElement>;
  /** C1: server-rendered retained-ledger preview for the History panel. */
  depegHistoryPreview: ReactNode;
  exploreNextContent: ReactNode;
  feedbackOpen: boolean;
  sameTickerNotice?: ReactNode;
  /** Server-rendered safety answer, after the current evidence. */
  firstFoldContent?: ReactNode;
  /** The page heading; the visible identity title is the page's only h1. */
  heading?: string;
  heroRef: RefObject<HTMLDivElement | null>;
  historyActive: boolean;
  historyGateRef: Ref<HTMLDivElement>;
  initialRedeemability?: HeroPassportItemViewModel | null;
  mechanismBacking: MechanismBackingView | null;
  mechanismCollateralization: MechanismCollateralizationView | null;
  mechanismReview: MechanismReviewView | null;
  /** The variant parent's `deriveLiquidationEngine` result, computed server-side. */
  parentLiquidationEngine: boolean | null;
  /** A pure or savings pass-through wrapper's parent, built server-side, for the Backing KPI look-through. */
  backingParent: NonNullable<BackingMetricsInput["parent"]> | null;
  transferReview: TransferReviewView | null;
  /** The coin's publishable failure scenario; null drops the pill and the section. */
  failureScenario: DetailFailureScenario | null;
  onActiveBannerChange: (id: string) => void;
  onFeedbackOpenChange: (open: boolean) => void;
  overviewGateRef: Ref<HTMLElement>;
  viewModel: ReadyDetailViewModel;
}

/** The producer generation, never the browser's request receipt; unknown hides the stamp. */
function detailSnapshotProvenance(queries: ReadyDetailViewModel["staleQueries"]): {
  updatedAtMs: number;
  dailySnapshot: boolean;
} {
  const lane = queries.find((query) => query.label === "Detail snapshot");
  const updatedAt = lane?.meta?.updatedAt;
  return {
    updatedAtMs: updatedAt != null && updatedAt > 0 ? updatedAt * 1000 : 0,
    dailySnapshot: lane?.dailySnapshot === true,
  };
}

/** Matches `StaleDataBanner`'s unsettled-query exclusion so the header ops chip evaluates the exact same lanes. */
function isSecondaryQueryUnsettled(query: StaleQuery): boolean {
  if (query.error) return false;
  if (query.awaitingLiveRead) return true;
  if (query.hasData ?? query.dataUpdatedAt > 0) return false;
  return query.isLoading ?? query.dataUpdatedAt === 0;
}

function formatSecondaryAffectedLabels(labels: string[]): string {
  if (labels.length === 0) return "datasets";
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  const more = labels.length - 2;
  return `${labels[0]}, ${labels[1]}, and ${more} more ${more === 1 ? "dataset" : "datasets"}`;
}

/**
 * Secondary refresh and staleness notices consolidate into a single header
 * `OpsStatusChip` next to `Updated Xh ago`, so API pipeline warnings never
 * visually collide with amber holder-deadline notices below the hero card.
 */
function DetailSecondaryOpsChip({
  queries,
  supplyError,
  hasSupplyHistory,
  onRetry,
}: {
  queries: readonly StaleQuery[];
  supplyError: unknown | null | undefined;
  hasSupplyHistory: boolean;
  onRetry: () => void;
}) {
  const hydrated = useHydrated();
  const inputs = queries
    .filter((query) => !isSecondaryQueryUnsettled(query))
    .map((query) => {
      const preset = query.preset ? DATA_HEALTH_PRESETS[query.preset] : null;
      return {
        query,
        label: query.label ?? preset?.label ?? "Data",
        dataUpdatedAt: query.dataUpdatedAt,
        staleTime: query.staleTime ?? preset?.staleTime ?? 15 * 60_000,
        hasData: query.hasData ?? query.dataUpdatedAt > 0,
        error: query.error,
        meta: query.meta ?? null,
        catchUp: query.catchUp,
      };
    });
  const nowMs = useFreshnessBoundary(inputs);
  const derived: DataHealthInfo[] = inputs.map(({ query, ...input }) =>
    deriveDataHealth(input, nowMs ?? query.dataUpdatedAt),
  );
  const hasBlockingSupplyError = Boolean(supplyError) && !hasSupplyHistory;
  const supplyAlreadyIncluded = queries.some((query) => query.error === supplyError);
  if (hasBlockingSupplyError && !supplyAlreadyIncluded) {
    derived.push(
      deriveDataHealth(
        {
          label: "Supply history",
          dataUpdatedAt: 0,
          staleTime: 15 * 60_000,
          hasData: false,
          error: supplyError,
          meta: null,
        },
        nowMs ?? 0,
      ),
    );
  }

  const publicEntries = derived.filter(isPublicWarning);
  if (publicEntries.length === 0) return null;

  const merged = mergeHealthStates(publicEntries);

  const errorEntries = publicEntries.filter((entry) => entry.state === "error");
  const unavailableEntries = publicEntries.filter((entry) => entry.state === "unavailable");
  const staleEntries = publicEntries.filter((entry) => entry.state === "stale");
  const messages: string[] = [];
  if (errorEntries.length > 0) {
    messages.push(`Could not refresh ${formatSecondaryAffectedLabels(errorEntries.map((entry) => entry.label))}.`);
  }
  if (unavailableEntries.length > 0) {
    const labels = unavailableEntries.map((entry) => entry.label);
    messages.push(`${formatSecondaryAffectedLabels(labels)} ${labels.length === 1 ? "has" : "have"} not populated yet.`);
  }
  if (staleEntries.length > 0) {
    const worstAge = staleEntries.reduce<number | null>((max, item) => {
      if (item.ageMs == null) return max;
      return max == null ? item.ageMs : Math.max(max, item.ageMs);
    }, null);
    messages.push(
      `${formatSecondaryAffectedLabels(staleEntries.map((entry) => entry.label))} last refreshed over ${worstAge != null ? formatElapsedSeconds(worstAge / 1000) : "unknown"} ago.`,
    );
  }

  const chipLabel =
    merged.state === "error"
      ? "Partial refresh"
      : merged.state === "unavailable"
        ? "Data pending"
        : "Older snapshot";
  const title =
    merged.state === "error"
      ? "Refresh failed"
      : merged.state === "unavailable"
        ? "Waiting for initial data"
        : "Showing an older snapshot";
  const reasonCodes = publicEntries.map(
    (entry) => entry.meta?.reason ?? entry.degradationReason ?? entry.state,
  );
  const stateGroups = [errorEntries, unavailableEntries, staleEntries].filter((group) => group.length > 0);
  const formatTimestamp = (timestamp: number) =>
    formatDataHealthTimestamp(timestamp, hydrated ? undefined : "en-US", hydrated ? undefined : "UTC");
  const lastSuccessfulText =
    stateGroups.length === 1 && merged.latestUpdatedAt != null
      ? `Last successful update: ${formatTimestamp(merged.latestUpdatedAt)}`
      : null;

  return (
    <span data-nosnippet="" data-secondary-ops-chip="" data-health-state={merged.state} className="inline-flex">
      <OpsStatusChip label={chipLabel} reasonCodes={reasonCodes}>
        <p className="font-medium text-foreground">{title}</p>
        <p className="text-muted-foreground">{messages.join(" ")}</p>
        {lastSuccessfulText ? <p className="text-2xs text-muted-foreground">{lastSuccessfulText}</p> : null}
        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={onRetry}
            className="pharos-focus-ring rounded-md border border-border/70 bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border hover:bg-muted/60"
          >
            Retry
          </button>
          <Link href="/status/" className="text-xs text-brand-accent-text underline-offset-2 hover:underline">
            Status page
          </Link>
        </div>
      </OpsStatusChip>
    </span>
  );
}

function DetailIdentity({
  safetyEvidence,
  sectionPicker,
  heading,
  heroModel,
  onOpenFeedback,
  viewModel,
}: {
  safetyEvidence: ReturnType<typeof useSafetyScoreFreshness>;
  sectionPicker: ReactNode;
  heading?: string;
  heroModel: ReadyDetailViewModel["hero"];
  onOpenFeedback: () => void;
  viewModel: ReadyDetailViewModel;
}) {
  const snapshot = detailSnapshotProvenance(viewModel.staleQueries);
  // A read blocked only by a missing browser session leaves the dated snapshot
  // standing: the header chip discloses it, so no banner pushes the h1 down.
  const snapshotDated = snapshot.updatedAtMs > 0;
  const [leadQueries, secondaryQueries] = useMemo(() => {
    const inChip = (query: ReadyDetailViewModel["staleQueries"][number]) =>
      query.secondary === true || (snapshotDated && query.error instanceof SiteSessionRequiredError);
    return [viewModel.staleQueries.filter((query) => !inChip(query)), viewModel.staleQueries.filter(inChip)];
  }, [snapshotDated, viewModel.staleQueries]);
  return (
    <>
      {/* The identity header's visible title is the page's only h1. */}
      <BackToSource className="mb-2" />
      {/* Only page-defining lanes warn above the identity; supplemental lanes
          consolidate into the header OpsStatusChip beside Updated Xh ago. */}
      <QueryFreshnessNotices
        error={null}
        onRetry={viewModel.handleRetryAll}
        queries={leadQueries}
      />
      <SafetyPublicationNotice evidence={safetyEvidence} />
      <HeroIdentityHeader
        heading={heading}
        model={heroModel}
        onOpenFeedback={onOpenFeedback}
        gradeRead={viewModel.gradeRead}
        updatedAtMs={snapshot.updatedAtMs}
        dailySnapshot={snapshot.dailySnapshot}
        liveAsOf={formatLiveCardAsOf(viewModel.reportCardsResponse?.updatedAt)}
        sectionPicker={sectionPicker}
        opsStatusSlot={
          <DetailSecondaryOpsChip
            queries={secondaryQueries}
            supplyError={viewModel.supplyError}
            hasSupplyHistory={viewModel.supplyHistory.length > 0}
            onRetry={viewModel.handleRetryAll}
          />
        }
      />
    </>
  );
}

/**
 * Mirrors `ContagionSnapshot`'s empty rule from the same report-cards
 * response: a variant relationship card, a published dependency edge touching
 * the coin between two published cards, or a published dependency disclosure.
 * Without any of them the Context zone holds only the below-xl reference cards.
 */
function hasContextZoneContent(viewModel: ReadyDetailViewModel, hasVariantCard: boolean): boolean {
  if (hasVariantCard) return true;
  const response = viewModel.reportCardsResponse;
  if (!response) return false;
  const cards = "neighborhood" in response ? response.neighborhood : response.cards;
  const cardIds = new Set(cards.map((card) => card.id));
  const hasEdge = response.dependencyGraph.edges.some(
    (edge) => (edge.from === viewModel.id || edge.to === viewModel.id) && cardIds.has(edge.from) && cardIds.has(edge.to),
  );
  const focusCard = response.cards.find((card) => card.id === viewModel.id);
  return hasEdge
    || (focusCard?.dependencies.roles?.length ?? 0) > 0
    || (focusCard?.dependencyCoverage?.length ?? 0) > 0;
}

function DetailNavigation({
  sections,
  heroRef,
  jumpRef,
  onActiveChange,
  onBeforeAlign,
  viewModel,
}: {
  sections: readonly { id: string; label: string; icon: typeof Scale }[];
  heroRef: RefObject<HTMLDivElement | null>;
  jumpRef: RefObject<((id: string) => void) | null>;
  onActiveChange: (id: string) => void;
  onBeforeAlign: (sectionId: string) => void;
  viewModel: ReadyDetailViewModel;
}) {
  return (
    <LongformScrollspyNav
      sections={sections}
      jumpRef={jumpRef}
      summarySlot={
        <MobileStickySummary
          coin={viewModel.coin}
          coinData={viewModel.coinData}
          pegRef={viewModel.pegRef}
          logoSrc={viewModel.logoSrc}
          reportCard={viewModel.reportCard ?? null}
          observeTarget={heroRef}
        />
      }
      navAriaLabel="Stablecoin detail section navigation"
      emphasis="pill-tabs"
      onActiveChange={onActiveChange}
      onBeforeAlign={onBeforeAlign}
      // A band of page background behind the pills, so scrolled content never
      // shows through beside them: the spread shadow paints the band and the
      // clip keeps it to the bar's height (a shadow never adds scroll
      // overflow, unlike a wider pseudo-element). Full bleed below xl; at xl
      // the clip stops at the column's right edge so the band never paints
      // over the summary rail beside it.
      className="mt-2 bg-background py-1.5 sm:py-2 shadow-[0_0_0_100vmax_var(--background)] [clip-path:inset(0_-100vmax)] lg:top-[calc(env(safe-area-inset-top)+3px+3.5rem)] lg:w-full lg:max-w-none lg:[&>div]:justify-center lg:[&_nav]:flex-none xl:[clip-path:inset(0_0_0_-100vmax)]"
    />
  );
}

/**
 * The completed Evidence index (plan §5, decision S9): one row per main-column
 * evidence module, in pillar order, with its published score or verdict chip
 * and the Control limiting-input flag. Each row links to the module's single
 * in-flow mount; the bounded re-alignment absorbs lazy sections settling above
 * the target, and focus moves to the module heading.
 */
/**
 * The evidence module currently under the reader's eye, so the bottom-pinned
 * index doubles as an "on this page" navigator. Lazy modules mount after the
 * first scan, so the observer re-scans for anchors it has not seen yet.
 */
function useActiveEvidenceAnchor(anchorIds: readonly string[], rootRef: RefObject<HTMLDivElement | null> | null): string | null {
  const [active, setActive] = useState<string | null>(null);
  const key = anchorIds.join("|");
  useEffect(() => {
    const root = rootRef?.current;
    if (!root || typeof IntersectionObserver === "undefined" || !key) return;
    const ids = key.split("|");
    const tops = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) tops.set(entry.target.id, entry.boundingClientRect.top);
          else tops.delete(entry.target.id);
        }
        let best: string | null = null;
        let bestTop = Number.POSITIVE_INFINITY;
        for (const [id, top] of tops) {
          if (top < bestTop) {
            best = id;
            bestTop = top;
          }
        }
        setActive(best);
      },
      // A module counts as "current" while it crosses the upper-middle band.
      { rootMargin: "-25% 0px -55% 0px" },
    );
    const observed = new Map<string, Element>();
    const scan = () => {
      for (const id of ids) {
        const element = document.getElementById(id);
        const previous = observed.get(id);
        if (element === previous) continue;
        if (previous) observer.unobserve(previous);
        observed.delete(id);
        tops.delete(id);
        if (element) {
          observed.set(id, element);
          observer.observe(element);
        }
      }
    };
    scan();
    const changes = new MutationObserver(scan);
    changes.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
    };
  }, [key, rootRef]);
  return active;
}

function RailEvidenceIndex({ groups, rootRef }: {
  groups: readonly EvidenceIndexGroup[];
  rootRef: RefObject<HTMLDivElement | null> | null;
}) {
  const anchorIds = useMemo(() => groups.flatMap((group) => group.rows.map((row) => row.anchorId)), [groups]);
  const activeAnchor = useActiveEvidenceAnchor(anchorIds, rootRef);
  if (groups.length === 0) return null;
  return (
    <RailCard title="Evidence index" ariaLabel="Evidence index">
      <div className="space-y-3 px-4 pb-4">
        {groups.map((group) => (
          <div key={group.pillar}>
            <p className="pharos-label pb-1">{group.label}</p>
            <ul className="divide-y divide-border/40">
              {group.rows.map((row) => (
                <RailEvidenceIndexRow key={row.key} row={row} active={row.anchorId === activeAnchor} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </RailCard>
  );
}

/**
 * Title left, never truncated; the score or verdict chip and the limiting tag
 * right. When both cannot share the 22rem line, the meta group wraps under
 * the title, right-aligned, instead of clipping the module name. The current
 * row changes colour, never weight, so it keeps its width and never re-wraps.
 */
function RailEvidenceIndexRow({ row, active = false }: { row: EvidenceIndexRow; active?: boolean }) {
  return (
    <li>
      <a
        href={`#${row.anchorId}`}
        aria-current={active ? "location" : undefined}
        onClick={(event) => {
          event.preventDefault();
          window.history.pushState(null, "", `#${row.anchorId}`);
          alignAnchorAfterHydration(row.anchorId, true, { focus: true });
        }}
        className={cn(
          "pharos-focus-ring group -mx-2 flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-sm transition-colors",
          active ? "bg-muted/70" : "hover:bg-muted/40",
        )}
      >
        <span className={cn("underline-offset-2 group-hover:underline", active ? "text-foreground" : "text-foreground/85")}>{row.title}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {row.chip ? (
            <Badge variant="outline" className={cn("text-2xs font-medium", row.chip.toneClass)}>
              {row.chip.label}
            </Badge>
          ) : null}
          {/* One limiting grammar across the dossier; its text joins the link name. */}
          {row.limiting ? <ControlRoleTag role="limiting" size="compact" /> : null}
        </span>
      </a>
    </li>
  );
}

function DetailSummaryRail({
  rootRef,
  heroModel,
  sharedModules,
  transferReview,
  viewModel,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  heroModel: ReadyDetailViewModel["hero"];
  sharedModules: DetailSharedModules;
  transferReview: TransferReviewView | null;
  viewModel: ReadyDetailViewModel;
}) {
  const desktop = useDetailRail();
  const hasPriceTransparency = viewModel.coinData.price != null || Boolean(viewModel.coinData.nominalPriceReference) || Boolean(viewModel.dexPriceCheck);
  // The live card's own clock, so the rail Safety card keeps its dated line
  // (and its height) once the live card replaces the dated release grade.
  const liveSafetyAsOf = formatLiveCardAsOf(viewModel.reportCardsResponse?.updatedAt);
  // Hold the Backing KPI footprint while live reserve evidence is pending, and
  // keep a footprint once shown: collapsing it would shift the rail below. A
  // read already settled without a KPI at mount never shows the card.
  const reservesPending = viewModel.featureStates.reserves.status === "loading" || viewModel.featureStates.reserves.status === "deferred";
  const [reservesStartedPending] = useState(reservesPending);
  // A compact companion that reads in normal flow from the top: Safety Score
  // first, then high-intent holder reference cards (Contracts, Key links), then
  // structural risk companions (Backing KPI, Access posture, Regulatory, Price
  // Transparency, Recent activity), then the Evidence index. The rail is
  // bottom-anchored sticky (it sits at the end of its grid cell and `bottom`
  // pulls it up into view): it scrolls with the page until its last card
  // reaches the viewport bottom, then rides there, so the Evidence index stays
  // a jump list with verdicts for the whole dossier instead of leaving an empty
  // column. Before hydration only the Safety card exists, so it holds the top of
  // the cell instead of painting low and jumping. Never `top`-sticky, never a nested scroll container. The metric
  // cards are anchor twins of their in-flow `xl:hidden` copies; evidence
  // modules live once, in their board.
  return (
    <aside aria-label="Coin summary rail" className={cn("hidden min-w-0 xl:block", desktop ? "xl:sticky xl:bottom-4 xl:self-end" : "xl:self-start")}>
      <div className="space-y-4">
        <RailSafetySummary
          items={heroModel.signalRailItems}
          navToken={viewModel.isNavToken}
          frozen={viewModel.coin.status === "frozen"}
          tokenizedFund={isActiveStablecoinMeta(viewModel.coin) && isClientTokenizedFundId(viewModel.coin.id)}
          gradeRead={viewModel.gradeRead}
          liveAsOf={liveSafetyAsOf}
          card={viewModel.reportCard ?? null}
        />
        {/* During SSR (desktop === null), the single canonical in-flow DOM owns
            all contracts, links, reserves and anchors so static HTML carries
            zero duplicate rail markup. On xl+ clients, mount secondary rail
            cards once matchMedia resolves true inside the reserved 22rem track. */}
        {desktop === true && <>
          {(viewModel.coin.contracts?.length ?? 0) > 0 ? (
            <ContractDeployments coinId={viewModel.coin.id} contracts={viewModel.coin.contracts ?? []} compact />
          ) : null}
          <KeyLinksCard meta={viewModel.coin} />
          {/* The loading placeholders reserve their card's footprint; a loaded
              card takes its own height, so the rail never shows a blank gap. */}
          {sharedModules.backingMetrics || (viewModel.coin.liveReservesConfig && (reservesPending || reservesStartedPending)) ? (
            <div className={sharedModules.backingMetrics ? undefined : "min-h-64"} data-rail-slot="collateralization">
              {sharedModules.backingMetrics ? <BackingMetricsCard view={sharedModules.backingMetrics} anchorTwin /> : (
                <RailCard title="Collateralization" ariaLabel="Collateralization">
                  <p className="px-4 pb-4 text-xs text-muted-foreground">
                    {reservesPending
                      ? "Waiting for reserve evidence."
                      : viewModel.featureStates.reserves.status === "unavailable"
                        ? "Reserve collateralization could not be loaded."
                        : "No collateralization ratio is available from the current reserve read."}
                  </p>
                </RailCard>
              )}
            </div>
          ) : null}
          {sharedModules.accessRows.length > 0 || viewModel.gradeRead === "pending" ? (
            <div className={sharedModules.accessRows.length > 0 ? undefined : "min-h-48"} data-rail-slot="access">
              {sharedModules.accessRows.length > 0 ? (
                <AccessPosturePanel variant="rail" rows={sharedModules.accessRows} review={transferReview} />
              ) : (
                <RailCard title="Access posture" ariaLabel="Access posture">
                  <p className="px-4 pb-4 text-xs text-muted-foreground"><span data-nosnippet>Loading published access posture…</span></p>
                </RailCard>
              )}
            </div>
          ) : null}
          {sharedModules.regulatoryStanding ? (
            <RegulatoryStandingCard view={sharedModules.regulatoryStanding} anchorTwin />
          ) : sharedModules.regulatoryNotReviewed ? (
            <div data-anchor-twin="jurisdiction" className={SECTION_SCROLL_MT}>
              <EvidenceStateStrip title="Regulatory standing" state="not-reviewed" density="rail" />
            </div>
          ) : null}
          {hasPriceTransparency ? (
            <div data-anchor-twin="price">
              <div data-anchor-twin="price-transparency">
                <PriceTransparencyCard
                  coinData={viewModel.coinData}
                  pegCurrency={viewModel.coin.flags.pegCurrency}
                  pegRef={viewModel.pegRef}
                  consensusSources={viewModel.consensusSources}
                  agreeSources={viewModel.agreeSources}
                  dexPriceCheck={viewModel.dexPriceCheck}
                  navToken={viewModel.isNavToken}
                  compact
                />
              </div>
            </div>
          ) : null}
          <div data-anchor-twin="coin-timeline"><TapeForCoinTeaser coinId={viewModel.id} supplyUsd={viewModel.mcap} /></div>
        </>}
        {desktop !== null && <RailEvidenceIndex groups={sharedModules.evidenceIndex} rootRef={desktop ? rootRef : null} />}
      </div>
    </aside>
  );
}

export function DetailContent({
  activeBannerId,
  activityGateRef,
  depegHistoryPreview,
  exploreNextContent,
  feedbackOpen,
  firstFoldContent = null,
  sameTickerNotice = null,
  heading,
  heroRef,
  historyActive,
  historyGateRef,
  initialRedeemability = null,
  mechanismBacking,
  mechanismCollateralization,
  mechanismReview,
  parentLiquidationEngine,
  backingParent,
  transferReview,
  failureScenario,
  onActiveBannerChange,
  onFeedbackOpenChange,
  overviewGateRef,
  viewModel,
}: DetailContentProps) {
  const detailRootRef = useRef<HTMLDivElement | null>(null);
  const prepareAnchor = useCallback((sectionId: string) => {
    revealDeferredSectionsThroughAnchor(sectionId, DETAIL_SECTION_IDS, detailRootRef.current);
  }, []);
  // The scrollspy owns its top-level hashes. Nested direct links need the
  // same bounded alignment after hydration, not only disclosure reveal.
  useEffect(() => {
    const hash = readLocationHashId();
    if (hash && !DETAIL_SECTIONS.some((section) => section.id === hash)) {
      return alignAnchorAfterHydration(hash, true, { beforeAlign: () => prepareAnchor(hash) });
    }
  }, [prepareAnchor]);
  const jumpRef = useRef<((id: string) => void) | null>(null);
  const heroModel = viewModel.hero;
  const safetyEvidence = useSafetyScoreFreshness(viewModel.reportCardsResponse);
  const frozenNote = viewModel.coin.status === "frozen" && viewModel.coin.frozenAt
    ? <FrozenDataNote frozenAt={viewModel.coin.frozenAt} />
    : null;
  const variantRelationshipCard = viewModel.variantParent && viewModel.coin.variantKind ? (
    <UnderlyingAssetCard
      parent={viewModel.variantParent}
      kind={viewModel.coin.variantKind}
      siblings={viewModel.variantSiblings}
    />
  ) : viewModel.childVariants.length > 0 ? (
    <ParentVariantsCard variants={viewModel.childVariants} />
  ) : null;
  // Board headings, control roles, the Backing KPI and the Evidence index:
  // built once, read by the pillar boards and the xl rail alike.
  const sharedModules = useMemo(() => buildDetailSharedModules({
    mechanismBacking,
    backingParent,
    mechanismCollateralization,
    mechanismReview,
    viewModel,
  }), [mechanismBacking, backingParent, mechanismCollateralization, mechanismReview, viewModel]);
  // A collateral or hedge-coverage ratio read against par is the mechanism's
  // own headline figure, so it earns the hero's fourth cell.
  const backingHeadline = sharedModules.backingMetrics?.visual?.kind === "coverage-ratio"
    ? sharedModules.backingMetrics
    : null;
  const frozen = viewModel.coin.status === "frozen";
  // A live (non-archived, fixed-peg) depeg puts the resolver outlook first.
  const activeDepeg = !frozen && !viewModel.isNavToken && viewModel.pegScoreResult?.activeDepeg === true;
  // The coin's notices by place in the coin-state precedence; the live outlook supersedes non-danger
  // depeg notices. Before hydration, use the deterministic snapshot/dataset clock so already-spent
  // deadlines stay retired on SSR instead of shifting across the hero after hydration.
  const dayNowMs = useUtcDayNowMs();
  const snapshotUpdatedAtMs = detailSnapshotProvenance(viewModel.staleQueries).updatedAtMs;
  const fallbackNoticeNowMs = snapshotUpdatedAtMs > 0 ? snapshotUpdatedAtMs : (heroModel.savedGrade?.asOfMs ?? null);
  const noticeNowMs = dayNowMs ?? fallbackNoticeNowMs;
  const notices = placeCoinNotices(viewModel.coin.notices, { liveDepeg: activeDepeg, nowSec: noticeNowMs === null ? null : noticeNowMs / 1000 });
  // While a current danger or paused notice is open the editorial note folds: it may not reflect it.
  const openNotice = frozen ? null : notices.critical[0] ?? notices.paused[0] ?? null;
  const heroKeyMetric = backingHeadline
    ? {
        key: "backing-ratio",
        label: backingHeadline.title,
        mobileLabel: backingHeadline.title === "Collateralization" ? "Collateral" : backingHeadline.title,
        value: backingHeadline.headline.value,
        subValue: backingHeadline.headline.basis,
        colorClass: "text-foreground",
        // The xl rail's Backing KPI shows the same ratio beside the hero: once per fold.
        railTwin: true,
      }
    : null;
  const hasVariantCard = variantRelationshipCard !== null;
  const contextHasContent = useMemo(
    () => hasContextZoneContent(viewModel, hasVariantCard),
    [viewModel, hasVariantCard],
  );
  // Both entry points use the same mounted zones and the same alignment handler.
  const sections = DETAIL_SECTIONS.filter((section) => {
    if (section.id === "activity") return viewModel.hasYieldSection || viewModel.hasBlacklist;
    if (section.id === "context") return contextHasContent;
    if (section.id === "how-it-breaks") return failureScenario !== null;
    return true;
  }).map((section) => (section.id === "activity" ? { ...section, label: activityZoneLabel(viewModel) } : section));
  // Registered AI-summary claim tokens resolve against the same live values the
  // hero and report card render; pillar grades use the breakdown's scoreToGrade.
  // While the live card is pending (the prerender included) or its read failed,
  // the grade and DEWS band read the same dated release values the hero shows. Tokenized funds are not graded on
  // the Safety Score scale, so report-card claims stay null and any stale
  // grade-claiming summary withholds cleanly.
  const isTokenizedFund = isClientTokenizedFundId(viewModel.coin.id);
  const card = isTokenizedFund ? null : viewModel.reportCard;
  const savedGrade = isTokenizedFund ? null : heroModel.savedGrade;
  const pegScore = viewModel.isNavToken ? null : viewModel.pegScoreResult?.pegScore ?? null;
  const staticClaimValues = buildStaticAiSummaryClaimValues(viewModel.coin);
  const claimValues: AiSummaryClaimValues = {
    "report-card.grade": card?.grade ?? savedGrade?.grade ?? null,
    "report-card.score": card?.score ?? savedGrade?.score ?? null,
    "report-card.pillars.backing.grade": card ? scoreToGrade(card.pillars.backing.score) : null,
    "report-card.pillars.backing.score": card?.pillars.backing.score ?? null,
    "report-card.pillars.exit.grade": card ? scoreToGrade(card.pillars.exit.score) : null,
    "report-card.pillars.exit.score": card?.pillars.exit.score ?? null,
    "report-card.pillars.control.grade": card ? scoreToGrade(card.pillars.control.score) : null,
    "report-card.pillars.control.score": card?.pillars.control.score ?? null,
    "peg-summary.grade": pegScore == null ? null : scoreToGrade(pegScore),
    "peg-summary.score": pegScore,
    "stablecoin.circulating-usd": viewModel.mcap,
    "stablecoin.chain-count": staticClaimValues["stablecoin.chain-count"] ?? null,
    "compliance.mica-status": staticClaimValues["compliance.mica-status"] ?? null,
    "stress-signals.dews-band": viewModel.isNavToken ? null : viewModel.stressSignal?.band ?? heroModel.savedDewsBand ?? null,
    "reserves.top-share-pct":
      viewModel.reserves && !viewModel.reserves.estimated && viewModel.reserves.reserves.length > 0
        ? Math.max(...viewModel.reserves.reserves.map((slice) => slice.pct))
        : null,
  };

  return (
    <div ref={detailRootRef}>
      <DetailIdentity
        safetyEvidence={safetyEvidence}
        sectionPicker={
          <select
            aria-label="Jump to dossier section"
            className="pharos-focus-ring min-h-11 w-24 rounded-full border border-border/70 bg-card px-2 text-sm font-medium lg:min-h-9 lg:rounded-md"
            value=""
            onChange={(event) => jumpRef.current?.(event.target.value)}
          >
            <option value="" disabled>Sections</option>
            {sections.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            {viewModel.coin.contracts?.length ? <option value="contracts">Contracts</option> : null}
          </select>
        }
        heading={heading}
        heroModel={heroModel}
        onOpenFeedback={() => onFeedbackOpenChange(true)}
        viewModel={viewModel}
      />
      {sameTickerNotice}
      <div className="mt-2 sm:mt-4 xl:grid xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start xl:gap-6">
        <div className="min-w-0">
          <div ref={heroRef} className="space-y-2 sm:space-y-4">
            {/* The identity names the leading state. Keep urgent instructions
                expanded, then the quote, then the longer incident analysis. */}
            {frozen && viewModel.coin.obituary && viewModel.coin.frozenAt ? (
              <FrozenStateBanner
                symbol={viewModel.coin.symbol}
                frozenAt={viewModel.coin.frozenAt}
                obituary={viewModel.coin.obituary}
              />
            ) : null}
            <ListingStateBanner coin={viewModel.coin} />
            {/* A frozen coin's past danger notice follows its obituary as a muted record. */}
            <NoticeStack notices={notices.critical} archive={frozen} fallbackNowMs={fallbackNoticeNowMs} />
            {frozen ? null : <NoticeStack notices={notices.paused} fallbackNowMs={fallbackNoticeNowMs} />}
            {frozen ? null : <ScopedDeadlineLink notices={notices.rest} nowMs={dayNowMs} />}
            <HeroCard model={heroModel} keyMetric={heroKeyMetric} initialRedeemability={initialRedeemability} />
            {activeDepeg ? (
              <ActiveDepegOutlook stablecoinId={viewModel.id} symbol={viewModel.coin.symbol} deviationBps={viewModel.deviationBps} />
            ) : null}
            {/* Deadlines, standing caveats and info, then resolved history. A
                frozen archive keeps its non-danger notices in its Risk-zone record. */}
            {!frozen && notices.rest.length > 0 ? (
              <div id="holder-notices" tabIndex={-1} className={SECTION_SCROLL_MT}>
                <NoticeStack notices={notices.rest} fallbackNowMs={fallbackNoticeNowMs} />
              </div>
            ) : null}
          </div>
          <DetailNavigation
            sections={sections}
            heroRef={heroRef}
            jumpRef={jumpRef}
            onActiveChange={onActiveBannerChange}
            onBeforeAlign={prepareAnchor}
            viewModel={viewModel}
          />
          <div className="text-sm leading-relaxed text-muted-foreground">
            {viewModel.coin.oneLiner && (!viewModel.summary || viewModel.id === "usdc-circle" || viewModel.id === "usdt-tether") ? <p className="mt-3">{viewModel.coin.oneLiner}</p> : null}
            {firstFoldContent}
          </div>
          {heroModel.caseStudyCallout ? (
            <div className="mt-4"><HeroCaseStudyCallout callout={heroModel.caseStudyCallout} /></div>
          ) : null}
          {viewModel.summary ? (
            <div className="mt-4">
              <AiSummary {...viewModel.summary} claimValues={claimValues} openNotice={openNotice} />
            </div>
          ) : null}
          <div className="mt-4 min-w-0 space-y-6">
            <DetailRiskContextSections
              activeBannerId={activeBannerId}
              contextHasContent={contextHasContent}
              frozenNote={frozenNote}
              mechanismBacking={mechanismBacking}
              parentLiquidationEngine={parentLiquidationEngine}
              sharedModules={sharedModules}
              failureScenario={failureScenario}
              transferReview={transferReview}
              overviewGateRef={overviewGateRef}
              variantRelationshipCard={variantRelationshipCard}
              viewModel={viewModel}
            />
            <DetailLiquidityActivitySections
              activeBannerId={activeBannerId}
              activityGateRef={activityGateRef}
              frozenNote={frozenNote}
              viewModel={viewModel}
            />
            <DetailHistoryExploreSections
              safetyCurrent={!!safetyEvidence?.withinBudget && !safetyEvidence.held}
              activeBannerId={activeBannerId}
              depegHistoryPreview={depegHistoryPreview}
              exploreNextContent={exploreNextContent}
              frozenNote={frozenNote}
              historyActive={historyActive}
              historyGateRef={historyGateRef}
              viewModel={viewModel}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-4 text-xs text-muted-foreground">
              <span>Spot stale metadata, a wrong contract, or a missing reserve disclosure?</span>
              <button
                type="button"
                onClick={() => onFeedbackOpenChange(true)}
                className="pharos-focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border/70 bg-card px-3 text-xs font-medium text-foreground/85 transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground lg:min-h-8"
              >
                <Flag className="size-3.5" aria-hidden="true" />
                Report issue
              </button>
            </div>
          </div>
        </div>
        <DetailSummaryRail
          rootRef={detailRootRef}
          heroModel={heroModel}
          sharedModules={sharedModules}
          transferReview={transferReview}
          viewModel={viewModel}
        />
      </div>
      {feedbackOpen ? (
        <FeedbackModal
          open={feedbackOpen}
          onOpenChange={onFeedbackOpenChange}
          defaultType="data-correction"
          stablecoinId={viewModel.coin.id}
          stablecoinName={viewModel.coin.name}
          pegValue={isObservedPrice(viewModel.coinData) && viewModel.coinData.price != null ? `$${viewModel.coinData.price.toFixed(6)}` : undefined}
        />
      ) : null}
    </div>
  );
}
