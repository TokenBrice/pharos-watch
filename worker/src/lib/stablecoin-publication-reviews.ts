import { MENTO_CALENDAR_REVIEW_DEADLINE_SEC } from "@shared/lib/reference-market-hours";
export interface StablecoinPublicationWaiver {
  stablecoinId: string;
  owner: string;
  reason: string;
  expiresAt: number;
}

/** A dated, owned, expiring review that acknowledges one stablecoin's
 * missing live price. The gap stays listed as missing in every coverage
 * payload; it stops being alert-eligible only while the review applies, before
 * `expiresAt`. Renewal requires a fresh review; expiry re-arms the alert. */
export interface StablecoinPriceGapReview {
  stablecoinId: string;
  owner: string;
  reason: string;
  /** Dated public evidence for the review (https URLs only). */
  sources: string[];
  /** Unix seconds. */
  reviewedAt: number;
  /** Unix seconds; policy caps acknowledgement at roughly 30 days per review. */
  expiresAt: number;
}

/** Active publication omissions are not silently waived. Depegs remain active
 * monitoring failures, and only a persistent inability to establish positive
 * supply may move a row to quarantine after an explicit review. A missing live
 * price is worked differently: the row keeps publishing supply and market cap
 * while every admissible price lane is empty, so a dated, owned, expiring
 * review (STABLECOIN_PRICE_GAP_REVIEWS below) may acknowledge the gap. The
 * asset stays listed as missing and re-alerts the moment the review expires;
 * acknowledgement never waives the row itself and never applies to a depeg or
 * to an asset that has a price. */
export const STABLECOIN_PUBLICATION_WAIVERS: readonly StablecoinPublicationWaiver[] = [];

/** Census-only reviews for off-catalog PSI historical members; never active-price coverage. */
export const PSI_HISTORICAL_PRICE_GAP_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "ust-terra",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:03 UTC. Both 12:54 UTC canaries acknowledged UST's historical PSI gap. CoinGecko quoted USTC at $0.00317909 at 12:59:09 UTC ($1.02M in 24h volume), with active Binance, Bitazza, LBank, MEXC and BigONE USDT tickers. DefiLlama detail 3 reports price 0 with history ending 2022-06-22. Its CoinGecko proxy quoted $0.00317752 at 12:59:17 UTC. The Shuttle wrappers diverge. Ethereum SushiSwap UST/WETH showed $0.003192 on $7,317 liquidity and BSC PancakeSwap UST/BUSD showed $0.01193 on $107,587 ($52.16 in 24h volume). Exchangeability into native USTC remains unverified. Ops rechecks for independent corroboration under the severe-downside gate by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 3) / 1000,
  },
];

/** Reviewed price-gap acknowledgements for active stablecoins whose every
 * admissible price lane is empty. Entries are registry edits reviewed like
 * code: each needs an owner, a reason, dated public sources, and an expiry
 * within ~30 days of the review. Expired or malformed entries are ignored
 * (and reported) so their gaps alert again until renewed or resolved. */
