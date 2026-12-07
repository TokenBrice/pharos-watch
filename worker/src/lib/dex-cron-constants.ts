import { CRON_INTERVALS, DEX_LIQUIDITY_STAGE_LEAD_SEC } from "@shared/lib/cron-jobs";


/** Minimum per-pool liquidity required for a DEX price observation to be stored. */
export const DEX_PRICE_OBSERVATION_MIN_TVL_USD = 50_000;

/** Minimum quoted depth for a protocol to enter primary consensus. */
export const DEX_PROTOCOL_SOURCE_MIN_TVL_USD = 50_000;

/**
 * UI-facing peg-summary DEX price check freshness window.
 * `dex_prices.updated_at` is stamped with the hourly DEX source-stage clock,
 * so allow two producer intervals plus the stage lead before hiding the DEX
 * cross-check column data.
 */
export const DEX_PRICE_CHECK_FRESHNESS_SEC =
  CRON_INTERVALS["sync-dex-liquidity"] * 2 + DEX_LIQUIDITY_STAGE_LEAD_SEC;

/** Minimum aggregate DEX source TVL required before showing a UI-facing DEX price check. */
export const DEX_PRICE_CHECK_UI_MIN_TVL_USD = 250_000;

/** DexScreener minimum liquidity threshold in USD for pool validation */
export const DEXSCREENER_MIN_LIQUIDITY_USD = 50_000;

/** CoinGecko Onchain `/tokens/{address}/pools` page size and scan ceiling. */
export const CG_ONCHAIN_TOKEN_POOLS_PAGE_SIZE = 20;
export const CG_ONCHAIN_TOKEN_POOLS_MAX_PAGES = 3;
/**
 * DEX Core Constants — Reusable across any DEX operation
 *
 * Quality multipliers, symbol normalization, composite pool names,
 * blocked DEX IDs, DEX symbol aliases.
 *
 * Cron-specific config (subgraph URLs, rate limits, TVL factors):
 * see ../cron/dex-liquidity/constants.ts
 */

export const GT_API_BASE = "https://api.geckoterminal.com/api/v2";

/**
 * Price evidence never inherits the inventory horizon: a staged row older than
 * this contributes decayed TVL but no price observation and no retained-pool
 * price, so dex_prices, DDR and peg-summary only ever see day-fresh prices.
 */
export const STAGED_POOL_PRICE_MAX_AGE_HOURS = 24;

/**
 * Guarded exact Uniswap V2 pool policy thresholds (single authority, R5).
 * Reuses the $50,000 DEX observation TVL floor, adds a $20,000 per-side USD
 * floor to enforce two-sided depth without creating a 0.3%-fee cliff at $50k
 * total TVL, caps positive balance-vs-reserve drift at 50 bps (strictly
 * rejecting balance < reserve deficits), caps `blockTimestampLast` age at 24h
 * (`STAGED_POOL_PRICE_MAX_AGE_HOURS`), and matches sibling exact-pool 500-bps
 * sell-impact protection on canonical 0.30%-fee constant-product quotes.
 */
export const UNISWAP_V2_EXACT_POOL_GUARD = {
  minTvlUsd: DEX_PRICE_OBSERVATION_MIN_TVL_USD,
  minSideLiquidityUsd: 20_000,
  maxReserveBalanceDriftBps: 50,
  maxLastTradeAgeSec: STAGED_POOL_PRICE_MAX_AGE_HOURS * 3600,
  maxQuoteImpactBps: 500,
  feeNumerator: 997n,
  feeDenominator: 1000n,
} as const;

/**
 * Pool-type-adjusted TVL multipliers for liquidity score quality weighting.
 * Values are expert-judgment calibration, not measured slippage; last table
 * change 2026-09-23, last reviewed 2026-08-19 (Liquidity v6 Phase 2).
 */
export const QUALITY_MULTIPLIERS: Record<string, number> = {
  "curve-stableswap-high-a": 1.0,
  "curve-stableswap": 0.85,
  "curve-cryptoswap": 0.5,
  "uniswap-v3-1bp": 1.1,
  "uniswap-v3-5bp": 0.85,
  "uniswap-v3-30bp": 0.4,
  // PancakeSwap V3 tiers: 1/5/25/30/100 bp. 25bp sits between 5bp stable and 30bp
  // generic; 100bp is a wide volatile tier that should score below 30bp.
  "pancakeswap-v3-1bp": 1.1,
  "pancakeswap-v3-5bp": 0.85,
  "pancakeswap-v3-25bp": 0.7,
  "pancakeswap-v3-30bp": 0.4,
  "pancakeswap-v3-100bp": 0.25,
  "pancakeswap-stableswap": 0.85,
  "meteora-dlmm": 0.85,
  "aerodrome-slipstream-1bp": 1.1,
  "aerodrome-slipstream-5bp": 0.85,
  "aerodrome-slipstream-30bp": 0.4,
  "velodrome-slipstream-1bp": 1.1,
  "velodrome-slipstream-5bp": 0.85,
  "velodrome-slipstream-30bp": 0.4,
  // Slipstream fees above 30 bp (reviewed 100 bp tier) stay on the documented
  // 30bp+ 0.4x policy; without these entries the exact lookup silently fell
  // through to the generic 0.3x bucket.
  "aerodrome-slipstream-100bp": 0.4,
  "velodrome-slipstream-100bp": 0.4,
  // Aero (merged Aerodrome/Velodrome) Slipstream V3 and basic pools keep the
  // Aerodrome tiers; the bucket is the tick spacing's base fee, not the hook's
  // dynamic per-swap fee.
  "aero-slipstream-1bp": 1.1,
  "aero-slipstream-5bp": 0.85,
  "aero-slipstream-30bp": 0.4,
  "aero-slipstream-100bp": 0.4,
  "aero-stable": 0.85,
  "aero-volatile": 0.4,
  "fluid-dex": 0.85,
  "raydium-clmm": 0.85,
  "raydium-amm": 0.4,
  "orca-whirlpool": 0.85,
  "aerodrome-stable": 0.85,
  "aerodrome-volatile": 0.4,
  "balancer-stable": 0.85,
  "balancer-weighted": 0.4,
  "generic": 0.3,
  "orderbook": 0.6,
};

