import { readDexPriceLineage } from "../../lib/dex-liquidity-price-lineage";
import type { FxRateState } from "../../lib/fx-rate-state";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { ChainlinkMarketQuote } from "../../lib/chainlink-market-feeds";
import { logWorkerEventArgs } from "../../lib/structured-log";
/**
 * Shared post-enrichment pipeline stages used by both the main DefiLlama
 * sync path and the CoinGecko supply fallback path.
 *
 * Extracted to eliminate code duplication (Q-002, Q-011, CC-001).
 */
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { pricesAgreeWithinBps } from "../../lib/price-divergence";
import { resolveStablecoinPriceGapReviews } from "../../lib/stablecoin-publication-coverage";
import { loadPriceCorroborationObservations, type PriceObservationEffectiveness } from "./price-corroboration-observations";
import { checkSingleSourcePrices } from "./single-source-price-checks";
import {
  COINGECKO_MICRO_VOLUME_OUTLIER_REASON,
  detectDefiLlamaContractFillDefaultPrices,
  isCoingeckoAggregatorSource,
  isReplaySafePriceSource,
} from "@shared/lib/pricing-source-policy";
import { assessReplayPrice } from "../../lib/peg-reference-admission/replay-price";
import { measureCoingeckoMicroVolumeDeviation } from "../../lib/coingecko-simple-price";
import { HIVE_MARKET_POLICY } from "../../lib/hive-market-price";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { WORKER_ACTIVE_META_BY_ID, WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  type AuthoritativeLivePriceOverrideStats,
  fetchAuthoritativeLivePriceOverrides,
} from "../../lib/authoritative-price-sources";
import {
  usesVaultRateLedger,
} from "../../lib/authoritative-price-sources/route-capabilities";
import { priceCacheObservationClock, type PriceCacheEntry, type PriceCacheWriteEntry } from "../../lib/price-cache";
import { detectDepegEvents } from "../detect-depegs";
import { confirmPendingDepegs } from "../confirm-pending-depegs";
import type {
  DepegHoldReason,
  DepegObservationCensus,
  DepegObservationUnavailableReason,
} from "../depeg-detection/types";
import {
  hasMissingPrice,
  type PrimaryPriceResult,
} from "./enrich-prices";
import type { PeggedAsset } from "./enrich-prices";
import {
  getFreshReferencePriceForContext,
  getReferencePriceForContext,
  type PriceValidationContext,
  type PriceValidationReferences,
} from "../../lib/price-validation";
import {
  resolveContractFillLineageGroup,
  type TrustedPriceReference,
  validateFallbackPriceCandidate,
  validatePublishedAssetPrice,
} from "../../lib/price-publish-policy";
import { pendingPriceChecks } from "../../lib/pegged-asset";
import type { InRunDepegEvidence } from "../pending-depeg-ondemand";
import type { OpenConfirmedDepegReference } from "../../lib/open-confirmed-depegs";
import type { NativePegQuoteSession } from "../../lib/native-peg-quotes";
import {
  assetPriceObservationClock,
  canRecoverUndatedListPrice,
  chainlinkNavAgeForAsset,
  clearPriceMetadata,
  hasExpiredLowVolumePrice,
  isContractRefreshSource,
  isRetiredQuote,
  validateAssetPricingSourceFreshness,
  withholdMarketPricesFromContractNavCoins,
} from "./price-metadata";
import type { CronResult } from "./payload-normalize";
import {
  applyAcceptedPriceCandidate,
  applyProtocolPriceOverrides,
  getFiatPremiumEvidenceForCurrentAsset,
  getPostEnrichmentCandidatePricesForCurrentAsset,
  matchesAppliedAuthoritativeOverride,
  recordProtocolPriceOverridePublicationRejection,
  settleNominalPriceReferences,
  type AppliedAuthoritativeOverride,
  type ProtocolPriceOverride,
} from "./pricing";
import type { PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import type { BinanceFetchSession } from "../../lib/cex-tickers";
import { abortResult, returnIfAborted } from "./runtime";

export interface PostEnrichmentInput {
  assets: PeggedAsset[];
  chainRpcs?: Map<string, ChainRpcConfig>;
  db: D1Database;
  syncStartSec: number;
  runDeadlineMs?: number;
  signal?: AbortSignal;
  fxFallbackRates?: Record<string, number>;
  validationReferences?: PriceValidationReferences;
  validationContexts: { get: (asset: PeggedAsset) => PriceValidationContext };
  primaryPriceResults?: Map<string, PrimaryPriceResult>;
  vetoedQuoteAssetIds?: InRunDepegEvidence["vetoedQuoteAssetIds"];
  preConsensusAmmQuotesByCoinId?: Parameters<typeof checkSingleSourcePrices>[0]["preConsensusAmmQuotesByCoinId"];
  chainlinkMarketQuotesByCoinId?: ReadonlyMap<string, ChainlinkMarketQuote>;
  previousTrustedPrices?: Map<string, TrustedPriceReference>;
  openConfirmedDepegs?: ReadonlyMap<string, OpenConfirmedDepegReference>;
  authoritativeOverrides: Map<string, ProtocolPriceOverride>;
  authoritativeOverrideStats: AuthoritativeLivePriceOverrideStats;
  /** The same replay snapshot used to establish trusted-price continuity. */
  priceCache: ReadonlyMap<string, PriceCacheEntry>;
  rejectedCgReasons?: ReadonlyMap<string, string>;
  hiveVetoPrice?: number | null;
}

export interface PriceValidationResult {
  priceObservationEffectiveness?: PriceObservationEffectiveness;
  singleSourceChecks?: Awaited<ReturnType<typeof checkSingleSourcePrices>>;
  rejectedCount: number;
  cachedFallbackCount: number;
  priceCacheEntries: PriceCacheWriteEntry[];
}

export interface AuthoritativeOverrideCounts {
  fetched: number;
  admitted: number;
  repaired: number;
  finalWinning: number;
}

export interface SharedPriceCompletionInput extends PostEnrichmentInput {
  previousMissingGenerationsById?: ReadonlyMap<string, number>;
  initialAuthoritativeOverrideFetchedCount?: number;
  initialAuthoritativeOverrideAdmittedCount?: number;
  appliedAuthoritativeOverrides?: ReadonlyMap<string, AppliedAuthoritativeOverride>;
  deferredNominalOverrides?: ReadonlyMap<string, AppliedAuthoritativeOverride>;
}

export interface SharedPriceCompletionResult extends PriceValidationResult {
  authoritativeOverrideCount: number;
  authoritativeOverrideCounts?: AuthoritativeOverrideCounts;
  authoritativeOverrideStats: AuthoritativeLivePriceOverrideStats;
}


export interface DepegPipelineResult {
  depegErrorCount: number;
  depegErrors: string[];
  depegHeldReason?: DepegHoldReason;
  /** Null when detection stopped before a census existed; the reason names why. */
  depegObservation: DepegObservationCensus | null;
  depegObservationUnavailableReason?: DepegObservationUnavailableReason;
  providerDiagnostics: PricingProviderAttemptDiagnostic[];
}


/**
 * Runs the shared post-enrichment price pipeline:
 *   1. Reject unreasonable prices (so bad prices don't persist in cache)
 *   2. Stage valid replay-safe prices for price_cache after canonical publication
 *   3. Apply cached fallback prices for assets still missing
 */
export async function runPostEnrichmentPricePipeline(
  input: PostEnrichmentInput,
  abortStagePrefix: string,
): Promise<PriceValidationResult | CronResult> {
  const {
    db,
    signal,
    validationReferences,
    validationContexts,
    previousTrustedPrices,
  } = input;

  // Staged observations can outlive a freeze or arrive for an absent archive.
  const frozenIds = new Set(WORKER_FROZEN_IDS);
  for (const asset of input.assets) {
    if (asset.frozen) frozenIds.add(asset.id);
  }
  const assets = input.assets.filter((asset) => !frozenIds.has(asset.id));
  withholdMarketPricesFromContractNavCoins(assets, Math.floor(Date.now() / 1000));

  // --- Reject unreasonable prices BEFORE caching ---
  let rejectedCount = 0;
  const publishedContractFillDefaults = detectDefiLlamaContractFillDefaultPrices(
    assets.flatMap((asset) =>
      typeof asset.price === "number" &&
      Number.isFinite(asset.price) &&
      asset.price > 0 &&
      splitCompositePriceSource(asset.priceSource ?? "").includes("defillama-contract")
        ? [{
            id: asset.id,
            price: asset.price,
            lineageGroup: resolveContractFillLineageGroup(asset.id),
            tokenKey: asset.address?.trim() || undefined,
          }]
        : [],
    ),
  );
  for (const asset of assets) {
    if (asset.price == null || typeof asset.price !== "number") continue;
    // Nominal par was validated when applied and carries no observation clock to age.
    if (asset.priceObservedAtMode === "nominal_reference") continue;

    const fiatPremiumEvidence = getFiatPremiumEvidenceForCurrentAsset(asset, input.primaryPriceResults);
    const candidatePrices = getPostEnrichmentCandidatePricesForCurrentAsset(asset, input.primaryPriceResults);
    const primary = candidatePrices && input.primaryPriceResults?.get(asset.id);
    const fallback = asset.priceConfidence === "fallback" && asset.priceSource;
    const decision = validatePublishedAssetPrice({
      asset,
      candidatePrices,
      upstreamKeysBySource: fallback
        ? { ...primary?.upstreamKeysBySource, [fallback]: asset.upstreamKeys ?? asset.pricePoolKeys }
        : primary?.upstreamKeysBySource,
      observedAtBySource: fallback
        ? { ...primary?.observedAtBySource, [fallback]: asset.priceObservedAt ?? null } : primary?.observedAtBySource,
      observedAtModeBySource: fallback
        ? { ...primary?.observedAtModeBySource, [fallback]: asset.priceObservedAtMode ?? null } : primary?.observedAtModeBySource,
      fiatPremiumEvidence,
      contractFillDefault:
        splitCompositePriceSource(asset.priceSource ?? "").includes("defillama-contract") &&
        publishedContractFillDefaults.has(asset.price)
          ? { value: asset.price }
          : null,
      validationContext: validationContexts.get(asset),
      validationReferences,
      previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
      openConfirmedDepeg: input.openConfirmedDepegs?.get(asset.id) ?? null,
    });
    if (!decision.accepted) {
      const authoritativeOverride = input.authoritativeOverrides.get(asset.id);
      const currentPrice = asset.price;
      if (
        authoritativeOverride &&
        asset.priceSource === authoritativeOverride.source &&
        typeof currentPrice === "number" &&
        Number.isFinite(currentPrice)
      ) {
        const tolerance = Math.max(1e-12, Math.abs(authoritativeOverride.price) * 1e-9);
        if (Math.abs(currentPrice - authoritativeOverride.price) <= tolerance) {
          recordProtocolPriceOverridePublicationRejection({
            asset,
            override: authoritativeOverride,
            authoritativeOverrideStats: input.authoritativeOverrideStats,
            syncStartSec: input.syncStartSec,
            reason: decision.reason,
          });
        }
      }
      logWorkerEventArgs("handler", "warn",
        `[sync-stablecoins] Rejected unreasonable price for ${asset.symbol} (id=${asset.id}): ` +
        `$${asset.price} (${decision.reason})`,
      );
      clearPriceMetadata(asset);
      rejectedCount++;
    } else if (decision.confidenceCap === "low") {
      asset.priceConfidence = "low";
      if (decision.publicationReason) asset.pricePublicationReason = decision.publicationReason;
    }
  }

  // --- Stage replay-safe assets with valid prices for post-publication price_cache commit ---
  const withValidPrices = assets.filter(
    (asset) =>
      asset.price != null &&
      typeof asset.price === "number" &&
      asset.price > 0 &&
      assetPriceObservationClock(asset) != null &&
      asset.priceConfidence !== "fallback" &&
      asset.priceConfidence !== "low" &&
      isReplaySafePriceSource(asset.priceSource),
  );
  const priceCacheEntries = withValidPrices.map((asset): PriceCacheWriteEntry => ({
    id: asset.id,
    price: asset.price! as number,
    source: asset.priceSource ?? null,
    confidence: asset.priceConfidence ?? null,
    observedAt: assetPriceObservationClock(asset),
    observedAtMode: asset.priceObservedAtMode ?? null,
    syncedAt: asset.priceSyncedAt ?? input.syncStartSec,
    agreeSources: asset.agreeSources ?? [],
    consensusSources: asset.consensusSources ?? [],
  }));

  const now = Math.floor(Date.now() / 1000);
  for (const asset of assets) {
    if (!hasMissingPrice(asset) && hasExpiredLowVolumePrice(asset, now)) {
      clearPriceMetadata(asset);
    }
  }
  const stillMissing = assets.filter(hasMissingPrice);
  let cachedFallbackCount = 0;
  const priceCacheReadAbort = returnIfAborted(signal, `${abortStagePrefix}read-price-cache`);
  if (priceCacheReadAbort) return priceCacheReadAbort;
  const { byId: staged, summary: priceObservationEffectiveness, jupiterChecks } =
    await loadPriceCorroborationObservations(db, now, signal);
  const postReadNow = Math.floor(Date.now() / 1000);
  for (const [id, observations] of staged) {
    if (frozenIds.has(id)) {
      priceObservationEffectiveness.publication.policyRejected += observations.length;
      staged.delete(id);
      continue;
    }
    const admitted = observations.filter((row) => !isRetiredQuote(id, row.source, postReadNow, row.chain));
    priceObservationEffectiveness.publication.policyRejected += observations.length - admitted.length;
    staged.set(id, admitted);
  }
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const pending = stillMissing.map((asset) => ({ asset, candidates: staged.get(asset.id) ?? [] }));
  const reviewedGaps = resolveStablecoinPriceGapReviews([...WORKER_ACTIVE_META_BY_ID.keys()], now).deferredById;
  for (const [id, observations] of staged) {
    const asset = assetsById.get(id);
    if (!asset) priceObservationEffectiveness.publication.assetAbsent += observations.length;
    else if (!hasMissingPrice(asset)) {
      // Both labels use the same transport. Only the newest contract quote can replace an undated list mark.
      const contract = canRecoverUndatedListPrice(asset) && !reviewedGaps.has(id)
        ? observations.find((row) => isContractRefreshSource(row.source))
        : undefined;
      if (contract) pending.push({ asset, candidates: [contract] });
      // A V3 recovery quote can also carry a separate, mint-verified
      // comparison receipt. Only the latter is eligible on an incumbent.
      const check = jupiterChecks?.get(id);
      const compared = check && observations.some(row => row.source === "jupiter" &&
        row.price === check.price && row.observedAt === check.observedAt);
      priceObservationEffectiveness.publication.alreadyPriced += observations.length - Number(!!contract) - Number(!!compared);
    }
  }
  if (pending.length > 0) {
    const isWithheldByPrimaryQualityGate = (
      asset: PeggedAsset,
      source: string | null | undefined,
      price: number,
    ): boolean => {
      if (!isCoingeckoAggregatorSource(source)) return false;
      if (asset.id === "hbd-hive" && input.hiveVetoPrice != null &&
        !pricesAgreeWithinBps(price, input.hiveVetoPrice, HIVE_MARKET_POLICY.cgDivergenceVetoMaxBps)) return true;
      // This run's CoinGecko read already measured volume below the floor; an
      // older staged CoinGecko quote for the same coin inherits that verdict.
      if (input.rejectedCgReasons?.get(asset.id) === COINGECKO_MICRO_VOLUME_OUTLIER_REASON) {
        return measureCoingeckoMicroVolumeDeviation({
          price,
          context: validationContexts.get(asset),
          references: validationReferences,
        }) !== null;
      }
      return false;
    };
    const rejectedVaultRateIds = new Set<string>(input.authoritativeOverrideStats?.rejectedVaultRateIds ?? []);
    for (const attempt of input.authoritativeOverrideStats?.assetAttempts ?? []) {
      if (attempt.rejectionClass === "vault-rate-rejected") rejectedVaultRateIds.add(attempt.assetId);
    }
    const cachedQuoteForFillDefaults = (assetId: string, replayNow: number): PriceCacheEntry | undefined => {
      if (rejectedVaultRateIds.has(assetId) ||
        (input.authoritativeOverrideStats?.vaultRateLedgerReason && usesVaultRateLedger(assetId))) return undefined;
      const cached = input.priceCache.get(assetId);
      if (!cached) return undefined;
      const retired = isRetiredQuote(assetId, cached.source, replayNow) || hasExpiredLowVolumePrice({
        id: assetId,
        priceSource: cached.source ?? undefined,
        agreeSources: cached.agreeSources,
        consensusSources: cached.consensusSources,
      }, replayNow);
      if (retired) return undefined;
      if (assessReplayPrice(assetId, cached, replayNow, { consumer: "publication", retired: false }) === "nav-evidence") {
        return undefined;
      }
      return cached;
    };
    const replayableQuote = (assetId: string): PriceCacheEntry | undefined => {
      const replayNow = Math.floor(Date.now() / 1000);
      const cached = cachedQuoteForFillDefaults(assetId, replayNow);
      if (!cached) return undefined;
      const chainlinkNavFresh = cached.source === "chainlink-nav"
        && WORKER_ACTIVE_META_BY_ID.get(assetId)?.flags.pegCurrency === "USD"
        && chainlinkNavAgeForAsset(assetId) !== undefined
        ? validateAssetPricingSourceFreshness(assetId, {
          source: "chainlink-nav",
          observedAt: priceCacheObservationClock(cached),
          observedAtMode: cached.observedAtMode,
          nowSec: replayNow,
          requireObservedAt: true,
        }).accepted
        : undefined;
      return assessReplayPrice(assetId, cached, replayNow, {
        consumer: "publication",
        retired: false,
        chainlinkNavFresh,
      }) === null
        ? cached
        : undefined;
    };
    const contractQuoteRows: { id: string; price: number; lineageGroup: string; tokenKey?: string }[] = [];
    // Mirrors reveal placeholders for list recovery without changing admission of missing prices.
    const mirrorQuoteRows: typeof contractQuoteRows = [];
    for (const [id, observations] of staged) {
      for (const observation of observations) {
        if (!isContractRefreshSource(observation.source)) continue;
        (observation.source === "defillama-contract" ? contractQuoteRows : mirrorQuoteRows).push({
          id,
          price: observation.price,
          lineageGroup: resolveContractFillLineageGroup(id),
          tokenKey: observation.chain && observation.target ? `${observation.chain}:${observation.target}` : undefined,
        });
      }
    }
    for (const asset of assets) {
      const sources = splitCompositePriceSource(asset.priceSource ?? "");
      if (
        typeof asset.price === "number" &&
        Number.isFinite(asset.price) &&
        asset.price > 0 &&
        sources.some(isContractRefreshSource)
      ) {
        (sources.includes("defillama-contract") ? contractQuoteRows : mirrorQuoteRows).push({
          id: asset.id,
          price: asset.price,
          lineageGroup: resolveContractFillLineageGroup(asset.id),
          tokenKey: asset.address?.trim() || undefined,
        });
      }
    }
    const fillDefaultNow = Math.floor(Date.now() / 1000);
    for (const asset of stillMissing) {
      const cached = cachedQuoteForFillDefaults(asset.id, fillDefaultNow);
      if (cached?.source && isContractRefreshSource(cached.source) && typeof cached.price === "number" && cached.price > 0) {
        (cached.source === "defillama-contract" ? contractQuoteRows : mirrorQuoteRows).push({
          id: asset.id,
          price: cached.price,
          lineageGroup: resolveContractFillLineageGroup(asset.id),
          tokenKey: asset.address?.trim() || undefined,
        });
      }
    }
    const stagedContractFillDefaults = detectDefiLlamaContractFillDefaultPrices(contractQuoteRows);
    const listRecoveryFillDefaults = mirrorQuoteRows.length
      ? detectDefiLlamaContractFillDefaultPrices([...contractQuoteRows, ...mirrorQuoteRows])
      : stagedContractFillDefaults;

    for (const { asset, candidates: stagedCandidates } of pending) {
      // A vetoed quote cannot corroborate a different source, even if that source sorts first.
      const candidates = stagedCandidates.filter(({ source, price }) => !isWithheldByPrimaryQualityGate(asset, source, price));
      priceObservationEffectiveness.publication.policyRejected += stagedCandidates.length - candidates.length;
      const replacingList = !hasMissingPrice(asset);
      // The list can veto a conflict, never corroborate its own provider family.
      const primaryPriceResult = replacingList ? undefined : input.primaryPriceResults?.get(asset.id);
      const openConfirmedDepeg = input.openConfirmedDepegs?.get(asset.id) ?? null;
      const primaryPrices = Object.fromEntries(Object.entries(primaryPriceResult?.allPrices ?? {})
        .filter(([source, price]) => !isWithheldByPrimaryQualityGate(asset, source, price)));
      const datedCandidates = candidates.filter((candidate) => !candidate.recentActivity);
      for (const [candidateIndex, candidate] of candidates.entries()) {
        const validationContext = validationContexts.get(asset);
        if (replacingList && (
          candidate.observedAt == null || candidate.observedAtMode !== "upstream" ||
          now - candidate.observedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC ||
          !pricesAgreeWithinBps(asset.price!, candidate.price, DIVERGENCE_THRESHOLD_BPS) ||
          // The shared placeholder checks exempt the CoinGecko family, which a mirror label carries.
          listRecoveryFillDefaults.has(candidate.price) || candidate.price === asset.priceListFillDefault?.value ||
          candidate.price === getReferencePriceForContext(validationContext, validationReferences) ||
          ((validationContext.pegClass === "fiat_fx" || validationContext.pegClass === "commodity") &&
            getFreshReferencePriceForContext(validationContext, validationReferences, now) == null)
        )) {
          priceObservationEffectiveness.publication.policyRejected++;
          continue;
        }
        const agreeSources = [...new Set([candidate.source, ...datedCandidates
          .filter((other) => pricesAgreeWithinBps(candidate.price, other.price, DIVERGENCE_THRESHOLD_BPS))
          .map((other) => other.source)])];
        // Replace a source's price, lineage and clock together. An unproven
        // staged quote cannot inherit the primary candidate's pool identities.
        const candidatePrices = { ...primaryPrices };
        const upstreamKeysBySource = { ...primaryPriceResult?.upstreamKeysBySource };
        const observedAtBySource = { ...primaryPriceResult?.observedAtBySource };
        const observedAtModeBySource = { ...primaryPriceResult?.observedAtModeBySource };
        for (const row of candidate.recentActivity ? [...datedCandidates, candidate] : datedCandidates) {
          const lineage = readDexPriceLineage(row);
          candidatePrices[row.source] = row.price;
          upstreamKeysBySource[row.source] = lineage.upstreamKeys ?? lineage.pricePoolKeys;
          observedAtBySource[row.source] = row.observedAt;
          observedAtModeBySource[row.source] = row.observedAtMode;
        }
        const decision = validateFallbackPriceCandidate({
          price: candidate.price,
          source: candidate.source,
          confidence: "fallback",
          agreeSources,
          candidatePrices,
          upstreamKeysBySource,
          observedAtBySource,
          observedAtModeBySource,
          validationContext,
          validationReferences,
          previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
          listFillDefault: asset.priceListFillDefault ?? null,
          openConfirmedDepeg,
          contractFillDefault:
            candidate.source === "defillama-contract" && stagedContractFillDefaults.has(candidate.price)
              ? { value: candidate.price }
              : null,
        });
        if (!decision.accepted) {
          priceObservationEffectiveness.publication.policyRejected++;
          continue;
        }
        priceObservationEffectiveness.publication.selected++;
        priceObservationEffectiveness.publication.notNeededAfterSelection += candidates.length - candidateIndex - 1;
        applyAcceptedPriceCandidate({
          asset,
          price: candidate.price,
          source: candidate.source,
          confidence: decision.confidenceCap ?? "fallback",
          observedAt: candidate.observedAt,
          observedAtMode: candidate.observedAtMode,
          consensusSources: decision.publicationReason && primaryPriceResult?.allPrices
            ? [...new Set([...candidates.map((row) => row.source), ...Object.keys(primaryPrices)])]
            : candidates.map((row) => row.source),
          agreeSources,
          sourceConfidenceProfile: null,
          syncedAt: candidate.recentActivity?.collectedAt ?? input.syncStartSec,
          pricePublicationReason: decision.publicationReason,
        });
        const lineage = readDexPriceLineage(candidate);
        if (lineage.upstreamKeys?.length) asset.upstreamKeys = [...lineage.upstreamKeys];
        if (lineage.pricePoolKeys?.length) asset.pricePoolKeys = [...lineage.pricePoolKeys];
        cachedFallbackCount++;
        break;
      }
      if (!hasMissingPrice(asset)) continue;
      const cached = replayableQuote(asset.id);
      if (!cached) continue;
      // A cached blend has no per-leg prices. Its median cannot clear a veto on a contributing quote.
      const contributors = new Set([
        ...splitCompositePriceSource(cached.source ?? ""),
        ...(cached.agreeSources?.length ? cached.agreeSources : cached.consensusSources ?? []),
      ]);
      if (contributors.size > 1 && [...contributors].some((source) => isCoingeckoAggregatorSource(source)) &&
        (input.rejectedCgReasons?.has(asset.id) || isWithheldByPrimaryQualityGate(asset, "coingecko", cached.price))) continue;
      if (isWithheldByPrimaryQualityGate(asset, cached.source, cached.price)) continue;
      const observedAt = priceCacheObservationClock(cached);
      const cachedAgreeSources =
        cached.agreeSources && cached.agreeSources.length > 0
          ? cached.agreeSources
          : cached.consensusSources && cached.consensusSources.length > 0
            ? cached.consensusSources
            : cached.source
              ? splitCompositePriceSource(cached.source)
              : [];
      const decision = validateFallbackPriceCandidate({
        price: cached.price,
        source: cached.source ?? "cached",
        confidence: cached.confidence ?? "fallback",
        agreeSources: cachedAgreeSources,
        validationContext: validationContexts.get(asset),
        validationReferences,
        previousTrustedPrice: previousTrustedPrices?.get(asset.id) ?? null,
        listFillDefault: asset.priceListFillDefault ?? null,
        contractFillDefault:
          cached.source === "defillama-contract" && stagedContractFillDefaults.has(cached.price)
            ? { value: cached.price }
            : null,
      });
      if (!decision.accepted) continue;

      applyAcceptedPriceCandidate({
        asset,
        price: cached.price,
        source: "cached",
        confidence: "fallback",
        observedAt,
        observedAtMode: cached.observedAtMode ?? null,
        consensusSources: cached.consensusSources,
        agreeSources: cached.agreeSources,
        syncedAt: cached.syncedAt ?? cached.updatedAt,
      });
      cachedFallbackCount++;
    }
  }

  const singleSourceChecks = input.primaryPriceResults?.size ? await checkSingleSourcePrices({
    db, chainRpcs: input.chainRpcs, assetsById, primary: input.primaryPriceResults, reviewedGaps, jupiterChecks, signal,
    vetoedQuoteAssetIds: input.vetoedQuoteAssetIds,
    preConsensusAmmQuotesByCoinId: input.preConsensusAmmQuotesByCoinId,
    chainlinkMarketQuotesByCoinId: input.chainlinkMarketQuotesByCoinId,
    syncStartSec: input.syncStartSec, runDeadlineMs: input.runDeadlineMs,
    contexts: validationContexts, references: validationReferences,
  }) : undefined;
  const finalNow = Math.floor(Date.now() / 1000);
  for (const asset of assets) {
    if (!hasMissingPrice(asset) && hasExpiredLowVolumePrice(asset, finalNow)) {
      clearPriceMetadata(asset);
    }
  }
  return {
    priceObservationEffectiveness, singleSourceChecks,
    rejectedCount,
    cachedFallbackCount,
    priceCacheEntries,
  };
}

function countWinningAuthoritativeOverrides(
  assets: readonly PeggedAsset[],
  appliedOverrides: ReadonlyMap<string, AppliedAuthoritativeOverride>,
): number {
  let winning = 0;
  for (const asset of assets) {
    if (asset.frozen || WORKER_FROZEN_IDS.has(asset.id)) continue;
    const applied = appliedOverrides.get(asset.id);
    if (!applied) continue;
    if (matchesAppliedAuthoritativeOverride(asset, applied)) {
      winning++;
    }
  }
  return winning;
}

export async function runSharedPriceCompletion(
  input: SharedPriceCompletionInput,
  abortStagePrefix: string,
): Promise<SharedPriceCompletionResult | CronResult> {
  const authoritativeOverrideStats = input.authoritativeOverrideStats;
  const authoritativeOverrides = new Map(input.authoritativeOverrides);
  const appliedOverrides = new Map<string, AppliedAuthoritativeOverride>(
    input.appliedAuthoritativeOverrides
      ?? ((input.initialAuthoritativeOverrideAdmittedCount ?? 0) > 0
        ? [...input.authoritativeOverrides.entries()].map(([assetId, override]) => [
            assetId,
            {
              price: override.price,
              source: override.source,
              observedAt: override.observedAtMode === "nominal_reference"
                ? null
                : (override.observedAt ?? input.syncStartSec),
              observedAtMode: override.observedAtMode ?? "local_fetch",
            },
          ])
        : []),
  );
  const pass1AppliedOverrides = new Map(appliedOverrides);
  const deferredNominals = new Map<string, AppliedAuthoritativeOverride>(
    input.deferredNominalOverrides ?? [],
  );
  const postFallbackLocalOverrides = await fetchAuthoritativeLivePriceOverrides(
    input.assets,
    input.signal,
    input.validationReferences,
    {
      db: input.db,
      stats: authoritativeOverrideStats,
      chainRpcs: input.chainRpcs,
      localRepairOnly: true,
      previousMissingGenerationsById: input.previousMissingGenerationsById,
    },
  );
  const pass2AppliedOverrides = new Map<string, AppliedAuthoritativeOverride>();
  const repaired = applyProtocolPriceOverrides({
    assets: input.assets,
    overrides: postFallbackLocalOverrides,
    previousTrustedPrices: input.previousTrustedPrices,
    validationContexts: input.validationContexts,
    validationReferences: input.validationReferences,
    syncStartSec: input.syncStartSec,
    authoritativeOverrideStats,
    preserveExistingNominalReferences: true,
    appliedOverrides: pass2AppliedOverrides,
    deferredNominalOverrides: deferredNominals,
    previousAppliedOverrides: pass1AppliedOverrides,
  });
  for (const [assetId, applied] of pass2AppliedOverrides) {
    appliedOverrides.set(assetId, applied);
    const override = postFallbackLocalOverrides.get(assetId);
    if (override) authoritativeOverrides.set(assetId, override);
  }

  const activeAuthoritativeOverrides = new Map<string, ProtocolPriceOverride>();
  for (const assetId of appliedOverrides.keys()) {
    const override = authoritativeOverrides.get(assetId);
    if (override) activeAuthoritativeOverrides.set(assetId, override);
  }

  const priceResult = await runPostEnrichmentPricePipeline({
    ...input,
    authoritativeOverrides: activeAuthoritativeOverrides,
    authoritativeOverrideStats,
  }, abortStagePrefix);
  if (isAbortResult(priceResult)) return priceResult;
  settleNominalPriceReferences(input.assets, input.syncStartSec, input.validationReferences, {
    appliedOverrides,
    deferredNominalOverrides: deferredNominals,
  });

  const finalWinning = countWinningAuthoritativeOverrides(input.assets, appliedOverrides);
  const authoritativeOverrideCounts: AuthoritativeOverrideCounts = {
    fetched: input.initialAuthoritativeOverrideFetchedCount ?? input.authoritativeOverrides.size,
    admitted: input.initialAuthoritativeOverrideAdmittedCount ?? 0,
    repaired,
    finalWinning,
  };

  return {
    authoritativeOverrideCount: finalWinning,
    authoritativeOverrideCounts,
    authoritativeOverrideStats,
    ...priceResult,
  };
}


/**
 * Runs depeg detection and pending depeg confirmation. Errors are caught
 * and counted rather than propagated — the sync pipeline should not fail
 * because depeg detection failed.
 */
export async function runDepegPipeline(
  db: D1Database,
  assets: PeggedAsset[],
  fxFallbackRates: Record<string, number> | undefined,
  signal: AbortSignal | undefined,
  coingeckoApiKey: string | null | undefined,
  abortStagePrefix: string,
  logContext: string,
  binanceSession?: BinanceFetchSession,
  nativePegSession?: NativePegQuoteSession,
  detectionFxState?: FxRateState | null,
  inRunEvidence?: Omit<InRunDepegEvidence, "pendingPriceChecks">,
): Promise<DepegPipelineResult | CronResult> {
  let depegErrorCount = 0;
  const depegErrors: string[] = [];
  let depegHeldReason: DepegHoldReason | undefined;
  let depegObservation: DepegObservationCensus | null = null;
  let depegObservationUnavailableReason: DepegObservationUnavailableReason | undefined;
  const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];

  try {
    const depegAbort = returnIfAborted(signal, `${abortStagePrefix}depeg-detection`);
    if (depegAbort) return depegAbort;
    const detection = await detectDepegEvents(
      db,
      assets,
      fxFallbackRates,
      signal,
      coingeckoApiKey,
      nativePegSession,
      detectionFxState,
      inRunEvidence?.withheldSevereQuotes,
      inRunEvidence?.primaryPriceResults,
    );
    if (detection.status === "held") {
      depegHeldReason = detection.reason;
      if (detection.census == null) depegObservationUnavailableReason = detection.reason;
    }
    depegObservation = detection.census;
  } catch (err) {
    if (signal?.aborted) return abortResult(signal, `${abortStagePrefix}depeg-detection`);
    logWorkerEventArgs("handler", "error", `[sync-stablecoins] Depeg detection failed${logContext}:`, err);
    depegErrorCount++;
    depegErrors.push(`detection: ${String(err).slice(0, 200)}`);
    depegObservationUnavailableReason = "depeg-detection-error";
  }

  try {
    const confirmAbort = returnIfAborted(signal, `${abortStagePrefix}depeg-confirmation`);
    if (confirmAbort) return confirmAbort;
    let confirmEvidence: InRunDepegEvidence | undefined;
    if (inRunEvidence || assets.some((asset) => pendingPriceChecks in asset)) {
      const checksById = new Map<string, NonNullable<PeggedAsset[typeof pendingPriceChecks]>>();
      for (const asset of assets) {
        const receipt = asset[pendingPriceChecks];
        if (receipt) checksById.set(asset.id, receipt);
      }
      confirmEvidence = {
        ...(inRunEvidence?.vetoedQuoteAssetIds && { vetoedQuoteAssetIds: inRunEvidence.vetoedQuoteAssetIds }),
        ...(inRunEvidence?.primaryPriceResults ? { primaryPriceResults: inRunEvidence.primaryPriceResults } : {}),
        ...(checksById.size > 0 ? { pendingPriceChecks: checksById } : {}),
        ...(inRunEvidence?.chainRpcs ? { chainRpcs: inRunEvidence.chainRpcs } : {}),
        ...(inRunEvidence?.withheldSevereQuotes ? { withheldSevereQuotes: inRunEvidence.withheldSevereQuotes } : {}),
      };
    }
    const confirmation = await confirmPendingDepegs(
      db,
      assets,
      fxFallbackRates,
      signal,
      coingeckoApiKey,
      binanceSession,
      nativePegSession,
      detectionFxState,
      confirmEvidence,
    );
    if (confirmation.status === "held") depegHeldReason = confirmation.reason;
    if (confirmation?.providerDiagnostics?.length) {
      providerDiagnostics.push(...confirmation.providerDiagnostics);
    }
  } catch (err) {
    if (signal?.aborted) return abortResult(signal, `${abortStagePrefix}depeg-confirmation`);
    logWorkerEventArgs("handler", "error", `[sync-stablecoins] Pending depeg confirmation failed${logContext}:`, err);
    depegErrorCount++;
    depegErrors.push(`confirmation: ${String(err).slice(0, 200)}`);
  }

  return {
    depegErrorCount,
    depegErrors,
    providerDiagnostics,
    ...(depegHeldReason ? { depegHeldReason } : {}),
    depegObservation,
    ...(depegObservationUnavailableReason ? { depegObservationUnavailableReason } : {}),
  };
}

/** Type guard: true when the pipeline returned the abort sentinel CronResult. */
export function isAbortResult(result: unknown): result is CronResult {
  return (
    typeof result === "object" &&
    result !== null &&
    "aborted" in result &&
    (result as { aborted?: unknown }).aborted === true
  );
}
