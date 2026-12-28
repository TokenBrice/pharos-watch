import { createCronResult, type CronMetadataRecord } from "../../lib/cron-result";
import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import { ChainPartitionProvenanceSchema, decodePublishedPegType, StablecoinListResponseSchema, SupplyChainGuardProvenanceSchema, SupplyObservedAtKindSchema } from "@shared/types/supply";
import { canCarryPriceChecks, PriceChecksSchema, PriceDerivationSchema, PricePublicationReasonSchema } from "@shared/types/price";
import type { PriceSourceHealth } from "@shared/types/status";
import { WORKER_ACTIVE_META_BY_ID, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import { CHAIN_META } from "@shared/types/chain-identity";
import { REFERENCE_INTRADAY_BUDGET_SEC } from "@shared/lib/reference-admission";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { CURATED_AGGREGATE_ESCROW_RESIDUALS, getOnchainSupplyHoldReason, getStrictCanonicalNativePegBucket, hasReconciledStrictNativeSupplyPacket, isAdmittedCanonicalNativeSupplySource, isKinesisWrapperSupplyId, isOnchainSupplyPartitionExcluded, isPinnedNativeSharesWorkflow, prefersOnChainSupplyMcap, requiresOriginalSupplyObservedAt, selectCuratedAggregateOnchainSupplyProbeContracts, selectSupplementalOnchainSupplyProbeContract, SFRAX_STOCK_PERIMETER, shareRateQuoteChain, isSfraxStockContractRoster } from "@shared/lib/onchain-supply-probe";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { deriveSfraxStockPerimeter } from "@shared/lib/sfrax-supply";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { chainSupplyReconciles } from "@shared/lib/chains/circulating";
import { SFRAX_STOCK_MAX_AGE_SEC } from "@shared/types/sfrax-supply";
import {
  getCirculatingRawOrNull,
  projectUsdMarketCapBaselineBuckets,
  SUPPLEMENTAL_RESTORE_MAX_AGE_SEC,
  SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC,
} from "@shared/lib/supply";
import { setCacheIfNewer, getCache } from "../../lib/db-cache";
import { parseJsonObject } from "../../lib/json-parse";
import { getPriceCache, type PriceCacheEntry } from "../../lib/price-cache";
import { hasAuthoritativePriceRoute } from "../../lib/authoritative-price-sources";
import { isContractNavOnlyPrice, isContractNavSource } from "../../lib/authoritative-price-sources/lorenzo-nav";
import { isDefiLlamaContractQuoteExcluded } from "../../lib/defillama-contract-quote-exclusions";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { CronResult } from "../../lib/cron-logger";
import { isCommodityPeg } from "@shared/lib/filter-tags";
import type { BackingType, PegCurrency } from "@shared/types/core";
import { pendingPriceChecks, readNativeChainPartition, type PeggedAsset } from "../../lib/pegged-asset";
import { reviewedGapFillDecision } from "./supply-gap-reviewed-pairs";
import { projectFxReferenceEvidence, type PriceValidationReferences } from "../../lib/price-validation";
import type { FxReferenceEvidenceMap } from "@shared/types/fx-reference";
import { type FxRateState, loadFxRateState, getFxReferenceTypeFromState } from "../../lib/fx-rate-state";
import { validateCompositePricingSourceFreshness, validatePricingSourceFreshness, type ValidatePricingSourceFreshnessInput } from "../../lib/pricing-source-freshness";
import { chainlinkNavMaxOracleAgeSec } from "../../lib/chainlink-nav-freshness";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";

const INVALID_STABLECOINS_CACHE_KEY = "stablecoins:invalid-last";
const VALIDATION_ISSUES_MAX_CHARS = 400;
const MISSING_PRICE_SOURCE = "missing";
const CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID = new Map(
  WORKER_ACTIVE_STABLECOINS.flatMap((meta) => {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    if (selected === null) return [];
    return [[
      meta.id,
      [...new Set(selected.map(({ contract }) => CHAIN_META[contract.chain]?.name ?? contract.chain))].sort(),
    ] as const];
  }),
);
const SEVERE_STALENESS_REPRESENTATIVE_COMPARED = 50;
const SEVERE_STALENESS_REPRESENTATIVE_COVERAGE = 0.5;

/**
 * Severe price staleness blocks publication when nearly every compared price is
 * identical to the previous cache. The ratio alone is meaningless on a tiny
 * overlap, so the block also needs a representative comparison: fifty compared
 * rows stand on their own, and below that the overlap must still cover at least
 * half of the current payload. Without the coverage floor a payload that
 * collapsed to a handful of assets would fail open and publish frozen prices.
 */
export const SEVERE_PRICE_STALENESS_RATIO = 0.98;

export function isSevereStalenessOverlapRepresentative(compared: number, currentAssetCount: number): boolean {
  if (compared >= SEVERE_STALENESS_REPRESENTATIVE_COMPARED) return true;
  return compared > 0 && compared >= Math.ceil(currentAssetCount * SEVERE_STALENESS_REPRESENTATIVE_COVERAGE);
}

export type StablecoinsPayload = {
  peggedAssets: PeggedAsset[];
  fxFallbackRates?: Record<string, number>;
};

export type SyncCacheWriteMode = "published" | "skipped-newer" | "blocked-invalid-payload" | "no-write";

interface SyncCapabilities {
  stablecoinsCache: boolean;
  depegPipeline: boolean;
}

function parseStablecoinsCachePayload(value: string): StablecoinsPayload | null {
  const parsed = parseJsonObject(value);
  if (!parsed || !Array.isArray(parsed.peggedAssets)) return null;
  return {
    peggedAssets: parsed.peggedAssets as PeggedAsset[],
    fxFallbackRates: parsed.fxFallbackRates as Record<string, number> | undefined,
  };
}

function resolveGeckoId(asset: PeggedAsset): string | undefined {
  if (typeof asset.geckoId === "string" && asset.geckoId.length > 0) {
    return asset.geckoId;
  }
  const snakeCase = asset["gecko_id"];
  if (typeof snakeCase === "string" && snakeCase.length > 0) {
    return snakeCase;
  }
  return undefined;
}

function toPegBuckets(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      out[key] = raw;
    }
  }
  return out;
}

function normalizeOptionalTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * B2 supply evidence contract. `supplyRestored` is provenance: this run's reads
 * did not produce the value. `supplyObservedAt` is the evidence clock: when the
 * read that did produce the value observed it. Only the clock ages evidence, so
 * a carried value keeps its original clock and is never re-dated to the run
 * that republished it. When the original clock is unknown the value is not a
 * publishable supply observation (R1/R2): a consumer with no clock ages the row
 * from the payload and would read a stale carry as a current one.
 */
export function supplyObservationClock(asset: Pick<PeggedAsset, "supplyObservedAt">): number | null {
  return normalizeOptionalTimestamp(asset.supplyObservedAt);
}

/** Same refusal applies to fresh, provider and restored rows at final publication. */
export function reviewedOnchainSupplyHoldFields(asset: Pick<PeggedAsset,
  "id" | "supplySource" | "supplyObservedAt" | "supplyRestored" | "supplyUnavailableReason" | "supplyPerimeter" | "circulating" | "chainCirculating" | "chainPartition" | "nativeChainPartition"
>, runStartedAt?: number): Pick<PeggedAsset,
  "supplySource" | "supplyUnavailableReason" | "supplyObservedAt" | "supplyObservedAtKind" | "supplyRestored" | "supplyRestoreMode" | "supplyGapFill" | "supplyChainGuard"
  | "circulating" | "circulatingPrevDay" | "circulatingPrevWeek" | "circulatingPrevMonth" | "chainCirculating" | "chains" | "supplyPerimeter" | "chainPartition" | "nativeChainPartition"
  | "circulatingNative" | "valuationPriceUsd" | "valuationObservedAtSec" | "supplyChangeBaselines"
