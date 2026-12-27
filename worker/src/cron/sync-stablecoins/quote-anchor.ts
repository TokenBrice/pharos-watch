import type { PreConsensusAmmQuote } from "../../lib/primary-price-collector";
import { midDivergenceBps } from "../../lib/price-divergence";
import { PRICE_PROBE_MAX_AGE_SEC } from "@shared/types/price";
import type { PrimaryPriceResult } from "./enrich-prices-shared";

export type QuoteAssetId = PreConsensusAmmQuote["quoteAssetId"];
export const USD_ANCHOR_CROSS_VENUE_MAX_DIVERGENCE_BPS = 100;
export const ANCHOR_VENUES = ["bitstamp", "kraken", "coinbase"] as const;

export function freshMark(result: PrimaryPriceResult | undefined, source: string, now: number, maxAge = PRICE_PROBE_MAX_AGE_SEC) {
  const price = result?.allPrices?.[source];
  const at = result?.observedAtBySource?.[source];
  if (!price || !Number.isFinite(price) || price <= 0 || !at || !Number.isSafeInteger(at) ||
      result?.observedAtModeBySource?.[source] !== "upstream" || at > now || now - at > maxAge) return null;
  return { price, observedAt: at, venueKey: "venue:" + source };
}

// Any fresh book can veto, even if its venue cannot supply the conversion.
// The extremes bound every pairwise spread.
export function anchorBooksDisagree(prices: number[]): boolean {
  return prices.length > 1 && midDivergenceBps(Math.min(...prices), Math.max(...prices)) >
    USD_ANCHOR_CROSS_VENUE_MAX_DIVERGENCE_BPS;
}

export function vetoedQuoteAssets(
  primary: ReadonlyMap<string, PrimaryPriceResult> | undefined,
  now: number,
  waveVeto?: ReadonlySet<QuoteAssetId>,
): ReadonlySet<QuoteAssetId> {
  const vetoed = new Set(waveVeto);
  for (const id of ["usdc-circle", "usdt-tether"] as const) {
    const result = primary?.get(id);
    if (!result || vetoed.has(id)) continue;
    const prices = ANCHOR_VENUES.flatMap(source => {
      const mark = freshMark(result, source, now);
      return mark ? [mark.price] : [];
    });
    if (anchorBooksDisagree(prices)) vetoed.add(id);
  }
  return vetoed;
}
