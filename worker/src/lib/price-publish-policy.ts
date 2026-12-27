import { isSolomonPriceIdentityAllowed } from "./solomon-usdv-identity";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  getPricingSourceRegistryEntry,
  isPricingSourceSoftGuardrailExempt,
} from "@shared/lib/pricing-source-registry";
import {
  FIXED_PEG_SEVERE_DOWNSIDE_RATIO,
  OPEN_DEPEG_CONTINUITY_MAX_SPREAD_BPS,
  WEAK_FALLBACK_FIXED_PEG_DEPEG_BPS,
  hasDepegAuthoritativeSource,
  isHardPricingTrustTier,
  isUncorroboratedDefiLlamaContractFillQuote,
  isUncorroboratedDefiLlamaListFillQuote,
  isUncorroboratedDefiLlamaReferenceQuote,
  type DefiLlamaContractFillDefaultQuote,
  type DefiLlamaListFillDefaultQuote,
} from "@shared/lib/pricing-source-policy";
import { classifyDirectionalSignal, deriveDepegSignal, type DepegDirection } from "@shared/lib/depeg-signals";
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { getDepegThresholdBps } from "./depeg-threshold-policy";
import type { OpenConfirmedDepegReference } from "./open-confirmed-depegs";
import { erc4626NavProvider, previewRedeemProvider } from "./authoritative-price-sources/erc4626-nav";
import { inheritedTrackedPriceProvider } from "./authoritative-price-sources/inherited-tracked";
import { pricesAgreeWithinBps } from "./price-divergence";
import { haveDisjointPriceInputs, type UpstreamKeysBySource } from "./price-consensus";
import {
  FIAT_UPPER_BAND_REQUIRES_CORROBORATION,
  getReferencePriceForContext,
  isFixedPegContext,
  isSevereFixedPegDownside,
  validatePriceCandidate,
  type PriceValidationContext,
  type PriceValidationDecision,
  type PriceValidationReferences,
} from "./price-validation";
import type { PriceConfidence, PriceObservedAtMode, PricePublicationReason } from "@shared/types/price";

const WEAK_FIXED_PEG_JUMP_WITHHOLD_BPS = 2_000;

let contractFillLineageById: Map<string, string> | null = null;

