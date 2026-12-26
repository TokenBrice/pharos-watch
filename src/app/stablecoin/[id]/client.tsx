"use client";

import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { IntentLink } from "@/components/intent-link";
import { NoticeStack, placeCoinNotices } from "@/components/coin-notice";
import { ContractDeployments } from "@/components/stablecoin-detail/contract-deployments";
import { StablecoinDetailLoadingShell } from "@/components/stablecoin-detail/loading-shell";
import { StablecoinDetailIdentityProvider } from "@/components/stablecoin-detail/module-title";
import { Skeleton } from "@/components/ui/skeleton";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { asMetaQueryOptions, createRegisteredApiPollingQueryOptions } from "@/hooks/api-hooks";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import {
  useStablecoinDetailViewModel,
  type StablecoinDetailSummary,
} from "@/hooks/use-stablecoin-detail-view-model";
import type { BackingMetricsInput } from "@/components/stablecoin-detail/backing-metrics-card";
import type { MechanismBackingView } from "@/lib/mechanism-backing";
import type { MechanismCollateralizationView } from "@/lib/mechanism-collateralization";
import type { MechanismReviewView } from "@/lib/mechanism-review";
import type { TransferReviewView } from "@/lib/transfer-review";
import type { HeroPassportItemViewModel } from "@/lib/stablecoin-detail-passport";
import type { StablecoinDetailCoinMeta } from "@/lib/stablecoin-detail-client-coin";
import type { StablecoinStaticMeta } from "@/lib/stablecoin-static-meta";
import type { StablecoinDetailSnapshot } from "@/lib/api";
import { readSavedSafetyAssessment, seedStablecoinDetailQueryCache } from "@/lib/detail-snapshot";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { hasDataBootstrap } from "@/lib/data-bootstrap";
import { DetailEvidenceProvider } from "@/lib/detail-evidence";
import {
  getMechanismArchetypeCtaNoun,
  getMechanismExplainerPath,
  resolveMechanismArchetype,
} from "@shared/lib/classification";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { DetailContent } from "./detail-content";
import { FailureScenarioDossierLink, type DetailFailureScenario } from "./detail-risk-context-sections";
import { SECTION_SCROLL_MT } from "@/components/stablecoin-detail/section-title-class";
import { HistoryTabs } from "./detail-lazy-sections";

function DetailLoadingShell({
  id,
  coin,
  contracts,
  logoSrc,
  heading,
  mechanismArchetype,
  scenarioLink,
  exploreNextContent,
  depegHistoryPreview,
  firstFoldContent,
}: {
  id: string;
  coin: StablecoinStaticMeta;
  contracts: NonNullable<StablecoinMeta["contracts"]>;
  logoSrc?: string;
  heading?: string;
  mechanismArchetype?: MechanismArchetype | null;
  scenarioLink: ReactNode;
  exploreNextContent: ReactNode;
  depegHistoryPreview?: ReactNode;
  firstFoldContent?: ReactNode;
}) {
  return (
    <div className="space-y-6">
      <StablecoinDetailLoadingShell
        coin={coin}
        logoSrc={logoSrc}
        description={<span data-nosnippet>Loading research dossier…</span>}
        statusLabel={<span data-nosnippet>Loading…</span>}
        titleAs="h1"
        heading={heading}
      />
      {firstFoldContent}
      <div id="overview" className="mt-10 rounded-xl border border-border/60 p-4">
        <Skeleton id="risk" className="mb-4 h-6 w-32" />
        <div className="grid gap-6 md:grid-cols-2">
          <div className="flex items-center gap-4">
            <Skeleton className="h-14 w-14 rounded-lg" />
            <div className="space-y-2">
              <Skeleton className="h-5 w-20" />
              <Skeleton className="h-4 w-28" />
            </div>
          </div>
          <Skeleton id="reserves" className="h-[180px] rounded-xl" />
        </div>
      </div>
      <div className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Skeleton className="h-[200px] rounded-xl" />
        <Skeleton className="h-[200px] rounded-xl" />
      </div>
      <Skeleton className="mt-12 h-[420px] rounded-xl" />
      {scenarioLink}
      {/* Contracts are registry facts, not live lanes, so the in-flow module
          mounts before the dossier settles. It is the only `#contracts` owner
          here: the shell is replaced by the loaded layout, whose below-xl copy
          sits in the same Context zone. Chain-hub contract tables link to it,
          so a profile's static export keeps the destination even when the
          snapshot has no live lanes. */}
      {contracts.length > 0 ? (
        <div className="mt-12 xl:hidden">
          <ContractDeployments coinId={id} contracts={contracts} />
        </div>
      ) : null}
      {/* Static recorded facts outlive the loading read: the History shell owns
          the retained-ledger preview here, exactly as the ready dossier does.
          Depeg is the selected view because Grade has no source to read yet. */}
      {depegHistoryPreview ? (
        <div className="mt-12">
          <HistoryTabs
            stablecoinId={id}
            isNavToken={coin.flags.navToken === true}
            historyActive={false}
            initialTab="depeg"
            depegHistoryPreview={depegHistoryPreview}
          />
        </div>
      ) : null}
      {mechanismArchetype ? (
        <div className="mt-8">
          <IntentLink
            href={getMechanismExplainerPath(mechanismArchetype)}
            className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-sm py-2 text-xs font-medium text-brand-accent-text underline-offset-4 hover:underline sm:min-h-0 sm:py-0"
          >
            Learn how {getMechanismArchetypeCtaNoun(mechanismArchetype)} stablecoins work
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </IntentLink>
        </div>
      ) : null}
      {/* Explore's links need no live data, so the loading state keeps them. */}
      {exploreNextContent}
    </div>
  );
}

