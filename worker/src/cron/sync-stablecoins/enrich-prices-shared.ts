import { WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { PriceConfidence, PriceObservedAtMode, PriceSourceConfidenceProfile } from "@shared/types/price";
import type { StablecoinData } from "@shared/types/supply";
import type { FiatPremiumEvidence } from "../../lib/price-publish-policy";
import type { UpstreamKeysBySource } from "../../lib/price-consensus";
import type { PeggedAsset } from "../../lib/pegged-asset";
import { stampPriceMetadata } from "./price-metadata";

export type { PeggedAsset } from "../../lib/pegged-asset";

export interface RejectedSevereQuote {
  stablecoinId: string;
  price: number;
  referencePrice: number;
  deviationBps: number;
  volume24hUsd: number | null;
  observedAt: number | null;
  reason: string;
}

export function recordRejectedQuote(rows: RejectedSevereQuote[] | undefined, quote: RejectedSevereQuote): void {
  if (!rows || rows.length >= 10) return;
  if (rows.some((r) => r.stablecoinId === quote.stablecoinId && r.reason === quote.reason)) return;
  rows.push(quote);
}

export interface PriceValidationStats {
  rejectedSevereQuotes?: RejectedSevereQuote[];
  attempted: number;
  high: number;
  singleSource: number;
  cgOnly: number;
  low: number;
  cgMicroVolumeRejected?: number;
  cgVolumeUnavailable?: number;
  hiveDivergenceVetoed?: number;
  hiveVetoUnavailable?: number;
  /** Max `dex_prices.updated_at` observed when loading primary DEX lanes (identifies the hourly DEX publication). */
  dexGenerationAt?: number | null;
}

export interface PrimaryPriceResult extends Pick<StablecoinData, "priceQuoteBasis" | "upstreamKeys" | "pricePoolKeys"> {
  price: number;
  source: string;
  selectedSource?: string;
  priceEstimator?: "selected_source" | "cluster_median";
  confidence: PriceConfidence;
  dlPrice: number | null;
  cgPrice: number | null;
  candidateSources: string[];
  agreeSources: string[];
  disagreeSources?: string[];
  allPrices?: Record<string, number>;
  upstreamKeysBySource?: UpstreamKeysBySource;
  fiatPremiumEvidence?: FiatPremiumEvidence;
  observedAt?: number | null;
  observedAtMode?: PriceObservedAtMode | null;
  observedAtBySource?: Record<string, number | null>;
  observedAtModeBySource?: Record<string, PriceObservedAtMode | null>;
  priceSourceConfidenceProfile?: PriceSourceConfidenceProfile | null;
}

export function isFrozenAsset(asset: PeggedAsset): boolean {
  return asset.frozen === true || WORKER_FROZEN_IDS.has(asset.id);
}

export function hasMissingPrice(asset: PeggedAsset): boolean {
  return asset.price == null || typeof asset.price !== "number" || asset.price === 0;
}

export function applyResolvedPrice(
  asset: PeggedAsset,
  price: number,
  source: string,
  confidence: PriceConfidence,
  updatedAtSec: number | null = Math.floor(Date.now() / 1000),
  observedAtMode: PriceObservedAtMode = "local_fetch",
  syncedAtSec: number = Math.floor(Date.now() / 1000),
): void {
  asset.price = price;
  stampPriceMetadata(asset, source, confidence, updatedAtSec, observedAtMode, [source], undefined, syncedAtSec, source);
}

// DefiLlama returns the literal string "wrong" as the geckoId for assets whose
// CoinGecko id could not be resolved; treat that exact sentinel as unusable.
const INVALID_GECKO_ID_SENTINEL = "wrong";

export function isUsableGeckoId(geckoId: unknown): geckoId is string {
  return typeof geckoId === "string" && geckoId.length > 0 && geckoId !== INVALID_GECKO_ID_SENTINEL;
}
