import { getPricingSourceRegistryEntry, isPricingSourceProtocolOverride } from "@shared/lib/pricing-source-registry";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { buildSupplyObservationProvenance, classifySupplyAmountCoverage } from "@shared/lib/supply-provenance";
import {
  CLIENT_ACTIVE_STABLECOINS as ACTIVE_STABLECOINS,
  type StablecoinClientMeta,
} from "@shared/lib/stablecoins/client-registry";
import type {
  DexLiquidityMap,
} from "@shared/types/dex-liquidity";
import type {
  MintBurnFlowsResponse,
} from "@shared/types/mint-burn";
import type {
  PegSummaryResponse,
} from "@shared/types/peg";
import type {
  RedemptionBackstopsResponse,
} from "@shared/types/redemption";
import type {
  ReportCardsV9CurrentResponse,
} from "@shared/types/report-cards-v9-current";
import type {
  StablecoinListResponse,
} from "@shared/types/supply";
import type {
  YieldRankingsResponse,
} from "@shared/types/yield";
import type { ApiMeta } from "@/lib/api";
import { readV9CardMintComponent } from "@/lib/safety-score-v9-consumers";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import {
  buildCoverageFeatureSummary,
  buildCoverageRow,
  summarizeCoverageMarketCap,
  COVERAGE_FEATURES,
  type CoverageCoinMeta,
  type CoverageFeatureKey,
  type CoverageFeatureSummary,
} from "@/lib/coverage";
import { buildV9DependencyCoverageFacts } from "@/lib/dependency-coverage-facts";
import { countsTowardPriceDepth } from "@/lib/coverage/price";

type CoverageMica = NonNullable<CoverageCoinMeta["mica"]>;
type ComplianceFields = readonly [
  status: CoverageMica["status"] | null,
  tokenType: NonNullable<CoverageMica["tokenType"]> | null,
  authority: string | null,
  authorization: NonNullable<CoverageCoinMeta["genius"]>["authorizationStatus"] | null,
];

export interface CoveragePageData {
  complianceById: Readonly<Record<string, ComplianceFields>>;
  documentationLabels: Readonly<Record<string, string>>;
}

function complianceFields(fields: ComplianceFields | undefined): Pick<CoverageCoinMeta, "mica" | "genius"> {
  if (!fields) return {};
  const [status, tokenType, authority, authorizationStatus] = fields;
  return {
    mica: status ? { status, tokenType: tokenType ?? undefined, competentAuthority: authority ?? undefined } : undefined,
    genius: authorizationStatus ? { authorizationStatus } : undefined,
  };
}

/**
 * Features whose whole cell becomes "Data n/a" when their query is missing, and
 * which the matrix therefore names in its unavailable-feeds notice.
 *
 * `mintAuthority` is deliberately absent even though it is query-backed: only
 * its score dimension degrades, while the curated route bucket stays true and
 * keeps rendering. Naming it here would tell the reader the mint cells are Data
 * n/a when they are not.
 */
const FEATURE_QUERY_AVAILABLE_KEYS = [
  "price",
  "safety",
  "dex",
  "redemption",
  "yield",
  "flows",
  "dependency",
  "reserves",
] as const satisfies readonly CoverageFeatureKey[];

const COVERAGE_MATRIX_QUERY_KEYS = [
  "stablecoins",
  "pegSummary",
  "dexLiquidity",
  "redemptionBackstops",
  "yieldRankings",
  "mintBurnFlows",
  "reportCards",
] as const;

export type CoverageMatrixQueryKey = (typeof COVERAGE_MATRIX_QUERY_KEYS)[number];

interface CoverageMatrixQueryResource<TData> {
  data?: TData;
  dataUpdatedAt: number;
  error: unknown | null;
  meta: ApiMeta | null;
}

export interface CoverageMatrixModelInput {
  complianceById: CoveragePageData["complianceById"];
  stablecoins: CoverageMatrixQueryResource<StablecoinListResponse>;
  pegSummary: CoverageMatrixQueryResource<PegSummaryResponse>;
  dexLiquidity: CoverageMatrixQueryResource<DexLiquidityMap>;
  redemptionBackstops: CoverageMatrixQueryResource<RedemptionBackstopsResponse>;
  yieldRankings: CoverageMatrixQueryResource<YieldRankingsResponse>;
  mintBurnFlows: CoverageMatrixQueryResource<MintBurnFlowsResponse>;
  reportCards: CoverageMatrixQueryResource<ReportCardsV9CurrentResponse>;
  activeStablecoins?: readonly StablecoinClientMeta[];
}

