import { MENTO_CALENDAR_REVIEW_DEADLINE_SEC } from "@shared/lib/reference-market-hours";
export interface StablecoinPublicationWaiver {
  stablecoinId: string;
  owner: string;
  reason: string;
  expiresAt: number;
}

/** Policy cap enforced on each price-gap review window (31 days max). */
export const STABLECOIN_PRICE_GAP_REVIEW_MAX_DURATION_SEC = 31 * 86_400;

/** Dated, owned, expiring review acknowledging one stablecoin's missing live price (never waives depegs or hides the gap). */
export interface StablecoinPriceGapReview {
  stablecoinId: string;
  owner: string;
  reason: string;
  /** Keep normal provider priority and short-interval recovery while acknowledging the warning. */
  alertOnly?: true;
  /** Dated public evidence for the review (https URLs only). */
  sources: string[];
  /** Unix seconds. */
  reviewedAt: number;
  /** Unix seconds; policy caps acknowledgement at <= 31 days per review. */
  expiresAt: number;
}

/** Active publication omissions are not silently waived; missing live prices use dated `STABLECOIN_PRICE_GAP_REVIEWS`. */
export const STABLECOIN_PUBLICATION_WAIVERS: readonly StablecoinPublicationWaiver[] = [];

/** Census-only reviews for off-catalog PSI historical members; never active-price coverage. */
export const PSI_HISTORICAL_PRICE_GAP_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "ust-terra",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24: CoinGecko USTC lacks corroborated DEX parity (Shuttle wrappers diverge and exchangeability is unverified); recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=terrausd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/terrausd/tickers",
      "https://stablecoins.llama.fi/stablecoin/3",
      "https://coins.llama.fi/prices/current/coingecko:terrausd",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0xa47c8bf37f92abed4a126bda807a7b7498661acd",
      "https://api.dexscreener.com/token-pairs/v1/bsc/0x23396cf899ca06c4472205fc903bdb4de249d6fc",
      "https://raw.githubusercontent.com/terra-money/shuttle/main/TERRA_ASSET.md",
      "https://classic-bridge.terra.money/",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
];

