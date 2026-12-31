import { SUPPLY_PERIMETER_CHANGES } from "@shared/lib/supply-perimeter-changes";

type ReviewedChainSupplyCollapse = {
  assetId: string; chainId: string; reviewedAt: number; evidenceUrl: string;
} & (
  | {
    policy: "accept-observed-collapse"; excludeOmittedUntil?: never;
    reviewedChainUsdRange?: readonly [min: number, max: number];
  }
  | { policy: "exclude-omitted"; excludeOmittedUntil: number }
  // From `reviewedAt`, the guard removes the pair only while it holds exactly this reviewed baseline: the same
  // observation clock and the same stored value. A different clock or value keeps its guard.
  | { policy: "retire-baseline"; baselineObservedAt: number; baselineUsd: number; excludeOmittedUntil?: never }
);

export const REVIEWED_CHAIN_SUPPLY_COLLAPSES: readonly ReviewedChainSupplyCollapse[] = [
  // 2026-10-16 06:18 UTC: Arbitrum block 515293481 confirms 1,155,833.488355934
  // satUSD, matching the lower list/history stock after the October 11 reduction.
  {
    assetId: "satusd-river", chainId: "arbitrum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-10-16T06:18:46Z") / 1000,
    evidenceUrl: "https://arbiscan.io/token/0xb4818bb69478730ef4e33cc068dd94278e2766cb",
  },
  // Polygon block 95617466: 533,719.13 EURS total minus 100,000 issuer inventory
  // equals the list's 433,719.13 EUR. Ethereum gains the corresponding bridge unwind;
  // accepting the observed lower chain stock avoids adding it back a second time.
  {
    assetId: "eurs-stasis", chainId: "polygon",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-10-16T06:18:46Z") / 1000,
    evidenceUrl: "https://polygonscan.com/token/0xe111178a87a3bff0c8d18decba5798827539ae99",
  },
  // 2026-11-06: Polygon block 96823850 confirms 363,068.694747281274675608 SBC
  // at the held baseline's own clock. Block 96856472 has 463,068.694747281274675608;
  // both disprove the held $1.846M level. Accept the provider's lower observation unchanged.
  {
    assetId: "sbc-brale", chainId: "polygon",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-06T18:42:00Z") / 1000,
    evidenceUrl: "https://polygonscan.com/token/0xfdcc3dd6671eab0709a4c0f3f53de9a333d80798",
  },
  // Finalized Solana slot 466634085 confirms 7,808,083.761641852 SBC, matching
  // the price-adjusted list's $7.798M rather than the held $15.916M baseline.
  {
    assetId: "sbc-brale", chainId: "solana",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-07T19:45:46Z") / 1000,
    evidenceUrl: "https://solscan.io/token/DBAzBUXaLj1qANCseUPZz4sp9F8d2sc78C4vKjhbTGMA",
  },
  // Ethereum block 26365071: 1,001,981.18 GBPA total; Etherscan holders confirms
  // the detail feed's 1,001,879.18 unreleased balance, leaving 102 circulating.
  {
    assetId: "gbpa-agant", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-07T19:45:46Z") / 1000,
    evidenceUrl: "https://etherscan.io/token/0xbbe6aab0ed76e90aea0d1cd978ec231c8adcdf8b#balances",
  },
  // Finalized Solana slot 466212454 confirms 2,153,029.477071 EUROP, matching
  // detail native supply. Ethereum block 26357578 has 9,824,599.672717 tokens;
  // the lower Solana stock is real, without claiming a matched cross-chain migration.
  {
    assetId: "europ-schuman", chainId: "solana",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-06T18:42:00Z") / 1000,
    evidenceUrl: "https://solscan.io/token/euro5sNHrZC2wu2RoLvy6xxoVMc3Qnd1vjxoWf4MftA",
  },
  // 2026-11-03 10:09 UTC: BOB block 40419289 (rpc.gobob.xyz) confirms
  // 1,322,822.22 satUSD, matching the lower list level after River's BOB
  // redemption; the persisted $15.26M baseline is a disproven pre-collapse level.
  {
    assetId: "satusd-river", chainId: "bob",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-03T10:09:25Z") / 1000,
    evidenceUrl: "https://explorer.gobob.xyz/token/0xecf21b335b41f9d5a89f6186a99c19a3c467871f",
  },
  // 2026-11-03 10:09 UTC: Base block 53455609 (mainnet.base.org) confirms
  // 239,013.52 satUSD, exactly the observed list current.
  {
    assetId: "satusd-river", chainId: "base",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-03T10:09:25Z") / 1000,
    evidenceUrl: "https://basescan.org/token/0x70654aad8b7734dc319d0c3608ec7b32e03fa162",
  },
  // 2026-11-03 10:09 UTC: Ethereum block 26333581 (ethereum-rpc.publicnode.com)
  // confirms 932,368.82 satUSD, exactly the observed list current.
  {
    assetId: "satusd-river", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-03T10:09:23Z") / 1000,
    evidenceUrl: "https://etherscan.io/token/0x1958853a8be062dc4f401750eb233f5850f0d0d2",
  },
  // 2026-11-03 10:16 UTC: Solana slot 464859942 (api.mainnet-beta.solana.com)
  // confirms 794,463.996947 DUSD, matching the lower list level after StandX's
  // Solana contraction from $3.01M.
  {
    assetId: "dusd-standx", chainId: "solana",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-03T10:16:00Z") / 1000,
    evidenceUrl: "https://solscan.io/token/DUSDt4AeLZHWYmcXnVGYdgAzjtzU5mXUVnTMdnSzAttM",
  },
  // 2026-11-04 00:05 UTC: Plasma block 36808012 (rpc.plasma.to) confirms
  // 13,372,760.551335 TRYB, matching the lower list level after BiLira's Plasma
  // burns (blocks 35221462 and 36085454); the $1.42M baseline is pre-burn.
  {
    assetId: "tryb-bilira", chainId: "plasma",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-04T00:05:26Z") / 1000,
    evidenceUrl: "https://plasmascan.to/token/0x90729a45948c3078890bc80f2a4e7870a2ea4c5e",
  },
  // 2026-11-04 09:03 UTC: finalized Ethereum block 26340352 confirms 2,000,000 USDQ,
  // matching list/detail after the reduction from the frozen 7M baseline.
  {
    assetId: "usdq-quantoz", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-04T09:03:51Z") / 1000,
    evidenceUrl: "https://etherscan.io/token/0xc83e27f270cce0a3a3a29521173a83f402c1768b",
  },
  // Finalized Base block 53496375 confirms 91,362.381965885876828965 USDGLO,
  // matching native detail and price-adjusted list stock, down from the $1.018M baseline.
  {
    assetId: "usdglo-glo", chainId: "base",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-04T09:03:51Z") / 1000,
    evidenceUrl: "https://basescan.org/token/0x4f604735c1cf31399c6e711d5962b2b3e0225ad3",
  },
  // 2026-12-24 11:49 UTC: DefiLlama detail 173 omits Tempo (8 chains). At Tempo block
  // 55,412,179 (11:49:11 UTC, 0x184bd2cc02e567d01ed453224ec3ad966ad147d87c4252d37b6ee9c52502fd95),
  // totalSupply() reads 17,252,681.35 BUIDL shares (6 decimals) on two RPC operators.
  // Retain provider omission, never par-NAV valuation.
  {
    assetId: "buidl-blackrock", chainId: "tempo",
    policy: "exclude-omitted",
    reviewedAt: Date.parse("2026-12-24T11:49:30Z") / 1000,
    excludeOmittedUntil: Date.parse("2027-01-07T11:49:30Z") / 1000,
    evidenceUrl: "https://explorer.tempo.xyz/token/0xb5ff12bd8010baef823d1bfa2ce6bdc0109cbb24",
  },
  // 2026-12-31 16:26-16:29 UTC: DefiLlama detail 168 and list still omit Tempo (Ethereum and Base only;
  // $9,774,848.89 total). At finalized Tempo block 56,572,078 (16:26:48 UTC,
  // 0x12519ab41a3e979558287d0c786f9e21b8fb57f4aa5e4c1d972233f6defff5e9, three RPC operators agree),
  // totalSupply() is 1,000,000 fxUSD (6 decimals). Tempo OFT adapter 0xd87bbc92431f2908fbba780ce902f309a171335c
  // returns token() 0x20c0...b72c, peers(30101) 0x06013f99661b59e5a5bfd62afeed6fe7c10bdde9, endpoint().eid() 30410,
  // and holds 999,996 fxUSD. At finalized Ethereum block 26,751,361 (16:09:47 UTC,
  // 0x0a82f8aae2c5920439a1a3ef470cca9cd0024818b9d14676860c27e695ad0f37, three RPC operators agree),
  // the Ethereum OFT adapter 0x06013F99...dDE9 (endpoint EID 30101) returns token()
  // 0x085780639cc2cacd35e474e71f4d000e2405d8f6, reciprocal peers(30410) 0xd87b...335c, and locks 8 fxUSD.
  // Only 4 fxUSD are outside the Tempo adapter and Ethereum's 8 remain unreconciled.
  // Retain the omitted-chain exclusion. Renewal requires token(), reciprocal peers, totalSupply() and both adapter balance reads.
  {
    assetId: "fxusd-f-x-protocol", chainId: "tempo",
    policy: "exclude-omitted",
    reviewedAt: Date.parse("2026-12-31T16:30:00Z") / 1000,
    excludeOmittedUntil: Date.parse("2027-01-14T16:30:00Z") / 1000,
    evidenceUrl: "https://explorer.tempo.xyz/token/0x20c000000000000000000000850e533bd762b72c",
  },
  // 2026-11-19: BSC transaction 0x79a04103…d5e0 (block 134368693, status 1) burned 69,858,138.73 satUSD:
  // totalSupply() reads 79,357,330.65 at block 134368692 and 9,499,191.93 at block 134544023, matching
  // the list's lower BSC row ($9.44M). The held $78.87M baseline is a disproven pre-burn level.
  {
    assetId: "satusd-river", chainId: "bsc",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-19T17:34:00Z") / 1000,
    evidenceUrl: "https://bscscan.com/tx/0x79a04103f46e69e1a276bb06ec56ec149a74df2caa9f7c859fc2b6fab942d5e0",
  },
  // Legacy FRAX, 2026-11-19: DefiLlama peggedassets-server PR #1001 (merged 2026-11-16 19:48 UTC) stopped
  // counting frxUSD and canonical L2 FRAX under id 6. Its list no longer carries a Fraxtal row and reports
  // $75,995,076 in total (Ethereum $70,872,282), against the $136,725,501 Pharos still carries with the
  // held $10,926,256 Fraxtal baseline. The omitted stock is frxUSD, tracked as its own asset. The review
  // takes effect at the perimeter clock in SUPPLY_PERIMETER_CHANGES. Re-read 2026-11-19 22:57 UTC
  // (stablecoins.llama.fi/stablecoins?includePrices=true): id 6 totals $75,952,535 (Ethereum $70,831,863)
  // with Fraxtal still absent, so the owner made the exclusion permanent (issue #2140). The registry has
  // no no-expiry form: excludeOmittedUntil is the 2100-01-01 sentinel, and a restored Fraxtal row
  // re-enters ordinary detection immediately.
  {
    assetId: "frax-frax", chainId: "fraxtal",
    policy: "exclude-omitted",
    reviewedAt: Date.parse("2026-11-19T22:57:31Z") / 1000,
    excludeOmittedUntil: Date.parse("2100-01-01T00:00:00Z") / 1000,
    evidenceUrl: "https://github.com/DefiLlama/peggedassets-server/pull/1001",
  },
  // The 2026-11-28 23:20 UTC list and detail reads for DefiLlama id 235 still omit HyperEVM.
  // The list's Hyperliquid L1 row reports $43,067.80. Finalized HyperEVM block 52511917
  // (hash 0x5303b4...4c4d) reads 43,067.502661 frxUSD, unchanged since block 51719285.
  // Owner decision #2354 makes the old $3.749M identity's exclusion permanent using the
  // 2100-01-01 sentinel. An observed HyperEVM row re-enters ordinary detection.
  {
    assetId: "frxusd-frax", chainId: "hyperevm",
    policy: "exclude-omitted",
    reviewedAt: Date.parse("2026-11-28T23:26:00Z") / 1000,
    excludeOmittedUntil: Date.parse("2100-01-01T00:00:00Z") / 1000,
    evidenceUrl: "https://purrsec.com/token/0x80eede496655fb9047dd39d9f418d5483ed600df",
  },
  // BSC block 133360128 (2026-11-13 13:31 UTC): the registry iUSD token has zero total supply, as
  // at block 133295638. DefiLlama id 298 has no BSC key in its detail chain balances and an empty
  // BSC chart. The retired $3,926,614 baseline dated 2026-11-12 19:15:10 UTC was therefore never a
  // provider observation; that it was a CoinGecko gap-fill remainder is inferred, not captured.
  {
    assetId: "iusd-infinifi", chainId: "bsc",
    policy: "retire-baseline",
    reviewedAt: Date.parse("2026-11-13T13:31:00Z") / 1000,
    baselineObservedAt: 1794510910, baselineUsd: 3926614.153173417,
    evidenceUrl: "https://bscscan.com/token/0x60b14ec49874af1ba471685cb11132101aebdf09",
  },
  // Finalized Solana slot 468944023 (2026-11-13 13:31 UTC): the registry apxUSD mint holds
  // 6,273,500.906527 apxUSD. DefiLlama id 354 has no Solana key in its detail chain balances and an
  // empty Solana chart. The retired $17,992,714 baseline dated 2026-10-15 was therefore never a
  // provider observation; that it was a CoinGecko gap-fill remainder is inferred, not captured.
  {
    assetId: "apxusd-apyx", chainId: "solana",
    policy: "retire-baseline",
    reviewedAt: Date.parse("2026-11-13T13:31:00Z") / 1000,
    baselineObservedAt: 1792070050, baselineUsd: 17992713.995119274,
    evidenceUrl: "https://solscan.io/token/HAYQtfJEQ9DbDbaHEhxfGsWbSZ3ywthdsVB3PuB72DYe",
  },
  // Finalized Solana slot 468944023 (2026-11-13 13:31 UTC): the registry USDf mint has zero supply.
  // DefiLlama id 246 has no Solana key in its detail chain balances and an empty Solana chart. The
  // retired $163,746,470 baseline dated 2026-11-06 was therefore never a provider observation; that
  // it was a CoinGecko gap-fill remainder is inferred, not captured.
  {
    assetId: "usdf-falcon", chainId: "solana",
    policy: "retire-baseline",
    reviewedAt: Date.parse("2026-11-13T13:31:00Z") / 1000,
    baselineObservedAt: 1793946610, baselineUsd: 163746469.69199657,
    evidenceUrl: "https://solscan.io/token/9ksrtYx1vnRxr4X5YqmGxqRMRBhgsc6FfQwWjB1KZq2x",
  },
  // 2026-11-13 20:10 UTC: DefiLlama id 20 re-attributed alUSD's Multichain-bridged OP stock to Ethereum. List rows
  // read Ethereum 10,491,286, OP Mainnet 0, Arbitrum 0, Fantom 0; the OP chart's last point (11-13 00:00 UTC) still
  // reads 3,368,204 bridged from Ethereum, and the asset total is unchanged. Accepting the observed zero (not
  // retiring the baseline, which would re-bootstrap from the list's 3.36M OP prevDay) avoids adding it back twice.
  {
    assetId: "alusd-alchemix", chainId: "optimism",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-11-13T20:10:00Z") / 1000,
    evidenceUrl: "https://stablecoins.llama.fi/stablecoin/20",
  },
  // 2026-12-04 10:45 UTC: finalized Ethereum block 26556172 (hash 0xd06d40...0dac) reads 2,147,961.181 XUSD,
  // matching the list's $2,148,027 Ethereum row; DefiLlama id 290's Ethereum chart fell by exactly 10M into
  // its 12-01 point while BSC block 137364969 reads 34,983,843.16 XUSD. The list aggregate ($37.13M) matches the
  // held $37.12M total, so the $12.14M Ethereum baseline is pre-move, never added back.
  {
    assetId: "xusd-straitsx", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-04T10:45:00Z") / 1000,
    reviewedChainUsdRange: [1_500_000, 3_500_000],
    evidenceUrl: "https://etherscan.io/token/0xc08e7e23c235073c6807c2efe7021304cb7c2815",
  },
  // 2026-12-04 10:45 UTC: finalized Ethereum block 26556172 reads $M totalSupply() 287,468,273.42, of which
  // HubPortal 0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd locks 177,395,442.90 for spokes. DefiLlama id 213's
  // aggregate ($287,466,822) equals hub supply and its $113.9M Ethereum row nets out the Solana, Monad, Noble
  // and Arbitrum rows, so the $248.09M Ethereum baseline is stock since bridged out, counted once by its spoke.
  {
    assetId: "m-m0", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-04T10:45:00Z") / 1000,
    reviewedChainUsdRange: [90_000_000, 140_000_000],
    evidenceUrl: "https://etherscan.io/token/0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b?a=0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd",
  },
  // 2026-12-04 10:45 UTC: finalized Ethereum block 26556172 reads 1,454,436.03 fUSD totalSupply(). DefiLlama
  // id 390 reports that minted stock less ~$0.95M bridged to Avalanche and Monad: Ethereum circulating is
  // ~$502.6K on every daily point except 2026-12-02, which counted all 1,454,041 minted. The retired $1.454M
  // baseline (observed 2026-12-02 07:00:37 UTC) is that one-point double count, never a circulating level;
  // the pair re-bootstraps from the list's ~$502.6K prev-day, below the $1M guard floor.
  {
    assetId: "fusd-finchain", chainId: "ethereum",
    policy: "retire-baseline",
    reviewedAt: Date.parse("2026-12-04T10:45:00Z") / 1000,
    baselineObservedAt: 1796194837, baselineUsd: 1454090.5752626013,
    evidenceUrl: "https://stablecoins.llama.fi/stablecoin/390",
  },
  // 2026-12-05 16:01 UTC: a conserved Ethereum -> Avalanche bridge move after a mint, not a dropout (#2519 class).
  // Ethereum hub block 26565035 reads 4,633,484.89 fUSD totalSupply(), equal to the list total; Avalanche block
  // 102303607 reads 3,691,645.03, Monad 128192669 437,024.80 and Sonic 83648639 2,056.91. The remainder is the
  // list's ~$502.8K Ethereum row, so the quarantined ~$3.68M Ethereum baseline (2026-12-04) is stock now on Avalanche.
  {
    assetId: "fusd-finchain", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-05T16:01:00Z") / 1000,
    reviewedChainUsdRange: [300_000, 800_000],
    evidenceUrl: "https://etherscan.io/token/0x9f6714c302ffe3c3bafaf2ccb44201ff64f6371c",
  },
  // 2026-12-05 16:01 UTC: Tempo block 52380100 reads 2,116,180.522684 pathUSD totalSupply() at
  // 0x20c0000000000000000000000000000000000000, matching DefiLlama id 385. The 93% burn from ~30.1M is real
  // (senpathUSD vault redemptions); the $30.12M baseline carried since 10:55 UTC is a disproven pre-burn level.
  {
    assetId: "pathusd-bridge", chainId: "tempo",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-05T16:01:00Z") / 1000,
    reviewedChainUsdRange: [1_500_000, 3_000_000],
    evidenceUrl: "https://explore.tempo.xyz/token/0x20c0000000000000000000000000000000000000",
  },
  // MegaUSD Ethereum, 2026-12-11: totalSupply() fell from 2,110,209.9534561386 USDM at block
  // 26608526 to 1,438.9134561386 at 26608546. Burns of 500,000 at 26608527
  // (https://etherscan.io/tx/0xc92dae09beb5e78a5720b2dca7231ffee9011f750ab10bf93f880e2719b8dd53)
  // and 1,608,771.04 at 26608546 account for the entire drop. Finalized block 26613792
  // (2026-12-12 11:15:35 UTC) reads 1,438.9135221386 USDM, matching DefiLlama detail 342.
  // Accept only the observed Ethereum level ($1,429.47), leaving the provider aggregate intact.
  {
    assetId: "usdm-mega", chainId: "ethereum",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-12T11:32:00Z") / 1000,
    reviewedChainUsdRange: [1_425, 1_435],
    evidenceUrl: "https://etherscan.io/tx/0x9eb327475997343a28ecd8a8bfc93566e5d843c2602c694c33fac5fdee6388f4",
  },
  // Hylo exchange exploit. Finalized Solana slots 480366400 and 480366800 bracket
  // the fall from 15,470,507.786601 to 6,411,720.728846 hyUSD. Slot 480695318
  // matches DefiLlama detail 302 at 6,413,645.050022. Accept only the discounted list level.
  {
    assetId: "hyusd-hylo", chainId: "solana",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-12T17:56:59Z") / 1000,
    reviewedChainUsdRange: [4_100_000, 5_000_000],
    evidenceUrl: "https://solscan.io/token/5YMkXAYccHSGnHn9nob9xEvv6Pvka9DZWH7nTbotTu9E",
  },
  // 2026-12-16 22:35 UTC: verified XRPL issuer payment retired 3,236,562 AUDD,
  // leaving 315,330 AUDD (~$201,210 at 22:15 UTC) vs the held $2.278M baseline.
  {
    assetId: "audd-novatti", chainId: "xrpl",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-16T22:35:00Z") / 1000,
    reviewedChainUsdRange: [185_000, 220_000],
    evidenceUrl: "https://xrpscan.com/tx/2AB083CC29797C8CCA344DB8C5D8D19245DC7303963DA2CEA1FF728B49F0BC04",
  },
  // 2026-12-22 22:12 UTC: Stellar ledger 66137230 (Horizon) reads 2,024,354.57 AUDD, matching the
  // list's ~$1.313M row. Payments to the issuer of 2,333,914.00 AUDD (09:05:42 UTC) and 341,436.68 AUDD
  // (10:19:22 UTC) retired 2,675,350.68 AUDD that day, so the held $2.839M baseline is a pre-burn level.
  {
    assetId: "audd-novatti", chainId: "stellar",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-22T22:15:00Z") / 1000,
    reviewedChainUsdRange: [1_250_000, 1_400_000],
    evidenceUrl: "https://horizon.stellar.org/transactions/c04ea2897a840782c65ce47002ddd27fcd3d6680a51cfc0a3d475e36f95511e2",
  },
  // 2026-12-23 08:28 UTC: Sui checkpoint 359028621 confirms 3,582,528.11 FDUSD (6 decimals),
  // matching the list's $3.574M rather than the held $23.513M baseline. Ethereum minted
  // 19,999,999.8 FDUSD at each of blocks 26677901 and 26683496; no matched migration is claimed.
  {
    assetId: "fdusd-first-digital", chainId: "sui",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-23T08:28:50Z") / 1000,
    evidenceUrl: "https://suiscan.xyz/mainnet/coin/0xf16e6b723f242ec745dfd7634ad072c42d5c1d9ac9d62a39c381303eaa57693a::fdusd::FDUSD",
  },
  // 2026-12-22 19:21:13 UTC: Base transaction 0x96473...14bda (block 73884489) burned 3,194,979.08 eUSD. totalSupply()
  // reads 5,530,036.26 one block earlier and 2,335,057.18 at the held baseline's own clock (block 73914448) and at
  // finalized block 74583477 (2026-12-24), matching the list's $2.335M. The held $5.525M baseline is a pre-burn level.
  {
    assetId: "eusd-electronic-usd", chainId: "base",
    policy: "accept-observed-collapse",
    reviewedAt: Date.parse("2026-12-24T10:45:00Z") / 1000,
    reviewedChainUsdRange: [2_000_000, 2_700_000],
    evidenceUrl: "https://basescan.org/tx/0x9647328ff755fbfaab76c0efc94ae99841a720a02d0742416c2c290d19814bda",
  },
  // GHO, 2026-11-13: not a dropout. DefiLlama peggedassets-server PR #987 (merged 2026-11-12
  // 08:05 UTC) reports GHO pre-minted into Aave's GhoReserve contracts and unborrowed
  // GhoDirectMinter liquidity as unreleased. Recomputed from chain state at Ethereum block 26404723,
  // Arbitrum 523807208, Monad 121833574 and Plasma 37613621: reserves hold 278,748,901 /
  // 28,642,003 / 15,640,791 / 6,804,874 GHO, direct minters 100,524,608 idle; circulating is
  // 268,638,822 GHO of 699,000,000 minted, against the provider's 268,653,633.
  // Quantoz USDQ and EURQ, 2026-11-13: not dropouts either. DefiLlama commit 110fb5b87e (01:30 UTC)
  // reports the issuer's XRPL treasury account rsTXamYqHPDaNQPKejfRavmwPevuAkPQeT as unreleased.
  // Validated XRPL ledger 108302298: it holds 1,000,000 USDQ and 999,977.5 EURQ; issuer obligations
  // outside it are 0 USDQ and 22.5 EURQ. USDQ's XRPL row is an observed 0, accepted at changedAt.
  // EURQ came under the guard in v6.81, after changedAt: its stale XRPL pair relearns from the observed row
  // and no XRPL pair was flagged before changedAt, so the acceptance generated below goes unused. The
  // guard's perimeter loop still withholds its earlier anchors.
  ...SUPPLY_PERIMETER_CHANGES.flatMap((change) => {
    const assetId = change.stablecoinId;
    if (assetId == null) return [];
    return change.chainIds.map((chainId) => ({
      assetId,
      chainId,
      policy: "accept-observed-collapse" as const,
      reviewedAt: change.changedAt,
      evidenceUrl: change.evidenceUrl,
      ...("reviewedChainUsdRange" in change ? { reviewedChainUsdRange: change.reviewedChainUsdRange } : {}),
    }));
  }),
];
