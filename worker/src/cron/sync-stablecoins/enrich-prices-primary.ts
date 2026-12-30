import type { QuoteAssetId } from "./quote-anchor";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { throwIfAborted } from "../../lib/abort";
import type { PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { ChainlinkMarketQuote } from "../../lib/chainlink-market-feeds";
import type { NativePegQuote } from "../../lib/native-peg-quotes";
import type { DlListQuote, PreConsensusAmmQuote } from "../../lib/primary-price-collector";
import type { BinanceFetchSession } from "../../lib/cex-tickers";
import { createValidationContextResolver, type ValidationContextResolver } from "./pricing";
import type { PeggedAsset, PriceValidationStats, PrimaryPriceResult } from "./enrich-prices-shared";
import { buildPrimaryPricePlan, collectPrimaryProviderQuotes } from "./enrich-prices-primary-provider-collection";
import { buildPrimaryConsensusResults, logDexPriceSourceLoadTelemetry } from "./enrich-prices-primary-consensus";
import { applyPrimaryPostConsensusHardening } from "./enrich-prices-primary-hardening";

/**
 * Fetch prices from CG, CEX tickers, Curve on-chain, and DEX sources in parallel,
 * cross-validate within 50bps, and return a confidence-tagged result per asset.
 * Optionally accepts DL stablecoins list prices as an independent voice.
 */
export async function fetchPrimaryPrices(
  assets: PeggedAsset[],
  db: D1Database,
  signal?: AbortSignal,
  references?: PriceValidationReferences,
  coingeckoApiKey?: string | null,
  chainRpcs?: Map<string, ChainRpcConfig>,
  dlListPrices?: Map<string, DlListQuote>,
  validationContexts?: ValidationContextResolver,
  options?: {
    syncStartSec?: number;
    runDeadlineMs?: number;
    previousAssetsById?: Map<string, PeggedAsset>;
    previousMissingGenerationsById?: ReadonlyMap<string, number>;
    binanceSession?: BinanceFetchSession;
  },
): Promise<{
  results: Map<string, PrimaryPriceResult>;
  stats: PriceValidationStats;
  providerDiagnostics?: PricingProviderAttemptDiagnostic[];
  vetoedQuoteAssetIds?: ReadonlySet<QuoteAssetId>;
  preConsensusAmmQuotesByCoinId?: Map<string, PreConsensusAmmQuote[]>;
  chainlinkMarketQuotesByCoinId?: Map<string, ChainlinkMarketQuote>;
  tradedPairNativeQuotes?: Map<string, NativePegQuote>;
  rejectedCgReasons?: Map<string, string>;
  hiveVetoPrice?: number | null;
}> {
  throwIfAborted(signal);

  const resolveDlListQuote = (assetId: string): DlListQuote | undefined => dlListPrices?.get(assetId);

  const contexts = validationContexts ?? createValidationContextResolver();
  const results = new Map<string, PrimaryPriceResult>();
  const stats: PriceValidationStats = {
    attempted: 0,
    high: 0,
    singleSource: 0,
    cgOnly: 0,
    low: 0,
    cgMicroVolumeRejected: 0,
    cgVolumeUnavailable: 0,
    hiveDivergenceVetoed: 0,
    hiveVetoUnavailable: 0,
  };
  const plan = await buildPrimaryPricePlan(assets, db, dlListPrices);
  let maxDexUpdatedAt: number | null = null;
  for (const row of plan.dexRows.values()) {
    if (typeof row.updated_at === "number" && Number.isFinite(row.updated_at) && row.updated_at > 0) {
      maxDexUpdatedAt = maxDexUpdatedAt == null ? row.updated_at : Math.max(maxDexUpdatedAt, row.updated_at);
    }
  }
  stats.dexGenerationAt = maxDexUpdatedAt;

  if (plan.candidates.length === 0) {
    logDexPriceSourceLoadTelemetry(plan.dexPriceSourceTelemetry);
    return { results, stats };
  }

  const { quoteMaps, providerDiagnostics } = await collectPrimaryProviderQuotes({
    plan,
    syncStartSec: options?.syncStartSec,
    runDeadlineMs: options?.runDeadlineMs,
    db,
    signal,
    coingeckoApiKey,
    chainRpcs,
    references,
    binanceSession: options?.binanceSession,
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const rejectedCgReasons = new Map<string, string>();

  buildPrimaryConsensusResults({
    candidates: plan.candidates,
    references,
    quoteMaps,
    dexRows: plan.dexRows,
    dexPriceSources: plan.dexPriceSources,
    dexPriceSourceTelemetry: plan.dexPriceSourceTelemetry,
    nowSec,
    resolveDlListQuote,
    results,
    stats,
    validationContexts: contexts,
    providerDiagnostics,
    rejectedCgReasons,
  });

  await applyPrimaryPostConsensusHardening({
    db,
    candidates: plan.candidates,
    results,
    stats,
    nowSec,
    references,
    validationContexts: contexts,
  });

  if (dlListPrices) {
    const withDl = plan.candidates.filter((asset) => dlListPrices.has(asset.id)).length;
    const withoutDl = plan.candidates.length - withDl;
    if (withoutDl > 0) {
      logWorkerEventArgs("handler", "info", `[primary-prices] DL list coverage: ${withDl}/${plan.candidates.length} (${withoutDl} missing)`);
    }
  }

  logWorkerEventArgs("handler", "info",
    `[primary-prices] ${stats.attempted} assets: ${stats.high} high, ${stats.singleSource} single-source, ${stats.low} low confidence`,
  );

  return {
    results,
    stats,
    providerDiagnostics,
    vetoedQuoteAssetIds: quoteMaps.vetoedQuoteAssetIds,
    preConsensusAmmQuotesByCoinId: quoteMaps.preConsensusAmmQuotesByCoinId,
    chainlinkMarketQuotesByCoinId: quoteMaps.chainlinkMarketQuotesByCoinId,
    tradedPairNativeQuotes: quoteMaps.tradedPairNativeQuotes,
    rejectedCgReasons,
    hiveVetoPrice: quoteMaps.hiveVetoMid?.price ?? quoteMaps.hiveNativeQuote?.price ?? null,
  };
}
