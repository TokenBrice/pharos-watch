import { z } from "zod";

export const PRICE_SOURCE_HEALTH_BUCKET_KEYS = [
  "coingecko+defillama-list",
  "coingecko",
  "hive-native-cg",
  "coingecko-low-volume",
  "defillama",
  "defillama-list",
  "coingecko-mirror",
  "geckoterminal",
  "binance",
  "kraken",
  "bitstamp",
  "coinbase",
  "okx",
  "bitget",
  "bitvavo",
  "gate",
  "kucoin",
  "chainlink-market",
  "kava-pricefeed",
  "mento-fpmm",
  "mento-broker",
  "curve-onchain",
  "curve-oracle",
  "chainlink-nav",
  "superstate-liquidity",
  "jpmorgan-nav",
  "dex-promoted",
  "fluid-dex",
  "balancer-dex",
  "curve-dex",
  "curve-thin-onchain",
  "uniswap-v2-exact",
  "uniswap-v3-dex",
  "uniswap-v3-exact",
  "uniswap-v4-dex",
  "uniswap-v4-exact",
  "uniswap-v4-onchain",
  "hydration-stableswap",
  "raydium-dex",
  "orca-dex",
  "orca-exact",
  "meteora-dex",
  "pancakeswap-dex",
  "aerodrome-dex",
  "aerodrome-onchain",
  "aerodrome-exact",
  "velodrome-dex",
  "velodrome-onchain",
  "aero-dex",
  "jupiter",
  "jupiter-exact",
  "coinmarketcap",
  "dexscreener-exact",
  "dexscreener-address",
  "dexpaprika-address",
  "alchemy-address",
  "moralis-address",
  "birdeye-address",
  "coingecko-onchain-address",
  "dexscreener-search",
  "defillama-contract",
  "protocol-redeem",
  "protocol-redeem-cached-rate",
  "protocol-par",
  "zephyr-scanner",
  "pool-tvl-weighted",
  "cached",
  "missing",
] as const;

export type PriceSourceHealthBucketKey = (typeof PRICE_SOURCE_HEALTH_BUCKET_KEYS)[number];

export type PriceSourceDepthBucket = "0" | "1" | "2" | "3" | "4" | "5+";

const PRICE_SOURCE_DEPTH_BUCKETS = ["0", "1", "2", "3", "4", "5+"] as const;

const PriceSourceDepthDistributionSchema = z.record(
  z.enum(PRICE_SOURCE_DEPTH_BUCKETS),
  z.number(),
);
export type PriceSourceDepthDistribution = z.output<typeof PriceSourceDepthDistributionSchema>;

const PriceSourceHealthDistributionSchema = z.object({
  sourceDistribution: z.record(z.string(), z.number()),
  confidenceDistribution: z.object({
    high: z.number(),
    "single-source": z.number(),
    low: z.number(),
    fallback: z.number(),
  }),
  totalAssets: z.number(),
  /** Known circulating USD subtotal per confidence bucket; completeness is supplied separately. */
  confidenceMarketCapUsd: z.object({
    high: z.number(),
    "single-source": z.number(),
    low: z.number(),
    fallback: z.number(),
  }).optional(),
  /** Known circulating USD subtotal over priced rows. Absent on legacy snapshots. */
  pricedMarketCapUsd: z.number().optional(),
  supplyCoverage: z.object({
    complete: z.boolean(),
    observedCount: z.number().int().nonnegative(),
    unavailableCount: z.number().int().nonnegative(),
  }).optional(),
  /** Missing-price rows covered by a valid, unexpired price-gap acknowledgement review. Absent on legacy snapshots. */
  acknowledgedMissingCount: z.number().optional(),
  /** Missing rows inside a reviewed source-market closure; separate from acknowledgements. */
  scheduledClosureMissingCount: z.number().int().nonnegative().optional(),
});

export const PriceSourceHealthSchema = PriceSourceHealthDistributionSchema.extend({
  /** Active catalog only; absent active rows count as missing. Legacy totals retain full-cache scope. */
  active: PriceSourceHealthDistributionSchema.optional(),
  /** Active canonical assets grouped by candidate consensus source count. */
  sourceDepthDistribution: PriceSourceDepthDistributionSchema.optional(),
  lastSync: z.number(),
});
export type PriceSourceHealth = z.output<typeof PriceSourceHealthSchema>;