function buildContractFillLineageById(): Map<string, string> {
  const neighbors = new Map<string, Set<string>>();
  const link = (a: string | undefined, b: string | undefined) => {
    const left = a?.trim();
    const right = b?.trim();
    if (!left || !right || left === right) return;
    let leftSet = neighbors.get(left);
    if (!leftSet) { leftSet = new Set(); neighbors.set(left, leftSet); }
    leftSet.add(right);
    let rightSet = neighbors.get(right);
    if (!rightSet) { rightSet = new Set(); neighbors.set(right, rightSet); }
    rightSet.add(left);
  };

  for (const meta of WORKER_TRACKED_META_BY_ID.values()) {
    link(meta.id, meta.variantOf);
    link(meta.id, meta.pegReferenceId);
  }
  for (const parentMap of [
    inheritedTrackedPriceProvider.liveParentByAssetId,
    erc4626NavProvider.liveParentByAssetId,
    previewRedeemProvider.liveParentByAssetId,
  ]) {
    if (!parentMap) continue;
    for (const [childId, parentId] of Object.entries(parentMap)) {
      link(childId, parentId);
    }
  }

  const lineageById = new Map<string, string>();
  for (const startId of neighbors.keys()) {
    if (lineageById.has(startId)) continue;
    const component: string[] = [];
    const queue = [startId];
    const seen = new Set<string>([startId]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const next of neighbors.get(current) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    component.sort();
    const canonicalRoot = component[0]!;
    for (const member of component) {
      lineageById.set(member, canonicalRoot);
    }
  }
  return lineageById;
}

/**
 * Canonical equivalence group for variants and wrappers of the same underlying
 * asset (transitive `variantOf`, `pegReferenceId`, inherited-tracked wrappers,
 * and ERC-4626 / previewRedeem vaults). Unrelated assets resolve to themselves.
 */
export function resolveContractFillLineageGroup(assetId: string): string {
  const normalized = assetId.trim();
  if (!normalized) return normalized;
  contractFillLineageById ??= buildContractFillLineageById();
  return contractFillLineageById.get(normalized) ?? normalized;
}

export interface TrustedPriceReference {
  price: number;
  source: string | null;
  confidence: PriceConfidence | null;
  observedAt: number | null;
  observedAtMode?: PriceObservedAtMode | null;
  agreeSources: string[];
}

export interface WithheldSevereQuote {
  price: number;
  source: string;
  observedAt: number | null;
  observedAtMode: PriceObservedAtMode | null;
  reason: "severe_downside_requires_corroboration";
  upstreamKeys?: readonly string[];
}

export interface PublishablePriceDecision {
  withheldSevereQuote?: WithheldSevereQuote;
  accepted: boolean;
  reason: string;
  /** Present only when open confirmed depeg continuity admitted a quote that must publish at `low` confidence. */
  confidenceCap?: "low";
  /** Machine-readable provenance for rows admitted only by open confirmed depeg continuity. */
  publicationReason?: PricePublicationReason;
}

interface PricePublicationDecision extends PublishablePriceDecision {
  referenceType: PriceValidationDecision["referenceType"];
  referencePrice: PriceValidationDecision["referencePrice"];
  candidateRatio: PriceValidationDecision["candidateRatio"];
  boundsUsed: PriceValidationDecision["boundsUsed"];
  gates: string[];
}

export interface PublishablePriceInput {
  selectedSource?: string | null;
  observedAt?: number | null;
  observedAtMode?: PriceObservedAtMode | null;
  price: number;
  source: string | null | undefined;
  confidence: PriceConfidence | null | undefined;
  agreeSources?: string[];
  candidatePrices?: Record<string, number>;
  observedAtBySource?: Record<string, number | null>;
  observedAtModeBySource?: Record<string, PriceObservedAtMode | null>;
  upstreamKeysBySource?: UpstreamKeysBySource;
  fiatPremiumEvidence?: FiatPremiumEvidence;
  mode: "primary_authoritative" | "fallback_enrichment";
  validationContext: PriceValidationContext;
  validationReferences?: PriceValidationReferences;
  previousTrustedPrice?: TrustedPriceReference | null;
  /** Per-response DefiLlama list fill-default marker carried from intake. */
  listFillDefault?: DefiLlamaListFillDefaultQuote | null;
  /** Open confirmed `depeg_events` direction when available; null/undefined disables continuity. */
  openConfirmedDepeg?: OpenConfirmedDepegReference | null;
  /** Per-batch DefiLlama contract placeholder marker repeated across unrelated assets. */
  contractFillDefault?: DefiLlamaContractFillDefaultQuote | null;
}

/** Dated USD candidates with all verified upstream price-formation identities. */
export type FiatPremiumEvidence = Readonly<Record<string, {
  priceUsd: number;
  observedAtSec: number;
  upstreamKeys: readonly string[];
} | undefined>>;

export interface PriceAssetPublicationLike {
  priceConfidence?: PriceConfidence | null;
  priceSource?: string | null;
}

function isFallbackOnlyPublicationSource(source: string | null | undefined): boolean {
  if (!source) return false;
  if (source === "dexscreener") return true;
  const parts = normalizePricingSourceKeys(source);
  return parts.length > 0 && parts.every((part) => {
    if (part === "coingecko-native-implied" || part === "defillama-contract") return true;
    const trustTier = getPricingSourceRegistryEntry(part)?.trustTier;
    return trustTier === "fallback_search" || trustTier === "cached_replay";
  });
}

function priceValidationModeForAsset(asset: PriceAssetPublicationLike): "primary_authoritative" | "fallback_enrichment" {
  return asset.priceConfidence === "fallback" || isFallbackOnlyPublicationSource(asset.priceSource)
    ? "fallback_enrichment"
    : "primary_authoritative";
}

function sourceLineageFamily(source: string): string | null {
  const entry = getPricingSourceRegistryEntry(source);
  if (!entry) return null;

  return entry.depegSourceFamily;
}

function sourceParts(source: string | null | undefined): string[] {
  return normalizePricingSourceKeys(source);
}

function isFallbackSearchOnlySource(source: string | null | undefined): boolean {
  const parts = sourceParts(source);
  return parts.length > 0 && parts.every((part) => {
    const trustTier = getPricingSourceRegistryEntry(part)?.trustTier;
    return trustTier === "fallback_search";
  });
}

function fixedPegDeviationBps(input: PublishablePriceInput): number | null {
  if (!isFixedPegContext(input.validationContext)) return null;
  const referencePrice = getReferencePriceForContext(input.validationContext, input.validationReferences);
  if (referencePrice == null || !Number.isFinite(referencePrice) || referencePrice <= 0) return null;
  return Math.abs(input.price - referencePrice) / referencePrice * 10_000;
}

function countIndependentSevereSourceFamilies(sources: string[]): {
  independentFamilyCount: number;
  allListAggregators: boolean;
} {
  const families = new Set<string>();
  let sawSource = false;
  let allListAggregators = true;

  for (const source of normalizePricingSourceKeys(sources)) {
    const entry = getPricingSourceRegistryEntry(source);
    const family = sourceLineageFamily(source);
    if (!entry || !family) continue;
    sawSource = true;
    families.add(family);
    allListAggregators = allListAggregators && !!entry.isListAggregator;
  }

  return {
    independentFamilyCount: families.size,
    allListAggregators: sawSource && allListAggregators,
  };
}

function hasIndependentSevereSourceFamilyCorroboration(sources: string[]): boolean {
  const { independentFamilyCount, allListAggregators } = countIndependentSevereSourceFamilies(sources);
  return independentFamilyCount >= 2 && !allListAggregators;
}

function hasFiatPremiumCorroboration(input: PublishablePriceInput): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  const matchingQuotes = Object.entries(input.fiatPremiumEvidence ?? {}).flatMap(([source, quote]) => {
    const entry = getPricingSourceRegistryEntry(source);
    if (!quote || !entry || entry.isRetired || source === "mento-broker" ||
      (entry.trustTier !== "hard_market" && entry.trustTier !== "soft_dex" && source !== "curve-onchain") ||
      quote.priceUsd !== input.candidatePrices?.[source] ||
      !Number.isSafeInteger(quote.observedAtSec) || quote.observedAtSec <= 0 || quote.observedAtSec > nowSec ||
      nowSec - quote.observedAtSec >= (entry.maxTrustedAgeSec ?? 0) ||
      !pricesAgreeWithinBps(input.price, quote.priceUsd, DIVERGENCE_THRESHOLD_BPS)) return [];
    if (quote.upstreamKeys.length === 0 || quote.upstreamKeys.some((key) => !key || key !== key.trim())) return [];
    const upstream = new Set(quote.upstreamKeys);
    return [{ source, quote, upstream }];
  });
  const selectedSources = sourceParts(input.source);
  return matchingQuotes.some((selected) => selectedSources.includes(selected.source) &&
    matchingQuotes.some((other) => other.source !== selected.source &&
      [...other.upstream].every((key) => !selected.upstream.has(key)) &&
      pricesAgreeWithinBps(selected.quote.priceUsd, other.quote.priceUsd, DIVERGENCE_THRESHOLD_BPS)));
}

