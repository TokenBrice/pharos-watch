import type { ChainRpcConfig } from "../../lib/chain-registry";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { hasMissingPrice, type PeggedAsset } from "./enrich-prices-shared";
import { runCoingeckoLowVolumePass } from "./enrich-prices-coingecko-low-volume-pass";
import { runDlContractPasses } from "./enrich-prices-defillama-pass";
import { runCmcPass } from "./enrich-prices-cmc-pass";
import { runDexScreenerPass, type DexScreenerTargetOutcome } from "./enrich-prices-dexscreener-pass";
import { runJupiterPass } from "./enrich-prices-jupiter-pass";
import type { PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";

export interface EnrichmentPassCounts {
  pass1: number;
  pass1b: number;
  passCmc: number;
  passJupiter: number;
  passDex: number;
  passCgLowVolume: number;
}

interface EnrichmentPassResult {
  counts: Partial<EnrichmentPassCounts>;
  failures?: string[];
  diagnostics?: PricingProviderAttemptDiagnostic[];
}

export interface EnrichmentPassCoveredIds {
  contracts?: ReadonlySet<string>;
  jupiter?: ReadonlySet<string>;
  dexScreener?: ReadonlySet<string>;
}

export interface EnrichmentPassContext {
  assets: PeggedAsset[];
  cmcApiKey?: string;
  coingeckoApiKey?: string | null;
  jupiterApiKey?: string | null;
  db?: D1Database;
  fxRates?: Record<string, number>;
  signal?: AbortSignal;
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  originalMissingPriceIds?: ReadonlySet<string>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  coveredIds?: EnrichmentPassCoveredIds;
  onProgress?: EnrichmentPassProgressReporter;
  onDexScreenerTargets?: (outcomes: readonly DexScreenerTargetOutcome[]) => void;
}

interface EnrichmentPassDefinition {
  key: keyof EnrichmentPassCounts;
  label: string;
  failureLabel?: string;
  run: (context: EnrichmentPassContext) => Promise<EnrichmentPassResult>;
}

export interface EnrichmentPassProgress {
  phase: "pass-start" | "pass-complete" | "pass-failed";
  passKey: keyof EnrichmentPassCounts;
  passLabel: string;
  passIndex: number;
  passTotal: number;
  missingBeforePass: number;
  missingAfterPass: number;
  counts: EnrichmentPassCounts;
  failedPasses: string[];
}

export type EnrichmentPassProgressReporter = (progress: EnrichmentPassProgress) => void | Promise<void>;

function singleCountPassResult(
  key: keyof EnrichmentPassCounts,
  result: { resolved: number; failures?: string[]; diagnostics?: PricingProviderAttemptDiagnostic[] },
): EnrichmentPassResult {
  return {
    counts: { [key]: result.resolved },
    failures: result.failures,
    ...(result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {}),
  };
}

function selectUncoveredMissingAssets(
  assets: PeggedAsset[],
  coveredIds: EnrichmentPassCoveredIds | undefined,
  passCovered: ReadonlySet<string> | undefined,
): PeggedAsset[] {
  if (!coveredIds) return assets;
  return assets.filter((asset) => hasMissingPrice(asset) && !passCovered?.has(asset.id));
}

const FALLBACK_PRICE_PASSES: readonly EnrichmentPassDefinition[] = [
  {
    key: "pass1",
    label: "DefiLlama contracts",
    failureLabel: "dl-contracts",
    run: async ({ assets, fxRates, db, signal, coveredIds }) => {
      const targetAssets = selectUncoveredMissingAssets(assets, coveredIds, coveredIds?.contracts);
      if (coveredIds && targetAssets.length === 0) {
        return { counts: { pass1: 0, pass1b: 0 } };
      }
      const result = await runDlContractPasses(targetAssets, fxRates, signal, db);
      return {
        counts: {
          pass1: result.pass1,
          pass1b: result.pass1b,
        },
        failures: result.failures,
        diagnostics: result.diagnostics,
      };
    },
  },
  {
    key: "passCmc",
    label: "CoinMarketCap",
    failureLabel: "coinmarketcap",
    run: async ({ assets, cmcApiKey, fxRates, db, signal, originalMissingPriceIds }) =>
      singleCountPassResult("passCmc", await runCmcPass(assets, cmcApiKey, fxRates, db, signal, originalMissingPriceIds)),
  },
  {
    key: "passJupiter",
    label: "Jupiter",
    failureLabel: "jupiter",
    run: async ({ assets, fxRates, db, signal, jupiterApiKey, chainRpcs, coveredIds }) => {
      const targetAssets = selectUncoveredMissingAssets(assets, coveredIds, coveredIds?.jupiter);
      if (coveredIds && targetAssets.length === 0) {
        return { counts: { passJupiter: 0 } };
      }
      return singleCountPassResult("passJupiter", await runJupiterPass(targetAssets, fxRates, db, signal, jupiterApiKey, chainRpcs));
    },
  },
  {
    key: "passDex",
    label: "DexScreener",
    failureLabel: "dexscreener",
    run: async ({ assets, fxRates, db, signal, previousMissingGenerationsById, originalMissingPriceIds, coveredIds, onDexScreenerTargets }) => {
      const targetAssets = selectUncoveredMissingAssets(assets, coveredIds, coveredIds?.dexScreener);
      if (coveredIds && targetAssets.length === 0) {
        return { counts: { passDex: 0 } };
      }
      const result = await runDexScreenerPass(targetAssets, fxRates, db, signal, previousMissingGenerationsById, undefined, originalMissingPriceIds);
      onDexScreenerTargets?.(result.targetOutcomes ?? []);
      return singleCountPassResult("passDex", result);
    },
  },
  {
    key: "passCgLowVolume",
    label: "CoinGecko low-volume",
    failureLabel: "coingecko-low-volume",
    run: async ({ assets, coingeckoApiKey, fxRates, db, signal }) =>
      singleCountPassResult("passCgLowVolume", await runCoingeckoLowVolumePass(assets, coingeckoApiKey, fxRates, db, signal)),
  },
];

function createEmptyEnrichmentCounts(): EnrichmentPassCounts {
  return {
    pass1: 0,
    pass1b: 0,
    passCmc: 0,
    passJupiter: 0,
    passDex: 0,
    passCgLowVolume: 0,
  };
}

export async function runEnrichmentPasses(context: EnrichmentPassContext): Promise<{
  counts: EnrichmentPassCounts;
  failedPasses: string[];
  providerDiagnostics: PricingProviderAttemptDiagnostic[];
}> {
  const counts = createEmptyEnrichmentCounts();
  const failedPasses: string[] = [];
  const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];

  for (const [passIndex, pass] of FALLBACK_PRICE_PASSES.entries()) {
    const missingBeforePass = context.assets.filter(hasMissingPrice).length;
    const emitProgress = (phase: EnrichmentPassProgress["phase"]) => context.onProgress?.({
      phase,
      passKey: pass.key,
      passLabel: pass.label,
      passIndex,
      passTotal: FALLBACK_PRICE_PASSES.length,
      missingBeforePass,
      missingAfterPass: phase === "pass-start" ? missingBeforePass : context.assets.filter(hasMissingPrice).length,
      counts,
      failedPasses: [...failedPasses],
    });
    await emitProgress("pass-start");
    try {
      const result = await pass.run(context);
      for (const [key, value] of Object.entries(result.counts) as Array<[keyof EnrichmentPassCounts, number | undefined]>) {
        if (typeof value === "number") {
          counts[key] = value;
        }
      }
      if (result.failures?.length) {
        failedPasses.push(...result.failures);
      }
      if (result.diagnostics?.length) {
        providerDiagnostics.push(...result.diagnostics);
      }
      await emitProgress("pass-complete");
    } catch (err) {
      if (context.signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
      logWorkerEventArgs("handler", "warn", `[sync-stablecoins] ${pass.label} enrichment failed:`, err);
      if (pass.failureLabel) {
        failedPasses.push(pass.failureLabel);
      }
      await emitProgress("pass-failed");
    }
  }

  return { counts, failedPasses, providerDiagnostics };
}