const COVERAGE_FEATURE_QUERY_KEYS = {
  price: "pegSummary",
  safety: "reportCards",
  dex: "dexLiquidity",
  reserves: "reportCards",
  redemption: "redemptionBackstops",
  yield: "yieldRankings",
  flows: "mintBurnFlows",
  blacklist: null,
  mica: null,
  genius: null,
  dependency: "reportCards",
  // Half query-backed since safety 9.1: the curated route bucket needs no query,
  // but the score and band are read from the published V9 mint component. It was
  // left as `null` when the mint data moved, so a failed or blanked report-cards
  // fetch silently rendered every mint score as unrated.
  mintAuthority: "reportCards",
} as const satisfies Record<CoverageFeatureKey, CoverageMatrixQueryKey | null>;

function getCoverageMatrixQueries(input: CoverageMatrixModelInput) {
  return COVERAGE_MATRIX_QUERY_KEYS.map((key) => input[key]);
}

function buildQueryAvailability(input: CoverageMatrixModelInput): Record<CoverageFeatureKey, boolean> {
  return Object.fromEntries(
    COVERAGE_FEATURES.map((feature) => {
      const queryKey = COVERAGE_FEATURE_QUERY_KEYS[feature.key];
      return [feature.key, queryKey === null || input[queryKey].data !== undefined];
    }),
  ) as Record<CoverageFeatureKey, boolean>;
}

