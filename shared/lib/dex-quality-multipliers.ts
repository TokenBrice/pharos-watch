// Runtime-neutral liquidity-score quality tables. The Worker scorer and the
// generated documentation contracts read the same values (ADR-2).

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

/** Quality multipliers for GT-only pools, keyed by DEX ID prefix. First match wins: list a longer prefix before its shorter one. */
export const GT_DEX_QUALITY: [string, number][] = [
  ["balancer", 0.7],
  ["velodrome", 0.7],
  ["velodrome-slipstream", 0.7],
  ["aerodrome-slipstream", 0.7],
  ["aero-slipstream", 0.7],
  ["meteora", 0.7],
  ["pancakeswap-v3", 0.5],
  ["pancakeswap-v2", 0.3],
  ["pancakeswap_v2", 0.3], // CoinGecko and GeckoTerminal spelling on BNB Chain
  ["pancakeswap", 0.5],
  ["trader-joe", 0.5],
  ["sushiswap-v3", 0.5],
  ["camelot-v3", 0.5],
  ["maverick", 0.5],
  ["ambient", 0.5],
  ["sushiswap", 0.3],
];