export function hasIndependentSevereCandidateCorroboration(
  input: Pick<PublishablePriceInput, "candidatePrices" | "upstreamKeysBySource" | "validationContext" | "validationReferences">,
  requireAuthoritative = false,
): boolean {
  if (!input.candidatePrices) return false;

  const severeSources = Object.entries(input.candidatePrices)
    .filter(([, price]) => (
      typeof price === "number" &&
      Number.isFinite(price) &&
      price > 0 &&
      isSevereFixedPegDownside(
        price,
        input.validationContext,
        input.validationReferences,
        FIXED_PEG_SEVERE_DOWNSIDE_RATIO,
      )
    ))
    .map(([source]) => source);

  const keys = input.upstreamKeysBySource;
  const candidates = severeSources.filter((source) => keys?.[source]?.length !== 0);
  return candidates.some((source, index) => candidates.slice(index + 1).some((other) =>
    hasIndependentSevereSourceFamilyCorroboration([source, other]) &&
    (!requireAuthoritative || hasDepegAuthoritativeSource([source, other])) &&
    independentMoveInputs(source, other, keys)));
}

function hasSevereDownsidePublicationCorroboration(input: PublishablePriceInput): boolean {
  if (!isSevereFixedPegDownside(input.price, input.validationContext, input.validationReferences, FIXED_PEG_SEVERE_DOWNSIDE_RATIO)) {
    return false;
  }

  if (isPricingSourceSoftGuardrailExempt(input.source)) {
    return true;
  }

  if (
    !input.upstreamKeysBySource &&
    input.confidence === "high" &&
    hasIndependentSevereSourceFamilyCorroboration(
      input.agreeSources && input.agreeSources.length > 0
        ? input.agreeSources
        : sourceParts(input.source),
    )
  ) {
    return true;
  }

  if (
    input.previousTrustedPrice &&
    hasIndependentSevereSourceFamilyCorroboration([
      ...sourceParts(input.selectedSource ?? input.source), ...input.previousTrustedPrice.agreeSources,
    ]) &&
    isSevereFixedPegDownside(
      input.previousTrustedPrice.price,
      input.validationContext,
      input.validationReferences,
      FIXED_PEG_SEVERE_DOWNSIDE_RATIO,
    )
  ) {
    return true;
  }

  // Directional corroboration: if 2+ independent candidate sources independently
  // confirm severe downside, the depeg is real even without a tight-cluster consensus.
  if (hasIndependentSevereCandidateCorroboration(input)) return true;

  return false;
}

