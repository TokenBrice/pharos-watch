import type { ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import type { PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import { hasMissingPrice, isFrozenAsset, type PeggedAsset } from "./enrich-prices-shared";
import { runEnrichmentPasses } from "./enrich-prices-fallback";
import type { DexScreenerTargetOutcome } from "./enrich-prices-dexscreener-pass";
import {
  loadFxRatesForPriceBounds,
  logEnrichmentSummary,
  type EnrichmentProgressReporter,
} from "./enrich-prices-progress";

export { fetchPrimaryPrices } from "./enrich-prices-primary";
export type { PeggedAsset, PrimaryPriceResult } from "./enrich-prices-shared";
export { applyResolvedPrice, hasMissingPrice } from "./enrich-prices-shared";

export interface EnrichmentStats {
  totalMissing: number;
  pass1: number;
  pass1b: number;
  passCmc: number;
  passJupiter: number;
  passDex: number;
  passCgLowVolume: number;
  finalMissing: number;
  failedPasses: string[];
  providerDiagnostics?: PricingProviderAttemptDiagnostic[];
}

export async function enrichMissingPrices(
  allAssets: PeggedAsset[],
  cmcApiKey?: string,
  db?: D1Database,
  signal?: AbortSignal,
  jupiterApiKey?: string | null,
  coingeckoApiKey?: string | null,
  onProgress?: EnrichmentProgressReporter,
  previousMissingGenerationsById?: ReadonlyMap<string, number>,
  originalMissingPriceIds?: ReadonlySet<string>,
  chainRpcs?: Map<string, ChainRpcConfig>,
  onDexScreenerTargets?: (outcomes: readonly DexScreenerTargetOutcome[]) => void,
): Promise<EnrichmentStats> {
  throwIfAborted(signal);
  const assets = allAssets.filter((asset) => !isFrozenAsset(asset));
  const totalMissing = assets.filter(hasMissingPrice).length;
  await onProgress?.({ phase: "start", totalMissing });
  if (totalMissing === 0) {
    await onProgress?.({ phase: "complete", totalMissing, finalMissing: 0, failedPasses: [] });
    return {
      totalMissing: 0,
      pass1: 0,
      pass1b: 0,
      passCmc: 0,
      passJupiter: 0,
      passDex: 0,
      passCgLowVolume: 0,
      finalMissing: 0,
      failedPasses: [],
    };
  }

  const fxRates = await loadFxRatesForPriceBounds(db);
  await onProgress?.({ phase: "fx-rates-loaded", totalMissing });

  const { counts, failedPasses, providerDiagnostics } = await runEnrichmentPasses({
    assets,
    cmcApiKey,
    coingeckoApiKey,
    jupiterApiKey,
    db,
    fxRates,
    signal,
    previousMissingGenerationsById,
    originalMissingPriceIds,
    chainRpcs,
    onDexScreenerTargets,
    onProgress: async (progress) => {
      await onProgress?.({
        phase: progress.phase,
        totalMissing,
        finalMissing: progress.missingAfterPass,
        pass: progress,
        failedPasses: progress.failedPasses,
      });
    },
  });

  const finalMissing = assets.filter(hasMissingPrice).length;
  await onProgress?.({ phase: "complete", totalMissing, finalMissing, failedPasses });
  logEnrichmentSummary(totalMissing, counts, finalMissing);
  return {
    totalMissing,
    ...counts,
    finalMissing,
    failedPasses, providerDiagnostics,
  };
}