> | null {
  const assetId = String(asset.id);
  const reason = getOnchainSupplyHoldReason(assetId);
  if (!reason && !((prefersOnChainSupplyMcap(asset) || isPinnedNativeSharesWorkflow(asset)) && asset.supplySource === "onchain-supply-withheld")) return null;
  const meta = WORKER_ACTIVE_META_BY_ID.get(assetId);
  if (meta && runStartedAt != null && asset.supplyPerimeter && !asset.supplyRestored && !asset.supplyUnavailableReason
    && asset.supplySource === "onchain-circulating-supply" && isSfraxStockContractRoster(meta)) {
    const derived = deriveSfraxStockPerimeter(asset.supplyPerimeter);
    const now = Math.floor(Date.now() / 1000);
    if (derived && derived.observation.readStartedAt >= runStartedAt && derived.observation.readCompletedAt <= now
      && now - derived.observedAt <= SFRAX_STOCK_MAX_AGE_SEC && asset.supplyObservedAt === derived.observedAt
      && Object.keys(asset.circulating ?? {}).length === 1 && asset.circulating?.peggedUSD === derived.mcap
      && Object.keys(asset.chainCirculating ?? {}).length === SFRAX_STOCK_PERIMETER.contracts.length
      && Object.entries(derived.chainCirculating).every(([label, row]) => {
        const actual = asset.chainCirculating?.[label];
        return actual?.chainId === row.chainId && actual.current === row.current;
      })) return null;
  }
  const chainCirculating = Object.fromEntries((meta?.contracts ?? []).map(({ chain }) => [
    CHAIN_META[chain]?.name ?? chain, { chainId: chain, current: null },
  ]));
  return {
    supplySource: "onchain-supply-withheld",
    supplyUnavailableReason: reason ?? undefined,
    supplyObservedAt: undefined,
    supplyObservedAtKind: undefined,
    supplyRestored: undefined,
    supplyRestoreMode: undefined,
    supplyGapFill: undefined,
    supplyChainGuard: undefined,
    supplyPerimeter: undefined,
    chainPartition: undefined,
    nativeChainPartition: undefined,
    circulatingNative: undefined,
    valuationPriceUsd: undefined,
    valuationObservedAtSec: undefined,
    supplyChangeBaselines: undefined,
    circulating: {},
    circulatingPrevDay: null,
    circulatingPrevWeek: null,
    circulatingPrevMonth: null,
    chainCirculating,
    chains: Object.keys(chainCirculating),
  };
}

export function assetPriceObservationClock(asset: PeggedAsset): number | null {
  const source = asset.priceSource ?? "defillama";
  if ((source === "defillama" || source === "defillama-list" || source === "dexscreener-exact") &&
      asset.priceObservedAtMode !== "upstream") return null;
  // Older payloads may only contain priceUpdatedAt. A present null is explicit.
  return asset.priceObservedAt === undefined ? asset.priceUpdatedAt ?? null : asset.priceObservedAt;
}

// DefiLlama transports both, but a re-export keeps CoinGecko's family and TTL.
export function isContractRefreshSource(source: string): boolean {
  return source === "defillama-contract" || source === "coingecko-mirror";
}

/** Only a standalone, undated list mark can yield to a staged contract quote. */
export function canRecoverUndatedListPrice(asset: PeggedAsset): boolean {
  return (asset.priceSource === "defillama" || asset.priceSource === "defillama-list") &&
    asset.supplySource !== "coingecko-fallback" &&
    asset.priceConfidence === "single-source" &&
    asset.priceObservedAtMode !== "nominal_reference" &&
    assetPriceObservationClock(asset) == null &&
    typeof asset.price === "number" && Number.isFinite(asset.price) && asset.price > 0 &&
    WORKER_ACTIVE_META_BY_ID.has(asset.id) && !isDefiLlamaContractQuoteExcluded(asset.id);
}

export function chainlinkNavAgeForAsset(assetId: string): number | undefined {
  const config = WORKER_ACTIVE_META_BY_ID.get(assetId)?.liveReservesConfig;
  if (config?.adapter !== "chainlink-nav" || config.suspended) return undefined;
  return chainlinkNavMaxOracleAgeSec(parseLiveReserveAdapterParams("chainlink-nav", config.params));
}

export function validateAssetPricingSourceFreshness(assetId: string, input: ValidatePricingSourceFreshnessInput) {
  const parts = splitCompositePriceSource(input.source);
  const navAge = parts.includes("chainlink-nav") ? chainlinkNavAgeForAsset(assetId) : undefined;
  if (navAge === undefined) return validateCompositePricingSourceFreshness(input);
  const nav = validatePricingSourceFreshness({
    ...input, source: "chainlink-nav", maxAgeSec: navAge, maxFutureSkewSec: MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC,
  });
  const others = parts.filter((part) => part !== "chainlink-nav");
  return nav.accepted && others.length > 0
    ? validateCompositePricingSourceFreshness({ ...input, source: others.join("+") })
    : nav;
}

export function normalizeStablecoinsPayload(payload: StablecoinsPayload, runStartedAt?: number): StablecoinsPayload {
  return {
    ...payload,
    peggedAssets: payload.peggedAssets.map((asset) => {
      const {
        gecko_id: _ignoredSnakeCase,
        listingClass: _ignoredListingClass,
        supplyObservedAt: _ignoredSupplyObservedAt,
        supplyObservedAtKind: _ignoredSupplyObservedAtKind,
        supplyRestored: _ignoredSupplyRestored,
        supplyRestoreMode: _ignoredSupplyRestoreMode,
        supplyUnavailableReason: _ignoredSupplyUnavailableReason,
        supplyPerimeter: _ignoredSupplyPerimeter,
        supplyChainGuard: _ignoredSupplyChainGuard,
        priceDerivation: _ignoredPriceDerivation,
        pricePublicationReason: _ignoredPricePublicationReason,
        priceListFillDefault: _ignoredPriceListFillDefault,
        priceChecks: _ignoredPriceChecks,
        [pendingPriceChecks]: pending,
        ...rest
      } = asset as PeggedAsset & { gecko_id?: unknown; priceChecks?: unknown };
      const hasUsablePrice = typeof asset.price === "number" && Number.isFinite(asset.price) && asset.price > 0;
      const confidence = asset.priceConfidence;
      const observationClock = assetPriceObservationClock(asset);
      const priceObservedAt = Number.isFinite(observationClock) ? observationClock : null;
      const priceObservedAtMode =
        asset.priceObservedAtMode === "upstream" ||
        asset.priceObservedAtMode === "local_fetch" ||
        asset.priceObservedAtMode === "unknown" ||
        asset.priceObservedAtMode === "nominal_reference"
          ? asset.priceObservedAtMode
          : null;
      const priceSyncedAt =
        typeof asset.priceSyncedAt === "number" && Number.isFinite(asset.priceSyncedAt) ? asset.priceSyncedAt : null;
      // Keep diagnostic comparisons outside both source arrays. Restored
      // sources can survive into price_cache after the receipt itself expires.
      const checks = pending && pending.syncedAt === runStartedAt && pending.syncedAt === priceSyncedAt &&
        pending.price === asset.price && pending.source === asset.priceSource && pending.observedAt === priceObservedAt &&
        canCarryPriceChecks(asset) && asset.agreeSources?.slice().sort().join("+") === pending.source &&
        asset.consensusSources?.length === asset.agreeSources.length &&
        asset.agreeSources.every(source => asset.consensusSources?.includes(source))
        ? PriceChecksSchema.safeParse(pending.checks).data : undefined;
      const priceSelectedSource = !hasUsablePrice
        ? null
        : typeof asset.priceSelectedSource === "string" && asset.priceSelectedSource.length > 0
          ? asset.priceSelectedSource
          : (asset.priceSource ?? MISSING_PRICE_SOURCE);
      const normalizedConfidence =
        confidence === "high" || confidence === "single-source" || confidence === "low" || confidence === "fallback"
          ? confidence
          : null;
      const supplyObservedAt = normalizeOptionalTimestamp(asset.supplyObservedAt);
      const supplyChainGuard = SupplyChainGuardProvenanceSchema.safeParse(asset.supplyChainGuard);
      const supplyObservedAtKind = SupplyObservedAtKindSchema.safeParse(asset.supplyObservedAtKind);
      const priceDerivation = PriceDerivationSchema.safeParse(asset.priceDerivation);
      const pricePublicationReason = PricePublicationReasonSchema.safeParse(asset.pricePublicationReason);
      const hold = reviewedOnchainSupplyHoldFields(asset, runStartedAt);
      const historicalBuckets = (window: "day" | "week" | "month", previous: PeggedAsset["circulatingPrevDay"]) => {
        const legacy = toPegBuckets(previous);
        // An outage carry without assessed closes retains its previous packet on the v1 wire.
        if (asset.supplyRestored && Object.keys(asset.supplyChangeBaselines ?? {}).length === 0) return legacy;
        return projectUsdMarketCapBaselineBuckets(asset, window, legacy);
      };

      return {
        ...rest,
        geckoId: resolveGeckoId(asset),
        listingClass: getListingClass(String(asset.id)),
        price: hasUsablePrice ? asset.price : null,
        priceSource: hasUsablePrice ? (asset.priceSource ?? MISSING_PRICE_SOURCE) : MISSING_PRICE_SOURCE,
        priceConfidence: hasUsablePrice ? normalizedConfidence : null,
        ...(hasUsablePrice && normalizedConfidence === "low" && pricePublicationReason.success
          ? { pricePublicationReason: pricePublicationReason.data }
          : {}),
        priceUpdatedAt: hasUsablePrice ? priceObservedAt : null,
        priceObservedAt: hasUsablePrice ? priceObservedAt : null,
        priceObservedAtMode: hasUsablePrice ? priceObservedAtMode : null,
        priceSyncedAt: hasUsablePrice ? priceSyncedAt : null,
        priceSelectedSource,
        consensusSources: hasUsablePrice ? (asset.consensusSources ?? []) : [],
        ...(checks?.length ? { priceChecks: checks } : {}),
        agreeSources: hasUsablePrice ? (asset.agreeSources ?? []) : [],
        priceSourceConfidenceProfile: hasUsablePrice ? (asset.priceSourceConfidenceProfile ?? null) : null,
        ...(hasUsablePrice && priceDerivation.success ? { priceDerivation: priceDerivation.data } : {}),
        ...(supplyObservedAt != null ? { supplyObservedAt } : {}),
        ...(supplyObservedAt != null && supplyObservedAtKind.success ? { supplyObservedAtKind: supplyObservedAtKind.data } : {}),
        ...(asset.supplyUnavailableReason === "supply-chain-dropout" && getCirculatingRawOrNull(asset) == null
          ? { supplyUnavailableReason: "supply-chain-dropout" as const } : {}),
        ...(asset.supplyRestored === true ? { supplyRestored: true } : {}),
        ...(asset.supplyRestored === true && asset.supplyRestoreMode === "outage-fallback"
          ? { supplyRestoreMode: "outage-fallback" as const }
          : {}),
        ...(asset.id === SFRAX_STOCK_PERIMETER.assetId && !hold && asset.supplyPerimeter ? { supplyPerimeter: asset.supplyPerimeter } : {}),
        ...(supplyChainGuard.success ? { supplyChainGuard: supplyChainGuard.data } : {}),
        circulatingPrevDay: historicalBuckets("day", asset.circulatingPrevDay),
        circulatingPrevWeek: historicalBuckets("week", asset.circulatingPrevWeek),
        circulatingPrevMonth: historicalBuckets("month", asset.circulatingPrevMonth),
        ...hold,
      };
    }),
  };
}

