import { isSolomonPriceIdentityAllowed } from "../../lib/solomon-usdv-identity";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { relativeBps } from "@shared/lib/depeg-signals";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import {
  buildPriceValidationContext,
  getFreshReferencePriceForContext,
  getReferencePriceForContext,
  type PriceValidationContext,
  type PriceValidationReferences,
} from "../../lib/price-validation";
import { isFrozenAsset, recordRejectedQuote, type RejectedSevereQuote, type PeggedAsset, type PrimaryPriceResult } from "./enrich-prices-shared";
import { assetPriceObservationClock, clearPriceMetadata, stampPriceMetadata, validateAssetPricingSourceFreshness } from "./price-metadata";
import { classifyPrimaryDepegTrust } from "../../lib/depeg-trust-policy";
import { getPricingSourceRegistryEntry, isPricingSourceProtocolOverride } from "@shared/lib/pricing-source-registry";
import { mentoBrokerProvider } from "../../lib/authoritative-price-sources/mento-broker";
import { getProtocolParPriceOverride, protocolParProvider } from "../../lib/authoritative-price-sources/protocol-par";
import { isCoingeckoAggregatorSource, isObservedPrice } from "@shared/lib/pricing-source-policy";
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import type { NominalPriceReference } from "@shared/types/price";
import { priceCacheObservationClock, type PriceCacheEntry } from "../../lib/price-cache";
import type { DlListQuote } from "../../lib/primary-price-collector";
import {
  type FiatPremiumEvidence,
  type TrustedPriceReference,
  type WithheldSevereQuote,
  validatePrimaryPriceCandidate,
  validatePublishedAssetPrice,
} from "../../lib/price-publish-policy";
import type { OpenConfirmedDepegReference } from "../../lib/open-confirmed-depegs";
import { projectPriceDerivation, type AuthoritativeLivePriceOverrideStats, type CurrentPriceOverride } from "../../lib/authoritative-price-sources";
import { MAX_AUTHORITATIVE_ASSET_ATTEMPTS } from "../../lib/authoritative-price-sources/constants";
import {
  getRegistryLivePriceDiagnosticTarget,
  type NominalFxProvenance,
} from "../../lib/authoritative-price-sources/helpers";
import {
  appendPricingAssetAttempts,
  createPricingAssetAttempt,
} from "../../lib/pricing-provider-diagnostics";

export function recordProtocolPriceOverridePublicationRejection(input: {
  asset: PeggedAsset;
  override: ProtocolPriceOverride;
  authoritativeOverrideStats?: AuthoritativeLivePriceOverrideStats;
  syncStartSec: number;
  reason: string;
}): void {
  const { asset, override, authoritativeOverrideStats, syncStartSec, reason } = input;
  if (!authoritativeOverrideStats) return;
  const targetAttempts = Array.isArray(authoritativeOverrideStats.assetAttempts)
    ? authoritativeOverrideStats.assetAttempts
    : (authoritativeOverrideStats.assetAttempts = []);

  const target = getRegistryLivePriceDiagnosticTarget(asset.id);
  appendPricingAssetAttempts(
    targetAttempts,
    [
      createPricingAssetAttempt({
        assetId: asset.id,
        adapter: override.source,
        source: override.source,
        ...(target ?? {}),
        state: "attempted",
        result: "rejected",
        rejectionClass: reason,
        candidateAt: syncStartSec,
        observedAt: override.observedAt ?? null,
      }),
    ],
    MAX_AUTHORITATIVE_ASSET_ATTEMPTS,
  );
}

export interface ValidationContextResolver {
  get: (asset: PeggedAsset) => PriceValidationContext;
}

export type PreviousTrustedPrice = TrustedPriceReference;

export interface ProtocolPriceOverride {
  price: number;
  source: string;
  confidence: PeggedAsset["priceConfidence"];
  observedAt?: number | null;
  observedAtMode?: PeggedAsset["priceObservedAtMode"];
  nominalFx?: NominalFxProvenance;
  metadata?: CurrentPriceOverride["metadata"];
}

export interface AppliedAuthoritativeOverride {
  price: number;
  source: string;
  observedAt: number | null;
  observedAtMode: PeggedAsset["priceObservedAtMode"] | null;
}

function pricesMatchWithinOverrideTolerance(a: number, b: number): boolean {
  const tolerance = Math.max(1e-12, Math.abs(b) * 1e-9);
  return Math.abs(a - b) <= tolerance;
}

function sameAppliedOverrideIdentity(
  a: AppliedAuthoritativeOverride,
  b: AppliedAuthoritativeOverride,
): boolean {
  return a.source === b.source
    && pricesMatchWithinOverrideTolerance(a.price, b.price)
    && a.observedAt === b.observedAt
    && a.observedAtMode === b.observedAtMode;
}

