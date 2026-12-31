# Safety Score Review Evidence Log

> **Agent navigation** — Historical review context only, not scoring input or a second methodology authority. [Dependency rulings](#dependency-rulings) · [Exit rulings](#exit-rulings) · [Supply identity review](#supply-identity-review) · [Publication calibration and cleanup](#publication-calibration-and-cleanup). Current contracts live in [Safety Scores](../report-cards.md).

## Reading historical reviews

These records preserve review dates, scope limits and operator observations formerly embedded in the owning appendix or contract. An undated record below means the source paragraph did not record a date; relocation does not establish one. Nothing here renews a review, proves current closure or authorizes a score, supply override or destructive cleanup. Consult current admitted evidence before applying a historical disposition.

The existing wrapper allocation/local-review schemas carry scoped rationale and observations, not a free-standing historical-ruling field. Per-asset measurement summaries are capture manifests, not review-note sidecars. These records therefore stay here rather than adding fields or unrelated history to score-bearing JSON.


## XO Cash Solana authority change — 2026-12-19

The [migration](https://solscan.io/tx/49S4fx7dom8CsDBHLQ7JPKxLxcZzEB6xrWSc1fyegRiYSmDjFdn27yf6XVcHiPqa4hGStYbsGexxZex4FNbXky1P) superseded the August 16 bridge review. Its M0 Portal, extension mint and shared upgrade key were the subjects of the October 30 deployment-control finding (`rs2-025-xo-deployment-controls-20261030`) and the November 24 incident search (`inc7-xo-exodus-solana-20261124`). Neither finding applies to the new authority. The September 1 vault mix and October wrapper observations remain historical.

[Alchemy Solana Account Archive](https://solana-mainnet.g.alchemy.com) finalized `getAccountInfo` reads used base64 and exact slots. At slot 482659991, Pharos observed the mint and former vault at 10:36:50 and 10:36:52 UTC on December 19. At slot 483362580, the mint and authority reads followed at 10:36:53 and 10:36:54 UTC. The old vault returned an empty result, which cannot establish a zero balance. The executable, [ProgramData](https://explorer.solana.com/address/5SMbWyEkGDPnaJUmiE8zKtyuRYu69GjU5rV7c9ybK1UM) and upgrade account reads at 12:44:53, 12:45:24 and 12:45:40 UTC match the latter slot and block hash. The mint review records both block identities. The reads leave signing arrangements, reserve reconciliation and holder redemption unresolved.

The August claim and segregation assessment relied on the former M0 relationship. Pharos withdrew that credit and reviewed two separate disclosures on December 19 at 14:11:12 UTC. [MoonPay’s terms](https://www.moonpay.com/legal/stablecoin_terms) promise segregation for holders. The [Exodus guide](https://www.exodus.com/support/support/en/articles/12626651-getting-started-with-exodus-pay) names asset classes. Neither identifies the accounts or custody agreement securing the migrated XO claim, or gives dated weights against XO liabilities. [MoonPay’s examination portal](https://www.moonpay.com/business/transparency) restricts reports to approved counterparties. Pharos inspected only the public page. The two scoped findings record those disclosure gaps and leave the earlier custody and assurance review dates intact. Neither establishes a reserve shortfall or a failure to segregate.

Suspension excludes retained vault slices and their provenance from new scoring captures. A replay that uses an earlier accepted capture preserves the original inputs, including any former vault slice. A comparison with that slice withheld must use a separate input generation on both sides. Release verification needs independent accepted captures after the disclosure review, with no former vault or M parent.

## Execution, signing and issuer evidence — 2026-12-19

The 12:18:04 UTC accepted input identified the expiring records. The following observations came later and cannot establish what the earlier publication knew.

- **USD3.** At [Ethereum block 26664513](https://etherscan.io/block/26664513) (12:49:23 UTC), the proxy, implementation, delegated strategy and Multicall3 runtime identities matched the review. The source digest hashes the UTF-8 JSON array of Sourcify source sets in proxy, implementation and strategy order, each an array of file name and content pairs sorted by file name. Two balance overrides returned the distinct test values 37 and 71. In a read-only simulation the captured 4,763,404,026,451 raw share request reverted. With that same simulated balance, redeeming the maximum 8,934 raw shares burned exactly that amount and transferred 10,695 raw USDC units. Only this lower bound was demonstrated. The new review digest requires a fresh producer receipt.
- **BRLV.** The [token](https://basescan.org/tx/0x0491e7355b18b507890940ac6c5f6ddd80548ec6d2175c7df59dbc69a089c986) and [rewards](https://basescan.org/tx/0x3919fe6378a69982dbef2979be0b5878dd068dfa6f2675868d1a509cab7d8403) upgrades retired the BRLY collateral burn and canonical surplus check. The burner can still destroy another holder’s unblocked BRLV. The earlier 14 grants at block 72471000 covered only the token and rewards proxies. Across the token, rewards, certificate and gateway [listed by Crown](https://docs.crown-brlv.com/whitepaper.md), Pharos confirmed 26 grants at [block 72505500](https://basescan.org/block/72505500), including legacy permissions. The breakdown was nine token, five rewards, six certificate and six gateway grants.

  The [direct key](https://basescan.org/tx/0xb2cfd0ddfc667b9a2c4397d172e4189cac99f086b26dfb5e32f3713b221299dd) chooses the amount and recipient. The [certificate proxy](https://basescan.org/tx/0xd13e092482cdf90fb7be69daf5d7a2c63818d65c9f3ea00941bfdfd641ed57bd) also holds rewards `MINTER_ROLE`. Its [claim key](https://basescan.org/tx/0x32ea354c1df2afcf903e83126b7ac1df0eaf1d0bd668cedc1e8904176f843472) 0x38e473 has a dormant role on the token but can call [appendClaim](https://basescan.org/address/0x5d194c6e48be89e9a251f05126c499d0548ff9cf#code) for an existing, unrevoked NFT. The NFT owner receives the selected amount. The NFT minter `0x498c9f003911555b5af7f13e724105a431105f6e`, revoker `0x478ae70aabc396801e7d8602b46ff4afd7182afe` and freeze key `0xb81c86a7eb33746701e4fbcaea54e5e192a029d0` cannot initiate a BRLV claim through those permissions. Both claim paths use [claimRewards](https://basescan.org/address/0xf47470552fb6dcbe057e41db77909d457a9e3da8#code). The canonical domain mints directly without an amount ceiling. Remote domains request a gateway mint.

  The six December 19 execution reviews cover native powers of the token administrator, minter, burner and upgrader and the rewards administrator and upgrader. Two keys have additional paths. The rewards upgrader [also upgrades the certificate](https://basescan.org/tx/0xc64c78e32b4feffd25dd55d8c1e9719859e011e8b26a83721ebbaaccc6509ea5). The token administrator [also upgrades the gateway](https://basescan.org/tx/0x05a03f6cc2065471f9e0351a74f33f884c92a4838e4b85971ba5a225d73143a0), which retains native mint and burn permissions its current code does not exercise. The separate certificate and gateway administrators can grant upgrade rights immediately. No complete execution review extends to the additional controls. [Crown’s terms, section VI](https://dfg4lo8c2lfcn.cloudfront.net/Crown_Termos_Plataforma_PT_db61e1ba28.pdf) leave all five rechecked custody questions open. Four further questions cover the direct rewards key, certificate claim key and the two additional administrators. Closure requires address-specific custody and approval evidence.

  Base 72505500 was mined at 14:44:35 UTC with hash `0x3aa0cfdcbc5fe3f1f604627b50539019499fd12d77cd25e80aacc3b7b3e9ba07`. [Alchemy](https://base-mainnet.g.alchemy.com/v2/) reads at 14:50:00–14:52:44 UTC covered `eth_getLogs` over 32384535–72505500 in nine ranges per filter for grants, revocations, role and proxy administration, initialization and upgrades. Pinned code, EIP-1967 slots, initialization versions, `hasRole`, `getRoleAdmin`, pause, target and domain getters confirmed the active configuration. [Dwellir](https://api-base-mainnet-archive.n.dwellir.com) reads at 14:52:33–14:53:03 UTC confirmed all 26 memberships independently and supplied signer nonces. A second Alchemy read at 14:56:43 UTC matched all four Dwellir proxy runtimes. The EIP-1967 admin and beacon slots were zero. Initialization versions were 2, 1, 2 and 1 for the token, rewards, certificate and gateway respectively. Membership counts alone establish neither signer independence nor exhaustive off-chain controls.
- **XRPL.** Validated [ledger 109094898](https://livenet.xrpl.org/ledgers/109094898) (12:50:40 UTC) showed disabled master keys and no regular keys for both issuers. [EUROP's replacement signer](https://livenet.xrpl.org/transactions/1531466EE38524A0AC589A53BC99A8C82C1D29FB1317076CD80E47A706400DAF) alone can meet quorum 3. [RLUSD's replacement list](https://livenet.xrpl.org/transactions/A67B773192E3CB16F1656A9F7B8663161E8714FDFECBA20498005D0CD4E017D0) differs from the October roster at 19 of 26 addresses. Two signatures can still meet quorum 25. [Ripple's November 30 whitepaper](https://ripple.com/reports/rlusd-whitepaper.pdf) describes key storage without identifying independent controllers for the current signers.
- **KRWQ.** The [issuer snapshot](https://www.krwq.cash/api/custodian-assets) at 12:50:00.093 UTC matched 90,086.146821 USDC and 482,631.869316796940855261 frxUSD at Ethereum block 26664513 and 105,708.96 USDC at Base block 72471000. Both Ethereum custodians returned the expected KRWQ and collateral token addresses. This assets-only self-verification leaves the September 14 fallback composition and its clock unchanged. Cross-chain circulating liabilities remain unreconciled.

## Reserve, collateral and bridge reviews — 2026-12-12

**Scope.** A new holding or controller can introduce a question of its own. Count unique questions on a single accepted input and report additions separately. A date-only review that has yet to enter its admission window cannot close a gap early.

- **Lender collateral.** Nine chain and contract pairs received class reviews. Two [Pendle principal tokens](https://api-v2.pendle.finance/core/v1/markets/all) cover five positions. Five [Robinhood Chain instruments](https://docs.robinhood.com/chain/stock-tokens/) are issuer debt claims. [PRIME](https://github.com/provenance-io/hastra-eth-vault/blob/263f09f8bb00f12e6b445049e6b5290882f5170e/docs/CURATOR_INTEGRATION_BASE.md) and [USCC](https://bitwiseinvestments.com/crypto-funds/uscc) remain distinct from their underlying assets. Accepted Backing retains precedence over a class fallback.
- **Reserve evidence.** BRL1's December 2 report itemizes the holdings but gives no withdrawal horizon for the bank balance. The November cNGN report has undated signatures. Its asset breakdown cannot establish the report's publication date. The October MYRC examination and tGBP agreed-upon procedures support different assurance levels. Neither review renews another component.
- **Saturn.** Ethereum block 26613876, BNB Chain block 138906700, Monad block 130142856 and X Layer block 78306140 gave 2,229,489.677640668574638818 sUSDat in the Ethereum LockBox and the same quantity across the three remote contracts. The asynchronous comparison supports the incident investigation only. On November 25 the X Layer representation administrator [increased its delay](https://www.oklink.com/x-layer/evm/tx/0xf0548062c2c7ca1b7dfba3eee7be32d552f07817882f1f663046fe35a3def40c) to five days. The Ethereum vault's parameter controls have a separate delay.
- **Bridge controls.** The [Gnosis validator rotations](https://docs.gnosis.io/bridges/management/decisions) apply to the shared mediator serving USDT and EURS. Their resolved control history makes no claim of holder loss. [Scroll's gateway registry](https://docs.scroll.io/en/developers/scroll-contracts/) and pinned routing reads distinguish USDT from USDC. Ripio operator changes require fresh contributor checks even when the token contract is unchanged. A current peer or verifier configuration cannot establish historical exclusion from the [Kelp exposure](https://layerzero.network/blog/layerzero-labs-kelpdao-incident-report).
- **Supply.** USDai's inventory now includes Ink and X Layer. Their proxies and the [independent Solana burn](https://solscan.io/tx/2UmK52qSEqCxa7aJXatJBwcw6J5SaaTHAuBY2cuNBXrEG5Qfqs1Qyo8J2cyi9VKBkjhzbZa4JCx38MGqtVrENwdD) support the reviewed roster. A new complete observation is required for route weights. The three economic attribution probes (`worker/src/lib/safety-score-v9/supply-attribution-contract.ts`) retain unresolved coverage, timing and settlement evidence under [#2328](https://github.com/TokenBrice/pharos-watch/issues/2328).

## Initia iUSD USDC.inj Wrapper Review — 2026-11-29

[#2392](https://github.com/TokenBrice/pharos-watch/issues/2392) applies D11, D21 and D5. At [Initia height 24024871](https://rpc.initia.xyz/block?height=24024871), hash `74ECAED1E6C4CEC576DFC66C21A8A99FFFE85637063144F1039EBC6F808C03FB` at `2026-11-28T22:13:28.037561247Z`, the vault held 1,671,035.379486 USDC.inj against equal iUSD bank supply and zero AUSD0. Two exact-height key reads at [height 23989077](https://rpc.initia.xyz/block?height=23989077) exhausted the registered vault table: USDC.inj and legacy AUSD0. The length and both keys also matched at height 24024871. The pinned denom trace ties Initia transfer/channel-113 to Circle's native USDC on Injective transfer/channel-488.

At [Injective height 193762443](https://sentry.tm.injective.network/block?height=193762443), hash `70A649393A5ACB4DD7696BEF3E8C152C8F10BA56708C0487D09B3656B91D3ABC` at `2026-11-28T22:13:31.622212307Z`, escrow `inj1geedm0nnkp49cjl6guwvv3lmmfvsx2fwrgud6q` held 2,403,220.727362 USDC. The Initia voucher supply was 2,403,218.666898. The 2.060464 USDC residual spans a 3.58-second clock skew and its cause remains unverified. The Initia transfer module is `init1yl6hdjhmkf37639730gffanpzndzdpmhqfk6up`. D21 keeps the lane global and third-party with unknown incident state. The local October root-claim incident remains active in both replays. The issuer FAQ still covers the legacy withdrawal path, and callable redemption on the funded path remains unverified.

The two frozen captures at clocks `1795904241` and `1795911444` both replayed with zero quarantines. iUSD remained provisional D and rated. Its score moved from 40 to 41, Backing from 54.5 to 54.852, and the nonbinding parent limit from 74 to 84. Control stayed 25 and Exit stayed unavailable. The reviewed reserve-liquidity gap replaced missing composition. The selected IBC route and same-notional exit gaps remain open. No other score, grade, status or pillar score moved. Removing iUSD's legacy LayerZero route changed shared-exposure diagnostics on other assets. This is single-asset curation under Safety Score v10.59. Pricing v7.4 owns the live price-parent switch.

## YLDS v10.53 Filing Budget And Oracleless Ruling — 2026-11-23

### Reserve composition — v10.53 periodic-filing budget supersedes 2026-11-20 Form 10-Q caveat

[#1685](https://github.com/TokenBrice/pharos-watch/issues/1685): The `2026-11-20` caveat below ("an unaudited interim filing must not sit in that list") is superseded by Safety Score methodology **v10.53** (owner-approved `2026-11-23`). Under v10.53, `reserveReview.compositionFiling` admits a verified whole-book composition sourced from an SEC Form `10-Q` or `10-K` for **135 days flat** (`regulatorPeriodicFilingCompositionMaxAgeSec = 11,664,000 s`) on the curated `static-validated` path with no independent-assurance credit once its `filedAt` UTC day has elapsed, bypassing `report-date-mismatch` only against an older valid report in `proofOfReserves.latestReport` (`reportPeriodEnd < compositionAsOf`). `ylds-figure`'s reserves sidecar is re-authored from Figure Certificate Company's unaudited, management-certified Q3 2026 Form 10-Q ([accession 0001628280-26-073949](https://www.sec.gov/Archives/edgar/data/1974395/000162828026073949/fcc-20260930.htm), period end `2026-09-30`, filed `2026-11-16`), while KPMG LLP's FY2025 Form 10-K audit (`2025-12-31`, published `2026-03-20`) stays unchanged in `proofOfReserves.latestReport` as the latest independent assurance; the stale cause-C gap row `uw-ylds-figure-613bb67244a3248c` is retired. On the named-report path, an admissible Form `10-K` `compositionFiling` on a verified review matching `proofOfReserves.latestReport.periodEnd` also receives `max(120 d, 135 d) = 135 d`; unaudited `10-Q` filings never enter the named-report path.

### Oracle profile — 2026-11-23 owner oracleless ruling supersedes 2026-10-25 unresolved note

The `2026-10-25` NAV Pricing Review note below ("YLDS remains unresolved") is superseded by the `2026-11-23` owner ruling admitting `ylds-figure` as `oracleRisk.tier: "oracleless"` (`role: "coin-price-feed"`, `branchModel: "single-path"`, `branchApplicability.disposition: "top-level-only"`, confidence `verified`) and retiring `rs-051-ylds-figure-oracle-20261029`. Primary evidence (SEC Form 497 prospectus dated `2026-04-24`, Q3 2026 Form 10-Q, `ylds.com`, pinned Provenance `uylds.fcc` marker at height `34866850`, and Stellar issuer account `GAC7MOPTQLQUM3KC24AW4GHS3RLF72LPEZO54AH7EZ6TSMGRB5SOAVH3`) confirms that YLDS certificates are issued and surrendered at a fixed `$0.01` face amount (`100` certificates = `$1.00`) with monthly SOFR-minus-35bps reinvestment in additional certificates, governed by a top-level issuer face-amount mint/redemption authority with no borrower liquidation branches and no price feed or pricing contract. `shared/data/stablecoins/coins/ylds-figure.json` retains `flags.navToken: true` and `yieldConfig.yieldType: "nav-appreciation"` unchanged for now (the oracle compiler reads `navToken` only when no `oracleRisk` profile is authored; reconciling those base-coin display/yield flags remains a separate follow-up).

## OUSG Independent Assurance Engagement Check — 2026-11-22

[#1302](https://github.com/TokenBrice/pharos-watch/issues/1302): Checked Ondo's public OUSG proof-of-reserve and legal-documentation surfaces on `2026-11-22T15:43Z` to determine whether an offline independent-assurance compiler profile for `ousg-ondo-finance` can be authored for BPM LLP's annual private-fund audit.

- The proof-of-reserve Google Drive folder (`https://drive.google.com/drive/folders/1Ti8IzoXTibM3B2RWxystT38ISrPH-rRP?usp=sharing`) returned HTTP `302` redirecting to Google Sign-In (`accounts.google.com/ServiceLogin`), confirming it is login-gated.
- `https://app.ondo.finance/legal-documentation/us` (HTTP `307` -> `?month=2026-11`, HTTP `200`) published 14 daily November 2026 NAV Consulting administrator report triplets through `2026-11-20` (`Trial Balance`, `Statement of Assets and Liabilities`, and `Account Statement`), all explicitly marked `(Unaudited)`, with `Statement of Assets and Liabilities` and `Account Statement` signed on behalf of Ondo I GP LLC; zero BPM LLP audit or engagement documents appear on the public surface.
- Ondo's official Trust and Transparency documentation (`https://docs.ondo.finance/qualified-access-products/ousg/trust-and-transparency.md`, HTTP `200`) states that Qualified Access Funds are audited annually, with results provided to investors (Ondo I LP is a Reg D Rule 506(c) / Section 3(c)(7) private fund).

Because no public exact-fund BPM LLP engagement report or audit PDF is accessible without investor login, `ousg-ondo-finance` remains outside `scripts/lib/independent-assurance-profiles/registry.ts` (preserving its existing `proofOfReserves.attestorTier: "regional"` metadata from `#2191`). This observation does not grant independent-assurance credit or alter scoring inputs.

## Issue #1683 Follow-up — 2026-11-22

[#1683](https://github.com/TokenBrice/pharos-watch/issues/1683): Reconciled the accepted supply partition for `nopal-nest`, pinned reciprocal CCIP pairing for `apyusd-apyx` on Monad, and audited three-witness closure for `syrupusdg-maple` on Arbitrum from accepted production capture `report-cards:v9:v1:1bba5662560d11bf6294e69557f793f661061d53c5010002f830e27ea0cf09a0` (`clockSec: 1795357031`, `2026-11-22T15:37:11Z`) and fresh `2026-11-22` pinned RPC reads. This follow-up preserves every historical record and fail-closed blocker in the `2026-11-20` section below.

### nOPAL — accepted supply partition reconciled across all 10 rows

The `2026-11-20` API-auth blocker is resolved using the accepted `2026-11-22` production capture (`$113,177,065.26` total across 10 routes, `0` provider-row exclusions, `unknownRouteSupplyShare: 0`, `unmatchedRowIdentities: []`, `unreviewedRouteSupplyShare: 0.0035428681337543013` / `$400,971.42`):

- Reviewed native routes: `ethereum` (`$37,381,477.65`, `33.03%`), `bsc` (`$25,639,931.29`, `22.65%`), `plume` (`$17,117,919.88`, `15.12%`), `plasma` (`$0.00`, `0%`).
- Reviewed controlled routes: `solana` (`$27,433,185.06`, `24.24%`, `bounded-unknown`, sole binding driver of `selected-bridge-route-unresolved` and blocking subthreshold relaxation because the unresolved cohort is `24.59% >= 10%`), `avalanche` (`$5,203,553.19`, `4.60%`, compiled `status: "known"`, `incidentState: "none"`), `worldchain` (`$26.77`, `0.000024%`, compiled `status: "known"`, `incidentState: "none"`).
- Exact sole contributors to `unreviewedRouteSupplyShare` (`nonmaterial-bridge-supply-unmatched`): `arc` (`$394,401.16`, `0.34848%`), `robinhood` (`$6,563.74`, `0.00580%`), and `monad` (`$6.52`, `0.0000058%`).

Pinned `2026-11-22` reads across all five non-native EVM deployments (`avalanche@101082907`, `worldchain@38012816`, `arc@32587360`, `robinhood@120733839`, `monad@124473582`) confirmed the shared hybrid `NestShareOFT` plus local `NestVault` plus `RolesAuthority` plus `TimelockController 0x34e8bb9e0fa50d63bfca1d8e83ddba0d9fd5c062` (`172800s` delay) stack, including live owner migration from `0x8faacdc65de5d78975df4f9dc4b6548979ceb23a` to `0x34e8bb9e0fa50d63bfca1d8e83ddba0d9fd5c062` on Avalanche and World Chain (noting that their `2026-10-11` negative-incident reviews predate that migration). Structured controls `nopal-monad-oft-owner` and `nopal-robinhood-oft-owner` are now authored in `shared/data/stablecoins/domains/risk-review/nopal-nest.json`, while `arc`, `monad`, and `robinhood` stay `reviewDisposition: "unresolved"` fail-closed pending native-versus-representation partition, complete `RolesAuthority`/`TimelockController` holder reach, Monad source verification, and incident closure; `solana` stays fail-closed pending non-EVM descriptor tooling and witnesses.

### apyUSD — Monad CCIP pairing pinned; residual conserved fail-closed

At synchronized `2026-11-22` pins (`ethereum@26471685`, `base@60862782`, `bsc@135106708`, `monad@124475220`, `solana@472598665`), Ethereum `LockReleaseTokenPool 1.6.1` (`0x0f1bac2ea0311130da778c1ca287204338739f73`) and Monad `BurnMintTokenPool 1.6.1` (`0xd404a80641ba5490db15e0863d46fdd61f0b4cf7`, token `0xfd957d7e27d239da5455b82303b2f618f73a9c49`) are reciprocally paired and Monad `totalSupply` (`286,435.525285382615833952 apyUSD`) reconciles `99.9996%` of the prior `286,436.663261988704869122 apyUSD` unattributed escrow residual. Monad is registered in `coins/apyusd-apyx.json`, `shared/lib/onchain-supply-probe.ts`, and `domains/risk-review/apyusd-apyx.json`, while `escrowResidual` stays active fail-closed for the remaining `1.137976606089035170 apyUSD` pool excess.

### syrupUSDG — Arbitrum issuer-surface witness authored; lane screening blocked by ABI vocabulary

On `syrupusdg-maple`, `arbitrum:0xe1b0dc5a21b10f1634fbfbe9976fba2ee2e1c762` (`49.77%` supply) is the sole binding unresolved route (`ethereum` and `robinhood` already resolve `incidentState: "none"` downstream). Witness 1 (`provider-chainlink-ccip-rmn-set-20261029`) is current and Witness 2 (`issuer-surface-syrupusdg-maple-20261122`) is now authored, while Witness 3 remains fail-closed because `BurnMintERC20`, `BurnMintTokenPool 2.0.0`, and cross-chain `LockReleaseTokenPool 1.6.1` emit admin events outside the frozen `LANE_ADMIN_EVENT_TOPICS` vocabulary (`abi-not-covered`) and cross-chain screening also requires an admitted Ethereum certificate.

## YLDS September 30, 2026 Form 10-Q Observation — 2026-11-20

[#1685](https://github.com/TokenBrice/pharos-watch/issues/1685): Figure Certificate Company's Form 10-Q for the quarter ended September 30, 2026 is retained here as a supplemental historical observation, outside `ylds-figure`'s audited reserve-review source list. The v9 named-report admission merges every `reserveReview.sources` entry into Backing evidence stamped with the audited period end (2025-12-31) and publication date (2026-03-20), and a source-label caveat never reaches that compiled evidence, so an unaudited interim filing must not sit in that list. This observation renews neither the KPMG-audited December 31, 2025 composition nor its clock.

EDGAR's record resolves the certification/filing date discrepancy: the Section 906 certifications are dated November 13, 2026 ("as filed with the Securities and Exchange Commission on November 13, 2026"), EDGAR accepted the submission at `2026-11-13T22:57:11Z` — after the 17:30 ET cutoff on a Friday — and the official filing date of accession [0001628280-26-073949](https://www.sec.gov/Archives/edgar/data/1974395/000162828026073949/) is November 16, 2026.

The unaudited schedules report: Schedule I (Rule 12-21) nine U.S. Treasury bills maturing 10/22/2026 through 12/24/2026 totalling $452.170 million plus UMB Bank N.A. repurchase agreements of $59.315 million maturing 10/1/2026 (collateralized by U.S. Treasury securities), for $511.485 million of investments; Schedule V (Rule 12-27) $512.745 million of qualified assets with UMB $511.491 million, Flagstar Bank $0.700 million and Lead Bank $0.554 million; certificate reserve liability of $505.013 million. ([September 10-Q](https://www.sec.gov/Archives/edgar/data/1974395/000162828026073949/fcc-20260930.htm), observed 2026-11-20.) These historical values are not current holdings, current token supply, independent financial assurance, or issuer redemption capacity.

## Escrow and Unmatched-Supply Rows — 2026-11-20

Issue [#1683](https://github.com/TokenBrice/pharos-watch/issues/1683), escrow/unmatched-supply slice: the sUSDe OFT-escrow label, the reUSD Tempo row, the sUSN escrow row and nOPAL's nonmaterial unmatched supply. The accepted publication at `asOfSec: 1795137489` (methodology `10.46`, `current`) rates all four assets (`susde-ethena` 52/C-, `susn-noon` 54/C-, `reusd-re-protocol` 55/C, `nopal-nest` 47/D). Treatment here follows published reason codes, not inference from absent display fields: the public compact-grades sample (`public/datasets/scores-latest/2026-11-07.json`, v10.43) records the bridge-supply reasons below. The reason registry treats `nonmaterial-bridge-supply-unmatched` as diagnostic. `partialEvidence` is null on all four rows, so an absent compact reason is read as no compact claim, never as proof that no deduction applies. No join below was authorable; no classification, warning or review changes. All pins are keyless public reads; no incident clearance is claimed anywhere in this section. Requests (method, selector and block tag) and re-verification `observedAt` values are recorded inline per read below, but no separate verbatim request/response record was retained: response words appear only as elided excerpts (`0x…`), and the Aptos metadata reads and the TON response are summarized, not quoted. Reproduction below is therefore method-level against the pinned blocks plus the `2026-11-20` re-reads — the original session's wall-clock collection timestamps were also not retained — not a byte-for-byte audit from this record. The factual corrections in this section are pinned by checks in `worker/src/lib/__tests__/safety-score-v9-extension-supply.test.ts`, which pin that sample's four rows as an inline fixture transcribed from git blob `43ad3e6ba05463ba63c3cc3de37d0c6857f835c0` (the public generator prunes snapshots after 90 days, so the checks never read the prunable file) for their historical reason-code treatment.

The review applied all required checks together. A diagnostic alone cannot resolve a blocked attribution.

| Asset | Evidence | Disposition |
| --- | --- | --- |
| reUSD | Compact bridge-supply reason | `nonmaterial-bridge-supply-unmatched` |
| sUSN | Compact bridge-supply reason | `nonmaterial-bridge-supply-unmatched` |
| nOPAL | Compact bridge-supply reason | `nonmaterial-bridge-supply-unmatched` |
| sUSDe | Compact bridge-supply reason | none |
| sUSDe | Aptos escrow binding | unproven |
| sUSDe | Aptos attribution | blocked |
| sUSDe | Tempo peer | one-way |
| sUSN | Escrow proof per added leg | required |
| sUSN | Pending messages and cross-read timing | required |
| nOPAL | Accepted generation and supply partition | required |
| nOPAL | Positive shares after provider exclusions | reconcile all |
| nOPAL | Join diagnostics | explanatory only |
| nOPAL | Subthreshold residual in `unmatchedRowIdentities` and `unprovenRouteJoins` | absent from both |

### sUSDe — escrow identity and legs pinned; missing configuration, not readers

Ethereum block `26453125` (`2026-11-20T01:49:59Z`, hash `0x6da1ef800fba64a39cd9ff620fc1d477b5e394f20fa5b613582964a9826ea50b`): `eth_call` `balanceOf(0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2)` (selector `0x70a08231`) and `totalSupply()` (`0x18160ddd`) on sUSDe `0x9d39a5de30e57443bff2a8307a4256c8797a3497`, block tag `0x193a485`, read via `ethereum-rpc.publicnode.com` and re-verified via `eth.blockscout.com/api/eth-rpc`, return raw `0x…835e03df182c54445c2000` and `0x…30076dafade9fa7f87c0895` — the LayerZero OFT Adapter escrows `158,813,256.234786` sUSDe against canonical `totalSupply` `929,016,308.176283` (`17.0948%` — the escrow stock; the unattributed row is this stock net of the probed representations). Both calls reproduce byte-identically on re-read (`observedAt` `2026-11-20T02:30:16Z`). Unprobed legs pinned:

- Tempo: [Ethena's registry](https://docs.ethena.fi/technical-design/key-addresses.md) lists sUSDe `0x20c000000000000000000000bd95bfb69fbe6ce3` with OFT `0x100c123770be9015321a9fcfa4ae3e77dcb2cf1a`. At Tempo block `49878388` (`2026-11-20T02:13:22Z`, hash `0xf4944a268ec122d553e59cbd475ec0433413755603af4c2807925969fd80010c`, block tag `0x2f91574`, `https://rpc.tempo.xyz`), `eth_call` `peers(30101)` on the OFT (selector `0xbb0b6a53`, eid `0x7595`) returns raw `0x…211cc4dd073734da055fbf44a2b4667d5e5fe5d2` — the Ethereum adapter, a one-way peer naming (see the blocker below) — and `totalSupply()` (`0x18160ddd`) on the Tempo token returns raw `0x…0059aaee`, stock `5.876462` sUSDe (dust). Both reproduce on re-read (`observedAt` `2026-11-20T02:32:00Z`).
- Aptos FA `0xb30a694a344edee467d9f82330bbe7c3b89f440a1ecd2da1f3bca266560fce69`: `GET fullnode.mainnet.aptoslabs.com/v1/accounts/<FA>/resource/0x1::fungible_asset::ConcurrentSupply?ledger_version=8132927267` (that version's timestamp `2026-11-20T01:49:45Z`, `transactions/by_version`) returns `{"current":{"value":"355069179929"}}` raw (`355,069.179929` sUSDe; companion metadata resource reads return `Staked USDe`/`sUSDe`, 6 decimals). Reproduced on re-read (`observedAt` `2026-11-20T02:32:14Z`).
- TON jetton `EQDQ5UUyPHrLcQJlPAczd_fjxn8SLrlNQwolBznxCdSlfQwr` (tsUSDe): `GET tonapi.io/v2/jettons/<address>` (2026-11-20; verbatim response not retained) recorded `total_supply` `1104730674830` raw (`1,104,730.674830` at the registry's 6 decimals), `mintable: true`, admin wallet `0:1f6277c3ca382dc81b90c8a29d4656d6416b79680ba1188bc64027e434f27bfc`; a re-read (`observedAt` `2026-11-20T02:32:15Z`) returned the same `total_supply` and `mintable`. tonapi is a current-state indexer with no historic read, so this stock is a dated observation that cannot be re-read at the original session's masterchain anchor (seqno `106561304`, root hash `jtYF+BgpCnoO4may90A/0AxEr2dH4ydxn3e0IG0Ua/0=`, `toncenter.com/api/v2/getMasterchainInfo`, now advanced past it); treat the exact figure as unverified beyond the recorded fields, not a pinned state read.

Blocker, precisely scoped: readers exist — the probe's `aptos` family (pinned-ledger `ConcurrentSupply` reads, already configured for other assets) and `tempo` EVM legs (reUSD, BUIDL), plus the economic-supply observer's `move-fa-supply` and `ton-jetton-supply` readers — but proof precedes configuration on both unprobed legs, and neither is configuration-ready. The Tempo `peers(30101)` read is one-way: LayerZero pairs OFTs with per-side `setPeer` configuration ([OFT reference](https://docs.layerzero.network/v2/concepts/technical-reference/oft-reference)), so the Tempo OFT naming the Ethereum adapter establishes neither reciprocal pairing nor exclusive minting from the adapter escrow — a join subtracting the Tempo stock on this read alone could understate the Ethereum escrow residual, so Tempo attribution stays blocked until a pinned lock-and-mint witness (a Tempo-leg mint matched by a matching escrow lock at the adapter) or a reciprocal Ethereum-side peer read plus mint-authority evidence for the Tempo token. Aptos likewise: the pinned reads establish token identity and supply only, the route review leaves the messaging configuration unverified, and no pinned peer or transfer proves the Aptos FA draws on the Ethereum adapter escrow — if the Aptos stock draws on a different lockbox, a join subtracting it would understate the Ethereum residual by 355,069.179929 sUSDe at the recorded pin, so attribution requires a pinned peer setting or a bridging transfer that proves the escrow binding. The probe alone has no TON family, and TON likewise needs proof before subtraction: the [STON.fi Ethena staking page](https://ethena.ston.fi/) documents users receiving tsUSDe by staking USDe locally on TON, so the jetton total is not proven to be a liability of the Ethereum sUSDe adapter escrow. TON attribution stays blocked until the exact escrow-backed tsUSDe liability is proven (an issuer attestation of the backing split); a join subtracting the whole jetton supply would understate the Ethereum escrow residual. Configuration work carries runtime ingestion and deploy observation if the supply plan changes. The residual stays fail-closed under `sUSDe unattributed OFT escrow`; the gross `17.0948%` escrow share does not establish the residual's materiality, which only the configured join can measure.

### reUSD — registry evidence retained; one combined Tempo row, not two

The risk-review registry already records both Tempo lanes: the legacy CCIP pool `0x258feb106e6d9ba23d61a1ec0f59fade3aaba89e` with its pool→token mapping and Unauthorized mint simulations, pinned `ISSUER_ROLE` `hasRole` evidence (holders `0x2ba8aa49603958b78eb23968039417cd1552ab86` and `0xbb631b504d3d30ee89948afb97b74c1c7eedfeb0`), and separate collateral-funded mint receipts for both tokens (Tempo blocks `12663353`/`12909869`) proving additive native stock, not one token escrowed for the other. This slice adds freshness pins only: Tempo block `49875692` (`2026-11-20T01:49:13Z`, hash `0x0b75d0665f13a7e229d2299680bb524cacf626a201b7b9e2f295628d9ac63173`, block tag `0x2f90aec`, `https://rpc.tempo.xyz`), `eth_call` `paused()` (`0x5c975abb`) and `totalSupply()` (`0x18160ddd`) on both tokens return paused `true` (raw `0x…01`) for both — legacy `0x20c000000000000000000000e09a4cfec804f102` raw `0x…00decc573` (`233.620851`), issuer-listed `0x20c000000000000000000000383a23bacb546ab9` raw `0x…00dee8cfe` (`233.737470`). All four calls reproduce on re-read (`observedAt` `2026-11-20T02:32:01Z`). Paused state proves no mint authorization and is not incident screening.

Two blockers keep the row fail-closed. Control: both Tempo lanes remain `reviewDisposition: unresolved` — the ISSUER_ROLE holder implementations are source-unverified, the legacy pool lacks mint authorization, and native-versus-bridge issuance and upstream callers stay unresolved, so no reviewed control binds either lane. Aggregate join: the producer sums both token balances into one Tempo chain row (`chainCirculating` accumulates by chain label), and a two-route chain with no reviewed-native or chain-partition split becomes a single chain-level `unmatched` row — so two token reads correspond to one unmatched row, not two, and per-token attribution needs lane control resolution with a chain partition review, or producer-side per-token rows. The chain-aggregate collapse is pinned by a check in `worker/src/lib/__tests__/safety-score-v9-extension-supply.test.ts`.

### sUSN — self-escrow pinned; residual unexplained pending cross-rail reconciliation

Ethereum block `26453130` (`2026-11-20T01:50:59Z`, hash `0x230a1870c9d9b0adb657e6386662cea8389487857f7dba315db2e7377e179455`): `eth_call` `balanceOf(self)` (selector `0x70a08231`) and `totalSupply()` (`0x18160ddd`) on the sUSN token contract `0xe24a3dc889621612422a64e6388927901608b91d`, block tag `0x193a48a`, read via `ethereum-rpc.publicnode.com` and re-verified via `eth.blockscout.com/api/eth-rpc`, return raw `0x…07e807c7cc8f1f450af868` and `0x…178a40e84387e6e0a61fe4` — the contract self-escrows `9,558,213.285576` sUSN against `totalSupply` `28,458,177.753763` (`33.5869%` of stock escrowed); both calls reproduce byte-identically on re-read (`observedAt` `2026-11-20T02:30:16Z`).

The probe subtracts all eight probed legs — including the deprecated Sophon and TAC representations (roster leg count pinned by a check in `worker/src/lib/__tests__/safety-score-v9-extension-supply.test.ts`) — from this escrow (`unattributed = escrow − Σ representations`), and burning a deprecated representation without an escrow release would increase the residual, not clear it. But the legs are separately observed reads, not atomic companions of the Ethereum pin: a return burn committed after the Ethereum pin lowers a later leg observation and inflates the residual even once the matching release has settled. The residual is therefore unexplained rather than a proven stock; its candidate explanations are an unprobed destination, pending-message accounting, or this cross-read timing skew. [Noon's registry](https://docs.noon.capital/6.-resources/contracts-and-oracles.md) routes sUSN over both Hyperlane and LayerZero (Sui is a LayerZero leg; ZKsync runs both) and lists live BSC, Solana and Sui deployments outside the probe roster (Sophon/TAC routes closed 2026-10-01) — candidate unprobed legs. Hyperlane lock-mint custody pools destinations in one balance, so no on-chain per-destination split exists there. The custody split between the two rails is unverified: the registry names no escrow address for either rail, and the [reconciliation record](https://forum.noon.capital/t/bridge-reconciliation-mechanism-process-overview-and-recovery-log/107) states only the lock-mint invariant (`lockedSupply == mintedSupplyAcrossDestinations`) without lock addresses — if both rails lock into the Ethereum self-balance the probe reads, reconciling them as separate pools would misallocate the residual. Blocker: reconciliation of the residual across both rails — verified source or pinned transfers establishing each rail's lock address, an issuer attestation splitting the escrow by destination and rail, or roster/reader extension covering the live legs on both. Before extending the roster, verify that each representation draws on the escrow being debited. Subtracting a representation backed by another lockbox would understate the residual. Also reconcile pending messages and read times against the pins. The row remains unmatched.

### nOPAL — unmatched contributor rows unnamed; no narrowing by review disposition

The authenticated report read needed to name the exact rows carrying `nonmaterial-bridge-supply-unmatched` failed (API key unauthorized); today's compact grades publish no per-row diagnostics. The reason aggregates unknown-route share (unmatched rows from census residuals on reviewed chains, ambiguous multi-route chains, chains with no mapped route, uncanonicalized labels) plus unreviewed-route share, so it can arise from a failed join on a reviewed route or an unmapped supply bucket, not only from the three unresolved lanes (`arc`, `monad`, `robinhood`). Several rows — or one uncanonicalized pool — can contribute at once, so the target is every contributing row, not one: `unmatched` rows carry the unknown-route share and `selected-unresolved` rows the unreviewed-route share. `unmatchedRowIdentities` names the raw chain labels behind `unmatched` rows (uncanonicalized ones included) but is not the complete contributor list: a canonical chain whose single route is unresolved is omitted from it and contributes only through `unreviewedRouteSupplyShare`, and a subthreshold census residual on a chain whose single route is reviewed appears in neither diagnostic list — the subthreshold relaxation forgives its accepted-bounded row — while its share still contributes to the reason alongside a failed join; the typed join-failure causes name the failing joins. Each contributing row then needs its own evidence-gap determination. Restricting the search to those lanes could send investigators to the wrong chains. [Nest's directory](https://docs.nest.credit/developers/smart-contracts) and vault API confirm the nOPAL contract identities on its lanes (Arc appears as a spoke chain), but identity is not row identification. Use the accepted generation’s supply partition to identify every contributing row and bucket. Reconcile all positive shares after admitted provider exclusions. Diagnostics explain individual joins. Determine the gap for each row and seek issuer disclosure only for rows on an issuer-disclosed lane.

## LayerZero Lane Unlock: thBILL — 2026-11-15

[#1778](https://github.com/TokenBrice/pharos-watch/issues/1778) Q4, owner rulings of November 15: the KelpDAO LayerZero Labs DVN exposure runs 2026-03-06 to 2026-05-20, and each lane needs three pinned in-window reads showing it never relied on that verifier alone. v10.45 adds review `provider-layerzero-dvn-set-20261115`, the authority for full hashes, DVN addresses and sources. It also adds `issuer-surface-thbill-theo-20261115`, `providerKeys`, and inventory lanes for OFT `0xfdd22ce6…5a5a`. Reads were taken on 03-06, 04-12 and 05-19:

| Lane | Receive library | Blocks | Required DVNs (LZ = LayerZero Labs, DT = Deutsche Telekom) |
| --- | --- | --- | --- |
| Arbitrum | `0x7b9e…05e6` | 438930513, 451709445, 464452654 | P2P+DT+Canary ×5; Plasma LZ+Stargate+Twinstake; Monad Horizen+Twinstake+Canary; Stable Horizen+LZ+Twinstake |
| Base | `0xc70a…4baf` | 43004526, 44602926, 46201326 | Same four sets |
| HyperEVM | `0x7cac…4a91` | 29019758, 32269573, 35519237 | Same, except Plasma: Twinstake+LZ |
| Stable | `0x15e5…51b3` | 15726564, 20287883, 24838802 | Horizen+Twinstake+LZ ×7; Monad Canary+Horizen+Twinstake |

Libraries are app-set with no timeout and no optional DVNs. No path is LayerZero Labs alone, and nothing changed between reads; the Ethereum lockbox adapter showed the same. Under the owner's November 15 ruling, UTY stays uncovered: its Base lockbox `0xc6fe7c50…d3f1` required only LayerZero Labs for Katana messages from Base block 43276068 (03-12) through 44883573 (04-18).

Replay: the accepted 14:16Z, 15:17Z and 16:17Z captures reproduce at their production commits, and no card moves against main (0 of 384). A what-if adding the four descriptors and local screener certificates to the 16:17Z capture closes all four lanes, with no score, grade or status change. thBILL Control evidence moves from C and U to U, and local gaps fall from 26 to 17.

## AUSD Initia/LayerZero Route, Provisional Screening — 2026-11-15

Issue [#1778](https://github.com/TokenBrice/pharos-watch/issues/1778) Q9: the owner ruled on November 15 to screen this route now. The screening stays provisional until Initia publishes its full post-mortem, which its [November 2 update](https://x.com/initia/status/2117120741011530044) promised that week and which was still unpublished on November 15. Re-review when it is published or by **2026-12-01**, whichever comes first.

`ausd-agora` has no Initia deployment. Its exposure is the third-party AUSD0 LayerZero mesh. At Ethereum blocks 26256090 and 26420000, the lock/release adapter `0x38b8b7ca28e672018a299b20565aca8cf200c844` (token AUSD, `approvalRequired()` true) peers with the Initia AUSD0 OApp (eid 30326) and the Plasma AUSD0 adapter (eid 30383). At Plasma block 37800000, the Plasma adapter's Ethereum peer is that lockbox, and it has no Initia peer. Agora's own MintBurnOFTAdapter `0x9cab7ede13dc56652e44d2404e969c212f22689b` peers with neither chain, which matches [Agora's October 23 statement](https://x.com/withAUSD/status/2113681155585368432) that the affected product is not Agora's.

[Initia's statement](https://x.com/initia/status/2113915002008612945) does not say how the bridged AUSD0 arose, but pinned reads show it. They used the [Polkachu LCD](https://initia-api.polkachu.com) with explicit `x-cosmos-block-height`; the official RPC returned HTTP 502 on November 15, so no header was independently matched. Initia AUSD0 supply fell from 1,689,663.715709 at height 23364883 to 289,663.715709 at 23364884 (`2026-10-23T15:00:48Z`), then to 89,663.715709 by 23365100. Throughout, the iUSD vault alone held 1,689,661.157541 AUSD0, so the burned AUSD0 was never in recorded supply. At Ethereum block 26256091 (`2026-10-23T15:01:59Z`), the lockbox released 1,400,000 AUSD on an `OFTReceived` from eid 30326, leaving 576,141.044594 of 1,976,141.044594. The second, 200,000 AUSD0 send produced no Ethereum release.

Restoration took two transfers of 1 and 1,399,999 AUSD (blocks 26323117 and 26323124, `2026-11-01T23:11:59Z`), which returned the lockbox to exactly 1,976,141.044594. The finalize events at Initia height 23365926 carry the restart's module publication and sudo transfers from the attacker address. AUSD0 supply there is back to 1,689,663.715709, and block 23365927 follows at `2026-11-02T02:01:21Z`. At block 26420000 the lockbox held 1,989,306.529966 AUSD, against 1,641,451.089064 Initia AUSD0 at halt height 23680323 and 1.5 Plasma AUSD0. The lockbox's five other peers were not read.

Recorded: incident `ausd-agora-ausd0-initia-2026-10-23-lockbox-release`, scoped to the Plasma AUSD0 control `bridge-meta:ausd-agora:69930efef776c860abe9` only, as a `supply-integrity-failure` with status `mitigated` and remediation `in-progress`. It does not touch Agora's mint, upgrade or Ethereum adapter controls, and asserts no holder loss or exposure share.

The November compromise adds no record. [Initia's November 10 statement](https://x.com/initia/status/2120195620442910943) names rollup escrow unlocks and withdrawals of TIA, USDC.inj and Noble USDC. Between Ethereum blocks 26373600 and 26383500, the lockbox emitted only one 250.014372 AUSD `OFTSent` and no `OFTReceived`, and at the halt height the iUSD vault equals iUSD supply. The L1 has been halted since `2026-11-10T06:18Z`. The `iusd-initia` root-claim row is unchanged: its Q7 revisit stays an owner decision, and these reads show its vault was not drained.

The candidate `72020a6bea` was replayed against `f67915a3b9` on the accepted captures at clocks 1794752199 and 1794741432, with their embedded registries. Each diff has 9 entries, with no grade or status change and no undeclared mover. The only card change is `ausd-agora`'s non-binding Plasma bridged-token mint component, from 90 to 55. The card stays 76 B+ with Control 80, because Plasma AUSD0 is about 8.4e-9 of supply. All other assets drift only in identity digests. This is evidence curation under v10.44, not a methodology change; production acceptance remains separate.

Follow-up: the Plasma route's registry note credits Agora's adapter with its Ethereum side, but the Ethereum peer is the third-party lockbox (owner `0x03d5c290ec2c42245e6ab21418630c9e3d3fff37`).

## Withdrawn Backing Gaps, Refutation Review — 2026-11-10

The ten withdrawn cause-C records from issue #1922 were researched again, with an adversarial pass for each of the five claim groups. None is reinstated as researched non-disclosure. The reviewed ledger records two promotions and three deferrals, with no facts booked closed before a genuine production replay. This is evidence curation under v10.43; policy and methodology are unchanged.

At Initia height **23680323**, hash `AFD8D107D545059342A7EB5F32325380AA439CF3BFF7DB429D76B250A234541C`, `2026-11-10T06:18:40.643481570Z`, the complete registered collateral table contains only AUSD0. [Pinned public LCD reads](https://initia-api.polkachu.com) return 1,641,448.540907 AUSD0 in the exact iUSD vault, equal to bank and metadata iUSD supply; every state response acknowledges the requested height. The [official RPC header](https://rpc.initia.xyz/block?height=23680323) independently matches. The new direct-vault composition links to Agora AUSD, retaining conservative risk and unknown liquidity. The block precedes retrieval by about ten hours. Upstream bridge reserves, restart health, executable redemption, custody safeguards, the October incident and adapter suspension gain no closure or renewed evidence.

Hylo's exact ZEC mint maps reciprocally to `zec.omft.near` at NEAR height **223940163**, hash `C1zxbbZUnfPbNGFTccw5SCbBbHHsa4s35bMCWxwJKZCw`, `2026-11-10T16:18:29.910769385Z`, using explicit-hash views on the [NEAR RPC](https://rpc.mainnet.near.org). [NEAR Intents](https://docs.agentsonintents.com/learn/omni-bridge/overview), the [immutable Near One SDK](https://github.com/Near-One/bridge-sdk-js/blob/37baf09fedb0e4d37901125727325dbcc78a0735/.changeset/nzec-bridge-near-to-zec-omft-near.md), and [October 7 operator terms](https://docs.near-intents.org/security-compliance/terms-of-service.md) identify Near One/Omni Bridge and Intents Technology Limited/PoA. This names operational serial parties, without a legal backing guarantee. Original weights, clocks, paused state and the separate liquidity C record remain.

The [infiniFi API](https://eth-api.infinifi.xyz/api/protocol/data) names the exact JetStream farm and its strategy and reports $3,002,738.497834 accounted exposure. Ethereum block **26385639**, `2026-11-10T16:14:35Z`, confirms that accounting and only $5 current liquidity. Verified perpetual-farm code makes its seven-day maturity roll with the query clock. The new keyed zero-percent row is identity metadata for live weights, not observed zero or a refreshed portfolio. Exact instrument/class, whole-position realization and contractual maturity remain deferred; generic USDJ terms do not prove this farm's entitlement. Existing composition/review clocks remain. App and exact offering-document gaps defeat C.

Solayer composition stays deferred: current pool observations at different slots, incomplete market-maker inventory and an inaccessible app do not establish a whole-book denominator or current cUSDO exclusivity. Nest's exact OALS2T pending-receivable liquidity and maturity also stay deferred. Its [issuer-linked risk assessment](https://docsend.com/view/52xpfvpqng2ivv6v) displays an unavailable-document notice; its [transparency board](https://airtable.com/appXyH9re7Q1awigg/shrcPf6VbAJk1SXj9) reports an unavailable private share. Typical vault exits, average receivable tenors and current empty pending transactions prove no exact historical-receivable maximum or settlement. Re-review all deferrals by **2026-11-14**, or earlier on source recovery and exact-scope evidence.

No production capture was available in this worktree. Offline replay, exact Backing/overall deltas, fresh worklist sentinels and production acceptance remain unverified; source/schema checks do not replace them. Newly researched metadata must not be presented as available at pre-November-10 capture clocks.

## Steadiness Follow-ups — 2026-11-04

### Mezo owner Safe

At Mezo block 13003328 (`0x1bf2d441833c77a8e11ab51c0fffe45dd32634be5efc46471a48e1cd9466ab3a`, `2026-11-04T21:08:30Z`), the [official RPC](https://mezo-mainnet.boar.network) returned threshold four and exactly the seven recorded owners for Safe `0x98d8899c3030741925be630c710a98b57f397c7a`. Complete module pagination remained empty, the guard slot was zero, and the singleton, fallback handler and decoded runtime identities matched the retained source correspondence. MUSD and the BorrowerOperations ProxyAdmin still name that Safe as owner. The scoped control and execution pins now agree with the 4-of-7 state after block 12530696; the older 5-of-9 observation remains historical. The conservative maximal authority envelope, other controls, reconciliation gaps and bridge reviews gain no new credit or renewed clocks.

### K-002 inactive wrapper windows

The October 28 disposition remains applicable after [NAV batch 2](https://github.com/TokenBrice/pharos-watch/pull/1688) and [batch 3](https://github.com/TokenBrice/pharos-watch/pull/1689), both merged October 26. Recounting the retained registry through January 31, 2027 gives the same 101 inactive windows: 59 whole-allocation, 13 allocation-claim and 29 local-review expiries. All remain `inactive-retained`, outside renewal work and without a numerical consumer. The 11 allocation claims expiring in October 2027 are outside this cohort. Original sources, adverse history and clocks remain intact; independently consumed parent inheritance, execution scopes and reserve observations retain their own gates. This dated follow-up closes the documentation action only; it establishes no live grade or alert receipt.

### PAXG, PYUSD, FIDD and TUSD reports

The [PAXG](https://www.paxos.com/transparency/paxg), [PYUSD](https://www.paxos.com/transparency/pyusd) and [Fidelity](https://www.fidelitydigitalassets.com/stablecoin) indices exposed September as their newest report during this review; no October report was found. The [September PAXG report](https://framerusercontent.com/assets/uwWybrLRlgkC4vexP3yLyrQVeV0.pdf) reconciles 435,306 allocated fine troy ounces. The [September PYUSD report](https://framerusercontent.com/assets/UZ8Eke3FvB5npXyceLEmiLRV6k.pdf) identifies $100,413,388 cash, including $100,160,089 uninsured demand deposits. New report-bound facts preserve the August records; three active scoped disclosure-gap reviews now cite September, without inventing a gold realization deadline or cash maturity. The [September FIDD report](https://fwc.widen.net/s/bbtmltgbgf/fidelity-digital-assets---fidd-reserve-attestation-report---september-2026), note 4, supports BNY Mellon segregated-account custody; bankruptcy remoteness and rehypothecation remain unproved. PYUSD's expanded native-deployment table requires separate identity/control research; existing route classifications and clocks are retained.

The [November 4 signed Moore report](https://widget.verinumus.io/api/v1/tusd/report), at 16:30:30 HKT, supports TUSD's report/composition lockstep refresh and provider wording. Assets remain $501,850,000 at First Digital Trust plus $78,900.88 cash, against 494,515,082.75 issued tokens including 412,585,497.92 issuer-held tokens. Cost-based assurance, opaque fund holdings, illiquidity, litigation and the unreconciled public-float definition retain their existing limits. The new report establishes no fair-value, stressed-liquidity or supply override claim.

### USDe mechanism scope

The [positions API](https://app.ethena.fi/api/positions/current/collateral) at `2026-11-04T15:59:52Z` reports $3,768,088,935.77 Liquid Cash within $4,617,779,637.77 of position backing (81.599583%). The separate [breakdown](https://app.ethena.fi/api/collateral-breakdown) names stablecoins, DeFi lending, institutional lending and RWA without an upstream timestamp; it proves neither immediately liquid cash nor a time-coherent reconciled allocation. The [October 30 PoR](https://app.ethena.fi/api/por) supports only a component review of qualitative hedge reconciliation at `2026-10-30T04:03:46Z`, retaining `adequate`. The July 20 whole overlay, loss-absorption metric and five sibling clocks remain unchanged. Numeric hedge coverage, exchange margin, custody allocation and stressed unwind await dated component-specific evidence.

### Reservoir, Tori and sAID

The [Reservoir raw API](https://fireworks-git-master-fortunafi.vercel.app/api/reserves/raw), retrieved `2026-11-04T22:01:31Z` without an upstream timestamp, reports $3,305,763.144757 Gauntlet USDG Premium and $839,951.408258 Steakhouse USDG Pro. [Pinned Arbitrum reads](https://api-arbitrum-mainnet-archive.n.dwellir.com) at block 521297920 (`0x75165f6a788e538c08918480d9744d30e57b590963d6c62b4f355045e7ed4087`, `2026-11-04T21:57:16Z`) confirm both exact vaults' native USDG underlying and a positive Reservoir-held Steakhouse receipt balance. Gauntlet was already mapped; Steakhouse now has its own exact chain/address rule and collateral slice. Both retain lending-vault risk and unknown liquidity, without cash or immediate-exit credit. The current API weights replace the older whole composition; retrieval time establishes no independent source freshness.

Tori's Monad AUSD-Morpho slice now links to `ausd-agora`. Its [solvency API](https://app.tori.finance/api/solvency) names DeFi operator `0xD07d31698E9689Af5954698b08e0c963ad9c00eb`; [Accountable](https://cache.accountable.capital/dashboard/tori), upstream `2026-11-04T22:01:00.182Z`, reports $3,312,442.963488275 under the exact Monad category. The [Morpho API](https://api.morpho.org/graphql) resolves the operator's SharpByte vault and direct AUSD/strUSD market to Agora AUSD. [MonadScan now verifies the held vault](https://monadscan.com/address/0x790e4f829fe865d432c4ea83b8b15f8871415b6c#code) and the underlying token. At Monad block 119439360 (`0x5d0c345fbcea34640698410fa71b42ca57ea2b647a55a6be9cb380e5a08f90f8`, `2026-11-04T21:57:11Z`), pinned vault reads confirm Agora AUSD and positive operator shares. This supersedes only the Monad identity non-link. The existing 3.181078468840847% weight and October 27 composition/review clocks remain unchanged; newer off-chain source totals disagree. Both historical/current category labels retain the stable source key. Circular Tori-token collateral, credit, concentration and unknown liquidity remain explicit; Ethereum AUSD and Base dust remain unlinked.

At [Ethereum block 26344000](https://api-ethereum-mainnet.n.dwellir.com) (`0xf26bf93d0b373bc6cbc7a5b015bde303e903d09fb20a2a89f6b163150d015567`, `2026-11-04T21:00:11Z`), sAID's AID balance of 15,930,354.599966895480361990 exactly equals `totalAssets` 15,651,131.748060601465200334 plus unvested rewards 9,480.303991453663509691 and queued withdrawals 269,742.547914840351651965. The pinned runtime matches the [verified implementation](https://eth.blockscout.com/api/v2/smart-contracts/0xe2986b3e5b3e77896ae0509f6740d1106273374d): queued claims stay in the token balance after shares burn, and unvested rewards are excluded from `totalAssets`. The excess proves no extra backing for remaining shares. This accounting explanation preserves October 27 composition and review clocks.

These are evidence and mapping updates under v10.42, without a methodology change or production-acceptance claim. The other issue #1707 deferrals, the separate composition lane and the post-November 9 seed/K-080 actions remain outside this review.

## Selected Bridge Route Research — 2026-11-04

Issue [#1683](https://github.com/TokenBrice/pharos-watch/issues/1683), first slice: ACRED, nOPAL, sUSDat, syrupUSDG and VBILL. A read-only accepted public report at `clockSec: 1793830786` (`2026-11-04T22:19:46Z`) identified the exact routes carrying `selected-bridge-route-unresolved`; this is a diagnostic observation, not a compiler capture or candidate replay. Its identities were:

- Publication: `report-cards:v9:v1:0d282f442d1f3c4505ba719ee6be003f7f248fb98cbf45953cb1c50f10c320cb`.
- Base input: `report-cards-input:v1:b3ab321838cedb2b32bfe382ea9c5ebbd2773db66c12de874df02bac7baa426c`.
- Chain supply: `chain-supply:v1:4ca05bfd9972eccf32c1a00bcaa61c9a93e1198efc866cceccddf8614f795f42`.
- Registry: `sha256:1c6310b65c38e8381ad2a8b5df4c642720e5773192b135271cb20d04a36c9b17`.

The warning does not imply an unreviewed route classification. `controlSemanticsAreKnown()` also requires known incident state, authority and loss semantics, and no unresolved semantic scoped question. Deployment incident closure requires provider keys, current provider and issuer-surface reviews, and the contributor-matched descriptor/current v2 screening certificate. Provider metadata alone grants none of that closure.

This curation adds eight missing provider-key joins on the exact warning-bearing routes below. Existing classifications, controller evidence, review clocks, incident observations and retired reviews are retained. No new negative-incident review or observation-table record is authored: the required complete evidence packet was not established. No selected-route warning is expected to clear from these keys alone. This is evidence curation under v10.42, with no methodology/version change; a fresh replay and production acceptance remain separate verifier work.

### ACRED — deferred

Routes: `aptos:0xe528f4df568eb9fff6398adc514bc9585fab397f478972bcbebf1e75dee40a88` and `solana:FubtUcvhSCr3VPXEcxouoQjKQ7NWTCzXyECe76B7L3f8`. Their merged bridge controls end in `6ceb66b9323272b3535f` and `304fae0405987dbe982e`; both retain unknown `incidentState`. The current Wormhole provider review covers ACRED's reviewed EVM routes, not these non-EVM lanes.

The [issuer feed](https://public-feed.securitize.io/asset-info?symbol=ACRED), accessed November 4, still leaves the Aptos/Solana bridge and relayer fields empty and their Wormhole chain IDs zero. The [Wormhole/Securitize deployment announcement](https://wormhole.com/blog/securitize-announces-the-live-deployment-of-wormhole-enabling-tokenized) describes customized platform contracts; it does not bind these exact non-EVM transport programs. No new provider key or controller evidence is inferred. Re-review when exact non-EVM transport/authorization identities and supported lane screening, issuer and provider witnesses are available; neither selected-route reason clears.

### nOPAL — provider identity promoted, closure deferred

Route: `solana:GArhnnDj3GYhmQeApKVXaRv4TQFwhPcs3SNF6FXsTeXq`; authored control `nopal-solana-oft-mint-authority`, merged suffix `7f5dbc1163a4d56f170c`. The missing datum is `incidentState`, not the already reviewed 1-of-2 mint-authority identity. Existing slot `452213105` evidence is retained at its original clock.

Added `providerKeys: ["layerzero"]`, supported by the [exact issuer registry](https://api.nest.credit/v1/vaults/nest-opal-vault) and [Nest's LayerZero OFT architecture](https://docs.nest.credit/about/cross-chain), re-read November 4. There is no covering Solana incident review, issuer-surface review or LayerZero provider review. The current descriptor generator supports EVM emitters and supplies no Solana descriptor/certificate. Re-review after Solana screening support and exact witnesses exist; the selected-route reason remains. Arc/Monad/Robinhood classification and nOPAL's nonmaterial unmatched supply are outside this slice.

### sUSDat — provider identity promoted, closure deferred

Routes: `ethereum:0xd166337499e176bbc38a1fbd113ab144e5bd2df7` and `monad:0x9cd57d3685e6868cacaa8bdcaaf52cbdebf4fa25`; merged suffixes `53c8ef57026cadc793ff` and `9fafab941de27b2e47ae`. Both retain unknown incident state. Ethereum also retains the explicit `susdat-ethereum-ccip-lockbox` upstream owner/validator execution question; destination admin histories and bypass scope remain unproved.

Added `providerKeys: ["chainlink-ccip"]` to these two routes. The [current CCIP directory](https://docs.chain.link/ccip/directory/mainnet/token/sUSDat), re-read November 4, binds the exact Ethereum LockRelease pool `0xf3fc7fde5081192177f38895e57a1489e4bd56f2` and Monad BurnMint pool `0x2768f0d350ac6876e5d056317ccf394ecd5d7c5e`. Existing provider review `provider-chainlink-ccip-rmn-set-20261029` already covers both routes; a provider-review renewal is unnecessary. Both descriptor rows remain `no-reviewed-inventory`, and no issuer-surface witness exists. Re-review with complete exact emitter/certificate and issuer evidence plus resolved semantic questions; neither reason clears.

### syrupUSDG — provider identity promoted, closure deferred

Route: `arbitrum:0xe1b0dc5a21b10f1634fbfbe9976fba2ee2e1c762`; merged suffix `70efad03630d893e72a2`. Unknown incident state remains after the route aggregate gained `arbitrum-maple-token-admin`; the old Robinhood/Ethereum reviews do not cover this Arbitrum contributor set.

Added `providerKeys: ["chainlink-ccip"]`. [Maple's exact-product cross-chain table](https://docs.maple.finance/integrate/crosschain/syrupusd-crosschain.md) and the [CCIP directory](https://docs.chain.link/ccip/directory/mainnet/token/syrupUSDG), re-read November 4, identify this token and pool `0x5355292a5c36c4094b93fb62aa1fefca6e28b75f`. The existing Chainlink provider review covers it; the descriptor remains `no-reviewed-inventory` with all five contributors, and an issuer-surface witness is absent. Re-review when that complete screening packet is available; the selected-route reason remains. Pool directory identity does not renew earlier controller or execution observations.

### VBILL — provider identity promoted, authorization deferred

Routes: `avalanche:0x7f4546ef315efc65336187fe3765ea779ac90183`, `bsc:0x14d72634328c4d03bba184a48081df65f1911279`, `ethereum:0x2255718832bc9fd3be1caf75084f4803da14ff01` and `solana:34mJztT9am2jybSukvjNqRjgJBZqHJsHnivArx1P4xy1`. Their synthetic transfer controls retain unknown authority, claim impairment, economic loss scope and incident state.

Added `providerKeys: ["wormhole"]` on all four, supported by [Wormhole's exact-product announcement](https://wormhole.com/blog/securitize-announces-wormhole-as-official-interoperability-provider-for-vaneck-vbill) and the issuer launch already cited by `vbill-wormhole-native-transfer-rail`. The [issuer feed](https://public-feed.securitize.io/asset-info?symbol=VBILL) now identifies EVM adapter `0x1fcce143f8a1822466a0012e1e6f70c0894a60be`. Pinned helper reads independently bind each EVM adapter to its exact token, common owner `0x59c1eacec450c57dcb9b8725d0f96635c2b676ee`, implementation `0x242eb2af513d5363aa8856c18ac852111dec0425`, relayer `0x27428dd2d3dd32a4d7f7c497eaaa23130d894911`, unpaused state and reciprocal peers for Wormhole IDs 2/4/6:

| Chain | Block / UTC timestamp | Block hash | Keyless read endpoint |
| --- | --- | --- | --- |
| Ethereum | 26344477 / 2026-11-04T22:35:47Z | `0x4b86bbe912659d32440b039afb103064a95e76a6fd0defc45291f7d08b1d4766` | `https://ethereum-rpc.publicnode.com` |
| BSC | 131705830 / 2026-11-04T22:35:49Z | `0x2ce41bbdf7afa7e6d312113be99ee429444cb84f39a0cd73ff30db67c8da696b` | `https://bsc-dataseed.binance.org` |
| Avalanche | 99441960 / 2026-11-04T22:35:48Z | `0x974156122d9088f3fc23fb17054c1d90cced3f3767de0d3d878f71ef582ad813` | `https://api.avax.network/ext/bc/C/rpc` |

Observed bridge batches: `2026-11-04T22:36:27.822Z`, `22:36:29.147Z`, `22:36:30.314Z` respectively. Methods were pinned `eth_call` for `owner()`, `paused()`, `dsToken()`, `wormholeRelayer()`, `getImplementationAddress()`, `whChainId()` and `bridgeAddresses(uint16)` (2/4/6), plus `eth_getCode(owner)`. Separate same-block token `getDSService(1)` and trust `getRole(address)` reads returned role 0 (NONE) for every adapter and role 1 (MASTER) for the owner. BSC's public trust-service read (`getDSService(1)`) failed with `missing trie node`; an explicitly selected same-pin Alchemy read at keyless `https://bnb-mainnet.g.alchemy.com/v2/` succeeded, without treating the failed read as evidence.

The [verified adapter](https://eth.blockscout.com/api/v2/smart-contracts/0x242eb2af513d5363aa8856c18ac852111dec0425) burns before dispatch and issues on receive; the [verified Ethereum token implementation](https://eth.blockscout.com/api/v2/smart-contracts/0xaf88485377cca5e690e7dcb1ba81370f0b575156) gates those actions by trust role. Adapter identity and an unpaused flag do not prove current authorized transfer execution. No active bridge-mint or structured owner-control closure is authored. The Solana manager remains unidentified, and exact provider/issuer/screening closure is absent. Re-review on documented active authorization and complete lane witnesses; all four selected-route reasons remain.

## DOLA and sDOLA Issuer Follow-up — 2026-10-29

Inverse Finance's 28 October answers to the 18 October questionnaire were checked against Ethereum block 26296822 (`2026-10-29T07:12:23Z`). The DOLA reserve adapter now probes the canonical Peg Stability Module (PSM), `0x1d02f2841afa3cc20435a8c804c24deac5f30dfa`, which proposal 343 made canonical and to which the PSM Fed `0x67fc…f9cc` points. It previously probed the drained original. A `fed()` identity pin now fails closed on a retired generation. At the pin the canonical PSM had zero accounted supply and zero reserves, so the redemption route stays excluded. The questionnaire's claim that the enabled Fed pointed to an older PSM had the generations reversed.

Overlay structural-redemption, backstop, shutdown/bad-debt, liquidation and collateralization reviews were re-pinned without grade change. Branch isolation moved from `adequate` to `limited`: its only evidence was issuer documentation, while `adequate` requires a dated independent attestation. Per-user escrow isolation is verified on-chain, and losses remain mutualized at the DOLA level.

The LP collateral composition is recorded as diagnostic evidence only: about 65% of the claim map is DOLA/sDOLA self-reference at near-par prices. Scored reserve rows stay undecomposed until the methodology defines own-token collateral. The legacy Multichain BSC, Avalanche and Fantom representations carry active control incidents: Inverse confirmed them as unsupported bridge IOUs, and its July 2023 FAQ records blocked exits. The four shut-down sDOLA CCIP (Chainlink Cross-Chain Interoperability Protocol) bridge controls carry negative incident reviews.

Mint authority records reconciliation as `none` on issuer confirmation. Voting control is now attributed to founder-affiliated unilateral power: the founder's identification of the escrow and delegate is partly corroborated by Inverse's public founder-address list. It still fails D32, and native mint remains opaque60. The sDOLA wrapper-allocation review was renewed at the same block.

This is evidence curation under methodology v10.36, not a methodology change. It neither renews unrelated evidence nor establishes production acceptance.

## Incident Review Identity — 2026-10-29

The authored negative-incident registry's 649 reviews now resolve by stable identity instead of compiler digests. The migration applied 614 authored control scopes — 242 route-level lane facts, 222 merged contributor aggregates, 91 single contributors and 59 mint controls (58 asset-local, one deployment-scoped) — kept the 12 deployment-scope rows unchanged, and retired 23 orphan digests with their preserved `sourcesRefs` as provenance: 11 digest collisions (`xaut-tether` 9, `susn-noon` 2) and 12 digests that no current compiled control exposes (`frnt-wyoming` 5, `strusd-tori` 3, `syrupusdg-maple` 2, `sbc-brale` 1, `gldon-ondo` 1). `reviewId`, windows, sources, surfaces, reviewer and conclusion were not re-dated or rewritten; only the retired rows keep a legacy digest key, and they route and evidence nothing.

The migration-only replay compared 393 cards: 0 card differences, 0 score, grade or evidence-level movers and 0 `incidentState` or `observationState` movers. The remaining full-payload differences are registry identity digests and evidence-reference churn from the re-keyed scopes plus the declared retirements. The key gate reports 649 reviews (626 live, 23 retired, 0 legacy digest held) and 0 findings.

Scope limits. Two record kinds are admitted by schema and key check but close nothing in v10.38: provider-wide reviews (fanned out to one row per covered asset, keeping their review id) and issuer-surface reviews. Their covered routes and controls resolve against the compiled inventory, and a provider review's lane screening references are structurally complete per covered lane, but no certificate is read and no control's `incidentState` changes. Certificate-based lane closure is v10.39 work. This entry records identity migration and admission hygiene under the v10.38 train; it is not a closure, a renewal or a new evidence date.

## Inactive Wrapper Evidence Windows — 2026-10-28

The F-04/K-002 cohort tracked in [#945](https://github.com/TokenBrice/pharos-watch/issues/945) comprises 101 wrapper evidence windows through January 31, 2027 (59 whole-allocation, 13 allocation-claim and 29 local-review expiries). Retain all as `inactive-retained`, non-contributing windows under the [inactive/history census](../../worker/scripts/list-curation-expiry-queue.ts), not renewal work. Original evidence, review/expiry clocks and adverse history remain unchanged; independently consumed `parentBackingInheritance`, active execution reviews and xDAI/LVUSD reserve observations retain their separate admission obligations. This dated disposition neither renews evidence nor reactivates retired numerical consumers; no live generation, grade or alert receipt was obtained.

## NAV Pricing Review — 2026-10-25

USYC's [reported fund share price](https://usyc.docs.hashnote.com/overview/token-price) and USDY's [issuer-administered primary conversion](https://docs.ondo.finance/developer-guides/usdy-instant-manager-integration) support privileged internal pricing with top-level applicability. Oracle publication does not establish independent valuation authority. These documentary reviews do not renew deployment controls, supply attribution, reserves or executable redemption evidence; same-notional capacity remains open.

YLDS remains unresolved. The [FCC prospectus](https://cdn.figure.com/docs/markets/fcc-prospectus.pdf), pages 11–14, defines fixed-face certificates, formula-based interest and reinvestment into additional certificates, expressly distinguishing them from fund shares redeemed at NAV. This does not establish discretionary share pricing or an implementation-specific SOFR feed. Reconcile its current NAV/fund classification with the fixed-face claim before authoring an oracle profile; issuer accrual accounting alone proves neither internal-pricing nor oracleless applicability.

## NAV Fund Pricing Reviews — 2026-10-25

JAAA and JTRSY now carry probable, source-backed `privileged-internal-pricing` reviews. Anemoy identifies the fund shares and redemption rails; Centrifuge documents [issuer-set primary NAV and separate batch execution pricing](https://docs.centrifuge.io/developer/protocol/guides/publish-nav-and-oracles/). Chronicle verification does not establish independent control over the fund valuation. The reviews classify fund-level pricing, without claiming current updater keys, relay wiring or signer independence.

ONyc carries the same tier at probable confidence: [issuer documentation](https://docs.onre.finance/technical-resources/token-configuration-and-reference.md) identifies contract-parameter NAV rather than external-feed authority. The issuer-linked [source at `c0490831`](https://github.com/onre-finance/onre-sol/blob/c0490831f438074562ebf51e437ca5f8e027596b/programs/onreapp/src/instructions/offer/add_offer_vector.rs) requires the State boss signer to change base-price/APR vectors. This source review does not establish deployed-binary correspondence, current boss membership or parameter values.

All three retain their same-notional Exit gaps: daily fund liquidity, a legal redemption entitlement, and ONyc's management liquidity target are not executable capacity. Existing bridge-materiality, custody, incident and reserve gaps are not closed or renewed. This is evidence curation under the existing methodology; local replay projections do not establish production acceptance.

EUTBL and USTBL now carry verified `standard-external` reviews for CACEIS administrator NAV published through their exact Chainlink NAVLink feeds; UKTBL carries verified `privileged-internal-pricing` for its [Spiko-operated NAV publication](https://docs.spiko.io/documentation/tokenization/nav). The exact share-class records and Ethereum block 26271962 pins establish feed identity, without proving independent valuation, redundant pricing, failover or signer closure. Ordinary fund settlement and account-scoped instant withdrawal limits leave same-notional Exit gaps open. Other Spiko controls, reserves and incident reviews are not renewed; production closure remains pending.

## Vault Oracle And Backing Reviews — 2026-10-22

The primary-source vault review records privileged internal share-pricing paths for spUSDT, syrupUSDT, apyUSD, DUSD and hbUSDT, replacing local oracle U60 with measured45 when admitted. sUSDai, autoUSD, USD3 and USDN retain researched unresolved oracle profiles. New whole-direct-reserve reviews cover sUSDat, sYUSD, Umbrella stkGHO, Yearn v3 USDC and USDN; only Yearn's accounted idle USDC slice receives immediate native-asset liquidity. Independently dated sYUSD/stkGHO maturity facts describe open-ended staking claims, not cooldown length or immediate liquidity.

Equivalent existing EUTBL claim/NAV component reviews remain unchanged rather than duplicated. Custody, bridge, parent, incident, legal recovery and existing C/adverse constraints are not renewed or cleared. Date-only evidence keeps its admission clock; generated local inputs and schema/test checks are not captured-clock replay or production acceptance.

## Governance path-correction pins — GHO/Sky/D3M

Current owner: [Truthful path corrections and GHO improvement trigger](../mint-authority-scoring.md#truthful-path-corrections-and-gho-improvement-trigger-1005).

- **GHO fixed-pool minters:** `mintAndSupply(uint256)` (`0x749b1e8b`) supplies the immutable configured Core/Lido/Horizon pool, not a caller-selected pool. Downstream pool/admin/withdraw reach is separate; the fixed first hop is not automatically reserve-backed. Historical evidence pin: Ethereum **26118181**; Core `0x5513224daaeabca31af5280727878d52097afa05`, [implementation source](https://eth.blockscout.com/api/v2/smart-contracts/0xe4c958de49303c9be571e00582cf9454586de76f) (53–74); Lido `0x2ce01c87fec1b71a9041c52caed46fc5f4807285`, [implementation source](https://eth.blockscout.com/api/v2/smart-contracts/0xc718786a7e45353835de634897385b3371a749f0) (54–75); Horizon `0xe10c78a3ac7f016ed2de1a89c5479b1039eab9ea`, [implementation source](https://eth.blockscout.com/api/v2/smart-contracts/0x68807d04df1f1bb74bb7498b1e832d2ce356cd18) (53–74), each `mintAndSupply` body. These historical observations are not cosmetically refreshed to a later pin.
- **GHO ordinary payload clock:** the corrected integer-second public-visibility lower bound is **345603 seconds = 1 + 259201 + 86401**. The older 432003-second value included pre-payload cooldown. Slot timing/transport may add latency; this is not a claim of exact attainability or complete mutable-target closure. Independent zero-delay Council paths remain independent. Historical Ethereum **26118181**: live Governance `0x9aee0b04504cef83a65ac3f0e838d0593bcb2bc7`, proposal-creation / `activateVoting` source predicates, [implementation source](https://eth.blockscout.com/api/v2/smart-contracts/0x58bcb647c4beff253b4b6996c62f737b783f2cdd) (2879–2990); live PayloadsController `0xdabad81af85554e9ae636395611c58f7ec1aaec5`, `createPayload` / queue / execution predicates, [implementation source](https://eth.blockscout.com/api/v2/smart-contracts/0x7222182cb9c5320587b5148bf03eee107ad64578) (2386–2463, 2565–2617).
- **Sky current versus legacy LockstakeClipper:** distinguish current `0x836f56750517b1528b5078cba4ac4b94fbe4a399` (`stopped=3`, Mom ward 0) from legacy `0xa85621d35caf9cf5c146d2376ce553d7b78a6239` (Mom ward 1). Do not copy the legacy Mom bypass onto the current instance or delete governor-reachable latent capacity. Ethereum block **26118754**, `stopped()` and `wards(address)` (`0xbf353dbb`), the Mom breaker setter (`0x2145a7f3`); [current verified source](https://eth.blockscout.com/api/v2/smart-contracts/0x836f56750517b1528b5078cba4ac4b94fbe4a399) and [legacy verified source](https://eth.blockscout.com/api/v2/smart-contracts/0xa85621d35caf9cf5c146d2376ce553d7b78a6239), ward authorization and breaker source bodies.
- **D3M `_exec` fee/donation accounting:** positive Vow `suck` paired with positive `grab` cancels the added sin/vice and creates matched pool debt. It is paired accounting, **not atomic `heal`**, blanket loss-replacement mint or automatically harmless surplus transfer. The negative loss/cull branch is separate, and zero line/Art does not erase residual assets or latent accounting reach. Ethereum block **26118754**, Hub `0x12f36cdea3a28c35ac8c6cc71d9265c17c74a27f`, `exec(bytes32)` / `_exec` source body; [verified Hub source](https://eth.blockscout.com/api/v2/smart-contracts/0x12f36cdea3a28c35ac8c6cc71d9265c17c74a27f), `_exec` lines 399–429.

## Convex voting evidence — Ethereum block 26118754

Current owner: [Uniform voting control](../mint-authority-scoring.md#uniform-voting-control-1005).

Ethereum block **26118754** placed Convex VoterProxy at approximately 54.1% of pinned veCRV, with its pooled other-holder vote caster replaceable by the extension's 3-of-5 Safe. The [verified extension source](https://eth.blockscout.com/api/v2/smart-contracts/0x5349ffba494ac3c888ffa16fd438f44b8c67fb07) supports operator/replacement reach, not a concentration-only cap or an accusation about holders. Proved own-locked stake and minority veto are different facts. Current admitted topology and engine replay determine scores; this historical evidence is not a permanent numeric assignment.

## Dependency Rulings

Current owner: [Safety Scores](../report-cards.md) and `shared/lib/safety-score-v9/`.

### ctUSD

ctUSD is not an M wrapper. Its December 10, 2026 upgrade moved all M out of the token, which held 0 M at Citrea block 17277331. `DEC-20261230-9` removes the M link and keeps the `fiat-cash` classification. The earlier pure-wrapper implementation review (block 13418584) describes the replaced implementation and is retired. Reserves remain unconfirmed because MoonPay restricts its attestations to approved counterparties.

### USDK and XO — 2026-10-02

The October 2 review retained defaults: funded indexed M vaults and NoYield state did not establish exact deployed-source equivalence or pure-wrapper credit.

### sdUSD and legacy USDv — owner ruling 12

Owner ruling 12 preserved aggregate sdUSD parent treatment and legacy USDv's August scope rather than inferring current closure. The source paragraph did not give the ruling date or an August day/year; no fuller chronology is inferred here.

### sUSD1+

The retained `susd1plus-lorenzo` review uses dated primary-source-backed withholding because its mixed RWA/CeFi/DeFi book does not establish a measured whole-portfolio USD1 claim. Parent cap, price, supply, peg and lifecycle relationships remain. The source paragraph did not give the underlying review date.

## Exit Rulings

Current owner: [Redemption Backstops](../redemption-backstops.md) and [Safety Scores](../report-cards.md).

### NUSD

The retained programme record pays 0.51 USDC per token (4,900 bps), with wallet acknowledgement, issuer-discretionary eligibility and a raw-capacity bounded-terms gap; its holder-exit incident remains. The source paragraph did not record a programme review date. This is the NUSD programme record formerly adjacent to the yUSD observation, not a new route or a refresh of its terms.

### yUSD and vyUSD — October 2 observation

The retained record treats yUSD's issuer route as unknown from the October 2 frontend pause observation, without an inferred onset, loss or suspension record; vyUSD is untracked. The source paragraph did not include a year or a stable asset ID, so this log does not infer either or join this observation to a similarly named asset's review.

### BRLV — owner ruling 12

Owner ruling 12 retained BRLV's reviewed 14-day modelled horizon despite disclosed T+3-business-day terms. The source paragraph did not record the ruling date. The modelled horizon is not a newly evidenced completed-settlement maximum.

### CGO and unavailable recovery

The retained record names CGO's physical-exit reader boundary and unavailable recovery as cases needing scoped cause proof. A/B is excluded, C/U remains bounded where applicable; neither establishes measured holder loss. The source paragraph did not record a review date.

## Supply Identity Review

Current owner: [Safety Scores](../report-cards.md) and `worker/src/lib/safety-score-v9/supply-attribution-contract.ts`. Durable supply-pipeline decisions remain in [Supply Data Source](../supply-snapshot.md#supply-data-source).

### Spiko added native registers — 2026-10-26

Reviewed each added ArbitrumUk register (EURSAFO, SAFO, GBPSAFO, CHFSAFO) independently at finalized Arbitrum One block **518283891**, hash `0x9f7cf4d908d586cea841e4370f5439e564418a48929929c54c1fd59d92375947`, `2026-10-26T00:08:44Z`: exact issuer listings, per-address ERC-1967 implementations with verified Token source, authority `0x0c4210e2b65d766f570fe8703c4485b8a07c5cd3`, selector requirements and pinned role membership establish issuer-native issuance plus privileged mint/burn, pause and holder allowlisting ([issuer source](https://github.com/spiko-tech/contracts/tree/d8e10e88284e8cb990f0ed10bb56b9c3f3734a21)). The four new Solana mints (EUTBL, GBPSAFO, UKTBL, SPKCC) independently match [issuer deployments](https://github.com/spiko-tech/solana-contracts/tree/afdab14fb1a59bf3abe2f263870023349a560e2e/deployments) and exact-slot archived mint, minter-config, daily-limit, ACL and allow/block-list bytes at finalized slot **461460200**, hash `HibtTQsMqGdBiGJhkHtqaBUGeJFBRpirrk2gYLbDTDn6`, `2026-10-26T00:26:30Z`. Each is a five-decimal zero-stock native issuer register, with frozen-default holder accounts, privileged pause/delegate/burn and issuer minter control; none is classified from its sibling or from zero supply alone. Source URLs and exact identities are retained in each route. CHFSAFO rejoins independent-liability eligibility only with all nine catalogued routes reviewed and the registry/route guard retained. Complete minter execution/binary reproduction, signer independence, cross-register conservation and current runtime materiality remain open; no other review date, mint-authority credit, methodology or supply total changes. Fresh accepted replay/calibration remains a release prerequisite; historical diagnostics do not establish production closure.

### HyperEVM provider-origin identity pin

The provider-origin identity repair maps only source-pinned DefiLlama Hyperliquid rows for USDT, USDe, M0, frxUSD, rUSD, BOLD, FEUSD, USDXL, Monetrix USDM and Delpho USDV to their exact catalog HyperEVM ERC-20 deployments. The [global configuration at commit `43ea0e28655f7391e57ac687f84377c0bcf8a39a`](https://raw.githubusercontent.com/DefiLlama/peggedassets-server/43ea0e28655f7391e57ac687f84377c0bcf8a39a/src/peggedData/peggedData.ts) binds:

| Asset | Provider ID | Provider configuration | Contract |
| --- | --- | --- | --- |
| BOLD | 269 | `hyperliquid.bridgedFromETH` | `0x84533b1512a3a23f0c9668d88fdf86feffdbb11a` |
| FEUSD | 251 | `hyperliquid.issued` | `0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70` |
| USDXL | 322 | `hyperliquid.issued` | `0xca79db4b49f608ef54a5cb813fbed3a6387bc645` |
| Monetrix USDM | 404 | `hyperliquid.issued` | `0xe2d2959f89b6389deb624bf076fe7d9e5401f377` |

The pinned [adapter resolver](https://raw.githubusercontent.com/DefiLlama/peggedassets-server/43ea0e28655f7391e57ac687f84377c0bcf8a39a/src/peggedAssets/utils/importAdapter.ts) uses inline `chainConfig` before module import, including Monetrix's generic issued read. [SDK 5.0.236 provider identity](https://unpkg.com/@defillama/sdk@5.0.236/build/providers.json) resolves that adapter chain to EVM chain 999.

[DefiLlama 431](https://github.com/DefiLlama/peggedassets-server/blob/3966fc41b8c1afc396c05b26575426ecdc0bd414/src/peggedData/peggedData.ts#L13164-L13190) lists [Delpho's USDV proxy](https://delpho.gitbook.io/delpho-docs/for-developers/contract-addresses) `0x8c6eb3c8d1fddc752684274fb4a3eb98dbe9cd26` under `hyperliquid.issued`. [SDK 5.0.255](https://unpkg.com/@defillama/sdk@5.0.255/build/providers.json) maps that key to chain 999. At [HyperEVM block 53670300](https://hyperliquid.drpc.org) (2026-12-12T03:53:02Z, `0xdabde1fd56cb4a542d45b29fae15ce9d2263dd4f87548d9e49ca09d9e4ac5a3c`), the proxy returned Delpho Stable Token, USDV, six decimals and 132,061.664400 tokens. [HyperCore spotMeta](https://api.hyperliquid.xyz/info) reported no EVM link for USDV index 448 on December 12.

The repair requires matching provider asset ID and contract identity, preserves captured raw rows, quantities and denominator, and does not rename genuine HyperCore USDC or infer HyperCore balances for FEUSD/USDXL. Competing HyperEVM routes remain ambiguous; other unproved chain labels keep their gaps. This is attribution identity correction, not a materiality threshold, exhaustive liability census or supply override. The source paragraph recorded these immutable pins, not a dated calibration capture.


### JTRSY Pharos identity evidence

These original runtime observations retain their original pin and clock. The later route review below supplements them with the exact Spoke/pool/share-class binding; it does not redate these reads. The runtime identity is admitted only when each new capture matches its reviewed code and Spoke ward under the Pharos pinning rules.

| Pinned fact | Observation |
| --- | --- |
| Chain / token | Pharos mainnet (1672), `0xc18e6f730896971a79d748e8dea61067a9bc6040` |
| Keyless endpoint | `https://rpc.pharos.xyz` |
| Observed at | `2026-11-04T20:29:46.061999Z` |
| Observed head / pin | 22,124,698 / 22,124,683 (`0x151988b`), 15-block lag |
| Pin hash | `0x82e135d6fdc7411cb8038c5eefbee37a3a3885d3023a1d3d3d0b93e1fa65d757` |
| Pin timestamp | `2026-11-04T20:29:30Z` (1793824170) |
| Token runtime SHA-256 | `a0dcca3d830ffd0f877005e7018f67f691629ab600bb65809818057c0a76b3a6` |
| Spoke authorization | `wards(0xec3582fcdc34078a4b7a8c75a5a3ae46f48525ab) = 1` |
| Issued share units | `totalSupply() = 3419937985239`, `decimals() = 6`: 3,419,937.985239 shares |
| Implementation slot | EIP-1967 implementation storage word was zero |
| Header bracket | Number, hash and timestamp matched before and after the hexadecimal-number state reads |

### JTRSY Pharos route review 20261104

Review `jtrsy-pharos-route-20261104` admits the exact Pharos route as `bridge-representation` / `burn-mint`, `third-party`, `external-validated-network`, `peripheral`, with the Ethereum hub and Pharos Spoke bound by the lead-supplied block 22133080 reads. This supports complete deployment-unit attribution with positive Pharos supply under the existing freshness, inventory and conservation gates. `jtrsy-pharos-runtime-admission-20261104` adopts the separately pinned runtime identity above; future captures still reread it.

The [deployment registry](https://docs.centrifuge.io/developer/protocol/deployments/) identifies the two observed addresses as the **LayerZero Adapter** and **Chainlink Adapter**. The [pinned Chainlink adapter](https://github.com/centrifuge/protocol/blob/6b9d36eabee48728486f377ea2766a5cd233c555/src/adapters/ChainlinkAdapter.sol) identifies CCIP. Following the ACRDX Monad route precedent, omit `rail: "issuer-operated"` and author `providerKeys: ["layerzero", "chainlink-ccip"]`: Centrifuge owns protocol messaging contracts, while third-party transports verify the cross-chain messages. This schema's issuer-operated exception means the issuer is the provider, not merely that the issuer authorizes minting.

The [pinned Spoke](https://github.com/centrifuge/protocol/blob/6b9d36eabee48728486f377ea2766a5cd233c555/src/core/spoke/Spoke.sol) burns source shares and mints destination shares through the exact mapped token. [HubHandler](https://github.com/centrifuge/protocol/blob/6b9d36eabee48728486f377ea2766a5cd233c555/src/core/hub/HubHandler.sol) increases target-chain issuance and decreases origin-chain issuance by the same amount before forwarding the transfer. This is the existing Centrifuge protocol-burn/mint accounting family, not a lock/mint claim backed by duplicated escrow balances, a new circulation override or proof of settled in-flight transfers.

`quorum(1,poolId)=2` and the adapter enumeration prove two configured adapters. The [pinned MultiAdapter](https://github.com/centrifuge/protocol/blob/6b9d36eabee48728486f377ea2766a5cd233c555/src/core/messaging/MultiAdapter.sol) uses a separate `threshold` value to admit messages; **2-of-2 confirmation is not established by the supplied reads**. Threshold, recovery index, detailed transport security configuration, signer independence, cap authority and incident state remain unresolved. Provider reviews, issuer-surface review and the matching screening certificate are required for incident clearance, not for this supply-partition admission. No negative incident review or provider clearance is authored here, and no sibling review date is renewed.

The route schema retains inline source links rather than incident-review IDs. These new review IDs and content-addressed observation records provide immutable provenance without introducing another runtime schema. IDs are `source:` plus the first 24 hex characters of SHA-256 over recursively key-sorted compact JSON of `value`. A changed observation must receive a new ID; preserve existing cited values. Exact clocks omitted by the lead stay null rather than being reconstructed from the block height.

```json
{
  "reviewIds": [
    "jtrsy-pharos-route-20261104",
    "jtrsy-pharos-runtime-admission-20261104"
  ],
  "assetId": "jtrsy-anemoy",
  "routeId": "pharos:0xc18e6f730896971a79d748e8dea61067a9bc6040",
  "reviewDate": "2026-11-04",
  "reviewer": "Codex route review using lead-supplied pinned RPC results and retrieved primary source",
  "sourceRefs": [
    "source:baa2cb8d0e6ee8d8cc92b5e6",
    "source:3df61c28982ee3dce6edf6b3",
    "source:11403f1b15fc3d9a25e82a6b"
  ],
  "sourceObservations": [
    {
      "id": "source:baa2cb8d0e6ee8d8cc92b5e6",
      "value": {
        "kind": "onchain-runtime-observation",
        "url": "https://rpc.pharos.xyz",
        "observedAt": "2026-11-04T20:29:46.061999+00:00",
        "head": 22124698,
        "block": {
          "number": 22124683,
          "hash": "0x82e135d6fdc7411cb8038c5eefbee37a3a3885d3023a1d3d3d0b93e1fa65d757",
          "timestamp": 1793824170
        },
        "closingBlock": {
          "number": 22124683,
          "hash": "0x82e135d6fdc7411cb8038c5eefbee37a3a3885d3023a1d3d3d0b93e1fa65d757",
          "timestamp": 1793824170
        },
        "token": "0xc18e6f730896971a79d748e8dea61067a9bc6040",
        "runtimeCodeSha256": "a0dcca3d830ffd0f877005e7018f67f691629ab600bb65809818057c0a76b3a6",
        "rawSupply": "3419937985239",
        "decimals": 6,
        "spokeWard": "1",
        "implementationStorageWord": "0x0000000000000000000000000000000000000000000000000000000000000000"
      }
    },
    {
      "id": "source:3df61c28982ee3dce6edf6b3",
      "value": {
        "kind": "lead-supplied-onchain-observation",
        "url": "https://rpc.pharos.xyz",
        "observationDate": "2026-11-04",
        "observedAt": null,
        "blockTimeSec": null,
        "chainId": 1672,
        "blockNumber": 22133080,
        "blockSelector": "0x151b958",
        "blockHash": "0x6e2fb16cbc6eb5fb1a58737eaaef3678a1623491b298e3018aae4f3d46ced03a",
        "headerBracketMatched": true,
        "provenance": "Decoded read-only RPC results supplied by the lead in this task; exact observation clock and block timestamp were not supplied. Not independently refetched by this sandbox.",
        "spoke": {
          "address": "0xec3582fcdc34078a4b7a8c75a5a3ae46f48525ab",
          "shareTokenDetails": {
            "token": "0xc18e6f730896971a79d748e8dea61067a9bc6040",
            "poolId": "0x0001000000000006",
            "shareClassId": "0x00010000000000060000000000000001"
          },
          "reverseShareToken": "0xc18e6f730896971a79d748e8dea61067a9bc6040",
          "gateway": "0x19a524d03aa94ecee41a80341537bcfcb47d3172",
          "sender": "0xf837a22883e004f705e0d7e1dee08e295df30b27",
          "poolEscrowFactory": "0x5187a505c485e22f0b8a5fbdf69ef1c29c478ce3",
          "hubCall": "reverted; no exposed getter"
        },
        "gatewayAdapter": "0x35c837f0a54b715a23d193e1476bfc9bc30073be",
        "multiAdapter": {
          "localCentrifugeId": 12,
          "remoteCentrifugeId": 1,
          "poolId": "0x0001000000000006",
          "quorum": 2,
          "adapters": [
            "0xd517bc7ba17271a8d87be7355b2523bf5c750295",
            "0x39cf679eb0ac9075cfb5f94930a367ba1557d955"
          ],
          "adapterIndex2": "reverted",
          "threshold": null,
          "recoveryIndex": null,
          "globalPoolSameAdaptersAndQuorum": true
        }
      }
    },
    {
      "id": "source:11403f1b15fc3d9a25e82a6b",
      "value": {
        "kind": "primary-document-and-source-review",
        "accessDate": "2026-11-04",
        "releaseCommit": "6b9d36eabee48728486f377ea2766a5cd233c555",
        "deploymentUrl": "https://docs.centrifuge.io/developer/protocol/deployments/",
        "providerAddressBindings": {
          "0xd517bc7ba17271a8d87be7355b2523bf5c750295": "layerzero",
          "0x39cf679eb0ac9075cfb5f94930a367ba1557d955": "chainlink-ccip"
        },
        "sourceLocations": {
          "Spoke.sol": "src/core/spoke/Spoke.sol: crosschainTransferShares, executeTransferShares, shareTokenDetails, shareToken",
          "HubHandler.sol": "src/core/hub/HubHandler.sol: initiateTransferShares moves the same amount from origin issuance to target issuance",
          "PoolId.sol": "src/core/types/PoolId.sol: centrifugeId = poolId >> 48",
          "MultiAdapter.sol": "src/core/messaging/MultiAdapter.sol: quorum is adapter count; threshold is a separate getter and admission field",
          "ChainlinkAdapter.sol": "src/adapters/ChainlinkAdapter.sol: Chainlink CCIP routing adapter"
        },
        "assertion": "The supplied exact pool/token binding supports the documented burn/mint accounting family. Provider identities are LayerZero and Chainlink CCIP; no confirmation threshold, signer independence or incident clearance is inferred."
      }
    }
  ]
}
```

## Publication Calibration And Cleanup

Current owner: [Safety Scores](../report-cards.md) and [Worker Infrastructure](../worker-infrastructure.md).

### Live-reserve coverage floor — 2026-09-17

The 60% independent-live-reserve floor was calibrated against the production admission map on September 17: 173/212 admitted. The recorded structural rejections were monthly-attestation issuers older than the two-day freshness window, NAV-composition-unverified funds and undeterminable-freshness vaults. That capture explained the broad-feed-failure guard; it is not today's coverage census or a source-freshness policy override.

### Rateability floor — 2026-09-21

The September 21 decision retained an absolute `V9_MINIMUM_RATEABLE_ASSETS = 271` rateable-asset bootstrap floor rather than a fraction of the active registry. A ratio would move with unrelated catalog changes. The decision also required reviewing the constant on the catalog cadence and showing observed and required counts; those durable obligations remain in the current publication contract.

### Workflow experiment — terminal no-go 2026-10-08

The Workflow execution experiment received a terminal no-go decision on October 8. It was never a third authoritative stage. The paired cutover removed the drained heavy class/binding/implementation and observer-only suites; cron no longer triggered instances or neutral observer rows, and mode/status obligations were removed. Canonical publication and accepted replay were unchanged; the shadow-only replay-retention override was removed. Status and resource-deletion receipts remain in git history and [Worker Infrastructure](../worker-infrastructure.md#env-interface).

### Old publication keys and tables — October 7 inspection

The October 7 inspected production target already lacked both old `report-cards:v9-shadow` rollback keys and the four retired pre-activation tables. No pending old-key cleanup was observed there, and migration 0226 did not itself delete those keys. The source paragraph did not include a year. This observation proves nothing about restored or preview databases. Migration lineage and any newly discovered rows still require the current coordinated destructive-cleanup process; the Workflow's private `safety-score-v9:shadow:` prefix is a separate cleanup surface.