export function summarizeValidationIssues(issues: string): string {
  if (issues.length <= VALIDATION_ISSUES_MAX_CHARS) return issues;
  return `${issues.slice(0, VALIDATION_ISSUES_MAX_CHARS)}...`;
}

interface SyncMetadataOptions {
  cacheWriteMode?: SyncCacheWriteMode;
  casSkipped?: boolean;
  downstreamSafe?: boolean;
  capabilities?: Partial<SyncCapabilities>;
}

function buildSyncMetadataRecord<T extends Record<string, unknown>>(metadata: T, options?: SyncMetadataOptions) {
  const capabilities: SyncCapabilities = {
    stablecoinsCache: options?.capabilities?.stablecoinsCache ?? options?.downstreamSafe ?? false,
    depegPipeline: options?.capabilities?.depegPipeline ?? false,
  };
  return {
    ...metadata,
    cacheWriteMode: options?.cacheWriteMode ?? "no-write",
    casSkipped: options?.casSkipped ?? options?.cacheWriteMode === "skipped-newer",
    downstreamSafe: capabilities.stablecoinsCache,
    capabilities,
  };
}

export function buildSyncMetadata(metadata: Record<string, unknown>, options?: SyncMetadataOptions): string {
  return JSON.stringify(buildSyncMetadataRecord(metadata, options));
}

/** Every degraded early return names a machine-readable reason (ADR-31). */
export function createDegradedSyncResult(
  itemCount: number, metadata: Record<string, unknown> & { reason: string }, options?: SyncMetadataOptions,
): CronResult {
  return createCronResult({
    status: "degraded", itemCount,
    metadata: buildSyncMetadataRecord(metadata, options) as unknown as CronMetadataRecord & { reason: string },
  });
}

export async function getStablecoinsCacheAgeSec(db: D1Database): Promise<number | null> {
  const stablecoinsCache = await getCache(db, "stablecoins");
  if (!stablecoinsCache) return null;
  // Null (not 0) on a future-dated clock: skew must not read as "fresh".
  return assessFreshnessTimestamp(Math.floor(Date.now() / 1000), stablecoinsCache.updatedAt).ageSeconds;
}

export async function writeInvalidStablecoinsDiagnostic(
  db: D1Database,
  syncStartSec: number,
  context: "main" | "fallback",
  payload: StablecoinsPayload,
  validationIssues: string,
  stablecoinsCacheAgeSec: number | null,
): Promise<void> {
  await setCacheIfNewer(
    db,
    INVALID_STABLECOINS_CACHE_KEY,
    JSON.stringify({
      context,
      detectedAt: syncStartSec,
      stablecoinsCacheAgeSec,
      validationIssues: summarizeValidationIssues(validationIssues),
      payload,
    }),
    syncStartSec,
  );
}

export function hydrateGeckoIdAliases(assets: PeggedAsset[]): void {
  for (const asset of assets) {
    if (typeof asset.geckoId === "string" && asset.geckoId.length > 0) continue;
    const geckoId = resolveGeckoId(asset);
    if (geckoId) asset.geckoId = geckoId;
  }
}

export function stampPriceMetadata(
  asset: PeggedAsset,
  source: string,
  confidence: PeggedAsset["priceConfidence"],
  observedAt: number | null,
  observedAtMode?: PeggedAsset["priceObservedAtMode"],
  consensusSources?: string[],
  agreeSources?: string[],
  syncedAt?: number | null,
  selectedSource?: string | null,
  sourceConfidenceProfile?: PeggedAsset["priceSourceConfidenceProfile"],
): void {
  asset.priceSource = source;
  delete asset[pendingPriceChecks];
  delete asset.priceDerivation;
  delete asset.pricePublicationReason;
  delete asset.priceQuoteBasis;
  delete asset.pricePoolKeys;
  delete asset.upstreamKeys;
  delete asset.independentMarketMark;
  delete asset.parityQuoteUnit;
  asset.priceSelectedSource = selectedSource ?? source;
  asset.priceConfidence = confidence ?? null;
  asset.priceObservedAt = observedAt;
  asset.priceObservedAtMode = observedAtMode ?? null;
  asset.priceSyncedAt = syncedAt ?? observedAt ?? null;
  asset.priceUpdatedAt = observedAt;
  if (consensusSources !== undefined) {
    asset.consensusSources = consensusSources;
  }
  if (agreeSources !== undefined) {
    asset.agreeSources = agreeSources;
  }
  if (sourceConfidenceProfile !== undefined) {
    asset.priceSourceConfidenceProfile = sourceConfidenceProfile;
  }
}

const CONTRACT_QUOTE_SOURCES = ["defillama-contract", "dexscreener-exact", "coingecko-onchain-address"];

/** Assets whose inherited price was withdrawn before a market quoted them (DEC-20261224-8). */
const WITHDRAWN_INHERITED_PRICE_IDS = new Set(["weusd-picwe"]);