interface StablecoinDetailClientProps {
  id: string;
  coin: StablecoinDetailCoinMeta;
  summary: StablecoinDetailSummary | null;
  /** The page heading (the visible identity title is the page's h1). */
  heading?: string;
  staticCoin: StablecoinStaticMeta;
  logoSrc?: string;
  mechanismBacking?: MechanismBackingView | null;
  mechanismCollateralization?: MechanismCollateralizationView | null;
  mechanismReview?: MechanismReviewView | null;
  /** The variant parent's `deriveLiquidationEngine` result, for a wrapper's Mechanism flow. */
  parentLiquidationEngine?: boolean | null;
  /** A pure or savings pass-through wrapper's parent, for the Backing KPI's "via <parent>" look-through. */
  backingParent?: NonNullable<BackingMetricsInput["parent"]> | null;
  transferReview?: TransferReviewView | null;
  /** The coin's publishable failure scenario (a marked draft in development), or null. */
  failureScenario?: DetailFailureScenario | null;
  exploreNextContent?: ReactNode;
  /** C1: server-rendered retained-ledger preview for the History panel (pilot profiles only). */
  depegHistoryPreview?: ReactNode;
  sameTickerNotice?: ReactNode;
  /** Server-rendered safety answer retained across loading, ready and unavailable states. */
  firstFoldContent?: ReactNode;
  snapshot?: StablecoinDetailSnapshot | null;
  /** Frozen coins only: archived list row used when the live detail row is unavailable. */
  archivedLiveSummary?: StablecoinLiveSummary | null;
  /** Server-derived reviewed redeemability item so the hero passport paints immediately. */
  initialRedeemability?: HeroPassportItemViewModel | null;
}

export function StablecoinDetailSnapshotHydrator({
  children,
  snapshot,
}: {
  children: ReactNode;
  snapshot: StablecoinDetailSnapshot | null;
}) {
  const queryClient = useQueryClient();

  // Like HydrationBoundary, populate the cache while rendering the boundary so
  // child query observers see the snapshot before they can start a request.
  // The keyed route client remounts when its coin ID changes.
  useState(() => {
    if (snapshot) seedStablecoinDetailQueryCache(queryClient, snapshot);
    return snapshot;
  });

  return children;
}
/** Adopt the parser-started read only after the saved dossier has hydrated. */
export function StablecoinDetailLiveSummaryStart({
  id,
  frozen = false,
  children,
}: {
  id: string;
  /** A frozen archive never reads the current summary. */
  frozen?: boolean;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (frozen) return;
    // The raw request already starts in the route's parser bootstrap. Publishing
    // its result during render can replace seed provenance before a suspended
    // child hydrates, making its first freshness verdict differ from the server.
    // Mount-time adoption keeps that first render on the same saved generation.
    // SPA entries without bootstrap retain the canonical fresh-cache policy.
    const descriptor = FRONTEND_API_QUERY_DESCRIPTORS.stablecoinLiveSummary(id);
    const options = asMetaQueryOptions(createRegisteredApiPollingQueryOptions(descriptor));
    void queryClient.prefetchQuery(hasDataBootstrap(descriptor.queryKey) ? { ...options, staleTime: 0 } : options);
  }, [frozen, id, queryClient]);
  return children;
}


