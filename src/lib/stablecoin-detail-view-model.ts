import {
  getClientVariantParent,
  getClientVariantRelationship,
  getClientVariants,
} from "@/lib/client-variant-registry";
import {
  buildMintAuthorityDetailViewModel,
} from "@/lib/stablecoin-detail-mint-authority-view-model";
import { buildStablecoinDetailHeroViewModel } from "@/lib/stablecoin-detail-hero-view-model";
import { readV9CardMintComponent, readV9CardIssuanceSummary } from "@/lib/safety-score-v9-card-readers";
import {
  buildDetailFeatureSnapshot,
  buildDetailMarketSnapshot,
  buildDetailPegPriceSnapshot,
  buildDetailStaleQueries,
  resolveReportCardSnapshotUpdatedAtMs,
} from "@/lib/stablecoin-detail-query-view-model";
import { listTrackedChains } from "@shared/lib/stablecoins/deployment-counts";
import type {
  BuildStablecoinDetailViewModelParams,
  StablecoinDetailViewModel,
} from "@/lib/stablecoin-detail-view-model-types";
import { canCarryPriceChecks } from "@shared/types/price";
import { isThreatBand, resolveMechanismArchetype } from "@shared/lib/classification";
import { resolveCoinStates } from "@shared/lib/coin-state";
import { isExpiredCuratedReviewedComposition } from "@shared/lib/live-reserve-freshness";
import { getReserves } from "@shared/lib/reserve-templates";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { deriveStablecoinVerdict } from "@shared/lib/stablecoin-verdict";

export { buildStablecoinDetailHeroViewModel };
export type { HeroCardViewModel, HeroTertiaryMetricViewModel } from "@/lib/stablecoin-detail-hero-view-model";
export type { BuildStablecoinDetailViewModelParams, StablecoinDetailSummary, StablecoinDetailViewModel } from "@/lib/stablecoin-detail-view-model-types";

/** A read that failed with no data retained; a refetch in flight is pending again. */
function isReadFailed(resource: { data?: unknown; error: unknown | null }): boolean {
  return resource.data === undefined && resource.error != null;
}

/** A first fetch in flight with no data yet (the prerender included), not a settled empty read. */
function isFirstReadPending(resource: { data?: unknown; isLoading?: boolean; error: unknown | null }): boolean {
  return resource.data === undefined && resource.error == null && resource.isLoading === true;
}