function allowsSevereDownsidePublication(input: PublishablePriceInput): boolean {
  if (!isSevereFixedPegDownside(input.price, input.validationContext, input.validationReferences, FIXED_PEG_SEVERE_DOWNSIDE_RATIO)) {
    return true;
  }

  return hasSevereDownsidePublicationCorroboration(input);
}

// V3 supplies a mint and block, but no pool receipt. It cannot prove
// independence from a Solana pool or an aggregate with unknown constituents.
export function overlapsJupiter(sources: readonly string[], upstreamKeys: Iterable<string>): boolean {
  const keys = [...upstreamKeys];
  const nonSolanaKeyed = keys.length > 0 && keys.every((key) => !key.startsWith("solana:"));
  return sources.some((source) => {
    if (source === "jupiter" || source === "dex-promoted") return true;
    const family = getPricingSourceRegistryEntry(source)?.depegSourceFamily ?? "";
    if (["dex:orca", "dex:raydium", "dex:meteora"].includes(family)) return true;
    const onchainAddress = source === "coingecko-onchain-address" || source.endsWith("-address") || source.startsWith("dexscreener");
    return onchainAddress && !nonSolanaKeyed;
  }) || keys.some((key) => key.startsWith("solana:"));
}

function independentMoveInputs(a: string, b: string, keys?: UpstreamKeysBySource): boolean {
  for (const source of [a, b]) {
    const entry = getPricingSourceRegistryEntry(source);
    const poolDerived = source === "curve-onchain" || entry?.trustTier === "soft_dex" ||
      entry?.depegSourceFamily.startsWith("dex:");
    if (poolDerived && !keys?.[source]?.length) return false;
  }
  if ((a === "jupiter" && overlapsJupiter([b], keys?.[b] ?? [])) ||
      (b === "jupiter" && overlapsJupiter([a], keys?.[a] ?? []))) return false;
  return haveDisjointPriceInputs({ upstreamKeys: keys?.[a] }, { upstreamKeys: keys?.[b] });
}

