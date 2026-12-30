import type { PriceCacheEntry } from "../../lib/price-cache";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { BinanceFetchSession } from "../../lib/cex-tickers";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { CronProgressReporter } from "../../lib/cron-logger";
import { createEmptyGtProbeStats } from "../../lib/geckoterminal-price-probe-stats";
import { loadOpenConfirmedDepegs } from "../../lib/open-confirmed-depegs";
import {
  applyConsensusResults,
  buildDlListPrices,
  buildPreviousTrustedPriceLookup,
  createValidationContextResolver,
  prevalidatePrices,
} from "./pricing";
import type { WithheldSevereQuote } from "../../lib/price-publish-policy";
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
} from "./supply-restore";
import { isAbortResult } from "./post-enrichment";
import { completePrices } from "./price-completion";


interface StablecoinsPricingStageOptions {
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
  db: D1Database;
  assets: PeggedAsset[];
  previousAssetsById: Map<string, PeggedAsset>;
  replayPriceCache?: Map<string, PriceCacheEntry> | null;
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  syncStartSec: number;
  runDeadlineMs?: number;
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
      syncStartSec: options.syncStartSec,
      runDeadlineMs: options.runDeadlineMs,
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
  const completion = await completePrices(
    {
      chainRpcs: options.chainRpcs,
      assets: options.assets,
      db: options.db,
      syncStartSec: options.syncStartSec,
      runDeadlineMs: options.runDeadlineMs,
      signal: options.signal,
      reportProgress: options.reportProgress,
      fxFallbackRates: options.fxFallbackRates,
      validationReferences: options.validationReferences,
      validationContexts,
      previousAssetsById: options.previousAssetsById,
      previousTrustedPrices,
      openConfirmedDepegs,
      previousMissingGenerationsById: options.previousMissingGenerationsById,
      priceCache: replayPriceCache,
      primaryPriceResults,
      preConsensusAmmQuotesByCoinId,
      chainlinkMarketQuotesByCoinId,
      vetoedQuoteAssetIds,
      rejectedCgReasons,
      hiveVetoPrice,
    },
    {
      abortStagePrefix: "",
      validationProgressStage: "price-validation",
      validationProgressMessage: "Validated stablecoin prices",
      logSummary: true,
      beforeOverridesProgress: {
        stage: "price-enrichment-overrides",
        message: "Fetching protocol-backed price overrides",
        itemsDone: primaryPricedCount,
        metadata: {
          subphase: "authoritative-overrides",
          gtProbe: {
            inlineDisabled: gtProbe.stats.inlineDisabled,
            isolationReason: gtProbe.stats.isolationReason,
          },
        },
      },
    },
  );
  if (isAbortResult(completion)) return completion;
  const { priceCacheEntries, ...metadata } = completion;

  return {
    metadata: {
      ...metadata,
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
