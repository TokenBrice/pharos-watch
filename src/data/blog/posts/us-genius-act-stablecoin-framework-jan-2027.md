The Guiding and Establishing National Innovation for U.S. Stablecoins Act (GENIUS Act, Public Law 119-27) reaches its statutory fallback effective date on January 18, 2027. Signed into law on July 18, 2025, Section 20 of the statute sets the effective date at the earlier of 120 days after qualifying final implementing regulations are issued or 18 months after enactment. Following final implementing rules published by the Office of the Comptroller of the Currency (OCC) on October 23, 2026 (91 FR 67000) and the Federal Deposit Insurance Corporation (FDIC) on December 14, 2026 (91 FR 82356), Pharos tracks the regime in its `final-rules-issued` phase ahead of January 18, 2027.

This guide is informational and sourced from public statutes, Federal Register filings, and issuer disclosures; it is not legal advice. Calendar progression alone does not upgrade any issuer's status on Pharos.

## Statutory pathways for permitted payment stablecoin issuers

The GENIUS Act establishes a federal framework centered on Permitted Payment Stablecoin Issuers (PPSIs). Rather than routing every issuer through a single charter, the statute defines four distinct pathways modeled in Pharos's compliance registry:

1. **Subsidiary of an insured depository institution (`idi-subsidiary`):** A bank or credit-union subsidiary supervised by its primary federal banking regulator (OCC, Federal Reserve, FDIC, or NCUA).
2. **Federally qualified non-bank PPSI (`federal-qualified-nonbank`):** A non-bank entity approved directly at the federal level by the OCC, including national trust bank charters structured for payment stablecoin issuance.
3. **State-qualified issuer (`state-qualified`):** A state-chartered issuer operating under a state regulatory regime certified as substantially similar to the federal framework by the Stablecoin Certification Review Committee (SCRC), subject to statutory capitalization limits above which federal oversight applies.
4. **Foreign-issuer exception (`foreign-registered`):** A non-U.S. issuer operating under a comparable foreign regime that registers with the OCC and satisfies U.S. reserve, supervisory, and lawful-order conditions.

Across the rulemaking cycle from September 2025 through December 2026, federal agencies built out the operational rules for these lanes: Treasury issued its initial ANPRM on September 19, 2025 (90 FR 45159) and proposed state substantial-similarity principles on April 3, 2026 (91 FR 16844); FinCEN and OFAC proposed PPSI AML/CFT and sanctions rules on April 10, 2026 (91 FR 18582); the Federal Reserve published proposed responsibilities and subsidiary application procedures on September 29, 2026 (91 FR 61580 and 91 FR 61346); the SCRC published its interim final procedural rule for state certifications on September 30, 2026 (91 FR 61688); the OCC published its final GENIUS implementing rule on October 23, 2026; and the FDIC published its final rule on issuer applications and standards on December 14, 2026, with PPSI reporting-form comments open through January 13, 2027 (91 FR 82453).

## Where tracked stablecoins stand on Pharos's GENIUS tracker

Because the regime remains in `final-rules-issued` prior to January 18, 2027, all 315 GENIUS-reviewed stablecoins in Pharos currently sit in the Implementation Watch partition on the [GENIUS Act tracker](/compliance/genius-act/):

| GENIUS status | Reviewed coins | Meaning in Pharos |
| --- | --- | --- |
| PPSI Approved / State Qualified | 0 | Requires a regulator-grade source naming this token's issuer after final authorization |
| Official Application Pending | 1 | Public regulator record confirms a filed, pending application (USDA by Anzens Inc., OCC) |
| Issuer Announced Intent | 22 | Issuer or partner disclosures signal a GENIUS pathway without final token-specific approval |
| No Public Authorization Found | 145 | Dated negative-evidence review checked regulator and issuer sources with no filing found |
| Not Applicable | 140 | Reviewed as outside payment-stablecoin scope (securities, deposits, yield wrappers, CDPs) |
| Unknown | 7 | Public legal posture remains unresolved after review |

Pharos applies a strict entity-matching rule: an affiliate's conditional bank charter or state trust license does not automatically authorize a separate legal entity issuing a token today. That distinction explains why major dollar tokens show nuanced postures in Implementation Watch:

- **OCC national trust and bank pathways:** PYUSD and USDP (Paxos Trust Company, N.A.), USAT, USDGO, USDPT, USDTB, and fUSD (Anchorage Digital Bank, N.A.), USD1 (BitGo Bank & Trust, N.A.), and SOFID (SoFi Bank, N.A., `idi-subsidiary`) carry `issuer-announced-intent` signals under OCC supervision. AUSD is issued by Agora Bermuda Limited; a proposed affiliate, Agora National Trust Bank, received preliminary conditional OCC charter approval on September 18, 2026, while pre-opening conditions remain outstanding.
- **State money-transmitter and trust entities:** USDC is currently issued by Circle Internet Financial, LLC under state money-transmitter licenses and NYDFS supervision (affiliate trust charters do not authorize that LLC under GENIUS); RLUSD is issued by Standard Custody & Trust Company, LLC under a NYDFS limited-purpose trust charter; CASH, MUSD, and OUSD are issued by Bridge Building Inc., separate from the conditionally approved Bridge National Trust Bank in organization.
- **Offshore issuers:** USDT is issued by Tether International, S.A. de C.V. under El Salvador's CNAD and shows an `issuer-announced-intent` signal alongside Tether's separate U.S.-facing USAT deployment through Anchorage Digital Bank, N.A.

## Reserve backing, monthly disclosures, and redemption rules

Under the GENIUS Act, a permitted payment stablecoin issuer must maintain 1:1 reserves in eligible high-quality liquid assets (including U.S. currency, insured depository deposits, short-dated Treasury bills of 93 days or less, and qualifying Treasury repurchase agreements), publish a clear redemption policy, and release monthly public reserve composition reports examined by a registered public accounting firm.

Pharos tracks three separate public disclosure signals on every reviewed GENIUS row rather than collapsing them into a single checkmark:

- **Reserve disclosure:** Whether the issuer currently publishes a verifiable public reserve composition page or feed.
- **Redemption policy:** Whether operative holder redemption terms are publicly documented.
- **Monthly attestation:** Whether a published monthly third-party attestation or examination series exists today (a planned future schedule does not count).

Crucially, publishing monthly attestations does not constitute regulatory authorization. Several `issuer-announced-intent` coins (including USDC, PYUSD, USDP, RLUSD, USD1, USAT, and SOFID) already publish all three disclosures, whereas other issuers publish reserve pages and redemption policies without a monthly accounting examination.

## Scope boundaries and yield restrictions

Not every dollar-tracking token on Ethereum or Solana is a payment stablecoin under the GENIUS Act. Pharos classifies applicability before evaluating authorization status, separating `apparent-payment-stablecoin` instruments from four excluded categories:

- **Excluded securities (`excluded-security`):** Tokenized Treasury funds and private-credit fund shares regulated under securities law, such as BUIDL.
- **Excluded deposits (`excluded-deposit`):** Tokenized bank deposits governed by banking deposit law rather than payment-stablecoin issuance.
- **Excluded national currencies (`excluded-national-currency`):** Central bank digital currencies or tokenized sovereign instruments.
- **Non-payment tokens (`non-payment-token`):** Yield-bearing savings wrappers, curated lending vault receipts, commodity tokens (such as DGLD), and overcollateralized DeFi CDPs not offered as regulated 1:1 payment instruments.

The statute's restriction prohibiting permitted payment stablecoin issuers from paying yield or interest solely for holding a payment stablecoin reinforces this boundary. Of the 315 coins reviewed for GENIUS in Pharos, 140 sit in `not-applicable`, reflecting the clear structural split between non-yielding payment tokens and the 107 active yield-bearing stablecoins tracked separately on Pharos's [Yield Intelligence](/yield/) board.

## What changes after January 18, 2027

Reaching January 18, 2027 does not turn an `issuer-announced-intent` record into an approval, and it does not immediately restrict every offshore token overnight. Under Pharos's compliance methodology, advancing `GENIUS_REGIME_STATE` to `effective` requires an explicit reviewed update confirming statutory effectiveness, and individual coins move to `ppsi-approved` or `state-qualified` only when a Federal Register notice, OCC/FDIC/Fed/NCUA release, or state regulator filing names that exact token's issuer.

Digital asset service providers (DASPs) face staged offer-and-sale restrictions under the statute, creating a multi-year transition window after the effective date. Readers tracking which issuers have filed applications, received charters, or maintained monthly accounting examinations can monitor updates on the [GENIUS Act hub](/compliance/genius-act/) and inspect per-coin reserve and control evidence on [Safety Scores](/safety-scores/).
