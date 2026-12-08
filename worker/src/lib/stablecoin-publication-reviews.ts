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
      "Re-reviewed 2026-12-06 15:00 UTC. The 14:20 UTC operator canary still acknowledges UST in the historical PSI census as primary-unusable. CoinGecko terrausd last updated at 14:55:19 UTC ($0.00309331, $1.23M in 24h volume) with live BigONE, Bitazza, Binance and LBank USTC/USDT tickers. DefiLlama detail 3 reports price 0 and its final circulating observation is zero on 2022-06-22; coins.llama.fi returns $0.0030895 at confidence 0.99. Ethereum SushiSwap UST/WETH shows $0.003037 on $6,782.82 liquidity. BSC Biswap UST/BUSD shows $0.01184 on $13,090.12 liquidity for the Shuttle wrapper. The Terra Classic Shuttle bridge is closed and exchangeability into native USTC remains unverified. The severe-downside gate still lacks admitted corroboration. Ops rechecks for a qualifying native USTC source or a verified wrapper route by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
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
      "Re-reviewed 2026-12-06 15:00 UTC. Pharos still publishes no price. CoinGecko sovryn-dollar reports $0.98964 on $256.78 24h volume, still frozen at 2026-11-06T23:11:07Z and beyond the seven-day low-volume budget. Its ticker list is empty. coins.llama.fi returns no gecko or Rootstock contract quote, DefiLlama detail 160 publishes price null, and DexScreener and GeckoTerminal list no exact-contract Rootstock pools. Sovryn's recovery manifest is unchanged since 2026-11-10 and still documents the Mynt mint and redemption halt through its ZUSD dependency (#2322); the 31 October incident report's latest post (2026-11-25) records no reopened market. Ops rechecks recovery and admissible markets by expiry.",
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
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "gbpe-monerium",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-06 15:00 UTC. Pharos still publishes no price. CoinGecko monerium-gbp-emoney reports $1.38 on $11,478.84 24h volume, still frozen at 2026-11-18T18:16:06Z and beyond the seven-day low-volume budget, with no tickers. coins.llama.fi returns no gecko or Gnosis contract quote. DexScreener lists no exact-contract Gnosis pair, and GeckoTerminal's largest exact-contract Gnosis pool (GBPe/USDC.e 0.05%) holds $0.056 liquidity with zero 24h volume, below the $50K floor. Monerium's knowledge base still says GBP IBANs are not offered and points to the CowSwap Gnosis pool. Ops rechecks for an admissible quote by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/monerium-gbp-emoney/tickers",
      "https://coins.llama.fi/prices/current/coingecko:monerium-gbp-emoney,xdai:0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.dexscreener.com/token-pairs/v1/xdai/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.geckoterminal.com/api/v2/networks/xdai/tokens/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053/pools",
      "https://help.monerium.com/article/12-gbpe-ibans",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "fusd-finchain",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-06 15:00 UTC. Pharos still publishes no price. DefiLlama detail 390 publishes price null, and its coins API returned no quotes for Ethereum, Avalanche, Sonic or Monad. CoinGecko search still finds no FinChain listing, and exact-contract DexScreener reads on Ethereum and Avalanche returned empty arrays. FinChain's API reports 4,908,688.84 FUSD total supply across Avalanche, Ethereum, Monad, Sonic and exSat with a FUSDLP reserve ratio of 1.001349, and no FUSD market quote. Ops rechecks issuer and market sources by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/390",
      "https://coins.llama.fi/prices/current/ethereum:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,avalanche:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,sonic:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,monad:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.coingecko.com/api/v3/search?query=finchain",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.dexscreener.com/token-pairs/v1/avalanche/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.finchain.global/api/v0/fusd-data",
      "https://fusd.finchain.global/",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "xusd-babelfish",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-06 15:00 UTC. Pharos still publishes no price. CoinGecko xusd-babelfish reports $0.994825 on $1,976.63 24h volume, still frozen at 2026-10-31T13:14:42Z and beyond the seven-day low-volume budget; its ticker endpoint returns coin not found. coins.llama.fi returns no gecko or Rootstock contract quote and GeckoTerminal lists no exact-contract pools. Sovryn's incident report records delisting the XUSD/WRBTC pool and restricting withdrawals after the November 1 incident; its latest post (2026-11-25) is an open reconciliation question, not a reopened market. Ops owns the separate venue loss, escrow and redemption/lifecycle decision and rechecks for an admitted market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=xusd-babelfish&vs_currencies=usd&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/xusd-babelfish/tickers",
      "https://coins.llama.fi/prices/current/coingecko:xusd-babelfish,rsk:0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f/pools",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "usdplus-streamflow",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-06 15:00 UTC with fresh GETs: Pharos still publishes no price. Keyed CoinGecko usd-2 remains frozen at $0.999019 ($1,678,918.05 cap, $8,461.79 24h vol) last updated 2026-11-19T09:05:24Z, outside the 15-minute primary budget, and /coins/usd-2/tickers returns zero tickers. DefiLlama detail 426 publishes price null and coins.llama.fi returns no quote for coingecko:usd-2 or Solana mint usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia. Exact-contract Solana DexScreener returns []. GeckoTerminal's Meteora USD+/USDC pool holds $189,907.98 at $1.0207 spot with zero 24h volume and zero 24h trades (USD+/SOL holds $671.11, zero volume). Jupiter Price v3 reports $0.998203 (block 477733513) on $14.59 liquidity, below the unchanged $50K floor. No M0-extension inherited or protocol-par route is admitted while the fixed-unit M claim remains unproven. Keep USD+ active and the price missing; all admission gates preserved. Owner ops rechecks for an admitted observed market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=usd-2&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/usd-2/tickers",
      "https://stablecoins.llama.fi/stablecoin/426",
      "https://coins.llama.fi/prices/current/coingecko:usd-2,solana:usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
      "https://api.dexscreener.com/token-pairs/v1/solana/usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
      "https://api.geckoterminal.com/api/v2/networks/solana/tokens/usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia/pools",
      "https://lite-api.jup.ag/price/v3?ids=usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "sbold-k3-capital",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-06 15:00 UTC with fresh GETs and pinned Ethereum RPC reads (tied to the exploit supply hold and issue #2106): K3 Capital's sBOLD ERC-4626 vault (0x50bd66d59911f5e086ec87ae43c811e0d059dd11), exploited on 2026-11-18, remains paused. At finalized Ethereum block 26571814 (2026-12-06T14:40:23Z, hash 0x5cea009292f4e8823d543a2522bbe4b88c5bc9d2bb3cca229075a2c81dd99516), paused() is true, totalAssets() reads 4.685455 BOLD, totalSupply() reads 4.372e19 sBOLD, and convertToAssets(1e18) returns 0, so no protocol-redeem rate exists and Pricing keeps the cached-rate rescue (protocol-redeem-cached-rate) tombstoned. Keyed CoinGecko sbold-by-k3-capital returns {} with 0 tickers, coins.llama.fi returns no quote, Ethereum DexScreener returns [], and GeckoTerminal's largest Ethereum pool holds $57.47 with zero 24h volume. Tied to the existing REVIEWED_ONCHAIN_SUPPLY_HOLDS economic-float-unreconciled hold and issue #2106 (owner decision 2026-11-23: wait for the K3 recovery outcome, with no fixed deadline, before choosing restore or cemetery). Keep price missing and supply withheld; all admission gates preserved. This source review neither satisfies nor alters the lifecycle decision under #2106; owner ops re-reviews by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sbold-by-k3-capital&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sbold-by-k3-capital/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sbold-by-k3-capital,ethereum:0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x50bd66d59911f5e086ec87ae43c811e0d059dd11/pools",
      "https://etherscan.io/block/26571814",
      "https://github.com/TokenBrice/pharos-watch/issues/2106",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "usdn-smardex",
    owner: "ops",
    reason:
      "Restored 2026-12-08 14:50 UTC with fresh GETs after the premature 2026-12-06 retirement (#2261, Due 2026-12-18): Pharos still publishes no price. Keyed CoinGecko smardex-usdn still reports $0.999298 ($805,176.71 cap, $165,021.64 24h vol) frozen at 2026-10-13T14:37:27Z, 56 days stale and beyond both the 15-minute primary and 7-day low-volume budgets, and /coins/smardex-usdn/tickers returns HTTP 404. coins.llama.fi returns no quote for coingecko:smardex-usdn or Ethereum 0xde17a000ba631c5d7c2bd9fb692efea52d90dee2, and DefiLlama detail 277 publishes price null. The only new quote is a single-venue CoinMarketCap (id 35672) $1.0847 on $1,189.76 24h volume, +847 bps off peg, which the weak-fallback corroboration gate refuses as weak_fallback_depeg_requires_corroboration (above the unchanged 500 bps WEAK_FALLBACK_FIXED_PEG_DEPEG_BPS cap), so no fallback is admitted and the December 6 recovery was not real. Keep USDN active and the price missing; all admission gates preserved. Owner ops resolves a permanent primary lane or lifecycle disposition under #2261 (Due 2026-12-18) before this 14-day review expires.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=smardex-usdn&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/smardex-usdn/tickers",
      "https://stablecoins.llama.fi/stablecoin/277",
      "https://coins.llama.fi/prices/current/coingecko:smardex-usdn,ethereum:0xde17a000ba631c5d7c2bd9fb692efea52d90dee2",
      "https://coinmarketcap.com/currencies/smardex-usdn/",
      "https://github.com/TokenBrice/pharos-watch/issues/2073",
      "https://github.com/TokenBrice/pharos-watch/issues/2261",
    ],
    reviewedAt: Date.UTC(2026, 11, 8, 14, 50) / 1000,
    expiresAt: Date.UTC(2026, 11, 22, 14, 50) / 1000,
  },
  {
    stablecoinId: "tryb-bilira",
    owner: "ops",
    reason: "Re-reviewed 2026-12-06 15:00 UTC. Pharos still publishes no price. CoinGecko bilira still reports $0.01950153 on $2.02 of 24h volume, frozen since 2026-11-21T07:42:35Z and beyond the 168-hour low-volume window, and /coins/bilira/tickers returns no tickers. coins.llama.fi has no quote. Ethereum TRYB/3Crv holds $1,259.66 with zero 24h volume and TRYB/ETH holds $47.58 on $3.11, far below the $50K floor. Ops rechecks for an admitted dated source by expiry under the existing TRY FX and price bounds.",
    sources: [
      "https://api.coingecko.com/api/v3/coins/bilira/tickers",
      "https://coins.llama.fi/prices/current/coingecko:bilira,ethereum:0x2c537e5624e4af88a7ae4060c022609376c8d0eb",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x2c537e5624e4af88a7ae4060c022609376c8d0eb/pools",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x2c537e5624e4af88a7ae4060c022609376c8d0eb",
    ],
    reviewedAt: Date.UTC(2026, 11, 6, 15, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 21, 15, 0) / 1000,
  },
  {
    stablecoinId: "idrt-rupiah-token",
    owner: "ops",
    reason: "Reviewed 2026-12-01 UTC. CoinGecko rupiah-token last updated at 2026-11-24 21:08:15 UTC, outside its 168-hour low-volume budget since 2026-12-01 21:08:15 UTC, with $46.7 of 24h volume and no tickers. DefiLlama had no quote. The deepest DEX venue, PancakeSwap Infinity IDRT/USDT on BSC, holds about $1.5K TVL, far below the $50K floor. A 2026-12-02 07:00 UTC re-check found the gap intermittent rather than resolved: CoinGecko refreshed at 06:50:56 UTC on $911.67 of 24h volume from a single PancakeSwap Infinity ticker, and Pharos published a fallback defillama-contract quote observed at 06:22:53 UTC. No market deep enough for a guarded route exists. Ops rechecks for a qualifying dated source by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=rupiah-token&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/rupiah-token/tickers",
      "https://coins.llama.fi/prices/current/coingecko:rupiah-token",
      "https://api.geckoterminal.com/api/v2/networks/bsc/tokens/0x66207e39bb77e6b99aab56795c7c340c08520d83/pools",
      "https://api.dexscreener.com/token-pairs/v1/bsc/0x66207e39bb77e6b99aab56795c7c340c08520d83",
    ],
    reviewedAt: Date.UTC(2026, 11, 2, 0, 0) / 1000,
    expiresAt: Date.UTC(2026, 11, 16, 0, 0) / 1000,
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