export function matchesAppliedAuthoritativeOverride(
  asset: PeggedAsset,
  applied: AppliedAuthoritativeOverride,
): boolean {
  const currentPrice = asset.price;
  if (
    asset.priceSource !== applied.source
    || typeof currentPrice !== "number"
    || !Number.isFinite(currentPrice)
    || currentPrice <= 0
  ) {
    return false;
  }
  return pricesMatchWithinOverrideTolerance(currentPrice, applied.price)
    && (asset.priceObservedAt ?? null) === applied.observedAt
    && (asset.priceObservedAtMode ?? null) === applied.observedAtMode;
}

export interface AcceptedPriceCandidate {
  asset: PeggedAsset;
  price: number;
  source: string;
  confidence: PeggedAsset["priceConfidence"];
  observedAt: number | null;
  observedAtMode?: PeggedAsset["priceObservedAtMode"];
  consensusSources?: string[];
  agreeSources?: string[];
  syncedAt?: number | null;
  selectedSource?: string | null;
  sourceConfidenceProfile?: PeggedAsset["priceSourceConfidenceProfile"];
  /** Only a parent-derived winning quote carries this; every other stamp clears it. */
  priceDerivation?: PeggedAsset["priceDerivation"];
  /** Only a continuity-admitted `low`-confidence display quote carries this; every other stamp clears it. */
  pricePublicationReason?: PeggedAsset["pricePublicationReason"];
}

export function applyAcceptedPriceCandidate(input: AcceptedPriceCandidate): void {
  input.asset.price = input.price;
  stampPriceMetadata(
    input.asset,
    input.source,
    input.confidence,
    input.observedAt,
    input.observedAtMode,
    input.consensusSources,
    input.agreeSources,
    input.syncedAt,
    input.selectedSource,
    input.sourceConfidenceProfile,
  );
  if (input.priceDerivation) input.asset.priceDerivation = input.priceDerivation;
  if (input.pricePublicationReason) input.asset.pricePublicationReason = input.pricePublicationReason;
  // The marker describes the intake list quote, not this replacement quote.
  delete input.asset.priceListFillDefault;
}

export function createValidationContextResolver(): ValidationContextResolver {
  const cache = new Map<string, PriceValidationContext>();
  return {
    get(asset: PeggedAsset): PriceValidationContext {
      const key = String(asset.id);
      const existing = cache.get(key);
      if (existing) return existing;
      const context = buildPriceValidationContext({
        stablecoinId: key,
        pegType: asset.pegType as string | undefined,
        navToken: asset.navToken,
        commodityOunces: asset.commodityOunces,
      });
      cache.set(key, context);
      return context;
    },
  };
}

export function buildDlListPrices(assets: PeggedAsset[]): Map<string, DlListQuote> {
  const dlListPrices = new Map<string, DlListQuote>();
  for (const asset of assets) {
    if (isFrozenAsset(asset) || asset.priceListFillDefault) continue;
    if (
      asset.supplySource !== "coingecko-fallback" &&
      (asset.priceSource == null || asset.priceSource === "defillama" || asset.priceSource === "defillama-list") &&
      asset.price != null &&
      typeof asset.price === "number" &&
      Number.isFinite(asset.price) &&
      asset.price > 0
    ) {
      dlListPrices.set(asset.id, {
        price: asset.price,
        observedAt: assetPriceObservationClock(asset),
        observedAtMode: asset.priceObservedAtMode ?? "unknown",
      });
    }
  }
  return dlListPrices;
}

function stampExistingSingleSource(asset: PeggedAsset, syncStartSec: number): void {
  const source = asset.priceSource || "defillama";
  const observedAt = assetPriceObservationClock(asset);
  // Carried-forward prices already needed an original timestamp in the restore
  // helpers; `supplyRestored` marks carried supply, so an undated current-run
  // list quote on a carried-supply row keeps its registry semantics here.
  if (!validateAssetPricingSourceFreshness(asset.id, {
    source,
    observedAt,
    observedAtMode: asset.priceObservedAtMode,
    nowSec: syncStartSec,
  }).accepted) {
    clearPriceMetadata(asset);
    return;
  }
  stampPriceMetadata(
    asset,
    source,
    asset.priceConfidence === "fallback" || source === "coingecko-low-volume" ? "fallback" : "single-source",
    observedAt,
    asset.priceObservedAtMode ?? null,
    [source],
    [source],
    syncStartSec,
    asset.priceSelectedSource ?? source,
    null,
  );
}

function observeDownsideRejection(
  rows: RejectedSevereQuote[] | undefined,
  reason: string,
  context: PriceValidationContext,
  references: PriceValidationReferences | undefined,
  stablecoinId: string,
  price: number,
  observedAt: number | null,
): void {
  if (!rows || reason !== "severe_downside_requires_corroboration") return;
  const referencePrice = getReferencePriceForContext(context, references);
  if (referencePrice == null) return;
  const deviation = relativeBps(price, referencePrice);
  if (deviation) recordRejectedQuote(rows, {
    stablecoinId, price, observedAt, referencePrice,
    deviationBps: Math.round(deviation.absRawBps), volume24hUsd: null, reason,
  });
}