function supportedMove(input: PublishablePriceInput, matches: (price: number) => boolean): boolean {
  const keys = input.upstreamKeysBySource;
  const prices = { ...input.candidatePrices };
  const selected = sourceParts(input.selectedSource ?? input.source);
  if (selected.length === 1) prices[selected[0]] ??= input.price;
  const now = Math.floor(Date.now() / 1000);
  const candidates = Object.keys(prices).filter((key) => {
    const entry = getPricingSourceRegistryEntry(key);
    const at = input.observedAtBySource?.[key];
    if (input.observedAtBySource && (!at || !Number.isSafeInteger(at) || at > now ||
        now - at > (entry?.maxTrustedAgeSec ?? 0))) return false;
    return entry && !entry.isRetired && entry.trustTier !== "cached_replay" && entry.trustTier !== "nominal_reference" &&
      keys?.[key]?.length !== 0 && prices[key] > 0 && Number.isFinite(prices[key]) && matches(prices[key]);
  });
  return candidates.some((a) => selected.includes(a) && candidates.some((b) =>
    hasIndependentSevereSourceFamilyCorroboration([a, b]) &&
    independentMoveInputs(a, b, keys)));
}

function fallbackAgreement(input: PublishablePriceInput) {
  return supportedMove(input, (price) => pricesAgreeWithinBps(price, input.price, DIVERGENCE_THRESHOLD_BPS));
}

function allowsWeakFallbackFixedPegDepegPublication(input: PublishablePriceInput): boolean {
  if (!isFallbackSearchOnlySource(input.source)) return true;
  if (isPricingSourceSoftGuardrailExempt(input.source)) return true;
  if (!input.upstreamKeysBySource && hasDepegAuthoritativeSource(input.agreeSources ?? sourceParts(input.source))) return true;
  if (
    isSevereFixedPegDownside(
      input.price,
      input.validationContext,
      input.validationReferences,
      FIXED_PEG_SEVERE_DOWNSIDE_RATIO,
    ) &&
    hasIndependentSevereCandidateCorroboration(input)
  ) {
    return true;
  }

  const deviationBps = fixedPegDeviationBps(input);
  return deviationBps == null || deviationBps < WEAK_FALLBACK_FIXED_PEG_DEPEG_BPS ||
    (deviationBps <= 5000 && fallbackAgreement(input));
}

export function shouldWithholdTemporalJump(input: PublishablePriceInput): boolean {
  if (!isFixedPegContext(input.validationContext)) return false;
  const previousTrustedPrice = input.previousTrustedPrice?.price;
  if (previousTrustedPrice == null || !Number.isFinite(previousTrustedPrice) || previousTrustedPrice <= 0) {
    return false;
  }

  const authoritativeSources = input.agreeSources && input.agreeSources.length > 0
    ? input.agreeSources
    : input.source
      ? [input.source]
      : [];
  const hasAuthoritativeAgreement =
    (input.confidence === "high" || input.confidence === "single-source") &&
    hasDepegAuthoritativeSource(authoritativeSources);
  if (hasAuthoritativeAgreement || isPricingSourceSoftGuardrailExempt(input.source)) {
    return false;
  }
  if (
    isSevereFixedPegDownside(input.price, input.validationContext, input.validationReferences, FIXED_PEG_SEVERE_DOWNSIDE_RATIO) &&
    hasSevereDownsidePublicationCorroboration(input)
  ) {
    return false;
  }

  const mid = (input.price + previousTrustedPrice) / 2;
  if (mid <= 0) return false;
  const moveBps = Math.abs(input.price - previousTrustedPrice) / mid * 10_000;
  if (moveBps < WEAK_FIXED_PEG_JUMP_WITHHOLD_BPS) return false;
  const reference = getReferencePriceForContext(input.validationContext, input.validationReferences);
  if (reference == null || input.price >= reference || input.price >= previousTrustedPrice ||
      input.price < reference * FIXED_PEG_SEVERE_DOWNSIDE_RATIO) return true;
  if (isFallbackSearchOnlySource(input.source) && fallbackAgreement(input)) return false;
  if (input.confidence !== "low") return true;
  const selected = input.selectedSource ?? input.source ?? "";
  const source = getPricingSourceRegistryEntry(selected);
  const at = input.observedAtBySource ? input.observedAtBySource[selected] : input.observedAt;
  const mode = input.observedAtModeBySource ? input.observedAtModeBySource[selected] : input.observedAtMode;
  const now = Math.floor(Date.now() / 1000);
  if (source && !source.isRetired && isHardPricingTrustTier(source.trustTier) &&
      mode === "upstream" && at != null && Number.isSafeInteger(at) && at > 0 &&
      at <= now && now - at <= (source.maxTrustedAgeSec ?? 0)) return false;
  return !supportedMove(input, (price) => price < previousTrustedPrice &&
    (previousTrustedPrice - price) * 20_000 / (previousTrustedPrice + price) >= WEAK_FIXED_PEG_JUMP_WITHHOLD_BPS);
}