/** DEC-20261226-9 permits STT recovery through January 1 UTC, including replay. */
export function isLowVolumeReviewExpired(assetId: string, nowSec: number): boolean {
  return assetId === "stt-silvertimes" && nowSec >= Date.UTC(2027, 0, 2) / 1000;
}

/** True when an asset carries a dated low-volume CoinGecko quote past expiry (including cached/unknown-origin carry). */
export function hasExpiredLowVolumePrice(
  asset: Pick<PeggedAsset, "id" | "priceSource" | "agreeSources" | "consensusSources">,
  nowSec: number,
): boolean {
  if (!isLowVolumeReviewExpired(asset.id, nowSec)) return false;
  if (asset.priceSource !== "cached") {
    return splitCompositePriceSource(asset.priceSource ?? "").includes("coingecko-low-volume");
  }
  const sources = [...asset.agreeSources ?? [], ...asset.consensusSources ?? []].filter((s) => s !== "cached");
  return sources.length === 0 || sources.some((s) => splitCompositePriceSource(s).includes("coingecko-low-volume"));
}

/** A staged, cached or restored quote that this release would no longer collect for the asset. */
export function isRetiredQuote(assetId: string, source: string | null | undefined, nowSec: number, chain?: string): boolean {
  const parts = splitCompositePriceSource(source ?? "");
  if (isContractNavOnlyPrice(assetId) && !isContractNavSource(source)) return true;
  if (parts.includes("coingecko-low-volume") && isLowVolumeReviewExpired(assetId, nowSec)) return true;
  const quoteChain = shareRateQuoteChain(assetId);
  // Cached rows never say which chain's vault they price, so they cannot stand in for the quoted one.
  if (quoteChain && chain !== quoteChain && CONTRACT_QUOTE_SOURCES.some((key) => parts.includes(key))) return true;
  const excluded = isDefiLlamaContractQuoteExcluded(assetId);
  return (excluded && parts.includes("defillama-contract")) ||
    // A review withdrew the inherited price. Other retired routes age out on their own budget.
    ((excluded || WITHDRAWN_INHERITED_PRICE_IDS.has(assetId)) && parts.includes("protocol-redeem") && !hasAuthoritativePriceRoute(assetId));
}

/** A replayed price is published as "cached". Only another source kept beside it still names its quote. */
function hasRetiredPrice(asset: PeggedAsset, nowSec: number): boolean {
  if (asset.priceSource !== "cached") return isRetiredQuote(asset.id, asset.priceSource, nowSec);
  const sources = [...asset.agreeSources ?? [], ...asset.consensusSources ?? []].filter((source) => source !== "cached");
  return sources.length > 0 ? sources.some((source) => isRetiredQuote(asset.id, source, nowSec))
    : isContractNavOnlyPrice(asset.id) || isLowVolumeReviewExpired(asset.id, nowSec) || isDefiLlamaContractQuoteExcluded(asset.id) || WITHDRAWN_INHERITED_PRICE_IDS.has(asset.id) || shareRateQuoteChain(asset.id) !== undefined;
}

/**
 * Clears any price a contract-NAV-only coin did not get from that NAV (DEC-20261228-22). Runs after overrides and
 * before price_cache staging, so a declined, rejected or skipped NAV withholds the price instead of leaving a quote.
 */
export function withholdMarketPricesFromContractNavCoins(assets: readonly PeggedAsset[], nowSec: number): void {
  for (const asset of assets) {
    if (asset.price == null || !isContractNavOnlyPrice(asset.id) || !hasRetiredPrice(asset, nowSec)) continue;
    logWorkerEvent({
      scope: "handler", level: "warn", job: "sync-stablecoins", event: "contract-nav-price-unavailable",
      message: "Contract NAV price unavailable; withholding the market quote",
      metadata: { stablecoinId: asset.id, reason: "contract-nav-price-unavailable",
        marketSource: asset.priceSource ?? null, marketPrice: asset.price, marketObservedAt: assetPriceObservationClock(asset) },
    });
    clearPriceMetadata(asset);
  }
}

export function clearPriceMetadata(asset: PeggedAsset): void {
  asset.price = null;
  delete asset[pendingPriceChecks];
  delete asset.priceDerivation;
  delete asset.pricePublicationReason;
  delete asset.priceListFillDefault;
  delete asset.priceQuoteBasis;
  delete asset.pricePoolKeys;
  delete asset.upstreamKeys;
  delete asset.independentMarketMark;
  delete asset.parityQuoteUnit;
  asset.priceSource = undefined;
  asset.priceSelectedSource = null;
  asset.priceConfidence = null;
  asset.priceUpdatedAt = null;
  asset.priceObservedAt = null;
  asset.priceObservedAtMode = null;
  asset.priceSyncedAt = null;
  asset.consensusSources = [];
  asset.agreeSources = [];
  asset.priceSourceConfidenceProfile = null;
}

function cloneCachedAsset(asset: PeggedAsset): PeggedAsset {
  return {
    ...asset,
    chains: Array.isArray(asset.chains) ? [...asset.chains] : asset.chains,
  };
}

function stampPreviousSupplyObservedAt(asset: PeggedAsset, cacheUpdatedAt: number | null): PeggedAsset {
  const cloned = cloneCachedAsset(asset);
  const supply = getCirculatingRawOrNull(cloned);
  if (supply === null || supply <= 0) {
    return cloned;
  }
  const observedAt = supplyObservationClock(asset);
  if (observedAt == null && (asset.supplyRestored === true || asset.nativeChainPartition !== undefined || requiresOriginalSupplyObservedAt(asset))) {
    // A carried value or clocked/pinned native packet must carry its own
    // original observation clock, never inherit the cache-write timestamp.
    delete cloned.supplyObservedAt;
    delete cloned.supplyObservedAtKind;
    return cloned;
  }
  // A row the producer observed now (its own lane read or the DefiLlama list
  // payload) names this publication as its observation clock.
  if (observedAt == null) delete cloned.supplyObservedAtKind;
  cloned.supplyObservedAt = observedAt ?? cacheUpdatedAt;
  return cloned;
}

// Omitted-list restores and upstream failures spend the same two-run allowance.
const MAX_GAP_FILL_CARRY_RUNS = 2;
export function nextGapFillCarry(asset: PeggedAsset, nowSec: number) {
  const fill = asset.supplyGapFill;
  if (asset.supplySource !== "coingecko-gap-fill" || !fill) return null;
  const decision = reviewedGapFillDecision(asset.id, fill.missingChainId, nowSec);
  if (decision !== "eligible") {
    logWorkerEvent({
      scope: "lib", job: "sync-stablecoins", level: "warn", event: "tracked-asset-refused-gap-fill-withheld",
      message: "Previous CoinGecko gap-fill is no longer eligible for carry",
      metadata: { stablecoinId: asset.id, missingChainId: fill.missingChainId,
        reason: decision === "refused" ? "missing-chain-refused" : "missing-chain-unreviewed" },
    });
    return null;
  }
  const runs = fill.carryForwardRuns ?? 0;
  if (!Number.isInteger(runs) || runs < 0 || runs >= MAX_GAP_FILL_CARRY_RUNS) return null;
  return { ...fill, carryForwardRuns: runs + 1 };
}

