import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import type { PegSummaryCoin } from "@shared/types/peg";
import { canCarryPriceChecks, type PegAssetBase } from "@shared/types/price";

export const SOURCE_DEPTH_TARGET = 3;

export type PriceSourceQuote = Pick<PegAssetBase,
  | "consensusSources" | "priceConfidence" | "price" | "priceSource"
  | "priceObservedAtMode" | "priceObservedAt" | "priceUpdatedAt" | "priceSyncedAt"
> & Pick<PegSummaryCoin, "currentPriceUnavailable" | "priceChecks">;

/** Count each source once, without turning a market comparison into a candidate or a vote. */
export function readPriceSources(quote: PriceSourceQuote, candidates: string[] | null | undefined = quote.consensusSources) {
  // The schema checks freshness at comparison time. A receipt predating this quote belongs to an older update.
  const quoteAt = Math.max(quote.priceObservedAt ?? quote.priceUpdatedAt ?? 0, quote.priceSyncedAt ?? 0);
  const checks = quote.priceChecks && !quote.currentPriceUnavailable && isObservedPrice(quote) && canCarryPriceChecks(quote)
    ? quote.priceChecks.filter((check) => check.checkedAt >= quoteAt)
    : [];
  const names = candidates == null ? undefined : [...new Set([...candidates, ...checks.map((check) => check.source)])];
  return { names, checks };
}
