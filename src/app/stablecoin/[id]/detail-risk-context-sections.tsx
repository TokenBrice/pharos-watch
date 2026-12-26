"use client";

import { oracleModuleSize } from "@/components/stablecoin-detail/oracle-module-size";
import { useDetailRail } from "@/hooks/use-is-mobile";
import { Suspense, type ReactNode, type Ref } from "react";
import { ChartPie, Unlink } from "lucide-react";
import { NoticeStack, placeCoinNotices } from "@/components/coin-notice";
import { AccessPosturePanel } from "@/components/stablecoin-detail/access-posture-panel";
import { CustodyModule } from "@/components/stablecoin-detail/custody-card";
import { EvidenceStateStrip } from "@/components/stablecoin-detail/evidence-module";
import type { FailureScenarioSelection } from "@/components/stablecoin-detail/failure-scenario/scenario-model";
import { DependencyContextShell } from "@/components/stablecoin-detail/dependency-context-shell";
import { NoHolderRouteSection } from "@/components/stablecoin-detail/redemption-route-evidence";
import { RegulatoryStandingCard } from "@/components/stablecoin-detail/regulatory-standing-card";
import type {
  PillarEvidenceAnchors,
  PillarEvidenceBoardVisibility,
} from "@/components/stablecoin-detail/safety-score-v9-breakdown";
import { SectionBanner } from "@/components/stablecoin-detail/section-banner";
import { TokenizedFundPanel } from "@/components/stablecoin-detail/tokenized-fund-panel";
import { DETAIL_MODULE_TITLE_CLASS, SECTION_SCROLL_MT } from "@/components/stablecoin-detail/section-title-class";
import { IntentLink } from "@/components/intent-link";
import { LazySection } from "@/components/lazy-section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { ReadyDetailViewModel } from "@/lib/stablecoin-detail-view-model-types";
import { useHydrated } from "@/hooks/use-hydrated";
import { useUtcDayNowMs } from "@/hooks/use-utc-day-clock";
import { describeReserveScoreAdmission, resolveReviewedReserveScoreAttribution } from "@/lib/reserve-score-admission";
import type { MechanismBackingView } from "@/lib/mechanism-backing";
import type { TransferReviewView } from "@/lib/transfer-review";
import { cn } from "@/lib/utils";
import type { DetailSharedModules } from "./detail-shared-modules";
import { CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { resolveMechanismArchetype } from "@shared/lib/classification";
import {
  BackingMetricsCard,
  BridgingDeploymentsModule,
  FailureScenarioModule,
  FreezeSeizureModule,
  MintAuthoritySection,
  OracleLiquidationSection,
  ContagionSnapshot,
  DEWSDetail,
  FlowsSection,
  PegStabilityCard,
  RedemptionRouteSection,
  ReservesSection,
  StablecoinSafetyScoreV9Card,
  StablecoinDepegResolverCard,
} from "./detail-lazy-sections";

export function FailureScenarioDossierLink({ coinId, id }: { coinId: string; id?: string }) {
  return (
    <p id={id} className={cn("text-sm", id && SECTION_SCROLL_MT)}>
      <IntentLink
        href={`/learn/scenarios/${coinId}/`}
        className="pharos-focus-ring inline-flex min-h-8 items-center rounded-sm font-medium text-muted-foreground hover:text-foreground hover:underline hover:underline-offset-4"
      >
        Read full failure scenario dossier &rarr;
      </IntentLink>
    </p>
  );
}

/** What an approved scenario's profile teaser shows; the published dossier owns the full record. */
export interface FailureScenarioTeaser {
  isDraft: false;
  title: string;
  thesis: string;
  stepCount: number;
  /** UTC day (YYYY-MM-DD) of the content approval. */
  reviewedOn: string;
}

/** An unpublished draft (development only) has no dossier to link, so it carries the full record. */
export type DetailFailureScenario = FailureScenarioTeaser | (FailureScenarioSelection & { isDraft: true });

function FailureScenarioTeaserCard({ coinId, teaser }: { coinId: string; teaser: FailureScenarioTeaser }) {
  return (
    <section id="failure-scenario" aria-labelledby="failure-scenario-title" className={cn("pharos-card-shell space-y-3 p-4 sm:p-5", SECTION_SCROLL_MT)}>
      <p className="text-xs text-muted-foreground">Hypothetical scenario · not a prediction · not a Safety Score input</p>
      <h3 id="failure-scenario-title" className={DETAIL_MODULE_TITLE_CLASS}>{teaser.title}</h3>
      <p className="max-w-3xl text-sm leading-relaxed text-foreground/90 text-pretty">{teaser.thesis}</p>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          <span className="pharos-numeric">{teaser.stepCount}</span> steps · Last reviewed{" "}
          <time dateTime={teaser.reviewedOn}>{teaser.reviewedOn}</time>
        </p>
        <Button asChild variant="outline" size="sm" className="min-h-11 sm:min-h-9">
          <IntentLink href={`/learn/scenarios/${coinId}/`}>Read the full failure scenario &rarr;</IntentLink>
        </Button>
      </div>
    </section>
  );
}

/** Beyond this many reviewed slices Reserves outgrows the Safety Score card, so the two stack. */
const PAIRED_RESERVES_MAX_SLICES = 5;

interface DetailRiskContextSectionsProps {
  activeBannerId: string;
  /** False when the Context zone has nothing to show at `xl+` (see `hasContextZoneContent`). */
  contextHasContent: boolean;
  /** The coin's publishable failure scenario; null renders no banner and no module. */
  failureScenario: DetailFailureScenario | null;
  frozenNote: ReactNode;
  mechanismBacking: MechanismBackingView | null;
  /** The variant parent's `deriveLiquidationEngine` result, computed server-side. */
  parentLiquidationEngine: boolean | null;
  sharedModules: DetailSharedModules;
  transferReview: TransferReviewView | null;
  overviewGateRef: Ref<HTMLElement>;
  variantRelationshipCard: ReactNode;
  viewModel: ReadyDetailViewModel;
}

/**
 * Where a pillar board renders: everywhere, only below `xl` (its only content
 * is an in-flow twin of a rail card), or nowhere. A board never renders a
 * kicker whose modules are all hidden at the current breakpoint.
 */
function resolveBoardVisibility(allWidths: boolean, belowXl: boolean): PillarEvidenceBoardVisibility {
  if (allWidths) return "all";
  return belowXl ? "below-xl" : "none";
}

/**
 * Each pillar board's visibility, read by the boards and by the Safety Score
 * card's "Evidence" links, so a link never targets a board that is absent.
 */
function resolvePillarEvidenceAnchors(shared: DetailSharedModules): PillarEvidenceAnchors {
  return {
    backing: resolveBoardVisibility(shared.custody !== null || shared.custodyNotReviewed, shared.backingMetrics !== null),
    exit: resolveBoardVisibility(shared.redemptionEvidence.kind !== "hidden", shared.accessRows.length > 0),
    // Mint Authority or its "Not reviewed" state always renders, so the board does too.
    control: "all",
  };
}

/**
 * One Safety Score pillar's board: a plain kicker `h2` with a trailing
 * hairline, then full-width signature modules, then the tile grid. The
 * pillar's grade and decomposition live on the Safety Score card, whose
 * pillar rows link to `id`. Long list modules (Custody's holders and
 * protection meter, Bridging's routes) always take a full-width row, so the
 * grid pairs short tiles only and never stretches one beside a tall list.
 */
function PillarBoard({
  id,
  title,
  visibility,
  children,
}: {
  id: string;
  title: string;
  visibility: PillarEvidenceBoardVisibility;
  children: ReactNode;
}) {
  if (visibility === "none") return null;
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className={cn("@container/board space-y-4", SECTION_SCROLL_MT, visibility === "below-xl" && "xl:hidden")}
    >
      <h2
        id={`${id}-heading`}
        className="pharos-label flex items-center gap-3 pt-2 after:h-px after:flex-1 after:bg-border/50"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

interface BoardTile {
  key: string;
  render: (stripForm: boolean) => ReactNode;
}

interface BoardRow {
  key: string;
  node: ReactNode;
  /** A below-xl-only line (the xl rail carries its card). */
  belowXlOnly?: boolean;
}

/** Where one grid item sits; the component maps it to static classes. */
export interface BoardGridPlacement {
  /** Spans the row at two tracks: at every width, only at xl (twins hidden), or never. */
  rowAtTwo: "always" | "xl" | "never";
  /** Half-tracks of six at three tracks (`@7xl`, xl only); null for a twin, hidden there. */
  halfTracksAtThree: 2 | 3 | 6 | null;
  stripForm: boolean;
}

/** Six half-tracks at `@7xl`: a tile spans two, a pair in a short last row three each. */
function halfTracksAtThree(index: number, count: number): 2 | 3 | 6 {
  if (count === 1) return 6;
  const remainder = count % 3;
  // 2 left over: the last two split the row. 1 left over: rather than one
  // lone tile, the last four pair up as two rows of two.
  if ((remainder === 2 && index >= count - 2) || (remainder === 1 && index >= count - 4)) return 3;
  return 2;
}

/**
 * Grid placement for a board's tiles followed by its twins. Rule: a last row
 * never leaves an empty track, at one, two or three tracks.
 *
 * Twins are in-flow copies of xl rail cards (Backing KPI, Regulatory): grid
 * items below xl only, so they pair with a tile instead of taking a row each.
 * Three tracks (`@7xl`) are only reached at xl, so twins never meet them; at
 * two tracks the count is tiles + twins below xl and tiles alone at xl, so a
 * tile can be lone only at xl. A tile lone at two tracks renders in strip form.
 */
function resolveBoardGridPlacement(tileCount: number, twinCount: number): BoardGridPlacement[] {
  const belowXlCount = tileCount + twinCount;
  const tiles = Array.from({ length: tileCount }, (_, index): BoardGridPlacement => {
    const loneAtXl = index === tileCount - 1 && tileCount % 2 === 1;
    const loneBelowXl = index === belowXlCount - 1 && belowXlCount % 2 === 1;
    return {
      rowAtTwo: loneBelowXl ? "always" : loneAtXl ? "xl" : "never",
      halfTracksAtThree: halfTracksAtThree(index, tileCount),
      stripForm: loneAtXl,
    };
  });
  const twins = Array.from({ length: twinCount }, (_, offset): BoardGridPlacement => {
    const lone = tileCount + offset === belowXlCount - 1 && belowXlCount % 2 === 1;
    return { rowAtTwo: lone ? "always" : "never", halfTracksAtThree: null, stripForm: lone };
  });
  return [...tiles, ...twins];
}

const ROW_AT_TWO_CLASS: Record<BoardGridPlacement["rowAtTwo"], string | null> = {
  always: "col-span-full",
  xl: "xl:col-span-full",
  never: null,
};

const HALF_TRACKS_AT_THREE_CLASS: Record<2 | 3 | 6, string> = {
  2: "@7xl/board:col-span-2",
  3: "@7xl/board:col-span-3",
  6: "@7xl/board:col-span-full",
};

/**
 * Tiles target ~480 px (plan §3 rule 4): one track below a 48rem board, two
 * from `@3xl` (the ~992 px column at xl, and every board below xl from
 * 768 px), three from `@7xl` (the ~1,472 px column at 1920), drawn as six
 * half-tracks so a short last row can split evenly. Placement comes from
 * `resolveBoardGridPlacement`. Static classes only: Tailwind emits container
 * variants after breakpoints, so `@7xl/board:` wins over `xl:` on the same
 * item, and no item carries a competing `@3xl/board:` span.
 *
 * `rows` are full-width lines (strip-form modules, S14 states) that follow.
 */
function BoardTileGrid({
  tiles,
  twins = [],
  rows,
}: {
  tiles: readonly BoardTile[];
  twins?: readonly BoardTile[];
  rows: readonly BoardRow[];
}) {
  const rail = useDetailRail();
  if (rail) {
    twins = [];
    rows = rows.filter((row) => !row.belowXlOnly);
  }
  if (tiles.length === 0 && twins.length === 0 && rows.length === 0) return null;
  const placements = resolveBoardGridPlacement(tiles.length, twins.length);
  const items = [...tiles, ...twins];
  return (
    <div className="grid items-stretch gap-4 @3xl/board:grid-cols-2 @7xl/board:grid-cols-6">
      {items.map((item, index) => {
        const placement = placements[index]!;
        return (
          <div
            key={item.key}
            className={cn(
              // Tiles in one row share its height; the module fills its cell.
              "flex min-w-0 flex-col [&>*]:flex-1",
              ROW_AT_TWO_CLASS[placement.rowAtTwo],
              placement.halfTracksAtThree === null
                ? "xl:hidden"
                : HALF_TRACKS_AT_THREE_CLASS[placement.halfTracksAtThree],
            )}
          >
            {item.render(placement.stripForm)}
          </div>
        );
      })}
      {rows.map((row) => (
        <div key={row.key} className={cn("col-span-full min-w-0", row.belowXlOnly && "xl:hidden")}>
          {row.node}
        </div>
      ))}
    </div>
  );
}

function BackingBoard({ shared, visibility }: { shared: DetailSharedModules; visibility: PillarEvidenceBoardVisibility }) {
  const { custody, backingMetrics } = shared;
  // The xl rail carries the Backing KPI card; below xl this twin owns
  // `#collateralization` and the `#backing-mechanics` alias. Custody takes
  // its own full-width row above it, so the KPI twin is the lone grid item.
  const twins: BoardTile[] = backingMetrics
    ? [{
        key: "backing-metrics",
        render: (stripForm) => (
          <BackingMetricsCard view={backingMetrics} id="collateralization" stripForm={stripForm} />
        ),
      }]
    : [];
  return (
    <PillarBoard id="backing-evidence" title="Backing evidence" visibility={visibility}>
      {custody ? <CustodyModule summary={custody} variant="tile" stripForm /> : null}
      {shared.custodyNotReviewed ? (
        <EvidenceStateStrip id="custody" title="Custody" state="not-reviewed" density="main" />
      ) : null}
      <BoardTileGrid tiles={[]} twins={twins} rows={[]} />
    </PillarBoard>
  );
}

function ExitBoard({
  shared,
  transferReview,
  viewModel,
  visibility,
}: {
  shared: DetailSharedModules;
  transferReview: TransferReviewView | null;
  viewModel: ReadyDetailViewModel;
  visibility: PillarEvidenceBoardVisibility;
}) {
  // Keep the reviewed reason and anchor in the export, even before a live read.
  const routePlaceholder = viewModel.redemptionBackstop
    ? <Skeleton id="redemption" className="h-[320px] w-full rounded-xl" />
    : <NoHolderRouteSection coinId={viewModel.coin.id} />;
  const rail = useDetailRail();
  return (
    <PillarBoard id="exit-evidence" title="Exit evidence" visibility={visibility}>
      {shared.redemptionEvidence.kind === "route" ? (
        <LazySection
          minHeight={viewModel.redemptionBackstop ? 320 : undefined}
          placeholder={routePlaceholder}
        >
          <Suspense fallback={routePlaceholder}>
            <RedemptionRouteSection
              entry={viewModel.redemptionBackstop}
              reportCard={viewModel.reportCard}
              coinId={viewModel.coin.id}
              variant="module"
              freshness={viewModel.staleQueries.find((query) => query.preset === "redemptionBackstops")}
            />
          </Suspense>
        </LazySection>
      ) : shared.redemptionEvidence.kind === "placeholder" ? (
        shared.redemptionEvidence.status === "empty" ? (
          <EvidenceStateStrip id="redemption" title="Redemption route" state="not-reviewed" density="main" />
        ) : (
          // Same dashed state card as a not-reviewed module, so a pending or
          // failed read keeps the module's footprint instead of loose text.
          <section
            id="redemption"
            aria-labelledby="redemption-heading"
            className={cn(SECTION_SCROLL_MT, "rounded-xl border border-dashed border-border px-4 py-4 sm:px-5")}
            data-nosnippet
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 id="redemption-heading" className={DETAIL_MODULE_TITLE_CLASS}>
                  Redemption route
                  <span className="font-normal text-muted-foreground"> · {shared.redemptionEvidence.label}</span>
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {shared.redemptionEvidence.status === "unavailable"
                    ? "The redemption evidence could not be read right now."
                    : shared.redemptionEvidence.status === "deferred"
                      ? "Redemption evidence loads when the Risk section approaches the viewport."
                      : "Reading redemption evidence…"}
                </p>
              </div>
              {shared.redemptionEvidence.status === "unavailable" ? (
                <Button variant="outline" size="sm" aria-label="Retry redemption" onClick={viewModel.handleRetryAll}>Retry</Button>
              ) : null}
            </div>
          </section>
        )
      ) : null}
      {/* The xl rail carries the Access posture card; below xl this strip
          keeps it with the exit evidence it scores. */}
      {!rail && <AccessPosturePanel variant="strip" className="xl:hidden" rows={shared.accessRows} review={transferReview} />}
    </PillarBoard>
  );
}

function ControlBoard({
  shared,
  transferReview,
  viewModel,
  visibility,
}: {
  shared: DetailSharedModules;
  transferReview: TransferReviewView | null;
  viewModel: ReadyDetailViewModel;
  visibility: PillarEvidenceBoardVisibility;
}) {
  const { coin } = viewModel;
  const { controlRoles, failureDomains, bridgingForm, regulatoryStanding } = shared;
  // A reviewed "no liquidation oracle" has nothing to show: it mounts nothing.
  const oracleSummary = coin.oracleRiskSummary?.notApplicable ? null : (coin.oracleRiskSummary ?? null);
  // Multi-branch collateral pricing needs the full width, after Mint.
  const oracleFullWidth = oracleSummary !== null && oracleModuleSize(oracleSummary) === "module";
  const bridgeSummary = coin.bridgeRouteRiskSummary ?? null;
  const blacklistabilitySummary = coin.blacklistabilitySummary ?? null;

  const tiles: BoardTile[] = [];
  if (oracleSummary && !oracleFullWidth) {
    tiles.push({
      key: "oracle",
      render: (stripForm) => (
        <OracleLiquidationSection summary={oracleSummary} controlRoles={controlRoles} variant="tile" stripForm={stripForm} />
      ),
    });
  }
  if (blacklistabilitySummary) {
    tiles.push({
      key: "freeze-seizure",
      render: (stripForm) => (
        <FreezeSeizureModule
          summary={blacklistabilitySummary}
          transferReview={transferReview}
          stablecoinId={coin.id}
          variant="tile"
          stripForm={stripForm}
        />
      ),
    });
  }
  // The xl rail carries the Regulatory standing card; below xl this twin
  // owns `#jurisdiction` (the passport's Jurisdiction and MiCA target).
  const twins: BoardTile[] = regulatoryStanding
    ? [{
        key: "regulatory",
        render: (stripForm) => <RegulatoryStandingCard view={regulatoryStanding} id="jurisdiction" stripForm={stripForm} />,
      }]
    : [];
  const rows: BoardRow[] = [];
  if (shared.regulatoryNotReviewed) {
    rows.push({
      key: "regulatory",
      belowXlOnly: true,
      node: <EvidenceStateStrip id="jurisdiction" title="Regulatory standing" state="not-reviewed" density="main" />,
    });
  }

  return (
    <PillarBoard id="control-evidence" title="Control evidence" visibility={visibility}>
      {shared.hasMintAuthority ? (
        <MintAuthoritySection
          profile={viewModel.mintAuthority}
          symbol={coin.symbol}
          controlRoles={controlRoles}
          controlPosture={shared.controlPosture}
          variant="module"
        />
      ) : (
        <EvidenceStateStrip id="mint-authority" title="Mint Authority" state="not-reviewed" density="main" />
      )}
      {oracleSummary && oracleFullWidth ? (
        <OracleLiquidationSection summary={oracleSummary} controlRoles={controlRoles} variant="module" />
      ) : null}
      {/* Its route list runs long, so it takes a full-width row (strip form). */}
      {bridgingForm !== null ? (
        <BridgingDeploymentsModule
          summary={bridgeSummary}
          failureDomains={failureDomains}
          controlRoles={controlRoles}
          variant="tile"
          stripForm
        />
      ) : null}
      {shared.bridgingNotReviewed ? (
        <EvidenceStateStrip id="bridging" title="Bridging & deployments" state="not-reviewed" density="main" />
      ) : null}
      <BoardTileGrid tiles={tiles} twins={twins} rows={rows} />
    </PillarBoard>
  );
}

export function DetailRiskContextSections({
  activeBannerId,
  contextHasContent,
  failureScenario,
  frozenNote,
  mechanismBacking,
  parentLiquidationEngine,
  sharedModules,
  transferReview,
  overviewGateRef,
  variantRelationshipCard,
  viewModel,
}: DetailRiskContextSectionsProps) {
  const resolvedMechanismArchetype = resolveMechanismArchetype(viewModel.coin, TRACKED_META_BY_ID);
  const archetypeOverride = viewModel.coin.archetypeOverride === true;
  const isWrapperVariant = viewModel.isVariant && !archetypeOverride;
  const staticContext = variantRelationshipCard ? (
    <DependencyContextShell stablecoinId={viewModel.id}>{variantRelationshipCard}</DependencyContextShell>
  ) : null;
  const parentArchetype = isWrapperVariant && viewModel.variantParent
    ? resolveMechanismArchetype(viewModel.variantParent, TRACKED_META_BY_ID)
    : null;
  // A frozen archive's record holds every notice its lead slot does not (that keeps only current danger notices).
  const dayNowMs = useUtcDayNowMs();
  const archived = placeCoinNotices(viewModel.coin.notices, { nowSec: dayNowMs === null ? null : dayNowMs / 1000 });
  const overviewNotices = [...archived.paused, ...archived.rest];
  const showDepegResolver = !viewModel.isNavToken && viewModel.pegScoreResult?.activeDepeg === true;
  const reservesLoading = viewModel.featureStates.reserves.status === "loading";
  const qualitySummary = viewModel.coin.reserveQualitySummary ?? null;
  const hasReviewedSlices = qualitySummary != null || (viewModel.coin.reserves?.length ?? 0) > 0;
  const showReserves =
    viewModel.reserves != null || viewModel.reserveFetchError != null || reservesLoading || hasReviewedSlices;
  const { reportCard, reportCardsResponse } = viewModel;
  // Server authority: the detail projection mirrors the selected card's
  // open-evidence annotation (C2). Absent means the plain "limited" copy.
  const documentationOnlyLimited = reportCardsResponse && "projection" in reportCardsResponse
    ? reportCardsResponse.documentationOnlyLimited
    : undefined;
  const isTokenizedFund = isActiveStablecoinMeta(viewModel.coin) && isClientTokenizedFundId(viewModel.coin.id);
  const showScoreCard = !isTokenizedFund && reportCard != null && reportCardsResponse != null;
  // Reserve the paired score column from first paint only when the build
  // snapshot's saved letter grade says a rated card will render and its first
  // read is still in flight: a failed read keeps the grade but brings no card.
  // Coins without one (unrated, pipeline gap, no published row) reserve
  // nothing, so a read that returns no card has no placeholder to collapse.
  const reserveScoreCardSlot = !isTokenizedFund && !showScoreCard && viewModel.gradeRead === "pending"
    && viewModel.hero.savedGrade != null;
  const hasScoreCardSlot = isTokenizedFund || showScoreCard || reserveScoreCardSlot;
  const reserveScoreNote = describeReserveScoreAdmission(
    viewModel.coin.reserveAdmissionSummary,
    reportCard,
    reportCardsResponse?.asOfSec,
  );
  // Attribution uses published card facts (`backingFromLiveReserves`,
  // `ratingStatus`, `breakdowns`) and static review blockers so absent or
  // live-backed cards never claim curated slices drove the Safety Score.
  const reviewedDrivesScore = resolveReviewedReserveScoreAttribution({
    isTokenizedFund,
    summary: viewModel.coin.reserveAdmissionSummary,
    card: reportCard,
  });
  // Pair side by side only when a reviewed composition fills the Reserves
  // half (a live-feed-only module would leave a mostly empty box beside the
  // score) and is short enough to sit level with the score.
  // ponytail: the listed slice count stands in for Reserves' height (~53 px a
  // row); measure both cards if the score card's height starts to vary widely.
  const reviewedSliceCount = Math.max(
    qualitySummary?.slices.length ?? 0,
    viewModel.coin.reserves?.length ?? 0,
    viewModel.coin.reserveLookThrough?.slices.length ?? 0,
  );
  const pairScoreAndReserves = hasScoreCardSlot && hasReviewedSlices && reviewedSliceCount <= PAIRED_RESERVES_MAX_SLICES;
  const evidenceAnchors = resolvePillarEvidenceAnchors(sharedModules);
  // A deep link can arrive before the Risk zone is near enough to check flow
  // membership. Give it a scroll target then, without starting a card read.
  const flowJump = useHydrated() && isActiveStablecoinMeta(viewModel.coin) && window.location.hash === "#flows";

  return (
    <>
      {/* Risk zone = the Safety Score's spine: the score beside Reserves, the
          live stress layer, then the Mechanism primer and each pillar's
          evidence board in pillar order. The active Risk tab already opens the
          zone above, so the section owns `#overview` directly with a
          screen-reader heading instead of repeating a visible Risk banner. */}
      <section
        ref={overviewGateRef}
        id="overview"
        aria-labelledby="overview-heading"
        className={cn("space-y-6", SECTION_SCROLL_MT)}
      >
        <h2 id="overview-heading" className="sr-only">Risk</h2>
        {/* Score left, Reserves right at lg+ when both exist and Reserves has
            a short reviewed composition; otherwise each takes the full
            width, stacked. Paired cards share one height so the row reads
            as a unit; each pins its folds to its foot, so the shorter one's
            slack sits above its folds, not as a blank band under them. */}
        <div id="risk" className={cn(SECTION_SCROLL_MT, "grid gap-6", pairScoreAndReserves ? "items-stretch lg:grid-cols-2" : "items-start")}>
          <section id="report-card" className={cn("min-w-0", SECTION_SCROLL_MT, pairScoreAndReserves && "lg:flex lg:flex-col lg:[&>*]:flex-1")}>
            {isTokenizedFund ? (
              <TokenizedFundPanel
                coin={viewModel.coin}
                coinData={viewModel.coinData}
                pegRef={viewModel.pegRef}
                reserves={viewModel.reserves}
                redemptionBackstop={viewModel.redemptionBackstop ?? null}
                hasReservesSection={showReserves}
                hasRedemptionSection={sharedModules.redemptionEvidence.kind === "route"}
              />
            ) : reportCard && reportCardsResponse ? (
              <StablecoinSafetyScoreV9Card
                card={reportCard}
                identity={reportCardsResponse.safetyScoreIdentity}
                updatedAtMs={viewModel.reportCardUpdatedAt}
                stablecoinName={viewModel.coin.name}
                evidenceAnchors={evidenceAnchors}
                documentationOnlyLimited={documentationOnlyLimited}
              />
            ) : reserveScoreCardSlot ? (
              <Skeleton aria-hidden="true" data-score-card-placeholder="" className="min-h-[580px] w-full rounded-xl" />
            ) : null}
          </section>
          {showReserves ? (
            <div className={cn("min-w-0", pairScoreAndReserves && "lg:flex lg:flex-col lg:[&>*]:flex-1")}>
              <ReservesSection
                coin={viewModel.coin}
                reserves={viewModel.reserves}
                reserveFetchError={viewModel.reserveFetchError}
                onRetry={viewModel.refetchReserves ?? undefined}
                isFetching={viewModel.isFetchingReserves}
                isLoading={reservesLoading}
                qualitySummary={qualitySummary}
                lookThrough={viewModel.coin.reserveLookThrough ?? null}
                scoreAdmissionNote={reserveScoreNote}
                reviewedDrivesScore={reviewedDrivesScore}
              />
            </div>
          ) : null}
        </div>
        {showDepegResolver ? (
          // Target of the first-fold outlook's "Full forecast and evidence" link.
          <div id="depeg-resolver" className={SECTION_SCROLL_MT}>
            <StablecoinDepegResolverCard stablecoinId={viewModel.id} logoSrc={viewModel.logoSrc} />
          </div>
        ) : null}
        {/* The live stress layer follows quantitative risk before the Mechanism
            primer and pillar evidence. A frozen archive or a NAV token has no
            peg stress layer, so nothing mounts. */}
        {sharedModules.showDews ? (
          <LazySection minHeight={320}>
            <DEWSDetail stablecoinId={viewModel.id} />
          </LazySection>
        ) : null}
        {/* `#info` is the passport strip's fallback target for facts that live
            in the strip itself (launch date, jurisdiction without a regulatory
            review), so the section keeps the id even when the coin has no peg
            mechanism to render. Mechanism sits below quantitative risk so
            return readers hit Safety Score, Reserves, and DEWS first. */}
        <section id="info" className={SECTION_SCROLL_MT}>
          {viewModel.coin.pegMechanism ? (
            <PegStabilityCard
              meta={viewModel.coin}
              resolvedMechanismArchetype={resolvedMechanismArchetype}
              isWrapper={isWrapperVariant}
              parentSymbol={isWrapperVariant ? viewModel.variantParent?.symbol : null}
              parentArchetype={parentArchetype}
              parentNavToken={isWrapperVariant ? (viewModel.variantParent?.flags?.navToken ?? null) : null}
              parentLiquidationEngine={isWrapperVariant ? parentLiquidationEngine : null}
              parentBacking={isWrapperVariant ? (viewModel.variantParent?.flags?.backing ?? null) : null}
              variantKind={viewModel.coin.variantKind ?? null}
              hasReviewedReserves={hasReviewedSlices}
              mechanismBacking={mechanismBacking}
              mechanismReview={sharedModules.mechanismReview}
            />
          ) : null}
        </section>

        <BackingBoard shared={sharedModules} visibility={evidenceAnchors.backing} />
        <ExitBoard
          shared={sharedModules}
          transferReview={transferReview}
          viewModel={viewModel}
          visibility={evidenceAnchors.exit}
        />
        <ControlBoard
          shared={sharedModules}
          transferReview={transferReview}
          viewModel={viewModel}
          visibility={evidenceAnchors.control}
        />

        {/* A live coin's notices sit in its first fold (`placeCoinNotices`); a
            frozen archive keeps all but its current danger notices here as its record. */}
        {viewModel.coin.status === "frozen" ? <NoticeStack notices={overviewNotices} archive /> : null}
        {viewModel.hasFlows || flowJump ? (
          <div id="flows" className={SECTION_SCROLL_MT}>
            {frozenNote}
            {viewModel.hasFlows ? (
              <LazySection minHeight={440}>
                <FlowsSection stablecoinId={viewModel.id} hasFlows={viewModel.hasFlows} />
              </LazySection>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* How it breaks: a curated hypothetical failure path, rendered only for
          a publishable record. It follows the Risk zone's evidence (the
          narrative weighs that evidence) as its own zone, so the section pills
          read Risk → How it breaks → Dependencies in page order. */}
      {failureScenario ? (
        <div className="space-y-6">
          <SectionBanner
            id="how-it-breaks"
            label="How it breaks"
            icon={Unlink}
            active={activeBannerId === "how-it-breaks"}
          />
          {/* The published dossier (`/learn/scenarios/<id>/`, the path
              `failureScenarioDossierPath` owns) holds the stages, figures and
              sources; inlining them added over 110 KB to these profiles. */}
          {failureScenario.isDraft
            ? <FailureScenarioModule selection={failureScenario} />
            : <FailureScenarioTeaserCard coinId={viewModel.id} teaser={failureScenario} />}
        </div>
      ) : null}

      {/* Without dependency context there is no banner (the scrollspy drops
          the pill too); the snapshot renders nothing for an isolated coin. */}
      <div className="space-y-6">
        {contextHasContent ? (
          <SectionBanner id="context" label="Dependencies" icon={ChartPie} active={activeBannerId === "context"} />
        ) : null}
        {/* A frozen archive keeps only its static relationship; the dependency
            context reads current report cards and supply. */}
        {viewModel.coin.status === "frozen" ? variantRelationshipCard : (
          <LazySection minHeight={contextHasContent ? 240 : undefined} placeholder={staticContext}>
            <Suspense fallback={staticContext}>
              <ContagionSnapshot stablecoinId={viewModel.id} variantRelationshipCard={variantRelationshipCard} />
            </Suspense>
          </LazySection>
        )}
      </div>
    </>
  );
}