/** Carries a prior observation, or refuses when it cannot name that observation. */
function markRestoredSupply(asset: PeggedAsset, nowSec: number): PeggedAsset | null {
  const observedAt = supplyObservationClock(asset);
  if (observedAt == null) return null;
  const restored = cloneCachedAsset(asset);
  if (asset.supplySource === "coingecko-gap-fill" || asset.supplyGapFill) {
    const fill = nextGapFillCarry(asset, nowSec);
    if (!fill) return null;
    restored.supplyGapFill = fill;
  }
  restored.supplyRestored = true;
  // Routine restores stay unmarked; the outage fallback tags its own carries.
  delete restored.supplyRestoreMode;
  restored.supplyObservedAt = observedAt;
  if (asset.nativeChainPartition !== undefined) {
    const proof = readNativeChainPartition(asset);
    if (!proof || proof.observedAt > nowSec) return null;
    restored.nativeChainPartition = { ...proof, admission: "carried" };
  } else if (asset.chainPartition || (asset.supplySource === "coingecko-fallback" && isOnchainSupplyPartitionExcluded(String(asset.id)))) {
    const partition = restoreCuratedAggregateChainPartition({ ...restored, chainCirculating: {} }, asset, nowSec, true);
    restored.chainCirculating = partition && !partition.expired ? partition.asset.chainCirculating : {};
    if (partition && !partition.expired) restored.chainPartition = partition.asset.chainPartition;
    else delete restored.chainPartition;
  }
  const priceObservedAt = assetPriceObservationClock(restored);
  if (isContractNavOnlyPrice(restored.id) || hasRetiredPrice(restored, nowSec) || !validateAssetPricingSourceFreshness(restored.id, {
    source: restored.priceSource ?? "",
    observedAt: priceObservedAt,
    observedAtMode: restored.priceObservedAtMode,
    nowSec,
    requireObservedAt: true,
  }).accepted) {
    clearPriceMetadata(restored);
  } else {
    restored.priceObservedAt = priceObservedAt;
    restored.priceUpdatedAt = priceObservedAt;
  }
  return restored;
}

/**
 * Why the previous stablecoins map is (or is not) populated. The price
 * staleness check derives its missing/malformed/error outcomes from this
 * instead of re-reading and re-parsing the whole cache a second time per run.
 */
export type PreviousStablecoinsCacheState =
  | { state: "ok" }
  | { state: "missing" }
  | { state: "malformed" }
  | { state: "error"; message: string };

export interface PreviousStablecoinsLoadResult {
  previousAssetsById: Map<string, PeggedAsset>;
  cacheState: PreviousStablecoinsCacheState;
}

export async function loadPreviousStablecoinsById(db: D1Database): Promise<PreviousStablecoinsLoadResult> {
  try {
    const prevCache = await getCache(db, "stablecoins");
    if (!prevCache) return { previousAssetsById: new Map(), cacheState: { state: "missing" } };
    const prevData = parseStablecoinsCachePayload(prevCache.value);
    if (!prevData) return { previousAssetsById: new Map(), cacheState: { state: "malformed" } };
    const cacheUpdatedAt = normalizeOptionalTimestamp(prevCache.updatedAt);
    return {
      previousAssetsById: new Map(
        prevData.peggedAssets.map((asset) => {
          // Older current-only packets serialized unknown history as zero. Never
          // carry that synthetic history into a fresh or restored publication.
          if (asset.supplySource === "onchain-total-supply" || asset.supplySource === "onchain-circulating-supply") {
            for (const row of Object.values(asset.chainCirculating ?? {})) {
              delete row.circulatingPrevDay;
              delete row.circulatingPrevWeek;
              delete row.circulatingPrevMonth;
            }
          }
          if (asset.pegType !== undefined) asset.pegType = decodePublishedPegType(asset.id, asset.pegType);
          return [String(asset.id), stampPreviousSupplyObservedAt(asset, cacheUpdatedAt)];
        }),
      ),
      cacheState: { state: "ok" },
    };
  } catch (err) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to parse previous stablecoins cache:", err);
    return { previousAssetsById: new Map(), cacheState: { state: "error", message: toErrorMessage(err) } };
  }
}

export async function loadReplayPriceCacheForTrustedContinuity(db: D1Database, throwOnError = false): Promise<Map<string, PriceCacheEntry>> {
  try {
    return await getPriceCache(db);
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[sync-stablecoins] Failed to load replay price cache for trusted-price continuity:", error);
    if (throwOnError) throw error;
    return new Map<string, PriceCacheEntry>();
  }
}

export function isSupplyObservationWithinRestoreCeiling(observedAt: number, nowSec: number): boolean {
  return (
    Number.isSafeInteger(observedAt) &&
    observedAt >= 0 &&
    observedAt <= nowSec + SUPPLEMENTAL_RESTORE_MAX_FUTURE_SKEW_SEC &&
    nowSec - observedAt <= SUPPLEMENTAL_RESTORE_MAX_AGE_SEC
  );
}

function isWithinRestoreCeiling(previous: PeggedAsset, nowSec: number): boolean {
  const kinesis = isKinesisWrapperSupplyId(previous.id);
  if (kinesis && isKinesisWrapperSupplyCutoverActive(previous.id, nowSec) !== (previous.supplySource === "onchain-total-supply")) {
    return false;
  }
  if (previous.id === "xaut-tether" && previous.supplySource !== "onchain-circulating-supply") return false;
  if (requiresOriginalSupplyObservedAt(previous)) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(previous.id));
    if (!hasReconciledStrictNativeSupplyPacket(previous, meta, nowSec)
      || !isSupplyObservationWithinRestoreCeiling(previous.supplyObservedAt!, nowSec)) return false;
    // Strict and pinned packets reconciled their roster above; state-clocked aggregates still check it below.
    if (getStrictCanonicalNativePegBucket(previous) !== null || isPinnedNativeSharesWorkflow(previous)) return true;
  }
  if (previous.supplySource === "coingecko-fallback" && prefersOnChainSupplyMcap(previous) && !kinesis) return false;
  // Cached on-chain packets must still satisfy today's deployment roster. A
  // removed or expanded aggregate, an ambiguous multi-contract footprint or a
  // reviewed hold cannot re-enter through generic carry-forward. Ordinary
  // circulating packets that are not a preferred native read (HBD) keep the
  // generic seven-day carry contract below.
  if (previous.supplySource === "onchain-total-supply" || previous.supplySource === "onchain-circulating-supply") {
    const meta = WORKER_ACTIVE_STABLECOINS.find((entry) => entry.id === String(previous.id));
    if (!meta) return false;
    if (previous.supplySource === "onchain-total-supply" || prefersOnChainSupplyMcap(meta)) {
      if (getOnchainSupplyHoldReason(meta.id)) return false;
      const labels = CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID.get(meta.id);
      if (labels) {
        const bucket = getSinglePositiveCirculatingBucket(previous);
        if (!bucket || !hasReconciledCuratedAggregateSupplyPacket(previous, labels, bucket)) return false;
      } else if (!selectSupplementalOnchainSupplyProbeContract(meta)) {
        return false;
      }
    }
  }
  const observedAt = normalizeOptionalTimestamp(previous.supplyObservedAt);
  // Rows without provenance get one restore; the cache read path stamps
  // supplyObservedAt from the cache row, so age accrues from there.
  if (observedAt == null) return true;
  return isSupplyObservationWithinRestoreCeiling(observedAt, nowSec);
}

/** Preserve current price/identity while carrying eligible supply under its original provenance. */
export function restorePreferredNativeSupply(
  asset: PeggedAsset,
  previous: PeggedAsset | undefined,
  nowSec: number,
): PeggedAsset {
  // Only the immediately previous legacy carry can bootstrap BUIDL. Native success
  // replaces that cache lineage; fresh provider rows never enter this path.
  const legacyBootstrap = asset.id === "buidl-blackrock" && previous?.id === asset.id
    && previous.supplySource === "defillama" && previous.supplyRestored === true;
  const restorableSource = (
    (previous?.supplySource === "onchain-total-supply" || previous?.supplySource === "onchain-circulating-supply")
    && isAdmittedCanonicalNativeSupplySource(previous, previous.supplySource)
  ) || legacyBootstrap;
  const restored = restorableSource && previous.id === asset.id && !previous.supplyUnavailableReason
    && getCirculatingRawOrNull(previous) !== null && isWithinRestoreCeiling(previous, nowSec)
    ? markRestoredSupply(previous, nowSec) : null;
  const unavailable = reviewedOnchainSupplyHoldFields({
    id: asset.id, supplySource: "onchain-supply-withheld",
  })!;
  logWorkerEvent({
    scope: "handler", level: "warn", job: "sync-stablecoins", event: "preferred-native-supply-unavailable",
    message: "Preferred native supply read unavailable; retaining the asset and independent price",
    metadata: { stablecoinId: String(asset.id), reason: "preferred-native-supply-unavailable",
      resolution: restored ? "restored" : "unavailable", supplyObservedAt: restored?.supplyObservedAt ?? null },
  });
  return {
    ...asset,
    ...unavailable,
    ...(restored ? {
      circulating: restored.circulating,
      circulatingPrevDay: restored.circulatingPrevDay,
      circulatingPrevWeek: restored.circulatingPrevWeek,
      circulatingPrevMonth: restored.circulatingPrevMonth,
      chainCirculating: restored.chainCirculating,
      chainPartition: restored.chainPartition,
      nativeChainPartition: restored.nativeChainPartition,
      chains: restored.chains,
      supplySource: restored.supplySource,
      supplyObservedAt: restored.supplyObservedAt,
      supplyObservedAtKind: restored.supplyObservedAtKind,
      circulatingNative: restored.circulatingNative,
      valuationPriceUsd: restored.valuationPriceUsd,
      valuationObservedAtSec: restored.valuationObservedAtSec,
      supplyChangeBaselines: restored.supplyChangeBaselines,
      supplyChainGuard: restored.supplyChainGuard,
      supplyRestored: true,
      supplyUnavailableReason: undefined,
    } : {}),
  };
}

