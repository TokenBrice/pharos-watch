import { MIN_PEER_MEDIAN_CONTRIBUTORS } from "./peg-reference-trust";
import { bucketTimestampToUtcDay, findAsOfSnapshot } from "./rate-series";
import { getReferenceMarketClosureStart } from "./reference-market-hours";
import { median } from "./stats";
import { HOUR_SECONDS } from "./time-constants";
import type { StablecoinData } from "../types/supply";

const XAGM_ENTITLEMENT_MAX_QUOTE_SKEW_SEC = 6 * HOUR_SECONDS;

export type CommodityPeg = "GOLD" | "SILVER";

export type CommodityQuoteUnit = {
  assetId?: string;
  commodityEntitlement?: StablecoinData["commodityEntitlement"];
  quoteObservedAtSec?: number | null;
  /** Opt-in for secondary DEX cross-checks whose quote clock differs from primary `quoteObservedAtSec`. */
  allowSameDayAsOf?: boolean;
};

/** Matrixdock adjusts the represented weight daily. Replay must not borrow a later block. */
export function getCommodityOuncesAtQuote(staticOunces: number | undefined, unit?: CommodityQuoteUnit): number | null {
  if (unit?.assetId !== "xagm-matrixdock") return staticOunces ?? 1;
  const entitlement = unit.commodityEntitlement;
  const quoteAt = unit.quoteObservedAtSec;
  if (!entitlement || quoteAt == null || !Number.isSafeInteger(quoteAt) || quoteAt <= 0
    || !Number.isSafeInteger(entitlement.observedAtSec) || entitlement.observedAtSec <= 0
    || entitlement.source !== "matrixdock-frs" || typeof entitlement.generation !== "string"
    || !/^ethereum:[1-9]\d*$/.test(entitlement.generation)
    || entitlement.observedAtSec > quoteAt
    || bucketTimestampToUtcDay(entitlement.observedAtSec) !== bucketTimestampToUtcDay(quoteAt)
    || !Number.isFinite(entitlement.ozPerToken) || entitlement.ozPerToken <= 0) return null;
  if (!unit.allowSameDayAsOf) {
    if (entitlement.quoteObservedAtSec !== quoteAt) return null;
  } else if (entitlement.quoteObservedAtSec !== undefined) {
    if (!Number.isSafeInteger(entitlement.quoteObservedAtSec)
      || entitlement.quoteObservedAtSec <= 0
      || entitlement.quoteObservedAtSec < entitlement.observedAtSec
      || bucketTimestampToUtcDay(entitlement.quoteObservedAtSec) !== bucketTimestampToUtcDay(quoteAt)
      || Math.abs(quoteAt - entitlement.quoteObservedAtSec) > XAGM_ENTITLEMENT_MAX_QUOTE_SKEW_SEC) {
      return null;
    }
  }
  return entitlement.ozPerToken;
}

export interface CommodityMedianSource {
  assetId: string;
  sourceId: string;
  commodityOunces?: number;
  prices: readonly CommodityPricePoint[];
}

export function findCommodityPeerMedian(
  sources: readonly CommodityMedianSource[],
  subjectId: string,
  atSec: number,
  maxAgeSec: number,
) {
  const peers = new Map<string, { rate: number; timestamp: number; assetId: string }>();
  const seenAssets = new Set<string>();
  const subjectSource = sources.find((source) => source.assetId === subjectId)?.sourceId;
  const closureStart = getReferenceMarketClosureStart("metal", atSec);
  for (const source of sources) {
    if (!source.sourceId.trim() || source.assetId === subjectId || source.sourceId === subjectSource || peers.has(source.sourceId)
      || seenAssets.has(source.assetId) || (source.assetId !== "xagm-matrixdock" && source.commodityOunces == null)) continue;
    const point = findAsOfSnapshot(source.prices, atSec, (entry) => entry.timestamp, maxAgeSec);
    if (!point || !Number.isSafeInteger(point.timestamp) || point.timestamp <= 0
      || (closureStart != null && point.timestamp < closureStart)) continue;
    const ounces = getCommodityOuncesAtQuote(source.commodityOunces, {
      assetId: source.assetId, commodityEntitlement: point.commodityEntitlement, quoteObservedAtSec: point.timestamp,
    });
    if (ounces == null || !Number.isFinite(ounces) || ounces <= 0) continue;
    const rate = point.price / ounces;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    peers.set(source.sourceId, { rate, timestamp: point.timestamp, assetId: source.assetId });
    seenAssets.add(source.assetId);
  }
  if (peers.size < MIN_PEER_MEDIAN_CONTRIBUTORS) return null;
  const observations = [...peers.values()];
  return {
    usdPerUnit: median(observations.map((peer) => peer.rate))!,
    observedAtSec: Math.min(...observations.map((peer) => peer.timestamp)),
    contributors: observations.map((peer) => peer.assetId),
    contributorEvidence: [...peers].map(([provenanceKey, peer]) => ({
      assetId: peer.assetId, observedAtSec: peer.timestamp, provenanceKey, derivation: "spot-derived" as const,
      observedAtMode: "upstream" as const,
    })),
  };
}

export interface CommodityPricePoint {
  timestamp: number;
  price: number;
  commodityEntitlement?: StablecoinData["commodityEntitlement"];
}
