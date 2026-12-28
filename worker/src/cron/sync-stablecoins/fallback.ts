import type { RejectedSevereQuote } from "./enrich-prices-shared";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import type { CronProgressReporter } from "../../lib/cron-logger";
import type { CoinGeckoMcapData } from "./supplemental-assets";
import {
  createDegradedSyncResult,
  clearPriceMetadata,
  loadFreshFxRates,
  loadPreviousStablecoinsById,
  loadReplayPriceCacheForTrustedContinuity,
  logTrackedCoverageRestore,
  restoreMissingTrackedAssets,
  type CronResult,
} from "./shared";
import {
  returnIfAborted,
  reportStablecoinsStage,
} from "./runtime";
import { applyTrackedAssetOverrides } from "./phase-helpers";
import { countFallbackCoingeckoAssets } from "./metadata";
import {
  buildPreviousTrustedPriceLookup,
  createValidationContextResolver,
  applyProtocolPriceOverrides,
  prevalidatePrices,
} from "./pricing";
import type { WithheldSevereQuote } from "../../lib/price-publish-policy";
import { createAuthoritativeLivePriceOverrideStats, fetchAuthoritativeLivePriceOverrides } from "../../lib/authoritative-price-sources";
import { loadOpenConfirmedDepegs, summarizeOpenDepegContinuity } from "../../lib/open-confirmed-depegs";
import { isAbortResult, runSharedPriceCompletion } from "./post-enrichment";
import { deriveFallbackCapQuantities, overlayFallbackCuratedAggregateSupply, runFallbackIntakePhase, type CuratedSupplyReader } from "./fallback-intake";
import {
  loadStablecoinsPublicationContinuity,
  runStablecoinsPostIntakePublication,
} from "./publication";
import { enrichMissingPrices, hasMissingPrice, type PeggedAsset } from "./enrich-prices";
import { carryForwardSupplyGapFill } from "./supply-gap-reconciliation";

function isFallbackCronResult(result: unknown): result is CronResult {
  return typeof result === "object" && result !== null && "metadata" in result;
}

export async function restoreFallbackCacheState({
  db,
  assets,
  nowSec = Math.floor(Date.now() / 1000),
}: {
  db: D1Database;
  assets: PeggedAsset[];
  nowSec?: number;
}) {
  const { previousAssetsById, cacheState: previousCacheState } = await loadPreviousStablecoinsById(db);

  try {
    for (const asset of assets) {
      // Frozen rows are archive captures, not this run's provider rows. Their
      // captured chain supply and clocks must survive an outage untouched.
      if (WORKER_FROZEN_IDS.has(String(asset.id))) continue;
      const prev = previousAssetsById.get(String(asset.id));
      if (prev?.supplySource === "coingecko-gap-fill") {
        carryForwardSupplyGapFill(asset, prev, nowSec);
        continue;
      }
      const observedAt = prev?.supplyObservedAt;
      if (
        !prev ||
        typeof observedAt !== "number" ||
        !Number.isFinite(observedAt) ||
        observedAt > nowSec + 60 ||
        nowSec - observedAt > SUPPLEMENTAL_RESTORE_MAX_AGE_SEC
      ) {
        continue;
      }
      if (prev.chainCirculating) {
        asset.chainCirculating = Object.fromEntries(
          Object.entries(prev.chainCirculating).map(([chain, row]) => [chain, { ...row, current: null }]),
        );
        asset.chains = prev.chains ?? [];
      }
      if (prev.circulatingPrevDay) asset.circulatingPrevDay = prev.circulatingPrevDay;
      if (prev.circulatingPrevWeek) asset.circulatingPrevWeek = prev.circulatingPrevWeek;
      if (prev.circulatingPrevMonth) asset.circulatingPrevMonth = prev.circulatingPrevMonth;
    }
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to restore stale cache data:", error);
  }

  applyTrackedAssetOverrides(assets);

  return { previousAssetsById, previousCacheState };
}

/** No cache write: the omitted tracked coins have no readable prior row to restore from (R2). */
function buildUnreadablePreviousPublicationResult(assetCount: number, rowsRead: number): CronResult {
  return createDegradedSyncResult(assetCount, {
    reason: "previous-stablecoins-publication-unreadable",
    previousCacheState: "error",
    rowsRead,
    rowsWritten: 0,
    rowsDropped: 0,
    sourceCoverage: { defillama: false, coingeckoFallbackAssets: rowsRead },
    fallbackMode: "coingecko-supply-fallback",
    validationFailures: 0,
    upstreamFetchOk: false,
    payloadAccepted: false,
    cacheWriteSucceeded: false,
    depegPipelineSucceeded: false,
  });
}