function isOpenConfirmedDepegDirectionConfirmed(
  price: number,
  referencePrice: number,
  pegType: string | undefined,
  expectedDirection: DepegDirection,
): boolean {
  const signal = deriveDepegSignal(price, referencePrice);
  const thresholdBps = getDepegThresholdBps(pegType);
  return classifyDirectionalSignal(signal, thresholdBps, expectedDirection) === "confirm";
}

function isOpenConfirmedDepegRecoveryJump(
  input: PublishablePriceInput,
  referencePrice: number | null,
): boolean {
  const openDirection = input.openConfirmedDepeg?.direction;
  const previousPrice = input.previousTrustedPrice?.price;
  if (!openDirection || referencePrice == null || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return false;
  }
  if (previousPrice == null || !Number.isFinite(previousPrice) || previousPrice <= 0) {
    return false;
  }
  const previousSignal = deriveDepegSignal(previousPrice, referencePrice);
  const candidateSignal = deriveDepegSignal(input.price, referencePrice);
  if (!previousSignal || !candidateSignal) return false;
  // Moving back toward par from a deeper trusted quote in the open event's direction
  // is a recovery jump and must stay governed by the normal temporal-jump guard.
  return previousSignal.direction === openDirection && candidateSignal.absRawBps < previousSignal.absRawBps;
}

function hasOpenConfirmedDepegContinuity(
  input: PublishablePriceInput,
  referencePrice: number | null,
): boolean {
  const openDirection = input.openConfirmedDepeg?.direction;
  if (!openDirection || !isFixedPegContext(input.validationContext)) return false;
  if (referencePrice == null || !Number.isFinite(referencePrice) || referencePrice <= 0) return false;
  if (!input.candidatePrices) return false;

  const pegType = input.validationContext.pegType;
  if (!isOpenConfirmedDepegDirectionConfirmed(input.price, referencePrice, pegType, openDirection)) {
    return false;
  }

  const selectedSources = new Set(sourceParts(input.source));
  if (selectedSources.size === 0) return false;

  const keys = input.upstreamKeysBySource;
  const eligibleQuotes: Array<{
    source: string;
    family: string;
    price: number;
    upstreamKeys: readonly string[] | undefined;
  }> = [];

  for (const [rawSource, price] of Object.entries(input.candidatePrices)) {
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) continue;
    const normalized = normalizePricingSourceKeys(rawSource);
    if (normalized.length !== 1) continue;
    const source = normalized[0]!;
    const entry = getPricingSourceRegistryEntry(source);
    if (!entry || entry.isRetired) continue;
    if (entry.trustTier === "cached_replay" || entry.trustTier === "nominal_reference") continue;
    const upstreamKeys = keys?.[rawSource] ?? keys?.[source];
    if (keys && upstreamKeys?.length === 0) continue;
    if (!isOpenConfirmedDepegDirectionConfirmed(price, referencePrice, pegType, openDirection)) continue;
    if (!pricesAgreeWithinBps(input.price, price, OPEN_DEPEG_CONTINUITY_MAX_SPREAD_BPS)) continue;
    eligibleQuotes.push({ source, family: entry.depegSourceFamily, price, upstreamKeys });
  }

  return eligibleQuotes.some((left, index) => eligibleQuotes.slice(index + 1).some((right) =>
    left.family !== right.family &&
    (selectedSources.has(left.source) || selectedSources.has(right.source)) &&
    pricesAgreeWithinBps(left.price, right.price, OPEN_DEPEG_CONTINUITY_MAX_SPREAD_BPS) &&
    independentMoveInputs(left.source, right.source, keys),
  ));
}

