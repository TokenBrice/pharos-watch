import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { shouldAttemptFetch, recordOutcomeDecision } from "../../lib/circuit-breaker";
import type { PriceCacheWriteEntry } from "../../lib/price-cache";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import {
  buildAddressPriceTargets,
  collectAddressPriceProviderQuotes,
  isCoingeckoOnchainAddressEnabled,
  type AddressPriceProviderRuntimeConfig,
  type AddressPriceQuote,
} from "../../lib/address-price-providers";
import type { PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import { enrichMissingPrices, hasMissingPrice, type EnrichmentStats } from "./enrich-prices";
import { loadFxRatesForPriceBounds } from "./enrich-prices-progress";
import { runDlContractPasses } from "./enrich-prices-defillama-pass";
import { runCmcPass } from "./enrich-prices-cmc-pass";
import { runJupiterPass } from "./enrich-prices-jupiter-pass";
import { runDexScreenerPass } from "./enrich-prices-dexscreener-pass";
import { runCoingeckoLowVolumePass } from "./enrich-prices-coingecko-low-volume-pass";
import type { PeggedAsset } from "./enrich-prices-shared";
import { clearPriceMetadata, loadPreviousStablecoinsById, stampPriceMetadata } from "./shared";
import {
  filterStageablePriceObservations,
  writePriceCorroborationObservations,
  type PriceCorroborationObservation,
} from "./price-corroboration-observations";
import { applyTrackedAssetOverrides } from "./phase-helpers";
import type { ChainRpcConfig } from "../../lib/chain-registry";

export interface SharedDexRefreshReceipts {
  observations: readonly PriceCorroborationObservation[];
  coveredAddressIds?: ReadonlySet<string>;
  coveredContractIds?: ReadonlySet<string>;
  coveredJupiterIds?: ReadonlySet<string>;
  coveredDexScreenerIds?: ReadonlySet<string>;
}

export function isPriceCorroborationSlot(scheduledAtSec: number): boolean {
  // Collect after the :09 status checks, before the :15 primary publication.
  return scheduledAtSec % (60 * 60) === 9 * 60;
}

export interface PriceCorroborationResult {
  cohortSize: number;
  cacheEntriesWritten: number;
  fallbackStats: EnrichmentStats;
  addressProviderCount: number;
  providerDiagnosticCount: number;
}

/** Persist identifiers/counts only: provider error text and URLs may contain credentials or response bodies. */
export function summarizePriceCorroboration(result: PriceCorroborationResult) {
  const stats = result.fallbackStats;
  const diagnostics = stats.providerDiagnostics ?? [];
  // Keep this incident's provider visible even when earlier passes emit many rows.
  const ordered = [...diagnostics].sort((left, right) =>
    Number(right.source === "dexscreener-exact") - Number(left.source === "dexscreener-exact"));
  return {
    cohortSize: result.cohortSize,
    cacheEntriesWritten: result.cacheEntriesWritten,
    addressProviderCount: result.addressProviderCount,
    providerDiagnosticCount: diagnostics.length + result.providerDiagnosticCount,
    failedPasses: stats.failedPasses.slice(0, 20),
    totalMissing: stats.totalMissing,
    finalMissing: stats.finalMissing,
    resolvedByPass: { defillama: stats.pass1 + stats.pass1b, coinmarketcap: stats.passCmc,
      jupiter: stats.passJupiter, dexscreener: stats.passDex, coingecko: stats.passCgLowVolume },
    providerDiagnostics: ordered.slice(0, 20).map((diagnostic) => ({
      source: diagnostic.source,
      stage: diagnostic.stage,
      status: diagnostic.status,
      ok: diagnostic.ok,
      success: diagnostic.success,
      candidateCount: diagnostic.candidateCount,
      responseRowCount: diagnostic.responseRowCount,
      resolvedCount: diagnostic.resolvedCount,
      errorClass: diagnostic.errorClass?.slice(0, 80),
      ...(diagnostic.source === "dexscreener-exact" ? {
        chain: /^api\.dexscreener\.com\/tokens\/v1\/([a-z0-9-]+)\//.exec(diagnostic.endpoint)?.[1],
      } : {}),
    })),
  };
}

function sourceList(asset: PeggedAsset): string[] {
  if (asset.consensusSources?.length) return [...new Set(asset.consensusSources)];
  return asset.priceSource ? splitCompositePriceSource(asset.priceSource) : [];
}

/**
 * Scope hourly staging to active tracked rows that actually need fallback
 * recovery or corroboration: missing prices (including reviewed gaps and
 * nominal-par-only rows) and rows currently priced at `fallback` or `low`
 * confidence. Active `high` and `single-source` primary rows already re-price
 * every 15 minutes and cannot consume staged fallback observations.
 */
function isPriceCorroborationCandidate(asset: PeggedAsset): boolean {
  if (!WORKER_ACTIVE_META_BY_ID.has(asset.id)) return false;
  return (
    !hasPublishableCurrentPrice(asset) ||
    asset.priceConfidence === "fallback" ||
    asset.priceConfidence === "low"
  );
}

export function buildPriceCorroborationCohort(assets: Iterable<PeggedAsset>): PeggedAsset[] {
  return [...assets].filter(isPriceCorroborationCandidate);
}

function cloneAsFallbackProbe(asset: PeggedAsset): PeggedAsset {
  const probe: PeggedAsset = {
    ...asset,
    chains: asset.chains ? [...asset.chains] : asset.chains,
    contracts: asset.contracts ? asset.contracts.map((contract) => ({ ...contract })) : asset.contracts,
    circulating: asset.circulating ? { ...asset.circulating } : asset.circulating,
  };
  clearPriceMetadata(probe);
  return probe;
}

interface CorroborationObservation {
  source: string;
  price: number;
  observedAt: number | null;
  observedAtMode: PeggedAsset["priceObservedAtMode"];
}

function fallbackObservation(asset: PeggedAsset | undefined): CorroborationObservation | null {
  if (!asset || !hasPublishableCurrentPrice(asset) || !asset.priceSource) return null;
  return {
    source: asset.priceSource,
    price: asset.price as number,
    observedAt: asset.priceObservedAt === undefined ? asset.priceUpdatedAt ?? null : asset.priceObservedAt,
    observedAtMode: asset.priceObservedAtMode ?? null,
  };
}

function addressObservations(quotes: readonly AddressPriceQuote[] | undefined): CorroborationObservation[] {
  return (quotes ?? []).map((quote) => ({
    source: quote.source,
    price: quote.priceUsd,
    observedAt: quote.observedAt,
    observedAtMode: quote.observedAtMode,
  }));
}

/**
 * Convert the hourly observations into price-cache provenance. Existing
 * published prices remain the reference value; a missing row may seed a
 * fallback reference that the next critical publication revalidates.
 */
export function buildPriceCorroborationCacheEntries(params: {
  publishedAssets: readonly PeggedAsset[];
  fallbackProbes: ReadonlyMap<string, PeggedAsset>;
  addressQuotes: ReadonlyMap<string, AddressPriceQuote[]>;
  syncedAt: number;
}): PriceCacheWriteEntry[] {
  const entries: PriceCacheWriteEntry[] = [];
  for (const published of params.publishedAssets) {
    const observations = [
      fallbackObservation(params.fallbackProbes.get(published.id)),
      ...addressObservations(params.addressQuotes.get(published.id)),
    ].filter((observation): observation is CorroborationObservation =>
      observation != null && (observation.source !== "dexscreener-exact" || observation.observedAt != null));
    const reference = hasPublishableCurrentPrice(published)
      ? {
          source: published.priceSource ?? "unknown",
          price: published.price as number,
          observedAt: published.priceObservedAt === undefined ? published.priceUpdatedAt ?? null : published.priceObservedAt,
          observedAtMode: published.priceObservedAtMode ?? null,
        }
      : observations[0];
    // A clockless exact quote is eligible only through the expiring activity receipt.
    if (!reference || (reference.source === "dexscreener-exact" && reference.observedAt == null)) continue;

    const priorSources = sourceList(published);
    const agreeingObservations = observations.filter((observation) =>
      pricesAgreeWithinBps(reference.price, observation.price, DIVERGENCE_THRESHOLD_BPS),
    );
    const consensusSources = [...new Set([
      ...priorSources,
      ...observations.map((observation) => observation.source),
    ])];
    const agreeSources = [...new Set([
      ...(published.agreeSources ?? priorSources),
      reference.source,
      ...agreeingObservations.map((observation) => observation.source),
    ])];
    entries.push({
      id: published.id,
      price: reference.price,
      source: reference.source,
      confidence: hasPublishableCurrentPrice(published)
        ? (published.priceConfidence ?? "single-source")
        : "fallback",
      observedAt: reference.observedAt,
      observedAtMode: reference.observedAtMode,
      syncedAt: params.syncedAt,
      agreeSources,
      consensusSources,
    });
  }
  return entries;
}

export async function runPriceCorroboration(params: {
  db: D1Database;
  syncStartSec: number;
  signal?: AbortSignal;
  cmcApiKey?: string;
  jupiterApiKey?: string | null;
  coingeckoApiKey?: string | null;
  addressProvider?: AddressPriceProviderRuntimeConfig;
  chainRpcs?: Map<string, ChainRpcConfig>;
  /** Fresh :09 DEX refresh receipts shared into hourly corroboration to avoid duplicate upstream fetches. */
  sharedDexRefresh?: SharedDexRefreshReceipts;
}): Promise<PriceCorroborationResult> {
  const { previousAssetsById, cacheState } = await loadPreviousStablecoinsById(params.db);
  if (cacheState.state !== "ok") {
    throw new Error("Price corroboration requires a valid published stablecoins cache");
  }
  const cohort = buildPriceCorroborationCohort(previousAssetsById.values());
  const originalMissingPriceIds = new Set(cohort.filter((asset) => !hasPublishableCurrentPrice(asset)).map((asset) => asset.id));
  const fallbackProbes = cohort.map(cloneAsFallbackProbe);
  // Published rows omit provider identifiers and NAV hints needed by fallback validation.
  applyTrackedAssetOverrides(fallbackProbes);
  const dexTargets = new Map<string, Pick<PriceCorroborationObservation, "chain" | "target" | "recentActivity">>();
  const shared = params.sharedDexRefresh;

  let fallbackStats: EnrichmentStats;
  if (shared) {
    // Pre-apply already-resolved :09 refresh receipts so hourly passes skip them and
    // never call DL-contract, Jupiter, or DexScreener a second time for covered assets.
    const probeById = new Map(fallbackProbes.map((probe) => [probe.id, probe] as const));
    for (const obs of shared.observations) {
      if (obs.source === "coingecko-onchain-address") continue;
      const probe = probeById.get(obs.id);
      if (!probe || !hasMissingPrice(probe)) continue;
      probe.price = obs.price;
      stampPriceMetadata(
        probe,
        obs.source,
        obs.source === "defillama-contract" ? "single-source" : "fallback",
        obs.observedAt,
        obs.observedAtMode,
        [obs.source],
        undefined,
        params.syncStartSec,
        obs.source,
      );
      if (obs.source === "dexscreener-exact") {
        dexTargets.set(obs.id, { chain: obs.chain, target: obs.target, recentActivity: obs.recentActivity });
      }
    }
    const fxRates = await loadFxRatesForPriceBounds(params.db);
    const totalMissing = fallbackProbes.filter(hasMissingPrice).length;
    const failedPasses: string[] = [];
    const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];
    let pass1 = 0;
    let pass1b = 0;
    let passCmc = 0;
    let passJupiter = 0;
    let passDex = 0;
    let passCgLowVolume = 0;

    const uncoveredContracts = fallbackProbes.filter((probe) => hasMissingPrice(probe) && !shared.coveredContractIds?.has(probe.id));
    if (uncoveredContracts.length > 0) {
      const dlRes = await runDlContractPasses(uncoveredContracts, fxRates, params.signal, params.db);
      pass1 = dlRes.pass1;
      pass1b = dlRes.pass1b;
      failedPasses.push(...dlRes.failures);
      if (dlRes.diagnostics) providerDiagnostics.push(...dlRes.diagnostics);
    }
    const cmcRes = await runCmcPass(fallbackProbes, params.cmcApiKey, fxRates, params.db, params.signal, originalMissingPriceIds);
    passCmc = cmcRes.resolved;
    failedPasses.push(...cmcRes.failures);
    if (cmcRes.diagnostics) providerDiagnostics.push(...cmcRes.diagnostics);

    const uncoveredJupiter = fallbackProbes.filter((probe) => hasMissingPrice(probe) && !shared.coveredJupiterIds?.has(probe.id));
    if (uncoveredJupiter.length > 0) {
      const jupRes = await runJupiterPass(uncoveredJupiter, fxRates, params.db, params.signal, params.jupiterApiKey, params.chainRpcs);
      passJupiter = jupRes.resolved;
      failedPasses.push(...jupRes.failures);
      if (jupRes.diagnostics) providerDiagnostics.push(...jupRes.diagnostics);
    }
    const uncoveredDex = fallbackProbes.filter((probe) => hasMissingPrice(probe) && !shared.coveredDexScreenerIds?.has(probe.id));
    if (uncoveredDex.length > 0) {
      const dexRes = await runDexScreenerPass(uncoveredDex, fxRates, params.db, params.signal, undefined, undefined, originalMissingPriceIds);
      passDex = dexRes.resolved;
      failedPasses.push(...dexRes.failures);
      if (dexRes.diagnostics) providerDiagnostics.push(...dexRes.diagnostics);
      for (const outcome of dexRes.targetOutcomes ?? []) {
        if (outcome.result === "resolved") {
          dexTargets.set(outcome.assetId, { chain: outcome.chain, target: outcome.target, recentActivity: outcome.recentActivity });
        }
      }
    }
    const cgLvRes = await runCoingeckoLowVolumePass(fallbackProbes, params.coingeckoApiKey, fxRates, params.db, params.signal);
    passCgLowVolume = cgLvRes.resolved;
    failedPasses.push(...cgLvRes.failures);
    if (cgLvRes.diagnostics) providerDiagnostics.push(...cgLvRes.diagnostics);

    fallbackStats = {
      totalMissing,
      pass1,
      pass1b,
      passCmc,
      passJupiter,
      passDex,
      passCgLowVolume,
      finalMissing: fallbackProbes.filter(hasMissingPrice).length,
      failedPasses,
      providerDiagnostics,
    };
  } else {
    fallbackStats = await enrichMissingPrices(
      fallbackProbes,
      params.cmcApiKey,
      params.db,
      params.signal,
      params.jupiterApiKey,
      params.coingeckoApiKey,
      undefined,
      undefined,
      originalMissingPriceIds,
      params.chainRpcs,
      (outcomes) => {
        for (const outcome of outcomes) {
          if (outcome.result === "resolved") dexTargets.set(outcome.assetId, { chain: outcome.chain, target: outcome.target, recentActivity: outcome.recentActivity });
        }
      },
    );
  }

  const addressProviderEnabled = isCoingeckoOnchainAddressEnabled(params.addressProvider);
  const addressQuotes = new Map<string, AddressPriceQuote[]>();
  if (shared) {
    for (const obs of shared.observations) {
      if (obs.source !== "coingecko-onchain-address" || !obs.chain || !obs.target) continue;
      const list = addressQuotes.get(obs.id) ?? [];
      list.push({
        stablecoinId: obs.id,
        source: "coingecko-onchain-address",
        chain: obs.chain,
        address: obs.target,
        priceUsd: obs.price,
        observedAt: obs.observedAt,
        observedAtMode: obs.observedAtMode ?? null,
      });
      addressQuotes.set(obs.id, list);
    }
  }
  let providerDiagnosticCount = 0;
  if (addressProviderEnabled && params.addressProvider) {
    const uncoveredAddressAssets = shared?.coveredAddressIds
      ? cohort.filter((asset) => !shared.coveredAddressIds!.has(asset.id))
      : cohort;
    const targets = uncoveredAddressAssets.length > 0
      ? buildAddressPriceTargets({
          assets: uncoveredAddressAssets,
          previousAssetsById,
          nowSec: params.syncStartSec,
        })
      : [];
    if (targets.length > 0) {
      const sourceAllowed = await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.CG_ONCHAIN);
      const result = await collectAddressPriceProviderQuotes({
        targets,
        sourceAllowed,
        config: params.addressProvider,
        signal: params.signal,
        nowSec: Math.floor(Date.now() / 1_000),
      });
      for (const [id, quotes] of result.quotesByStablecoinId) {
        addressQuotes.set(id, [...(addressQuotes.get(id) ?? []), ...quotes]);
      }
      providerDiagnosticCount = result.diagnostics.length;
      await recordOutcomeDecision(params.db, CIRCUIT_SOURCE.CG_ONCHAIN, result.providerOutcome);
    }
  }

  const fallbackProbesById = new Map(fallbackProbes.map((asset) => [asset.id, asset]));
  // Only this run's fetched observations that can survive to the next
  // publication enter the handoff, never published references or already-expiring quotes.
  // Publication owns `price_cache` exclusively; corroboration stages observations only.
  const observations = filterStageablePriceObservations(
    cohort.flatMap((asset) => {
      const fallback = fallbackObservation(fallbackProbesById.get(asset.id));
      return [...(fallback ? [fallback] : []), ...addressObservations(addressQuotes.get(asset.id))]
        .map((observation) => ({ ...observation, id: asset.id, observedAtMode: observation.observedAtMode ?? null,
          ...(observation.source === "dexscreener-exact" ? dexTargets.get(asset.id) : {}) }));
    }),
    params.syncStartSec,
  );
  await writePriceCorroborationObservations(params.db, observations, params.syncStartSec, params.signal);
  return {
    cohortSize: cohort.length,
    cacheEntriesWritten: observations.length,
    fallbackStats,
    addressProviderCount: Number(addressProviderEnabled),
    providerDiagnosticCount,
  };
}
