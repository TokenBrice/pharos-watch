import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { shouldAttemptFetch, recordOutcomeDecision } from "../../lib/circuit-breaker";
import { savePriceCache, type PriceCacheWriteEntry } from "../../lib/price-cache";
import { hasPublishableCurrentPrice } from "../../lib/price-publication-state";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import {
  buildAddressPriceTargets,
  collectAddressPriceProviderQuotes,
  isCoingeckoOnchainAddressEnabled,
  type AddressPriceProviderRuntimeConfig,
  type AddressPriceQuote,
} from "../../lib/address-price-providers";
import { enrichMissingPrices, type EnrichmentStats } from "./enrich-prices";
import type { PeggedAsset } from "./enrich-prices-shared";
import { clearPriceMetadata, loadPreviousStablecoinsById } from "./shared";
import {
  filterStageablePriceObservations,
  writePriceCorroborationObservations,
  type PriceCorroborationObservation,
} from "./price-corroboration-observations";
import { applyTrackedAssetOverrides } from "./phase-helpers";
import type { ChainRpcConfig } from "../../lib/chain-registry";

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
  const fallbackStats = await enrichMissingPrices(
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

  const addressProviderEnabled = isCoingeckoOnchainAddressEnabled(params.addressProvider);
  let addressQuotes = new Map<string, AddressPriceQuote[]>();
  let providerDiagnosticCount = 0;
  if (addressProviderEnabled && params.addressProvider) {
    const targets = buildAddressPriceTargets({
      assets: cohort,
      previousAssetsById,
      nowSec: params.syncStartSec,
    });
    const sourceAllowed = await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.CG_ONCHAIN);
    const result = await collectAddressPriceProviderQuotes({
      targets,
      sourceAllowed,
      config: params.addressProvider,
      signal: params.signal,
      nowSec: Math.floor(Date.now() / 1_000),
    });
    addressQuotes = result.quotesByStablecoinId;
    providerDiagnosticCount = result.diagnostics.length;
    await recordOutcomeDecision(params.db, CIRCUIT_SOURCE.CG_ONCHAIN, result.providerOutcome);
  }

  const fallbackProbesById = new Map(fallbackProbes.map((asset) => [asset.id, asset]));
  // Only this run's fetched observations that can survive to the next
  // publication enter the handoff, never published references or already-expiring quotes.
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
  const entries = buildPriceCorroborationCacheEntries({
    publishedAssets: cohort,
    fallbackProbes: fallbackProbesById,
    addressQuotes,
    syncedAt: params.syncStartSec,
  });
  await savePriceCache(params.db, entries);
  return {
    cohortSize: cohort.length,
    cacheEntriesWritten: entries.length,
    fallbackStats,
    addressProviderCount: Number(addressProviderEnabled),
    providerDiagnosticCount,
  };
}
