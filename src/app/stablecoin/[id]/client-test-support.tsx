import type { ComponentProps, ReactNode } from "react";
import type { HistoryTabs } from "@/components/stablecoin-detail/history-tabs";
import { LazySection } from "@/components/lazy-section";
import { vi } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { getMechanismArchetypeCtaNoun, getMechanismExplainerPath } from "@shared/lib/classification";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import type { StablecoinMeta, StablecoinObituary } from "@shared/types/stablecoin-meta-schemas";
import type { StablecoinSafetyScoreV9CardProps } from "@/components/stablecoin-detail/stablecoin-safety-score-v9-card";

export async function createNextLinkMock() {
  const { createNextLinkMock: createLink } = await import("@/test-utils/frontend");
  return createLink();
}

export const createViewModelMock = (mock: unknown) => ({ useStablecoinDetailViewModel: mock });

export const createDepegEventsMock = () => ({ useInfiniteDepegEvents: () => ({ data: { total: 0 } }) });

export const createLogosMock = () => ({ logosById: {} });

export const createStablecoinLogoMock = () => ({ StablecoinLogo: ({ name }: { name: string }) => <span>{name}</span> });

export const createNoopComponentMock = (name: string) => ({ [name]: () => null });

export const createHeroCardMock = () => ({
  HeroCard: () => <div data-testid="hero-card" />,
  HeroIdentityHeader: ({ opsStatusSlot, sectionPicker }: { opsStatusSlot?: ReactNode; sectionPicker?: ReactNode }) => (
    <div data-testid="hero-identity-toolbar">{sectionPicker}{opsStatusSlot}</div>
  ),
});

const createContagionSnapshotMock = () => ({
  ContagionSnapshot: ({ variantRelationshipCard }: { variantRelationshipCard?: ReactNode }) => (
    <div data-testid="contagion-snapshot-mock">{variantRelationshipCard}</div>
  ),
});

function DetailSectionPlaceholder() {
  return <div data-testid="dynamic-detail-section" />;
}

/** C1 wiring probe: the History shell keeps its single anchor and preview slot. */
function HistoryTabsProbe({ depegHistoryPreview, isNavToken, liveGrade, currentlyRated }: ComponentProps<typeof HistoryTabs>) {
  return (
    <div data-testid="history-tabs" id="depeg-history" data-live={liveGrade?.grade} data-rated={currentlyRated}>
      {!isNavToken ? depegHistoryPreview : null}
    </div>
  );
}

// Probe by export name, independent of dynamic import order.
export const createDetailLazySectionsMock = async () => {
  const { StablecoinSafetyScoreV9Card } = await import("@/components/stablecoin-detail/stablecoin-safety-score-v9-card");
  const { RedemptionRouteSection } = await import("@/components/stablecoin-detail/redemption-backstop-card");
  const placeholders = [
    "FeedbackModal", "McapChart", "MarketDataSection", "YieldDetailSection", "DexLiquidityCard",
    "DistributionSection", "StablecoinDepegResolverCard",
  ];
  return {
    ...Object.fromEntries(placeholders.map((name) => [name, DetailSectionPlaceholder])),
    ...createContagionSnapshotMock(),
    ...await import("@/components/stablecoin-detail/backing-metrics-card"),
    ...await import("@/components/stablecoin-detail/bridging-card"),
    ...await import("@/components/stablecoin-detail/failure-scenario/failure-scenario-module"),
    ...await import("@/components/stablecoin-detail/freeze-seizure-card"),
    ...await import("@/components/stablecoin-detail/mint-authority-section"),
    ...await import("@/components/stablecoin-detail/oracle-liquidation-section"),
    RedemptionRouteSection: (p: ComponentProps<typeof RedemptionRouteSection>) => p.entry
      ? <section id="redemption" data-testid="redemption-route-section" data-freshness-updated-at={p.freshness?.dataUpdatedAt}>{p.entry.stablecoinId}</section>
      : <RedemptionRouteSection {...p} />,
    HistoryTabs: (props: ComponentProps<typeof HistoryTabsProbe>) => props.depegHistoryPreview
      ? <HistoryTabsProbe {...props} />
      : <LazySection minHeight={390}><HistoryTabsProbe {...props} /></LazySection>,
    PegStabilityCard: ({
      mechanismReview,
      resolvedMechanismArchetype,
    }: {
      mechanismReview?: unknown;
      resolvedMechanismArchetype?: MechanismArchetype | null;
    }) => (
      <div data-testid="dynamic-detail-section">
        {mechanismReview ? <details id="mechanism-review" /> : null}
        {resolvedMechanismArchetype ? (
          <a href={getMechanismExplainerPath(resolvedMechanismArchetype)}>
            Learn how {getMechanismArchetypeCtaNoun(resolvedMechanismArchetype)} stablecoins work
          </a>
        ) : null}
      </div>
    ),
    ReservesSection: ({
      reserves,
      onRetry,
      isFetching,
      isLoading,
      reviewedDrivesScore,
    }: {
      reserves?: { mode?: string } | null;
      onRetry?: () => Promise<unknown> | void;
      isFetching?: boolean;
      isLoading?: boolean;
      reviewedDrivesScore?: boolean | null;
    }) => (
      <section id="reserves" data-testid="reserves-section" data-reviewed-drives-score={String(reviewedDrivesScore)}>
        <span>{isLoading ? "loading-reserves" : reserves?.mode ?? "no-reserves"}</span>
        <button
          type="button"
          disabled={isFetching}
          onClick={() => {
            void onRetry?.();
          }}
        >
          Retry reserves
        </button>
      </section>
    ),
    StablecoinSafetyScoreV9Card: (props: StablecoinSafetyScoreV9CardProps) => (
      <div data-testid="report-card">
        <StablecoinSafetyScoreV9Card {...props} />
      </div>
    ),
    FlowsSection: () => <div data-testid="flows-section" />,
    FlowHistorySection: () => <div data-testid="flow-history-section" />,
    BlacklistSection: () => <div data-testid="blacklist-section" />,
    DEWSDetail: () => <div data-testid="dews-detail" />,
    BlacklistHistorySection: () => <div data-testid="blacklist-history-section" />,
  };
};