export async function syncViaCoingeckoFallback(
  db: D1Database,
  cgData: CoinGeckoMcapData,
  cmcApiKey: string | undefined,
  syncStartSec: number,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
  reportProgress?: CronProgressReporter,
  jupiterApiKey?: string | null,
  chainRpcs?: Map<string, ChainRpcConfig>,
  dwellirNative?: DwellirNativeCapability,
  publishFxReferenceEvidence = false,
  readCuratedSupply?: CuratedSupplyReader,
): Promise<CronResult> {
  const aborted = returnIfAborted(signal, "fallback-start");
  if (aborted) return aborted;
  logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Using CoinGecko supply fallback");

  const { fxFallbackRates, fxReferenceObservations, detectionFxState, validationReferences } = await loadFreshFxRates(
    db,
    "[sync-stablecoins:fallback]",
  );
  const intake = await runFallbackIntakePhase({
    cgData,
    syncStartSec,
    reportProgress,
  });
  if (isFallbackCronResult(intake)) return intake;
  const { assets } = intake;

  const { previousAssetsById, previousCacheState } = await restoreFallbackCacheState({ db, assets, nowSec: syncStartSec });
  // The canonical write would replace a possibly complete publication with the CoinGecko subset.
  if (previousCacheState.state === "error") {
    // Only CoinGecko-served rows are this run's reads; frozen archive rows are
    // injected before the check and are not part of the outage cohort.
    const rowsRead = countFallbackCoingeckoAssets(assets, null);
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "error",
      event: "fallback-previous-publication-unreadable",
      message: "Previous stablecoins publication is unreadable; withholding the CoinGecko outage cohort",
      metadata: { reason: "previous-stablecoins-publication-unreadable", coingeckoFallbackAssets: rowsRead },
    });
    return buildUnreadablePreviousPublicationResult(assets.length, rowsRead);
  }
  // Reuse this snapshot for trusted continuity and downstream cached fallback
  // instead of loading the full price_cache table a second time per run.
  const replaySnapshot = await loadReplayPriceCacheForTrustedContinuity(db, true).catch(() => null);
  const replayPriceCache = replaySnapshot ?? new Map<string, never>();
  const validationContexts = createValidationContextResolver();
  const previousTrustedPrices = buildPreviousTrustedPriceLookup(
    previousAssetsById,
    syncStartSec,
    replayPriceCache,
  );
  await overlayFallbackCuratedAggregateSupply(assets, signal, chainRpcs, dwellirNative, previousAssetsById,
    replaySnapshot === null ? null : previousTrustedPrices, validationReferences, readCuratedSupply);
  const { previousActivePriceCoverage, previousMissingGenerationsById } =
    await loadStablecoinsPublicationContinuity(db, syncStartSec);

  for (const asset of assets) {
    // Injected frozen rows keep their captured provenance; CoinGecko did not
    // serve their supply this run. Where the archive names no source, label it
    // as the primary intake does, never as CoinGecko-served (R6).
    if (!asset.supplySource) {
      asset.supplySource = WORKER_FROZEN_IDS.has(String(asset.id)) ? "defillama" : "coingecko-fallback";
    }
  }
  // Same restore-or-degrade backstop as the primary intake: a coin CoinGecko cannot serve keeps its
  // previous row (`supplyRestored`, original clock and source) or preferred-native unavailable supply,
  // or is dropped and named. Restores follow the source label and on-chain overlay, so they are
  // neither relabelled nor re-read. This path has no consensus pass to re-price or downgrade a carried
  // price, so coverage rows restart unpriced and only this run's enrichment can price them (R2).
  const trackedCoverage = restoreMissingTrackedAssets(assets, previousAssetsById, syncStartSec);
  for (const asset of trackedCoverage.assets) clearPriceMetadata(asset);
  applyTrackedAssetOverrides(trackedCoverage.assets);
  assets.push(...trackedCoverage.assets);
  logTrackedCoverageRestore(trackedCoverage);
  // Every carried row in this publication came from the outage fallback. Tag
  // it so PSI/digest flag it, while routine main-path carries stay unmarked.
  for (const asset of assets) {
    if (WORKER_FROZEN_IDS.has(String(asset.id))) continue;
    if (asset.supplyRestored === true) asset.supplyRestoreMode = "outage-fallback";
    else delete asset.supplyRestoreMode;
  }
  const openConfirmedDepegs = await loadOpenConfirmedDepegs(db);
  const rejectedSevereQuotes: RejectedSevereQuote[] = [];
  const withheldSevereQuotes = new Map<string, WithheldSevereQuote>();
  prevalidatePrices({
    rejectedSevereQuotes,
    withheldSevereQuotes,
    assets, previousTrustedPrices, openConfirmedDepegs: openConfirmedDepegs.byId, validationContexts, validationReferences,
    logLabel: "Pre-rejected fallback price",
  });
  if (replaySnapshot !== null) deriveFallbackCapQuantities(assets, cgData, previousTrustedPrices, validationReferences);
  const authoritativeOverrideStats = createAuthoritativeLivePriceOverrideStats();
  const authoritativeOverrides = await fetchAuthoritativeLivePriceOverrides(
    assets, signal, validationReferences,
    { db, stats: authoritativeOverrideStats, chainRpcs, previousMissingGenerationsById, previousAssetsById, priceCache: replayPriceCache },
  );
  applyProtocolPriceOverrides({
    assets, overrides: authoritativeOverrides, previousTrustedPrices, validationContexts,
    validationReferences, syncStartSec, authoritativeOverrideStats,
  });
  await reportStablecoinsStage(reportProgress, "fallback-price-enrichment", "Enriching CoinGecko fallback prices", {
    itemsTotal: assets.length,
  });
  const enrichAbort = returnIfAborted(signal, "fallback-enrich-prices");
  if (enrichAbort) return enrichAbort;
  const enrichStats = await enrichMissingPrices(
    assets, cmcApiKey, db, signal, jupiterApiKey, coingeckoApiKey,
    undefined, previousMissingGenerationsById, undefined, chainRpcs,
  );
  const priceCompletion = await runSharedPriceCompletion({
    chainRpcs, assets, db, syncStartSec, signal, fxFallbackRates,
    validationReferences, validationContexts, previousTrustedPrices, openConfirmedDepegs: openConfirmedDepegs.byId,
    authoritativeOverrides, authoritativeOverrideStats, previousMissingGenerationsById, priceCache: replayPriceCache,
  }, "fallback-");
  if (isAbortResult(priceCompletion)) return priceCompletion;
  const { priceCacheEntries, ...pricingMetadata } = priceCompletion;
  const openDepegContinuity = summarizeOpenDepegContinuity(
    openConfirmedDepegs,
    assets
      .filter((asset) => !hasMissingPrice(asset) && asset.pricePublicationReason === "open-confirmed-depeg-continuity")
      .map((asset) => asset.id),
  );
  await reportStablecoinsStage(reportProgress, "fallback-price-validation", "Validated CoinGecko fallback prices", {
    itemsDone: assets.length - assets.filter(hasMissingPrice).length,
    itemsTotal: assets.length,
    metadata: {
      authoritativeOverrides: pricingMetadata.authoritativeOverrideCount,
      authoritativeOverrideStats,
      rejectedPrices: pricingMetadata.rejectedCount,
      cachedFallbackPrices: pricingMetadata.cachedFallbackCount,
      priceObservationEffectiveness: pricingMetadata.priceObservationEffectiveness,
      openDepegContinuity,
    },
  });

  return runStablecoinsPostIntakePublication({
    db,
    assets,
    previousAssetsById,
    previousCacheState,
    previousActivePriceCoverage,
    syncStartSec,
    signal,
    reportProgress,
    priceCacheEntries,
    fxFallbackRates, detectionFxState,
    fxReferenceObservations,
    publishFxReferenceEvidence,
    coingeckoApiKey,
    chainRpcs,
    withheldSevereQuotes,
    providerDiagnostics: [...(enrichStats.providerDiagnostics ?? [])],
    metadata: {
      path: "fallback",
      input: {
        enrichStats,
        ...pricingMetadata,
        rejectedSevereQuotes,
        openDepegContinuity,
        trackedCoverage,
      },
    },
  });
}
