import { logWorkerEventArgs } from "../../lib/structured-log";
import type { PriceCacheEntry } from "../../lib/price-cache";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { BinanceFetchSession } from "../../lib/cex-tickers";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { CronProgressReporter } from "../../lib/cron-logger";
import { createEmptyGtProbeStats } from "../../lib/geckoterminal-price-probe-stats";
import { loadOpenConfirmedDepegs, summarizeOpenDepegContinuity } from "../../lib/open-confirmed-depegs";
import {
  applyConsensusResults,
  applyProtocolPriceOverrides,
  buildDlListPrices,
  buildPreviousTrustedPriceLookup,
  createValidationContextResolver,
  prevalidatePrices,
} from "./pricing";
import type { WithheldSevereQuote } from "../../lib/price-publish-policy";
import {
  createAuthoritativeLivePriceOverrideStats,
  fetchAuthoritativeLivePriceOverrides,
} from "../../lib/authoritative-price-sources";
import {
  fetchPrimaryPrices,
  hasMissingPrice,
  type PeggedAsset,
} from "./enrich-prices";
import {
  reportStablecoinsStage,
  returnIfAborted,
} from "./runtime";
import {
  loadReplayPriceCacheForTrustedContinuity,
} from "./shared";
import {
  isAbortResult,
  runSharedPriceCompletion,
} from "./post-enrichment";


interface StablecoinsPricingStageOptions {
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
  db: D1Database;
  assets: PeggedAsset[];
  previousAssetsById: Map<string, PeggedAsset>;
  replayPriceCache?: Map<string, PriceCacheEntry> | null;
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  syncStartSec: number;
  fxFallbackRates?: Record<string, number>;
  validationReferences?: PriceValidationReferences;
  coingeckoApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  binanceSession?: BinanceFetchSession;
}