interface ApplyPrimaryCandidateInput {
  withheldSevereQuotes?: Map<string, WithheldSevereQuote>;
  rejectedSevereQuotes?: RejectedSevereQuote[];
  asset: PeggedAsset;
  candidate: PrimaryPriceWithFiatPremiumEvidence;
  previousTrustedPrice: PreviousTrustedPrice | null;
  openConfirmedDepeg?: OpenConfirmedDepegReference | null;
  validationContext: PriceValidationContext;
  validationReferences?: PriceValidationReferences;
  syncStartSec: number;
}

export type PrimaryPriceWithFiatPremiumEvidence = PrimaryPriceResult & Pick<PeggedAsset, "independentMarketMark">;

function applyPrimaryCandidate(input: ApplyPrimaryCandidateInput): string | null {
  const {
    asset,
    candidate,
    previousTrustedPrice,
    openConfirmedDepeg,
    validationContext,
    validationReferences,
    syncStartSec,
  } = input;

  const decision = validatePrimaryPriceCandidate({
    price: candidate.price,
    source: candidate.source,
    selectedSource: candidate.selectedSource,
    observedAt: candidate.observedAt,
    observedAtMode: candidate.observedAtMode,
    confidence: candidate.confidence,
    agreeSources: candidate.agreeSources,
    candidatePrices: candidate.allPrices,
    observedAtBySource: candidate.observedAtBySource,
    observedAtModeBySource: candidate.observedAtModeBySource,
    upstreamKeysBySource: candidate.upstreamKeysBySource,
    fiatPremiumEvidence: candidate.fiatPremiumEvidence,
    validationContext,
    validationReferences,
    previousTrustedPrice,
    openConfirmedDepeg,
    // The list's claimed upstream attribution describes intake, not this fetched primary quote.
    listFillDefault: asset.priceListFillDefault ? { ...asset.priceListFillDefault, upstreamSource: null } : null,
  });
  if (!decision.accepted) {
    if (decision.withheldSevereQuote) input.withheldSevereQuotes?.set(asset.id, decision.withheldSevereQuote);
    observeDownsideRejection(input.rejectedSevereQuotes, decision.reason, validationContext, validationReferences,
      asset.id, candidate.price, candidate.observedAt ?? null);
    return decision.reason;
  }

  applyAcceptedPriceCandidate({
    asset,
    price: candidate.price,
    source: candidate.source,
    confidence: decision.confidenceCap ?? candidate.confidence,
    observedAt: candidate.observedAt ?? null,
    observedAtMode: candidate.observedAtMode ?? null,
    consensusSources: candidate.candidateSources,
    agreeSources: candidate.agreeSources,
    syncedAt: syncStartSec,
    selectedSource: candidate.selectedSource ?? candidate.source,
    sourceConfidenceProfile: candidate.priceSourceConfidenceProfile ?? null,
    pricePublicationReason: decision.publicationReason,
  });
  if (candidate.priceQuoteBasis) asset.priceQuoteBasis = candidate.priceQuoteBasis;
  if (candidate.upstreamKeys) asset.upstreamKeys = candidate.upstreamKeys;
  if (candidate.pricePoolKeys) asset.pricePoolKeys = candidate.pricePoolKeys;
  if (candidate.independentMarketMark) asset.independentMarketMark = candidate.independentMarketMark;
  return null;
}

function hasCurrentAssetPrice(asset: PeggedAsset): boolean {
  return asset.price != null && typeof asset.price === "number" && asset.price > 0;
}

export function getPrimaryCandidatePricesForCurrentAsset(
  asset: PeggedAsset,
  primaryPriceResults?: ReadonlyMap<string, PrimaryPriceResult>,
): Record<string, number> | undefined {
  if (!primaryPriceResults || !hasCurrentAssetPrice(asset)) return undefined;

  const primaryPriceResult = primaryPriceResults.get(asset.id);
  if (!primaryPriceResult?.allPrices) return undefined;
  if (asset.priceSource !== primaryPriceResult.source) return undefined;
  const confidenceMatches =
    asset.priceConfidence === primaryPriceResult.confidence ||
    (asset.priceConfidence === "low" && asset.pricePublicationReason === "open-confirmed-depeg-continuity");
  if (!confidenceMatches) return undefined;

  const currentPrice = asset.price as number;
  const tolerance = Math.max(1e-12, Math.abs(primaryPriceResult.price) * 1e-9);
  if (Math.abs(currentPrice - primaryPriceResult.price) > tolerance) return undefined;

  return primaryPriceResult.allPrices;
}