function evaluatePriceForPublication(input: PublishablePriceInput): PricePublicationDecision {
  const decision = validatePriceCandidate(
    input.price,
    input.validationContext,
    input.mode,
    input.validationReferences,
  );
  const base = {
    referenceType: decision.referenceType,
    referencePrice: decision.referencePrice,
    candidateRatio: decision.candidateRatio,
    boundsUsed: decision.boundsUsed,
  };
  const needsFiatPremiumCorroboration = decision.reasonCode === FIAT_UPPER_BAND_REQUIRES_CORROBORATION;
  const corroboratedFiatPremium = needsFiatPremiumCorroboration && hasFiatPremiumCorroboration(input);
  if (!decision.accepted && !corroboratedFiatPremium) {
    return { ...base, accepted: false, reason: decision.reasonCode, gates: needsFiatPremiumCorroboration
      ? ["price-validation", "fiat-upper-band-corroboration"] : ["price-validation"] };
  }

  if (isUncorroboratedDefiLlamaReferenceQuote({
    price: input.price,
    referencePrice: base.referencePrice,
    sources: input.agreeSources && input.agreeSources.length > 0
      ? input.agreeSources
      : sourceParts(input.source),
  })) {
    return { ...base, accepted: false, reason: "exact_par_list_price_requires_corroboration", gates: ["price-validation", "exact-par-list-corroboration"] };
  }

  if (isUncorroboratedDefiLlamaListFillQuote({
    price: input.price,
    fillDefault: input.listFillDefault,
    sources: input.agreeSources && input.agreeSources.length > 0
      ? input.agreeSources
      : sourceParts(input.source),
  })) {
    return { ...base, accepted: false, reason: "list_fill_default_requires_corroboration", gates: ["price-validation", "list-fill-default-corroboration"] };
  }

  if (isUncorroboratedDefiLlamaContractFillQuote({
    price: input.price,
    fillDefault: input.contractFillDefault,
    sources: input.agreeSources && input.agreeSources.length > 0
      ? input.agreeSources
      : sourceParts(input.source),
  })) {
    return { ...base, accepted: false, reason: "contract_fill_default_requires_corroboration", gates: ["price-validation", "contract-fill-default-corroboration"] };
  }

  const severeDownsideAllowed = allowsSevereDownsidePublication(input);
  const weakFallbackAllowed = allowsWeakFallbackFixedPegDepegPublication(input);
  const temporalJumpWithheld = !corroboratedFiatPremium && shouldWithholdTemporalJump(input);

  if (!severeDownsideAllowed || !weakFallbackAllowed || temporalJumpWithheld) {
    const recoveryJumpWithheld = temporalJumpWithheld && isOpenConfirmedDepegRecoveryJump(input, base.referencePrice);
    if (!recoveryJumpWithheld && hasOpenConfirmedDepegContinuity(input, base.referencePrice)) {
      return {
        ...base,
        accepted: true,
        reason: "open_confirmed_depeg_continuity",
        confidenceCap: "low",
        publicationReason: "open-confirmed-depeg-continuity",
        gates: [
          "price-validation",
          ...(!severeDownsideAllowed ? ["severe-downside-corroboration"] : []),
          ...(!weakFallbackAllowed ? ["fallback-depeg-corroboration"] : []),
          ...(temporalJumpWithheld ? ["temporal-jump-corroboration"] : []),
          "open-confirmed-depeg-continuity",
        ],
      };
    }

    if (!severeDownsideAllowed) {
      return { ...base, accepted: false, reason: "severe_downside_requires_corroboration", gates: ["price-validation", "severe-downside-corroboration"] };
    }
    if (!weakFallbackAllowed) {
      return { ...base, accepted: false, reason: "weak_fallback_depeg_requires_corroboration", gates: ["price-validation", "fallback-depeg-corroboration"] };
    }
    return { ...base, accepted: false, reason: "temporal_jump_requires_corroboration", gates: ["price-validation", "temporal-jump-corroboration"] };
  }

  return corroboratedFiatPremium
    ? { ...base, accepted: true, reason: "corroborated_fiat_premium", gates: ["price-validation", "fiat-upper-band-corroboration"] }
    : { ...base, accepted: true, reason: decision.reasonCode, gates: ["price-validation"] };
}

