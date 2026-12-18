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
      "Re-reviewed 2026-12-16 17:10 UTC. The 16:54 UTC operator canary still acknowledges UST in the historical PSI census as a reviewed price gap. Keyed CoinGecko terrausd last updated at 17:05:53 UTC ($0.00286815, $1.07M in 24h volume) with live Binance, Bitazza, LBank and BigONE USTC/USDT tickers. DefiLlama detail 3 reports price 0 and its final circulating observation is zero on 2022-06-22; coins.llama.fi returns $0.0028638 at confidence 0.999. Ethereum SushiSwap UST/WETH shows $0.003012 on $6,661.22 liquidity. BSC PancakeSwap UST/BUSD shows $0.01143 on $103,133.55 liquidity ($20.08 24h volume) for the Shuttle wrapper. The Terra Shuttle bridge is still listed as deprecated and exchangeability into native USTC remains unverified. The severe-downside gate still lacks admitted corroboration. Ops rechecks for a qualifying native USTC source or a verified wrapper route by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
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
      "Re-reviewed 2026-12-16 17:10 UTC. Pharos still publishes no price. Keyed CoinGecko sovryn-dollar still reports $0.98964 on $256.78 24h volume, frozen at 2026-11-06T23:11:07Z and beyond the seven-day low-volume budget, and its tickers endpoint returns coin not found. coins.llama.fi returns no gecko or Rootstock contract quote, DefiLlama detail 160 publishes price null, and DexScreener and GeckoTerminal list no exact-contract Rootstock pools. Sovryn's recovery manifest is unchanged since 2026-11-10 and still documents the Mynt mint and redemption halt through its ZUSD dependency (#2322); the 31 October incident report's latest post is still 2026-11-25 and records no reopened market. Ops rechecks recovery and admissible markets by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
  },
  {
    stablecoinId: "gbpe-monerium",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-16 17:10 UTC. Pharos still publishes no price. Keyed CoinGecko monerium-gbp-emoney still reports $1.38 on $11,478.84 24h volume, frozen at 2026-11-18T18:16:06Z and beyond the seven-day low-volume budget, with no tickers. coins.llama.fi returns no gecko or Gnosis contract quote. DexScreener lists no exact-contract Gnosis pair, and GeckoTerminal's largest exact-contract Gnosis pool (GBPe/USDC.e 0.05%) holds $0.055 liquidity with zero 24h volume, below the $50K floor. Monerium's knowledge base still says GBP IBANs are not offered. Ops rechecks for an admissible quote by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/monerium-gbp-emoney/tickers",
      "https://coins.llama.fi/prices/current/coingecko:monerium-gbp-emoney,xdai:0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.dexscreener.com/token-pairs/v1/xdai/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.geckoterminal.com/api/v2/networks/xdai/tokens/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053/pools",
      "https://help.monerium.com/article/12-gbpe-ibans",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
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
      "Re-reviewed 2026-12-16 17:10 UTC. Pharos still publishes no price. Keyed CoinGecko xusd-babelfish still reports $0.994825 on $1,976.63 24h volume, frozen at 2026-10-31T13:14:42Z and beyond the seven-day low-volume budget; its ticker endpoint returns coin not found. coins.llama.fi returns no gecko or Rootstock contract quote and GeckoTerminal lists no exact-contract pools. Sovryn's incident report records delisting the XUSD/WRBTC pool and restricting withdrawals after the November 1 incident; its latest post is still the 2026-11-25 open reconciliation question, not a reopened market. Ops owns the separate venue loss, escrow and redemption/lifecycle decision and rechecks for an admitted market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=xusd-babelfish&vs_currencies=usd&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/xusd-babelfish/tickers",
      "https://coins.llama.fi/prices/current/coingecko:xusd-babelfish,rsk:0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f/pools",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
  },
  {
    stablecoinId: "sbold-k3-capital",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-16 17:10 UTC with fresh GETs and pinned Ethereum RPC reads (tied to the exploit supply hold and issue #2106): K3 Capital's sBOLD ERC-4626 vault (0x50bd66d59911f5e086ec87ae43c811e0d059dd11), exploited on 2026-11-18, remains paused. At finalized Ethereum block 26644181 (2026-12-16T16:48:23Z, hash 0x3530cfe98a6610c4c833f4bcf88d0dee40301aa6f345dc282e92b453006dec3d), paused() is true, totalAssets() reads 4.593539 BOLD, totalSupply() reads 4.372e19 sBOLD, and convertToAssets(1e18) returns 0, so no protocol-redeem rate exists and Pricing keeps the cached-rate rescue (protocol-redeem-cached-rate) tombstoned. Keyed CoinGecko sbold-by-k3-capital returns {} with 0 tickers, coins.llama.fi returns no quote, Ethereum DexScreener lists one Uniswap v4 sBOLD/ETH pair with $2.37 liquidity, and GeckoTerminal's largest Ethereum pool holds $50.61 with zero 24h volume. Tied to the existing REVIEWED_ONCHAIN_SUPPLY_HOLDS economic-float-unreconciled hold and issue #2106 (owner decision 2026-11-23: wait for the K3 recovery outcome, with no fixed deadline, before choosing restore or cemetery). Keep price missing and supply withheld; all admission gates preserved. This source review neither satisfies nor alters the lifecycle decision under #2106; owner ops re-reviews by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sbold-by-k3-capital&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sbold-by-k3-capital/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sbold-by-k3-capital,ethereum:0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x50bd66d59911f5e086ec87ae43c811e0d059dd11/pools",
      "https://etherscan.io/block/26644181",
      "https://github.com/TokenBrice/pharos-watch/issues/2106",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 17, 10) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 17, 10) / 1000,
  },
  {
    stablecoinId: "moveusd-cfx",
    owner: "ops",
    reason:
      "Reviewed 2026-12-16 22:35 UTC. Pharos publishes no price: moveusd-cfx has no CoinGecko ID and its authoritative orca-exact probe fails with orca-exact:quote-unavailable (137 ms). Orca pool 63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh holds only 110.36 USDC, reproducing zero-liquidity crossing at finalized Solana slot 482372851 even when selling 10 MOVEUSD. Preserve the 10,000-unit executable quote guard (#1921, #2056). Ops rechecks pool depth and admissible markets by expiry.",
    sources: [
      "https://api.orca.so/v2/solana/pools/63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh",
      "https://stablecoins.llama.fi/stablecoin/389",
      "https://solscan.io/token/3AdhVEX6k85yNivHVXDEiY3WyP2WgFQTUZCahGaeC2qm",
      "https://github.com/TokenBrice/pharos-watch/issues/2056",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 22, 35) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 22, 35) / 1000,
  },
  {
    stablecoinId: "stusd-stoneyield",
    owner: "ops",
    reason:
      "Reviewed 2026-12-16 22:35 UTC. Keyed CoinGecko stoneyield-usd is frozen at 2026-12-04T07:53Z with zero tickers (past the 7-day fallback budget), and the largest observed pool holds $1,041 with zero volume. Finalized BSC block 139762063 confirms 2,894,754.27 stUSD tokens, while ERC-4626 pricing calls revert on both the token and wrapper (0xb4d3c1bb59be7b419af4e10e9b240f425782b22a). Never substitute par; this review does not alter supply carry expiry (2026-12-18T07:46Z) or the separate lifecycle decision. Ops rechecks by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/coins/stoneyield-usd/tickers",
      "https://api.coingecko.com/api/v3/simple/price?ids=stoneyield-usd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://bscscan.com/token/0x806dd21af6de051fb811760a5768d04a99160eb9",
      "https://bscscan.com/block/139762063",
      "https://sourcify.dev/server/v2/contract/56/0xb4d3c1bb59be7b419af4e10e9b240f425782b22a?fields=abi",
    ],
    reviewedAt: Date.UTC(2026, 11, 16, 22, 35) / 1000,
    expiresAt: Date.UTC(2026, 11, 31, 22, 35) / 1000,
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