export const obituary: StablecoinObituary = {
  causeOfDeath: "abandoned",
  deathDate: "2026-04",
  epitaph: "Sunset by issuer.",
  obituary: "Wound down following protocol-level losses.",
  sourceUrl: "https://example.com/shutdown",
  sourceLabel: "Issuer announcement",
};

function makeFeatureStates() {
  return {
    redemption: { status: "empty", dataUpdatedAt: 0, error: null },
    reserves: { status: "empty", dataUpdatedAt: 0, error: null },
  };
}

function makeViewModelBase(coin: StablecoinMeta) {
  return {
    status: "ready" as const,
    id: coin.id,
    coin,
    summary: null, logoSrc: undefined, reportCard: null, reportCardsResponse: undefined, reportCardUpdatedAt: null, gradeRead: "settled" as const,
    variantParent: null, variantSiblings: [],
    coinData: {
      pegType: `pegged${coin.flags.pegCurrency}`, price: 1, priceSource: "coingecko",
      priceConfidence: null, priceUpdatedAt: null, priceObservedAt: null, chains: ["ethereum"],
    },
    mcap: 100, supply: 100, prevDay: 99, nativeSupply: { current: 100, prevWeek: 98, prevMonth: 97 },
    performanceVsUsd1y: null, pegRef: 1, deviationBps: 0,
    isNavToken: false, pegScoreResult: null, consensusSources: [], agreeSources: [],
    dexPriceCheck: null, liquidityData: undefined, yieldRanking: null, hasYieldSection: false,
    stressSignal: null, redemptionBackstop: undefined, hasFlows: false, hasFlowHistory: false, hasBlacklist: false,
    supplyHistory: [], reserves: null, reserveFetchError: null,
    refetchReserves: null, isFetchingReserves: false, supplyError: null, staleQueries: [],
    featureStates: makeFeatureStates(), coinStates: [],
    mintAuthority: { status: "not-reviewed" as const, processDiagnostics: [], processMetrics: [] },
    hero: { signalRailItems: [] } as never, handleRetryAll: vi.fn(),
  };
}

export function makeReadyViewModel(overrides: Record<string, unknown> = {}) {
  const coin = TRACKED_META_BY_ID.get("usds-sky")!;
  return {
    ...makeViewModelBase(coin),
    childVariants: [TRACKED_META_BY_ID.get("susds-sky")!, TRACKED_META_BY_ID.get("stusds-sky")!],
    isVariant: false,
    hasVariants: true,
    verdict: { archetype: "uncategorized", label: "Uncategorized" },
    ...overrides,
  };
}

export function makeFrozenViewModel(coin: StablecoinMeta) {
  const frozenCoin: StablecoinMeta = {
    ...coin,
    status: "frozen",
    frozenAt: "2026-04-27",
    obituary,
  };
  return {
    ...makeViewModelBase(frozenCoin),
    childVariants: [],
    isVariant: false,
    hasVariants: false,
    blacklistSymbol: null,
    pegReferenceUnavailable: false,
    verdict: { archetype: "frozen-archive", label: "Frozen Archive" },
  };
}
