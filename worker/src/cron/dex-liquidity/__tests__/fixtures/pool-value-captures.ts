/** Provider rows recorded on 2026-12-23 for the liquidity v7.68 pool-value and pool-identity suites. */

export const SOLANA_USDC = { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 };
export const SOLANA_TRX = { address: "GbbesPbaYh5uiAZSYNXTc7w9jty1rpg3P9L4JeN4LkKc", symbol: "TRX", decimals: 6 };
/** Raydium concentrated list. HOME, XRP and SLX have no DefiLlama price. */
export const RAYDIUM_CAPTURES = [
  { id: "HUu2bkwKjnoHXvGXFLYfjrysbxAnDLwTiY2FnhFWh2UX", tvl: 73_732_020.37, mintAmountA: 9_974_923_807.40311, mintAmountB: 19_547.651552,
    mintA: { address: "AVdJMMUi4MmdiAZaQGCQ6xCUYY1F53XQqhtXCi1wwpGK", symbol: "HOME", decimals: 6 }, mintB: SOLANA_USDC },
  { id: "HpgV2jnzgrGfrZjeZGkHgTnEgRFAhtzCVuk3BRFTFJwk", tvl: 11_940_166.53, mintAmountA: 1_505_996.517393, mintAmountB: 32_856_887.404484,
    mintA: SOLANA_USDC, mintB: SOLANA_TRX },
  { id: "F9vVRg1uMyh2a3gHcpfuCGcTePRsNi7H7cvKgB8D48gN", tvl: 1_133_861.34, mintAmountA: 816_247.754007, mintAmountB: 2_245.674654,
    mintA: { address: "Wy4hiznF7n8sR64mUxSijWZawxTWzM27aEpYBsNt4W5", symbol: "XRP", decimals: 6 }, mintB: SOLANA_USDC },
  { id: "CjEgLVLZ4VrXz4cogfwmNrx9khyp93NYpwqdCYpwjKko", tvl: 8_543.01, mintAmountA: 998_589_831.265746, mintAmountB: 8_543.013084,
    mintA: { address: "4nPfmJQFA6SU2DsBGVYGG3o4ywr9mCBFMW16UvLVXQK4", symbol: "SLX", decimals: 6 }, mintB: SOLANA_USDC },
];

/** CoinGecko pools/multi rows with the DefiLlama price of the other token. */
export const COINGECKO_VALUE_CAPTURES = [
  { chain: "bsc", usdt: "0x55d398326f99059ff775485246999027b3197955", other: "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c", dex: "pancakeswap-v3-bsc",
    pool: "0x46cf1cf8c69595804ba91dfdd8d6b960c9b0a7c4", reserve: "13052142.5926", balances: ["2187381.68812248", "229.270719633418"], price: 47_678.3261354414 },
  { chain: "celo", usdt: "0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e", other: "0xc5ebea9984c485ec5d58ca5a2d376620d93af871", dex: "uniswap_v3_celo",
    pool: "0x899f68521196b4db5e3525e8ce1695efa9b05533", reserve: "4712969.3671", balances: ["70.991335", "56.819510132438"], price: 1.1585263380690185 },
  { chain: "tempo", usdt: "0x20c0000000000000000000000000000000000000", other: "0x20c0000000000000000000006a37da5c996874be", dex: "tempo",
    pool: "0x0e97fc372f446f247f99ba27614fb2ec87a502a765dedf7e20890909189eed2f", reserve: "4781613.2659", balances: ["631169.530644", "4150655.143102"], price: 1 },
];

/**
 * CoinGecko pools/multi rows around the reserve floor: chain, pool, tracked token, other token, reserve,
 * balances, tracked price. The last two are made: no reserve at all, and an empty tracked side beside a large one.
 */
export const COINGECKO_FLOOR_CAPTURES = [
  ["robinhood", "0xdbf45b6369ed6d0a31156ebca6ddf5d31caf878360972b89fea603c03ef40fd3", "0x5fc5360d0400a0fd4f2af552add042d716f1d168", "0xbeab932cf167c4e1e72d3655f5f23411265229e3", "0.0", ["0.0", "0.0"], "1.0016141683"],
  ["robinhood", "0xa5620c013c8bd1f01d03c08f783f92295ca7ea290041a592c71af0947dd56f8f", "0x5fc5360d0400a0fd4f2af552add042d716f1d168", "0xc8a7d9eb15d4ff437a21dd7fd2469b30b82e918c", "32.5283", ["17.269545", "17.269545"], "1.00063859841491"],
  ["rise", "0xcbc0c0d2782f97077a6309e28b9b70dc73a934d2", "0xe436820ba0c69702c1d3e601d421c0ef38262739", "0x62b7f5a5be488ea58f660c5aff465647213bc6e9", "0.0", ["3969981.432831", "3969981.432831"], "0.934509866258757"],
  ["rise", "0xad00000000000000000000000000000000000001", "0xe436820ba0c69702c1d3e601d421c0ef38262739", "0xee00000000000000000000000000000000000001", null, ["0.0", "0.0"], "1"],
  ["rise", "0xad00000000000000000000000000000000000002", "0xe436820ba0c69702c1d3e601d421c0ef38262739", "0xee00000000000000000000000000000000000002", "0.0", ["0.0", "3969981.432831"], "1"],
] as const;

/** Curve 3pool and its three tokens on Ethereum. */
export const CURVE_THREE_POOL = {
  THREE_POOL: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7", DAI: "0x6b175474e89094c44da98b954eedeac495271d0f",
  USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7",
};

/** Registry rows (2026-12-22) of two pair views of one Ref Finance pool. */
const REF_FINANCE_VIEW = {
  chain: "near", stablecoin_id: "dai-makerdao", protocol: "rhea-finance", dex_id: "rhea-finance",
  quote_token: "6b175474e89094c44da98b954eedeac495271d0f.factory.bridge.near",
};
export const REF_FINANCE_VIEW_CAPTURES = [
  { ...REF_FINANCE_VIEW, pool_id: "near:refv1-1910:1", tvl_usd: 1_289_542.76, base_token: "dac17f958d2ee523a2206206994597c13d831ec7.factory.bridge.near" },
  { ...REF_FINANCE_VIEW, pool_id: "near:refv1-1910:2", tvl_usd: 1_301_281.13, base_token: "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.factory.bridge.near" },
];

/** Registry rows that CoinGecko's token endpoint stored without a fee. */
export const REGISTRY_FEE_CAPTURES = {
  usd1: { chain: "bsc", pool_id: "bsc:0x9c4ee895e4f6ce07ada631c508d1306db7502cce", dex_id: "pancakeswap-v3-bsc", symbol: "USD1 / USDT 0.01%",
    tvl_usd: 5_232_547.3519, quality_multiplier: 0.5 },
  uusd: { chain: "bsc", stablecoin_id: "uusd-anything-labs", pool_id: "bsc:0xa56961d2ea267b318640d9407be5bee7a600b8dc", dex_id: "pancakeswap_v2",
    symbol: "META / UUSD", tvl_usd: 7_968_330.6613, quality_multiplier: 0.5, pool_type: "cg-amm" },
  ousd: { chain: "base", stablecoin_id: "usdc-circle", pool_id: "base:0xdf5bde0fc414fcd1f803c9d1b52ebbb4db5982d8dca5316ae06b467e06fc429a",
    dex_id: "uniswap-v4-base", symbol: "OUSD / USDC 0.01%", tvl_usd: 5_964_258.0041, quality_multiplier: 0.3, pool_type: "cg-concentrated",
    base_token: "0xb2000000000000000000002feb517dfec7415344", quote_token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
};