/** Reviewed price-gap acknowledgements for active stablecoins with no admissible price lane (<= 31d cap; re-arms on expiry). */
export const STABLECOIN_PRICE_GAP_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "krwq-iq",
    owner: "ops",
    alertOnly: true,
    reason:
      "DEC-20261228-8 (2026-12-28): CoinGecko low-volume outlier (>5% off KRW reference) rejected; normal discovery continues until expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=krwt&vs_currencies=usd&include_last_updated_at=true&include_24hr_vol=true",
      "https://pharos.watch/stablecoin/krwq-iq/",
    ],
    reviewedAt: Date.UTC(2026, 11, 28, 0, 4) / 1000,
    expiresAt: Date.UTC(2027, 0, 4) / 1000,
  },
  {
    stablecoinId: "jpyt-dephaser",
    owner: "ops",
    alertOnly: true,
    reason:
      "DEC-20261228-8 (2026-12-28): CoinGecko quote stale (>15m) on negligible volume; normal discovery continues until expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=dephaser-jpy&vs_currencies=usd&include_last_updated_at=true&include_24hr_vol=true",
      "https://pharos.watch/stablecoin/jpyt-dephaser/",
    ],
    reviewedAt: Date.UTC(2026, 11, 28, 0, 4) / 1000,
    expiresAt: Date.UTC(2027, 0, 4) / 1000,
  },
  {
    stablecoinId: "dllr-sovryn",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24 (#2322): CoinGecko frozen since 2026-11-06, no DL/DEX pools, and Mynt conversions remain halted; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sovryn-dollar/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sovryn-dollar,rsk:0xc1411567d2670e24d9c4daaa7cda95686e1250aa",
      "https://stablecoins.llama.fi/stablecoin/160",
      "https://api.dexscreener.com/token-pairs/v1/rootstock/0xc1411567d2670e24d9c4daaa7cda95686e1250aa",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xc1411567d2670e24d9c4daaa7cda95686e1250aa/pools",
      "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
  {
    stablecoinId: "gbpe-monerium",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19: CoinGecko frozen since 2026-11-18, no DL quote, and Gnosis DEX pools sit below the $50K floor; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/monerium-gbp-emoney/tickers",
      "https://coins.llama.fi/prices/current/coingecko:monerium-gbp-emoney,xdai:0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.dexscreener.com/token-pairs/v1/xdai/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.geckoterminal.com/api/v2/networks/xdai/tokens/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053/pools",
      "https://help.monerium.com/article/12-gbpe-ibans",
    ],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 3) / 1000,
  },
  {
    stablecoinId: "fusd-finchain",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24: no CoinGecko listing, DL price null, and no exact-contract DEX pools despite live FinChain supply; recheck by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/390",
      "https://coins.llama.fi/prices/current/ethereum:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,avalanche:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,sonic:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,monad:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.coingecko.com/api/v3/search?query=finchain",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.dexscreener.com/token-pairs/v1/avalanche/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.finchain.global/api/v0/fusd-data",
      "https://fusd.finchain.global/",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
  {
    stablecoinId: "xusd-babelfish",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24: CoinGecko frozen since 2026-10-31 and no DL/DEX pools after Sovryn delisting; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=xusd-babelfish&vs_currencies=usd&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/xusd-babelfish/tickers",
      "https://coins.llama.fi/prices/current/coingecko:xusd-babelfish,rsk:0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f/pools",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
  {
    stablecoinId: "sbold-k3-capital",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24 (#2106): K3 vault paused with convertToAssets()=0 and no admissible market quotes; keep supply hold and recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sbold-by-k3-capital&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sbold-by-k3-capital/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sbold-by-k3-capital,ethereum:0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x50bd66d59911f5e086ec87ae43c811e0d059dd11/pools",
      "https://etherscan.io/block/26700019",
      "https://github.com/TokenBrice/pharos-watch/issues/2106",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
  {
    stablecoinId: "moveusd-cfx",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-24 (#1921, #2056): Orca pool fails the executable-depth guard and DL/CG report no quote; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=cfx-moveusd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.orca.so/v2/solana/pools/63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh",
      "https://stablecoins.llama.fi/stablecoin/389",
      "https://solscan.io/token/3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm",
      "https://github.com/TokenBrice/pharos-watch/issues/2056",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 11, 47) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 11, 47) / 1000,
  },
  {
    stablecoinId: "tryb-bilira",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-25 (DEC-20261225-6 D1): CoinGecko stale with zero tickers, DL null, and DEX pools sub-floor; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=bilira&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/bilira/tickers",
      "https://stablecoins.llama.fi/stablecoin/300",
      "https://coins.llama.fi/prices/current/coingecko:bilira,ethereum:0x2c537e5624e4af88a7ae4060c022609376c8d0eb,avalanche:0x564a341df6c126f90cf3ecb92120fd7190acb401,polygon:0x4fb71290ac171e1d144f7221d882becac7196eb5,solana:A94X2fRy3wydNShU4dRaDyap2UuoeWJGWyATtyp61WZf,bsc:0xc1fdbed7dac39cae2ccc0748f7a80dc446f6a594",
      "https://api.dexscreener.com/token-pairs/v1/avalanche/0x564a341df6c126f90cf3ecb92120fd7190acb401",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x2c537e5624e4af88a7ae4060c022609376c8d0eb",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x2c537e5624e4af88a7ae4060c022609376c8d0eb/pools",
      "https://api.geckoterminal.com/api/v2/networks/avax/tokens/0x564a341df6c126f90cf3ecb92120fd7190acb401/pools",
    ],
    reviewedAt: Date.UTC(2026, 11, 25, 17, 0) / 1000,
    expiresAt: Date.UTC(2027, 0, 15, 17, 0) / 1000,
  },
  {
    stablecoinId: "hbd-hive",
    owner: "ops",
    reason:
      "Reviewed 2026-12-25 (DEC-20261225-6 D1, #2838): CoinGecko frozen and DL missing; Hive internal market intermittently falls below admission floor.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=hive_dollar&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/hive_dollar/tickers",
      "https://coins.llama.fi/prices/current/coingecko:hive_dollar",
      "https://hive.io/hbd/",
    ],
    reviewedAt: Date.UTC(2026, 11, 25, 17, 0) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 17, 0) / 1000,
  },
  {
    stablecoinId: "iusd-initia",
    owner: "ops",
    reason:
      "Reviewed 2026-12-24 (#2815): Initia chain halted with drained vault, CoinGecko stale/anomalous, and DL contract quote excluded; recheck by expiry.",
    sources: [
      "https://initia-rpc.polkachu.com/status",
      "https://rpc.initia.xyz/status",
      "https://api.coingecko.com/api/v3/simple/price?ids=iusd-2&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/iusd-2/tickers",
      "https://coins.llama.fi/prices/current/initia:0x6c69733a9e722f3660afb524f89fce957801fa7e4408b8ef8fe89db9627b570e",
      "https://x.com/initia/status/2133209890445463918",
      "https://github.com/TokenBrice/pharos-watch/issues/2815",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 10, 50) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 10, 50) / 1000,
  },
  {
    stablecoinId: "idrt-rupiah-token",
    owner: "ops",
    reason:
      "Reviewed 2026-12-24 (DEC-20261224-5, #2792): CoinGecko frozen since 2026-12-15, DL null, and DEX pools sub-floor; recheck by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=rupiah-token&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/rupiah-token/tickers",
      "https://stablecoins.llama.fi/stablecoin/505",
      "https://coins.llama.fi/prices/current/coingecko:rupiah-token,ethereum:0x998ffe1e43facffb941dc337dd0468d52ba5b48a,bsc:0x66207e39bb77e6b99aab56795c7c340c08520d83,polygon:0x554cd6bdd03214b10aafa3e0d4d42de0c5d2937b",
      "https://api.dexscreener.com/token-pairs/v1/polygon/0x554cd6bdd03214b10aafa3e0d4d42de0c5d2937b",
      "https://api.dexscreener.com/token-pairs/v1/bsc/0x66207e39bb77e6b99aab56795c7c340c08520d83",
      "https://rupiahtoken.com/",
      "https://github.com/TokenBrice/pharos-watch/issues/2792",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 18, 34) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 18, 34) / 1000,
  },
  {
    stablecoinId: "nusd-neutrl",
    owner: "ops",
    reason:
      "Reviewed 2026-12-25 (DEC-20261225-5 D13): drained Curve pool removed, CG frozen, and remaining DEX pools sub-floor while redemption payouts continue.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/346",
      "https://api.coingecko.com/api/v3/simple/price?ids=nusd-2&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0xe556aba6fe6036275ec1f87eda296be72c811bce",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0xe556aba6fe6036275ec1f87eda296be72c811bce/pools",
      "https://eth.blockscout.com/address/0xb3f07d3392102fc23264a78e2a1a8b6421123828",
      "https://etherscan.io/tx/0xa656fde8b7094e5a13550933c74475c77e9cc90097774a3c8c5aa2700dac3e0b",
    ],
    reviewedAt: Date.UTC(2026, 11, 25, 19, 8) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 19, 8) / 1000,
  },
  {
    stablecoinId: "bnbusd-sigma-money",
    owner: "ops",
    reason:
      "Reviewed 2026-12-26 (DEC-20261226-10): CoinGecko fails micro-volume deviation guard with no DL/DEX quotes; depeg monitoring remains active.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/293",
      "https://coins.llama.fi/prices/current/bsc:0x5519a479da8ce3af7f373c16f14870bbeafda265",
      "https://api.coingecko.com/api/v3/simple/price?ids=sigma-bnb-usd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sigma-bnb-usd/tickers",
      "https://api.dexscreener.com/token-pairs/v1/bsc/0x5519a479da8ce3af7f373c16f14870bbeafda265",
    ],
    reviewedAt: Date.UTC(2026, 11, 26, 10, 21) / 1000,
    expiresAt: Date.UTC(2027, 0, 9, 10, 21) / 1000,
  },
  {
    stablecoinId: "mxnt-tether",
    owner: "ops",
    reason:
      "Reviewed 2026-12-26 (DEC-20261226-11): DefiLlama repeats Chainlink MXN/USD FX fixing with no independent DEX market quote; recheck by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/281",
      "https://stablecoins.llama.fi/stablecoins?includePrices=true",
      "https://bscscan.com/address/0x16c0c1f971b1780f952572670a9d5ce4123582a1#readProxyContract",
      "https://bscscan.com/block/141583305",
      "https://coins.llama.fi/prices/current/ethereum:0xed03ed872159e199065401b6d0d487d78d9464aa,ethereum:0x8d015afcb6f437010653352eb1e58152c4e23734",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0xed03ed872159e199065401b6d0d487d78d9464aa",
    ],
    reviewedAt: Date.UTC(2026, 11, 26, 10, 21) / 1000,
    expiresAt: Date.UTC(2027, 0, 9, 10, 21) / 1000,
  },
  {
    stablecoinId: "tmxn-tenbin",
    owner: "ops",
    reason:
      "Reviewed 2026-12-26 (DEC-20261226-11): DefiLlama repeats Chainlink MXN/USD FX fixing and Uniswap pool is sub-floor; recheck by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/487",
      "https://stablecoins.llama.fi/stablecoins?includePrices=true",
      "https://bscscan.com/address/0x16c0c1f971b1780f952572670a9d5ce4123582a1#readProxyContract",
      "https://bscscan.com/block/141583305",
      "https://coins.llama.fi/prices/current/ethereum:0xed03ed872159e199065401b6d0d487d78d9464aa,ethereum:0x8d015afcb6f437010653352eb1e58152c4e23734",
      "https://api.coingecko.com/api/v3/simple/price?ids=tenbin-mexican-peso&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x8d015afcb6f437010653352eb1e58152c4e23734",
    ],
    reviewedAt: Date.UTC(2026, 11, 26, 10, 21) / 1000,
    expiresAt: Date.UTC(2027, 0, 9, 10, 21) / 1000,
  },
  {
    stablecoinId: "xo-exodus",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-30 17:25 UTC (DEC-20261230-1, #2709, #2949): Jupiter v3 quote ($0.9998 at Solana block 487875492) still omits liquidity ($50K gate rejects), CoinGecko xo-cash is empty, DexScreener Solana has 0 pairs, and no dated replacement reserve report exists; aligned to 2027-01-13 reserve review.",
    sources: [
      "https://api.jup.ag/price/v3?ids=xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://api.coingecko.com/api/v3/simple/price?ids=xo-cash&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.dexscreener.com/token-pairs/v1/solana/xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://explorer.solana.com/address/xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://github.com/TokenBrice/pharos-watch/issues/2709",
      "https://github.com/TokenBrice/pharos-watch/pull/2949",
    ],
    reviewedAt: Date.UTC(2026, 11, 30, 17, 25) / 1000,
    expiresAt: Date.UTC(2027, 0, 13, 17, 25) / 1000,
  },
];