export function getPostEnrichmentCandidatePricesForCurrentAsset(
  asset: PeggedAsset,
  primaryPriceResults?: Map<string, PrimaryPriceResult>,
): Record<string, number> | undefined {
  const primaryPriceResult = primaryPriceResults?.get(asset.id);
  if (
    asset.priceConfidence === "fallback" &&
    hasCurrentAssetPrice(asset) &&
    asset.priceSource &&
    primaryPriceResult?.allPrices
  ) {
    return {
      ...primaryPriceResult.allPrices,
      [asset.priceSource]: asset.price as number,
    };
  }

  return getPrimaryCandidatePricesForCurrentAsset(asset, primaryPriceResults);
}

export function getFiatPremiumEvidenceForCurrentAsset(
  asset: PeggedAsset,
  primaryPriceResults?: ReadonlyMap<string, PrimaryPriceWithFiatPremiumEvidence>,
): FiatPremiumEvidence | undefined {
  if (!getPrimaryCandidatePricesForCurrentAsset(asset, primaryPriceResults)) return undefined;
  return primaryPriceResults?.get(asset.id)?.fiatPremiumEvidence;
}

export function buildPreviousTrustedPriceLookup(
  previousAssetsById: Map<string, PeggedAsset>,
  nowSec: number,
  replayPriceCache?: Map<string, PriceCacheEntry>,
): Map<string, PreviousTrustedPrice> {
  const lookup = new Map<string, PreviousTrustedPrice>();

  const maybeStoreCandidate = (
    assetId: string,
    candidate: {
      price: number | null | undefined;
      source: string | null | undefined;
      confidence: PeggedAsset["priceConfidence"] | undefined;
      observedAt: number | null | undefined;
      observedAtMode?: PeggedAsset["priceObservedAtMode"] | undefined;
      agreeSources: string[] | null | undefined;
    },
  ) => {
    if (!isSolomonPriceIdentityAllowed(assetId, candidate.source, candidate.agreeSources ?? [])) return;
    if (classifyPrimaryDepegTrust({
      price: candidate.price,
      priceSource: candidate.source ?? null,
      priceConfidence: candidate.confidence ?? null,
      priceObservedAt: candidate.observedAt ?? null,
      priceObservedAtMode: candidate.observedAtMode ?? null,
      priceUpdatedAt: candidate.observedAt ?? null,
      agreeSources: candidate.agreeSources ?? [],
    }, nowSec) !== "authoritative") {
      return;
    }

    if (candidate.price == null || typeof candidate.price !== "number" || !Number.isFinite(candidate.price) || candidate.price <= 0) {
      return;
    }

    const nextObservedAt = candidate.observedAt ?? null;
    const existingObservedAt = lookup.get(assetId)?.observedAt ?? null;
    if (
      existingObservedAt != null &&
      nextObservedAt != null &&
      existingObservedAt >= nextObservedAt
    ) {
      return;
    }

    lookup.set(assetId, {
      price: candidate.price,
      source: candidate.source ?? null,
      confidence: candidate.confidence ?? null,
      observedAt: nextObservedAt,
      observedAtMode: candidate.observedAtMode ?? null,
      agreeSources: candidate.agreeSources ?? [],
    });
  };

  for (const [assetId, asset] of previousAssetsById) {
    maybeStoreCandidate(assetId, {
      price: asset.price,
      source: asset.priceSource ?? null,
      confidence: asset.priceConfidence ?? null,
      observedAt: assetPriceObservationClock(asset),
      observedAtMode: asset.priceObservedAtMode ?? null,
      agreeSources: asset.agreeSources ?? [],
    });
  }

  if (replayPriceCache) {
    for (const [assetId, cached] of replayPriceCache) {
      maybeStoreCandidate(assetId, {
        price: cached.price,
        source: cached.source ?? null,
        confidence: cached.confidence ?? null,
        observedAt: priceCacheObservationClock(cached),
        observedAtMode: cached.observedAtMode ?? null,
        agreeSources: cached.agreeSources ?? [],
      });
    }
  }

  return lookup;
}

