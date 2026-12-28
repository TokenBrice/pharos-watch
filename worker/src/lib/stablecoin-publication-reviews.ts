import { MENTO_CALENDAR_REVIEW_DEADLINE_SEC } from "@shared/lib/reference-market-hours";
export interface StablecoinPublicationWaiver {
  stablecoinId: string;
  owner: string;
  reason: string;
  expiresAt: number;
}

/** Policy cap enforced on each price-gap review window (31 days max). */
export const STABLECOIN_PRICE_GAP_REVIEW_MAX_DURATION_SEC = 31 * 86_400;

/** A dated, owned, expiring review that acknowledges one stablecoin's
 * missing live price. The gap stays listed as missing in every coverage
 * payload; it stops being alert-eligible and counting toward price breadth only
 * while the review applies, before `expiresAt`. Renewal requires a fresh
 * review; expiry re-arms both. */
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
      "Re-reviewed 2026-12-24 11:47 UTC. CoinGecko quoted USTC at $0.00321432 at 11:46:33 UTC ($970K in 24h volume), with Binance, Bitazza, LBank, MEXC and BigONE USDT tickers. DefiLlama detail 3 reports price 0 with history ending 2022-06-22. Its CoinGecko proxy quoted $0.00320023 at 11:46:24 UTC. The Shuttle wrappers diverge. Ethereum SushiSwap UST/WETH showed $0.003213 on $7,353 liquidity and BSC PancakeSwap UST/BUSD showed $0.01161 on $105,598 ($738.56 in 24h volume). Exchangeability into native USTC remains unverified. Ops rechecks for independent corroboration under the severe-downside gate by expiry.",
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

/** Reviewed price-gap acknowledgements for active stablecoins whose every
 * admissible price lane is empty. Entries are registry edits reviewed like
 * code: each needs an owner, a reason, dated public sources, and an expiry
 * within ~30 days of the review. Expired or malformed entries are ignored
 * (and reported) so their gaps alert again until renewed or resolved. */
