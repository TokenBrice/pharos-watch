import { logWorkerEventArgs } from "../../lib/structured-log";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { ChainlinkMarketQuote } from "../../lib/chainlink-market-feeds";
import type { CronProgressReporter } from "../../lib/cron-logger";
import type { PriceCacheEntry } from "../../lib/price-cache";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { TrustedPriceReference } from "../../lib/price-publish-policy";
import {
  summarizeOpenDepegContinuity,
  type OpenConfirmedDepegsSnapshot,
  type OpenDepegContinuitySummary,
} from "../../lib/open-confirmed-depegs";
import {
  createAuthoritativeLivePriceOverrideStats,
  fetchAuthoritativeLivePriceOverrides,
} from "../../lib/authoritative-price-sources";
import type { InRunDepegEvidence } from "../pending-depeg-ondemand";
import type { checkSingleSourcePrices } from "./single-source-price-checks";
import {
  enrichMissingPrices,
  hasMissingPrice,
  type EnrichmentStats,
  type PeggedAsset,
  type PrimaryPriceResult,
} from "./enrich-prices";
import {
  applyProtocolPriceOverrides,
  type AppliedAuthoritativeOverride,
  type ValidationContextResolver,
} from "./pricing";
import { reportStablecoinsStage, returnIfAborted } from "./runtime";
import {
  isAbortResult,
  runSharedPriceCompletion,
  type AuthoritativeOverrideCounts,
  type SharedPriceCompletionResult,
} from "./post-enrichment";
import type { CronResult } from "./payload-normalize";

export interface CompletePricesContext {
  assets: PeggedAsset[];
  db: D1Database;
  syncStartSec: number;
  runDeadlineMs?: number;
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
  fxFallbackRates?: Record<string, number>;
  validationReferences?: PriceValidationReferences;
  validationContexts: ValidationContextResolver;
  previousAssetsById: Map<string, PeggedAsset>;
  previousTrustedPrices: Map<string, TrustedPriceReference>;
  openConfirmedDepegs: OpenConfirmedDepegsSnapshot;
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  priceCache: ReadonlyMap<string, PriceCacheEntry>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  primaryPriceResults?: Map<string, PrimaryPriceResult>;
  preConsensusAmmQuotesByCoinId?: Parameters<typeof checkSingleSourcePrices>[0]["preConsensusAmmQuotesByCoinId"];
  chainlinkMarketQuotesByCoinId?: ReadonlyMap<string, ChainlinkMarketQuote>;
  vetoedQuoteAssetIds?: InRunDepegEvidence["vetoedQuoteAssetIds"];
  rejectedCgReasons?: ReadonlyMap<string, string>;
  hiveVetoPrice?: number | null;
}

export interface CompletePricesPolicy {
  abortStagePrefix: string;
  validationProgressStage: string;
  validationProgressMessage: string;
  logSummary?: boolean;
  beforeOverridesProgress?: {
    stage: string;
    message: string;
    itemsDone: number;
    metadata?: Record<string, unknown>;
  };
  fallbackEnrichment?: {
    cmcApiKey?: string;
    jupiterApiKey?: string | null;
    coingeckoApiKey?: string | null;
  };
}

export interface CompletePricesResult extends SharedPriceCompletionResult {
  authoritativeOverrideCounts: AuthoritativeOverrideCounts;
  openDepegContinuity: OpenDepegContinuitySummary;
  enrichStats: EnrichmentStats | null;
}