function getSinglePositiveCirculatingBucket(asset: PeggedAsset): string | null {
  const buckets = Object.entries(asset.circulating ?? {});
  if (buckets.length !== 1) return null;
  const [label, value] = buckets[0];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? label : null;
}

function hasReconciledCuratedAggregateSupplyPacket(
  asset: PeggedAsset,
  expectedChainLabels: readonly string[],
  expectedCirculatingBucket: string,
  freshAggregateSupply?: number | null,
): boolean {
  if (
    asset.supplySource !== "onchain-total-supply" &&
    asset.supplySource !== "onchain-circulating-supply" &&
    !(asset.supplySource === "coingecko-fallback" && asset.chainPartition)
  ) return false;
  const aggregateSupply = getCirculatingRawOrNull(asset);
  const chainCirculating = asset.chainCirculating;
  const observedChainLabels = Object.keys(chainCirculating ?? {}).sort();
  const residualLabel = CURATED_AGGREGATE_ESCROW_RESIDUALS[String(asset.id)]?.unattributedChainLabel;
  if (asset.id === "susds-sky" && residualLabel && !observedChainLabels.includes(residualLabel)) return false;
  if (residualLabel && observedChainLabels.includes(residualLabel)) {
    expectedChainLabels = [...expectedChainLabels, residualLabel].sort();
  }
  if (
    aggregateSupply === null ||
    aggregateSupply <= 0 ||
    getSinglePositiveCirculatingBucket(asset) !== expectedCirculatingBucket ||
    !chainCirculating ||
    expectedChainLabels.length === 0 ||
    observedChainLabels.length !== expectedChainLabels.length ||
    expectedChainLabels.some((chain, index) => observedChainLabels[index] !== chain)
  ) {
    return false;
  }

  let chainSupply = 0;
  for (const row of Object.values(chainCirculating)) {
    // On-chain packets observe current supply only; historical baselines are optional.
    const requiredValues = [
      row?.current,
      ...[row?.circulatingPrevDay, row?.circulatingPrevWeek, row?.circulatingPrevMonth]
        .filter((value) => value !== undefined),
    ];
    if (
      requiredValues.some(
        (value) => typeof value !== "number" || !Number.isFinite(value) || value < 0,
      )
    ) {
      return false;
    }
    const current = row.current as number;
    chainSupply += current;
  }
  if (!Number.isFinite(chainSupply) || chainSupply <= 0) return false;
  if (!chainSupplyReconciles(chainSupply, aggregateSupply)) return false;
  // A partition carried onto a fresh aggregate must still add up to that
  // aggregate, otherwise the published breakdown contradicts the published total.
  return (
    freshAggregateSupply === undefined ||
    (freshAggregateSupply !== null && chainSupplyReconciles(chainSupply, freshAggregateSupply))
  );
}

/** Scale complete shares only; preserve unattributed residuals and omit unobserved chain history. */
export function rescaleChainPartition(
  rows: PeggedAsset["chainCirculating"],
  observedTotal: number,
  currentTotal: number,
): PeggedAsset["chainCirculating"] | null {
  const entries = Object.entries(rows ?? {});
  if (!Number.isFinite(observedTotal) || observedTotal <= 0 || !Number.isFinite(currentTotal) || currentTotal <= 0 || entries.length === 0) return null;
  let sum = 0;
  for (const [, row] of entries) {
    if (typeof row.current !== "number" || !Number.isFinite(row.current) || row.current < 0) return null;
    sum += row.current;
  }
  if (!Number.isFinite(sum) || !chainSupplyReconciles(sum, observedTotal)) return null;
  const scaled: NonNullable<PeggedAsset["chainCirculating"]> = {};
  let largestLabel = entries[0][0];
  let scaledSum = 0;
  for (const [label, row] of entries) {
    const current = (row.current as number) / sum * currentTotal;
    if (!Number.isFinite(current)) return null;
    scaled[label] = { ...(row.chainId ? { chainId: row.chainId } : {}), current };
    scaledSum += current;
    if (current > (scaled[largestLabel].current as number)) largestLabel = label;
  }
  if (!Number.isFinite(scaledSum)) return null;
  // Put floating-point dust on the largest row so a tiny residual cannot turn negative.
  scaled[largestLabel].current = (scaled[largestLabel].current as number) + (currentTotal - scaledSum);
  return scaled;
}

/** Restore complete current-roster packets; explicit share carry preserves its original evidence clock. */
export function restoreCuratedAggregateChainPartition(
  current: PeggedAsset,
  previous: PeggedAsset | undefined,
  nowSec: number,
  rescaleShares = false,
): { asset: PeggedAsset; expired: boolean } | null {
  if (isOnchainSupplyPartitionExcluded(String(current.id)) ||
      current.nativeChainPartition !== undefined || previous?.nativeChainPartition !== undefined) return null;
  let expectedChainLabels = CURATED_AGGREGATE_SUPPLY_CHAIN_LABELS_BY_ID.get(String(current.id));
  if (rescaleShares && !expectedChainLabels) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(current.id));
    const single = meta && selectSupplementalOnchainSupplyProbeContract(meta);
    if (single) expectedChainLabels = [CHAIN_META[single.chain]?.name ?? single.chain];
  }
  const provenance = ChainPartitionProvenanceSchema.safeParse(previous?.chainPartition);
  const expectedCirculatingBucket = getSinglePositiveCirculatingBucket(current);
  if (
    !expectedChainLabels ||
    expectedCirculatingBucket === null ||
    current.supplySource !== "coingecko-fallback" ||
    Object.keys(current.chainCirculating ?? {}).length > 0 ||
    !previous ||
    (rescaleShares ? !provenance.success || previous.supplySource !== "coingecko-fallback" :
      previous.supplySource !== "onchain-total-supply" || normalizeOptionalTimestamp(previous.supplyObservedAt) === null) ||
    !hasReconciledCuratedAggregateSupplyPacket(
      previous,
      expectedChainLabels,
      expectedCirculatingBucket,
      rescaleShares ? undefined : getCirculatingRawOrNull(current),
    )
  ) {
    return null;
  }
  if (!isWithinRestoreCeiling(previous, nowSec) || (rescaleShares && provenance.success
    && !isSupplyObservationWithinRestoreCeiling(provenance.data.observedAt, nowSec))) {
    if (rescaleShares && provenance.success) logWorkerEvent({
      scope: "handler", level: "warn", job: "sync-stablecoins", event: "onchain-partition-divergence",
      message: "[fiat-cg] On-chain partition carry expired",
      metadata: { stablecoinId: String(current.id), reason: "carry-expired", ratio: provenance.data.ratio },
    });
    return { asset: current, expired: true };
  }

  if (rescaleShares && provenance.success) {
    const chainCirculating = rescaleChainPartition(previous.chainCirculating, getCirculatingRawOrNull(previous)!, getCirculatingRawOrNull(current)!);
    if (!chainCirculating) return null;
    return {
      asset: { ...current, chainCirculating, chainPartition: { ...provenance.data, admission: "carried" } },
      expired: false,
    };
  }

  return {
    asset: {
      ...current,
      chainCirculating: Object.fromEntries(
        Object.entries(previous.chainCirculating ?? {}).map(([chain, row]) => [chain, { ...row }]),
      ),
    },
    expired: false,
  };
}

