import type { PegAssetBase } from "@shared/types/price";
import type { StablecoinData } from "@shared/types/supply";
import type { DexPriceRow } from "../depeg-helpers";

type PriceLineage = Pick<DexPriceRow, "pricePoolKeys" | "upstreamKeys">;
export type DepegPricingAsset = PegAssetBase & PriceLineage &
  Pick<StablecoinData, "commodityEntitlement" | "parityQuoteUnit" | "priceQuoteBasis">;

export interface DexPoolChallenger extends PriceLineage {
  price: number;
  tvlUsd: number;
  volume24hUsd?: number;
  lastTradeAt?: number;
  protocol: string;
  chain: string;
  observedAt?: number;
  sourceFamily?: string;
}