export function buildStablecoinDetailViewModel({
  core: { id, coin, summary, logoSrc, handleRetryAll, savedAssessment = null },
  queries,
  supplemental,
}: BuildStablecoinDetailViewModelParams): StablecoinDetailViewModel {
  const { supplyHistory, liveSummary, pegSummary, dexLiquidity, reportCards, redemptionBackstops } = queries;
  if (supplyHistory.isLoading || liveSummary.isLoading) return { status: "loading", handleRetryAll };
  const summaryData = liveSummary.data;
  if (!summaryData) {
    return {
      status: "list-error",
      listError: liveSummary.error ?? new Error("Stablecoin list data unavailable"),
      handleRetryAll,
    };
  }
  const coinData = {
    price: summaryData.price,
    priceSource: summaryData.priceSource,
    priceConfidence: summaryData.priceConfidence,
    priceUpdatedAt: summaryData.priceUpdatedAt,
    priceObservedAt: summaryData.priceObservedAt,
    priceObservedAtMode: summaryData.priceObservedAtMode,
    priceSyncedAt: summaryData.priceSyncedAt,
    priceChecks: canCarryPriceChecks(summaryData) ? summaryData.priceChecks : undefined,
    nominalPriceReference: summaryData.nominalPriceReference,
    supplyObservedAt: summaryData.supplyObservedAt,
    supplyRestored: summaryData.supplyRestored,
    supplyExcludedChains: summaryData.supplyExcludedChains,
    historyUnavailableReason: summaryData.historyUnavailableReason,
    pegType: `pegged${coin.flags.pegCurrency}`,
    chains: listTrackedChains(coin),
  };

  const isNavToken = coin.flags.navToken ?? false;
  const resolvedSupplyHistory = supplyHistory.data ?? [];
  const market = buildDetailMarketSnapshot(
    coin,
    summaryData,
    summaryData.nativeSupply,
    queries.annualPriceHistory?.data ?? resolvedSupplyHistory,
    supplemental.nowMs ?? Date.now(),
  );
  const pegPrice = buildDetailPegPriceSnapshot(id, coin, pegSummary.data, summaryData, supplemental.nowMs);
  const pegScoreResult = pegPrice.pegScoreResult
    ? {
        ...pegPrice.pegScoreResult,
        eventCount: pegPrice.pegScoreResult.eventCount ?? 0,
      }
    : null;
  const liquidityData = dexLiquidity.data?.[id];
  const redemptionBackstop = redemptionBackstops.data?.coins?.[id];
  const reportCard = reportCards.data?.cards.find((candidate) => candidate.id === id);
  const { availability: featureAvailability, states: featureStates } = buildDetailFeatureSnapshot(
    id,
    coin,
    queries,
    supplemental,
  );
  const variantRelationship = getClientVariantRelationship(id);
  const variantParent = getClientVariantParent(id);
  const childVariants = getClientVariants(id);
  const resolvedMechanismArchetype = resolveMechanismArchetype(coin, CLIENT_TRACKED_META_BY_ID);
  const reportCardPending = isFirstReadPending(reportCards);
  const mintAuthority = buildMintAuthorityDetailViewModel(
    coin,
    reportCard
      ? { mint: readV9CardMintComponent(reportCard), caps: reportCard.caps, issuanceSummary: readV9CardIssuanceSummary(reportCard) }
      : reportCards.data ? { mint: null, caps: [] } : null,
    { publicationPending: reportCardPending },
  );
  const stressBand = featureAvailability.stressSignal && isThreatBand(featureAvailability.stressSignal.band)
    ? featureAvailability.stressSignal.band
    : null;
  // A live (non-archived, fixed-peg) depeg: the resolver outlook leads and supersedes curated
  // non-danger depeg notices (a danger one stays critical, as in the lead slot).
  const liveDepeg = coin.status !== "frozen" && !isNavToken && pegScoreResult?.activeDepeg === true;
  const coinStates = resolveCoinStates({
    status: coin.status,
    notices: liveDepeg ? coin.notices?.filter((notice) => notice.kind !== "depeg" || notice.type === "danger") : coin.notices,
    activeDepeg: liveDepeg,
    deviationBps: pegPrice.deviationBps,
    ddrTier: supplemental.ddrVerdict?.tier,
    ddrMethodologyVersion: supplemental.ddrVerdict?.methodologyVersion,
    dewsBand: stressBand,
    nowSec: supplemental.nowSec,
  });
  const verdict = deriveStablecoinVerdict({
    status: coin.status,
    reportCardGrade: reportCard?.grade ?? null,
    pegScore: isNavToken ? null : pegScoreResult?.pegScore ?? null,
    dewsBand: stressBand,
    mechanismArchetype: resolvedMechanismArchetype ?? undefined,
    governance: coin.flags.governance,
    yieldBearing: coin.flags.yieldBearing ?? false,
    navToken: isNavToken,
    activeDepeg: !isNavToken && pegScoreResult?.activeDepeg === true,
  });
  const hero = buildStablecoinDetailHeroViewModel({
    coin,
    coinData,
    logoSrc,
    isNavToken,
    mcap: market.mcap,
    supply: market.supply,
    prevDay: market.prevDay,
    nativeSupply: market.nativeSupply,
    performanceVsUsd1y: market.performanceVsUsd1y,
    pegRef: pegPrice.pegRef,
    deviationBps: pegPrice.deviationBps,
    pegReferenceUnavailable: pegPrice.pegReferenceUnavailable,
    referenceNote: pegPrice.referenceNote,
    pegScoreResult,
    liquidityData,
    yieldRanking: featureAvailability.yieldRanking,
    stressSignal: featureAvailability.stressSignal,
    reportCard: reportCard ?? null,
    verdict,
    variantParent,
    variantKind: coin.variantKind ?? null,
    resolvedMechanismArchetype,
    mintAuthority,
    redemptionBackstop: redemptionBackstop ?? null,
    coinStates,
    priceUnusable: pegPrice.priceUnusable,
    priceInheritedFrom: summaryData.priceDerivation?.inheritedFrom ?? null,
    savedAssessment,
    pendingReads: {
      reportCard: reportCardPending,
      stress: isFirstReadPending(supplemental.stressSignals),
      liquidity: isFirstReadPending(dexLiquidity),
      peg: isFirstReadPending(pegSummary),
      yield: isFirstReadPending(supplemental.yieldRankings),
      // A deferred read (Risk section not reached yet) will still arrive: keep its slot.
      redemption: redemptionBackstops.enabled === false || isFirstReadPending(redemptionBackstops),
    },
    failedReads: {
      reportCard: isReadFailed(reportCards),
      stress: isReadFailed(supplemental.stressSignals),
      liquidity: isReadFailed(dexLiquidity),
    },
  });

  return {
    status: "ready",
    handleRetryAll,
    id,
    coin,
    summary,
    logoSrc,
    reportCard,
    reportCardsResponse: reportCards.data,
    reportCardUpdatedAt: resolveReportCardSnapshotUpdatedAtMs(reportCards),
    variantParent,
    variantSiblings: variantRelationship?.siblings ?? [],
    childVariants,
    isVariant: variantRelationship != null,
    hasVariants: childVariants.length > 0,
    coinData,
    ...market,
    pegRef: pegPrice.pegRef,
    deviationBps: pegPrice.deviationBps,
    pegReferenceUnavailable: pegPrice.pegReferenceUnavailable,
    referenceNote: pegPrice.referenceNote,
    isNavToken,
    pegScoreResult,
    consensusSources: pegPrice.consensusSources,
    agreeSources: pegPrice.agreeSources,
    dexPriceCheck: pegPrice.dexPriceCheck,
    liquidityData,
    yieldRanking: featureAvailability.yieldRanking,
    hasYieldSection: featureAvailability.hasYieldSection,
    stressSignal: featureAvailability.stressSignal,
    redemptionBackstop,
    hasFlows: featureAvailability.hasFlows,
    hasFlowHistory: featureAvailability.hasFlowHistory,
    hasBlacklist: featureAvailability.hasBlacklist,
    blacklistSymbol: featureAvailability.blacklistSymbol,
    supplyHistory: resolvedSupplyHistory,
    supplyUpdatedAt: supplyHistory.meta
      ? (supplyHistory.meta.updatedAt ?? 0) * 1000
      : supplyHistory.dataUpdatedAt,
    // Without an API result, the curated mix is judged on its own composition
    // date by the Worker's fallback rule (an expired USDT packet is unavailable).
    reserves: supplemental.reserves.live ?? (isExpiredCuratedReviewedComposition(
      coin, coin.reserveAdmissionSummary?.compositionAsOf, Math.floor((supplemental.nowMs ?? Date.now()) / 1000),
    ) ? { reserves: [], estimated: false, mode: "unavailable" } : getReserves(coin)),
    reserveFetchError: supplemental.reserves.error ?? null,
    supplyError: supplyHistory.error,
    staleQueries: buildDetailStaleQueries(queries, supplemental, id),
    featureStates,
    verdict,
    coinStates,
    mintAuthority,
    hero,
  };
}