export const STABLECOIN_PRICE_GAP_REVIEWS: readonly StablecoinPriceGapReview[] = [
  {
    stablecoinId: "krwq-iq",
    owner: "ops",
    alertOnly: true,
    reason:
      "DEC-20261228-8. On December 28 at 00:03 UTC, CoinGecko quoted $0.00069668 on $314 of daily volume, over 5% below the KRW reference. The 00:00 run rejected the low-volume outlier. No price qualified in 57 consecutive updates. Ops keeps checking for a valid market quote and reviews the gap by expiry.",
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
      "DEC-20261228-8. On December 28 at 00:03 UTC, CoinGecko still showed $0.00607366 from December 27 at 19:53:02 UTC on $2.86 of daily volume. The quote exceeds the 15-minute limit. No price qualified in 16 consecutive updates. Ops keeps checking for a fresh quote and reviews the gap by expiry.",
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
      "Re-reviewed 2026-12-24 11:47 UTC. Pharos still publishes no price. CoinGecko's $0.98964 ($256.78 in 24h volume) remains frozen at 2026-11-06T23:11:07Z, beyond the seven-day low-volume budget. The ticker lookup returned coin not found. DefiLlama detail 160 has a null price, its coins API has no CoinGecko or Rootstock contract quote, and DexScreener and GeckoTerminal returned no exact-contract pools. Sovryn's Nov 10 manifest records Mynt conversions blocked by the ZUSD halt at its Nov 7 checkpoint (#2322). The incident thread has no post after Nov 25, and the forum lists no reopening notice. Ops rechecks market and conversion recovery by expiry.",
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
      "Re-reviewed 2026-12-24 11:47 UTC. Pharos still publishes no price. DefiLlama detail 390 publishes price null, and its coins API returned no quotes for Ethereum, Avalanche, Sonic or Monad. CoinGecko search still finds no FinChain listing, and exact-contract DexScreener reads on Ethereum and Avalanche returned empty arrays. FinChain's API reports 5,017,756.10 FUSD total supply across Avalanche, Ethereum, Monad, Sonic and exSat with a FUSDLP reserve ratio of 1.001322, and no FUSD market quote. Ops rechecks issuer and market sources by expiry.",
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
      "Re-reviewed 2026-12-24 11:47 UTC. Pharos still publishes no price. CoinGecko's $0.994825 ($1,976.63 in 24h volume) remains frozen at 2026-10-31T13:14:42Z, beyond the seven-day low-volume budget. The ticker lookup returned coin not found. DefiLlama's coins API has no CoinGecko or Rootstock contract quote and GeckoTerminal returned no exact-contract pools. Sovryn records the Nov 2 XUSD/WRBTC delisting. The latest incident thread post is still the Nov 25 question about the 66,134.071550 XUSD in escrow, without an answer. Ops retains the separate loss, redemption and lifecycle decision and rechecks for a market by expiry.",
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
      "Re-reviewed 2026-12-24 11:47 UTC. Pharos still publishes no price. At Ethereum block 26700019 (11:44:59 UTC, 0x16e9e5c617aff321b613470e6a51044965bbb984feeaea71eac73b78416cbdab), the K3 vault remains paused with totalAssets() of 4.785067 BOLD (4.779790 on Dec 19) against 4.372e19 sBOLD shares. Its BOLD token balance is unchanged at 1.000000. convertToAssets(1e18) returns zero. CoinGecko has no quote or tickers, DefiLlama's coins API returned no quote, DexScreener returned no pairs and GeckoTerminal's largest pool held $47.15 with zero 24h volume. Keep cached-rate rescue disabled and the economic-float-unreconciled supply hold intact. Ops rechecks sources by expiry. The Nov 23 owner decision in #2106 awaits the K3 recovery outcome before restoration or cemetery, with no fixed lifecycle deadline.",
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
      "Re-reviewed 2026-12-24 11:47 UTC. Pharos still publishes no price. Orca pool 63DFX4pkJkDs4LV5s1x1Z1658rkx8yvt7MY9XXGsBMUh reported 110.378200 USDC in the output vault at a 0.99005 USDC mark, far below the 9,405 USDC needed to sell 10,000 MOVEUSD within 5% of spot. DefiLlama detail 389 has a null price and CoinGecko returned no quote for cfx-moveusd. Ops rechecks depth and admissible markets by expiry. Keep the executable quote guard (#1921, #2056).",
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
      "Re-reviewed 2026-12-25 17:00 UTC (DEC-20261225-6 D1). CoinGecko bilira last updated at 2026-12-20T02:21:32Z ($0.01940338 on $1.02 in 24h volume) with zero tickers, so its 7-day coingecko-low-volume fallback expires on December 27. DefiLlama detail 300 reports price null, and coins.llama.fi returns no quote for coingecko:bilira or the Ethereum and Avalanche contracts. Exact-contract DexScreener queries return empty on Ethereum and Avalanche. GeckoTerminal lists only sub-floor dust pools (Ethereum: 9 pools, largest TRYB/3Crv at $1,270.25 reserve and $0.00 24h volume; Avalanche: 16 pools, largest TRYB/USDC.e at $57.40 and $0.00 24h volume). BiLira remains operational; Ops rechecks for an admissible market by expiry.",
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
      "Reviewed 2026-12-25 17:00 UTC (DEC-20261225-6 D1, #2838). HBD stays active as a live Hive native asset ($7.48M market cap), but CoinGecko hive_dollar ($0.731102, $0 market cap) remains frozen at 2026-12-07T06:31:45Z with zero tickers and coins.llama.fi returns no quote. Pharos relies on the Hive internal market feed, which intermittently falls below admission thresholds across runs while supply valuation uses the last published market price up to 24h (DEC-20261225-2). Acknowledged while Ops investigates secondary feed coverage; bypassed automatically whenever the Hive market returns an observed price.",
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
      "Reviewed 2026-12-24 10:50 UTC. Pharos stops copying USDC's price to iUSD because the vault behind it was drained. Two Initia nodes still report halt block 24,692,814 (2026-12-16T12:56:45Z) as the latest block, where the vault held 589.999349 USDC.inj against 1,449,615.039066 iUSD. No iUSD trade can settle while the chain is halted. CoinGecko's $1.45 is frozen at 2026-12-17T20:51:09Z and its only ticker is marked stale and anomalous. DefiLlama's contract quote kept moving after the halt, so it does not come from iUSD trades and is excluded. Ops rechecks the chain, the vault and the markets by expiry (#2815).",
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
      "Reviewed 2026-12-24 18:34 UTC. No usable price exists. CoinGecko's $0.00004715 ($911.69 in 24h volume) is frozen at 2026-12-15T13:10:38Z, beyond the seven-day low-volume budget, and its ticker list is empty. DefiLlama detail 505 has a null price and its coins API returned no quote for CoinGecko or the Ethereum, BNB Chain and Polygon contracts. DexScreener's pairs on those chains hold about $2,317 with $25 in 24h volume, far below the liquidity floor, and quote $0.00002 to $0.00008. The issuer's website shows no market quote. The rupiah FX rate is not used as a price. Ops rechecks for an admissible quote by expiry (DEC-20261224-5).",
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
      "Reviewed 2026-12-25 19:08 UTC (DEC-20261225-5 D13). Drained Curve NUSD/USDC pool 0x7e19...3b09 ($26.5K reserve, $0 24h volume) was removed from primary pricing, leaving no admissible market quote. At Ethereum block 26709355 (2026-12-25T19:07:59Z), NUSD supply is 22,574,053.50 (matching DefiLlama detail 346, price null), CoinGecko nusd-2 is frozen at 2026-08-14T09:50:50Z, DexScreener returns no Ethereum pairs, and all GeckoTerminal pools are sub-floor with zero 24h volume. NusdRedemption (0xb3f07d3392102fc23264a78e2a1a8b6421123828) remains unpaused and actively paying 0.51 USDC per burned NUSD (latest payout 2026-12-25T04:49:35Z, block 26705103, tx 0xa656fde8...; treasury 0xfee69fa9c94b9d967390a4f4144e2746603ec1ed holds 1,853,755.74 USDC). NUSD stays active-unpriced while recovery payouts continue; Ops rechecks redemption status and markets by expiry.",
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
      "Reviewed 2026-12-26 10:21 UTC (DEC-20261226-10). Sigma bnbUSD stays active with $294,964 of DefiLlama supply and no list or BSC contract quote. CoinGecko reported $0.790022 at 2026-12-25T14:23:30Z on $2.98 of 24h volume. Both Curve tickers were stale and the quote fails the micro-volume deviation guard. DexScreener returned no BSC pairs. Ops rechecks for a market price by expiry. This review leaves depeg monitoring in force.",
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
      "Reviewed 2026-12-26 10:21 UTC (DEC-20261226-11). DefiLlama reports $985,586 in MXNT supply. Its list and Ethereum contract feeds repeat the same $0.05038164 peso rate for MXNT and tMXN. It matches Chainlink MXN/USD at BSC block 141583305. DexScreener returned no MXNT pairs on Ethereum. Ops rechecks for an independent market quote by expiry.",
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
      "Reviewed 2026-12-26 10:21 UTC (DEC-20261226-11). DefiLlama reports $170,499 in tMXN supply. Its list and Ethereum contract feeds repeat the same $0.05038164 peso rate for tMXN and MXNT. It matches Chainlink MXN/USD at BSC block 141583305. CoinGecko last quoted $0.04943519 at 2026-12-25T21:43:07Z. The Uniswap tMXN/USDC pool had only $1,203 of liquidity and $4.32 of 24h volume. Ops rechecks for an admissible independent quote by expiry.",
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
      "Reviewed 2026-12-27 11:15 UTC (DEC-20261227-2, #2709). XO Cash stays active with $24.09M on-chain Solana supply and no admissible market price. Jupiter V3 quotes ~$0.9998 (slot 486551167) with omitted liquidity, so the $50K liquidity admission gate rightly rejects it; CoinGecko xo-cash, DefiLlama, DexScreener, and on-chain DEX liquidity report zero admissible pools. Short expiry aligns with XO's suspended live-reserve review deadline (reviewBy 2026-12-30, owned by Ops); this review does not satisfy or extend that reserve/lifecycle review.",
    sources: [
      "https://api.jup.ag/price/v3?ids=xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://api.coingecko.com/api/v3/simple/price?ids=xo-cash&vs_currencies=usd&include_24hr_vol=true&include_last_updated_at=true",
      "https://api.dexscreener.com/token-pairs/v1/solana/xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://explorer.solana.com/address/xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y",
      "https://github.com/TokenBrice/pharos-watch/issues/2709",
    ],
    reviewedAt: Date.UTC(2026, 11, 27, 11, 15) / 1000,
    expiresAt: Date.UTC(2026, 11, 30, 23, 59) / 1000,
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
