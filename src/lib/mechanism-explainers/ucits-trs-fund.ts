import type { ArchetypeContent } from "./types";

export const content: ArchetypeContent = {
  archetype: "ucits-trs-fund",
  lastChecked: "2026-12-26",
  sources: [
    {
      label: "Spiko SICAV prospectus",
      href: "https://cdn.spiko.finance/legal_docs/EN/Prospectus_Spiko_SICAV_EN.pdf",
    },
    {
      label: "Spiko and Amundi on SAFO’s investment strategy",
      href: "https://www.spiko.io/blog/spiko-amundi-safo",
    },
  ],
  headline: "Own a fund share, not a cash reserve claim",
  subtitle:
    "Physical securities and total-return swaps can target a cash-like return without turning the portfolio into Treasury bills.",
  lead: [
    "A tokenized UCITS total-return-swap (TRS) fund share represents a proportional legal interest in an identified Undertakings for Collective Investment in Transferable Securities sub-fund and share class. Rather than holding short-dated government bills directly, the fund owns a substitute basket of physical securities, which can include equities, corporate or sovereign bonds, and money-market instruments, and exchanges the return of that basket for a target overnight cash benchmark through one or more total-return swaps with bank counterparties. The on-chain token records ownership of the share class across permitted registers; it is not a dollar sitting in a segregated bank account, and it does not convey direct ownership of individual portfolio securities.",
    "Because the economic return relies on a swap overlay rather than the native cash flows of the physical basket, the risk profile splits across two separate balance sheets. The fund's true economic inventory spans physical securities, signed derivative mark-to-market positions, cash, liabilities, and any unswapped money-market sleeves. Gross physical asset values, swap notionals, and posted collateral cannot be added together or treated as interchangeable. A published daily share-class NAV is the subscription and redemption price declared by the administrator, not a substitute for an independently audited reconciliation of every portfolio sleeve, derivative mark, and liability across all share classes and blockchain registers.",
  ],
  howItWorks: [
    {
      id: "fund-subscription",
      title: "Subscribe to a share class",
      body: "An eligible investor completes KYC/AML onboarding through the fund's transfer agent or tokenization platform and subscribes into a specific currency share class identified by its ISIN. For example, the French AMF-authorized Spiko Amundi Overnight Swap Fund (UCITS SICAV sub-fund SCV20260075) issues separate USD, EUR, GBP, and CHF accumulating share classes (including FR0014015LE1 for USD and FR0014015LG6 for CHF) across multiple native blockchain registers with five share decimals. Exact prospectus and key information document (KID) terms govern investor eligibility, transfer permissions, and order cutoffs such as 15:00 Paris time.",
    },
    {
      id: "physical-and-derivative-book",
      title: "Physical securities plus TRS",
      body: "The investment manager deploys subscription proceeds into a physical portfolio of transferable securities held at an appointed depositary bank (such as CACEIS Bank in the Spiko/Amundi structure) and enters into total-return swaps with one or more institutional counterparties (such as BNP Paribas). Under the swap, the fund pays the performance of the physical basket and receives the target overnight reference rate plus or minus any contractual spread. Cash balances or money-market UCITS sleeves may sit outside the swap overlay. Counterparty collateralization, daily reset mechanics, and legally enforceable netting require separate primary-source verification beyond the headline UCITS label.",
    },
    {
      id: "share-class-nav",
      title: "Tokenized fund units",
      body: "The fund administrator calculates and publishes a daily share-class NAV that reflects accrued benchmark return net of management fees and expenses. Shares are accumulating rather than par-pegged, so the token price drifts upward over time when overnight rates are positive rather than holding $1.00. Ordinary redemptions execute at the next published NAV and settle on a business-day schedule (such as D+1 when the relevant currency market is open), subject to prospectus gates, swing pricing, or temporary suspensions rather than an unconditional instant 1:1 cash rail.",
    },
  ],
  riskProfile: [
    {
      headline: "Incomplete hedge or portfolio reconciliation",
      body: "A prospectus mandate describing portfolio-wide total-return swaps is not proof that 100% of current net assets are hedged at every valuation point. Unswapped cash or money-market sleeves, accrued liabilities, valuation timing differences between physical securities and swap resets, and currency hedging legs across multi-currency share classes can alter economic exposure. In inventory feeds that publish signed equity, swap, and cash lines, negative derivative marks represent liabilities owed to the swap counterparty and must never be normalized into positive reserve weights.",
    },
    {
      headline: "Counterparty default and substitute-basket exposure",
      body: "If a swap counterparty defaults or fails to post variation margin, the fund is left holding its physical substitute basket, which may consist of equities or longer-duration bonds denominated in currencies different from the share class. Daily unwind clauses and UCITS counterparty exposure caps (such as the 10% net counterparty risk limit for credit institutions under UCITS rules) reduce unsecured swap exposure, but they do not eliminate gap risk, collateral liquidation slippage, or settlement delay during acute bank stress. Enforceable close-out netting, collateral eligibility, and reuse limits must be scoped from legal documentation and current collateral reports.",
    },
    {
      headline: "Shared sub-fund redemption gates and liquidity terms",
      body: "Redemption limits typically apply at the sub-fund level rather than per token or per blockchain register. In the Spiko SICAV prospectus for the SAFO sub-fund, the management company may cap redemptions whenever net requests reach 25% of sub-fund net assets across all share classes combined, for up to 20 valuation days over a rolling three-month period, with unexecuted portions carried forward without priority. Swing pricing or temporary suspension of NAV calculations can further delay or reprice exits when underlying securities or swap unwinds face market stress.",
    },
    {
      headline: "Custody layers and audit-scope gaps",
      body: "UCITS authorization, a regulated depositary, and a named statutory auditor are structural guardrails, not automatic proof of current all-register reconciliation. Semiannual financial disclosures filed with national regulators are typically unaudited interim statements rather than signed audit opinions, and they rarely reconcile on-chain supply across eight or more native blockchain registers to the transfer agent's master ledger on a daily basis. Failures can occur independently at the asset manager, depositary, transfer agent, swap counterparty, or on-chain whitelist controller.",
    },
  ],
  representativeCoins: [],
  variations: [
    {
      id: "unswapped-sleeves",
      title: "Partially unswapped portfolios",
      body: "Many UCITS TRS sub-funds permit an unswapped sleeve of cash deposits or money-market fund units alongside the swapped securities basket to manage daily subscription and redemption flows. The existence of a cash sleeve does not reveal what share of the live book sits inside versus outside the swaps; a complete signed asset-and-liability inventory is required to measure actual hedged coverage.",
    },
    {
      id: "multi-currency-share-classes",
      title: "Multi-currency share classes on one sub-fund",
      body: "A single UCITS sub-fund commonly issues USD, EUR, GBP, and CHF accumulating share classes backed by the same underlying asset pool, using share-class-specific swap legs or FX overlays to deliver each currency's overnight rate. Because assets and redemption gates are administered at the sub-fund level, heavy outflows in one currency class can trigger gates or swing pricing that affect holders in every other currency class.",
    },
    {
      id: "multi-register-tokenization",
      title: "Multi-register tokenized fund shares",
      body: "Tokenized UCITS shares are often deployed natively across multiple blockchains (such as Ethereum, Arbitrum, Base, Polygon, Starknet, Stellar, Etherlink, and Solana in the Spiko SICAV design, whose standalone SAFO, EURSAFO, GBPSAFO, and CHFSAFO classes were delisted from active Pharos stablecoin tracking in November 2026 under listing policy 2.0 because no active stablecoin linked them as reserve backing). Each chain holds a local share register, so verifying total liabilities requires reconciling every native register against the fund administrator's share-class total.",
    },
  ],
  whatToWatch: [
    "Exact fund UUID, share-class ISIN, and legal prospectus terms rather than relying on a brand name or ticker alone.",
    "Signed portfolio inventory lines: negative total-return-swap marks are liabilities and must never be counted as positive backing.",
    "Swap counterparty concentration, variation-margin collateral composition, and whether collateral is segregated or rehypothecated.",
    "Sub-fund-level redemption gate thresholds, rolling gate day limits, swing-pricing clauses, and D+1 or longer currency-market settlement dependencies.",
    "Distinction between unaudited semiannual regulatory filings and signed annual audit opinions reconciled against every on-chain share register.",
    "Bounded unknown components remain charged in Pharos Backing reviews even when a share-class totals API reports zero unmapped reserve slices.",
  ],
  crossLinks: [
    {
      href: "/methodology/#safety-scores-methodology",
      label: "Safety Scores: reserve quality and local mechanism risk",
    },
    {
      href: "/learn/mechanisms/tbill/",
      label: "Compare tokenized Treasury bill funds",
    },
    {
      href: "/learn/mechanisms/rwa-credit-fund/",
      label: "Compare tokenized private credit funds",
    },
    {
      href: "/learn/mechanisms/synthetic-delta-neutral/",
      label: "Compare other hedged derivative designs",
    },
  ],
};