/** Standing source-calendar review, separate from temporary gap acknowledgements.
 * The calendar suppresses operator escalation and price-breadth counting only
 * (Operator policy 2026-12-27); missing counts and streaks remain. */
export const STABLECOIN_MARKET_HOURS_CALENDARS = [{
  calendarId: "mento-fx",
  owner: "ops",
  reviewReason: "Owner-reviewed 2026-10-29: Mento FX oracle market hours close the only admitted routes for these five assets. Keep missing prices unavailable during scheduled closures; off-calendar gaps alert normally.",
  sources: [
    "https://github.com/mento-protocol/mento-core/blob/4048a6c392790527d7ab3133af6f3336efc0cc97/contracts/oracles/breakers/MarketHoursBreaker.sol",
    "https://github.com/mento-protocol/mento-core/blob/4048a6c392790527d7ab3133af6f3336efc0cc97/contracts/oracles/OracleAdapter.sol",
    "https://github.com/mento-protocol/mento-core/blob/4048a6c392790527d7ab3133af6f3336efc0cc97/contracts/oracles/BreakerBox.sol",
    "https://github.com/mento-protocol/mento-core/blob/4048a6c392790527d7ab3133af6f3336efc0cc97/contracts/swap/BiPoolManager.sol",
    "https://github.com/mento-protocol/mento-core/blob/4048a6c392790527d7ab3133af6f3336efc0cc97/contracts/swap/FPMM.sol",
  ],
  reviewedAt: Date.UTC(2026, 9, 29, 10, 35) / 1000,
  reviewDeadline: MENTO_CALENDAR_REVIEW_DEADLINE_SEC,
  assets: [
    { stablecoinId: "cadm-mento", lane: "mento-broker" },
    { stablecoinId: "audm-mento", lane: "mento-broker" },
    { stablecoinId: "chfm-mento", lane: "mento-fpmm" },
    { stablecoinId: "copm-mento", lane: "mento-broker" },
    { stablecoinId: "jpym-mento", lane: "mento-fpmm" },
  ],
}] as const;