export function prevalidatePrices(input: {
  withheldSevereQuotes?: Map<string, WithheldSevereQuote>;
  rejectedSevereQuotes?: RejectedSevereQuote[];
  assets: PeggedAsset[];
  primaryPriceResults?: Map<string, PrimaryPriceResult>;
  previousTrustedPrices?: Map<string, PreviousTrustedPrice>;
  openConfirmedDepegs?: ReadonlyMap<string, OpenConfirmedDepegReference>;
  validationContexts: ValidationContextResolver;
  validationReferences?: PriceValidationReferences;
  logLabel: string;
}): void {
  const {
    assets,
    primaryPriceResults,
    previousTrustedPrices,
    openConfirmedDepegs,
    validationContexts,
    validationReferences,
    logLabel,
  } = input;

  for (const asset of assets) {
    if (isFrozenAsset(asset)) continue;
    if (asset.price == null || typeof asset.price !== "number" || asset.price === 0) continue;
    const candidatePrices = getPrimaryCandidatePricesForCurrentAsset(asset, primaryPriceResults);
    const decision = validatePublishedAssetPrice({
      asset,
      candidatePrices,
      observedAtBySource: candidatePrices && primaryPriceResults?.get(asset.id)?.observedAtBySource,
      observedAtModeBySource: candidatePrices && primaryPriceResults?.get(asset.id)?.observedAtModeBySource,
      upstreamKeysBySource: candidatePrices && primaryPriceResults?.get(asset.id)?.upstreamKeysBySource,
      fiatPremiumEvidence: getFiatPremiumEvidenceForCurrentAsset(asset, primaryPriceResults),
      validationContext: validationContexts.get(asset),
      validationReferences,
      previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
      openConfirmedDepeg: openConfirmedDepegs?.get(asset.id) ?? null,
    });
    if (!decision.accepted) {
      if (decision.withheldSevereQuote) input.withheldSevereQuotes?.set(asset.id, decision.withheldSevereQuote);
      observeDownsideRejection(input.rejectedSevereQuotes, decision.reason, validationContexts.get(asset), validationReferences,
        asset.id, asset.price, asset.priceObservedAt ?? null);
      logWorkerEventArgs("handler", "warn",
        `[sync-stablecoins] ${logLabel} for ${asset.symbol} (id=${asset.id}): ` +
        `$${asset.price} (${decision.reason})`,
      );
      clearPriceMetadata(asset);
    } else if (decision.confidenceCap === "low") {
      asset.priceConfidence = "low";
      if (decision.publicationReason) asset.pricePublicationReason = decision.publicationReason;
    }
  }
}

/**
 * Applies primary consensus results to assets.
 *
 * Full primary pass: retains existing prices only within their source freshness
 * budget using the original observation, and defaults `supplySource` to `"defillama"`.
 */
export function applyConsensusResults(input: {
  withheldSevereQuotes?: Map<string, WithheldSevereQuote>;
  rejectedSevereQuotes?: RejectedSevereQuote[];
  assets: PeggedAsset[];
  primaryPriceResults: Map<string, PrimaryPriceResult>;
  previousTrustedPrices?: Map<string, PreviousTrustedPrice>;
  openConfirmedDepegs?: ReadonlyMap<string, OpenConfirmedDepegReference>;
  validationContexts: ValidationContextResolver;
  validationReferences?: PriceValidationReferences;
  syncStartSec: number;
  reason: "primary";
  rejectedCgReasons?: ReadonlyMap<string, string>;
}): void {
  const {
    assets,
    primaryPriceResults,
    previousTrustedPrices,
    openConfirmedDepegs,
    validationContexts,
    validationReferences,
    syncStartSec,
    rejectedCgReasons,
  } = input;

  for (const asset of assets) {
    if (!asset.supplySource) asset.supplySource = "defillama";
    if (isFrozenAsset(asset)) continue;
    const primaryPriceResult = primaryPriceResults.get(asset.id);

    const rejectedCgReason = rejectedCgReasons?.get(asset.id);

    if (!primaryPriceResult) {
      if (hasCurrentAssetPrice(asset)) {
        if (rejectedCgReason && isCoingeckoAggregatorSource(asset.priceSource)) {
          logWorkerEventArgs("handler", "warn",
            `[sync-stablecoins] Cleared intake ${asset.priceSource} price for ${asset.symbol} (id=${asset.id}): ${rejectedCgReason}`,
          );
          clearPriceMetadata(asset);
        } else {
          stampExistingSingleSource(asset, syncStartSec);
        }
      }
    } else {
      const rejectionReason = applyPrimaryCandidate({
        withheldSevereQuotes: input.withheldSevereQuotes,
        rejectedSevereQuotes: input.rejectedSevereQuotes,
        asset,
        candidate: primaryPriceResult,
        previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
        openConfirmedDepeg: openConfirmedDepegs?.get(asset.id) ?? null,
        validationContext: validationContexts.get(asset),
        validationReferences,
        syncStartSec,
      });

      if (rejectionReason) {
        logWorkerEventArgs("handler", "warn",
          `[sync-stablecoins] Rejected primary consensus price for ${asset.symbol} (id=${asset.id}): ` +
            `$${primaryPriceResult.price} from ${primaryPriceResult.source} (${rejectionReason})`,
        );

        if (hasCurrentAssetPrice(asset)) {
          const isUndatedDefiLlamaIntake =
            (asset.priceSource == null || asset.priceSource === "defillama" || asset.priceSource === "defillama-list") &&
            (asset.priceObservedAtMode !== "upstream" || asset.priceObservedAt == null);
          if (rejectedCgReason && isCoingeckoAggregatorSource(asset.priceSource)) {
            logWorkerEventArgs("handler", "warn",
              `[sync-stablecoins] Cleared intake ${asset.priceSource} price for ${asset.symbol} (id=${asset.id}): ${rejectedCgReason}`,
            );
            clearPriceMetadata(asset);
          } else if (
            rejectionReason === "severe_downside_requires_corroboration" &&
            isUndatedDefiLlamaIntake &&
            !pricesAgreeWithinBps(asset.price as number, primaryPriceResult.price, DIVERGENCE_THRESHOLD_BPS)
          ) {
            logWorkerEventArgs("handler", "warn",
              `[sync-stablecoins] Cleared disagreeing undated DefiLlama intake price for ${asset.symbol} (id=${asset.id}): ` +
              `intake=$${asset.price} vs rejected primary=$${primaryPriceResult.price} (${rejectionReason})`,
            );
            clearPriceMetadata(asset);
          } else {
            stampExistingSingleSource(asset, syncStartSec);
          }
        }
      }
    }
  }
}

