import { logWorkerEventArgs } from "../../lib/structured-log";
import { evaluateCoingeckoMicroVolumeOutlier } from "../../lib/coingecko-simple-price";
import { evaluateHiveCgDivergenceVeto, HIVE_MARKET_POLICY } from "../../lib/hive-market-price";
import {
  createPricingAssetAttempt,
  recordCurveRejection,
  MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC,
  type PricingAssetAttemptRecord,
  type PricingProviderAttemptDiagnostic,
} from "../../lib/pricing-provider-diagnostics";
import {
  getReferencePriceForContext,
  validatePriceCandidate,
  FIAT_UPPER_BAND_REQUIRES_CORROBORATION,
  buildPriceValidationContext,
  type PriceValidationReferences,
} from "../../lib/price-validation";
import { getDexAggregateRejectionReason } from "../../lib/depeg-trust-policy";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { USDS_UNISWAP_V4_STABLECOIN_ID } from "../../lib/dex-liquidity-price-lineage";
import { hasIndependentMarketFamilies, isEligibleDexMarketMarkSource } from "../../lib/dex-api-token-pricing";
import { computePriceConsensus, type SourcePrice } from "../../lib/price-consensus";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import {
  CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
  COINGECKO_MICRO_VOLUME_MIN_USD,
  COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS,
  isHardPricingTrustTier,
  isListAggregatorOnlyPair,
} from "@shared/lib/pricing-source-policy";
import {
  matchesCuratedBinanceAsset,
  matchesCuratedBitstampAsset,
  matchesCuratedCoinbaseAsset,
  matchesCuratedKrakenAsset,
} from "@shared/lib/pricing-provider-config";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { validateCompositePricingSourceFreshness, validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import {
  buildPrimarySourceCandidates,
  getDexCoLegBudgetSec,
  isDexLegWithinCoLegBudget,
  type DlListQuote,
  type PrimaryDexCandidateTelemetry,
  type PrimaryCollectedQuotes,
} from "../../lib/primary-price-collector";
import type { DexPriceRow, DexPriceSourceLoadTelemetry } from "../../lib/depeg-helpers";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import type { PrimaryPriceWithFiatPremiumEvidence, ValidationContextResolver } from "./pricing";
import type {
  PrimaryConsensusQuoteMaps,
  PrimaryDexPriceSources,
  PrimaryDexRows,
} from "./enrich-prices-primary-provider-collection";
import { recordRejectedQuote, isUsableGeckoId, type PeggedAsset, type PriceValidationStats, type PrimaryPriceResult } from "./enrich-prices-shared";

const VUSD_PRIMARY_DEX_AGGREGATE_ID = "vusd-virtue";

const wrapperGuards = CURVE_POOL_CONFIGS.flatMap(({ stablecoinId, hop, chain, poolAddress }) => {
  const wrapperId = hop?.wrapper?.wrapperStablecoinId;
  return wrapperId ? [{ stablecoinId, wrapperId, chain, poolAddress }] : [];
});

/** The market mark only guards a wrapper conversion. It can expire while other providers finish. */
function currentCurvePrice(
  assetId: string, maps: PrimaryConsensusQuoteMaps, nowSec: number, diagnostics?: PricingProviderAttemptDiagnostic[],
): number | null {
  const price = maps.curvePrices.get(assetId);
  if (price == null) return null;
  for (const route of wrapperGuards) {
    if (route.stablecoinId !== assetId) continue;
    const geckoId = WORKER_ACTIVE_META_BY_ID.get(route.wrapperId)?.geckoId;
    const mark = geckoId ? maps.cgQuotes.get(geckoId) : null;
    if (mark?.observedAtMode !== "upstream" || !Number.isSafeInteger(mark.observedAt) || !validatePricingSourceFreshness({
      source: "coingecko", observedAt: mark.observedAt, nowSec, requireObservedAt: true, maxFutureSkewSec: 0,
    }).accepted) {
      const curve = diagnostics?.find(row => row.source === "curve-onchain" && row.stage === "primary" && row.resolvedCount);
      if (curve?.resolvedCount) {
        curve.resolvedCount--;
        recordCurveRejection(curve, { ...route, reason: "wrapper-mark-unavailable" }, nowSec);
      }
      return null;
    }
  }
  return price;
}

function isPrimaryPublicationDexAggregateEligible(
  assetId: string,
  row: DexPriceRow,
  nowSec: number,
): boolean {
  const trustTier = assetId === VUSD_PRIMARY_DEX_AGGREGATE_ID ? "ui" : "depeg";
  const reason = getDexAggregateRejectionReason(row, nowSec, trustTier);
  if (reason != null) logWorkerEventArgs("handler", "info",
    `[primary-prices] dex-aggregate-filter ${JSON.stringify({
      stablecoinId: assetId, reason, tier: trustTier, updatedAt: row.updated_at,
      aggregateObservedAt: row.aggregateObservedAt ?? null, sourceTotalTvl: row.source_total_tvl,
    })}`,
  );
  return reason == null;
}

/** Re-runs a DEX-backed fixed-peg consensus on its agreeing non-DEX market quotes alone, keeping their own clock. */
function independentMarketMark(
  sources: readonly SourcePrice[],
  agreeSources: readonly string[],
  pegRef: number | null,
): PrimaryPriceWithFiatPremiumEvidence["independentMarketMark"] {
  if (agreeSources.every(isEligibleDexMarketMarkSource)) return undefined;
  const subset = computePriceConsensus(sources.filter((quote) => !quote.nonVotingReason && agreeSources.includes(quote.source) &&
    isEligibleDexMarketMarkSource(quote.source) && !quote.upstreamKeys?.some(isCanonicalPricePoolKey)),
  pegRef, DIVERGENCE_THRESHOLD_BPS, { mode: "fixed" });
  if (subset?.confidence !== "high" || !hasIndependentMarketFamilies(subset.agreeSources)) return undefined;
  const { observedAt, observedAtMode } = subset;
  if (!Number.isSafeInteger(observedAt) || observedAt! <= 0 ||
    (observedAtMode !== "upstream" && observedAtMode !== "local_fetch")) return undefined;
  const keys = subset.agreeSources.map((source) => subset.upstreamKeysBySource?.[source] ?? []);
  return {
    priceUsd: subset.price, observedAtSec: observedAt!, observedAtMode, source: subset.source,
    ...(keys.every((row) => row.length > 0) ? { upstreamKeys: [...new Set(keys.flat())].sort() } : {}),
  };
}

export function buildPrimaryConsensusResults(params: {
  candidates: PeggedAsset[];
  references?: PriceValidationReferences;
  quoteMaps: PrimaryConsensusQuoteMaps;
  dexRows: PrimaryDexRows;
  dexPriceSources: PrimaryDexPriceSources;
  nowSec: number;
  resolveDlListQuote: (assetId: string) => DlListQuote | undefined;
  results: Map<string, PrimaryPriceResult>;
  stats: PriceValidationStats;
  validationContexts?: ValidationContextResolver;
  dexPriceSourceTelemetry?: DexPriceSourceLoadTelemetry;
  providerDiagnostics?: PricingProviderAttemptDiagnostic[];
  rejectedCgReasons?: Map<string, string>;
}): void {
  logDexPriceSourceLoadTelemetry(params.dexPriceSourceTelemetry);

  const cgAssetAttempts: PricingAssetAttemptRecord[] = [];
  let cgCandidateCount = 0;
  let cgResolvedCount = 0;
  let cgVolumeUnavailableCount = 0;
  let cgRejectedCount = 0;
  const hiveDiagnostic = params.providerDiagnostics?.find((d) => d.source === "hive-native-cg")?.nativeMarket;

  for (const asset of params.candidates) {
    // Resolved once per asset: strip fill-default intake list quotes before consensus.
    const dlListQuote = asset.priceListFillDefault ? undefined : params.resolveDlListQuote(asset.id);
    const geckoId = isUsableGeckoId(asset.geckoId) ? asset.geckoId : null;
    const cgQuote = geckoId ? (params.quoteMaps.cgQuotes.get(geckoId) ?? null) : null;
    const rawCgPrice = cgQuote?.price ?? null;
    const context =
      params.validationContexts?.get(asset) ??
      buildPriceValidationContext({
        stablecoinId: String(asset.id),
        pegType: asset.pegType,
        navToken: asset.navToken,
        commodityOunces: asset.commodityOunces,
      });
    const pegRef = context.navToken ? null : getReferencePriceForContext(context, params.references);

    let cgPrice: number | null = cgQuote?.observedAtMode === "upstream" ? rawCgPrice : null;
    if (cgPrice != null && cgQuote != null) {
      cgCandidateCount++;
      const microVolCheck = evaluateCoingeckoMicroVolumeOutlier({
        price: cgPrice,
        volume24hUsd: cgQuote.volume24hUsd,
        context,
        references: params.references,
      });
      if (microVolCheck.status === "volume_unavailable") {
        cgVolumeUnavailableCount++;
        params.stats.cgVolumeUnavailable = (params.stats.cgVolumeUnavailable ?? 0) + 1;
      } else if (microVolCheck.status === "rejected") {
        recordRejectedQuote(params.stats.rejectedSevereQuotes ??= [], {
          stablecoinId: asset.id, price: cgPrice, referencePrice: microVolCheck.referencePrice,
          deviationBps: Math.round(microVolCheck.deviationBps), volume24hUsd: microVolCheck.volume24hUsd,
          observedAt: cgQuote.observedAt, reason: microVolCheck.reason,
        });
        cgPrice = null;
        cgRejectedCount++;
        params.stats.cgMicroVolumeRejected = (params.stats.cgMicroVolumeRejected ?? 0) + 1;
        params.rejectedCgReasons?.set(asset.id, microVolCheck.reason);
        cgAssetAttempts.push(createPricingAssetAttempt({
          assetId: asset.id,
          adapter: "coingecko",
          source: "coingecko",
          state: "attempted",
          result: "rejected",
          rejectionClass: microVolCheck.reason,
          candidateAt: params.nowSec,
          observedAt: cgQuote.observedAt ?? null,
        }));
        logWorkerEventArgs("handler", "warn",
          `[primary-prices] coingecko-quote-filter ${JSON.stringify({
            stablecoinId: asset.id,
            symbol: asset.symbol,
            reason: microVolCheck.reason,
            price: rawCgPrice,
            referencePrice: microVolCheck.referencePrice,
            deviationBps: Math.round(microVolCheck.deviationBps),
            volume24hUsd: microVolCheck.volume24hUsd,
            minVolumeUsd: COINGECKO_MICRO_VOLUME_MIN_USD,
            maxDeviationBps: COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS,
          })}`,
        );
      }
    }

    if (asset.id === "hbd-hive") {
      const hiveVetoPrice = params.quoteMaps.hiveVetoMid?.price ?? params.quoteMaps.hiveNativeQuote?.price ?? null;
      if (cgPrice != null) {
        const veto = evaluateHiveCgDivergenceVeto({
          cgPrice,
          hiveVetoMid: hiveVetoPrice,
          unavailableReason: params.quoteMaps.hiveVetoUnavailableReason,
        });
        if (veto.status === "vetoed") {
          cgPrice = null;
          cgRejectedCount++;
          params.stats.hiveDivergenceVetoed = (params.stats.hiveDivergenceVetoed ?? 0) + 1;
          params.rejectedCgReasons?.set(asset.id, veto.reason);
          cgAssetAttempts.push(createPricingAssetAttempt({
            assetId: asset.id,
            adapter: "coingecko",
            source: "coingecko",
            state: "attempted",
            result: "rejected",
            rejectionClass: veto.reason,
            candidateAt: params.nowSec,
            observedAt: cgQuote?.observedAt ?? null,
          }));
          if (hiveDiagnostic) {
            hiveDiagnostic.vetoStatus = "vetoed";
            hiveDiagnostic.vetoReason = veto.reason;
            hiveDiagnostic.vetoDivergenceBps = Math.round(veto.divergenceBps);
          }
          logWorkerEventArgs("handler", "warn",
            `[primary-prices] hbd-hive-veto ${JSON.stringify({
              stablecoinId: asset.id,
              reason: veto.reason,
              cgPrice: rawCgPrice,
              hiveMidPrice: veto.hiveMidPrice,
              divergenceBps: Math.round(veto.divergenceBps),
              maxDivergenceBps: HIVE_MARKET_POLICY.cgDivergenceVetoMaxBps,
            })}`,
          );
        } else if (veto.status === "agreed") {
          if (hiveDiagnostic) {
            hiveDiagnostic.vetoStatus = "agreed";
            hiveDiagnostic.vetoReason = null;
            hiveDiagnostic.vetoDivergenceBps = Math.round(veto.divergenceBps);
          }
        } else {
          params.stats.hiveVetoUnavailable = (params.stats.hiveVetoUnavailable ?? 0) + 1;
          if (hiveDiagnostic) {
            hiveDiagnostic.vetoStatus = "unavailable";
            hiveDiagnostic.vetoReason = veto.reason;
            hiveDiagnostic.vetoDivergenceBps = null;
          }
          logWorkerEventArgs("handler", "info",
            `[primary-prices] hbd-hive-veto-unavailable ${JSON.stringify({
              stablecoinId: asset.id,
              reason: veto.reason,
            })}`,
          );
        }
      } else if (hiveDiagnostic) {
        hiveDiagnostic.vetoStatus = hiveVetoPrice != null ? "no_cg_quote" : "unavailable";
        hiveDiagnostic.vetoReason = hiveVetoPrice != null
          ? null
          : (params.quoteMaps.hiveVetoUnavailableReason ?? "hive_market_unavailable");
        hiveDiagnostic.vetoDivergenceBps = null;
      }
    }

    if (cgPrice != null) {
      cgResolvedCount++;
    }

    const symbol = asset.symbol.toUpperCase();
    const binanceAllowedForAsset = matchesCuratedBinanceAsset(symbol, asset.id);
    const bitstampAllowedForAsset = matchesCuratedBitstampAsset(symbol, asset.id);
    const krakenAllowedForAsset = matchesCuratedKrakenAsset(symbol, asset.id);
    const coinbaseAllowedForAsset = matchesCuratedCoinbaseAsset(symbol, asset.id);
    const krakenUpstreamObservedAt = krakenAllowedForAsset
      ? params.quoteMaps.krakenObservedAtBySymbol.get(symbol)
      : undefined;
    const hasKrakenUpstreamClock = krakenUpstreamObservedAt != null;
    // The depth book may age out while the remaining providers are collected;
    // a stale book stays rejected and is never re-clocked to local fetch time.
    const freshKrakenUpstreamClock = hasKrakenUpstreamClock && validatePricingSourceFreshness({
      source: "kraken",
      observedAt: krakenUpstreamObservedAt,
      observedAtMode: "upstream",
      nowSec: params.nowSec,
      requireObservedAt: true,
      maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
    }).accepted ? krakenUpstreamObservedAt : undefined;
    const collectedQuotes: PrimaryCollectedQuotes = {
      cgPrice,
      cgObservedAt: cgQuote?.observedAt ?? null,
      cgObservedAtMode: cgQuote?.observedAtMode ?? null,
      dlListQuote,
      binancePrice: binanceAllowedForAsset ? (params.quoteMaps.binancePrices.get(symbol) ?? null) : null,
      binanceObservedAt: binanceAllowedForAsset ? params.quoteMaps.binanceObservedAt : null,
      krakenPrice: !krakenAllowedForAsset
        ? null
        : hasKrakenUpstreamClock
          ? (freshKrakenUpstreamClock != null ? (params.quoteMaps.krakenPrices.get(symbol) ?? null) : null)
          : (params.quoteMaps.krakenPrices.get(symbol) ?? null),
      krakenObservedAt: !krakenAllowedForAsset || hasKrakenUpstreamClock ? null : params.quoteMaps.krakenObservedAt,
      krakenMarketObservedAt: freshKrakenUpstreamClock,
      krakenQuoteBasis: !krakenAllowedForAsset
        ? undefined
        : hasKrakenUpstreamClock
          ? (freshKrakenUpstreamClock != null ? "bid-ask-midpoint" : undefined)
          : params.quoteMaps.krakenQuoteBasisBySymbol.get(symbol),
      bitstampPrice: bitstampAllowedForAsset ? (params.quoteMaps.bitstampPrices.get(symbol) ?? null) : null,
      bitstampObservedAt: bitstampAllowedForAsset ? (params.quoteMaps.bitstampObservedAtBySymbol.get(symbol) ?? null) : null,
      coinbasePrice: coinbaseAllowedForAsset ? (params.quoteMaps.coinbasePrices.get(symbol) ?? null) : null,
      coinbaseMaxAgeSec: params.quoteMaps.coinbaseMaxAgeSecBySymbol?.get(symbol),
      coinbaseObservedAt: coinbaseAllowedForAsset ? (params.quoteMaps.coinbaseObservedAtBySymbol.get(symbol) ?? null) : null,
      curvePrice: currentCurvePrice(asset.id, params.quoteMaps, params.nowSec, params.providerDiagnostics),
      curveObservedAt: params.quoteMaps.curveObservedAtByCoinId.get(asset.id) ?? null,
      curvePricePoolKeys: params.quoteMaps.curvePricePoolKeysByCoinId.get(asset.id),
      curveAnchorVenueKeys: params.quoteMaps.curveAnchorVenueKeysByCoinId?.get(asset.id),
      usdcAnchorVenueKey: params.quoteMaps.usdcAnchorVenueKey,
      curveOraclePrice: params.quoteMaps.curveOraclePrice,
      curveOracleObservedAt: params.quoteMaps.curveOracleObservedAt,
      uniswapV4OnchainQuote: asset.id === USDS_UNISWAP_V4_STABLECOIN_ID && !params.quoteMaps.vetoedQuoteAssetIds?.has("usdt-tether")
        ? params.quoteMaps.uniswapV4QuotesByCoinId?.get(asset.id) : undefined,
      navQuote: params.quoteMaps.navPrices.get(asset.id),
      hiveNativeQuote: asset.id === "hbd-hive" ? params.quoteMaps.hiveNativeQuote ?? undefined : undefined,
      protocolSources: params.dexPriceSources.get(asset.id),
      preConsensusAmmQuotes: params.quoteMaps.preConsensusAmmQuotesByCoinId?.get(asset.id),
      additionalCexQuotes: params.quoteMaps.additionalCexQuotesByCoinId?.get(asset.id),
      chainlinkMarketQuote: params.quoteMaps.chainlinkMarketQuotesByCoinId?.get(asset.id),
      dexAggregateQuote: undefined,
    };
    const dexRow = params.dexRows.get(asset.id);
    const eligibleDexAggregate =
      dexRow && isPrimaryPublicationDexAggregateEligible(asset.id, dexRow, params.nowSec) ? dexRow : undefined;
    const consensusMode = context.navToken ? "nav" : "fixed";
    const sourceBuildOptions = {
      divergenceThresholdBps: DIVERGENCE_THRESHOLD_BPS,
      nowSec: params.nowSec,
      freshLegsAgree: (legs: readonly SourcePrice[]) => {
        const freshConsensus = computePriceConsensus([...legs], pegRef, DIVERGENCE_THRESHOLD_BPS, { mode: consensusMode });
        // A list-aggregator pair publishes as `single-source` after hardening, so
        // it cannot establish independent fresh-leg agreement here.
        return freshConsensus?.confidence === "high" && !isListAggregatorOnlyPair(freshConsensus.agreeSources);
      },
      fallbackLaneLandsInHardGroup: (legs: readonly SourcePrice[], lane: SourcePrice) => {
        const rejoined = computePriceConsensus([...legs], pegRef, DIVERGENCE_THRESHOLD_BPS, { mode: consensusMode });
        if (rejoined?.confidence !== "high" || !rejoined.agreeSources.includes(lane.source)) return false;
        return rejoined.agreeSources.some((source) =>
          source !== lane.source &&
          isHardPricingTrustTier(getPricingSourceRegistryEntry(source)?.trustTier));
      },
    };
    const select = (quotes: PrimaryCollectedQuotes) => {
      let build = buildPrimarySourceCandidates(asset, quotes, sourceBuildOptions);
      const voters = build.sources.filter((source) => source.nonVotingReason == null);
      // As the sole leg the aggregate keeps its own window and publishes as single-source.
      if (eligibleDexAggregate && (!voters.length ||
        isDexLegWithinCoLegBudget(eligibleDexAggregate.aggregateObservedAt!, voters, params.nowSec))) {
        build = buildPrimarySourceCandidates(asset, { ...quotes, dexAggregateQuote: eligibleDexAggregate }, sourceBuildOptions);
      }
      const consensus = computePriceConsensus(build.sources, pegRef, DIVERGENCE_THRESHOLD_BPS, { mode: consensusMode });
      return { ...build, consensus };
    };
    let selection = select(collectedQuotes);
    const pool = collectedQuotes.uniswapV4OnchainQuote;
    const poolSource = "uniswap-v4-onchain";
    // The cluster inherits its oldest clock. A new pool vote must not make an otherwise usable USDS parent stale.
    // Rebuild from the original inputs so that even DEX co-leg budgets and independent venues are reconsidered.
    if (pool && selection.consensus?.agreeSources.includes(poolSource) && selection.consensus.agreeSources.length > 1 &&
      !validatePricingSourceFreshness({
        source: poolSource, observedAt: selection.consensus.observedAt, nowSec: params.nowSec,
        maxAgeSec: getDexCoLegBudgetSec([{ source: poolSource }]),
      }).accepted) {
      const withoutPool = select({ ...collectedQuotes, uniswapV4OnchainQuote: undefined });
      const alternative = withoutPool.consensus;
      // Prefer an equivalent, independently usable parent. Otherwise keep the original
      // agreement with its actual oldest clock, including the existing degraded DEX fallback.
      if (alternative?.confidence === "high" && !isListAggregatorOnlyPair(alternative.agreeSources) &&
        pricesAgreeWithinBps(alternative.price, selection.consensus.price, DIVERGENCE_THRESHOLD_BPS) &&
        validateCompositePricingSourceFreshness({
          source: alternative.source, observedAt: alternative.observedAt, observedAtMode: alternative.observedAtMode,
          nowSec: params.nowSec, requireObservedAt: true,
        }).accepted) {
        (alternative.diagnosticPrices ??= {})[poolSource] = pool.price;
        selection = withoutPool;
      }
    }
    const {
      consensus,
      sources,
      hasPromotedDexProtocolSource,
      coLegHeldDexSources,
      dexCandidateTelemetry,
      priceSourceConfidenceProfile,
    } = selection;

    logDexCandidateTelemetry(dexCandidateTelemetry);

    if (!hasPromotedDexProtocolSource && dexCandidateTelemetry.some((candidate) =>
      candidate.status === "excluded" &&
      (candidate.reason === "lacked_corroboration" || candidate.reason === "outside_co_leg_budget")
    )) {
      const suppressedReasons = [...new Set(dexCandidateTelemetry.flatMap((candidate) =>
        candidate.status === "excluded" &&
        (candidate.reason === "lacked_corroboration" || candidate.reason === "outside_co_leg_budget")
          ? [`${candidate.sourceKey}:${candidate.reason}`]
          : []))];
      logWorkerEventArgs("handler", "info",
        `[primary-prices] ${asset.symbol}: suppressed promoted DEX source(s) (${suppressedReasons.join(", ")})`);
    }

    params.stats.attempted++;

    if (!consensus) continue;

    const result: PrimaryPriceWithFiatPremiumEvidence = {
      ...consensus,
      ...(collectedQuotes.preConsensusAmmQuotes && { preConsensusAmmQuotes: collectedQuotes.preConsensusAmmQuotes }),
      dlPrice: dlListQuote?.price ?? null,
      cgPrice,
      // A lane held out only by the co-leg budget was still read this run: it
      // stays an available, non-voting candidate, so source depth is unchanged.
      candidateSources: [...new Set([
        ...Object.keys(consensus.allPrices), ...Object.keys(consensus.diagnosticPrices ?? {}), ...coLegHeldDexSources,
      ])],
      priceSourceConfidenceProfile,
    };
    if (consensus.priceEstimator === "selected_source" && consensus.selectedSource === "kraken") {
      result.priceQuoteBasis = collectedQuotes.krakenQuoteBasis;
    }
    const needsPremiumEvidence = context.pegClass === "fiat_fx" &&
      validatePriceCandidate(consensus.price, context, "primary_authoritative", params.references).reasonCode === FIAT_UPPER_BAND_REQUIRES_CORROBORATION;
    const selected = consensus.priceEstimator === "cluster_median" ? consensus.agreeSources : [consensus.selectedSource];
    if (needsPremiumEvidence || consensus.observedAt != null) {
      const inputs = params.dexPriceSources.get(asset.id) ?? [];
      const resolvedRows = sources.flatMap((quote) => {
        const at = quote.observedAt;
        if (sources.some((other) => other !== quote && !other.nonVotingReason && other.source === quote.source &&
          other.observedAt === at && other.price === quote.price)) return [];
        if (quote.nonVotingReason || !at || consensus.observedAtBySource[quote.source] !== at ||
          consensus.allPrices[quote.source] !== quote.price) return [];
        let upstreamKeys: readonly string[] | undefined;
        let premiumEligible = true;
        if (quote.source === "dex-promoted") {
          upstreamKeys = eligibleDexAggregate?.upstreamKeys;
        } else if (quote.metadata?.executableDepthVerified === true) {
          upstreamKeys = quote.upstreamKeys;
        } else if (quote.source.endsWith("-dex")) {
          const matching = inputs.filter((row) => `${row.protocol}-dex` === quote.source &&
            row.price === quote.price && row.observedAt === at && row.pricePoolKeys === quote.metadata?.pricePoolKeys);
          if (matching.length === 1) upstreamKeys = matching[0]?.upstreamKeys;
        } else {
          upstreamKeys = quote.upstreamKeys;
          premiumEligible = quote.source === "curve-onchain" || quote.observedAtMode === "upstream";
        }
        return upstreamKeys?.length ? [{ source: quote.source, priceUsd: quote.price, observedAtSec: at, upstreamKeys, premiumEligible }] : [];
      });
      const bySource = Object.fromEntries(resolvedRows.map((row) => [row.source, row]));
      if (consensus.observedAt != null && selected.length > 0 && selected.every((key) => bySource[key]?.upstreamKeys.length)) {
        result.upstreamKeys = [...new Set(selected.flatMap((key) => bySource[key]!.upstreamKeys))].sort();
        const pools = result.upstreamKeys.filter(isCanonicalPricePoolKey);
        if (pools.length) result.pricePoolKeys = pools;
      }
      if (needsPremiumEvidence) {
        result.fiatPremiumEvidence = Object.fromEntries(resolvedRows.filter((row) => row.premiumEligible)
          .map(({ source, priceUsd, observedAtSec, upstreamKeys }) => [source, { priceUsd, observedAtSec, upstreamKeys }]));
      }
    }
    if (!context.navToken && consensus.confidence === "high") {
      const mark = independentMarketMark(sources, consensus.agreeSources, pegRef);
      if (mark) result.independentMarketMark = mark;
    }
    params.results.set(asset.id, result);

    if (consensus.confidence === "high") {
      params.stats.high++;
    } else if (consensus.confidence === "single-source") {
      params.stats.singleSource++;
    } else {
      params.stats.low++;
    }

    if (consensus.confidence === "single-source" && consensus.source === "coingecko") {
      params.stats.cgOnly++;
    }

    if (consensus.disagreeSources.length > 0) {
      const highWeightDisagrees = sources
        .filter((source) => (source.weight >= 2 || source.nonVotingReason) && consensus.disagreeSources.includes(source.source))
        .map((source) => `${source.source}($${source.price.toFixed(4)})`);
      if (highWeightDisagrees.length > 0) {
        logWorkerEventArgs("handler", "info",
          `[primary-prices] ${asset.symbol}: high-weight disagree: ${highWeightDisagrees.join(", ")} ` +
            `vs consensus $${consensus.price.toFixed(4)}`,
        );
      }
    }
  }

  if (params.providerDiagnostics && (cgAssetAttempts.length > 0 || cgVolumeUnavailableCount > 0)) {
    params.providerDiagnostics.push({
      source: "coingecko",
      stage: "primary",
      endpoint: "api.coingecko.com/api/v3/simple/price",
      status: 200,
      ok: true,
      success: true,
      candidateCount: cgCandidateCount,
      resolvedCount: cgResolvedCount,
      ...(cgRejectedCount > 0 ? { rejectionReasonCounts: { "price-rejected": cgRejectedCount } } : {}),
      ...(cgAssetAttempts.length > 0
        ? { assetAttempts: cgAssetAttempts.slice(0, MAX_ASSET_ATTEMPTS_PER_DIAGNOSTIC) }
        : {}),
    });
  }
}

export function logDexPriceSourceLoadTelemetry(telemetry: DexPriceSourceLoadTelemetry | undefined): void {
  if (!telemetry) return;
  for (const row of telemetry.staleRows) {
    logWorkerEventArgs("handler", "info",
      `[primary-prices] dex-source-filter ${JSON.stringify({
        stablecoinId: row.stablecoinId,
        reason: "stale_source_age",
        updatedAt: row.updatedAt,
        ageSec: row.ageSec,
        maxAgeSec: row.maxAgeSec,
      })}`,
    );
  }
  for (const row of telemetry.malformedRows) {
    logWorkerEventArgs("handler", "info",
      `[primary-prices] dex-source-filter ${JSON.stringify({
        stablecoinId: row.stablecoinId,
        reason: "malformed_price_sources_json",
        decodeReason: row.reason,
        updatedAt: row.updatedAt,
      })}`,
    );
  }
}

function logDexCandidateTelemetry(telemetry: PrimaryDexCandidateTelemetry[]): void {
  for (const candidate of telemetry) {
    if (candidate.status !== "excluded") continue;
    logWorkerEventArgs("handler", "info",
      `[primary-prices] dex-candidate-filter ${JSON.stringify({
        stablecoinId: candidate.stablecoinId,
        symbol: candidate.symbol,
        protocol: candidate.protocol,
        sourceKey: candidate.sourceKey,
        chain: candidate.chain,
        price: candidate.price,
        tvl: candidate.tvl,
        updatedAt: candidate.updatedAt,
        reason: candidate.reason,
        thresholdTvlUsd: candidate.thresholdTvlUsd,
        divergenceThresholdBps: candidate.divergenceThresholdBps,
        coLegBudgetSec: candidate.coLegBudgetSec,
        ageSec: candidate.ageSec,
      })}`,
    );
  }
}