/** Quality multipliers for GT-only pools, keyed by DEX ID prefix */
export const GT_DEX_QUALITY: [string, number][] = [
  ["balancer", 0.7],
  ["velodrome", 0.7],
  ["velodrome-slipstream", 0.7],
  ["aerodrome-slipstream", 0.7],
  ["aero-slipstream", 0.7],
  ["meteora", 0.7],
  ["pancakeswap-v3", 0.5],
  ["pancakeswap", 0.5],
  ["trader-joe", 0.5],
  ["sushiswap-v3", 0.5],
  ["camelot-v3", 0.5],
  ["maverick", 0.5],
  ["ambient", 0.5],
  ["pancakeswap-v2", 0.3],
  ["sushiswap", 0.3],
];

/** Well-known USD-pegged tokens used as reference prices in Uni V3 pool observations */
const USD_REFERENCE_SYMBOLS = new Set([
  "USDC", "USDT", "DAI", "BUSD", "TUSD", "USDP", "GUSD", "LUSD", "FRAX",
]);

const DEX_SYMBOL_ALIASES: Record<string, string> = {
  "USD\u20ae": "USDT",
  "USD₮0": "USDT",
  "USDT0": "USDT",
  "AUSDC": "USDC",
  "AUSDT": "USDT",
  "USDBC": "USDC",
  "USDC.E": "USDC",
  "USDT.E": "USDT",
};

export function normalizeDexSymbol(symbol: string | null | undefined): string {
  if (typeof symbol !== "string") return "";
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return "";
  return DEX_SYMBOL_ALIASES[normalized] ?? normalized;
}

export function isUsdReferenceSymbol(symbol: string): boolean {
  return USD_REFERENCE_SYMBOLS.has(normalizeDexSymbol(symbol));
}

/** Well-known composite pool names → constituent symbols */
export const COMPOSITE_POOL_NAMES: Record<string, string[]> = {
  "3pool": ["DAI", "USDC", "USDT"],
  "3crv": ["DAI", "USDC", "USDT"],
  "3CRV": ["DAI", "USDC", "USDT"],
  "fraxbp": ["FRAX", "USDC"],
  "FRAXBP": ["FRAX", "USDC"],
};

/**
 * Explicitly blocked DEX slugs: dead/deprecated protocols not yet flagged by
 * DeFiLlama, and non-AMM venues whose provider-reported "pool" reserves are not
 * executable depth. `near-intents` is the NEAR Intents settlement verifier:
 * GeckoTerminal/CoinGecko Onchain price every pair from the `intents.near`
 * contract's shared custody of the quote asset, not from a pool of the pair.
 * `balancer-v3-*` ids name chains whose Balancer v3 Vault is paused under the
 * BIP-928 winddown (`isVaultPaused() == true`, read 2026-12-05): swaps revert,
 * so indexed reserves are not exit depth. Ethereum's v3 Vault and v2 pools are
 * not paused and stay admitted.
 */
const BLOCKED_DEX_IDS = new Set([
  "retro",
  "retro-finance",
  "retro-finance-v3",
  "bunni",
  "near-intents",
  "balancer-v3-arbitrum",
  "balancer-v3-avalanche",
  "balancer-v3-base",
  "balancer-v3-gnosis",
  "balancer-v3-hyperevm",
  "balancer-v3-monad",
  "balancer-v3-optimism",
  "balancer-v3-plasma",
]);

const BLOCKED_DEX_PREFIXES = ["bunni-"];

export function isBlockedDexId(dexId: string | null | undefined): boolean {
  if (typeof dexId !== "string") return false;
  const normalized = dexId.trim().toLowerCase();
  if (!normalized) return false;
  return BLOCKED_DEX_IDS.has(normalized) || BLOCKED_DEX_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Balance ratio seen from the tracked coin's side (v7.2). A pool holding no
 * more than its target share of the coin scores 1: extra counter-asset is
 * more exit depth, not less. Above target, it is the rest of the pool's
 * normalised share over the coin's (two equal-weight coins: the other
 * reserve over the coin's). Null when the shares are not a measurement.
 */
export function trackedSideBalanceRatio(share: number, targetShare: number): number | null {
  if (!(share >= 0 && share <= 1) || !(targetShare > 0 && targetShare < 1)) return null;
  if (share <= targetShare) return 1;
  return (1 - share) / (1 - targetShare) / (share / targetShare);
}
