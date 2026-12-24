import { z } from "zod";

/** One CoinGecko `/simple/price` quote; callers validate each entry separately. */
export const CoinGeckoSimplePriceEntrySchema = z.object({
  usd: z.number(),
  usd_24h_vol: z.number().nullable().optional(),
  last_updated_at: z.number().optional(),
});

/**
 * CoinGecko `/simple/price?ids=...&vs_currencies=usd&include_last_updated_at=true`
 * envelope. Entries stay unknown so one malformed quote is quarantined per key
 * instead of rejecting its siblings.
 */
export const CoinGeckoSimplePriceSchema = z.record(z.string(), z.unknown());
