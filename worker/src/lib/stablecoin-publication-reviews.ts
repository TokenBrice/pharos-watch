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
      "Re-reviewed 2026-11-28 23:26 UTC. The 23:24 UTC operator canary still acknowledges UST in the historical PSI census. CoinGecko terrausd last updated at 23:21:37 UTC ($0.0038466, $1.54M in 24h volume). DefiLlama detail 3 reports price 0 and its final circulating observation is zero on 2022-06-22. Ethereum SushiSwap UST/WETH shows $0.003858 on $8,223 liquidity. BSC PancakeSwap UST/BUSD shows $0.012282 on $108,283 liquidity for the Shuttle wrapper. The Terra Classic Shuttle bridge is closed and exchangeability into native USTC remains unverified. The severe-downside gate still lacks admitted corroboration. Ops rechecks for a qualifying native USTC source or a verified wrapper route by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=terrausd&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://stablecoins.llama.fi/stablecoin/3",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0xa47c8bf37f92abed4a126bda807a7b7498661acd",
      "https://api.dexscreener.com/token-pairs/v1/bsc/0x23396cf899ca06c4472205fc903bdb4de249d6fc",
      "https://api.geckoterminal.com/api/v2/networks/bsc/pools/0x05faf555522fa3f93959f86b41a3808666093210",
      "https://raw.githubusercontent.com/terra-money/shuttle/main/TERRA_ASSET.md",
      "https://classic-bridge.terra.money/",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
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
      "Re-reviewed 2026-11-28 23:26 UTC. Pharos still publishes no price. CoinGecko sovryn-dollar reports $0.98964 on $256.78 24h volume, frozen at 2026-11-06T23:11:07Z and beyond the seven-day low-volume budget. Its ticker list is empty. DefiLlama coins returns no gecko or Rootstock contract quote and detail 160 reports no price. Sovryn's recovery manifest documents the Mynt mint and redemption halt through its ZUSD dependency. Ops rechecks recovery and admissible markets by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sovryn-dollar/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sovryn-dollar,rsk:0xc1411567d2670e24d9c4daaa7cda95686e1250aa",
      "https://stablecoins.llama.fi/stablecoin/160",
      "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
  },
  {
    stablecoinId: "gbpe-monerium",
    owner: "ops",
    reason:
      "Re-reviewed 2026-11-28 23:26 UTC. Pharos still publishes no price. CoinGecko monerium-gbp-emoney reports $1.38 last updated 2026-11-18T18:16:06Z and now returns no tickers. DefiLlama coins returns no gecko or Gnosis contract quote. GeckoTerminal's largest exact-contract Gnosis pool has $0.056 liquidity and zero 24h volume, below the $50K floor. Monerium lists a Gnosis swap route and says GBP IBANs remain unavailable. Ops rechecks for an admissible quote by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sovryn-dollar,monerium-gbp-emoney&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/monerium-gbp-emoney/tickers",
      "https://coins.llama.fi/prices/current/coingecko:monerium-gbp-emoney,xdai:0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053",
      "https://api.geckoterminal.com/api/v2/networks/xdai/tokens/0x8e34bfec4f6eb781f9743d9b4af99cd23f9b7053/pools",
      "https://help.monerium.com/article/12-gbpe-ibans",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
  },
  {
    stablecoinId: "fusd-finchain",
    owner: "ops",
    reason:
      "Re-reviewed 2026-11-28 23:26 UTC. Pharos still publishes no price. DefiLlama detail 390 lists about $2.405M of FUSD circulation with a null price, and its coins API returned no quotes for Ethereum, Avalanche, Sonic or Monad. CoinGecko search found no FinChain listing and exact-contract DexScreener reads on Ethereum and Avalanche returned empty arrays. FinChain publishes FUSD supply and a FUSDLP reserve ratio dated 2026-04-21, with no FUSD market quote. Ops rechecks issuer and market sources by expiry.",
    sources: [
      "https://stablecoins.llama.fi/stablecoin/390",
      "https://coins.llama.fi/prices/current/ethereum:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,avalanche:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,sonic:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c,monad:0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.coingecko.com/api/v3/search?query=finchain",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.dexscreener.com/token-pairs/v1/avalanche/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
      "https://api.finchain.global/api/v0/fusd-data",
      "https://fusd.finchain.global/",
      "https://eth.blockscout.com/api/v2/tokens/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
  },
  {
    stablecoinId: "xusd-babelfish",
    owner: "ops",
    reason:
      "Re-reviewed 2026-11-28 23:26 UTC. Pharos still publishes no price. CoinGecko xusd-babelfish reports $0.994825 frozen at 2026-10-31T13:14:42Z, beyond the seven-day low-volume budget, with no tickers. DefiLlama coins returns no gecko or Rootstock contract quote and GeckoTerminal lists no exact-contract pools. Sovryn's incident report records delisting the XUSD/WRBTC pool and restricting withdrawals after the November 1 incident. Ops owns the separate venue loss, escrow and redemption/lifecycle decision and rechecks for an admitted market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=xusd-babelfish&vs_currencies=usd&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/xusd-babelfish/tickers",
      "https://coins.llama.fi/prices/current/coingecko:xusd-babelfish,rsk:0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://api.geckoterminal.com/api/v2/networks/rootstock/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f/pools",
      "https://rootstock.blockscout.com/api/v2/tokens/0xb5999795be0ebb5bab23144aa5fd6a02d080299f",
      "https://forum.sovryn.com/t/sovryn-incident-report-31-october-1-november-2026/3609.json",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
  },
  {
    stablecoinId: "hbd-hive",
    owner: "ops",
    reason:
      "Re-reviewed 2026-11-28 23:26 UTC. HBD priced in the 23:00:31 UTC sync and was missing again in the 23:15:35 UTC sync. The latter sampled Deathwing at 23:17:23 UTC: bid/ask depth was 582.343/1,673.360 HBD, above the 500 per-side floor, but the last trade was 966 seconds old against the 900-second budget (trade_stale). The $0.961110 Hive midpoint vetoed the direct CoinGecko candidate for 854 bps of divergence against the 500-bps limit (hive_market_divergence_veto). A fresh public CoinGecko read showed $1.048 at 23:21:37 UTC, within the USD bound. The 22:45:14 UTC sync had separately failed depth and applied the same veto. Ops rechecks for durable native coverage or an admitted market by expiry.",
    sources: [
      "https://api.hive.blog",
      "https://api.deathwing.me",
      "https://api.coingecko.com/api/v3/simple/price?ids=hive_dollar,hive&vs_currencies=usd&include_last_updated_at=true",
      "https://api.pharos.watch/api/stablecoins",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 23, 26) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 23, 26) / 1000,
  },
  {
    stablecoinId: "usdplus-streamflow",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-04 21:23 UTC with fresh GETs (owner decision #12): Pharos still publishes no price. Keyed CoinGecko usd-2 remains frozen at $0.999019 ($1,678,918.05 cap, $8,461.79 24h vol) last updated 2026-11-19T09:05:24Z, outside the 15-minute primary budget, and /coins/usd-2/tickers now returns zero tickers. DefiLlama detail 426 publishes price null (circulating $1,589,590.47) and coins.llama.fi returns no quote for coingecko:usd-2 or Solana mint usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia. Exact-contract Solana DexScreener returns []. GeckoTerminal's Meteora USD+/USDC pool holds $189,907.98 at $1.0207 spot with zero 24h volume and zero 24h trades (USD+/SOL holds $671.11, zero volume). Jupiter Price v3 reports $0.996193 (block 477384816) on $14.59 liquidity, below the unchanged $50K floor. No M0-extension inherited or protocol-par route is admitted while the fixed-unit M claim remains unproven. Keep USD+ active and the price missing; all admission gates preserved. Owner ops rechecks for an admitted observed market by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=usd-2&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/usd-2/tickers",
      "https://stablecoins.llama.fi/stablecoin/426",
      "https://coins.llama.fi/prices/current/coingecko:usd-2,solana:usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
      "https://api.dexscreener.com/token-pairs/v1/solana/usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
      "https://api.geckoterminal.com/api/v2/networks/solana/tokens/usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia/pools",
      "https://lite-api.jup.ag/price/v3?ids=usdsfJbX78ktZUnoRC7dwvvQz7xH3WdkpGne76gdUia",
    ],
    reviewedAt: Date.UTC(2026, 11, 4, 21, 23) / 1000,
    expiresAt: Date.UTC(2026, 11, 18, 21, 23) / 1000,
  },
  {
    stablecoinId: "sbold-k3-capital",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-04 21:23 UTC with fresh GETs and pinned Ethereum RPC reads (owner decision #12, tied to the exploit supply hold and issue #2106): K3 Capital's sBOLD ERC-4626 vault (0x50bd66d59911f5e086ec87ae43c811e0d059dd11), exploited on 2026-11-18, remains paused. At finalized Ethereum block 26559363 (2026-12-04T21:04:23Z, hash 0xd15113ec0dc84b6adc5cecb6bb287fddbf36ba56e2ee5568b06727c412d3314f), paused() is true, totalAssets() reads 4.587384 BOLD, totalSupply() reads 4.372e19 sBOLD, and convertToAssets(1e18) returns 0, so Pricing keeps the cached-rate rescue (protocol-redeem-cached-rate) tombstoned rather than republishing a pre-exploit rate. Keyed CoinGecko sbold-by-k3-capital returns {} with 0 tickers, coins.llama.fi returns no quote, Ethereum DexScreener returns [], and GeckoTerminal's largest Ethereum pool holds $57.47 with zero 24h volume. Tied to the existing REVIEWED_ONCHAIN_SUPPLY_HOLDS economic-float-unreconciled hold and issue #2106 (owner decision 2026-11-23: wait for the K3 recovery outcome, with no fixed deadline, before choosing restore or cemetery). Keep price missing and supply withheld; all admission gates preserved. This source review neither satisfies nor alters the lifecycle decision under #2106; owner ops re-reviews by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=sbold-by-k3-capital&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/sbold-by-k3-capital/tickers",
      "https://coins.llama.fi/prices/current/coingecko:sbold-by-k3-capital,ethereum:0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0x50bd66d59911f5e086ec87ae43c811e0d059dd11",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0x50bd66d59911f5e086ec87ae43c811e0d059dd11/pools",
      "https://etherscan.io/block/26559363",
      "https://x.com/k3_capital/status/2123395654214967426",
      "https://github.com/TokenBrice/pharos-watch/issues/2106",
    ],
    reviewedAt: Date.UTC(2026, 11, 4, 21, 23) / 1000,
    expiresAt: Date.UTC(2026, 11, 18, 21, 23) / 1000,
  },
  {
    stablecoinId: "usdn-smardex",
    owner: "ops",
    reason:
      "Re-reviewed 2026-12-04 21:23 UTC with fresh GETs (settled #2073 owner decision, tracked under #2261): Pharos still publishes no price. Keyed CoinGecko smardex-usdn still reports $0.999298 ($805,176.71 cap, $165,021.64 24h vol) frozen at 2026-10-13T14:37:27Z, beyond both the 15-minute primary and 7-day low-volume budgets, and /coins/smardex-usdn/tickers returns HTTP 404 (coin not found). coins.llama.fi returns no quote for coingecko:smardex-usdn or Ethereum 0xde17a000ba631c5d7c2bd9fb692efea52d90dee2, and DefiLlama detail 277 publishes price null (circulating $632,891.94). Exact-contract Ethereum DexScreener pools hold only $276.26 (Curve, $0.9450, $38.11 24h vol) and $262.76 (Curve, $0.9366, $6.62 24h vol); GeckoTerminal's deepest pool (fxUSD/USDN) holds $260.04, far below the unchanged $50K floor. The last accepted CoinMarketCap fallback remains 2026-11-24T20:09:04Z; the unchanged 500 bps WEAK_FALLBACK_FIXED_PEG_DEPEG_BPS cap still applies. Keep USDN active and the price missing; all admission gates preserved. This source review neither satisfies nor extends the #2261 decision: owner ops still resolves a permanent primary lane or lifecycle disposition by 2026-12-09 10:33 UTC.",
    sources: [
      "https://api.coingecko.com/api/v3/simple/price?ids=smardex-usdn&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.coingecko.com/api/v3/coins/smardex-usdn/tickers",
      "https://stablecoins.llama.fi/stablecoin/277",
      "https://coins.llama.fi/prices/current/coingecko:smardex-usdn,ethereum:0xde17a000ba631c5d7c2bd9fb692efea52d90dee2",
      "https://api.dexscreener.com/token-pairs/v1/ethereum/0xde17a000ba631c5d7c2bd9fb692efea52d90dee2",
      "https://api.geckoterminal.com/api/v2/networks/eth/tokens/0xde17a000ba631c5d7c2bd9fb692efea52d90dee2/pools",
      "https://github.com/TokenBrice/pharos-watch/issues/2073",
      "https://github.com/TokenBrice/pharos-watch/issues/2261",
    ],
    reviewedAt: Date.UTC(2026, 11, 4, 21, 23) / 1000,
    expiresAt: Date.UTC(2026, 11, 18, 21, 23) / 1000,
  },
  {
    stablecoinId: "tryb-bilira",
    owner: "ops",
    reason: "CoinGecko Pro's $0.01950153 quote has been frozen since 2026-11-21 07:42:35 UTC, over the 168-hour low-volume window, with $2.02 of 24-hour volume and no tickers. DefiLlama has no quote, Ethereum TRYB/3Crv holds $1,259.66 with zero 24-hour volume, and Avalanche pools hold under $100. Ops rechecks for an admitted dated source by expiry under the existing TRY FX and price bounds.",
    sources: [
      "https://api.coingecko.com/api/v3/coins/bilira/tickers",
      "https://www.geckoterminal.com/eth/pools/0x51bcba35e5fa277592cea83ad14408a0963b86f8",
      "https://coins.llama.fi/prices/current/coingecko:bilira",
    ],
    reviewedAt: Date.UTC(2026, 10, 28, 18, 30) / 1000,
    expiresAt: Date.UTC(2026, 11, 12, 18, 30) / 1000,
  },
  {
    stablecoinId: "zsd-zephyr-protocol",
    owner: "ops",
    reason: "CoinGecko Pro quoted $1.55 at 07:13:05 UTC on $6,466.53 24h volume. Its NonKYC ZEPH/ZSD ticker implied $1.54, while the direct NonKYC ZSD/USDT ticker last traded at 07:07:14 UTC and showed $0.877318, flagged anomalous by CoinGecko. NonKYC's own direct ticker showed 0.878041 USDT on $7,574.88 estimated volume. DefiLlama's CoinGecko-derived $1.498498 at 04:07:59 UTC shares that lineage. DexScreener has no exact ZSD pair. Zephyr's undated $0.9997 scanner value and reserve snapshot at height 918614 describe protocol state, not a corroborated market. Ops rechecks venue divergence by expiry.",
    sources: [
      "https://api.coingecko.com/api/v3/coins/zephyr-protocol-stable-dollar/tickers",
      "https://api.nonkyc.io/api/v2/ticker/ZSD_USDT",
      "https://coins.llama.fi/prices/current/coingecko:zephyr-protocol-stable-dollar",
      "https://api.dexscreener.com/latest/dex/search?q=Zephyr%20Protocol%20Stable%20Dollar",
      "https://zephyrprotocol.com/api/v1/livestats",
      "https://zephyrprotocol.com/api/v1/reservesnapshots?limit=1&order=desc",
    ],
    reviewedAt: Date.UTC(2026, 10, 30, 7, 17) / 1000,
    expiresAt: Date.UTC(2026, 11, 3, 7, 17) / 1000,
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
