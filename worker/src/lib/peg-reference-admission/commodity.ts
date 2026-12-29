import { getCommodityOuncesAtQuote } from "@shared/lib/commodity-median";
import type { DepegPricingAsset } from "./types";

type CommodityAsset = Pick<DepegPricingAsset, "id" | "commodityEntitlement">;

/** Resolve the token weight at the witness clock. Never borrow a receipt from another quote. */
export function resolveAssetCommodityOunces(
  asset: CommodityAsset | undefined, staticOunces: number | undefined, quoteObservedAtSec: number | null | undefined,
) {
  return getCommodityOuncesAtQuote(staticOunces, {
    assetId: asset?.id, commodityEntitlement: asset?.commodityEntitlement, quoteObservedAtSec,
  });
}

/** The shared commodity policy is the authority on which assets cannot use a static weight. */
export function requiresDatedEntitlement(id: string): boolean {
  return resolveAssetCommodityOunces({ id }, undefined, null) == null;
}