function buildPricingSourceCounts(pegSummaryData: PegSummaryResponse | undefined) {
  const consensusMap = new Map<string, number>();
  const authMap = new Map<string, number>();

  for (const coin of pegSummaryData?.coins ?? []) {
    for (const src of coin.consensusSources ?? []) {
      const target = isPricingSourceProtocolOverride(src) ? authMap : consensusMap;
      target.set(src, (target.get(src) ?? 0) + 1);
    }
  }

  const toSorted = (map: Map<string, number>) =>
    [...map.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

  return {
    pricingSources: toSorted(consensusMap),
    authoritativeSources: toSorted(authMap),
  };
}

// Agreement is separate evidence. Count only reported candidates with known
// registry families. An unresolved source cannot establish a negative result.
function hasFamilyAgreement(candidates: string[], agreeing: string[] | undefined): boolean | null {
  if (!agreeing) return null;
  const families = new Set<string>();
  let unresolved = false;
  for (const key of agreeing) {
    const entry = getPricingSourceRegistryEntry(key);
    if (
      !entry || !candidates.includes(key) ||
      entry.trustTier === "nominal_reference" || entry.trustTier === "cached_replay"
    ) {
      unresolved = true;
      continue;
    }
    families.add(entry.depegSourceFamily);
    if (families.size >= 2) return true;
  }
  return unresolved ? null : false;
}

export function buildCoverageMatrixModel(input: CoverageMatrixModelInput) {
  const activeStablecoins = input.activeStablecoins ?? ACTIVE_STABLECOINS;
  const coverageQueries = getCoverageMatrixQueries(input);
  const queryAvailability = buildQueryAvailability(input);
  const assetById = new Map((input.stablecoins.data?.peggedAssets ?? []).map((asset) => [asset.id, asset]));
  const pegIds = new Set((input.pegSummary.data?.coins ?? []).map((coin) => coin.id));
  const pegCoinById = new Map((input.pegSummary.data?.coins ?? []).map((coin) => [coin.id, coin]));
  const yieldIds = new Set((input.yieldRankings.data?.rankings ?? []).map((row) => row.id));
  const flowById = new Map((input.mintBurnFlows.data?.coins ?? []).map((row) => [row.stablecoinId, row]));
  // Configured legs whose coin is not yet published in `coins` are still
  // configuration: the coin is not "Not Covered". The publication names the
  // real state, so an unpublished configured coin reads as unavailable flow
  // data (or Disabled when every leg is operator-disabled) instead.
  const flowLegsById = new Map<string, NonNullable<MintBurnFlowsResponse["publication"]>["legs"]>();
  for (const leg of input.mintBurnFlows.data?.publication?.legs ?? []) {
    const legs = flowLegsById.get(leg.stablecoinId);
    if (legs) legs.push(leg);
    else flowLegsById.set(leg.stablecoinId, [leg]);
  }
  const reportCardById = new Map((input.reportCards.data?.cards ?? []).map((card) => [card.id, card]));
  const dependencyFacts = input.reportCards.data
    ? buildV9DependencyCoverageFacts(activeStablecoins, input.reportCards.data)
    : new Map<string, NonNullable<Parameters<typeof buildCoverageRow>[0]["dependencyCoverage"]>>();

  const rows = activeStablecoins.map((coin) => {
    const pegCoin = pegCoinById.get(coin.id);
    const asset = assetById.get(coin.id);
    const reportCard = reportCardById.get(coin.id);
    // Only a complete amount (`classifySupplyAmountCoverage`) enters cap numerators and denominators;
    // a partial-chain remainder leaves the row's cap unobserved, so shares read "known market cap".
    const rawMcap = getCirculatingRawOrNull(asset);
    const mcap = rawMcap != null && asset != null
      && classifySupplyAmountCoverage(buildSupplyObservationProvenance(asset)) === "complete" ? rawMcap : null;
    const publishedFlowStatus = flowById.get(coin.id)?.coverage?.status;
    const unpublishedFlowLegs = publishedFlowStatus == null ? flowLegsById.get(coin.id) : undefined;
    const unpublishedFlowConfigured = unpublishedFlowLegs != null && unpublishedFlowLegs.length > 0;
    const unpublishedFlowDisabled =
      unpublishedFlowLegs != null
      && unpublishedFlowLegs.length > 0
      && unpublishedFlowLegs.every((leg) => leg.status === "disabled");
    return buildCoverageRow({
      coin: { ...coin, ...complianceFields(input.complianceById[coin.id]) },
      marketCapUsd: mcap ?? 0,
      marketCapAvailable: mcap != null,
      hasPegCoverage: pegIds.has(coin.id),
      consensusSources: pegCoin?.consensusSources,
      priceConfidence: pegCoin?.priceConfidence ?? undefined,
      currentPriceUnavailable: pegCoin?.currentPriceUnavailable === true,
      safetyScore: reportCard?.score ?? null,
      safetyRatingStatus: reportCard?.ratingStatus,
      safetyReasonCodes: reportCard?.reasonCodes,
      dexCoverageClass: input.dexLiquidity.data?.[coin.id]?.coverageClass ?? null,
      redemptionEntry: input.redemptionBackstops.data?.coins?.[coin.id] ?? null,
      hasYieldCoverage: yieldIds.has(coin.id),
      flowCoverageStatus: publishedFlowStatus ?? (unpublishedFlowDisabled ? "disabled" : null),
      dependencyCoverage: dependencyFacts.get(coin.id) ?? null,
      blacklistStatus: getResolvedBlacklistStatus(coin.id),
      publishedMint: reportCard ? readV9CardMintComponent(reportCard) : null,
      liveReserveFresh: reportCard?.backingFromLiveReserves ?? null,
      dataAvailability:
        unpublishedFlowConfigured && !unpublishedFlowDisabled
          ? { ...queryAvailability, flows: false }
          : queryAvailability,
    });
  });
  const featureSummaries = COVERAGE_FEATURES.map((feature) => buildCoverageFeatureSummary(feature, rows));

  const depthRows = rows.filter(countsTowardPriceDepth);
  const priceSummary = featureSummaries.find((summary) => summary.feature.key === "price")!;
  const totalCount = depthRows.length;
  const atTargetCount = priceSummary.availableCount;
  const exactTwo = depthRows.filter((row) => row.statuses.price.sourceCount === 2);
  const atLeastTwo = depthRows.filter((row) => (row.statuses.price.sourceCount ?? 0) >= 2);
  const depthCap = summarizeCoverageMarketCap(depthRows).totalUsd;
  // An empty cohort covers zero of a known cap. A nonempty cohort with
  // no observed cap has an unknown share.
  const capShare = (count: number, cap: number | null) => {
    if (depthCap == null || depthCap <= 0) return null;
    if (count === 0) return 0;
    return cap == null ? null : (cap / depthCap) * 100;
  };

  let agreementCount = 0;
  let agreementObservedCount = 0;
  for (const row of depthRows) {
    const candidates = row.statuses.price.sourceNames;
    if (!candidates) continue;
    const agreement = hasFamilyAgreement(candidates, pegCoinById.get(row.id)?.agreeSources);
    if (agreement == null) continue;
    agreementObservedCount++;
    if (agreement) agreementCount++;
  }

  const sourceDepthProgress = {
    totalCount,
    atTargetCount,
    exactTwoCount: exactTwo.length,
    belowTargetCount: totalCount - atTargetCount,
    marketCapComplete: priceSummary.marketCapComplete,
    atTargetPct: totalCount > 0 ? priceSummary.coveragePct : null,
    atTargetMcapPct: capShare(atTargetCount, priceSummary.coveredMcapUsd),
    exactTwoMcapPct: capShare(exactTwo.length, summarizeCoverageMarketCap(exactTwo).totalUsd),
    atLeastTwoCount: atLeastTwo.length,
    atLeastTwoMcapPct: capShare(atLeastTwo.length, summarizeCoverageMarketCap(atLeastTwo).totalUsd),
    agreementCount,
    agreementObservedCount,
  };

  const { pricingSources, authoritativeSources } = buildPricingSourceCounts(input.pegSummary.data);
  // Single O(n) pass tracking three extremes; ties resolve to the earliest
  // element, matching the prior stable-sort-then-[0] behavior. A fully
  // `data-unavailable` feature has no coverage verdict and must not win
  // "tightest reach" as a fabricated 0%.
  const featureExtremes = featureSummaries.reduce<{
    widest: CoverageFeatureSummary | null;
    narrowest: CoverageFeatureSummary | null;
    mostConcentrated: CoverageFeatureSummary | null;
  }>(
    (acc, summary) => {
      const coveragePct = summary.coveragePct;
      if (coveragePct == null) return acc;
      const mcapShare = summary.mcapSharePct ?? 0;
      if (
        acc.widest === null ||
        coveragePct > acc.widest.coveragePct! ||
        (coveragePct === acc.widest.coveragePct && mcapShare > (acc.widest.mcapSharePct ?? 0))
      ) {
        acc.widest = summary;
      }
      if (
        acc.narrowest === null ||
        coveragePct < acc.narrowest.coveragePct! ||
        (coveragePct === acc.narrowest.coveragePct && mcapShare < (acc.narrowest.mcapSharePct ?? 0))
      ) {
        acc.narrowest = summary;
      }
      if (
        summary.mcapSharePct != null &&
        (acc.mostConcentrated === null ||
          summary.mcapSharePct - coveragePct >
            acc.mostConcentrated.mcapSharePct! - acc.mostConcentrated.coveragePct!)
      ) {
        acc.mostConcentrated = summary;
      }
      return acc;
    },
    { widest: null, narrowest: null, mostConcentrated: null },
  );
  const widestFeature = featureExtremes.widest;
  const narrowestFeature = featureExtremes.narrowest;
  const mostConcentratedFeature = featureExtremes.mostConcentrated;

  const isStablecoinDataUnavailable = input.stablecoins.data === undefined && !!input.stablecoins.error;
  const isInitialDataLoading = coverageQueries.some((query) => query.data === undefined && !query.error);
  const unavailableFeatures = FEATURE_QUERY_AVAILABLE_KEYS.filter((key) => !queryAvailability[key]);

  // The page is only as current as its oldest contributing producer. TanStack's
  // `dataUpdatedAt` is this browser's fetch receipt, not a served generation.
  const producerClocksSec = coverageQueries
    .filter((query) => query.data !== undefined)
    .map((query) => query.meta?.updatedAt);
  const dataAsOfMs = producerClocksSec.length > 0 && producerClocksSec.every((ts): ts is number => typeof ts === "number" && Number.isFinite(ts))
    ? Math.min(...producerClocksSec) * 1000 : undefined;

  return {
    rows,
    safetyScoreResponse: input.reportCards.data,
    featureSummaries,
    sourceDepthProgress,
    pricingSources,
    authoritativeSources,
    widestFeature,
    narrowestFeature,
    mostConcentratedFeature,
    isInitialDataLoading,
    isStablecoinDataUnavailable,
    unavailableFeatures,
    dataAsOfMs,
    staleQueries: COVERAGE_MATRIX_QUERY_KEYS.map((preset) => {
      const query = input[preset];
      return {
        preset,
        dataUpdatedAt: query.dataUpdatedAt,
        error: query.error,
        hasData: query.data !== undefined,
        meta: query.meta,
      };
    }),
  };
}