function validatePriceForPublication(input: PublishablePriceInput): PublishablePriceDecision {
  if (!isSolomonPriceIdentityAllowed(input.validationContext.stablecoinId, input.source, input.agreeSources)) {
    return { accepted: false, reason: "provider_identity_mismatch" };
  }
  const decision = evaluatePriceForPublication(input);
  return {
    ...(decision.reason === "severe_downside_requires_corroboration" && input.source ? {
      withheldSevereQuote: {
        price: input.price, source: input.selectedSource ?? input.source,
        observedAt: input.observedAt ?? null, observedAtMode: input.observedAtMode ?? null,
        reason: decision.reason, upstreamKeys: input.upstreamKeysBySource?.[input.selectedSource ?? input.source],
      },
    } : {}),
    accepted: decision.accepted,
    reason: decision.reason,
    ...(decision.confidenceCap ? { confidenceCap: decision.confidenceCap } : {}),
    ...(decision.publicationReason ? { publicationReason: decision.publicationReason } : {}),
  };
}

export function validatePrimaryPriceCandidate(
  input: Omit<PublishablePriceInput, "mode">,
): PublishablePriceDecision {
  return validatePriceForPublication({ ...input, mode: "primary_authoritative" });
}

export function validateFallbackPriceCandidate(
  input: Omit<PublishablePriceInput, "mode">,
): PublishablePriceDecision {
  return validatePriceForPublication({ ...input, mode: "fallback_enrichment" });
}

/**
 * `candidatePrices` is a separate argument (not a field on `asset`) so callers
 * validating a full pipeline asset can pass it by reference instead of
 * shallow-copying every asset just to attach the candidate map.
 */
export function validatePublishedAssetPrice(input: {
  asset: {
    price?: number | null | undefined;
    priceSource?: string | null;
    priceSelectedSource?: string | null;
    priceObservedAt?: number | null;
    priceObservedAtMode?: PriceObservedAtMode | null;
    priceConfidence?: PriceConfidence | null;
    agreeSources?: string[];
    priceListFillDefault?: DefiLlamaListFillDefaultQuote | null;
    priceContractFillDefault?: DefiLlamaContractFillDefaultQuote | null;
  };
  candidatePrices?: Record<string, number>;
  observedAtBySource?: Record<string, number | null>;
  observedAtModeBySource?: Record<string, PriceObservedAtMode | null>;
  upstreamKeysBySource?: UpstreamKeysBySource;
  fiatPremiumEvidence?: FiatPremiumEvidence;
  contractFillDefault?: DefiLlamaContractFillDefaultQuote | null;
  validationContext: PriceValidationContext;
  validationReferences?: PriceValidationReferences;
  previousTrustedPrice?: TrustedPriceReference | null;
  openConfirmedDepeg?: OpenConfirmedDepegReference | null;
}): PublishablePriceDecision {
  return validatePriceForPublication({
    price: input.asset.price ?? 0,
    source: input.asset.priceSource,
    selectedSource: input.asset.priceSelectedSource,
    observedAt: input.asset.priceObservedAt,
    observedAtMode: input.asset.priceObservedAtMode,
    confidence: input.asset.priceConfidence ?? null,
    agreeSources: input.asset.agreeSources,
    candidatePrices: input.candidatePrices,
    observedAtBySource: input.observedAtBySource,
    observedAtModeBySource: input.observedAtModeBySource,
    upstreamKeysBySource: input.upstreamKeysBySource,
    fiatPremiumEvidence: input.fiatPremiumEvidence,
    mode: priceValidationModeForAsset(input.asset),
    validationContext: input.validationContext,
    validationReferences: input.validationReferences,
    previousTrustedPrice: input.previousTrustedPrice,
    listFillDefault: input.asset.priceListFillDefault ?? null,
    openConfirmedDepeg: input.openConfirmedDepeg,
    contractFillDefault: input.contractFillDefault ?? input.asset.priceContractFillDefault ?? null,
  });
}