export function mergeSupplementalLastKnownGood(
  supplementalAssets: PeggedAsset[],
  previousAssetsById: Map<string, PeggedAsset>,
  primaryAssetIds: Set<string>,
  nowSec: number = Math.floor(Date.now() / 1000),
): {
  assets: PeggedAsset[];
  restoredCount: number;
  skippedDuplicates: number;
  expiredRestoreIds: string[];
  unclockedRestoreIds: string[];
} {
  const resolved = new Map<string, PeggedAsset>();
  const expiredRestoreIds: string[] = [];
  const unclockedRestoreIds: string[] = [];
  let restoredCount = 0;
  let skippedDuplicates = 0;

  for (const asset of supplementalAssets) {
    const id = String(asset.id);
    if (primaryAssetIds.has(id)) {
      skippedDuplicates++;
      continue;
    }

    const hold = reviewedOnchainSupplyHoldFields(asset, nowSec);
    if (hold) {
      resolved.set(id, { ...asset, ...hold });
      continue;
    }

    const previous = previousAssetsById.get(id);
    // CG-detail partitions now restore only after this run attempted an unreadable leg.
    const curatedPartitionRestore = WORKER_ACTIVE_META_BY_ID.get(id)?.detailProvider === "coingecko" ? null
      : restoreCuratedAggregateChainPartition(asset, previous, nowSec);
    if (curatedPartitionRestore) {
      if (curatedPartitionRestore.expired) expiredRestoreIds.push(id);
      else restoredCount++;
      resolved.set(id, curatedPartitionRestore.asset);
      continue;
    }

    // An admitted zero is a current observation (ADR-28); only unavailable supply restores.
    const supply = getCirculatingRawOrNull(asset);
    if (supply !== null) {
      resolved.set(id, asset);
      continue;
    }

    const previousSupply = getCirculatingRawOrNull(previous);
    if (previous && previousSupply !== null && previousSupply > 0) {
      if (!isWithinRestoreCeiling(previous, nowSec)) {
        expiredRestoreIds.push(id);
        resolved.set(id, asset);
        continue;
      }
      const merged = markRestoredSupply(previous, nowSec);
      if (merged === null) {
        // The prior value cannot name its observation clock, so it is a carry of
        // unknown age rather than a supply observation: publish the current
        // (unavailable) row instead of re-dating it to this run.
        unclockedRestoreIds.push(id);
        resolved.set(id, asset);
        continue;
      }
      if (asset.price != null && typeof asset.price === "number" && asset.price > 0) {
        merged.price = asset.price;
        merged.priceListFillDefault = asset.priceListFillDefault;
        merged.priceSource = asset.priceSource;
        merged.priceSelectedSource = asset.priceSelectedSource ?? null;
        merged.priceConfidence = asset.priceConfidence ?? null;
        merged.priceObservedAt = assetPriceObservationClock(asset);
        merged.priceUpdatedAt = merged.priceObservedAt;
        merged.priceObservedAtMode = asset.priceObservedAtMode ?? null;
        merged.priceSyncedAt = asset.priceSyncedAt ?? null;
        merged.consensusSources = asset.consensusSources;
        merged.agreeSources = asset.agreeSources;
      }
      resolved.set(id, merged);
      restoredCount++;
      continue;
    }

    resolved.set(id, asset);
  }


  return {
    assets: [...resolved.values()],
    restoredCount,
    skippedDuplicates,
    expiredRestoreIds,
    unclockedRestoreIds,
  };
}

/**
 * Published `pegMechanism` keeps DefiLlama's vocabulary, which has no distinct
 * `rwa-backed` value. Tracked intake rows publish the reviewed registry backing
 * in that vocabulary; untracked rows keep the upstream label untouched.
 * Commodity pegs are the exception: the gold/silver supplemental lane publishes
 * the registry backing unchanged, so the same coin must not flip to
 * `fiat-backed` when this path rebuilds its row.
 */
const PUBLISHED_PEG_MECHANISM_BY_BACKING = {
  "rwa-backed": "fiat-backed",
  "crypto-backed": "crypto-backed",
  algorithmic: "algorithmic",
} as const satisfies Record<BackingType, string>;

export function pegMechanismFromBacking(backing: BackingType, pegCurrency: PegCurrency): string {
  return isCommodityPeg(pegCurrency) ? backing : PUBLISHED_PEG_MECHANISM_BY_BACKING[backing];
}

const ACTIVE_TRACKED_IDS = new Set(WORKER_ACTIVE_STABLECOINS.map((meta) => meta.id));

export interface TrackedCoverageRestoreResult {
  assets: PeggedAsset[];
  restoredIds: string[];
  droppedIds: string[];
}

/**
 * HBD's newest dated market price, for up to a day: the one published last, or the one its supply was valued at.
 * Before Pricing 7.72 its supply was valued at $1 without a date, which is no market price (DEC-20261225-2).
 */
export function latestHbdQuote(previous: PeggedAsset | undefined, nowSec: number): { price: number; observedAt: number } | null {
  const quotes = [[previous?.price, previous?.priceObservedAt], [previous?.valuationPriceUsd, previous?.valuationObservedAtSec]]
    .flatMap(([price, observedAt]) => price != null && observedAt != null && nowSec - observedAt <= DAY_SECONDS ? [{ price, observedAt }] : []);
  return quotes.sort((a, b) => b.observedAt - a.observedAt)[0] ?? null;
}

/** The last HBD count under its own clock, at the newest price, so that a later run cannot fall back to an older one. */
function restoreHbdSupply(previous: PeggedAsset | undefined, nowSec: number): PeggedAsset | null {
  const quote = latestHbdQuote(previous, nowSec);
  const valued = previous && quote && previous.circulatingNative != null && getCirculatingRawOrNull(previous) !== null ? {
    ...previous, circulating: { peggedUSD: previous.circulatingNative * quote.price },
    valuationPriceUsd: quote.price, valuationObservedAtSec: quote.observedAt,
  } : previous;
  if (valued?.valuationObservedAtSec == null || getCirculatingRawOrNull(valued) === null || !isWithinRestoreCeiling(valued, nowSec)) return null;
  return markRestoredSupply(valued, nowSec);
}

/**
 * Restore-or-degrade for tracked-id coverage regressions: when the DefiLlama
 * list omits an active tracked coin that was published last cycle, re-publish
 * the previous row (marked supplyRestored, same 7-day ceiling as supplemental
 * carry-forward) instead of silently dropping the coin for a cycle. Preferred
 * native assets without eligible supply remain published as unavailable, and
 * reviewed holds remain published withheld; other unrestorable rows are
 * reported as dropped. droppedIds is derived from the active
 * tracked universe (not the previous payload), so an already-dropped coin
 * keeps reporting every cycle instead of going silent after one run.
 */
