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

/** [project, chain, pool_old with "$" for the raw id, raw id, registry id when spelled differently]. */
export const DEFILLAMA_POOL_OLD_CAPTURES: Array<[string, string, string, string, string?]> = [
  ["raydium-amm", "Solana", "$", "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv"],
  ["sushiswap-v3", "Ethereum", "$", "0x769db46f39c42ee7ad5f71f4167c47edd281e767"],
  ["mdex", "BSC", "$-Binance-DAI-USDT", "0x59b76b5d39370ba2aa7e723c639861266e85bfec"],
  ["fluid-dex", "Ethereum", "ethereum-$", "0x836951eb21f3df98273517b7249dceff270d34bf"],
  ["uniswap-v4", "OP Mainnet", "$-optimism-uniswap-v4", "0x97b8f2fcb02564fc0d4e89f13a780d2ed20540c49942cfb68a8e5a3ecbd72b92"],
  ["uniswap-v4", "Robinhood Chain", "$-robinhood-uniswap-v4", "0xfe2a80bb5618fd14984b92ca6d45bf5ba67443ddb1435e28b2e48df2fc1526cd"],
  ["balancer-v2", "Arbitrum", "$000000000000000000000016", "0x1533a3278f3f9141d5f820a184ea4b017fce2382"],
  ["ekubo", "Ethereum", "ekubo-0x1-0x$", "14aa86c5d3c41765bb24e11bd701-0x6fde3244f6fa747ae318aba6e982a4281febad4d22e3b134aa299a83a951895d", "0x00000000000014aa86c5d3c41765bb24e11bd701-0x6fde3244f6fa747ae318aba6e982a4281febad4d22e3b134aa299a83a951895d"],
  ["turbos", "Sui", "$", "0x6af03a561d3b7367fc549eb46d8d78af38fa0011514052f1ce4bcdec293e32bb"],
  ["ston.fi", "TON", "$-ton", "eqd8tj8xewb1spnre4d89yo3jl0w0eibnns4ibahaumdfize", "EQD8TJ8xEWB1SpnRE4d89YO3jl0W0EiBnNS4IBaHaUmdfizE"],
  ["dedust", "TON", "0:$-ton", "3e5ffca8ddfcf36c36c9ff46f31562aab51b9914845ad6c26cbde649d58a5588", "EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r"],
  ["rhea-dex", "Near", "rhea-dex-v2.ref-finance.near-$-near", "4179", "refv1-4179"],
];

/** DefiLlama yields rows. The fables row is the staked share of a V4 pool. */
export const DEFILLAMA_DEX_CAPTURES = {
  ray: { pool: "709f121d-d3b4-44da-b3d0-47bc16f5400b", project: "raydium-amm", chain: "Solana", tvlUsd: 5_333_055,
    underlyingTokens: ["So11111111111111111111111111111111111111112", SOLANA_USDC.address] },
  orca: { pool: "a5c85bc8-eb41-45c0-a520-d18d7529c0d8", project: "orca-dex", chain: "Solana", tvlUsd: 14_984_128,
    underlyingTokens: ["So11111111111111111111111111111111111111112", SOLANA_USDC.address] },
  fables: { pool: "ead44bac-2f4e-52ce-8990-9ff9ab787d7a", project: "fables", chain: "Robinhood Chain", tvlUsd: 550_030,
    underlyingTokens: ["0x0bd7d308f8e1639fab988df18a8011f41eacad73", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"] },
  v4: { pool: "0899ff3d-adc8-4dae-a516-a94998db3332", project: "uniswap-v4", chain: "Ethereum", tvlUsd: 100_125_999,
    underlyingTokens: ["0x6c3ea9036406852006290770bedfcaba0e23a0e8", "0xdc035d45d973e3ec169d2276ddab16f1e407384f"] },
};
/** The same rows' `pool_old` in the identity list. */
export const DEFILLAMA_DEX_POOL_OLD = {
  ray: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
  v4: "0xe63e32b2ae40601662f760d6bf5d771057324fbd97784fe1d3717069f7b75d45",
};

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