function StablecoinDetailClientContent({
  id,
  coin,
  summary,
  staticCoin,
  logoSrc,
  mechanismBacking = null,
  mechanismCollateralization = null,
  mechanismReview = null,
  parentLiquidationEngine = null,
  backingParent = null,
  transferReview = null,
  failureScenario = null,
  exploreNextContent = null,
  depegHistoryPreview = null,
  firstFoldContent = null,
  sameTickerNotice = null,
  heading,
  snapshot = null,
  archivedLiveSummary = null,
  initialRedeemability = null,
}: StablecoinDetailClientProps) {
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [activeBannerId, setActiveBannerId] = useState("overview");
  const heroRef = useRef<HTMLDivElement>(null);
  const { ref: overviewGateRef, near: overviewNear } = useNearViewport<HTMLElement>("600px");
  const { ref: activityGateRef, near: activityNear } = useNearViewport<HTMLDivElement>("600px");
  const { ref: historyGateRef, near: historyNear } = useNearViewport<HTMLDivElement>("600px");
  const overviewActive = overviewNear;
  const activityActive = activityNear;
  const historyActive = historyNear;
  const activityOrHistoryActive = activityActive || historyActive;
  const savedAssessment = useMemo(() => readSavedSafetyAssessment(snapshot), [snapshot]);
  const viewModel = useStablecoinDetailViewModel({
    id,
    coin,
    summary,
    logoSrc,
    archivedLiveSummary,
    savedAssessment,
    supplementalQueryControls: {
      // Hero liquidity/yield/redemption and first-fold rail reserves load eagerly
      // so neither the hero passport nor the right-rail Backing KPI wait on scroll.
      liquidity: true,
      reportCards: true,
      redemption: true,
      yield: true,
      stress: true,
      flows: overviewActive || activityOrHistoryActive,
      blacklist: activityOrHistoryActive,
      reserves: true,
    },
  });

  // An offline export may have no market lanes. The published dossier
  // still needs a crawlable return path before the ready layout takes over.
  const scenarioLink = failureScenario && !failureScenario.isDraft ? (
    <FailureScenarioDossierLink coinId={id} id="how-it-breaks" />
  ) : null;
  if (viewModel.status === "loading") {
    const { rest } = placeCoinNotices(coin.notices);
    const mechanismArchetype = resolveMechanismArchetype(coin, CLIENT_TRACKED_META_BY_ID);
    return (
      <DetailLoadingShell
        id={id}
        coin={staticCoin}
        contracts={coin.contracts ?? []}
        logoSrc={logoSrc}
        heading={heading}
        mechanismArchetype={mechanismArchetype}
        scenarioLink={scenarioLink}
        exploreNextContent={exploreNextContent}
        depegHistoryPreview={depegHistoryPreview}
        firstFoldContent={
          <>
            {coin.status !== "frozen" && rest.length > 0 ? (
              <div id="holder-notices" tabIndex={-1} className={SECTION_SCROLL_MT}><NoticeStack notices={rest} /></div>
            ) : null}
            {sameTickerNotice}
            <div className="text-sm leading-relaxed text-muted-foreground">
              {coin.oneLiner ? <p className="mt-3">{coin.oneLiner}</p> : null}
              {firstFoldContent}
            </div>
          </>
        }
      />
    );
  }
  if (viewModel.status === "list-error") {
    return (
      <div className="space-y-4">
        <Button variant="ghost" asChild>
          <Link href="/"><ArrowLeft className="mr-2 h-4 w-4" />Back to Dashboard</Link>
        </Button>
        <h1 className="pharos-page-title">
          {heading ?? (coin.name === coin.symbol ? coin.name : `${coin.name} (${coin.symbol})`)}
        </h1>
        <QueryErrorNotice error={viewModel.listError} hasData={false} onRetry={viewModel.handleRetryAll} />
        {/* Registry-backed SSR answer and shared-ticker bar; a failed API read never erases them. */}
        {sameTickerNotice}
        {firstFoldContent}
        {scenarioLink}
        {/* The list read failed, but the recorded depeg ledger is static: keep
            its dated facts at the History module's lower-page position, with
            Depeg selected because the Grade tab cannot resolve here. */}
        {depegHistoryPreview ? (
          <div className="mt-8">
            <HistoryTabs
              stablecoinId={id}
              isNavToken={coin.flags.navToken === true}
              historyActive={false}
              initialTab="depeg"
              depegHistoryPreview={depegHistoryPreview}
            />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <StablecoinDetailIdentityProvider symbol={viewModel.coin.symbol} logoSrc={viewModel.logoSrc}>
      <DetailContent
        activeBannerId={activeBannerId}
        activityGateRef={activityGateRef}
        depegHistoryPreview={depegHistoryPreview}
        exploreNextContent={exploreNextContent}
        feedbackOpen={feedbackOpen}
        firstFoldContent={firstFoldContent}
        sameTickerNotice={sameTickerNotice}
        heading={heading}
        heroRef={heroRef}
        historyActive={historyActive}
        historyGateRef={historyGateRef}
        initialRedeemability={initialRedeemability}
        onActiveBannerChange={setActiveBannerId}
        mechanismBacking={mechanismBacking}
        mechanismCollateralization={mechanismCollateralization}
        mechanismReview={mechanismReview}
        parentLiquidationEngine={parentLiquidationEngine}
        backingParent={backingParent}
        transferReview={transferReview}
        failureScenario={failureScenario}
        onFeedbackOpenChange={setFeedbackOpen}
        overviewGateRef={overviewGateRef}
        viewModel={viewModel}
      />
    </StablecoinDetailIdentityProvider>
  );
}

export default function StablecoinDetailClient(props: StablecoinDetailClientProps) {
  return (
    <StablecoinDetailSnapshotHydrator snapshot={props.snapshot ?? null}>
      <StablecoinDetailLiveSummaryStart key={props.id} id={props.id} frozen={props.coin.status === "frozen"}>
        <DetailEvidenceProvider coinId={props.id}>
          <StablecoinDetailClientContent {...props} />
        </DetailEvidenceProvider>
      </StablecoinDetailLiveSummaryStart>
    </StablecoinDetailSnapshotHydrator>
  );
}