export function restoreMissingTrackedAssets(
  currentAssets: PeggedAsset[],
  previousAssetsById: Map<string, PeggedAsset>,
  nowSec: number = Math.floor(Date.now() / 1000),
): TrackedCoverageRestoreResult {
  const presentIds = new Set(currentAssets.map((asset) => String(asset.id)));
  const restoredAssets: PeggedAsset[] = [];
  const restoredIds: string[] = [];
  const droppedIds: string[] = [];

  for (const id of ACTIVE_TRACKED_IDS) {
    if (presentIds.has(id)) continue;
    const previous = previousAssetsById.get(id);
    const meta = WORKER_ACTIVE_META_BY_ID.get(id)!;
    const pegMechanism = pegMechanismFromBacking(meta.flags.backing, meta.flags.pegCurrency);
    if (getOnchainSupplyHoldReason(id)) {
      // Publication withholds a reviewed hold whatever is carried, so its prior row has no supply to
      // restore. Keep the coin registered with withheld supply, as its supplemental lane publishes it.
      restoredAssets.push({
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId,
        pegType: pegTypeFromCurrency(meta.flags.pegCurrency), pegMechanism, price: null,
        ...reviewedOnchainSupplyHoldFields({ id }, nowSec)!,
      });
      continue;
    }
    if ((prefersOnChainSupplyMcap(meta) || isPinnedNativeSharesWorkflow(meta)) && (!isKinesisWrapperSupplyId(id) || isKinesisWrapperSupplyCutoverActive(id, nowSec))) {
      const restoredBase = previous ? markRestoredSupply(previous, nowSec) : null;
      // A prior row that cannot name its observation clock keeps only identity
      // and price: the native supply packet is withheld, never re-dated.
      // Contract-NAV-only coins never carry a prior price across supply restore;
      // the current run's override or guarded price_cache replay must price them.
      const current = restoredBase ?? (previous ? cloneCachedAsset(previous) : {
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId,
        pegType: pegTypeFromCurrency(meta.flags.pegCurrency), pegMechanism, price: null,
      });
      if (isContractNavOnlyPrice(current.id) || hasRetiredPrice(current, nowSec)) clearPriceMetadata(current);
      current.pegMechanism = pegMechanism;
      const retained = restorePreferredNativeSupply(current, previous, nowSec);
      restoredAssets.push(retained);
      if (retained.supplyRestored) restoredIds.push(id);
      continue;
    }
    if (id === "hbd-hive") {
      const restored = restoreHbdSupply(previous, nowSec);
      if (restored) restoredIds.push(id);
      // Without a figure to carry the row stays, so that the Hive market can price it later in the run.
      restoredAssets.push({ ...(restored ?? {
        id, name: meta.name, symbol: meta.symbol, geckoId: meta.geckoId, pegType: pegTypeFromCurrency(meta.flags.pegCurrency),
        price: null, supplySource: "onchain-supply-withheld", circulating: {}, chainCirculating: {}, chains: ["Hive"],
      }), pegMechanism });
      continue;
    }
    const previousSupply = getCirculatingRawOrNull(previous);
    if (!previous || previousSupply === null || previousSupply <= 0 || !isWithinRestoreCeiling(previous, nowSec)) {
      droppedIds.push(id);
      continue;
    }
    const restored = markRestoredSupply(previous, nowSec);
    if (restored === null) {
      droppedIds.push(id);
      continue;
    }
    restored.pegMechanism = pegMechanism;
    restoredAssets.push(restored);
    restoredIds.push(id);
  }

  return { assets: restoredAssets, restoredIds, droppedIds };
}

/** Logs the restore-or-degrade outcome; the primary and DefiLlama-outage intakes share these events. */
export function logTrackedCoverageRestore(trackedCoverage: TrackedCoverageRestoreResult): void {
  if (trackedCoverage.restoredIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "tracked-assets-restored",
      message: "Intake omitted tracked coins; restored last-known-good rows",
      metadata: { restoredIds: trackedCoverage.restoredIds },
    });
  }
  if (trackedCoverage.droppedIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "tracked-assets-unrestorable",
      message: "Tracked coins are missing from intake with no restorable row; publishing without them",
      metadata: { droppedIds: trackedCoverage.droppedIds },
    });
  }
}

/**
 * B2 final admission for the published payload. A carried value whose
 * observation clock is unknown cannot be aged by any consumer, so it is
 * withheld (empty aggregate, null chain currents) instead of being republished
 * with an implied current clock. Covers rows written by a previous Worker and
 * any lane that publishes a carry without its clock; returns the withheld ids.
 */
export function withholdUnclockedCarriedSupply(assets: PeggedAsset[]): string[] {
  const withheldIds: string[] = [];
  for (const asset of assets) {
    if (asset.supplyRestored !== true || supplyObservationClock(asset) != null) continue;
    for (const [label, row] of Object.entries(asset.chainCirculating ?? {})) {
      asset.chainCirculating![label] = {
        ...(row.chainId ? { chainId: row.chainId } : {}),
        current: null,
      };
    }
    asset.circulating = {};
    asset.circulatingPrevDay = null;
    asset.circulatingPrevWeek = null;
    asset.circulatingPrevMonth = null;
    delete asset.supplyRestored;
    delete asset.supplyRestoreMode;
    delete asset.supplyObservedAt;
    delete asset.supplyObservedAtKind;
    delete asset.supplyGapFill;
    delete asset.supplyMissingLegs;
    delete asset.chainPartition;
    delete asset.nativeChainPartition;
    delete asset.supplyPerimeter;
    delete asset.circulatingNative;
    delete asset.valuationPriceUsd;
    delete asset.valuationObservedAtSec;
    delete asset.supplyChangeBaselines;
    withheldIds.push(String(asset.id));
  }
  return withheldIds;
}

export interface StablecoinsFxSelection {
  fxFallbackRates?: Record<string, number>;
  fxReferenceObservations?: FxReferenceEvidenceMap;
  detectionFxState?: FxRateState | null;
}

export async function loadFreshFxRates(
  db: D1Database,
  logPrefix = "[sync-stablecoins]",
): Promise<StablecoinsFxSelection & { validationReferences?: PriceValidationReferences }> {
  const fxState = await loadFxRateState(db);
  if (!fxState) {
    return { fxReferenceObservations: {}, detectionFxState: null };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const typeByPeg: Record<string, PriceValidationReferences["type"]> = {};
  const updatedAtByPeg: Record<string, number | null> = {};
  const freshOrStaticRates: Record<string, number> = {};
  let hasStalePeg = false;
  let globalUpdatedAt: number | null = null;

  for (const pegKey of Object.keys(fxState.rates)) {
    const type = getFxReferenceTypeFromState(fxState, pegKey, REFERENCE_INTRADAY_BUDGET_SEC, nowSec);
    typeByPeg[pegKey] = type;
    updatedAtByPeg[pegKey] = fxState.sourceUpdatedAtByPeg[pegKey] ?? null;
    if (type === "fresh") {
      freshOrStaticRates[pegKey] = fxState.rates[pegKey];
      if (updatedAtByPeg[pegKey] != null) {
        globalUpdatedAt =
          globalUpdatedAt == null
            ? updatedAtByPeg[pegKey]
            : Math.min(globalUpdatedAt, updatedAtByPeg[pegKey] as number);
      }
    } else if (type === "stale") {
      hasStalePeg = true;
    }
  }

  if (Object.keys(freshOrStaticRates).length === 0) {
    const ageDescriptor =
      fxState.mode === "cached-fallback"
        ? `${fxState.usableAgeSec}s usable age`
        : `${Math.max(0, nowSec - fxState.usableSyncAt)}s usable age`;
    logWorkerEventArgs("handler", "warn", `${logPrefix} Ignoring FX references with no fresh source data (${ageDescriptor})`);
    return { ...(fxState.selectedReferenceEvidence === undefined ? {} : { fxReferenceObservations: {} }), detectionFxState: fxState };
  }

  if (hasStalePeg) {
    logWorkerEventArgs("handler", "warn", `${logPrefix} Excluding stale FX source entries while keeping fresh/static references`);
  }

  return {
    detectionFxState: fxState,
    ...(fxState.selectedReferenceEvidence === undefined ? {} : {
      fxReferenceObservations: Object.fromEntries(Object.entries(fxState.selectedReferenceEvidence)
        .filter(([peg, observation]) => observation.usdPerUnit === freshOrStaticRates[peg])),
    }),
    fxFallbackRates: freshOrStaticRates,
    validationReferences: {
      rates: fxState.rates,
      type: hasStalePeg ? "stale" : "fresh",
      updatedAt: globalUpdatedAt,
      updatedAtByPeg,
      typeByPeg,
      sourceModeByPeg: fxState.sourceModeByPeg,
      sourceCadenceByPeg: fxState.sourceCadenceByPeg,
      sourceDateByPeg: fxState.sourceDateByPeg,
      fxReferenceEvidenceByPeg: projectFxReferenceEvidence(fxState),
      maxAgeSec: REFERENCE_INTRADAY_BUDGET_SEC,
    },
  };
}

export { StablecoinListResponseSchema };
export type { PriceSourceHealth, CronResult };
