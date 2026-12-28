import {
  CORE_STABLECOIN_AGGREGATE_UNIVERSE,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
} from "../types/aggregate-universe-constants";

export function isKinesisWrapperSupplyId(id: string): boolean {
  return id === "kau-kinesis" || id === "kag-kinesis";
}

const UTC_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function formatUtcShortDate(unixSec: number): string {
  const date = new Date(unixSec * 1000);
  return `${UTC_SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

export interface MarketPerimeterMarker {
  readonly id: string;
  readonly date: string;
  readonly tsMs: number;
  readonly shortLabel: string;
  readonly note: string;
}

export const MARKET_PERIMETER_MARKERS: readonly MarketPerimeterMarker[] = [
  {
    id: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
    date: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
    tsMs: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC * 1000,
    shortLabel: "Listing policy v2",
    note: `Listing policy v2 (${formatUtcShortDate(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC)}): Pharos totals and non-USD cohorts exclude tokenized fund shares; prior history is unchanged (provider-sourced charts may still include some).`,
  },
] as const;

/**
 * One clock for the entries first published by the 2026-12-24 release (#2340, #2789, #2807, #2813). Provisional: set it before
 * the merge, then to the first production publication. A clock later than the deploy shows the wider supply as growth;
 * one from an earlier UTC day than the deploy counts a daily row of the old quantity as new.
 * The exported clocks also start Mint/Burn issuer-wallet rules: move them only together with that changelog's `effectiveAt`.
 */
export const RELEASE_2026_12_24_CHANGED_AT = Date.parse("2026-12-24T23:30:00Z") / 1000;
/** The same for the release after it (#2813), planned for a merge at 07:25 UTC. */
const RELEASE_2026_12_25_CHANGED_AT = Date.parse("2026-12-25T07:30:00Z") / 1000;
/** The same for the second release of that day (#2813, #2780). Provisional, planned for 15:00 UTC. */
export const RELEASE_2026_12_25_SECOND_CHANGED_AT = Date.parse("2026-12-25T15:00:00Z") / 1000;

/**
 * changedAt is first publication of the redefined quantity; evidence may have been read earlier.
 * Fences compare observation clocks, so when the first published packet carries an earlier
 * supply observation (JLTXX: finalized-block read), changedAt sits at that observation instead.
 * marketWide marks a step large enough to break whole-market comparisons (total all-time high,
 * market trajectories and ranges); other entries only withhold their own asset's comparisons.
 */
export const SUPPLY_PERIMETER_CHANGES = [
  {
    stablecoinId: "gho-aave",
    changedAt: Date.parse("2026-11-13T10:30:00Z") / 1000,
    chainIds: ["ethereum", "arbitrum", "monad", "plasma"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/987",
    marketWide: true,
  },
  // Quantoz, 2026-11-13: DefiLlama reports the issuer's XRPL treasury account as unreleased. EURQ was
  // then outside the chain dropout guard (CoinGecko detail provider), so the 03:15 UTC sync published the
  // lower figure directly; that clock is inferred from USDQ's pair, which changed in the same commit.
  {
    stablecoinId: "eurq-quantoz",
    changedAt: Date.parse("2026-11-13T03:15:41Z") / 1000,
    chainIds: ["xrpl"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/commit/110fb5b87eaebe9c3f0c957967a91b6d591cf8f3",
    marketWide: false,
  },
  {
    stablecoinId: "usdq-quantoz",
    changedAt: Date.parse("2026-11-13T14:00:00Z") / 1000,
    chainIds: ["xrpl"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/commit/110fb5b87eaebe9c3f0c957967a91b6d591cf8f3",
    marketWide: false,
  },
  // Pricing v6.80: reviewed refusals end CoinGecko gap-fills whose missing-chain remainder is not that chain's stock
  // (USDf: $163.6M Solana remainder double counting DefiLlama's bridged BSC + XDC rows; wPEN: $9.4K HyperEVM
  // remainder with zero supply; apxUSD: $18.9M Solana remainder against 6.27M on-chain). Each refusal takes effect
  // at this clock, so earlier published values counted the larger quantity. Set it at or after the deploy.
  {
    stablecoinId: "usdf-falcon",
    changedAt: Date.parse("2026-11-13T23:00:00Z") / 1000,
    chainIds: ["solana"],
    evidenceUrl: "https://solscan.io/token/9ksrtYx1vnRxr4X5YqmGxqRMRBhgsc6FfQwWjB1KZq2x",
    marketWide: false,
  },
  {
    stablecoinId: "wpen-ripio",
    changedAt: Date.parse("2026-11-13T23:00:00Z") / 1000,
    chainIds: ["hyperevm"],
    evidenceUrl: "https://purrsec.com/token/0x4f34c8b3b5fb6d98da888f0fea543d4d9c9f2ebe",
    marketWide: false,
  },
  {
    stablecoinId: "apxusd-apyx",
    changedAt: Date.parse("2026-11-13T23:00:00Z") / 1000,
    chainIds: ["solana"],
    evidenceUrl: "https://solscan.io/token/HAYQtfJEQ9DbDbaHEhxfGsWbSZ3ywthdsVB3PuB72DYe",
    marketWide: false,
  },
  // Legacy FRAX, 2026-11-19: DefiLlama PR #1001 counts only legacy FRAX under id 6 (frxUSD and canonical L2
  // FRAX removed; list total $136.7M -> $76.0M, no Fraxtal row). Pharos carried the old quantity under the
  // chain-dropout quarantine until the reviewed Fraxtal exclusion takes effect at this clock.
  {
    stablecoinId: "frax-frax",
    changedAt: Date.parse("2026-11-19T20:00:00Z") / 1000,
    chainIds: ["ethereum", "fraxtal"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1001",
    marketWide: false,
  },
  // XAUT, 2026-11-19: PR #2157 let the scoped read reach Tether's disclosure, so XAUT moved from DefiLlama's
  // protocol cap to canonical Ethereum supply minus the Tether treasury balance, reconciled to that disclosure
  // (749,423.564532 XAUT; about $2.71B against $2.97B). The 21:45 UTC sync first published it; its finalized
  // block (21:29:59 UTC) is earlier evidence, not adoption.
  {
    stablecoinId: "xaut-tether",
    changedAt: Date.parse("2026-11-19T21:45:15Z") / 1000,
    chainIds: ["ethereum"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/pull/2157",
    marketWide: false,
  },
  // Movement USDCx, 2026-11-22: Pricing v6.91 prefers Movement's pinned-ledger ConcurrentSupply reconciled to
  // Ethereum Circle xReserve (562,714.44 USDCx vs 568,408.47 USDC, +101.19 bps excess) over CoinGecko's
  // stalled market cap ($600,982 frozen since 2026-11-14T00:41:51Z). The 14:45:16 UTC sync, the first on the
  // released Worker, first published it.
  {
    stablecoinId: "usdcx-movement",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["movement"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2145",
    marketWide: false,
  },
  // === #2169 Wave-1 non-USD reviewed on-chain supply checkpoints ===
  // Transition from undated DefiLlama USD caps to clocked on-chain native totalSupply()
  // checkpoints so DEWS 1d/7d supply velocity activates cleanly without FX-deflation noise.
  // Live parity verified 2026-11-22 within 0.00%-0.074% of DefiLlama (asset-scoped cutovers). The 14:45:16 UTC
  // sync, the first on the released Worker, dropped the DefiLlama rows and first published native counts.
  {
    stablecoinId: "eurcv-societe-generale-forge",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["ethereum", "xrpl", "stellar", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "jpysc-sbi-startale",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["ethereum"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "brla-brla-digital",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["polygon", "gnosis", "celo", "moonbeam"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "zchf-frankencoin",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["ethereum", "optimism", "gnosis", "base", "arbitrum", "polygon", "avalanche", "sonic"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "euri-banking-circle",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["ethereum", "bsc"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  // === #2169 D5: EURC reviewed on-chain circulating supply checkpoints ===
  // Transition from undated DefiLlama USD cap to clocked 9-chain issuer-native circulating supply
  // (Solana minus Circle's three official pre-mint treasury accounts; five Ethereum-escrowed
  // bridge representations conserved in Ethereum totalSupply). Live parity verified 2026-11-23
  // within -0.000055% of Circle's API (459,761,121.36 vs 459,761,376.36 EURC). Released so the
  // Worker deploy completes before the 16:45 UTC quarter-hourly sync-stablecoins slot, the first
  // production run on the new perimeter.
  {
    stablecoinId: "eurc-circle",
    changedAt: Date.parse("2026-11-23T16:45:00Z") / 1000,
    chainIds: [
      "ethereum", "base", "avalanche", "worldchain", "stellar", "solana", "cronos", "plasma", "arc",
      "polygon", "sonic", "tempo", "cardano", "optimism",
    ],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  // === #2306: wM (wm-m0) 17-chain reviewed native on-chain supply plan (Pricing v6.96) ===
  // Switched wM from withheld CoinGecko fallback to reviewed 17-chain clocked native on-chain
  // supply (preferMcap: true; Option A2) after proving M0 Portal V2 / Portal Lite / Solana
  // Portal zero-escrow burn-and-mint semantics and Ethereum HubPortal L1 Nexus bound.
  // Aligned to Pricing v6.96 activation (2026-11-25T13:30:00Z, Unix 1795613400).
  {
    stablecoinId: "wm-m0",
    changedAt: Date.parse("2026-11-25T13:30:00Z") / 1000,
    chainIds: [
      "ethereum", "solana", "arbitrum", "base", "plume", "linea", "bsc", "hyperevm", "soneium",
      "plasma", "citrea", "monad", "optimism", "rise", "0g", "sei", "fluent",
    ],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2306",
    marketWide: false,
  },
  // === Listing Policy v2 PR-1B Wave-0 tokenized-fund re-admissions (Pricing v6.99) ===
  // Re-admit WTGXX (8-chain native), TBILL (5-chain native excl. XRPL hotwallet),
  // JLTXX (2-chain finalized Ethereum + Solana Token-2022 pinned shares), and CETES
  // (6-chain native incl. Stellar Horizon SAC) on preferred native supply plans.
  // The 10:45:15 UTC sync (first on the PR-1B Worker) first published WTGXX, TBILL and CETES;
  // JLTXX first published on the 11:00:31 UTC sync, but that packet's finalized-block supply
  // observation is 10:43:35 UTC; the fence compares observation clocks, so it sits there.
  {
    stablecoinId: "wtgxx-wisdomtree",
    changedAt: Date.parse("2026-11-27T10:45:15Z") / 1000,
    chainIds: ["arbitrum", "avalanche", "base", "ethereum", "optimism", "plume", "stellar", "solana"],
    evidenceUrl: "https://stellar.wisdomtree.com/.well-known/stellar.toml",
    marketWide: false,
  },
  {
    stablecoinId: "tbill-openeden",
    changedAt: Date.parse("2026-11-27T10:45:15Z") / 1000,
    chainIds: ["ethereum", "arbitrum", "solana", "xrpl", "bsc"],
    evidenceUrl: "https://docs.openeden.com/tbill/smart-contract-addresses",
    marketWide: false,
  },
  {
    stablecoinId: "jltxx-jpmorgan",
    changedAt: Date.parse("2026-11-27T10:43:35Z") / 1000,
    chainIds: ["ethereum", "solana"],
    evidenceUrl: "https://www.sec.gov/Archives/edgar/data/1659326/000119312526410014/d172947d497.htm",
    marketWide: false,
  },
  {
    stablecoinId: "cetes-etherfuse",
    changedAt: Date.parse("2026-11-27T10:45:15Z") / 1000,
    chainIds: ["solana", "base", "polygon", "monad", "stellar", "avalanche"],
    evidenceUrl: "https://api.etherfuse.com/statement/attestation/9fa9cef5-3077-435d-9bcf-9f3990256ab3.pdf",
    marketWide: false,
  },
  // === Listing Policy v2 PR-3 mGLO six-chain native supply plan (Pricing v7.0) ===
  // Admit Midas Fasanara Global Open (mGLO) on reviewed 6-chain additive native supply
  // (Base, Robinhood Chain, Ethereum, X Layer, Optimism, Monad; preferMcap: true).
  // The first PR-3 sync at 16:00:29 UTC withheld mGLO; the 16:15:39 UTC sync first published it.
  {
    stablecoinId: "mglo-midas-fasanara",
    changedAt: Date.parse("2026-11-27T16:15:39Z") / 1000,
    chainIds: ["base", "robinhood", "ethereum", "xlayer", "optimism", "monad"],
    evidenceUrl: "https://raw.githubusercontent.com/midas-apps/midas-por-v2/main/tokens.json",
    marketWide: false,
  },
  // === #2169 Wave 2 non-USD native checkpoints + #2393 CADC legacy/successor registers (Pricing v7.2) ===
  // Undated DefiLlama caps move to clocked complete native rosters: CADD adds Solana, Tempo and Arc
  // (owner ruling D8), CADC counts its legacy and successor registers (D10), and KRWQ, XOFm, ZARm and
  // tGBP reconcile to DefiLlama's native totals. Dated to the first sync-stablecoins on the PR #2446
  // build (14:15:36 UTC), or to tGBP's earlier first pinned observation (14:15:35 UTC); the old
  // Worker's last run (14:00:30 UTC) published undated DefiLlama caps for all six.
  {
    stablecoinId: "cadd-cad-digital",
    changedAt: Date.parse("2026-11-28T14:15:36Z") / 1000,
    chainIds: ["ethereum", "base", "solana", "tempo", "arc"],
    evidenceUrl: "https://tetradg.com/supported-blockchains/",
    marketWide: false,
  },
  {
    stablecoinId: "krwq-iq",
    changedAt: Date.parse("2026-11-28T14:15:36Z") / 1000,
    chainIds: ["ethereum", "base", "polygon", "fraxtal", "codex", "morph-l2"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "xofm-mento",
    changedAt: Date.parse("2026-11-28T14:15:36Z") / 1000,
    chainIds: ["celo"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "zarm-mento",
    changedAt: Date.parse("2026-11-28T14:15:36Z") / 1000,
    chainIds: ["celo"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "tgbp-tokenised",
    changedAt: Date.parse("2026-11-28T14:15:35Z") / 1000,
    chainIds: ["ethereum", "base", "bsc", "polygon", "avalanche", "solana", "arbitrum", "gnosis", "arc"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2169",
    marketWide: false,
  },
  {
    stablecoinId: "cadc-cad-coin",
    changedAt: Date.parse("2026-11-28T14:15:36Z") / 1000,
    chainIds: ["ethereum", "polygon", "arbitrum", "base", "linea", "solana"],
    evidenceUrl: "https://loon.finance/cadc",
    marketWide: false,
  },
  // DefiLlama excludes unborrowed FiRM liquidity, anDOLA and L2 Fed farmer inventory.
  // Only Ethereum's carried gross-issuance baseline needs a reviewed release.
  {
    stablecoinId: "dola-inverse-finance",
    changedAt: Date.parse("2026-11-30T12:00:00Z") / 1000,
    chainIds: ["ethereum"],
    reviewedChainUsdRange: [47_000_000, 63_000_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1036",
    marketWide: false,
  },
  // === #2363 JPYm conserved Celo native stock (Pricing v7.63, owner ruling D3) ===
  // DefiLlama 363 sums Celo supply and the NTT-backed Monad representation; the reviewed plan now
  // publishes Celo's conserved stock (about -26.9% in units). Provisional at the planned 20:00 UTC
  // activation slot: re-date to the supply observation clock of the first published packet.
  {
    stablecoinId: "jpym-mento",
    changedAt: Date.parse("2026-12-16T20:00:00Z") / 1000,
    chainIds: ["celo", "monad"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2363",
    marketWide: false,
  },
  // === #2625 CoinGecko supply defects (Pricing v7.63, owner rulings D9/D9a) ===
  // strUSD leaves CoinGecko's Ethereum+Monad sum for conserved Ethereum stock (about -26.8%); asUSDF
  // leaves a cap frozen since 2026-09-30 for live BSC stock (about +113%). Same provisional slot.
  {
    stablecoinId: "strusd-tori",
    changedAt: Date.parse("2026-12-16T20:00:00Z") / 1000,
    chainIds: ["ethereum", "monad", "pharos"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2625",
    marketWide: false,
  },
  {
    stablecoinId: "asusdf-astherus",
    changedAt: Date.parse("2026-12-16T20:00:00Z") / 1000,
    chainIds: ["bsc"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2625",
    marketWide: false,
  },
  // === 2026-12-22 native roster review (Pricing v7.67) ===
  // EURC adds Circle's native Ink stock (about +4.3% in units). yoUSD leaves CoinGecko's Base-only
  // supply for all three native vaults (about 4.3x in units). USAT keeps its total and moves the
  // OFT-locked stock from Ethereum to Avalanche and Celo. sUSDai, PAXG, WTGXX and MXNe add newly
  // listed native chains; USDSC and USDX replace incomplete provider counts; USDat keeps its
  // total and moves CCIP-locked stock to the remote chains. The Worker went live
  // at 02:27 UTC, between the last old-roster sync (02:15:35) and the first new one (02:30:20).
  {
    stablecoinId: "eurc-circle",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["ink"],
    evidenceUrl: "https://developers.circle.com/stablecoins/eurc-contract-addresses",
    marketWide: false,
  },
  {
    stablecoinId: "yousd-yield-optimizer",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["base", "ethereum", "arbitrum"],
    evidenceUrl: "https://docs.yo.xyz/protocol/contract-addresses",
    marketWide: false,
  },
  {
    stablecoinId: "usat-tether",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["ethereum", "avalanche", "celo"],
    evidenceUrl: "https://usat.io/supported-protocols",
    marketWide: false,
  },
  {
    stablecoinId: "susdai-usd-ai",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["xlayer", "ink"],
    evidenceUrl: "https://app.usd.ai/",
    marketWide: false,
  },
  {
    stablecoinId: "paxg-paxos",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["robinhood"],
    evidenceUrl: "https://docs.paxos.com/guides/path/supported-networks.md",
    marketWide: false,
  },
  {
    stablecoinId: "wtgxx-wisdomtree",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["tempo"],
    evidenceUrl: "https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/",
    marketWide: false,
  },
  {
    stablecoinId: "usdat-saturn",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["ethereum", "monad", "bsc", "xlayer"],
    evidenceUrl: "https://saturncredit.gitbook.io/saturn-docs/operations-and-governance/key-addresses.md",
    marketWide: false,
  },
  {
    stablecoinId: "usdsc-startale",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["soneium", "ethereum"],
    evidenceUrl: "https://app.startale.com/",
    marketWide: false,
  },
  {
    stablecoinId: "mxne-real-mxn",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["celo", "polygon"],
    evidenceUrl: "https://docs.brale.xyz/coverage/token-contracts",
    marketWide: false,
  },
  {
    stablecoinId: "usdx-hex-trust",
    changedAt: Date.parse("2026-12-23T02:28:00Z") / 1000,
    chainIds: ["ethereum", "flare", "songbird"],
    evidenceUrl: "https://api.htdigitalassets.com/alm-stablecoin-db/metrics/allchains_usdx_supply",
    marketWide: false,
  },
  // The release adds the ADI Chain share class.
  {
    stablecoinId: "buidl-blackrock",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["adi"],
    evidenceUrl: "https://public-feed.securitize.io/asset-info?symbol=BUIDL",
    marketWide: false,
  },
  // === 2026-12-24 provider accounting corrections (#2813) ===
  // DefiLlama PR #1064 (merged 01:09 UTC) leaves out the 45,000,000 GHO in Aave's Avalanche GhoReserve: Avalanche
  // block 103966976 reads 65,076,764.46 GHO, so 20,076,764.46 circulate. PR #1061 (merged 01:26 UTC) counts BtcUSD on
  // Base by the 848,505.45 locked behind it on Bifrost, not by Base's 3,734,259.07 supply; native Bifrost supply is
  // 2,351,056.03. The chain dropout guard has held both rows since the 03:15:35 UTC sync, so `changedAt` must be later
  // than that.
  {
    stablecoinId: "gho-aave",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["avalanche"],
    reviewedChainUsdRange: [15_000_000, 26_000_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1064",
    marketWide: false,
  },
  {
    stablecoinId: "btcusd-btcfi",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["base"],
    reviewedChainUsdRange: [700_000, 1_000_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1061",
    marketWide: false,
  },
  // PR #1072 (merged 01:48 UTC) leaves out Quantoz's Ethereum treasury and the contract owner. The treasury sent the owner
  // 5,000,000 USDQ on 2026-10-30, burned on 2026-11-03. Block 26702134: 2,000,000 less 1,546,006.18. Held since 15:15:36 UTC.
  {
    stablecoinId: "usdq-quantoz",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum"],
    reviewedChainUsdRange: [350_000, 600_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1072",
    marketWide: false,
  },
  // === 2026-12-24 settled supply plans (#2807, #2813) ===
  // GLDY leaves a frozen CoinGecko cap for the Base total (about +24% in units) and shows its Solana part.
  // svZCHF adds three native vaults (about +38% in units). spUSDC and spUSDT value each chain by its own
  // share price (about -0.7% and -0.2% in USD, same units). savUSD keeps its total, names the CCIP-locked
  // stock on Base and Arbitrum, and moves Stellar's 7.44M out of the Avalanche row.
  {
    stablecoinId: "gldy-streamex",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["base", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2807",
    marketWide: false,
  },
  {
    stablecoinId: "svzchf-frankencoin",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["gnosis", "base", "optimism"],
    evidenceUrl: "https://github.com/Frankencoin-ZCHF/Frankencoin/blob/main/exports/address.config.ts",
    marketWide: false,
  },
  {
    stablecoinId: "susdc-spark",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["avalanche", "xlayer"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "susdt-spark",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["arbitrum", "xlayer"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "savusd-avant",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["avalanche", "base", "arbitrum", "stellar"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  // Solayer sUSD (#2340): DefiLlama's 713,984 multiplied the displayed supply, which already holds the accrual, by a
  // price that holds it too. The raw supply times the program's fixed payout is about 624,333 USD (-12.6%).
  {
    stablecoinId: "susd-solayer",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2340",
    marketWide: false,
  },
  // DEC-20261224-1 (#2813): the full chain count replaces a provider figure for six coins, and BRLA adds six
  // chains. CHFm and apyUSD fall because the provider counted bridged tokens twice. The others change by the
  // chains or retired tokens the provider had wrong.
  {
    stablecoinId: "chfm-mento",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["celo", "monad"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "apyusd-apyx",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "base", "bsc", "monad", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "brz-transfero",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "polygon", "bsc", "base", "arbitrum", "avalanche", "solana", "celo", "chiliz", "tempo"],
    evidenceUrl: "https://transfero.com/brz-stablecoin",
    marketWide: false,
  },
  {
    stablecoinId: "eurau-allunity",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "base", "stellar", "arbitrum", "optimism", "polygon", "bsc", "solana", "arc", "tempo"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "brla-brla-digital",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["base", "ethereum", "bsc", "avalanche", "arc", "tempo"],
    evidenceUrl: "https://integration-guide.avenia.io/docs/Operations/combinations.md",
    marketWide: false,
  },
  {
    stablecoinId: "zaru-blocktower",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["solana", "ethereum", "base", "arc"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "audx-aussie-dollar-token",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "polygon", "base", "ink", "conflux", "xdc", "redbelly"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  // The first drift run found five more AUDX chains with 1 AUDX between them. This entry needs its own clock if it is
  // published later than the one above.
  {
    stablecoinId: "audx-aussie-dollar-token",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["bsc", "arbitrum", "morph-l2", "hyperevm", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2823",
    marketWide: false,
  },
  // Owner ruling DEC-20261224-1 (#2789): two funds move from CoinGecko's cap to their own contracts.
  {
    stablecoinId: "thbill-theo",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "arbitrum", "base", "hyperevm", "stable"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2789",
    marketWide: false,
  },
  {
    stablecoinId: "onyc-onre",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["solana", "ethereum"],
    evidenceUrl: "https://docs.onre.finance/technical-resources/token-configuration-and-reference.md",
    marketWide: false,
  },
  // Owner ruling DEC-20261224-1 (#2813): stock held by the issuer or the protocol leaves five supplies.
  // The plan comments in onchain-supply-probe.ts give the evidence for every wallet.
  {
    stablecoinId: "usdon-ondo",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "bsc", "solana"],
    evidenceUrl: "https://sourcify.dev/server/v2/contract/56/0xc58584ff45b06822f49ec8871ba8af9b8943a689?fields=sources",
    marketWide: false,
  },
  {
    stablecoinId: "money-defi-money",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["arbitrum", "optimism", "base"],
    evidenceUrl: "https://docs.defi.money/welcome/protocol-components/peg-keepers",
    marketWide: false,
  },
  {
    stablecoinId: "lisusd-lista",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["bsc"],
    evidenceUrl: "https://docs.bsc.lista.org/for-developer/smart-contract",
    marketWide: false,
  },
  {
    stablecoinId: "meusd-mezo",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["mezo", "ethereum", "base"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "apxusd-apyx",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "base", "bsc", "monad", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/blob/main/shared/data/stablecoins/domains/mint-authority/apxusd-apyx.json",
    marketWide: false,
  },
  // Owner ruling DEC-20261224-3 (#2813): GGBR leaves out the issuer's treasury and loss reserve, and IDRX counts the
  // retired Solana token that the issuer still redeems. IDRX's minter Safe is left out under DEC-20261224-1.
  {
    stablecoinId: "ggbr-goldfish-gold",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum"],
    evidenceUrl: "https://goldfishgold.com/transparency",
    marketWide: false,
  },
  {
    stablecoinId: "idrx-idrx",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["polygon", "base", "bsc", "celo", "klaytn", "monad", "gnosis", "worldchain", "solana"],
    evidenceUrl: "https://docs.idrx.co/introduction/supported-chain-and-contract-address.md",
    marketWide: false,
  },
  // Owner ruling DEC-20261224-4 (#2823): 4,098,013.95 of 6,365,298.20 MYRC sit in a wallet that counts as Blox's own.
  {
    stablecoinId: "myrc-blox",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "arbitrum", "base"],
    evidenceUrl: "https://cdn.blox.my/attestations/2026/Blox%20Attestation%20Report-2026-10-October.pdf",
    marketWide: false,
  },
  // cUSD (#2823): DefiLlama counted the LayerZero copies on MegaETH and Tempo twice, about 55,000 USD (-0.12%).
  {
    stablecoinId: "cusd-cap",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "megaeth", "tempo", "katana"],
    evidenceUrl: "https://docs.cap.app/developers/addresses",
    marketWide: false,
  },
  // Coins counted for the first time on chains that had no supply reader (#2813).
  {
    stablecoinId: "xmd-metal-dollar",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["xpr", "ethereum"],
    evidenceUrl: "https://metaldollar.com/networks",
    marketWide: false,
  },
  {
    stablecoinId: "kgst-kyrgyz-som",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["bsc", "tron"],
    evidenceUrl: "https://tronscan.org/#/token20/TN3cfcFhLrdNZhMdHZVZ4z2XFWb7uB9CXg",
    marketWide: false,
  },
  {
    stablecoinId: "usdrf-realfi",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["cardano", "ethereum"],
    evidenceUrl: "https://etherscan.io/token/0xd75647217206052f6090678905026aa374431563",
    marketWide: false,
  },
  {
    stablecoinId: "xaum-matrixdock",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "bsc", "sui", "plume", "solana", "stellar", "hyperevm", "arc"],
    evidenceUrl: "https://www.matrixdock.com/xaum",
    marketWide: false,
  },
  // ADR-8(e) (#2813): a chain the provider leaves out joins four totals. A leg starts only on this clock's UTC day.
  {
    stablecoinId: "wars-argentine-peso",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["hyperevm", "arc"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2813",
    marketWide: false,
  },
  {
    stablecoinId: "frxusd-frax",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["somnia"],
    evidenceUrl: "https://explorer.somnia.network/token/0x00000000d61733e7a393a10a5b48c311abe8f1e5",
    marketWide: false,
  },
  {
    stablecoinId: "cusd-celo",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["polygon"],
    evidenceUrl: "https://polygonscan.com/token/0xbc69212b8e4d445b2307c9d32dd68e2a4df00115",
    marketWide: false,
  },
  {
    stablecoinId: "uusd-anything-labs",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["robinhood"],
    evidenceUrl: "https://uusd.ai/developers",
    marketWide: false,
  },
  // === 2026-12-25 issuer and protocol stock (DEC-20261224-1, #2813) ===
  // msUSD leaves out 23,757,675 tokens that Metronome holds itself (53% of 44,966,870).
  {
    stablecoinId: "msusd-metronome",
    changedAt: RELEASE_2026_12_25_CHANGED_AT,
    chainIds: ["ethereum", "optimism", "base", "plasma", "hemi"],
    evidenceUrl: "https://etherscan.io/address/0x4c73f025a1947ec770327b9956fc61f535f72c22",
    marketWide: false,
  },
  // M keeps its total. Its rows change: Solana loses the old mint's 15,470,452 M, which no bridge deposit covers. Noble's
  // 1,267,524 M has no contract we can read and joins the Ethereum row. Linea, Soneium, RISE, Fluent, BNB Chain and Base leave it.
  {
    stablecoinId: "m-m0",
    changedAt: RELEASE_2026_12_25_CHANGED_AT,
    chainIds: ["ethereum", "solana", "noble", "linea", "soneium", "rise", "fluent", "bsc", "base", "optimism", "plume"],
    evidenceUrl: "https://etherscan.io/token/0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b?a=0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd",
    marketWide: false,
  },
  // AUSD leaves out 15,870,637 tokens that Agora holds back (15% of 108,183,397) and 162,633 on Sui, Injective and CORE
  // that no reader can count yet (DEC-20261225-1).
  {
    stablecoinId: "ausd-agora",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["ethereum", "monad", "polygon", "avalanche", "arbitrum", "katana", "solana", "sui", "injective"],
    evidenceUrl: "https://api.agora.finance/v0/metrics",
    marketWide: false,
  },
  // xDAI counts the native coin, not only wrapped WXDAI (DEC-20261224-4, #2780). Its stored days are repaired before this
  // takes effect, so the chart has no step.
  {
    stablecoinId: "xdai-gnosis",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["gnosis"],
    evidenceUrl: "https://docs.gnosischain.com/about/tokens/xdai",
    marketWide: false,
  },
  // MAI is counted on 13 chains without QiDao's own wallets, instead of CoinGecko's copy of a feed that stopped on
  // 2026-08-10 (DEC-20261225-2): 7.78M MAI after 11.86M.
  {
    stablecoinId: "mai-qidao",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["polygon", "ethereum", "optimism", "arbitrum", "base", "bsc", "avalanche", "metis", "kava", "linea", "gnosis", "celo", "fraxtal"],
    evidenceUrl: "https://docs.mai.finance/docs/functions/smart-contract-addresses",
    marketWide: false,
  },
  // HBD's count stays. Its coins are valued at the market price instead of $1 (DEC-20261225-2), about 10% less.
  {
    stablecoinId: "hbd-hive",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["hive"],
    evidenceUrl: "https://hive.io/hbd/",
    marketWide: false,
  },
  // Legacy sUSDC counts the five independently backed Spark vaults on every read (#2813).
  // Provisional until the first published five-vault observation after cutover.
  {
    stablecoinId: "susdc-spark-v1",
    changedAt: Date.parse("2026-12-28T09:30:00Z") / 1000,
    chainIds: ["ethereum", "arbitrum", "base", "optimism", "unichain"],
    evidenceUrl: "https://github.com/sparkdotfi/spark-address-registry",
    marketWide: false,
  },
  // Listing policy v2 (core-stablecoins-v2): Pharos stablecoin totals and non-USD cohorts exclude
  // tokenized fund shares from the cutover without restating pre-cutover core-stablecoins-v1
  // history; provider-sourced /api/stablecoin-charts may still include llamaId fund shares while
  // non-llamaId fund overlays end at the cutover. Whole-market comparisons across this boundary are withheld.
  {
    stablecoinId: null as string | null,
    changedAt: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
    chainIds: [] as readonly string[],
    evidenceUrl: "https://pharos.watch/methodology/stability-index-changelog/",
    marketWide: true,
  },
] as const;

/**
 * A reviewed perimeter record enables the Kinesis wrapper publication and snapshot together.
 * Dormant cutover (no KAU/KAG record since the 2026-11-19 owner decision, #2118): review by
 * 2027-03-04 and either record the first accepted wrapper generations or retire this branch.
 */
export function isKinesisWrapperSupplyCutoverActive(stablecoinId: string, nowSec: number): boolean {
  return isKinesisWrapperSupplyId(stablecoinId) &&
    SUPPLY_PERIMETER_CHANGES.some((change) => change.stablecoinId === stablecoinId && change.changedAt <= nowSec &&
      change.chainIds.join(",") === "ethereum");
}

/** Intraday observations retain their strict observation timestamp. */
export function isEarlierSupplyPerimeter(stablecoinId: string, observedAt: number): boolean {
  return SUPPLY_PERIMETER_CHANGES.some((change) => change.stablecoinId === stablecoinId && observedAt < change.changedAt);
}

/** Two observations count the same quantity only when no reviewed change took effect between them. */
export function isSameSupplyPerimeter(stablecoinId: string, a: number, b: number): boolean {
  return !SUPPLY_PERIMETER_CHANGES.some((change) => change.stablecoinId === stablecoinId
    && Math.min(a, b) < change.changedAt && change.changedAt <= Math.max(a, b));
}

/** The change day's midnight label cannot identify which quantity a daily row counted. */
export function isAmbiguousSupplyPerimeterDay(stablecoinId: string, observedAt: number): boolean {
  return SUPPLY_PERIMETER_CHANGES.some((change) => change.stablecoinId === stablecoinId
    && observedAt === Math.floor(change.changedAt / 86_400) * 86_400);
}

/** Whole-market totals across a market-wide boundary cannot be compared without restating their members. */
export function getLatestSupplyPerimeterChange(start: number, end: number): number | null {
  const changes = SUPPLY_PERIMETER_CHANGES.filter((change) => change.marketWide && change.changedAt > start && change.changedAt <= end);
  return changes.length ? Math.max(...changes.map((change) => change.changedAt)) : null;
}