export async function completePrices(
  ctx: CompletePricesContext,
  policy: CompletePricesPolicy,
): Promise<CompletePricesResult | CronResult> {
  const authoritativeOverrideStats = createAuthoritativeLivePriceOverrideStats();
  if (policy.beforeOverridesProgress) {
    await reportStablecoinsStage(
      ctx.reportProgress,
      policy.beforeOverridesProgress.stage,
      policy.beforeOverridesProgress.message,
      {
        itemsDone: policy.beforeOverridesProgress.itemsDone,
        itemsTotal: ctx.assets.length,
        ...(policy.beforeOverridesProgress.metadata ? { metadata: policy.beforeOverridesProgress.metadata } : {}),
      },
    );
  }

  const authoritativeOverrides = await fetchAuthoritativeLivePriceOverrides(
    ctx.assets,
    ctx.signal,
    ctx.validationReferences,
    {
      db: ctx.db,
      stats: authoritativeOverrideStats,
      chainRpcs: ctx.chainRpcs,
      previousMissingGenerationsById: ctx.previousMissingGenerationsById,
      previousAssetsById: ctx.previousAssetsById,
      priceCache: ctx.priceCache,
    },
  );
  const appliedAuthoritativeOverrides = new Map<string, AppliedAuthoritativeOverride>();
  const deferredNominalOverrides = new Map<string, AppliedAuthoritativeOverride>();
  const admittedOverrides = applyProtocolPriceOverrides({
    assets: ctx.assets,
    overrides: authoritativeOverrides,
    previousTrustedPrices: ctx.previousTrustedPrices,
    validationContexts: ctx.validationContexts,
    validationReferences: ctx.validationReferences,
    syncStartSec: ctx.syncStartSec,
    authoritativeOverrideStats,
    appliedOverrides: appliedAuthoritativeOverrides,
    deferredNominalOverrides,
  });

  let enrichStats: EnrichmentStats | null = null;
  if (policy.fallbackEnrichment) {
    await reportStablecoinsStage(ctx.reportProgress, "fallback-price-enrichment", "Enriching CoinGecko fallback prices", {
      itemsTotal: ctx.assets.length,
    });
    const enrichAbort = returnIfAborted(ctx.signal, "fallback-enrich-prices");
    if (enrichAbort) return enrichAbort;
    enrichStats = await enrichMissingPrices(ctx.assets, {
      cmcApiKey: policy.fallbackEnrichment.cmcApiKey,
      db: ctx.db,
      signal: ctx.signal,
      jupiterApiKey: policy.fallbackEnrichment.jupiterApiKey,
      coingeckoApiKey: policy.fallbackEnrichment.coingeckoApiKey,
      previousMissingGenerationsById: ctx.previousMissingGenerationsById,
      chainRpcs: ctx.chainRpcs,
    });
  }

  const priceCompletion = await runSharedPriceCompletion({
    chainRpcs: ctx.chainRpcs,
    assets: ctx.assets,
    db: ctx.db,
    syncStartSec: ctx.syncStartSec,
    runDeadlineMs: ctx.runDeadlineMs,
    signal: ctx.signal,
    fxFallbackRates: ctx.fxFallbackRates,
    validationReferences: ctx.validationReferences,
    validationContexts: ctx.validationContexts,
    primaryPriceResults: ctx.primaryPriceResults,
    preConsensusAmmQuotesByCoinId: ctx.preConsensusAmmQuotesByCoinId,
    chainlinkMarketQuotesByCoinId: ctx.chainlinkMarketQuotesByCoinId,
    vetoedQuoteAssetIds: ctx.vetoedQuoteAssetIds,
    previousTrustedPrices: ctx.previousTrustedPrices,
    openConfirmedDepegs: ctx.openConfirmedDepegs.byId,
    authoritativeOverrides,
    authoritativeOverrideStats,
    previousMissingGenerationsById: ctx.previousMissingGenerationsById,
    priceCache: ctx.priceCache,
    rejectedCgReasons: ctx.rejectedCgReasons,
    hiveVetoPrice: ctx.hiveVetoPrice,
    initialAuthoritativeOverrideFetchedCount: authoritativeOverrides.size,
    initialAuthoritativeOverrideAdmittedCount: admittedOverrides,
    appliedAuthoritativeOverrides,
    deferredNominalOverrides,
  }, policy.abortStagePrefix);
  if (isAbortResult(priceCompletion)) return priceCompletion;

  const authoritativeOverrideCounts: AuthoritativeOverrideCounts = priceCompletion.authoritativeOverrideCounts ?? {
    fetched: authoritativeOverrides.size,
    admitted: admittedOverrides,
    repaired: priceCompletion.authoritativeOverrideCount,
    finalWinning: priceCompletion.authoritativeOverrideCount,
  };

  const openDepegContinuity = summarizeOpenDepegContinuity(
    ctx.openConfirmedDepegs,
    ctx.assets
      .filter((asset) => !hasMissingPrice(asset) && asset.pricePublicationReason === "open-confirmed-depeg-continuity")
      .map((asset) => asset.id),
  );

  if (policy.logSummary) {
    if (priceCompletion.authoritativeOverrideCount > 0) {
      logWorkerEventArgs("handler", "info",
        `[sync-stablecoins] Applied ${priceCompletion.authoritativeOverrideCount} protocol-backed price override${priceCompletion.authoritativeOverrideCount === 1 ? "" : "s"}`,
      );
    }
    if (priceCompletion.rejectedCount > 0) {
      logWorkerEventArgs("handler", "info", `[sync-stablecoins] Rejected ${priceCompletion.rejectedCount} unreasonable prices`);
    }
    if (priceCompletion.cachedFallbackCount > 0) {
      logWorkerEventArgs("handler", "info", `[sync-stablecoins] Applied ${priceCompletion.cachedFallbackCount} cached fallback prices`);
    }
  }

  await reportStablecoinsStage(ctx.reportProgress, policy.validationProgressStage, policy.validationProgressMessage, {
    itemsDone: ctx.assets.length - ctx.assets.filter(hasMissingPrice).length,
    itemsTotal: ctx.assets.length,
    metadata: {
      authoritativeOverrides: priceCompletion.authoritativeOverrideCount,
      authoritativeOverrideCounts,
      authoritativeOverrideStats,
      rejectedPrices: priceCompletion.rejectedCount,
      cachedFallbackPrices: priceCompletion.cachedFallbackCount,
      priceObservationEffectiveness: priceCompletion.priceObservationEffectiveness,
      openDepegContinuity,
    },
  });

  return {
    ...priceCompletion,
    authoritativeOverrideCounts,
    openDepegContinuity,
    enrichStats,
  };
}