/**
 * DEC-02 trusted-market admission. The incumbent wins over a nominal reference
 * only when the depeg detector itself would act on it without confirmation:
 * `classifyPrimaryDepegTrust === "authoritative"`. That requires an observed
 * price within `DEPEG_PRIMARY_PRICE_MAX_AGE_SEC`, not cached/fallback/low, and
 * source authority from the registry: at `high` confidence two depeg-authoritative
 * sources or one upstream-timestamped depeg-authoritative source; at
 * `single-source` a registry source allowed to stand alone with an upstream
 * observation time. Soft aggregators (CoinGecko, DefiLlama, CMC) are never
 * depeg-authoritative, so their agreement alone cannot displace par, and
 * protocol or nominal provenance is never a market quote.
 */
export function isTrustedMarketQuote(asset: PeggedAsset, nowSec: number): boolean {
  if (!hasCurrentAssetPrice(asset)) return false;
  const sources = normalizePricingSourceKeys([...(asset.agreeSources ?? []), asset.priceSource]);
  if (sources.some(isPricingSourceProtocolOverride)) return false;
  return classifyPrimaryDepegTrust(asset, nowSec) === "authoritative";
}

/** Reviewed Mento executable quotes can beat nominal par without gaining depeg authority. */
function hasFreshMentoBrokerQuote(asset: PeggedAsset, nowSec: number, references?: PriceValidationReferences): boolean {
  const observedAt = asset.priceObservedAt;
  const maxAgeSec = getPricingSourceRegistryEntry("mento-broker")?.maxTrustedAgeSec;
  return hasCurrentAssetPrice(asset) && mentoBrokerProvider.matches(asset.id) && asset.priceSource === "mento-broker" &&
    asset.priceConfidence === "fallback" && asset.priceObservedAtMode === "upstream" &&
    observedAt != null && Number.isFinite(observedAt) && observedAt > 0 && observedAt <= nowSec &&
    maxAgeSec != null && nowSec - observedAt < maxAgeSec &&
    getFreshReferencePriceForContext(buildPriceValidationContext({ stablecoinId: asset.id }), references, nowSec) != null;
}

/** Publishes par explicitly as a nominal reference: no observation clock, no confidence, no consensus. */
function publishNominalPriceReference(asset: PeggedAsset, reference: NominalPriceReference, syncStartSec: number): void {
  asset.price = reference.price;
  asset.priceSource = reference.source;
  asset.priceSelectedSource = reference.source;
  asset.priceConfidence = null;
  asset.priceObservedAt = null;
  asset.priceObservedAtMode = "nominal_reference";
  asset.priceUpdatedAt = null;
  asset.priceSyncedAt = syncStartSec;
  asset.consensusSources = [];
  asset.agreeSources = [];
  asset.priceSourceConfidenceProfile = null;
  delete asset.priceDerivation;
  delete asset.pricePublicationReason;
  delete asset.priceListFillDefault;
  delete asset.independentMarketMark;
}

/**
 * Applies protocol-backed live overrides. Nominal par overrides
 * (`observedAtMode: "nominal_reference"`) never become observed prices: each
 * sets the asset's `nominalPriceReference`, and the reference is published as
 * the price only while no trusted market or reviewed guarded Mento quote is admitted.
 * References and nominal prices are derived from this
 * pass only: an asset without an accepted nominal override loses any carried
 * reference and any carried nominal price.
 */
const MAX_DISPLACED_MARKET_COMPARISONS = 100;

