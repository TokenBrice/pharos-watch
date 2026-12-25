The European Union's Markets in Crypto-Assets Regulation (Regulation (EU) 2023/1114, known as MiCA) enters another operational checkpoint on January 8, 2027, when the European Securities and Markets Authority (ESMA) expects crypto-asset service providers (CASPs) to complete remediation of legacy exposure to non-compliant stablecoins. Ahead of that date, Pharos tracks 250 MiCA-assessed active assets (233 active stablecoins plus 17 tokenized funds, all out of scope), with assessments drawn from ESMA registers, national competent authorities, issuer white papers, and European venue restriction notices.

This guide is informational and source-backed, not legal advice. Statuses reflect reviewed public evidence in Pharos's compliance registry as of December 25, 2026, and missing regime metadata on an unreviewed coin means not assessed rather than authorized or non-compliant.

## How MiCA splits stablecoins into EMTs and ARTs

MiCA divides pegged crypto-assets into two statutory categories under Titles III and IV, both of which have applied across the European Economic Area (EEA) since June 30, 2024:

- **E-money tokens (EMTs, Title IV):** Crypto-assets that purport to maintain a stable value by referencing one official currency, such as EUR, USD, or CHF. Only an authorized EU credit institution or electronic-money institution (EMI) may issue or offer an EMT to the public in the EU, and it must notify its competent authority and publish an Article 51 crypto-asset white paper.
- **Asset-referenced tokens (ARTs, Title III):** Crypto-assets that reference any other value or right, or a combination of official currencies, commodities, or baskets. ART issuance requires a dedicated MiCA authorization (or credit-institution notification) plus reserve and governance rules tailored to multi-asset baskets.

In practice, Pharos's active registry contains zero authorized ARTs. Every one of the 14 MiCA-authorized active stablecoins tracked by Pharos is an EMT referencing a single fiat currency.

## MiCA authorization status across Pharos's registry

Across the 250 active assets assessed under MiCA on the [MiCA compliance hub](/compliance/mica/) (233 active stablecoins and 17 out-of-scope tokenized funds), the distribution is sharply concentrated:

| MiCA status | Assessed assets | Share of assessed | Representative examples |
| --- | --- | --- | --- |
| Authorized (EMT) | 14 | 5.6% | USDC, EURC, EURCV, USDCV, EURE, EURI, USDG, EURAU, CHFAU, EURQ, USDQ, EUROP, EURW, USDSM |
| Pending | 1 | 0.4% | USDM (Moneta, filed with Finanstilsynet) |
| Non-compliant | 35 | 14.0% | USDT, DAI, USDS, USDe, FDUSD, PYUSD, RLUSD, PAXG, XAUT, EURS |
| Out of scope | 200 | 80.0% | LUSD, BOLD, ZCHF, yield wrappers, territorial EEA exclusions, tokenized funds |

