# Supply Snapshot — Review Evidence Appendix

> **Agent navigation** — Start with the [supply contract](../supply-snapshot.md) and [ADR-8](../architecture.md#adr-8). Search by ticker, asset ID or issue number, or jump to [native supply](#native-supply-reviews), [provider perimeters](#provider-perimeters), [coverage](#coverage-reviews) ~20 KB or [chain dropouts](#chain-dropout-reviews).

## Using supply review evidence

These records describe what reviewers observed and decided at the time. References to current values, approvals and unresolved gaps are relative to each review. Use `REVIEWED_ONCHAIN_SUPPLY_PLANS`, `SUPPLY_PERIMETER_CHANGES` and `REVIEWED_CHAIN_SUPPLY_COLLAPSES` for active policy. A pin alone cannot authorize publication, change a roster or restate history.

## Native supply reviews

### Blast halt

The 2026-12-21 review retained both liabilities after Blast halted on 2026-11-04. For sFRAX, Blast block 41876093 (`2026-10-21T05:53:21Z`, `0xf2f0474836af02349b507f266b11578bc650c9e3fabd00f2877727bcffea4966`) held `2681380244000000000000` raw. Ethereum adapter `0xe4796ccb6bb5de2290c417ac337f2b66ca2e770e` recorded three matching burns via `OFTReceived(srcEid=30243)`.

| Ethereum block | UTC | Raw reduction | Transaction |
| --- | --- | ---: | --- |
| 26251093 | 2026-10-22T22:18:11Z | 3748666000000000000 | `0xef05d85136a79f349e722dc8f340d8b7eb9d334df9b5236daeeb79073cc4b1c7` |
| 26259020 | 2026-10-24T00:49:35Z | 3580000000000000000 | `0x901f9761ddce7b1fc543b24bd37dcdab57ca7e26fa29e863649e613d08458743` |
| 26259041 | 2026-10-24T00:53:47Z | 1811737000000000000000 | `0x11913fce57e324f06d8542d23aa7cadf6164df7af195045810ebbed878f752f3` |

Ethereum block 26292757 (`2026-10-28T17:34:35Z`, transaction `0xabd3e821283bfa466e2b8ff04ebaeead35442a80d6ef97d921b4cb7a7484e476`) disconnected Blast via `PeerSet(30243, 0x0)`. Base had no matching OFT logs from October 21 through November 10. The frozen remainder of `862314578000000000000` raw reconciled to Ethereum adapter custody with a zero-wei difference on December 21. Revisit on resumption, burn or settlement.

For sUSDe, Ethereum `totalSupply()` stays canonical. The entire stranded Blast representation stays within adapter `0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2` under `sUSDe unattributed OFT escrow`. Blast, TON and Aptos receive no separate live allocation.

### Zero-list repair

The 2026-12-12 ftUSD review verified three additive native registers in [Flying Tulip's address book](https://flyingtulip.com/address-book/flying-tulip-address-book-prod.json). Each local FtUSDCore reported debt equal to the token supply at Ethereum block 26611528, Sonic block 83988100 and BSC block 138845969. The fallback requires all three reads. [DefiLlama 421](https://github.com/DefiLlama/peggedassets-server/blob/3966fc41b8c1afc396c05b26575426ecdc0bd414/src/peggedData/peggedData.ts#L12858-L12890) already counts BSC, so the primary supply perimeter stays unchanged.

### Native-stock preferences

USYC's reviewed four-chain roster is preferred after the 2026-10-31 BSC burns left the CoinGecko cap above observable native stock (2026-11-01). Tangent USG is preferred (2026-11-02) because its circulating stock is the issuer-native Ethereum `totalSupply` less the two PegKeeper balances its own UI excludes; the CoinGecko cap counts that keeper inventory, and a single-register preferred asset is read through the single-deployment probe when no curated roster exists. MXNe is preferred (2026-11-04, owner-approved restatement from ~1.43M to ~8.79M MXNe) because its complete Base/Solana/Stellar native registers contradict the CoinGecko cap. IDRT is preferred (2026-11-12): its Ethereum, BSC and Polygon issuer-native stocks sum; the unreadable legacy Harmony representation stays outside the reviewed perimeter alongside IDRTB/IDRTL, never as observed zero.

EURCV (Ethereum, XRPL, classic Stellar with explicit `stellarAssetCode: "EURCV"` bound to the cataloged issuer account, and Solana), BRLA (Polygon, Gnosis and Celo with halted Moonbeam recorded in `unreadableDeployments` so live chains enforce EIP-1898 block clocks), ZCHF (Ethereum plus seven CCIP `BurnMintTokenPool` L2s with zero Ethereum pool escrow; Avalanche/Sonic `allowZeroSupply`) and EURI (Ethereum and BSC) are preferred (2026-11-22, #2169 Wave 1), followed by EURC (2026-11-23, #2169 D5: Ethereum, Base, Avalanche, World Chain, classic Stellar, Solana minus Circle's three published pre-mint SPL token accounts read atomically via `fetchSolanaAccounts`, Cronos via `SUPPLY_RPC_DEFAULTS.cronos`, Plasma and Arc; five Ethereum-escrowed bridge representations conserved in `excludedRepresentations`; labeled `onchain-circulating-supply`).

Wrapped M `wm-m0` joined the preferred roster (2026-11-25, #2306 Option A2, Pricing v6.96: 17 clocked `CHAIN_META` deployments — Ethereum, Solana, Arbitrum, Base, Plume, Linea, BSC, HyperEVM, Soneium, Plasma, Citrea, Monad, Optimism, Rise, 0G, Sei and Fluent — with zero wM Portal escrow deduction, Nexus L1-bounded in `unreadableDeployments`, and `allowZeroSupply` on all 15 EVM spoke legs).

Wave 0 re-admitted tokenized funds

- `wtgxx-wisdomtree` (2026-11-27, Pricing v6.99: eight independent native deployments — Arbitrum, Avalanche, Base, Ethereum, observed-zero-allowed Optimism and Plume, classic Stellar `WTGX-GDMB...`, and Solana Token-2022).
- `tbill-openeden` (2026-11-27, Pricing v6.99: five independent native deployments — Ethereum, observed-zero Arbitrum and Solana Token-2022, XRPL `TBL` excluding operational hotwallet `rB56JZWRKvpWNeyqM3QYfZwW4fS9YEyPWM`, and 18-decimal BNB Chain v3).
- `cetes-etherfuse` (2026-11-27, Pricing v6.99: six additive deployments — Solana Token-2022, Base, Polygon, Monad, observed-zero-allowed Avalanche LayerZero OFT, and classic Stellar including Soroban SAC `contracts_amount`, reconciling within 0.0046% of Etherfuse `/lookup/stablebonds` net circulation with no Solana treasury subtraction).
- Newly admitted tokenized credit fund `mglo-midas-fasanara` (2026-11-27, Pricing v7.0: six additive EVM deployments across Base, Robinhood Chain, Ethereum, X Layer, and observed-zero-allowed Optimism and Monad via native DepositVaults and zero-balance LayerZero burn-and-mint adapters, reconciling within 0.27% of CoinGecko).

Pricing v7.2 #2169 Wave 2 cohort

- `cadd-cad-digital` (owner-approved restatement: Tetra's five issuer-native deployments — Ethereum, Base, Solana Token-2022, Tempo TIP-20 and observed-zero-allowed Arc — where DefiLlama 387 counts Ethereum and Base only, about +3.0% at the 2026-11-27 pins).
- `krwq-iq` (conserved Ethereum canonical supply, five LayerZero OFT spokes reallocated out of it, and the OFT adapter's 11,000 KRWQ remainder, including the uncatalogued 1,000 KRWQ Solana OFT, published under the non-canonical `KRWQ unattributed OFT escrow` label).
- `xofm-mento` and `zarm-mento` (single Celo registers).
- `tgbp-tokenised` (eight StableTokenV1OFT EVM deployments including Arc plus the Solana mint, LayerZero burn-and-mint with no lockbox, matching DefiLlama 317 to the unit).
- `cadc-cad-coin` (owner ruling D10 on [#2393](https://github.com/TokenBrice/pharos-watch/issues/2393): six legacy registers plus the four six-decimal successor contracts on Ethereum, Base, Polygon and Solana; the 2026-11-26 migration burned legacy tokens and minted successors to holders, and legacy CADC stays redeemable for CAD through Paytrie, so the registers add and legacy legs may read zero as they redeem).

Pricing v7.63 restatements (plan comments hold the pins)

- `jpym-mento` (owner ruling D3 on [#2363](https://github.com/TokenBrice/pharos-watch/issues/2363): conserved Celo canonical stock with enforced state clocks). DefiLlama 363 still summed Celo and Monad on 2026-12-16 (+36.79%), while the Celo NTT Manager held exactly Monad's supply. Published supply falls about 26.9% in units ($97.8K to about $70.9K).
- `strusd-tori` (owner ruling D9 on [#2625](https://github.com/TokenBrice/pharos-watch/issues/2625): the existing conserved roster with enforced state clocks). CoinGecko's 65,597,224.44 strUSD equals Ethereum plus Monad stock, though Ethereum's lockbox already holds the Monad and Pharos tokens. Published supply falls about 26.8% ($67.9M to about $49.7M).
- `asusdf-astherus` (owner ruling D9a: new single-BSC plan with an enforced state clock). [Aster's contract list](https://docs.asterdexcorp.com/overview/smart-contracts) names one asUSDF token, on BNB Chain, holding 11,540,244.08 asUSDF against CoinGecko's 5,414,725.25, unchanged since 2026-09-30. Published supply rises about 113% ($5.80M to about $12.36M).

Pricing v7.67 completes 16 rosters; plan comments hold the pins and the changelog the totals.

All these preferences used asset-scoped `SUPPLY_PERIMETER_CHANGES` cutovers so clocked native counts populate `supply_history` and DEWS supply velocity without FX deflation.

sUSDai and MYRC are owner-approved native-stock preferences in `REVIEWED_ONCHAIN_SUPPLY_PLANS[].preferMcap`; their complete-roster reads, ratios and pins (alongside delisted assets from the same pass) are preserved in the [2026-10-28 reconciliation record](https://github.com/TokenBrice/pharos-watch/blob/6982c122e5e4bf9648cfc8d7dfb207f1aafa7d3f/docs/supply-snapshot.md#native-stock-preference-reconciliation--2026-10-28). These preferences affect current totals and subsequent daily snapshots, never previous observations.

`usdfr-forest-road` retains normal CoinGecko-cap precedence; its dated disposition (alongside delisted assets from the same pass) is preserved in the [2026-11-04 disposition record](https://github.com/TokenBrice/pharos-watch/blob/6982c122e5e4bf9648cfc8d7dfb207f1aafa7d3f/docs/supply-snapshot.md#partition-divergence-dispositions--2026-11-04), deferred to [#1681](https://github.com/TokenBrice/pharos-watch/issues/1681) by the [#1682 owner decision](https://github.com/TokenBrice/pharos-watch/issues/1682#issuecomment-6469375968). These are evidence dispositions, not new preferences, permanent partition exclusions, inventory subtractions or historical restatements; existing absent-cap fallbacks and ratio-gated partition admission are unchanged. Do not add usdfr-forest-road vault shares or controller accrued liabilities to physical stock; vault custody remains within that stock.

GLDY, savUSD, spUSDC, spUSDT and svZCHF, reviewed 2026-12-24 ([#2807](https://github.com/TokenBrice/pharos-watch/issues/2807), [#2813](https://github.com/TokenBrice/pharos-watch/issues/2813)). Read between 10:16 and 10:37 UTC; plan comments hold the pins. Two RPC operators agreed on every read except Arbitrum and the Avalanche pool balance, which had one.

- `gldy-streamex` (owner ruling DEC-20261224-1: supply comes from the chain). Base `totalSupply()` was 3,815.091237 against CoinGecko's 3,077.727598. The Base total is counted once. The Solana part, in one Base wallet whose role Streamex has not confirmed, gets its own row.
- `savusd-avant`. The CCIP pool held 30,594,940.318644007572367105 savUSD, exactly the sum of its eleven remote supplies once Base and Arbitrum are read. Stellar has its own escrow, equal to its supply. The Movement lock `0x3524609C4D8111d45aFC912bf1e1270Cd5A1bd85` (540.46) stays inside the Avalanche row.
- `susdc-spark`, `susdt-spark`. Shares were valued at the Ethereum price on every chain. It is lower elsewhere: one spUSDC was worth 1.045305 USDC on Ethereum and 1.009416 on X Layer. Each published total was about 0.2% to 0.7% too high.
- `svzchf-frankencoin`. [Frankencoin's address list](https://github.com/Frankencoin-ZCHF/Frankencoin/blob/main/exports/address.config.ts) names vaults on Ethereum, Gnosis, Base and Optimism; only Ethereum was counted. The four hold 1,137,740.60 shares worth 1,177,772.55 ZCHF. Sourcify verifies the Gnosis vault; it does not list the Base and Optimism vaults.

Solayer sUSD (`susd-solayer`), reviewed 2026-12-24 ([#2340](https://github.com/TokenBrice/pharos-watch/issues/2340), owner ruling DEC-20261224-2). Solana is the only register. Two RPC operators read 544,022.296328 raw sUSD at slot 485360181. The sunset account pays 707,958.346338 USDC for 616,890.721093 raw tokens, so the stock is worth about 624,333 USD. DefiLlama's 713,984 counted the accrual twice. The payout is read in the same run; without it the row is restored or withheld.

Nine coins take the full chain count under owner ruling DEC-20261224-1 ([#2813](https://github.com/TokenBrice/pharos-watch/issues/2813), [#2789](https://github.com/TokenBrice/pharos-watch/issues/2789)). Read 2026-12-24 between 13:27 and 14:11 UTC, on two RPC operators except Redbelly, Conflux, Solana and Stellar, which had one. Every leg answered a pinned read.

| Coin | Before | After | Chain count and basis |
| --- | ---: | ---: | --- |
| `chfm-mento` | $84,463 | $60,463 | 52,307.21 on Celo. Monad's 20,790.458817 equals the Celo lock `0xbbfbe2791722e93f27c5ce80e3725c8dd8d09697`. |
| `apyusd-apyx` | $123.8M | $117.0M | 82,058,717.88 on Ethereum. The CCIP pool holds the four remote supplies plus 1.18. |
| `brz-transfero` | $48.3M | $13.4M | 76,462,854.77 on the ten contracts [Transfero lists](https://transfero.com/brz-stablecoin). Outside: Gnosis and Optimism (no longer listed), Moonbeam (halted), Stellar and Algorand (issued in advance). |
| `eurau-allunity` | $445,268 | $463,630 | 434,513.65 on ten chains, with 17,201 on Stellar. |
| `brla-brla-digital` | $69.9M | $73.7M | 420,854,825.81 on nine chains; the six new ones hold 613,559. [Avenia](https://integration-guide.avenia.io/docs/Operations/combinations.md) also names Solana, without a mint. |
| `zaru-blocktower` | $2.97M | $3.08M | 54,946,825.28 on four chains, 1,300,000 of it on Arc. |
| `audx-aussie-dollar-token` | $1.45M | $1.48M | 2,276,088.24 on twelve chains, 50,000 of it on Ink. |
| `thbill-theo` | $117.4M | $43.3M | 42,678,179.60 on Ethereum, which holds the tokens bridged to four chains. |
| `onyc-onre` | $254.5M | $261.5M | 222,410,362.03 on Solana and Ethereum, two separate issues. |

Seven coins leave out issuer or protocol stock (same ruling; DEC-20261224-3 for GGBR and IDRX's retired mint, DEC-20261224-4 for MYRC; read 2026-12-24, 14:21-17:31 UTC).

| Coin | Before | After | Left out, and what stays |
| --- | ---: | ---: | --- |
| `usdon-ondo` | $84.3M | $20.1M | Ondo's settlement Safes on Ethereum (27,697,300.75) and BNB Chain (29,026,447.86), and its Solana program vault (7,542,350.47). |
| `money-defi-money` | $13.9M | $52,872 | 13,948,879.31 MONEY in 14 PegKeepers. |
| `lisusd-lista` | $54.2M | $45.0M | 7,228,018.55 in the USDT PSM and 2,071,405.94 unlent in Lista Lending (BSC block 141236903). Lista's own vault supplies them. |
| `apxusd-apyx` | $252.8M | $201.1M | Apyx's Safe on Ethereum (47,044,357.34), Base (4,121,988.65), BNB Chain (1,421,656.77) and Monad (100), and its Solana vault (329,118.72). Pool positions stay. |
| `ggbr-goldfish-gold` | $75.1M | $66.0M | The treasury (4,497,292.89) and the loss reserve (2,500,000). 18,001,683.90 GGBR stay. |
| `idrx-idrx` | $1.00M | $1.11M | The issuer's minter Safe on six chains (13.63 billion). 20,563,863,278 stay, 77,853,244.27 of them on the retired Solana mint that IDRX still redeems. |
| `myrc-blox` | $1.52M | $0.54M | 4,098,013.95 in one wallet, by ruling. 2,267,284.24 stay. |

Not changed: USDQ (no evidence names the wallet) and MUSD (its Stability Pool deposit needs another call).

### Fund and vault reviews

sBOLD (`sbold-k3-capital`) carries the `economic-float-unreconciled` hold after its 2026-11-18 exploit: about 4.4e19 shares now claim about 4.5 BOLD, so its token stock is not an economic float. The row publishes withheld supply and cannot restore the pre-hold packet; remove the hold once K3 Capital restores the vault.

JLTXX (`jltxx-jpmorgan`) re-admitted on 2026-11-27 (Pricing v6.99) as an active `tokenized-fund` after completing its two-chain Ethereum plus Solana Token-2022 legal and native-share review, `supplyAdmissionReview` (`maxNavSupplySkewSec: 432000`), and active `jpmorgan-nav` promotion.

**CETES perimeter reconciliation (re-admitted 2026-11-27, Pricing v6.99):** `cetes-etherfuse` resolved its prior October–November denomination and circulating-scope hold after pinned 2026-11-27 reads across all six additive deployments (Solana Token-2022, Base, Polygon, Monad, Avalanche LayerZero OFT, and classic Stellar including Soroban SAC `contracts_amount`) summed to `66,717,804.69` CETES — within `0.0046%` of Etherfuse `/lookup/stablebonds` (`netAmountDecimal = 66,720,810.36`) and within `0.187%` of the [2026-11-25 BHR México examination](https://api.etherfuse.com/statement/attestation/9fa9cef5-3077-435d-9bcf-9f3990256ab3.pdf) (`66,593,867.42` total / `66,588,691.43` net tokens at MXN 1.193377) with no Solana treasury subtraction. `REVIEWED_ONCHAIN_SUPPLY_PLANS["cetes-etherfuse"]` (`preferMcap: true`) publishes complete six-chain clocked native supply valued at admitted CoinGecko/DefiLlama USD price (~$0.0609 / MXN 1.19), replacing CoinGecko's partial ~13.0M-CETES circulating supply (≈$0.79M cap).

### Flare reader

**Flare:** CDP's explicit one-leg supply roster uses the [keyless Flare RPC](https://flare-api.flare.network/ext/C/rpc) for latest-state supply only. Read October 28, 2026 at 09:52:38–40 UTC: `eth_chainId` = 14; at block 73164779 (09:52:36 UTC), the catalog contract `0x6cd3a5ba46fa254d4d2e3c2b37350ae337e94a0f` returned 1,128-byte `eth_getCode`, `decimals()` = 18 and `totalSupply()` = 4,405,777.995151567406561838 CDP. The head−1,000 supply read returned `missing trie node`; this pruned route grants no archive or log capability and stays outside `PUBLIC_RPC_URLS`.

### OUSG

OUSG was delisted on 2026-11-24 under listing policy 2.0. Its 2026-11-04 review is kept in the [earlier appendix](https://github.com/TokenBrice/pharos-watch/blob/0f8cf44c2f078bab550f56ecdbb97f3faad33555/docs/process/supply-snapshot-appendix.md#ousg).

### Supplemental perimeters

**Reviewed supplemental perimeters — 2026-11-04 (D11/D12).** [Tori's official deployment list](https://docs.tori.finance/resources/contracts) identifies Ethereum strUSD pool `0x63aaefd6e9f8a306ad6ad60f18f882ee7da866b9` and lockbox `0xc1a9e4bbb58573b8971c9b3c24e17f9851268f86`. At Ethereum block **26340425**, `getToken()` on both returned the catalog strUSD token and `getLockBox()` returned that lockbox. The old `0xb12e0794fb2191672ba7a1811edc9713c8c2c38b` held zero. Canonical stock was **62,733,239.729056380413629900 shares**; corrected custody was **13,356,744.194938488896058044**. Monad block **119286013** and Pharos block **22082810** read **12,450,442.021254025391684177** and **906,202.077519209879212954** shares. Free Ethereum stock plus these representations plus **100.096165253625160913** unattributed custody conserves the canonical total. Every EVM read used a canonical block-hash pin with matching header rechecks; all three scales were 18 decimals. This corrects custody identity without adding represented stock to total supply.

[Yieldpoint's UTY contracts](https://docs.yieldpoint.io/protocol/architecture/contracts.md) and [cross-chain flows](https://docs.yieldpoint.io/protocol/architecture/flows.md) identify Base as the canonical vault, with Avalanche/Katana OFT representations. At blocks **53496767 / 99389301 / 47040074**, respectively, the catalog token returned `Unity` / `UTY` / 18 decimals and **12,986,903.955758453998357777 / 2,265,992.785601 / 1,199,921** shares. Base adapter `0xc6fe7c5010621ab3ca5f4c018fad632f78b4d3f1` returned the catalog token, required approval, and held **3,465,913.785601** shares, exactly matching remote stock; reciprocal peers matched. The aggregate conserves Base total, reallocates escrow to the spokes and leaves unmatched custody unattributed. Escrow-residual checks compare raw token stock (scaled exactly to common decimals), never separately priced floats, so exactly conserved escrow is admitted. Successfully observed empty spokes are allowed; unreadable spokes or custody withhold the whole fallback.

[Brale's MXNe deployment list](https://brale.xyz/stablecoins/MXNe) identifies the existing Base, Solana and Stellar identities; its [cross-chain swap workflow](https://docs.brale.xyz/guides/stablecoin-to-stablecoin-swap) burns source tokens and mints destination tokens. These independent native registers add without an escrow subtraction. Base block **53496771** returned `Real MXN` / `MXNe`, six decimals and **102,072.383683** units. Finalized Solana slot **465244080** mint bytes returned nine decimals and **8,683,927.462493547** units; Stellar's classic asset response at ledger **65299370** returned seven-decimal **146.0000000** units, totaling **8,786,145.846176547 MXNe**. The existing Solana and Stellar readers are reused; current native context is recorded without claiming historical account snapshots. Every register may return an observed zero, but any unreadable required register withholds the aggregate. MXNe units use the existing admitted USD price/FX valuation. Both assets kept normal fresh CoinGecko-cap precedence and the existing price, partition-ratio and carry gates; the later [native-stock decision](#native-stock-preferences) ended that precedence for MXNe.

## Coins that had no supply reader

Reviewed 2026-12-24 ([#2813](https://github.com/TokenBrice/pharos-watch/issues/2813)). The main chain of these coins had no reader, so a market feed set the supply. Pins: plan comments.

| Coin | Before | After | Chain count and basis |
| --- | ---: | ---: | --- |
| `xmd-metal-dollar` | $795,690 | $2.07M | 2,150,611.98 on XPR Network, without 1,186.02 in the treasury's fee account (read right after the supply, as the nodes serve no block pin), and 317.50 on Ethereum, without the administrator's 10.55. [Each has its own treasury](https://metaldollar.com/networks). |
| `kgst-kyrgyz-som` | $8.62M | $9.31M | 764,362,948 on BNB Chain, without the 1,998 the issuer's Safe holds, and 61,460,952 on Tron, issued apart. |
| `usdrf-realfi` | $5.08M | $6.61M | 5,056,588.95 on Cardano and 1,503,922.72 on Ethereum, issued apart. |
| `xaum-matrixdock` | $63.4M | $64.8M | 17,711.32 on eight chains. [Matrixdock's page](https://www.matrixdock.com/xaum) shows 17,713.54, with 2.22 in its operator wallet. |

Still counted for XMD, because nothing public shows it is Metallicus's own: 32,410 in two accounts that users pay into and are paid from, and 300,244 in twelve accounts named `metallicus…`, a name anyone can take.

xDAI has a reader for the native coin (bridge mints less bridge burns). Its plan is off: every stored day follows wrapped WXDAI and must be repaired before the live figure changes.

## Provider perimeters

### Hive and chart history

Release B (2026-09-28) activated [nullable chain observations](../supply-snapshot.md#chain-observation-absence) in `/api/stablecoins`.

HBD history before the 2026-10-29 adoption (Pricing 6.61) retains CoinGecko's total-supply basis and is intentionally not rebased: no reconciled day-end treasury source is available. The chart step records the perimeter change, not redemptions; rebase only if such a source becomes available ([#1742](https://github.com/TokenBrice/pharos-watch/issues/1742)).

Chart overlays retain reviewed post-cutover listing-class exits in `CORE_AGGREGATE_V2_POST_CUTOVER_EXIT_DATES` (`usdcx-movement` leaves at `2026-11-27` UTC so published `2026-11-25` and `2026-11-26` history is not restated).

### Gap-fill pairs

The eligible USDSC/Ethereum pair had 227,897.55 USDSC at Ethereum block 26408200 and no current remainder. Three pairs are refused from their `SUPPLY_PERIMETER_CHANGES` clock, 2026-11-13 23:00 UTC: USDf/Solana (the registry mint holds zero at Solana slot 468944023, and the $163.6M remainder equals DefiLlama's bridged BSC + XDC rows), wPEN/HyperEVM (the registry token has zero total supply at HyperEVM block 51180000 against a $9.4K remainder) and apxUSD/Solana (the registry mint holds 6,273,500.906527 apxUSD at the same slot while the fill assigns about $18.9M to Solana; CoinGecko's aggregate minus DefiLlama's total equals DefiLlama's Base + BSC + Monad rows plus that Solana stock within about 1.4%, so at least $12.6M is a double count). Without its fill apxUSD published DefiLlama's total (about $278.4M, −6.4%) until its own contracts replaced it on 2026-12-24.

### DefiLlama perimeter reviews

**DAI perimeter (2026-11-02).** DefiLlama's DAI total (`llamaId = 5`) is Ethereum ERC20 `totalSupply()` plus the Dai Savings Rate balance `Vat.dai(Pot)` (`peggedassets-server` `dai/index.ts` at `34406240e`). Its `calcCirculating` nets every bridged-from-Ethereum chain row out of the Ethereum row, so bridged representations are not counted twice. At Ethereum block 26325487, `totalSupply()` read 4,535.21M and `Vat.dai(Pot)` 188.02M (sum 4,723.23M vs DefiLlama's 4,722.50M); non-Ethereum rows summed to 571.55M and matched their L1 escrows (Polygon predicate 442.11M vs row 442.13M). sDAI holds 163.01M of that DSR but is a `stablecoin-variant` listing outside the core aggregate, so DSR DAI is counted once, through DAI. The list total is published unchanged; no single-issuance override applies.

**GHO perimeter (2026-11-13).** DefiLlama's GHO adapter (`peggedassets-server` [PR #987](https://github.com/DefiLlama/peggedassets-server/pull/987), merged 2026-11-12 08:05 UTC, `llamaId = 118`) reports pre-minted GHO held by Aave's own contracts and not released as `unreleased`: the GhoReserve balances on Ethereum, Arbitrum, Monad and Plasma, and GhoDirectMinter liquidity not yet borrowed from the Aave Core, Prime and Horizon markets. Recomputed from chain state on 2026-11-13 08:03 UTC (Ethereum block 26404723, Arbitrum 523807208, Monad 121833574, Plasma 37613621): 699,000,000 GHO minted; the reserves hold 278,748,901 / 28,642,003 / 15,640,791 / 6,804,874 GHO and the direct minters 100,524,608 idle, leaving 268,638,822 circulating against the provider's 268,653,633. The chain-dropout guard had read the change as a four-chain dropout and carried $697.67M from 2026-11-12 23:15 UTC. The shared `SUPPLY_PERIMETER_CHANGES` entry generates four reviewed chain acceptances of the provider's observations under the [chain dropout guard](../supply-snapshot.md#chain-dropout-guard). The list total is published unchanged; daily history keeps its earlier observations (no backfill), so the step on 2026-11-13 is a redefinition, not a redemption.

**Quantoz USDQ and EURQ perimeter (2026-11-13).** DefiLlama marked Quantoz's XRPL treasury account `rsTXamYqHPDaNQPKejfRavmwPevuAkPQeT` as unreleased for both tokens (`peggedassets-server` commit [`110fb5b87e`](https://github.com/DefiLlama/peggedassets-server/commit/110fb5b87eaebe9c3f0c957967a91b6d591cf8f3), 2026-11-13 01:30 UTC, `llamaId = 275` and `274`). At validated XRPL ledger 108302298 (2026-11-13 11:18 UTC) that account held 1,000,000 USDQ and 999,977.5 EURQ of issuer `rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs`, whose obligations outside it were 0 USDQ and 22.5 EURQ. For USDQ the chain-dropout guard read the XRPL row's observed zero as a dropout and repaired it from the provider's chain history, publishing $3,001,518.80 from 2026-11-13 03:15 UTC; adoption of the provider's 2,001,518.80 is 2026-11-13 14:00 UTC. EURQ has a CoinGecko detail provider and was then outside the guard (it entered with Pricing v6.81, after `changedAt`), so the 03:15 UTC sync published the provider's lower list value (8,088,945.94 to 6,984,004.53) directly; its `changedAt` is that run, inferred from USDQ's pair, which changed in the same provider commit. Both `SUPPLY_PERIMETER_CHANGES` entries withhold their asset's earlier anchors under the [chain dropout guard](../supply-snapshot.md#chain-dropout-guard) and are not market-wide. The list totals are published unchanged; the steps are redefinitions, not redemptions.

**Legacy FRAX perimeter (2026-11-19).** DefiLlama stopped counting frxUSD and canonical L2 FRAX under legacy FRAX (`peggedassets-server` [PR #1001](https://github.com/DefiLlama/peggedassets-server/pull/1001), merged 2026-11-16 19:48 UTC, `llamaId = 6`). Its list no longer carries a Fraxtal row and totals $75,995,076 (Ethereum $70,872,282), read 2026-11-19 17:33 UTC. The chain-dropout guard read the missing Fraxtal row as a dropout and carried $136,725,501 from 2026-11-16 21:15 UTC behind a held $10,926,256 Fraxtal baseline. A reviewed `exclude-omitted` entry for `frax-frax` / `fraxtal` and the matching `SUPPLY_PERIMETER_CHANGES` entry both take effect at 2026-11-19 20:00 UTC, so the provider's remainder publishes from the first sync after that clock and the asset's earlier anchors are withheld under the [chain dropout guard](../supply-snapshot.md#chain-dropout-guard). The entry is not market-wide. A fresh list read at 2026-11-19 22:57 UTC (total $75,952,535, Ethereum $70,831,863, still no Fraxtal row) confirmed the omission is permanent — the removed stock is frxUSD, tracked as its own asset — so the owner made the exclusion permanent ([#2140](https://github.com/TokenBrice/pharos-watch/issues/2140)): the registry has no no-expiry form, so `excludeOmittedUntil` is a far-future sentinel (2100-01-01) rather than a dated expiry, and no renewal review is scheduled. A restored Fraxtal row re-enters ordinary detection immediately. The step is a redefinition, not a redemption.

**XAUT perimeter (2026-11-19; Pricing v6.96 fail-closed update).** Until [PR #2157](https://github.com/TokenBrice/pharos-watch/pull/2157), the scoped XAUT read never reached Tether's disclosure (Workers rejected its `redirect: "error"` option), so XAUT published DefiLlama's protocol cap (about $2.97B) with no token count. From the 2026-11-19 21:45:15 UTC sync it publishes `onchain-circulating-supply`: canonical Ethereum total supply minus the Tether treasury balance at a finalized block, reconciled to the issuer disclosure (749,423.564532 XAUT, about $2.71B). The `SUPPLY_PERIMETER_CHANGES` entry takes effect at that publication; the block's 21:29:59 UTC time is earlier evidence. The entry withholds XAUT's earlier anchors and is not market-wide. The step is a redefinition, not a redemption.

**GHO on Avalanche and BtcUSD on Base (2026-12-24).** DefiLlama [PR #1064](https://github.com/DefiLlama/peggedassets-server/pull/1064) leaves out the GHO held by Aave's Avalanche GhoReserve `0x15f22f39FD7b3612840cF0De49b6f9C4879Aa642`. Avalanche block 103966976 reads 65,076,764.46 GHO in total and 45,000,000 in the reserve, so 20,076,764.46 circulate. [PR #1061](https://github.com/DefiLlama/peggedassets-server/pull/1061) counts BtcUSD on Base by the 848,505.45 BtcUSD locked in the Bifrost vault `0xD85EB87caB9041ad00764b95796702b1104F42D7`. Base still reports 3,734,259.07 (block 74583477) because the vault paid out about 2.89M on December 14 without a matching burn there. The whole supply is the 2,351,056.03 BtcUSD issued on Bifrost. Neither change is a dropout. The guard accepts Avalanche GHO between $15M and $26M and Base BtcUSD between $0.7M and $1.0M from the `changedAt` of their entries, which is the first publication of the lower totals.

**cUSD (2026-12-24, #2823).** Ethereum's 47,549,494.29 cUSD already hold the 55,157.43 locked for MegaETH and Tempo. DefiLlama adds those copies again, so a reviewed plan counts Ethereum once.

`marketWide` marks a redefinition large enough to break whole-market comparisons (GHO, about $429M); an entry without it (Quantoz USDQ and EURQ, about $1M each; Falcon USDf, about $163.6M, Ripio wPEN, about $9.4K, and Apyx apxUSD, about $18.8M, whose v6.80 reviewed gap-fill refusals take effect at their `changedAt`, 2026-11-13 23:00 UTC) withholds only its own asset's comparisons. GHO adoption is 2026-11-13 10:30 UTC (1794565800), matching v6.77 activation; the 08:03 UTC on-chain reads are earlier evidence, not adoption.

### Reviewed missing chains

The blocks are from 2026-12-24, 16:09 UTC. Two RPC operators that serve past blocks agree on each figure ([#2813](https://github.com/TokenBrice/pharos-watch/issues/2813)).

| Coin | Chain | Block | Tokens counted |
| --- | --- | ---: | ---: |
| wARS | HyperEVM | 54769146 | 901,538,890.93 |
| wARS | Arc | 38070799 | 8,496,418.58 |
| frxUSD | Somnia | 499716080 | 3,207,965.63 |
| USDm | Polygon | 99615362 | 142,269.25 |

DefiLlama had no row for these chains, and its totals do not already hold the tokens: bridging burns them. The wARS deposit contract `0x465e642387d3d73a57cdc1368ffa53a800ba5d47` (Ethereum, Base, Arc, HyperEVM), the frxUSD adapters (Ethereum, Fraxtal) and the USDm transfer manager (Celo) each held 0.

Arc's wARS supply was 128,849,892.84, less 120,353,474.26 in one wallet. DefiLlama also leaves out the two wallets in `RIPIO_UNRELEASED_WALLETS`; Ripio has not confirmed them. USDso's custodian `0xEBc80dC35A23A76A6D43fDD99578d3bbD60766D9` held 99.99% of Somnia frxUSD; USDso is outside the market total, so this is counted once.

## Coverage reviews

### Freedom Dollar circulating supply

On December 19, 2026, [CoinGecko](https://api.coingecko.com/api/v3/coins/freedom-dollar) reported 12 million fUSD for both total and circulating supply. [Freedom Dollar](https://www.freedomdollar.com/en) reported 12 million minted and about 5.4 million circulating after excluding its public audit wallet and Freedom Swap balance. The difference is about 6.6 million tokens. The [reserve verification instructions](https://www.freedomdollar.com/en/verify-reserves) do not reconcile both exclusions against issuance at one height. Pharos has no reviewed Zano reader for that reconciliation. Keep `fusd-freedom-dollar` on `coingecko-fallback` without subtracting issuer estimates or restating history.

### RWAUSDi price and circulation review

The 2026-11-10 review of rwaUSDi, delisted 2026-11-24 under listing policy 2.0, is preserved in the [review record](https://github.com/TokenBrice/pharos-watch/blob/6576c919cc7ac5b4de30202b0586713aea155312/docs/process/supply-snapshot-appendix.md#rwausdi-price-and-circulation-review). It kept DefiLlama's list supply unchanged, with no on-chain raise or holder subtraction.

### Wrapped M

`wm-m0` uses a reviewed 17-chain clocked native on-chain supply plan (`REVIEWED_ONCHAIN_SUPPLY_PLANS["wm-m0"]`, `preferMcap: true`, `requireStateClock: true`; Pricing v6.96, [#2306](https://github.com/TokenBrice/pharos-watch/issues/2306), Option A2 on 2026-11-25) covering the 12 previously cataloged deployments plus five `CHAIN_META` EVM spokes (`optimism`, `rise`, `0g`, `sei`, `fluent`) totaling **70,143,205.87 wM** (~99.896% of global live wM at pinned reads on 2026-11-25). Across M0 Portal V2 (`m0-platform/m-portal-v2`), legacy Portal V1/Lite (Plume), and Solana Portal V2 (`m0-platform/solana-portal`), every send atomically unwraps (burns) wM into `$M` via `SwapFacility`/`m_ext` and every receive atomically wraps (mints) `$M` into wM; only `$M` is locked in Ethereum `HubPortal`, and pinned reads confirm `wM.balanceOf(Portal/SwapFacility/Adapters) == 0` across catalog chains (leaving `1.00 wM` stray ERC-20 transfer on Rise Portal and `3.003 wM` user open-order float on OrderBook outside any bridge double-count), so zero escrow deduction applies. All 15 EVM spoke legs set `allowZeroSupply: true` while keeping Ethereum and Solana positive-required; `soneium`, `citrea`, and `fluent` resolve from `SUPPLY_RPC_DEFAULTS` only (keeping `soneium` and `citrea` out of `PUBLIC_RPC_URLS`), and `hyperevm` keeps `chainRpcs` with `HYPEREVM_HISTORY_RPC_URL` fallback so it never hits latest-only public endpoints. Ethereum `HubPortal` (`0xD925C84b55E4e44a53749fF5F2a5A13F63D128fd`, block **26491774**) proves Nexus (`chainId=3946`) is an isolated spoke (`crossSpokeTokenTransferEnabled(3946) == false`, `bridgedPrincipal(3946) == 1.380000`, `$M currentIndex = 1.101795603928`), bounding total Nexus wM to `<= 1.520478 wM` (0.0000022% of global supply) while its official RPC/explorer stay down (`-32603`/DNS); Nexus is recorded in `unreadableDeployments`. **Permanent reviewed exclusion (owner ruling D6, 2026-11-27, [#2370](https://github.com/TokenBrice/pharos-watch/issues/2370); replaces the 2026-11-25 Option A2 dated exception):** two readable issuer-documented spokes stay outside the 17-chain roster because enrolling them needs two new `CHAIN_META` identities, a wM catalog and Safety Score manifest regeneration and a Pricing bump for about 0.1% of supply. Fresh EIP-1898 `{ blockHash, requireCanonical }` reads with same-hash rechecks on 2026-11-27: Mantra EVM (`eth_chainId` `0x1700` = 5888, block 20021500 at 21:31:03Z, `72,948.063354 wM`; `CHAIN_META.mantra` is the Cosmos chain) and Moca (`https://rpc.mocachain.org`, chainId 2288, block 36099586 at 21:31:09Z, `2.309990 wM`) — `72,950.373344 wM` (rounded to `72,950.37 wM`), about `0.104%` of roughly 69.97M wM. Nexus stays bounded through `unreadableDeployments` (its RPC still returned `-32603` at 21:23:06Z). The exclusion reopens when the two spokes exceed 0.5% of global wM, when either chain gains a `CHAIN_META` identity for another reason, or when M0 lists a further unenrolled spoke. An asset-scoped `SUPPLY_PERIMETER_CHANGES` entry fences comparisons across the cutover, and both `STABLECOIN_PUBLICATION_WAIVERS["wm-m0"]` and `STABLECOIN_PRICE_GAP_REVIEWS["wm-m0"]` are retired (contingent on first-sync confirmation of wM's v6.93 inherited `m-m0` quote; intake USD par valuation leaves `supplyChangeBaselines` honestly withheld until a dated USD quote feeds intake valuation). `REVIEWED_SUPPLY_CARRIES` in `worker/src/lib/supply-integrity.ts` stays dormant for `wm-m0`.

### Provider identity and quarantine

TRYB's configured exclusion `0x75950B957009fe615c8AE02fBAac8AaA6da91B2D` is BiLira's [redemption sweep](https://cs.bilira.co/hc/bilira-kripto-yardim-merkezi/articles/1742983312-tryb-yaratma-ve-yakma-surecinin-seffafligi): redeemed tokens wait there for periodic burns. Applying that exclusion corrects the circulating perimeter; the resulting provider step is not a new redemption at the time of the correction. A reviewed rebaseline requires the net deployment totals to reconcile with the published level.

`rusd-royal-dollar` uses DefiLlama Royal Dollar (`llamaId = 415`). After the `sofid-sofi` re-admission on September 29, the `busd0-usual` re-admission on October 30, the `benji-franklin-templeton` Listing Policy v2 delisting on November 26, and the November 27 Wave 0 re-admissions of `wtgxx-wisdomtree`, `tbill-openeden`, `jltxx-jpmorgan`, and `cetes-etherfuse` onto preferred native supply plans (see [Reviewed preferences](../supply-snapshot.md#supply-data-source) and [CETES perimeter reconciliation](#fund-and-vault-reviews)), three no-positive-market-cap assets remain quarantined without waivers: `jusd-jusd-stable-token`, `gramg-token-teknoloji`, and `grams-token-teknoloji`. AUDm/CADm/CHFm/COPm/GBPm use CoinGecko detail admission after explicit-zero DefiLlama and positive permitted fallback. Since Pricing v7.2, ZARm (still a CoinGecko-detail asset) and XOFm publish their reviewed clocked Celo native stock ahead of DefiLlama's list rows instead ([Reviewed preferences](../supply-snapshot.md#supply-data-source)).

Three records are quarantined: `hlusd-hela` (no supported tracked contract; CoinGecko stale since Biconomy's 2026-08-14 trading suspension), `vusd-virtue` (unprobeable IOTA Move issuance makes partial IOTA EVM raw supply inadmissible) and `luausd-lumi-finance` (no CoinGecko/DefiLlama price; only an imbalanced zero-volume Arbitrum Curve pool, ~$3.4K effective TVL). `vcred-vcred` was owner-approved for scope delisting on 2026-10-22: the exact Hemi contract shows owner minting, not collateral or a stable-value redemption claim; CoinGecko's last quote is September 7 with no tickers, and its only material pool (~$16K liquidity) is below the $50K observation floor. Its profile and historical research stay read-only, neither frozen nor in the cemetery; the prior September 24 treasury-excluded 12,600,000-unit observation neither values it now nor authorizes continued collection. `usda-avalon` was frozen on 2026-11-02 after Avalon discontinued USDa; its archived row leaves active supply publication, and no price-gap review applies.

`usdv-solomon-v2` is a separate active CoinGecko supplemental asset valued on the new six-decimal Chancery mint. DefiLlama re-pointed asset 261 to it on 2026-09-24; the legacy `usdv-solomon` left that lane on 2026-09-27, and its 2026-09-23–26 `supply_history` rows containing replacement supply await reviewed repair. Legacy publication uses supplemental `supplySource = "onchain-total-supply"` via `getTokenSupply` on its exact mint (≈1.51M; unreadable fails closed). Untracked list row 261 is ignored, counting replacement supply only on v2 and preventing its smaller market cap from becoming legacy fallback. Neither generation imports historical price/market-cap series from recycled CoinGecko ID `solomon-usdv`; detail charts use forward local supply history/cache and preserve existing legacy history.

### DEWS native supply velocity coverage

DEWS withholds both supply-velocity legs for a non-USD stock without a stock clock ([S_supply](../dews.md#s_supply--supply-velocity)), so an undated DefiLlama cap leaves the asset at `supply-history-anchors-missing`. Owner ruling D13 on [#2169](https://github.com/TokenBrice/pharos-watch/issues/2169) (2026-11-25) enrolls the already-configured plans and feasible assets of at least $5M and records the rest as intentionally unavailable under R1. On 2026-11-27 (`/api/stress-signals` at `updatedAt` 1795822019, caps from `/api/stablecoins` at 23:36Z) 48 undated non-USD DefiLlama assets carried that reason, totalling **$742,988,816**. XAUT left the cohort through [#2350](https://github.com/TokenBrice/pharos-watch/issues/2350); the two commodity CoinGecko-fallback assets (XAUH, GDLR) are outside this ruling.

- **Enrolled (Pricing v7.2, six assets, $36,954,784):** `tgbp-tokenised`, `cadd-cad-digital`, `cadc-cad-coin`, `krwq-iq`, `xofm-mento` and `zarm-mento` ([Reviewed preferences](../supply-snapshot.md#supply-data-source)). Native velocity starts two UTC days after each perimeter cutover (1d) and eight days after it (7d).
- **JPYC (`jpyc-jpyc`, $15.45M) — deferred under R1 (owner ruling D9, 2026-11-27).** About 80.8% of its raw four-chain `totalSupply()` sits in two JPYC Inc. operational wallets (`0x8549e82239a88f463ab6e55ad1895b629a00def3`, `0xb808af91bdc577bfb3f9c91470f3286dd076e5c1`). A circulating plan (`excludedHolders` on each leg) needs a coupled Mint/Burn review, because its Ethereum leg is Mint/Burn-admitted, and a primary-source wallet disclosure that could not be captured (`jpyc.co.jp` refused headless fetches). Published supply stays on DefiLlama 355. Reopen when the issuer's wallet documentation is cited.
- **A7A5 (`a7a5-old-vector`, $578.89M) — unavailable for native velocity under R1 (owner ruling D5, 2026-11-27, [#2368](https://github.com/TokenBrice/pharos-watch/issues/2368)).** Tron has no supply-probe family, and Tron JSON-RPC `eth_call` accepts only the `latest` tag (`-32602 QUANTITY not supported`, 2026-11-27T21:19:49Z; `shared/lib/tron-rpc.ts`), so no Tron leg can carry a pinned state clock. The Tron contract's `totalSupply()` (38,656,350,550.57 A7A5) has been flat since at least 2026-07-28 while DefiLlama's Tron balance (46,920,001,891.56) keeps growing, so `totalSupply()` is not a validated native stock either. Published supply stays on DefiLlama 258.
- **JPYm (`jpym-mento`, $97.8K) — enrolled in Pricing v7.63 (owner ruling D3, 2026-12-16, [#2363](https://github.com/TokenBrice/pharos-watch/issues/2363)).** DefiLlama 363 still double-counts the Monad leg against Celo's NTT escrow, so the reviewed plan now prefers conserved Celo stock with enforced state clocks ([pins](#native-stock-preferences)). Native velocity starts two UTC days after its perimeter cutover (1d) and eight days after it (7d).
- **EUROP (`europ-schuman`, $15.28M):** an XRPL holder receiving recurring issuer-funded tranches cannot be told apart from an issuer operational wallet, Schuman publishes no XRPL operational-wallet list, and KPMG's Q2 2026 report reconciles Ethereum, Polygon, Avalanche and Plasma only. Gated until Schuman discloses XRPL operational wallets or publishes an all-chain attestation.
- **No pin-capable reader or unresolved liabilities (six assets, $67.87M):** `eure-monerium` (Noble and Algorand issuance), `xsgd-straitsx` (Zilliqa and Hedera), `eurs-stasis` (Algorand), `audd-novatti` (Hedera), `eurq-quantoz` (Algorand) have native registers with no supply-probe family; `wars-argentine-peso` has an unresolved Tempo TIP-20 liability and unpublished unreleased inventory that DefiLlama subtracts.
- **Below the $5M cutoff (32 assets, $28,441,616):** intentionally unavailable under R1. A plan for any of them needs the same complete census and pin proof as the enrolled cohort.

| Asset | Peg | Live cap (USD) | `llamaId` | Catalog chains | Additional constraint |
| --- | --- | ---: | ---: | ---: | --- |
| `audf-forte` (AUDF) | AUD | 3,591,199 | 422 | 6 | `redbelly` has no supply RPC default |
| `wbrl-ripio` (WBRL) | BRL | 3,192,746 | 380 | 9 | unpublished Ripio unreleased inventory |
| `vchf-vnx` (VCHF) | CHF | 2,683,570 | 157 | 12 | Tezos and ICP have no probe family |
| `copm-minteo` (COPM) | COP | 2,585,588 | 460 | 3 | — |
| `audm-macropod` (AUDM) | AUD | 2,439,621 | 334 | 4 | `redbelly` has no supply RPC default |
| `itry-brix` (iTRY) | TRY | 2,111,039 | 459 | 2 | — |
| `qcad-stablecorp` (QCAD) | CAD | 1,626,377 | 424 | 3 | — |
| `ceur-celo` (EURm) | EUR | 1,576,803 | 52 | 6 | multi-bridge accounting unreviewed |
| `deuro-deuro` (DEURO) | EUR | 1,106,566 | 423 | 5 | — |
| `gbpa-agant` (GBPA) | GBP | 1,102,126 | 399 | 5 | — |
| `mxnt-tether` (MXNT) | MXN | 995,433 | 281 | 1 | Tether unreleased-treasury accounting |
| `tryb-bilira` (TRYB) | TRY | 710,932 | 300 | 10 | ten-chain roster (40 reads per run) below cutoff |
| `wmxn-ripio` (wMXN) | MXN | 662,197 | 383 | 10 | Ripio Tempo liability and unreleased inventory |
| `jpydf-deltaforesight` (JPYdf) | JPY | 548,141 | 448 | 1 | — |
| `tmxn-tenbin` (tMXN) | MXN | 509,515 | 487 | 1 | — |
| `wcop-ripio` (wCOP) | COP | 500,803 | 382 | 7 | unpublished Ripio unreleased inventory |
| `tbrl-tenbin` (tBRL) | BRL | 468,891 | 486 | 1 | — |
| `eurw-newrails` (EURW) | EUR | 361,945 | 392 | 1 | — |
| `cjpy-yamato` (CJPY) | JPY | 346,012 | 179 | 1 | — |
| `brlm-mento` (BRLm) | BRL | 202,587 | 199 | 1 | — |
| `gbpm-mento` (GBPm) | GBP | 201,781 | 358 | 2 | — |
| `vgbp-vnx` (VGBP) | GBP | 169,178 | 292 | 3 | — |
| `wclp-ripio` (WCLP) | CLP | 118,964 | 381 | 10 | Ripio Tempo liability and unreleased inventory |
| `kesm-mento` (KESm) | KES | 67,082 | 367 | 1 | — |
| `wpen-ripio` (WPEN) | PEN | 55,287 | 384 | 8 | unpublished Ripio unreleased inventory |
| `hchf-hedera-swiss-franc` (HCHF) | CHF | 46,290 | 200 | 1 | Hedera has no probe family |
| `copm-mento` (COPm) | COP | 23,306 | 362 | 1 | — |
| `ghsm-mento` (GHSm) | GHS | 23,146 | 372 | 1 | — |
| `audm-mento` (AUDm) | AUD | 15,181 | 361 | 1 | — |
| `cadm-mento` (CADm) | CAD | 683 | 360 | 1 | — |

### Reviewed Dwellir roster exclusions

The [2026-11-04 review](https://github.com/TokenBrice/pharos-watch/issues/1725) retained upstream supply and restoration for these multichain assets. Multiple deployments preclude single-contract fallback. No aggregate, hold or permanent partition exclusion was added. Under [ADR-8](../architecture.md#adr-8), partial sums and cap agreement cannot prove circulation. These diagnostics compare native units only. WUSD's CoinGecko detail clock was stale.

| Asset | Evidence and outstanding requirements |
| --- | --- |
| cNGN (`cngn-compliant-naira`) | The issuer mints on [each network](https://docs.cngn.co/guides/networks). Bantu's 145,600 cNGN (2026-12-24) cannot back the rest. [Issuer addresses](https://docs.cngn.co/guides/contract-addresses) cover Bantu (unpinned), Asset Chain (unreadable), ADI (no pin-capable registry route), BNB Chain, Ethereum, Polygon, Base, Solana, Celo, Monad, Arc and Stellar. Legacy Lisk is absent. Require full reads of every listed network. |
| WUSD (`wusd-worldwide`) | [Contracts](https://developer.wspn.io/5768563m0), [networks](https://developer.wspn.io/5744336m0) and `bridgeRouteRisk` support native Ethereum/Polygon/Viction burn/mint. Resolve [advertised](https://www.wspn.io/solutions/) BNB Chain, Base, Conflux, Arbitrum and Avalanche identities, migration liabilities and inventories before admission. |

VNXAU (`vnxau-vnx`) likewise remains upstream-only on CoinGecko after the 2026-11-25 roster review ([#2288](https://github.com/TokenBrice/pharos-watch/issues/2288)): all seven catalog deployments are independently issuer-native, classic Stellar reads zero via Horizon, and Tezos FA2 (`KT1LSH97386CURN9FgRNqdQJoHaHY6e1vxUv`) reads zero at TzKT level 15967010 (`paused: false`) but stays independently mintable with no on-chain supply-probe family, so a partial five-chain EVM/Solana roster is withheld rather than published.
USDC's catalogued Viction deployment is an Ethereum-backed [Viction Bridge](https://docs.viction.xyz/victionbridge) lock/mint representation; Viction is absent from [Circle's supported-chain table](https://developers.circle.com/circle-mint/supported-chains-and-currencies). It adds no independent Circle-native issuance and authorizes no USDC perimeter change.

**Reader admission is separate from roster review.** `shared/lib/dwellir-chains.ts` registers Chiliz (88888) and Viction (88), both in `DWELLIR_ONLY_REGISTRY_CHAINS` since the 2026-11-06 parity gate; Lisk (1135) has no Dwellir route. IDRX and cNGN also have no current Lisk catalog row. The supplemental supply reader reaches the generic EVM resolver, which can select admitted supplemental Dwellir state endpoints; registry promotion is therefore not a blanket prerequisite for that path. The multichain reserve reader separately requires `hasRegistryRpc()` and registry endpoints, which [#1723](https://github.com/TokenBrice/pharos-watch/issues/1723) admitted for Chiliz and Viction. Missing credentials, denied routing, unsupported pins or an unreadable required leg must withhold the complete observation. No public-RPC override or registry promotion is authorized by this review.

### Reviewed DefiLlama bindings

The [#1819](https://github.com/TokenBrice/pharos-watch/issues/1819) review binds `sofid-sofi` to **430** and `gbpe-monerium` to **446** for primary list supply. Both retain `detailProvider: "coingecko"`, including existing detail/history routing and supplemental outage coverage. Positive primary supply wins over supplemental duplicates; no on-chain amount is substituted for a DefiLlama list total.

DefiLlama's zero Polygon, Monad and Tempo rows for SOFID are coverage leads, not verified catalog deployments. Asynchronous diagnostic differences, including SOFID's reviewed discrepancy, do not authorize repair or rescaling of list supply.

`uty-xsy` (305), `usdv-solomon-v2` (261) and `brl1-brl1` (450) stay unbound. UTY's provider row reads a retired Avalanche deployment; binding would let the wrong positive primary row suppress D12's complete conserved perimeter. UTY is not in the preferred-native set, and its reviewed fallback/partition retains normal fresh CoinGecko precedence. USDv's current six-decimal mint matches, but its provider history has a recycled identity; depeg backfill planning selects `llamaId` detail supply tokens without an identity-period boundary, so binding requires a separately reviewed history boundary. BRL1's provider config adds an unreviewed Rayls bridge route and custody subtraction; independently review that deployment, route and subtraction before binding. Registry `llamaId`/`detailProvider` fields own the bindings; dated measurements remain in the review record and git history.

## Chain dropout reviews

### Observed reductions

**MegaUSD on Ethereum, December 2026.** A [500,000 USDM burn](https://etherscan.io/tx/0xc92dae09beb5e78a5720b2dca7231ffee9011f750ab10bf93f880e2719b8dd53) and a [1,608,771.04 USDM burn](https://etherscan.io/tx/0x9eb327475997343a28ecd8a8bfc93566e5d843c2602c694c33fac5fdee6388f4) explain the drop from 2,110,209.9534561386 to 1,438.9134561386 USDM. The guard accepts the provider's observed Ethereum amount only within the reviewed $1,425–$1,435 interval. The burns supply evidence for that review. They do not replace the provider aggregate.

The December 12 review used Ethereum `eth_call` for `totalSupply()` at the following pins. [Alchemy](https://eth-mainnet.g.alchemy.com/v2/) also returned the matching burn receipts at 11:29:51.928 and 11:29:52.342 UTC. [PublicNode](https://ethereum-rpc.publicnode.com) returned 1,438.9135221386 USDM at the final pin.

| Ethereum block | Block time UTC | Hash | Provider and read time UTC |
| --- | --- | --- | --- |
| 26608526 | Dec 11 17:39:47 | `0x911776b317cf7c5840d36470d0a40b706ff15c1a0375024096b9181f91d20fcc` | Alchemy 11:29:49.880 |
| 26608527 | Dec 11 17:39:59 | `0x6d15e16600c9fbf2ff7caee36a34624aed7c68ba7c8639f61ac51216bec79077` | Alchemy 11:29:50.311 |
| 26608546 | Dec 11 17:43:47 | `0x452f3699ad56d6e7bfbd6573ef8bd92cce95e6e5d688c415febf79eebe8a58f2` | Alchemy 11:29:51.144 |
| 26613792 | Dec 12 11:15:35 | `0x9753ecdfd5628ab2793623118c3deaf09e1dc148ac8d9860ba0316151dbe13ba` | PublicNode 11:30:18.800 |

**DOLA circulating perimeter (Pricing v7.5).** DefiLlama excludes unborrowed FiRM market liquidity, anDOLA and Fed farmer inventory from circulating DOLA. A pinned Ethereum read at block 26,526,483 found 133,493,118.24 DOLA gross and 76,167,245.62 held by FiRM markets and anDOLA. The remainder, 57,325,872.62 DOLA, matches [Inverse's circulation endpoint](https://www.inverse.finance/api/dola/circulating-supply) and corroborates [DefiLlama's revised perimeter](https://github.com/DefiLlama/peggedassets-server/pull/1036). The provisional cutover is 2026-11-30 at 12:00 UTC. The reviewed release requires an observed Ethereum value of $47M–$63M that passes the fill-price check. A collapse that fails either check stays on the guard’s quarantine path. Comparisons that cross the asset-scoped cutover are withheld.

**Hylo, December 12, 2026.** Finalized Solana mint reads at slots 480366400 and 480366800 bracket a net supply fall of 9,058,787.057755 hyUSD. The [gross Earn Pool burn](https://x.com/hylo_so/status/2131576257728991546) measures a different flow. Slot 480695318 and [DefiLlama detail 302](https://stablecoins.llama.fi/stablecoin/302) agree on 6,413,645.050022 tokens. The dated Solana review accepts only the provider’s observed USD value within the reviewed range around the $4.30M list observation and $0.65–$0.77 secondary prices. It supplies no fallback amount.

**eUSD on Base, December 22, 2026.** [One transaction](https://basescan.org/tx/0x9647328ff755fbfaab76c0efc94ae99841a720a02d0742416c2c290d19814bda) burned 3,194,979.08 eUSD at Base block 73884489 (19:21:13 UTC), leaving 2,335,057.18. The provider still listed $5.53M at 21:01 UTC, so the guard held a level the chain had already left. Two RPC operators read 2,335,057.18 at block 73914448 (21:01:05 UTC) and at block 74583477 on December 24. The dated review accepts the provider's Base row between $2.0M and $2.7M.

### Baseline recovery

The reviewed incident seed for missing baselines (`chain-dropout-seed.ts`: 39 pairs at DefiLlama's 2026-10-08 per-chain daily values) was removed after its 2026-11-09 lapse. When v6.81 brought list-supplied coins with other detail providers into scope, eleven such pairs (EURQ Ethereum/Polygon/XRPL, JPYC Ethereum/Polygon/Klaytn, AUDF, dEURO and DUSD Ethereum, SoFiD Ethereum/Solana) recovered their last published list values and compared clean.

No provider history (`prevDay`) and no aggregate conservation confirms a rise: a one-run spike such as fUSD's 2026-12-02 Ethereum `$1.454M` read ([#2519](https://github.com/TokenBrice/pharos-watch/issues/2519)) never becomes the baseline that the next honest observation would read as a collapse.

USDC Elysium (December 2026) illustrated the need to rekey a resolved chain label. A second pair under the old label would have nulled the registered row.

### Omissions and retirements

The October 16 review does **not** release omitted Solana rows for apxUSD/USDON or the omitted HyperEVM row for frxUSD. DefiLlama's detail histories omit these identities too; the HyperEVM chart is empty, and the two Solana chart reads returned non-JSON bodies. Native Solana reads still showed 5,901,994.395883 apxUSD and 13,499,316.712050509 USDON, so omission is not evidence of zero. DefiLlama's frxUSD adapter labels an EVM contract under `hyperliquid`, and the current “Hyperliquid L1” amount matches a native HyperEVM read of 43,067.502661 frxUSD; neither that label nor a shared token address proves continuity with the quarantined $3.749M HyperEVM baseline. As of the October 16 review, all three had persisted concurrent-gain ambiguity and remained quarantined pending recovered observations or reviewed complete bridge-aware accounting. Pricing v6.79 retires the apxUSD Solana baseline (see below), which ends that quarantine. From Pricing v6.55, frxUSD's expired HyperEVM quarantine ($3.749M, about 3.7% of the vetted total) publishes as partial coverage instead of unavailable supply. The quarantine itself is unchanged. No global HyperEVM/Hyperliquid L1 alias or additive repair is justified.
The later USDon recovery roster explicitly covers its separately issued native Ethereum, BSC and Solana stocks, consistent with the reviewed issuer-native deployment map. Recovery requires a fresh observation of all three, not the old Solana quantity added to today's two-chain DefiLlama aggregate. Its source clock is the oldest actual native read, not a renewed provider timestamp. The earlier omitted-chain observations remain historical evidence and do not themselves release the quarantine. frxUSD has no complete-roster admission; apxUSD gained one on 2026-12-24.

frxUSD's old omitted HyperEVM identity had bounded reviewed exclusions through 2026-12-03 before owner decision D1 ([#2354](https://github.com/TokenBrice/pharos-watch/issues/2354)) made the exclusion permanent on **2026-11-28 23:26:00 UTC**. Fresh reads on 2026-11-28 23:20–23:22 UTC confirmed DefiLlama's list and detail (id 235) still omit any HyperEVM row — the separately labelled Hyperliquid L1 row holds $43,067.80 — while finalized [HyperEVM block 52511917](https://purrsec.com/token/0x80eede496655fb9047dd39d9f418d5483ed600df) measured **43,067.502661 frxUSD**, unchanged since blocks 50654180 and 51719285. Following the legacy FRAX Fraxtal precedent above, `excludeOmittedUntil` uses the far-future sentinel (2100-01-01) and no renewal review is scheduled: the observed remainder continues unchanged, the excluded old identity remains null, and a restored HyperEVM observation re-enters ordinary detection immediately. No global chain alias, additive repair or complete-roster admission follows from this review.

iUSD's BSC identity had a bounded reviewed exclusion from **2026-11-13 05:26:09 UTC**; Pricing v6.79 replaces it with a baseline retirement reviewed at **2026-11-13 13:31:00 UTC**. The registry BSC token read **0 iUSD** at [BSC block 133295638](https://bscscan.com/token/0x60b14ec49874af1ba471685cb11132101aebdf09) with no Transfer in the sampled 22 hours before, and again at BSC block 133360128; DefiLlama's detail (id 298) has no BSC series, and Ethereum block 26403938 held 70,803,632.29 iUSD. The guard had carried a $3,926,614 BSC baseline dated 2026-11-12 19:15:10 UTC, the amount by which the list's Ethereum stock fell that evening. Code and arithmetic point to a one-run CoinGecko gap-fill remainder taken up by baseline recovery; the originating packet was not captured, so that attribution is inferred. The retirement removes exactly that baseline (observed at 1794510910, stored value 3926614.153173417). With the pair retired, iUSD publishes the provider total as complete coverage with no `supplyChainGuard`.

The same review retires two Solana baselines that DefiLlama never observed: its details for apxUSD (id 354) and USDf (id 246) have no Solana key and empty Solana charts. apxUSD's $17,992,714 baseline dated 2026-10-15, quarantined since then, compares with 6,273,500.906527 apxUSD in the [registry mint](https://solscan.io/token/HAYQtfJEQ9DbDbaHEhxfGsWbSZ3ywthdsVB3PuB72DYe) at finalized slot 468944023. USDf's $163,746,470 baseline dated 2026-11-06 compares with a zero-supply [registry mint](https://solscan.io/token/9ksrtYx1vnRxr4X5YqmGxqRMRBhgsc6FfQwWjB1KZq2x) at the same slot. That both were CoinGecko gap-fill remainders is inferred. The retirements name exactly those baselines by clock and stored value (1792070050 with 17992713.995119274, and 1793946610 with 163746469.69199657); a Solana baseline with a different clock or value keeps its guard. Both assets currently publish an admitted gap-fill; if it lapses, they publish the provider remainder under ADR-8(b) instead of an unavailable or carried total. Pricing v6.80 ends both fills from 2026-11-13 23:00 UTC with [reviewed refusals](../supply-snapshot.md#coingecko-aggregate-gap-fill-limits-dec-01); apxUSD then published DefiLlama's total until 2026-12-24.

alUSD's OP Mainnet pair was quarantined from **2026-11-13 12:15:41 UTC** after DefiLlama (id 20) re-attributed its Multichain-bridged stock to Ethereum: the list's rows read Ethereum 10,491,286, OP Mainnet 0, Arbitrum 0 and Fantom 0, while the OP chart's last point (2026-11-13 00:00 UTC) still reads 3,368,204 bridged from Ethereum, and the asset total is unchanged. Pricing v6.80 adds a dated `accept-observed-collapse` review (2026-11-13 20:10 UTC) rather than a baseline retirement: with the pair deleted, the guard would re-bootstrap from the list's 3.36M OP `circulatingPrevDay`, repair it from that chart point and publish about $13.86M, adding the moved stock back. The acceptance releases the pair (baseline 3,368,516.35 observed at 1794571231, quarantined since 1794572141, held total 10,458,491.93) at the observed zero; alUSD publishes the provider total with no `supplyChainGuard`. The OP Mainnet pair stays in state at a zero baseline with its release clock, so later runs never flag it again; no Arbitrum or Fantom pair exists.

The **2026-12-04 10:45 UTC** review resolves three Ethereum pairs from finalized Ethereum block 26556172. StraitsX XUSD (quarantined since 2026-11-30 14:15:36 UTC) reads [2,147,961.181 XUSD](https://etherscan.io/token/0xc08e7e23c235073c6807c2efe7021304cb7c2815), matching the list's $2.148M Ethereum row, while BSC block 137364969 reads 34,983,843.16 XUSD; the list aggregate ($37.13M) matches the held $37.12M total. M0 $M (quarantined since 2026-12-02 03:15:39 UTC) reads hub `totalSupply()` 287,468,273.42, of which [HubPortal](https://etherscan.io/token/0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b?a=0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd) locks 177,395,442.90 for spokes; DefiLlama (id 213) reports an aggregate equal to hub supply, and its $113.9M Ethereum row nets out the Solana, Monad, Noble and Arbitrum rows. Both get dated `accept-observed-collapse` entries with a `reviewedChainUsdRange` (XUSD $1.5M–$3.5M, $M $90M–$140M) that releases the pair at the list's observed level, so the pre-move baselines ($12.14M and $248.09M) are never added back. FinChain fUSD reads 1,454,436.03 minted on Ethereum; DefiLlama (id 390) reports that less about $0.95M bridged to Avalanche and Monad, so Ethereum circulating is about $502.6K on every daily point except 2026-12-02, which counted the whole minted stock. A `retire-baseline` entry removes exactly the guard's baseline from that double count (observed at 1796194837, stored value 1454090.5752626013); the pair re-bootstraps from the list's sub-$1M prev-day and fUSD publishes the provider total with no `supplyChainGuard`.