export function applyProtocolPriceOverrides(input: {
  assets: PeggedAsset[];
  overrides: Map<string, ProtocolPriceOverride>;
  previousTrustedPrices?: Map<string, PreviousTrustedPrice>;
  validationContexts: ValidationContextResolver;
  validationReferences?: PriceValidationReferences;
  syncStartSec: number;
  /** Current wall-clock assessment time in seconds (defaults to wall clock when within the run window, else syncStartSec). */
  assessmentAtSec?: number;
  authoritativeOverrideStats?: AuthoritativeLivePriceOverrideStats;
  /** When true (pass-2 local repairs), leave untouched assets' pass-1 nominal references intact. */
  preserveExistingNominalReferences?: boolean;
  /** Records the exact identity of every override actually applied (never rejected candidates). */
  appliedOverrides?: Map<string, AppliedAuthoritativeOverride>;
  /** Records validated nominal overrides deferred behind a trusted market quote until settlement. */
  deferredNominalOverrides?: Map<string, AppliedAuthoritativeOverride>;
  /** Earlier-pass applied override identities used to avoid counting unchanged pass-2 reapplications as repairs. */
  previousAppliedOverrides?: ReadonlyMap<string, AppliedAuthoritativeOverride>;
}): number {
  const {
    assets,
    overrides,
    previousTrustedPrices,
    validationContexts,
    validationReferences,
    syncStartSec,
    assessmentAtSec: explicitAssessmentAtSec,
    authoritativeOverrideStats,
    preserveExistingNominalReferences,
    appliedOverrides,
    deferredNominalOverrides,
    previousAppliedOverrides,
  } = input;

  const wallNowSec = Math.floor(Date.now() / 1000);
  const assessmentAtSec = explicitAssessmentAtSec ?? (
    wallNowSec >= syncStartSec && wallNowSec - syncStartSec <= 3600
      ? wallNowSec
      : syncStartSec
  );
  let appliedCount = 0;
  for (const asset of assets) {
    if (isFrozenAsset(asset)) continue;
    const override = overrides.get(asset.id);
    if (preserveExistingNominalReferences && !override) continue;
    const prevApplied = previousAppliedOverrides?.get(asset.id);
    const matchedPrevAppliedBeforeClear = Boolean(
      prevApplied && matchesAppliedAuthoritativeOverride(asset, prevApplied),
    );
    delete asset.nominalPriceReference;
    if (hasCurrentAssetPrice(asset) && !isObservedPrice(asset)) clearPriceMetadata(asset);
    // The first-match live registry selects Broker for reviewed Mento routes;
    // compute their nominal fallback locally even when that lane is skipped or rejected.
    const nominal = mentoBrokerProvider.matches(asset.id)
      ? getProtocolParPriceOverride(asset.id, validationReferences) : null;
    if (nominal && validatePrimaryPriceCandidate({
      price: nominal.price, source: nominal.source, confidence: nominal.confidence,
      validationContext: validationContexts.get(asset), validationReferences,
    }).accepted) {
      asset.nominalPriceReference = { price: nominal.price, source: "protocol-par", mode: "nominal_reference", ...nominal.nominalFx };
      if (!isTrustedMarketQuote(asset, assessmentAtSec) && !hasFreshMentoBrokerQuote(asset, assessmentAtSec, validationReferences)) {
        publishNominalPriceReference(asset, asset.nominalPriceReference, syncStartSec);
      }
    }
    if (!override) continue;

    const decision = validatePrimaryPriceCandidate({
      price: override.price,
      source: override.source,
      confidence: override.confidence,
      agreeSources: [override.source],
      validationContext: validationContexts.get(asset),
      validationReferences,
      previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
    });
    if (!decision.accepted) {
      recordProtocolPriceOverridePublicationRejection({
        asset,
        override,
        authoritativeOverrideStats,
        syncStartSec,
        reason: decision.reason,
      });
      logWorkerEventArgs("handler", "warn",
        `[sync-stablecoins] Rejected protocol-backed override for ${asset.symbol} (id=${asset.id}): ` +
        `$${override.price} (${decision.reason})`,
      );
      continue;
    }

    const trustedMarket = isTrustedMarketQuote(asset, assessmentAtSec);
    let divergenceBps: number | null = null;
    if (asset.price != null && asset.price > 0 && override.price > 0) {
      divergenceBps = relativeBps(override.price, asset.price)!.absBps;
      if (divergenceBps > 100) {
        logWorkerEventArgs("handler", "warn",
          `[sync] Protocol override for ${asset.symbol} diverges ${divergenceBps}bps from ` +
          `${trustedMarket ? "trusted market quote (market published)" : "consensus"} ` +
          `(override=$${override.price.toFixed(4)}, consensus=$${asset.price.toFixed(4)})`,
        );
      }
    }

    if (override.observedAtMode === "nominal_reference") {
      asset.nominalPriceReference = {
        price: override.price,
        source: override.source,
        mode: "nominal_reference",
        ...override.nominalFx,
      };
      const identity: AppliedAuthoritativeOverride = {
        price: override.price,
        source: override.source,
        observedAt: null,
        observedAtMode: "nominal_reference",
      };
      if (trustedMarket) {
        deferredNominalOverrides?.set(asset.id, identity);
        continue;
      }
      const unchangedReapplication = Boolean(
        prevApplied
        && matchedPrevAppliedBeforeClear
        && sameAppliedOverrideIdentity(prevApplied, identity),
      );
      publishNominalPriceReference(asset, asset.nominalPriceReference, syncStartSec);
      appliedOverrides?.set(asset.id, identity);
      deferredNominalOverrides?.delete(asset.id);
      if (!unchangedReapplication) appliedCount++;
      continue;
    }

    const overrideObservedAt = override.observedAt ?? syncStartSec;
    const overrideObservedAtMode = override.observedAtMode ?? "local_fetch";
    const freshness = validateAssetPricingSourceFreshness(asset.id, {
      source: override.source,
      observedAt: overrideObservedAt,
      observedAtMode: overrideObservedAtMode,
      nowSec: assessmentAtSec,
    });
    if (!freshness.accepted) {
      recordProtocolPriceOverridePublicationRejection({
        asset,
        override,
        authoritativeOverrideStats,
        syncStartSec,
        reason: `freshness:${freshness.reason}`,
      });
      logWorkerEventArgs("handler", "warn",
        `[sync-stablecoins] Rejected stale/invalid protocol-backed override for ${asset.symbol} (id=${asset.id}): ` +
        `$${override.price} (${freshness.reason})`,
      );
      continue;
    }

    // Preserve displaced market quotes on NAV vaults as non-voting diagnostic comparison telemetry.
    if (
      authoritativeOverrideStats &&
      (override.source === "protocol-redeem" || override.source === "protocol-redeem-cached-rate") &&
      hasCurrentAssetPrice(asset) &&
      isObservedPrice(asset) &&
      asset.priceSource &&
      !isPricingSourceProtocolOverride(asset.priceSource)
    ) {
      const comparisons = authoritativeOverrideStats.displacedMarketComparisons
        ?? (authoritativeOverrideStats.displacedMarketComparisons = []);
      if (comparisons.length < MAX_DISPLACED_MARKET_COMPARISONS) {
        comparisons.push({
          assetId: asset.id,
          symbol: asset.symbol,
          overrideSource: override.source,
          overridePrice: override.price,
          marketSource: asset.priceSource,
          marketPrice: asset.price as number,
          marketObservedAt: assetPriceObservationClock(asset),
          divergenceBps,
        });
      }
    }

    const identity: AppliedAuthoritativeOverride = {
      price: override.price,
      source: override.source,
      observedAt: overrideObservedAt,
      observedAtMode: overrideObservedAtMode,
    };
    const unchangedReapplication = Boolean(
      prevApplied
      && matchedPrevAppliedBeforeClear
      && sameAppliedOverrideIdentity(prevApplied, identity),
    );

    applyAcceptedPriceCandidate({
      asset,
      price: override.price,
      source: override.source,
      confidence: override.confidence,
      observedAt: overrideObservedAt,
      observedAtMode: overrideObservedAtMode,
      consensusSources: [override.source],
      agreeSources: [override.source],
      syncedAt: syncStartSec,
      selectedSource: override.source,
      sourceConfidenceProfile: null,
      priceDerivation: projectPriceDerivation(override.metadata),
    });
    appliedOverrides?.set(asset.id, identity);
    deferredNominalOverrides?.delete(asset.id);
    if (!unchangedReapplication) appliedCount++;
  }

  return appliedCount;
}

