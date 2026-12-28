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

/** Release clocks for 2026-12-24/25 perimeter changes (#2340, #2780, #2789, #2807, #2813); keep synced with Mint/Burn changelog `effectiveAt`. */
export const RELEASE_2026_12_24_CHANGED_AT = Date.parse("2026-12-24T23:30:00Z") / 1000;
const RELEASE_2026_12_25_CHANGED_AT = Date.parse("2026-12-25T07:30:00Z") / 1000;
export const RELEASE_2026_12_25_SECOND_CHANGED_AT = Date.parse("2026-12-25T15:00:00Z") / 1000;

/**
 * `changedAt` marks first publication of the redefined quantity (or earliest finalized observation clock for fences).
 * `marketWide: true` fences whole-market comparisons; otherwise comparisons withhold only for the listed asset.
 */
export const SUPPLY_PERIMETER_CHANGES = [
  {
    stablecoinId: "gho-aave",
    changedAt: Date.parse("2026-11-13T10:30:00Z") / 1000,
    chainIds: ["ethereum", "arbitrum", "monad", "plasma"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/987",
    marketWide: true,
  },
  // Quantoz XRPL treasury excluded as unreleased (DefiLlama 110fb5b8).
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
  // Pricing v6.80: ended non-native CoinGecko missing-chain gap-fills.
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
  // Legacy FRAX: DefiLlama PR #1001 drops frxUSD and canonical L2 FRAX under id 6.
  {
    stablecoinId: "frax-frax",
    changedAt: Date.parse("2026-11-19T20:00:00Z") / 1000,
    chainIds: ["ethereum", "fraxtal"],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1001",
    marketWide: false,
  },
  // XAUT: Ethereum circulating supply minus Tether treasury (PR #2157).
  {
    stablecoinId: "xaut-tether",
    changedAt: Date.parse("2026-11-19T21:45:15Z") / 1000,
    chainIds: ["ethereum"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/pull/2157",
    marketWide: false,
  },
  // Movement USDCx: pinned Movement supply reconciled to Ethereum Circle xReserve (#2145).
  {
    stablecoinId: "usdcx-movement",
    changedAt: Date.parse("2026-11-22T14:45:16Z") / 1000,
    chainIds: ["movement"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2145",
    marketWide: false,
  },
  // #2169 Wave-1 non-USD clocked on-chain native supply cutovers.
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
  // #2169 D5: EURC clocked 9-chain issuer-native circulating supply cutover.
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
  // #2306: wM 17-chain clocked native supply cutover (Pricing v6.96).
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
  // Listing Policy v2 PR-1B Wave-0 tokenized-fund native supply re-admissions (Pricing v6.99).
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
  // Listing Policy v2 PR-3: mGLO 6-chain native supply admission (Pricing v7.0).
  {
    stablecoinId: "mglo-midas-fasanara",
    changedAt: Date.parse("2026-11-27T16:15:39Z") / 1000,
    chainIds: ["base", "robinhood", "ethereum", "xlayer", "optimism", "monad"],
    evidenceUrl: "https://raw.githubusercontent.com/midas-apps/midas-por-v2/main/tokens.json",
    marketWide: false,
  },
  // #2169 Wave-2 non-USD native checkpoints + #2393 CADC legacy/successor registers (Pricing v7.2, PR #2446).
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
  // DOLA: DefiLlama PR #1036 excludes unborrowed FiRM, anDOLA, and L2 Fed inventory.
  {
    stablecoinId: "dola-inverse-finance",
    changedAt: Date.parse("2026-11-30T12:00:00Z") / 1000,
    chainIds: ["ethereum"],
    reviewedChainUsdRange: [47_000_000, 63_000_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1036",
    marketWide: false,
  },
  // #2363: JPYm conserved Celo native stock (Pricing v7.63).
  {
    stablecoinId: "jpym-mento",
    changedAt: Date.parse("2026-12-16T20:00:00Z") / 1000,
    chainIds: ["celo", "monad"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2363",
    marketWide: false,
  },
  // #2625: strUSD conserved Ethereum stock and asUSDF live BSC stock (Pricing v7.63).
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
  // 2026-12-22 native roster review (Pricing v7.67).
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
  // BUIDL adds ADI Chain share class.
  {
    stablecoinId: "buidl-blackrock",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["adi"],
    evidenceUrl: "https://public-feed.securitize.io/asset-info?symbol=BUIDL",
    marketWide: false,
  },
  // 2026-12-24 provider accounting corrections (#2813; DefiLlama PRs #1061, #1064, #1072).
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
  {
    stablecoinId: "usdq-quantoz",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum"],
    reviewedChainUsdRange: [350_000, 600_000],
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1072",
    marketWide: false,
  },
  // 2026-12-24 settled supply plans (#2807, #2813).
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
  // Solayer sUSD (#2340): raw supply times fixed payout removes double-counted accrual.
  {
    stablecoinId: "susd-solayer",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2340",
    marketWide: false,
  },
  // DEC-20261224-1 (#2813, #2823): complete native chain counts replace provider figures.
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
  {
    stablecoinId: "audx-aussie-dollar-token",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["bsc", "arbitrum", "morph-l2", "hyperevm", "solana"],
    evidenceUrl: "https://github.com/TokenBrice/pharos-watch/issues/2823",
    marketWide: false,
  },
  // DEC-20261224-1 (#2789): on-chain fund contracts replace CoinGecko caps.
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
  // DEC-20261224-1 (#2813): issuer/protocol-held stock excluded (wallet evidence in onchain-supply-probe.ts).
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
  // DEC-20261224-3 (#2813): GGBR excludes treasury/loss reserve; IDRX includes redeemable retired Solana token.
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
  // DEC-20261224-4 (#2823): MYRC excludes Blox-owned wallet.
  {
    stablecoinId: "myrc-blox",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "arbitrum", "base"],
    evidenceUrl: "https://cdn.blox.my/attestations/2026/Blox%20Attestation%20Report-2026-10-October.pdf",
    marketWide: false,
  },
  // cUSD (#2823): removes double-counted LayerZero copies on MegaETH/Tempo.
  {
    stablecoinId: "cusd-cap",
    changedAt: RELEASE_2026_12_24_CHANGED_AT,
    chainIds: ["ethereum", "megaeth", "tempo", "katana"],
    evidenceUrl: "https://docs.cap.app/developers/addresses",
    marketWide: false,
  },
  // Newly covered on-chain supply readers (#2813).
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
  // ADR-8(e) (#2813): supplemental native chain additions omitted by providers.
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
  // 2026-12-25 issuer/protocol stock and chain attribution updates (DEC-20261224-1/4, DEC-20261225-1/2, #2780, #2813).
  {
    stablecoinId: "msusd-metronome",
    changedAt: RELEASE_2026_12_25_CHANGED_AT,
    chainIds: ["ethereum", "optimism", "base", "plasma", "hemi"],
    evidenceUrl: "https://etherscan.io/address/0x4c73f025a1947ec770327b9956fc61f535f72c22",
    marketWide: false,
  },
  {
    stablecoinId: "m-m0",
    changedAt: RELEASE_2026_12_25_CHANGED_AT,
    chainIds: ["ethereum", "solana", "noble", "linea", "soneium", "rise", "fluent", "bsc", "base", "optimism", "plume"],
    evidenceUrl: "https://etherscan.io/token/0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b?a=0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd",
    marketWide: false,
  },
  {
    stablecoinId: "ausd-agora",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["ethereum", "monad", "polygon", "avalanche", "arbitrum", "katana", "solana", "sui", "injective"],
    evidenceUrl: "https://api.agora.finance/v0/metrics",
    marketWide: false,
  },
  {
    stablecoinId: "xdai-gnosis",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["gnosis"],
    evidenceUrl: "https://docs.gnosischain.com/about/tokens/xdai",
    marketWide: false,
  },
  {
    stablecoinId: "mai-qidao",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["polygon", "ethereum", "optimism", "arbitrum", "base", "bsc", "avalanche", "metis", "kava", "linea", "gnosis", "celo", "fraxtal"],
    evidenceUrl: "https://docs.mai.finance/docs/functions/smart-contract-addresses",
    marketWide: false,
  },
  {
    stablecoinId: "hbd-hive",
    changedAt: RELEASE_2026_12_25_SECOND_CHANGED_AT,
    chainIds: ["hive"],
    evidenceUrl: "https://hive.io/hbd/",
    marketWide: false,
  },
  // Legacy sUSDC counts all five Spark vaults (#2813, DEC-20261228-13).
  {
    stablecoinId: "susdc-spark-v1",
    changedAt: Date.parse("2026-12-28T09:15:39Z") / 1000,
    chainIds: ["ethereum", "arbitrum", "base", "optimism", "unichain"],
    evidenceUrl: "https://github.com/sparkdotfi/spark-address-registry",
    marketWide: false,
  },
  // DEC-20261228-22: from CoinGecko's stalled cap (~$78.05M) to three on-chain registers at the
  // contract's unit NAV in USD1 (~$80.02M). The clock follows CoinGecko's last observation (December 23,
  // 06:47:13Z) and precedes the release, so the first native publication is already on the new perimeter.
  {
    stablecoinId: "susd1plus-lorenzo",
    changedAt: Date.parse("2026-12-28T20:00:00Z") / 1000,
    chainIds: ["bsc", "ethereum", "plume"],
    evidenceUrl: "https://bscscan.com/token/0x4f2760b32720f013e900dc92f65480137391199b",
    marketWide: false,
  },
  // Listing policy v2 (core-stablecoins-v2): excludes tokenized fund shares from market-wide totals.
  {
    stablecoinId: null as string | null,
    changedAt: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
    chainIds: [] as readonly string[],
    evidenceUrl: "https://pharos.watch/methodology/stability-index-changelog/",
    marketWide: true,
  },
] as const;

/** Dormant Kinesis wrapper cutover (#2118): review by 2027-03-04 to activate or retire. */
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