export const STABLECOIN_PRICE_GAP_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "dllr-sovryn",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:03 UTC. Pharos still publishes no price. CoinGecko's $0.98964 ($256.78 in 24h volume) remains frozen at 2026-11-06T23:11:07Z, beyond the seven-day low-volume budget. The ticker lookup returned coin not found. DefiLlama detail 160 has a null price, its coins API has no CoinGecko or Rootstock contract quote, and DexScreener and GeckoTerminal returned no exact-contract pools. Sovryn's Nov 10 manifest records Mynt conversions blocked by the ZUSD halt at its Nov 7 checkpoint (#2322). The Nov 25 incident thread update provides no reopening evidence. Ops rechecks market and conversion recovery by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 3) / 1000,
  },
  {
    stablecoinId: "gbpe-monerium",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:03 UTC. Pharos still publishes no price. CoinGecko's $1.38 ($11,478.84 in 24h volume) remains frozen at 2026-11-18T18:16:06Z, beyond the seven-day low-volume budget. The ticker lookup returned coin not found. DefiLlama's coins API has no CoinGecko or Gnosis contract quote. DexScreener returned no exact-contract Gnosis pairs. GeckoTerminal's largest Gnosis pool, GBPe/USDC.e 0.05%, has $0.0554 liquidity and zero 24h volume, below the $50K floor. Monerium still offers no GBP IBANs. Ops rechecks for an admissible quote by expiry.",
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
      "Re-reviewed 2026-12-16 17:10 UTC. Pharos still publishes no price. DefiLlama detail 390 publishes price null, and its coins API returned no quotes for Ethereum, Avalanche, Sonic or Monad. Keyed CoinGecko search still finds no FinChain listing, and exact-contract DexScreener reads on Ethereum and Avalanche returned empty arrays. FinChain's API reports 5,013,765.94 FUSD total supply across Avalanche, Ethereum, Monad, Sonic and exSat with a FUSDLP reserve ratio of 1.001322, and no FUSD market quote. Ops rechecks issuer and market sources by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/390",
      "https://coins.llama.fi/prices/current/ethereum:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,avalanche:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,sonic:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,monad:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.coingecko.com/api/v3/search?query=finchain",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.dexscreener.com/token-pairs/v1/avalanche/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.finchain.global/api/v0/fusd-data",
      "https://fusd.finchain.global/",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
  },
  {
    stablecoinId: "xusd-babelfish",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:03 UTC. Pharos still publishes no price. CoinGecko's $0.994825 ($1,976.63 in 24h volume) remains frozen at 2026-10-31T13:14:42Z, beyond the seven-day low-volume budget. The ticker lookup returned coin not found. DefiLlama's coins API has no CoinGecko or Rootstock contract quote and GeckoTerminal returned no exact-contract pools. Sovryn records the Nov 2 XUSD/WRBTC delisting. The latest incident thread post (Nov 25) asks how the 66,134.071550 XUSD in escrow will be treated. Ops retains the separate loss, redemption and lifecycle decision and rechecks for a market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=xusd-babelfish&vs_currencies=usd&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/xusd-babelfish/tickers",
      "https://coins.llama.fi/prices/current/coingecko:xusd-babelfish,rsk:0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f/pools",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 3) / 1000,
  },
  {
    stablecoinId: "sbold-k3-capital",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:03 UTC. Pharos still publishes no price. At finalized Ethereum block 26664492 (12:45:11 UTC, 0xc233b5eafadd5b98fcad1eae9314ccd4390ce34126fcf0e5e4d12d7d9ce136b8), the K3 vault remains paused with 4.779790 BOLD against 4.372e19 sBOLD shares. convertToAssets(1e18) returns zero. CoinGecko has no quote or tickers, DefiLlama's coins API returned no quote, DexScreener returned no pairs and GeckoTerminal's largest pool held $58.98 with zero 24h volume. Keep cached-rate rescue disabled and the economic-float-unreconciled supply hold intact. Ops rechecks sources by expiry. The Nov 23 owner decision in #2106 awaits the K3 recovery outcome before restoration or cemetery, with no fixed lifecycle deadline.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sbold-by-k3-capital&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sbold-by-k3-capital/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sbold-by-k3-capital,ethereum:0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x50bd66d59911f5e086ec87ae43c811e0d059dd11/pools",
      "https://etherscan.io/block/26664492",
      "https://github.com/TokenBrice/pharos-watch/issues/2106",
    ],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 3) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 3) / 1000,
  },
  {
    stablecoinId: "moveusd-cfx",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-19 13:06 UTC. Pharos has no price. Three consecutive sync-stablecoins runs through 13:00:33 UTC reported orca-exact:quote-unavailable. Orca pool 63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh reported 110.380487 USDC in the verified output vault at a 0.99005 USDC mark, far below the 9,405 USDC needed to sell 10,000 MOVEUSD within 5% of spot. DefiLlama detail 389 has a null price and CoinGecko returned no quote for cfx-moveusd. Ops rechecks depth and admissible markets by expiry. Keep the executable quote guard (#1921, #2056).",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=cfx-moveusd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.orca.so/v2/solana/pools/63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh",
      "https://stablecoins.llama.fi/stablecoin/389",
      "https://solscan.io/token/3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm",
      "https://github.com/TokenBrice/pharos-watch/issues/2056",
    ],
    reviewedAt: Date.UTC(2026, 11, 19, 13, 6) / 1000,
    expiresAt: Date.UTC(2027, 0, 3, 13, 6) / 1000,
  },
  {
    stablecoinId: "weusd-picwe",
    owner: "ops",
    reason:
      "Reviewed 2026-12-24 12:36 UTC. Pharos stops showing 99% of the USDC price for WEUSD, so it has no price until a market quotes one (DEC-20261224-1). CoinGecko's $0.665381 ($17.65 in 24h volume) has been frozen since 2026-11-18T03:25:18Z, beyond the seven-day low-volume budget, and its ticker lookup returned coin not found. DefiLlama detail 278 has a null price and its coins API has no CoinGecko or contract quote. DexScreener returned no pairs. GeckoTerminal lists five BSC WEUSD/USDC pools, the largest holding $1,820.78, all with zero 24h volume, and none on Base, Arbitrum, Plume or Movement. Ops rechecks for an admissible quote by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=weusd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/weusd/tickers",
      "https://stablecoins.llama.fi/stablecoin/278",
      "https://coins.llama.fi/prices/current/coingecko:weusd,bsc:0xdd73ea766b80417c0607a3f08e34a0c415d89d56",
      "https://api.dexscreener.com/latest/dex/tokens/0xdd73ea766b80417c0607a3f08e34a0c415d89d56",
      "https://api.geckoterminal.com/api/v2/networks/bsc/tokens/0xdd73ea766b80417c0607a3f08e34a0c415d89d56/pools",
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 12, 36) / 1000,
    expiresAt: Date.UTC(2027, 0, 8, 12, 36) / 1000,
  },
  {
    stablecoinId: "tryb-bilira",
    owner: "ops",
    reason:
      "Reviewed 2026-12-18 07:10 UTC. Pharos publishes no price after CoinGecko bilira froze at 2026-12-10T07:15:23Z ($0.01946304 on $1.18 24h volume, past the 7-day coingecko-low-volume fallback budget) with zero tickers. DefiLlama detail 300 reports price null, and coins.llama.fi returns no quote for coingecko:bilira or exact-contract Ethereum, Avalanche, Polygon, Solana, or BSC addresses. Exact-contract DexScreener queries return empty on Ethereum, Polygon, Solana, BSC, Base, and Worldchain, and only two dust pairs on Avalanche (Trader Joe TRYB/USDC.e $58.71 liquidity, $0.46 24h volume; Pangolin TRYB/PNG $55.41 liquidity, $0.48 24h volume). GeckoTerminal lists only sub-floor dust pools (Ethereum: 9 pools, largest TRYB/3Crv at $1,254.47 reserve and $0.00 24h volume; Avalanche: 16, largest $56.71; Polygon: 5, largest $4.51; BSC: 7, largest $12.88; Solana: 0). All observed pools are far below the liquidity floor. Ops rechecks for an admissible market by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 18, 7, 10) / 1000,
    expiresAt: Date.UTC(2027, 0, 2, 7, 10) / 1000,
  },
];

/** Standing source-calendar review, separate from temporary gap acknowledgements.
 * The calendar suppresses operator escalation only; missing counts and streaks remain. */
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