/**
 * Final DEC-02 precedence after post-enrichment validation and cached fallback:
 * an asset carrying this run's nominal reference publishes it unless its
 * current price is still a trusted market or fresh reviewed Mento Broker quote.
 * Other cached/fallback fills never displace par.
 */
export function settleNominalPriceReferences(
  assets: PeggedAsset[],
  syncStartSec: number,
  references?: PriceValidationReferences,
  overrideTracking?: {
    appliedOverrides?: Map<string, AppliedAuthoritativeOverride>;
    deferredNominalOverrides?: ReadonlyMap<string, AppliedAuthoritativeOverride>;
  },
): void {
  const assessmentAtSec = Math.floor(Date.now() / 1000);
  for (const asset of assets) {
    if (isFrozenAsset(asset)) continue;
    if (asset.priceSource === "mento-broker" && protocolParProvider.matches(asset.id) &&
      !hasFreshMentoBrokerQuote(asset, assessmentAtSec, references)) clearPriceMetadata(asset);
    const reference = asset.nominalPriceReference;
    if (!reference || asset.priceObservedAtMode === "nominal_reference") continue;
    if (isTrustedMarketQuote(asset, assessmentAtSec)) continue;
    if (hasFreshMentoBrokerQuote(asset, assessmentAtSec, references)) continue;
    publishNominalPriceReference(asset, reference, syncStartSec);
    const deferred = overrideTracking?.deferredNominalOverrides?.get(asset.id);
    if (deferred && matchesAppliedAuthoritativeOverride(asset, deferred)) {
      overrideTracking?.appliedOverrides?.set(asset.id, deferred);
    }
  }
}
