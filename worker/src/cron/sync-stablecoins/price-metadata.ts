import { logWorkerEvent } from "../../lib/structured-log";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { shareRateQuoteChain } from "@shared/lib/onchain-supply-probe";
import {
  hasAuthoritativePriceRoute,
  isContractNavOnlyPrice,
  isContractNavSource,
} from "../../lib/authoritative-price-sources/route-capabilities";
import { isDefiLlamaContractQuoteExcluded } from "../../lib/defillama-contract-quote-exclusions";
import { pendingPriceChecks, type PeggedAsset } from "../../lib/pegged-asset";
import {
  validateCompositePricingSourceFreshness,
  validatePricingSourceFreshness,
  type ValidatePricingSourceFreshnessInput,
} from "../../lib/pricing-source-freshness";
import { chainlinkNavMaxOracleAgeSec } from "../../lib/chainlink-nav-freshness";

const CONTRACT_QUOTE_SOURCES = ["defillama-contract", "dexscreener-exact", "coingecko-onchain-address"];

/** Assets whose inherited price was withdrawn before a market quoted them (DEC-20261224-8). */
const WITHDRAWN_INHERITED_PRICE_IDS = new Set(["weusd-picwe"]);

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
export function hasRetiredPrice(asset: PeggedAsset, nowSec: number): boolean {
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