export async function runStablecoinsPricingStage(
  options: StablecoinsPricingStageOptions,
) {
  const validationContexts = createValidationContextResolver();
  const replayPriceCache = options.replayPriceCache ?? await loadReplayPriceCacheForTrustedContinuity(options.db);
  const openConfirmedDepegs = await loadOpenConfirmedDepegs(options.db);
  const previousTrustedPrices = buildPreviousTrustedPriceLookup(
    options.previousAssetsById,
    options.syncStartSec,
    replayPriceCache,
  );
  // The inline GeckoTerminal probe is disabled at the Worker memory boundary. Keep this
  // explicit marker in the sync-stablecoins cron metadata for operational provenance.
  const gtProbe = {
    stats: {
      ...createEmptyGtProbeStats(),
      inlineDisabled: true,
      isolationReason: "worker-memory-boundary" as const,
    },
  };
  const dlListPrices = buildDlListPrices(options.assets);

  const primaryPricesAbort = returnIfAborted(options.signal, "primary-prices");
  if (primaryPricesAbort) return primaryPricesAbort;
  await reportStablecoinsStage(options.reportProgress, "price-enrichment", "Collecting primary stablecoin prices", {
    itemsTotal: options.assets.length,
    metadata: {
      subphase: "primary-provider-collection",
    },
  });
  const {
    results: primaryPriceResults,
    stats: priceValidationStats,
    providerDiagnostics: primaryProviderDiagnostics = [],
    preConsensusAmmQuotesByCoinId,
    chainlinkMarketQuotesByCoinId,
    tradedPairNativeQuotes,
    vetoedQuoteAssetIds,
    rejectedCgReasons,
    hiveVetoPrice,
  } = await fetchPrimaryPrices(
    options.assets,
    options.db,
    options.signal,
    options.validationReferences,
    options.coingeckoApiKey,
    options.chainRpcs,
    dlListPrices,
    undefined,
    {
      previousAssetsById: options.previousAssetsById,
      previousMissingGenerationsById: options.previousMissingGenerationsById,
      binanceSession: options.binanceSession,
    },
  );
  const primaryPricedCount = options.assets.length - options.assets.filter(hasMissingPrice).length;
  await reportStablecoinsStage(options.reportProgress, "price-enrichment-primary-complete", "Collected primary stablecoin prices", {
    itemsDone: primaryPricedCount,
    itemsTotal: options.assets.length,
    metadata: {
      subphase: "primary-consensus",
      countTotals: {
        pricedAssets: primaryPricedCount,
        missingPrices: options.assets.length - primaryPricedCount,
        primaryResults: primaryPriceResults.size,
        providerDiagnostics: primaryProviderDiagnostics.length,
      },
    },
  });
  const { rejectedSevereQuotes = [], ...validationStats } = priceValidationStats;
  const withheldSevereQuotes = new Map<string, WithheldSevereQuote>();
  applyConsensusResults({
    rejectedSevereQuotes,
    withheldSevereQuotes,
    assets: options.assets,
    primaryPriceResults,
    previousTrustedPrices,
    openConfirmedDepegs: openConfirmedDepegs.byId,
    validationContexts,
    validationReferences: options.validationReferences,
    syncStartSec: options.syncStartSec,
    reason: "primary",
    rejectedCgReasons,
  });
  prevalidatePrices({
    rejectedSevereQuotes,
    withheldSevereQuotes,
    assets: options.assets,
    primaryPriceResults,
    previousTrustedPrices,
    openConfirmedDepegs: openConfirmedDepegs.byId,
    validationContexts,
    validationReferences: options.validationReferences,
    logLabel: "Pre-rejected bad price",
  });
  const authoritativeOverrideStats = createAuthoritativeLivePriceOverrideStats();
  await reportStablecoinsStage(options.reportProgress, "price-enrichment-overrides", "Fetching protocol-backed price overrides", {
    itemsDone: primaryPricedCount,
    itemsTotal: options.assets.length,
    metadata: {
      subphase: "authoritative-overrides",
      gtProbe: {
        inlineDisabled: gtProbe.stats.inlineDisabled,
        isolationReason: gtProbe.stats.isolationReason,
      },
    },
  });
  const authoritativeOverrides = await fetchAuthoritativeLivePriceOverrides(
    options.assets,
    options.signal,
    options.validationReferences,
    {
      db: options.db,
      stats: authoritativeOverrideStats,
      chainRpcs: options.chainRpcs,
      previousMissingGenerationsById: options.previousMissingGenerationsById,
      previousAssetsById: options.previousAssetsById,
      priceCache: replayPriceCache,
    },
  );
  applyProtocolPriceOverrides({
    assets: options.assets,
    overrides: authoritativeOverrides,
    previousTrustedPrices,
    validationContexts,
    validationReferences: options.validationReferences,
    syncStartSec: options.syncStartSec,
    authoritativeOverrideStats,
  });

  const priceCompletion = await runSharedPriceCompletion({
    chainRpcs: options.chainRpcs,
    assets: options.assets,
    db: options.db,
    syncStartSec: options.syncStartSec,
    signal: options.signal,
    fxFallbackRates: options.fxFallbackRates,
    validationReferences: options.validationReferences,
    validationContexts,
    primaryPriceResults,
    preConsensusAmmQuotesByCoinId,
    chainlinkMarketQuotesByCoinId,
    vetoedQuoteAssetIds,
    previousTrustedPrices,
    openConfirmedDepegs: openConfirmedDepegs.byId,
    authoritativeOverrides,
    authoritativeOverrideStats,
    previousMissingGenerationsById: options.previousMissingGenerationsById,
    priceCache: replayPriceCache,
    rejectedCgReasons,
    hiveVetoPrice,
  }, "");
  if (isAbortResult(priceCompletion)) return priceCompletion;
  const { priceCacheEntries, ...metadata } = priceCompletion;
  const openDepegContinuity = summarizeOpenDepegContinuity(
    openConfirmedDepegs,
    options.assets
      .filter((asset) => !hasMissingPrice(asset) && asset.pricePublicationReason === "open-confirmed-depeg-continuity")
      .map((asset) => asset.id),
  );
  const {
    authoritativeOverrideCount, rejectedCount, cachedFallbackCount,
    priceObservationEffectiveness,
  } = metadata;

  if (authoritativeOverrideCount > 0) {
    logWorkerEventArgs("handler", "info",
      `[sync-stablecoins] Applied ${authoritativeOverrideCount} protocol-backed price override${authoritativeOverrideCount === 1 ? "" : "s"}`,
    );
  }
  if (rejectedCount > 0) {
    logWorkerEventArgs("handler", "info", `[sync-stablecoins] Rejected ${rejectedCount} unreasonable prices`);
  }
  if (cachedFallbackCount > 0) {
    logWorkerEventArgs("handler", "info", `[sync-stablecoins] Applied ${cachedFallbackCount} cached fallback prices`);
  }
  await reportStablecoinsStage(options.reportProgress, "price-validation", "Validated stablecoin prices", {
    itemsDone: options.assets.length - options.assets.filter(hasMissingPrice).length,
    itemsTotal: options.assets.length,
    metadata: {
      authoritativeOverrides: authoritativeOverrideCount,
      authoritativeOverrideStats,
      rejectedPrices: rejectedCount,
      cachedFallbackPrices: cachedFallbackCount,
      priceObservationEffectiveness,
      openDepegContinuity,
    },
  });

  return {
    metadata: {
      ...metadata,
      openDepegContinuity,
      enrichStats: null,
      priceValidationStats: validationStats,
      rejectedSevereQuotes,
      gtProbe,
    },
    priceCacheEntries,
    providerDiagnostics: primaryProviderDiagnostics,
    primaryPriceResults,
    vetoedQuoteAssetIds,
    withheldSevereQuotes,
    tradedPairNativeQuotes,
  };
}