Among the 14 authorized EMTs, 13 operate under electronic-money institution (EMI) authorizations and one (EURI, issued by Banking Circle S.A. under Luxembourg's CSSF) operates under a credit-institution license. National supervision is spread across eight European authorities:

- **France (ACPR):** Circle Internet Financial Europe SAS issues USDC and EURC; Société Générale - Forge issues EURCV and USDCV; SALVUS issues EUROP.
- **Germany (BaFin):** AllUnity GmbH issues EURAU and CHFAU.
- **Netherlands (DNB):** Quantoz Payments B.V. issues EURQ and USDQ.
- **Finland (FIN-FSA):** Paxos Issuance Europe Oy issues USDG.
- **Iceland (Central Bank of Iceland):** Monerium ehf issues EURE.
- **Luxembourg (CSSF):** Banking Circle S.A. issues EURI.
- **Lithuania (Bank of Lithuania):** Newrails, UAB issues EURW.
- **Malta (MFSA):** Stable mint Ltd issues USDSM.

Assigning `authorized` in Pharos requires primary-source verification that the registered legal entity issues that exact token, rather than a corporate affiliate. Where ESMA's interim register lists an authorized issuer under `EMT_NO_WP` while white-paper ingestion lags, Pharos requires confirmation across both the national competent-authority register and the issuer's published MiCA Article 51 white paper naming the token.

## Why 200 assessed coins sit out of scope

An `out-of-scope` status is an explicit reviewed classification, not a fallback for missing research. In Pharos's compliance schema, `out-of-scope` rows cannot carry EMT or ART classification fields and arise from three distinct legal boundaries:

1. **Territorial EEA exclusion:** Binding issuer terms prohibit offering or admitting the token to trading in the EU or EEA. Even when a European exchange lists such a token on a regional restriction notice, the exchange is enforcing territorial exclusion rather than proving an unauthorized EU public offering.
2. **No identifiable issuer (Recital 22 and ESMA Q&A 2552):** Immutable, governance-free decentralized protocols such as LUSD and BOLD, as well as protocols backed by a published third-party legal classification memo placing them outside Titles II to IV (such as ZCHF), remain out of scope. By contrast, governance-controlled protocols without primary immutability or legal-exemption evidence (such as DAI, MAI, and FRAX) follow in-force EU venue restriction notices and are recorded as `non-compliant`.
3. **Non-stablecoin instruments:** Tokenized funds and investment wrappers evaluated alongside stablecoins fall outside the EMT and ART issuer perimeter.

## Reserve, redemption, and white-paper obligations

For authorized EMT issuers, MiCA imposes binding balance-sheet and redemption standards that go beyond voluntary attestations:

- **Par redemption right:** EMT holders hold a statutory right to redeem against the issuer at par value at any time in the referenced official currency, without redemption fees unless explicitly permitted under MiCA terms.
- **Segregated reserve custody:** Funds received in exchange for EMTs must be safeguarded under EU e-money rules, with a mandatory share held as deposits in separate EU credit institutions (at least 30% for standard EMTs and 60% for EBA-designated significant EMTs) and the remainder in high-quality liquid financial instruments denominated in the same currency.
- **Prohibition on issuer interest:** MiCA prohibits EMT issuers and CASPs from granting interest or other benefits linked to the length of time a holder holds an EMT, separating regulated payment tokens from yield-bearing savings products.
- **White-paper accountability:** Issuers must publish a standardized white paper describing the legal issuer, token mechanics, redemption terms, risks, and smart-contract technology, and notify their national competent authority prior to public offering.

Authorization under MiCA answers a regulatory-perimeter question rather than replacing independent balance-sheet monitoring. Pharos tracks MiCA standing separately from [Safety Scores](/safety-scores/), where Backing, Exit, and Economic Control evaluate reserve composition, liquidity depth, and contract powers independently.

## The January 8, 2027 ESMA remediation milestone and EEA venues

MiCA rolled out in three phases that are often conflated in market commentary:

1. **June 30, 2024:** Titles III and IV took effect for ART and EMT issuers with no transitional grandfathering for EMTs. Legacy euro tokens whose issuers chose not to seek an EU license exited the market, as documented in Pharos's [EURT regulatory exit case study](/learn/case-studies/eurt-mica-exit-2024/).
2. **December 30, 2024:** Title V took effect for CASPs, initiating national transitional windows that allowed existing service providers to operate while applying for MiCA authorization.
3. **July 1, 2026:** The longest national CASP grandfathering windows under Article 143(3) expired, as ESMA confirmed on June 23, 2026.

The January 8, 2027 milestone is ESMA's remediation checkpoint for CASPs handling residual legacy exposure to non-compliant stablecoins across EEA platforms. For traders, treasuries, and DeFi protocols operating in Europe, the practical consequence is liquidity segmentation: EEA-regulated exchanges restrict spot trading pairs and custody offerings for the 35 non-compliant active coins (including USDT, FDUSD, and USDe) while routing regulated euro and dollar rails through the 14 authorized EMTs.

To verify token-level registers, white papers, and competent-authority links, use the [MiCA compliance hub](/compliance/mica/) or filter across both EU and U.S. regimes on the [Compliance Tracker](/compliance/).
