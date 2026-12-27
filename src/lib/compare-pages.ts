import {
  BACKING_LABELS_SHORT,
  GOVERNANCE_LABELS,
  GOVERNANCE_PROSE_LABELS,
  LIABILITY_RECONCILIATION_LABELS,
  PEG_LABELS,
  PROOF_ASSURANCE_METHOD_LABELS,
  PROOF_ASSURANCE_SCOPE_LABELS,
  REDEMPTION_HOLDER_ELIGIBILITY_LABELS,
  getProfilePegLabel,
  getFreezeStatusLabel,
  getProofOfReservesLabel,
  getProofOfReservesStyle,
  lacksVerifiedReserveReport,
} from "@shared/lib/classification";
import { BACKING_DESCRIPTORS } from "@shared/lib/classification/descriptors";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { FROZEN_IDS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveDefaultHolderEligibility } from "@shared/lib/redemption-backstop-configs/shared";
import type { RedemptionBackstopConfig, ReviewedRedemptionTerms } from "@shared/lib/redemption-backstop-configs/shared";
import { COMPACT_REDEMPTION_FEE_TERMS } from "@shared/lib/redemption-backstop-configs";
import type { RedemptionDocSourceSupport } from "@shared/types/redemption";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { describeTrackedChains } from "@shared/lib/stablecoins/deployment-counts";
import { STATIC_COMPARE_PAIRS, buildComparePrefillUrl, buildStaticComparisonSlug } from "@/lib/compare-links";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { composeDescription, normalizeWhitespace } from "@/lib/page-metadata";
import { getCurrentRedemptionConfig } from "@/lib/redemption-review-currency";
import { buildRegulatoryStandingView } from "@/lib/regulatory-standing";
import { formatSafetyQualifierSuffix, getSnapshotSafetyAssessment, type SnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { projectCustodyClientSummary } from "@/lib/stablecoin-detail-custody-client";
import { stripTermMarkup } from "@/lib/term-markup";
import { buildStablecoinUrl } from "@shared/lib/urls";

interface StaticComparisonPage {
  slug: string;
  href: string;
  title: string;
  shortTitle: string;
  description: string;
  intro: string;
  summary: string;
  left: StablecoinMeta;
  right: StablecoinMeta;
  editorial?: ComparisonEditorial;
}

interface ComparisonEditorial {
  updatedAt: string;
  sourcesCheckedAt: string;
  summary?: string;
  safetyAnswer?: string;
  marketAnswer?: string;
  intro: string;
  answer: string;
  sections: {
    question: string;
    answer: string;
    sources: { label: string; href: string }[];
  }[];
}

const COMPARISON_EDITORIAL: Record<string, ComparisonEditorial> = {
  "usdc-circle-vs-usds-sky": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "Circle's USDC and Sky's USDS both target one US dollar. Circle issues USDC against cash and cash-equivalent reserves. USDS shares Sky's collateral system with DAI and uses onchain swaps to support its peg.",
    answer: "Eligible USDC holders can redeem with Circle under the applicable issuer terms. USDS holders can use Sky's Peg Stability Module to swap into USDC, subject to liquidity. Holding USDS therefore adds exposure to Sky's collateral and swap contracts, even when the exit asset is USDC.",
    sections: [
      {
        question: "Where does the USDS-to-USDC swap get its liquidity?",
        answer: "Sky routes the swap through its LitePSM and DAI converter. The swap draws on the module's USDC balance, which USDS and DAI share. Redeeming the USDC received in the swap for bank dollars is a separate step under Circle's terms.",
        sources: [
          { label: "Sky: protocol token routes", href: "https://developers.skyeco.com/quick-start/protocol-token-routes/" },
          { label: "Sky: LitePSM", href: "https://developers.skyeco.com/guides/psm/litepsm/" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
        ],
      },
    ],
  },
  "usdt-tether-vs-ausd-agora": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "Tether's USDT and Agora Dollar (AUSD) target one US dollar through separate issuer reserves. Tether reports a broader reserve mix, while Agora Bermuda issues AUSD through a segregated account.",
    answer: "Tether reports Treasuries alongside holdings such as precious metals, Bitcoin and secured loans. Agora's disclosed reserve structure includes its interest in the Agora Reserve Fund LP, plus directly held cash and stablecoins. The reserve mix and legal structure differ even though both tokens quote in dollars.",
    sections: [
      {
        question: "What do the reserve disclosures cover?",
        answer: "Tether publishes quarterly reserve reports for its issuer. Agora publishes monthly AUSD reserve reports. Agora Bermuda's terms describe which assets are held through its segregated account and how eligible customers can redeem, including circumstances where settlement may be in kind.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Agora: AUSD reserve reports", href: "https://docs.agora.finance/developer/transparency" },
          { label: "Agora Bermuda: terms of use", href: "https://static.agora.finance/termsofuse.pdf" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usdg-paxos": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "USDT and Global Dollar (USDG) target one US dollar. Tether publishes its own reserve disclosures, while USDG has Paxos issuance arrangements in Singapore and the EU.",
    answer: "USDT's direct exit runs through Tether and its published redemption minimum. For USDG, the applicable Paxos entity and terms govern direct redemption. That distinction matters for a holder moving from tokens to a bank account.",
    sections: [
      {
        question: "Which terms govern direct redemption?",
        answer: "Tether publishes a US$100,000 minimum redemption amount. Paxos documents USDG redemption for verified customers subject to the applicable terms, and its EU whitepaper sets out the separate terms for EU issuance. An exchange trade is a separate exit route from direct redemption.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Paxos: dollar stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
          { label: "Paxos: USDG EU whitepaper", href: "https://www.paxos.com/terms-and-conditions/usdg-eu-whitepaper" },
        ],
      },
    ],
  },
  "rlusd-ripple-vs-usdc-circle": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "Ripple USD (RLUSD) and Circle's USDC both target one US dollar. Their reserves sit under different arrangements, and each issuer sets its own direct redemption terms.",
    answer: "Ripple describes RLUSD backing as dollar deposits, cash equivalents and short-term U.S. Treasuries held in segregated accounts. Circle holds USDC backing in the BlackRock-managed Circle Reserve Fund and in segregated bank accounts. Ripple and Circle each govern access to their own redemption routes.",
    sections: [
      {
        question: "How does a holder access direct redemption?",
        answer: "Ripple's user terms describe conditions for redeeming RLUSD with the issuer, including applicable customer agreements. Circle's USDC terms distinguish eligible Circle Mint account holders from other holders. In the EEA, Circle publishes separate terms and a MiCA redemption policy.",
        sources: [
          { label: "Ripple: RLUSD product and reserves", href: "https://ripple.com/products/stablecoin/" },
          { label: "Ripple: RLUSD user terms", href: "https://ripple.com/legal/stablecoin/" },
          { label: "Circle: USDC product and reserves", href: "https://www.circle.com/usdc" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usdc-circle": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "Tether's USDT and Circle's USDC both target one US dollar. Their reserve assets, reporting schedules and direct redemption terms differ.",
    answer: "Tether discloses Treasuries and cash equivalents alongside assets such as precious metals, Bitcoin and secured loans. Circle holds most USDC reserves in a government money market fund, with the remainder in cash at banks. Direct conversion into bank dollars depends on the issuer terms for each token.",
    sections: [
      {
        question: "How do the reserve disclosures and redemption terms differ?",
        answer: "Tether publishes quarterly reserve reports and lists a US$100,000 minimum for direct redemption. Circle publishes monthly USDC reserve reports. Its U.S. terms distinguish eligible Circle Mint customers from other holders, and Circle Europe sets out separate EEA terms.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usds-sky": {
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "USDT targets one dollar through Tether's issuer reserves and redemption service. USDS targets the same dollar through Sky's protocol collateral, which it shares with DAI.",
    answer: "Verified Tether customers can request direct fiat redemption under Tether's terms. Sky's onchain USDS exit into USDC relies on the liquidity in its Peg Stability Module. Users swapping USDS therefore depend on both Sky's contracts and the available USDC balance.",
    sections: [
      {
        question: "What limits the two exit routes?",
        answer: "Tether publishes a US$100,000 minimum direct redemption amount. Sky's USDS-to-USDC route uses the same LitePSM liquidity as DAI, so available USDC in the module constrains swap capacity. A swap into USDC leaves a separate step to obtain bank dollars.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Sky: protocol token routes", href: "https://developers.skyeco.com/quick-start/protocol-token-routes/" },
          { label: "Sky: LitePSM", href: "https://developers.skyeco.com/guides/psm/litepsm/" },
        ],
      },
    ],
  },
  "brla-brla-digital-vs-brz-transfero": {
    updatedAt: "2026-12-23",
    sourcesCheckedAt: "2026-12-23",
    intro: "Avenia's BRLA and Transfero's BRZ both target one Brazilian real. Avenia documents payouts through PIX, while Transfero describes BRZ redemption through regulated partners.",
    answer: "Avenia's terms describe verified-customer access and PIX payouts to matching account-holder details for BRLA. Transfero describes a partner-based redemption route for BRZ. BRZ's holder terms set no issuer redemption fee, but give no maximum end-to-end fiat payout time.",
    sections: [
      {
        question: "What can a holder verify about cashing out to reais?",
        answer: "Avenia's terms describe normal settlement within two business days, with exceptions for external delays. Transfero's BRZ page describes the redemption channel through partners. BRZ's holder terms, effective December 15, 2026, set no issuer redemption fee; other distributors may charge their own.",
        sources: [
          { label: "Avenia: platform terms and PIX payouts", href: "https://app.avenia.io/Avenia-TC.pdf" },
          { label: "Transfero: BRZ backing and redemption", href: "https://transfero.com/brz-stablecoin" },
          { label: "BRZ Holder Terms v1.0", href: "https://framerusercontent.com/assets/liBuAfH3bbfKKLQtqzlgsZJQ8.pdf" },
        ],
      },
    ],
  },
  "usdc-circle-vs-usdg-paxos": {
    updatedAt: "2026-12-26",
    sourcesCheckedAt: "2026-12-26",
    intro: "Circle issues USDC. Paxos issues Global Dollar (USDG) through entities in Singapore and Finland. Both target one US dollar and both have EU issuers under MiCA.",
    summary: "For a cross-chain payment, check whether both networks support native USDC transfers through Circle’s CCTP. For a USDG balance on an exchange, check who receives the network rewards and how much you can sell near par.",
    safetyAnswer: "Check which issuer would handle your redemption, the date and scope of its reserve report, and the depth of the market where you would sell. The Paxos Trust charter and Circle’s EU authorization apply to specific entities. Neither guarantees a market price of one dollar.",
    marketAnswer: "Open the live USDC vs USDG comparison for liquidity, peg history and Safety Scores. Before moving funds, confirm that your destination accepts the exact token and chain you plan to use. Check USDG liquidity separately on that chain.",
    answer: "Circle’s Cross-Chain Transfer Protocol (CCTP) moves native USDC between supported chains by burning on one and minting on the other. The Global Dollar Network shares USDG reserve income with participating platforms. Holding USDG alone gives you no automatic share of those rewards.",
    sections: [
      {
        question: "Does the Paxos national trust charter cover USDG?",
        answer: "The OCC’s national trust charter decision for Paxos Trust requires a separate written non-objection before the US bank can offer USDG through the multi-jurisdictional platform. The named issuers are Paxos Digital Singapore and Paxos Issuance Europe Oy. In the EU, both USDG and USDC are MiCA e-money tokens (EMTs). Circle Internet Financial Europe SAS issues USDC there.",
        sources: [
          { label: "OCC: Paxos Trust decision, condition 4", href: "https://occ.gov/news-issuances/news-releases/2025/nr-occ-2025-125e.pdf" },
          { label: "Paxos: USDG EU white paper", href: "https://www.paxos.com/terms-and-conditions/usdg-eu-whitepaper" },
          { label: "Circle: USDC MiCA white paper", href: "https://www.circle.com/fr/legal/mica-usdc-whitepaper" },
        ],
      },
      {
        question: "How do partner rewards and cross-chain transfers affect liquidity?",
        answer: "The Global Dollar Network pays partners for activity such as holding and minting USDG. Each platform sets its own customer rewards. CCTP lets a USDC holder move funds to another supported chain without trading through a bridge pool. For either token, check the destination venue’s order book or pool depth for your trade size.",
        sources: [
          { label: "Global Dollar Network: partner economics", href: "https://globaldollar.com/" },
          { label: "Circle: CCTP transfers", href: "https://developers.circle.com/cctp" },
        ],
      },
      {
        question: "What backs each token, and who can redeem it?",
        answer: "Circle reports bank deposits, short-term Treasuries and overnight reverse repos, including assets in the Circle Reserve Fund. Paxos reports government money market funds, Treasury bills and deposits for USDG. Direct redemption depends on the issuer terms that apply to your account and jurisdiction. Selling on an exchange depends on its buyers.",
        sources: [
          { label: "Circle: reserves", href: "https://www.circle.com/transparency" },
          { label: "Paxos: USDG reports", href: "https://www.paxos.com/transparency/usdg" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Paxos: stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
        ],
      },
    ],
  },
  "usdc-circle-vs-ousd-open-standard": {
    updatedAt: "2026-12-26",
    sourcesCheckedAt: "2026-12-26",
    intro: "USDC is Circle’s dollar stablecoin. Open USD (OUSD) is the payment token Bridge Building Inc. issues for Open Standard. Origin Dollar (OUSD) is a separate, yield-bearing token from Origin Protocol.",
    summary: "Open USD launched on Base, Ethereum, Solana and Tempo. Check the contract against Open Standard’s list before sending OUSD. A matching ticker alone cannot distinguish Open USD from Origin Dollar.",
    answer: "USDC and Open USD both target one US dollar. Circle offers USDC redemption through Circle Mint for eligible customers. Open Standard advertises fee-free 1:1 minting and redemption for businesses through Bridge, which requires onboarding and compliance checks. An exchange may quote a different price.",
    sections: [
      {
        question: "Which OUSD does this comparison cover?",
        answer: "Open Standard publishes the contract addresses for Open USD on each launch network. Bridge issues the tokens, and participating businesses can earn rewards for the supply and activity they bring. Origin Protocol’s Origin Dollar uses the same OUSD symbol and a separate yield strategy.",
        sources: [
          { label: "Open Standard: launch contracts and partner rewards", href: "https://joinopenstandard.com/blog/ousd-is-live" },
          { label: "Origin Protocol: Origin Dollar", href: "https://www.originprotocol.com/ousd" },
        ],
      },
      {
        question: "What do the reserve reports cover?",
        answer: "Circle publishes monthly USDC examinations covering bank deposits and assets such as Treasuries and overnight reverse repos. Bridge’s Open USD dashboard reports cash and Treasury holdings. EY examined the August 31, 2026 balances, before the September 30 launch. Its findings apply only to that earlier supply.",
        sources: [
          { label: "Circle: USDC reserve reports", href: "https://www.circle.com/transparency" },
          { label: "Bridge: Open USD reserves", href: "https://reserves.bridge.xyz/ousd" },
          { label: "EY: August 31 Open USD examination", href: "https://reserves.bridge.xyz/attestations/ousd/2026/ousd_attestation_2026_08.pdf" },
        ],
      },
      {
        question: "Can I redeem either token from my wallet?",
        answer: "Wallet ownership alone does not establish direct access. Circle sets eligibility and fee terms for Circle Mint and publishes a separate MiCA redemption policy for the EEA. Bridge requires an eligible user account and allows two business days to process a compliant order after acceptance, subject to delays beyond its control. Network and banking charges can still apply.",
        sources: [
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Bridge Building Inc.: redemption rights", href: "https://www.bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc" },
          { label: "Open Standard: mint and burn terms", href: "https://joinopenstandard.com/blog/ousd-is-live" },
        ],
      },
    ],
  },
  "usde-ethena-vs-susde-ethena": {
    updatedAt: "2026-09-06",
    sourcesCheckedAt: "2026-09-06",
    intro: "USDe is Ethena's synthetic dollar. sUSDe represents USDe deposited in Ethena's staking vault, where distributed rewards accrue to the vault share. The distinction is the staking layer and its exit mechanics, not two independent reserve systems.",
    answer: "sUSDe adds a reward-accruing vault position on top of USDe. It retains exposure to the underlying USDe system and adds staking-contract and unstaking constraints. Its value in USDe can rise as rewards accrue, so a price above one dollar is not automatically a peg premium.",
    sections: [
      {
        question: "Why can one sUSDe be worth more than one USDe?",
        answer: "Ethena's staking vault receives USDe rewards. Those rewards increase the USDe represented by each sUSDe share instead of requiring the token balance to grow. Compare sUSDe's market price with its current redeemable USDe value, then account for USDe's own dollar price. A fixed one-dollar comparison misses the accrued rewards.",
        sources: [
          { label: "Ethena: staking USDe", href: "https://docs.ethena.fi/solution-design/staking-usde" },
        ],
      },
      {
        question: "How do the exit routes and risks differ?",
        answer: "Ethena documents an unstaking cooldown before the resulting USDe can be withdrawn; the duration is configurable, so check the current setting before unstaking. Selling sUSDe on a secondary market instead depends on available liquidity and price. Both tokens remain exposed to Ethena's underlying funding, custody and exchange risks. Staking rewards do not remove those exposures or guarantee a return.",
        sources: [
          { label: "Ethena: staking controls", href: "https://docs.ethena.fi/solution-design/staking-usde/staking-key-functions" },
          { label: "Ethena: underlying system risks", href: "https://docs.ethena.fi/solution-overview/risks" },
        ],
      },
    ],
  },
  "paxg-paxos-vs-xaut-tether": {
    updatedAt: "2026-09-06",
    sourcesCheckedAt: "2026-09-06",
    intro: "PAX Gold (PAXG) and Tether Gold (XAUT) represent exposure to physical gold rather than a fixed US dollar. Each issuer describes one token as representing one fine troy ounce. Custody, allocation records and redemption conditions distinguish the two products.",
    answer: "PAXG and XAUT share a gold reference, but their issuers and delivery arrangements differ. Paxos describes allocated gold held in London vaults; Tether Gold provides physical delivery in Switzerland under its redemption terms. Neither token is a dollar-stable substitute: its dollar value moves with gold as well as any token-market discount or premium.",
    sections: [
      {
        question: "What gold claim does each token represent?",
        answer: "Paxos describes PAXG as ownership of one fine troy ounce of allocated gold held in London vaults, with a wallet-based allocation lookup. Tether Gold's terms describe an undivided fine troy ounce within a specific bar. Allocation records help identify the backing, but holders still depend on the issuer and physical custody arrangements; a token transfer does not deliver a gold bar.",
        sources: [
          { label: "Paxos: PAX Gold and allocation lookup", href: "https://www.paxos.com/pax-gold" },
          { label: "Tether Gold: ownership and redemption terms", href: "https://gold.tether.to/legal/" },
        ],
      },
      {
        question: "Can a small holder redeem either token for physical gold?",
        answer: "Fractional token ownership should not be confused with fractional-bar delivery. Paxos describes redemption for Good Delivery bullion bars and a USD route at market prices. Tether Gold makes physical redemption subject to verification, minimum size and fees, with delivery in Switzerland or a broker-assisted potential sale. Check current minimums, fees and destination restrictions before treating physical redemption as an available exit.",
        sources: [
          { label: "Paxos: PAXG redemption options", href: "https://www.paxos.com/pax-gold" },
          { label: "Tether Gold: redemption conditions", href: "https://gold.tether.to/legal/" },
        ],
      },
    ],
  },
  "usde-ethena-vs-usds-sky": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ethena's USDe and Sky's USDS both target one US dollar without operating a traditional bank-deposit reserve model. USDe pairs a liquid-cash and lending basket with delta-hedged crypto positions, while USDS shares Sky's on-chain collateral book with DAI.",
    answer: "USDe restricts direct primary-market minting and redemption to whitelisted participants using Ethena's off-chain RFQ desk, leaving ordinary holders to trade on secondary markets. USDS offers permissionless on-chain swaps into USDC through Sky's LitePSM, capped by the module's shared USDC balance. Each token routes through a different custody, pricing and exit structure.",
    sections: [
      {
        question: "How do the backing systems and custody models differ?",
        answer: "Ethena backs USDe with a Liquid Cash basket alongside BTC and ETH collateral held through off-exchange custodians and hedged with short perpetual futures on centralized exchanges. Sky backs USDS with the same protocol balance sheet as DAI, spanning LitePSM USDC, Spark lending, Grove RWA positions and crypto vaults. Ethena publishes a real-time dashboard alongside monthly assets-only custodian reports, whereas Sky exposes on-chain accounting for its modules.",
        sources: [
          { label: "Ethena: off-exchange settlement", href: "https://docs.ethena.fi/backing-custody-and-security/overview/off-exchange-settlement-in-detail" },
          { label: "Ethena: transparency dashboard", href: "https://app.ethena.fi/dashboards/transparency" },
          { label: "Sky: USDS and shared DAI book", href: "https://developers.skyeco.com/protocol/tokens/usds/" },
        ],
      },
      {
        question: "Who can exit directly at par, and into what asset?",
        answer: "Only whitelisted primary-market participants can redeem USDe directly with Ethena for stablecoins such as USDT or USDC under Ethena's terms, which pass through gas and execution costs and leave off-chain pricing discretion; the redemption fee varies by asset and account. Any USDS holder can swap on-chain into USDC through Sky's LitePSM wrapper and DAI converter at zero protocol fee, subject to the shared USDC balance. Neither route pays out bank dollars directly without a subsequent issuer redemption step.",
        sources: [
          { label: "Ethena: peg arbitrage mechanism", href: "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism" },
          { label: "Ethena: USDe terms and conditions", href: "https://docs.ethena.fi/resources/usde-terms-and-conditions" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usde-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and Ethena's USDe both target one US dollar through distinct reserve architectures. Tether holds a centralized balance sheet led by U.S. Treasury bills, while Ethena combines stablecoin and lending allocations with delta-hedged crypto collateral.",
    answer: "Verified Tether customers can request direct fiat redemption under Tether's published minimum and fee schedule. Ethena limits direct USDe redemption to whitelisted primary-market participants settling in stablecoins such as USDT or USDC rather than bank wire. USDT carries direct issuer freeze controls on-chain, whereas Ethereum USDe relies on upstream backing custody and derivatives venues.",
    sections: [
      {
        question: "What distinguishes Tether's fiat exit from Ethena's primary market?",
        answer: "Tether publishes a US$100,000 minimum for direct USD redemption alongside a 0.10% fee with a US$1,000 floor, supported by quarterly BDO Italia reserve reports. Ethena's direct mint and redemption route is closed to retail holders and settles into stablecoins through whitelisted market makers at a fee that varies by output asset and account. Secondary-market holders of either token depend on exchange or DEX depth when sizing an exit.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Ethena: peg arbitrage mechanism", href: "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism" },
          { label: "Ethena: USDe terms and conditions", href: "https://docs.ethena.fi/resources/usde-terms-and-conditions" },
        ],
      },
    ],
  },
  "usdc-circle-vs-usde-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and Ethena's USDe both target one US dollar under contrasting regulatory and reserve models. Circle backs USDC with short-term U.S. Treasuries, reverse repos and bank cash, while Ethena runs a synthetic dollar using liquid-cash strategies and hedged crypto.",
    answer: "Circle issues USDC under U.S. state money-transmission oversight and EU MiCA authorization, with monthly Deloitte examinations covering both assets and liabilities. Ethena operates from the British Virgin Islands with a real-time transparency dashboard and monthly assets-only custodian reports. Direct USDC redemption reaches bank dollars through Circle Mint, while whitelisted USDe redemptions settle into stablecoins.",
    sections: [
      {
        question: "How do reserve assurance and redemption access compare?",
        answer: "Circle holds most USDC reserves in the BlackRock-managed Circle Reserve Fund custodied at BNY Mellon, plus segregated bank accounts, and publishes monthly Deloitte examination reports. Ethena holds backing across stablecoins, lending strategies and off-exchange custodians hedging crypto collateral on derivatives venues, with direct redemption limited to whitelisted participants. Circle also maintains on-chain blocklist controls, while USDe's freeze exposure is upstream through its custodians and stablecoin holdings.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Ethena: off-exchange settlement", href: "https://docs.ethena.fi/backing-custody-and-security/overview/off-exchange-settlement-in-detail" },
          { label: "Ethena: underlying system risks", href: "https://docs.ethena.fi/solution-overview/risks" },
        ],
      },
    ],
  },
  "usdt-tether-vs-dai-makerdao": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and MakerDAO's DAI both target one US dollar, one through a centralized issuer balance sheet and the other through Sky's on-chain vault and stability-module architecture. Their freeze controls, disclosures and exit paths operate on separate rails.",
    answer: "USDT holders rely on Tether's reserves and quarterly attestations, with verified customers accessing direct fiat redemption above Tether's published minimum. DAI holders can swap permissionlessly into USDC through Sky's LitePSM, limited by the USDC balance shared with USDS. Canonical Ethereum DAI has no direct holder blacklist function, though its backing carries upstream freeze exposure.",
    sections: [
      {
        question: "How do direct exits and freeze controls differ?",
        answer: "Tether documents a US$100,000 direct redemption minimum and retains on-chain authority to freeze individual USDT addresses. DAI's on-chain exit runs through Sky's LitePSM into USDC at zero module fee under reviewed documentation, which still requires a separate step under Circle's terms to reach bank dollars. Because DAI's collateral includes USDC and RWA allocations, upstream counterparty controls remain relevant even without a native DAI blacklist.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Tether: legal terms", href: "https://tether.to/en/legal/" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
          { label: "MakerDAO: protocol documentation", href: "https://docs.makerdao.com/" },
        ],
      },
    ],
  },
  "usdc-circle-vs-dai-makerdao": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and MakerDAO's DAI both target one US dollar, yet DAI relies on USDC as a primary on-chain liquidity anchor. Circle backs USDC directly with Treasuries, repos and cash, while DAI draws on Sky's shared collateral book.",
    answer: "Eligible Circle Mint customers can redeem USDC directly for bank dollars under Circle's terms, with separate MiCA rules in the EEA. DAI holders exit on-chain into USDC via Sky's LitePSM, subject to the module's available USDC balance shared with USDS. Holding DAI adds smart-contract, governance and allocator-credit exposure on top of its USDC swap dependency.",
    sections: [
      {
        question: "Why does DAI's peg path still depend on USDC?",
        answer: "Sky's LitePSM holds canonical USDC to support 1:1 on-chain swaps for both DAI and USDS, while the rest of the balance sheet spans lending allocators, RWA positions and crypto vaults. Canonical Ethereum DAI itself lacks a direct address-freeze function, unlike Circle's blocklistable USDC contract. Even so, DAI's reserve liquidity and par swap exit remain coupled to Circle's USDC.",
        sources: [
          { label: "Circle: USDC product and reserves", href: "https://www.circle.com/usdc" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
          { label: "Sky: protocol dashboard", href: "https://info.sky.money/" },
        ],
      },
    ],
  },
  "usds-sky-vs-dai-makerdao": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Sky Dollar (USDS) and DAI are sister stablecoins backed by the same Sky/Maker collateral balance sheet. Holders can convert between the two tokens 1:1 through Sky's converter contract, so the choice turns on token contract controls and ecosystem integrations.",
    answer: "USDS and DAI do not hold separate pools of USDC or RWA backing; both draw on the same Sky Vat accounting system and LitePSM USDC balance. The main technical difference sits at the token contract layer. Canonical Ethereum DAI is immutable with no direct holder blacklist function, while USDS's upgraded token design carries governance-level freeze capability in Pharos's review.",
    sections: [
      {
        question: "What actually changes when upgrading DAI to USDS?",
        answer: "Sky's protocol converter swaps DAI and USDS 1:1 without changing the underlying collateral mix, which spans LitePSM USDC, Spark lending, Grove RWA and Core crypto vaults. USDS integrates directly with Sky's newer token routes and savings modules, whereas DAI retains its legacy non-proxy Ethereum contract. Because both share the same LitePSM USDC pocket, heavy outflows in either token reduce swap liquidity for both.",
        sources: [
          { label: "Sky: USDS and shared DAI book", href: "https://developers.skyeco.com/protocol/tokens/usds/" },
          { label: "Sky: protocol token routes", href: "https://developers.skyeco.com/quick-start/protocol-token-routes/" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
        ],
      },
    ],
  },
  "usde-ethena-vs-dai-makerdao": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ethena's USDe and MakerDAO's DAI both target one US dollar without acting as single-issuer bank-deposit tokens. USDe combines liquid-cash strategies with hedged crypto held off-exchange, while DAI sits on Sky's overcollateralized vault and LitePSM architecture.",
    answer: "DAI lets any holder swap into USDC on-chain through Sky's LitePSM up to the module's available USDC balance, with zero protocol fee under reviewed Sky docs. USDe restricts direct minting and redemption to whitelisted market makers settling through Ethena's off-chain RFQ desk. Neither canonical Ethereum token has a direct holder blacklist, yet both carry upstream freeze exposure through their backing.",
    sections: [
      {
        question: "How do liquidation and pricing mechanics differ under stress?",
        answer: "DAI vaults rely on medianized oracle feeds with security-module delays and on-chain collateral liquidation auctions when vault ratios fall below threshold, backed by LitePSM USDC swaps. USDe relies on Ethena's off-chain quoting service, Pyth and RedStone price checks, and centralized derivatives venues maintaining short hedges against spot collateral. An exit from either token into bank dollars requires an additional step through a fiat issuer or exchange.",
        sources: [
          { label: "Ethena: peg arbitrage mechanism", href: "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism" },
          { label: "Ethena: underlying system risks", href: "https://docs.ethena.fi/solution-overview/risks" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
          { label: "Sky: collateral liquidation", href: "https://developers.skyeco.com/protocol/vaults/collateral-liquidation/" },
        ],
      },
    ],
  },
  "usd1-world-liberty-financial-vs-usdt-tether": {
    updatedAt: "2026-12-23",
    sourcesCheckedAt: "2026-12-23",
    intro: "World Liberty Financial's USD1 and Tether's USDT both target one US dollar through centralized issuance. BitGo Bank & Trust issues and custodies USD1 under a U.S. national trust bank charter, while Tether International issues USDT from El Salvador.",
    answer: "USD1 reserves are restricted to U.S. government money-market funds, Treasury bills and dollar deposits, examined monthly by KPMG alongside a Chainlink Proof of Reserve page. Tether reports a broader reserve mix including precious metals, Bitcoin and secured loans in quarterly BDO Italia attestations. Both issuers restrict direct redemption to verified institutional or platform accounts and retain direct on-chain freeze controls.",
    sections: [
      {
        question: "How do the redemption terms and settlement commitments compare?",
        answer: "BitGo limits direct USD1 minting and redemption to registered clients in good standing; its reviewed terms treat two-business-day processing as a target estimate rather than a binding settlement commitment. BitGo charges a standard 0.30% USD1 redemption fee since December 21, 2026, which may change and excludes network charges. Tether publishes a US$100,000 minimum direct redemption size and a 0.10% fee with a US$1,000 floor for verified customers. Holders without a direct issuer account rely on secondary-market venues for either token.",
        sources: [
          { label: "World Liberty Financial: USD1 overview", href: "https://docs.worldlibertyfinancial.com/usd1-token/what-is-usd1" },
          { label: "BitGo: USD1 reserve attestations", href: "https://www.bitgo.com/usd1/attestations/" },
          { label: "BitGo: minting and redemption terms", href: "https://www.bitgo.com/legal/bitgo-coin-minting-services-terms/" },
          { label: "BitGo: Additional Terms", href: "https://www.bitgo.com/legal/bitgo-additional-terms/" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
        ],
      },
    ],
  },
  "usdt-tether-vs-pyusd-paypal": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and PayPal USD (PYUSD) both target one US dollar through centralized issuers. Tether reports a multi-asset reserve portfolio under El Salvador oversight, while Paxos Trust Company issues PYUSD under a U.S. national trust charter.",
    answer: "Tether backs USDT with U.S. Treasury bills and reverse repos alongside precious metals, Bitcoin and secured loans, disclosed in quarterly BDO Italia attestations. Paxos backs PYUSD with U.S. dollar deposits, Treasury bills and Treasury-collateralized overnight reverse repos, examined monthly by KPMG. Both tokens enforce direct on-chain freeze controls and remain unauthorized under EU MiCA.",
    sections: [
      {
        question: "How do direct redemption access and fees differ?",
        answer: "Tether sets a US$100,000 direct redemption minimum and a 0.10% fee with a US$1,000 floor for verified customers. Paxos states it does not charge a PYUSD redemption fee for verified Paxos customers, while bank or network costs remain separate and retail holders typically convert through PayPal accounts. Reviewing the governing terms for your account type clarifies whether direct par redemption is available.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Paxos: PYUSD transparency", href: "https://www.paxos.com/transparency/pyusd" },
          { label: "Paxos: dollar stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
        ],
      },
    ],
  },
  "usdc-circle-vs-pyusd-paypal": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and PayPal USD (PYUSD) are both U.S.-regulated dollar stablecoins backed by cash, U.S. Treasuries and overnight Treasury reverse repos. Circle issues USDC with EU MiCA authorization, whereas Paxos issues PYUSD for PayPal under U.S. trust oversight.",
    answer: "Circle holds most USDC reserves in the BlackRock-managed Circle Reserve Fund custodied at BNY Mellon, with monthly Deloitte examinations covering assets and liabilities. Paxos holds PYUSD reserves in Treasury reverse repos, Treasury bills and bank cash under monthly KPMG examinations. Both issuers maintain direct on-chain freeze controls and restrict direct redemption to verified account holders under separate terms.",
    sections: [
      {
        question: "What separates their regulatory reach and redemption schedules?",
        answer: "Circle operates Circle Mint for eligible institutional customers outside the EEA and maintains separate MiCA-authorized issuance through Circle Europe with a zero-fee EEA burn schedule. Paxos publishes a zero issuer redemption fee for verified PYUSD customers under its U.S. stablecoin terms, with third-party bank or network fees separate, and PYUSD does not hold EU MiCA authorization. Check whether your jurisdiction and account qualify for direct issuer conversion.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Paxos: PYUSD transparency", href: "https://www.paxos.com/transparency/pyusd" },
          { label: "Paxos: PYUSD mainnet guide", href: "https://docs.paxos.com/guides/stablecoin/pyusd/mainnet" },
        ],
      },
    ],
  },
  "usdg-paxos-vs-pyusd-paypal": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Global Dollar (USDG) and PayPal USD (PYUSD) are both Paxos-issued dollar stablecoins with monthly KPMG reserve examinations. Despite sharing the Paxos brand, they operate under different legal entities, regulatory jurisdictions and reserve compositions.",
    answer: "Paxos Digital Singapore issues USDG under Monetary Authority of Singapore oversight, alongside EU issuance by Paxos Issuance Europe under MiCA. Paxos Trust Company issues PYUSD under an OCC national trust charter in the United States. Both tokens carry Paxos's direct on-chain freeze and wipe controls and state zero issuer redemption fees for verified customers.",
    sections: [
      {
        question: "How do the reserve structures and legal entities differ?",
        answer: "USDG's monthly KPMG Singapore reports cover government money-market fund shares, U.S. Treasury bills and demand deposits in segregated accounts, with separate terms documented for EU holders in Paxos's MiCA whitepaper. PYUSD's monthly KPMG U.S. reports cover overnight Treasury reverse repurchase agreements, U.S. Treasury bills and commercial bank cash held for authorized token holders. Redemption eligibility depends on onboarding with the specific Paxos entity governing the token.",
        sources: [
          { label: "Paxos: USDG transparency", href: "https://www.paxos.com/transparency/usdg" },
          { label: "Paxos: USDG EU whitepaper", href: "https://www.paxos.com/terms-and-conditions/usdg-eu-whitepaper" },
          { label: "Paxos: PYUSD transparency", href: "https://www.paxos.com/transparency/pyusd" },
          { label: "Paxos: dollar stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
        ],
      },
    ],
  },
  "usdt-tether-vs-rlusd-ripple": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and Ripple USD (RLUSD) both target one US dollar through centralized issuers. Tether reports a diversified balance sheet under El Salvador oversight, while Ripple issues RLUSD under an NYDFS trust charter with segregated cash and Treasury reserves.",
    answer: "Tether backs USDT with U.S. Treasury bills and reverse repos alongside precious metals, Bitcoin and secured loans, documented in quarterly BDO Italia attestations. Ripple backs RLUSD with short-term U.S. Treasury bills, government money-market funds and bank deposits custodied primarily at BNY Mellon, examined monthly by Deloitte. Both tokens include direct on-chain freeze authority.",
    sections: [
      {
        question: "How do direct redemption minimums, fees and reporting differ?",
        answer: "Tether requires a US$100,000 minimum for direct redemption and charges 0.10% with a US$1,000 floor under its published fee schedule. Ripple Mint charges no issuer mint or redemption fee for verified customers, though applicable Customer Agreement conditions and standard bank or payment charges remain separate. Tether publishes quarterly attestations with partial liability reconciliation, whereas Deloitte's monthly RLUSD examinations reconcile assets and liabilities in full.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Ripple: RLUSD transparency", href: "https://ripple.com/products/stablecoin/transparency/" },
          { label: "Ripple: RLUSD user terms", href: "https://ripple.com/legal/stablecoin/" },
        ],
      },
    ],
  },
  "rlusd-ripple-vs-usde-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ripple USD (RLUSD) and Ethena's USDe both target one US dollar using fundamentally different reserve designs. Ripple issues RLUSD under an NYDFS trust charter against cash and U.S. Treasuries, while Ethena backs USDe with liquid-cash strategies and delta-hedged crypto.",
    answer: "RLUSD offers direct 1:1 USD redemption through Ripple Mint for verified customers under its Customer Agreement, supported by monthly Deloitte examinations and BNY Mellon custody. USDe limits primary-market redemption to whitelisted participants settling in stablecoins such as USDT or USDC through Ethena's off-chain RFQ service. RLUSD has direct issuer freeze controls on Ethereum and XRPL, while Ethereum USDe carries upstream custodian and stablecoin freeze exposure.",
    sections: [
      {
        question: "How do custody, assurance and exit rails compare?",
        answer: "Ripple discloses segregated U.S. Treasury bills, government money-market funds and bank cash in monthly Deloitte AICPA examinations covering assets and liabilities. Ethena holds collateral across stablecoins, lending strategies and off-exchange custodians paired with centralized exchange short hedges, reporting a real-time dashboard alongside monthly assets-only custodian reports. Exiting RLUSD through Ripple Mint targets bank dollars, whereas USDe primary redemptions return another stablecoin.",
        sources: [
          { label: "Ripple: RLUSD transparency", href: "https://ripple.com/products/stablecoin/transparency/" },
          { label: "Ripple: BNY custody announcement", href: "https://ripple.com/ripple-press/ripple-selects-bny-to-custody-ripple-usd-reserves/" },
          { label: "Ethena: off-exchange settlement", href: "https://docs.ethena.fi/backing-custody-and-security/overview/off-exchange-settlement-in-detail" },
          { label: "Ethena: USDe terms and conditions", href: "https://docs.ethena.fi/resources/usde-terms-and-conditions" },
        ],
      },
    ],
  },
  "rlusd-ripple-vs-pyusd-paypal": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ripple USD (RLUSD) and PayPal USD (PYUSD) are both U.S. trust-chartered dollar stablecoins with monthly Big Four reserve examinations. Ripple issues RLUSD under an NYDFS trust charter, while Paxos Trust Company issues PYUSD under an OCC national trust charter.",
    answer: "Ripple backs RLUSD with short-term U.S. Treasury bills, government money-market funds and bank cash, naming BNY Mellon as primary reserve custodian and Deloitte as examiner. Paxos backs PYUSD with overnight Treasury reverse repos, Treasury bills and bank cash under KPMG examinations. Both issuers state zero issuer redemption fees for verified customers and enforce direct on-chain freeze controls.",
    sections: [
      {
        question: "What separates their reserve mix and redemption access?",
        answer: "RLUSD relies heavily on direct U.S. Treasury bills and government money-market funds with BNY Mellon named as primary custodian, whereas PYUSD concentrates reserves in overnight Treasury-collateralized reverse repos alongside Treasury bills and commercial bank deposits whose individual counterparties are not named. Direct RLUSD redemption runs through Ripple Mint under a Customer Agreement, while PYUSD supports direct Paxos redemption for verified accounts alongside PayPal wallet conversion. Neither token holds EU MiCA authorization.",
        sources: [
          { label: "Ripple: RLUSD transparency", href: "https://ripple.com/products/stablecoin/transparency/" },
          { label: "Ripple: RLUSD features and fees", href: "https://ripple.com/products/stablecoin/features/" },
          { label: "Paxos: PYUSD transparency", href: "https://www.paxos.com/transparency/pyusd" },
          { label: "Paxos: dollar stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
        ],
      },
    ],
  },
  "rlusd-ripple-vs-usdg-paxos": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ripple USD (RLUSD) and Paxos's Global Dollar (USDG) both target one US dollar with monthly Big Four reserve examinations. Their primary regulatory homes differ: Ripple issues RLUSD under an NYDFS trust charter in New York, while Paxos issues USDG from Singapore and the EU.",
    answer: "Ripple holds RLUSD reserves in U.S. Treasury bills, government money-market funds and cash deposits with BNY Mellon named as primary custodian and Deloitte examining monthly. Paxos holds USDG reserves in named government money-market funds, Treasury bills and bank deposits in Singapore and Luxembourg under KPMG Singapore examinations. USDG holds EU MiCA authorization through Paxos Issuance Europe, whereas RLUSD does not.",
    sections: [
      {
        question: "How do regulatory oversight and issuer redemption terms compare?",
        answer: "RLUSD direct minting and redemption run through Ripple Mint for verified institutional customers at zero issuer fee, with Customer Agreement terms and bank or payment fees separate. USDG direct redemption runs through Paxos Digital Singapore for verified customers at zero issuer fee, with separate terms governing EU issuance under Paxos's MiCA whitepaper. Both tokens enforce direct on-chain freeze controls across their primary deployments.",
        sources: [
          { label: "Ripple: RLUSD transparency", href: "https://ripple.com/products/stablecoin/transparency/" },
          { label: "Ripple: RLUSD user terms", href: "https://ripple.com/legal/stablecoin/" },
          { label: "Paxos: USDG transparency", href: "https://www.paxos.com/transparency/usdg" },
          { label: "Paxos: USDG EU whitepaper", href: "https://www.paxos.com/terms-and-conditions/usdg-eu-whitepaper" },
        ],
      },
    ],
  },
  "usde-ethena-vs-usdf-falcon": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ethena's USDe and Falcon Finance's USDf are both BVI-domiciled synthetic dollars using delta-neutral hedging across centralized venues and off-exchange custodians. They differ in collateral composition, redemption cooldowns and token-level freeze controls.",
    answer: "Ethena backs USDe primarily with a Liquid Cash basket plus hedged BTC and ETH, restricting direct redemption to whitelisted market makers on an immediate RFQ basis with a fee that varies by output asset and account. Falcon backs USDf heavily with BTC alongside stablecoins and altcoins, requiring whitelisted redeemers to clear a $10,000 minimum and a 7-day cooldown. Unlike Ethereum USDe, Ethereum USDf exposes direct address-restriction functions.",
    sections: [
      {
        question: "How do redemption timing, pricing discretion and freeze powers differ?",
        answer: "Ethena's off-chain RFQ service sets whitelisted mint and redemption quotes using exchange data plus Pyth and RedStone checks, settling into stablecoins such as USDT or USDC. Falcon's terms make its internally calculated Spot Price authoritative, impose a 7-day account-credit cooldown on redemptions above $10,000, and separate wallet withdrawal fees from the zero protocol-specific redemption charge. Falcon's Ethereum contract also includes owner-controlled address restrictions, whereas Ethereum USDe carries upstream custody and stablecoin freeze exposure.",
        sources: [
          { label: "Ethena: peg arbitrage mechanism", href: "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism" },
          { label: "Ethena: USDe terms and conditions", href: "https://docs.ethena.fi/resources/usde-terms-and-conditions" },
          { label: "Falcon Finance: redeem guide", href: "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-swap-tab/redeem" },
          { label: "Falcon Finance: terms of use", href: "https://docs.falcon.finance/resources/terms-of-use" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usdd-tron-dao-reserve": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and TRON DAO Reserve's USDD both circulate heavily on Tron and target one US dollar, yet USDD's on-chain peg module depends on USDT liquidity. Tether operates a centralized fiat-backed reserve, whereas USDD 2.0 combines crypto CDP vaults with a stability module.",
    answer: "Tether backs USDT with U.S. Treasury bills, reverse repos, cash equivalents and non-Treasury holdings reported in quarterly BDO Italia attestations, with direct fiat redemption for verified customers. USDD 2.0 backs supply with TRX and sTRX vaults, Smart Allocator stablecoin deployments and USDT in PSM vaults, self-reported on a live dashboard. Permissionless USDD-to-USDT swaps via the Tron PSM are bounded by the module's available USDT balance.",
    sections: [
      {
        question: "What separates USDT's reserve disclosures from USDD's PSM exit?",
        answer: "Tether publishes quarterly third-party ISAE 3000R reports and enforces direct on-chain blacklist controls, with direct USD redemption starting at US$100,000. USDD relies on self-reported reserve dashboards rather than independent CPA attestations, and legacy USDD (USDDOLD) remains a separate circulating token with an open migration path after the January 2025 USDD 2.0 launch. Swapping USDD into USDT at 0 bps through the Tron PSM only exits into Tether's token, leaving USDT redemption or exchange liquidity as a separate step.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "USDD: system architecture", href: "https://docs.usdd.io/system-architecture/system-architecture" },
          { label: "USDD: 2.0 migration guide", href: "https://docs.usdd.io/user-guide/migrate" },
        ],
      },
    ],
  },
  "gho-aave-vs-usds-sky": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Aave's GHO and Sky's USDS are both protocol-issued dollar stablecoins backed by on-chain collateral and stablecoin stability modules. GHO is minted through Aave V3 borrowing markets and DAO facilitators, while USDS shares Sky's collateral book with DAI.",
    answer: "GHO holders can swap permissionlessly into underlying stablecoins through Aave's GHO Stability Modules (GSMs), bounded by live mainnet GSM balances and governance-set fees. USDS holders swap permissionlessly into USDC through Sky's LitePSM, sharing that USDC pool with DAI. Canonical GHO has no direct holder blacklist function, while USDS's token architecture introduces governance-level freeze capability alongside upstream stablecoin exposure.",
    sections: [
      {
        question: "How do the stability modules and collateral books compare?",
        answer: "GHO issuance spans Aave V3 Ethereum lending markets (backed by ETH, wBTC, stablecoins and other listed collateral) plus remote facilitators and yield-bearing GSMs holding USDC and USDT wrappers, with steward-managed facilitator limits. USDS shares Sky's balance sheet across LitePSM USDC, Spark lending, Grove RWA positions and crypto vaults, with 1:1 DAI convertibility. Both protocols expose holders to smart-contract governance and upstream stablecoin issuer risk when exiting through stability modules.",
        sources: [
          { label: "Aave: GHO documentation", href: "https://aave.com/docs/ecosystem/gho" },
          { label: "Aave: GHO Stability Module", href: "https://aave.com/help/gho-stablecoin/stability-module" },
          { label: "Sky: USDS and shared DAI book", href: "https://developers.skyeco.com/protocol/tokens/usds/" },
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
        ],
      },
    ],
  },
  "dai-makerdao-vs-gho-aave": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "MakerDAO's DAI and Aave's GHO are both decentralized-protocol dollar stablecoins minted against crypto collateral and anchored by on-chain stability modules. Neither canonical Ethereum token carries a direct holder blacklist, though both depend on centralized stablecoins inside their peg modules.",
    answer: "DAI shares Sky's collateral book with USDS across LitePSM USDC, Spark lending, Grove RWA allocators and crypto vaults, offering zero-fee LitePSM swaps into USDC. GHO is minted by Aave V3 borrowers and DAO facilitators, using GSMs backed by USDC and USDT wrappers with governance-set swap fees. Comparing exit capacity starts with live stablecoin balances inside each protocol's active modules.",
    sections: [
      {
        question: "How do minting mechanics and stability-module exits differ?",
        answer: "DAI minting comes from Sky vault debt ceilings and allocator modules, while on-chain par swaps draw from the LitePSM USDC pocket that DAI and USDS share. GHO minting is capped per facilitator by Aave governance across lending pools and mainnet or remote GSMs, where swap capacity excludes frozen or paused modules and fees follow live GSM parameters. Both exits return centralized stablecoins rather than bank dollars.",
        sources: [
          { label: "Sky: LitePSM documentation", href: "https://developers.skyeco.com/protocol/liquidity/litepsm/" },
          { label: "MakerDAO: protocol documentation", href: "https://docs.makerdao.com/" },
          { label: "Aave: GHO documentation", href: "https://aave.com/docs/ecosystem/gho" },
          { label: "Aave: GHO Stability Module", href: "https://aave.com/help/gho-stablecoin/stability-module" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usd0-usual": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and Usual's USD0 both target one US dollar with real-world-asset backing, but they settle redemptions into different assets. Tether operates a centralized fiat redemption desk, while Usual redeems on-chain into underlying tokenized RWA collateral.",
    answer: "Verified Tether customers can request bank-dollar redemption above US$100,000 under Tether's fee schedule, backed by a reserve mix led by U.S. Treasury bills alongside metals, Bitcoin and secured loans. USD0 enables permissionless on-chain redemption via its DaoCollateral contract into eligible tokenized RWA assets, subject to a governance-mutable fee and oracle pricing. Both tokens carry direct on-chain blacklist controls.",
    sections: [
      {
        question: "What does a holder receive when redeeming USDT versus USD0?",
        answer: "Direct USDT redemption settles in fiat dollars for verified Tether customers subject to Tether's US$100,000 minimum and 0.10% fee ($1,000 minimum). Direct USD0 redemption through DaoCollateral burns USD0 for underlying RWA tokens such as Hashnote USYC, M by M0 or Spiko USTBL (at a 5 bps contract fee in reviewed on-chain reads), while Usual's treasury also holds protocol lending vault positions against bUSD0. Turning redeemed RWA tokens into bank cash requires onboarding with the underlying fund or issuer.",
        sources: [
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Usual: USD0 flow and architecture", href: "https://docs.usual.money/usual-products/usd0-stablecoin/usd0/flow-and-architecture" },
          { label: "Usual: DaoCollateral contract", href: "https://tech.usual.money/smart-contracts/protocol-contracts/usd0/usd0-daocollateral" },
        ],
      },
    ],
  },
  "usdc-circle-vs-usd0-usual": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and Usual's USD0 both tie their backing to short-term U.S. government securities, yet they differ sharply in legal wrapper and settlement rail. Circle issues USDC directly against fund and bank reserves, while Usual wraps tokenized RWA products and protocol lending vaults on-chain.",
    answer: "Circle backs USDC with the BlackRock-managed Circle Reserve Fund and segregated bank accounts, publishing monthly Deloitte examinations and offering direct fiat redemption to eligible Circle Mint and EEA MiCA holders. Usual backs USD0 with tokenized Treasury collateral such as USYC and USTBL alongside internal bUSD0 lending vaults, settling on-chain redemptions in RWA tokens rather than bank dollars. Both tokens enforce direct on-chain blacklist controls.",
    sections: [
      {
        question: "How do redemption settlement and collateral transparency differ?",
        answer: "Circle Mint converts USDC into bank dollars under Circle's published terms and fee tiers, with monthly CPA examinations reconciling assets against circulating tokens. USD0's permissionless DaoCollateral contract redeems into underlying tokenized RWA collateral using Usual's upgradable oracle and a governance-set fee (5 bps in reviewed reads), leaving cash settlement to each underlying RWA issuer's own eligibility rules. Reviewing Usual's on-chain treasury composition shows how much backing sits in liquid RWA tokens versus protocol lending vaults.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Usual: USD0 flow and architecture", href: "https://docs.usual.money/usual-products/usd0-stablecoin/usd0/flow-and-architecture" },
          { label: "Usual: USYC collateral factsheet", href: "https://docs.usual.money/resources-and-ecosystem/fact-sheets/collateral-assets/usyc-hashnote" },
        ],
      },
    ],
  },
  "usdt-tether-vs-tusd-trueusd": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and TrueUSD (TUSD) are both offshore centralized dollar stablecoins with direct on-chain freeze controls. Tether publishes quarterly BDO Italia attestations on a Treasury-led reserve book, whereas TrueUSD faces active litigation over disputed reserves held through First Digital Trust structures.",
    answer: "Tether discloses U.S. Treasury bills, reverse repos and cash equivalents alongside metals, Bitcoin and secured loans, with verified customers accessing direct redemption above US$100,000. TrueUSD publishes daily Moore CPA Hong Kong reports covering issued tokens and collateral at cost, while management disclosures describe First Digital Trust redemption litigation and illiquidity. TrueUSD's Terms of Use state no issuer fee while expressly reserving discretion over redemption rights.",
    sections: [
      {
        question: "What do the reserve reports and redemption terms actually establish?",
        answer: "Tether's quarterly BDO Italia reports disclose eleven asset categories against token liabilities, paired with a published US$100,000 direct redemption minimum and 0.10% fee ($1,000 floor). Moore CPA's daily TrueUSD ISAE 3000 reports measure collateral at cost rather than fund fair value, and TrueUSD's whitepaper and Terms of Use highlight third-party reserve investment risks and discretionary redemption terms. Ethereum TUSD's Chainlink Proof of Reserve minting check can also be changed or disabled by the contract owner.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "TrueUSD: transparency dashboard", href: "https://tusd.io/transparency" },
          { label: "TrueUSD: terms of use", href: "https://app.tusd.io/terms-of-use" },
          { label: "TrueUSD: whitepaper (February 2026)", href: "https://tusd.io/docs/trueusd-white-paper-202602.pdf" },
        ],
      },
    ],
  },
  "usdt-tether-vs-usdtb-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and Ethena's USDtb both target one US dollar through centralized issuers with direct freeze controls. Tether holds a multi-asset reserve under El Salvador licensing, while OCC-chartered Anchorage Digital Bank N.A. issues USDtb against tokenized Treasury fund reserves.",
    answer: "Tether reports U.S. Treasuries and repos alongside precious metals, Bitcoin and secured loans in quarterly BDO Italia attestations. Anchorage Digital Bank holds USDtb reserves in segregated fiduciary trust accounts, predominantly in BlackRock's BUIDL fund plus bank demand deposits, with monthly Deloitte examinations. Direct redemption terms, minimum thresholds and fee schedules differ sharply between the two issuers.",
    sections: [
      {
        question: "How do direct redemption minimums and issuer fees compare?",
        answer: "Tether publishes a US$100,000 minimum for verified-customer fiat redemption and charges 0.10% with a $1,000 fee floor. Anchorage Digital Bank's covered stablecoin fee schedule lists no Covered Stablecoin Service Fees for USDtb, leaving network gas fees separate. Direct redemption for either token requires an approved customer account under the applicable issuer terms.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Anchorage Digital Bank: USDtb reserve attestations", href: "https://www.anchorage.com/platform/usdtb-reserve-attestations" },
          { label: "Anchorage Digital Bank: covered stablecoin fee schedule", href: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule" },
        ],
      },
    ],
  },
  "usde-ethena-vs-usdtb-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Ethena's USDe and USDtb share a brand and target one US dollar, but their issuers and reserves diverge. USDe pairs a Liquid Cash basket with hedged crypto derivatives, while Anchorage Digital Bank N.A. issues USDtb against BlackRock BUIDL and bank deposits.",
    answer: "USDe combines stablecoins, lending, tokenized funds and delta-hedged BTC and ETH perpetual futures across centralized exchanges, with monthly assets-only custodian reports. USDtb sits inside segregated fiduciary trust accounts at OCC-chartered Anchorage Digital Bank, backed overwhelmingly by BlackRock's BUIDL fund with monthly Deloitte examinations covering assets and liabilities. USDe inherits freeze exposure from upstream collateral, whereas USDtb carries direct issuer freeze authority.",
    sections: [
      {
        question: "How do primary redemption access and fees differ?",
        answer: "USDe restricts direct minting and redemption to whitelisted primary-market participants, with a redemption fee that varies by output asset and account. Anchorage Digital Bank gates USDtb primary redemption to onboarded customers and publishes zero Covered Stablecoin Service Fees, excluding network gas. Non-whitelisted holders of either token rely on secondary markets.",
        sources: [
          { label: "Ethena: peg arbitrage mechanism", href: "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism" },
          { label: "Ethena: USDe terms and conditions", href: "https://docs.ethena.fi/resources/usde-terms-and-conditions" },
          { label: "Anchorage Digital Bank: USDtb reserve attestations", href: "https://www.anchorage.com/platform/usdtb-reserve-attestations" },
          { label: "Anchorage Digital Bank: covered stablecoin fee schedule", href: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule" },
        ],
      },
    ],
  },
  "usdt-tether-vs-fdusd-first-digital": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether's USDT and First Digital's FDUSD both target one US dollar through centralized issuers with direct blacklist controls. Tether publishes quarterly multi-asset reserve reports, while FD121 (BVI) Limited issues FDUSD against U.S. Treasury bills and cash with monthly attestations.",
    answer: "Tether's BDO Italia reports include U.S. Treasuries and repos alongside precious metals, Bitcoin and secured loans. FDUSD's monthly AOGB CPA Limited ISAE 3000 reports cover U.S. Treasury bills and cash managed by related-party Hong Kong custodian First Digital Trust Limited, without naming the underlying banking institutions. Neither token holds EU MiCA authorization, and direct cash-out terms differ on minimums and fee transparency.",
    sections: [
      {
        question: "What do the issuers publish on direct redemption fees?",
        answer: "Tether states a US$100,000 minimum for direct fiat redemption and a 0.10% fee with a $1,000 minimum. FDUSD's public pages condition zero fees on clients minting more than they redeem, while FD121's Account User Agreement permits changing or separately agreed fees and passes bank charges to the client. Neither token gives an unverified exchange holder direct issuer access.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "First Digital Labs: FDUSD transparency", href: "https://www.firstdigitallabs.com/transparency" },
          { label: "FD121: account user agreement", href: "https://firstdigitallabs.webflow.io/legal/fd121-account-user-agreement" },
        ],
      },
    ],
  },
  "usdc-circle-vs-fdusd-first-digital": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and First Digital's FDUSD both target one US dollar backed primarily by short-term U.S. Treasury bills and cash. They differ in custodian structure, regulatory standing, assurance scope and published redemption fee schedules.",
    answer: "Circle holds most USDC reserves in the BlackRock-managed Circle Reserve Fund custodied at BNY Mellon plus segregated bank cash, examined monthly by Deloitte, and holds EU MiCA EMT authorization via Circle Europe. FD121 (BVI) Limited issues FDUSD with reserves managed by related-party First Digital Trust Limited and underlying banks unnamed in AOGB CPA Limited's monthly ISAE 3000 attestations. Both contracts expose direct issuer freeze controls.",
    sections: [
      {
        question: "How do direct redemption access and fee terms compare?",
        answer: "Circle Mint separates U.S. institutional accounts from EEA MiCA rights; Circle's redemption structure effective October 19, 2026 charges no Circle fee on Standard redemptions and 5 bps on gross Express redemptions. FDUSD direct redemption runs through FD121 (BVI) Limited under client agreements that allow separately agreed or changing fees rather than a fixed universal schedule. Check applicable account eligibility before relying on primary redemption.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "First Digital Labs: FDUSD transparency", href: "https://www.firstdigitallabs.com/transparency" },
          { label: "FD121: account user agreement", href: "https://firstdigitallabs.webflow.io/legal/fd121-account-user-agreement" },
        ],
      },
    ],
  },
  "gho-aave-vs-sgho-aave": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "GHO is Aave's overcollateralized dollar stablecoin targeting one US dollar. sGHO is Aave's ERC-4626 savings wrapper valued at GHO-denominated NAV rather than a fixed dollar peg. The difference is the savings-vault layer and share accounting, not two separate backing systems.",
    answer: "Depositing GHO into the canonical Ethereum sGHO vault mints shares whose GHO redemption rate rises as Aave's governance-set savings rate accrues. A market price above one dollar reflects accrued GHO yield per share, not automatically a peg premium. sGHO keeps full exposure to GHO's Aave V3 collateral and GHO Stability Modules while adding upgradeable vault-contract and governance risk.",
    sections: [
      {
        question: "Why can sGHO trade above one dollar against GHO's fixed peg?",
        answer: "sGHO uses non-rebasing ERC-4626 share accounting: savings accrual increases the GHO returned per sGHO share through convertToAssets instead of minting extra tokens to your wallet. Compare sGHO's market price against its current redeemable GHO value, then account for GHO's own dollar price. A fixed one-dollar benchmark misses the accrued savings index.",
        sources: [
          { label: "Aave: sGHO guide", href: "https://aave.com/docs/aave-v3/guides/sgho" },
          { label: "Aave: Savings GHO documentation", href: "https://aave.com/docs/ecosystem/gho/sgho" },
        ],
      },
      {
        question: "How do exit paths differ between sGHO and GHO?",
        answer: "Aave's canonical ERC-4626 sGHO vault supports permissionless atomic redemption into GHO with no cooldown, no slashing and no documented protocol redemption fee, distinct from Umbrella's stkGHO cooldown module. Exiting GHO into USDC or USDT via Aave's mainnet GHO Stability Modules is a separate onchain swap constrained by module reserves and buy fees.",
        sources: [
          { label: "Aave: GHO Stability Module", href: "https://aave.com/help/gho-stablecoin/stability-module" },
          { label: "Aave Governance: sGHO launch configuration", href: "https://governance.aave.com/t/arfc-sgho-launch-configuration/24346" },
        ],
      },
    ],
  },
  "dai-makerdao-vs-crvusd-curve": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Both DAI and crvUSD are crypto-backed with CeFi-dependent governance. DAI relies on Sky's shared collateral balance sheet and LitePSM swaps into USDC, while crvUSD pairs crypto vaults with LLAMMA soft-liquidation and Curve PegKeeper pools.",
    answer: "DAI shares Sky's collateral sheet with USDS across LitePSM USDC, Spark lending, Grove real-world assets and crypto vaults, giving onchain holders atomic swaps into USDC subject to module liquidity. crvUSD is minted against crypto collateral led by WBTC and cbBTC alongside ETH, tBTC and liquid-staking tokens, without a direct par-swap module. Both inherit freeze exposure from centralized collateral.",
    sections: [
      {
        question: "How do DAI and crvUSD defend their one-dollar peg during stress?",
        answer: "DAI anchors its exit on Sky's LitePSM, where holders can swap DAI for USDC at zero activated fee as long as shared PSM USDC liquidity remains available. crvUSD uses LLAMMA continuous soft-liquidation to rebalance borrower collateral across price bands, while PegKeeper contracts deposit or withdraw crvUSD across Curve stablecoin pools and dynamic borrow rates adjust repayment incentives.",
        sources: [
          { label: "Sky: LitePSM", href: "https://developers.skyeco.com/guides/psm/litepsm/" },
          { label: "Sky: protocol token routes", href: "https://developers.skyeco.com/quick-start/protocol-token-routes/" },
          { label: "Curve: crvUSD overview", href: "https://docs.curve.finance/developer/crvusd/overview" },
          { label: "Curve: crvUSD resources", href: "https://resources.curve.finance/" },
        ],
      },
    ],
  },
  "gho-aave-vs-crvusd-curve": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Aave's GHO and Curve's crvUSD both target one US dollar as DAO-governed crypto-backed stablecoins with CeFi-dependent collateral exposure. GHO mints across Aave V3 markets backed by stability modules, while crvUSD mints in isolated LLAMMA lending markets.",
    answer: "GHO borrows against Aave V3 multi-asset collateral and supports permissionless atomic swaps through mainnet GHO Stability Modules backed by stablecoin positions such as stataUSDC and stataUSDT. crvUSD mints against isolated crypto markets led by WBTC and cbBTC plus ETH, tBTC and liquid-staking tokens, using LLAMMA soft-liquidation and Curve PegKeeper pools instead of a direct swap module. Both inherit freeze exposure from underlying assets.",
    sections: [
      {
        question: "Which protocol gives holders a direct onchain stablecoin exit?",
        answer: "GHO offers permissionless onchain swaps through its mainnet GHO Stability Modules at governance-set fees, bounded by live module liquidity and excluding any paused or seized modules. crvUSD has no protocol swap module for direct par redemption; holders exit through Curve pools and other secondary venues where PegKeeper balances and market depth set execution prices.",
        sources: [
          { label: "Aave: GHO documentation", href: "https://aave.com/docs/ecosystem/gho" },
          { label: "Aave: GHO Stability Module", href: "https://aave.com/help/gho-stablecoin/stability-module" },
          { label: "Curve: crvUSD overview", href: "https://docs.curve.finance/developer/crvusd/overview" },
          { label: "Curve: crvUSD resources", href: "https://resources.curve.finance/" },
        ],
      },
    ],
  },
  "eurc-circle-vs-eurcv-societe-generale-forge": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's EURC and Societe Generale-FORGE's EUR CoinVertible (EURCV) both target one euro as MiCA-authorized e-money tokens issued by ACPR-licensed French institutions. Reserve custody, assurance cadence and direct redemption timelines separate the two euro tokens.",
    answer: "Circle holds EURC euro cash across undisclosed regulated EEA financial institutions with monthly Deloitte examinations covering assets and liabilities. SG-FORGE holds EURCV euro cash 100% at Societe Generale in segregated accounts and publishes daily self-reported reserve disclosures without monthly external examinations. Both smart contracts carry direct issuer freeze controls, while redemption eligibility and payout windows follow distinct MiCA white paper terms.",
    sections: [
      {
        question: "How do direct euro redemption timelines and eligibility compare?",
        answer: "Circle Mint provides institutional EURC redemption with zero Circle fee on Standard (two business days processing before bank settlement), 5 bps on gross Express, and zero EEA burn fee under Circle Europe terms. SG-FORGE grants EEA-resident EURCV holders 1:1 redemption after KYC, AML and sanctions controls, acknowledging requests within five business days and transferring euros by the last business day of the following month after controls complete, with no direct redemption right for non-EEA holders.",
        sources: [
          { label: "Circle: EURC MiCA white paper", href: "https://www.circle.com/fr/legal/mica-eurc-whitepaper" },
          { label: "Circle: USDC and EURC redemption structure", href: "https://help.circle.com/support/en/usdc-eurc-redemption-structure?id=kb_article_view&sysparm_article=KB0010644" },
          { label: "SG-FORGE: EUR CoinVertible reserves", href: "https://www.sgforge.com/product/coinvertible/" },
          { label: "SG-FORGE: EURCV MiCA white paper", href: "https://www.sgforge.com/wp-content/uploads/2026/12/EURCV-whitepaper-30092026.pdf" },
        ],
      },
    ],
  },
  "sdai-sky-vs-susde-ethena": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "sDAI is valued at DAI-denominated NAV, while sUSDe is valued at USDe-denominated NAV. Neither targets a fixed one-dollar peg; each ERC-4626 vault share appreciates against its parent token as protocol rewards accrue.",
    answer: "sDAI compounds Sky's Dai Savings Rate on top of DAI's shared Sky balance sheet across LitePSM USDC, Spark lending, Grove RWA and crypto vaults. sUSDe accrues rewards from Ethena's USDe backing, combining its Liquid Cash basket with delta-hedged crypto derivatives on centralized exchanges. sDAI unwraps atomically without a cooldown, whereas sUSDe carries direct contract restrictions and an admin-configurable cooldown that can switch between direct ERC-4626 redemption and a queued silo.",
    sections: [
      {
        question: "Why should neither sDAI nor sUSDe be judged against a fixed one-dollar peg?",
        answer: "Both vaults use non-rebasing ERC-4626 share accounting: accrued yield raises the DAI per sDAI share or USDe per sUSDe share instead of increasing token count. A market quote above one dollar reflects accumulated share value rather than automatically a peg premium. Evaluate each share against its live onchain redemption value in DAI or USDe, then factor in the parent token's dollar price.",
        sources: [
          { label: "Spark: sDAI token documentation", href: "https://docs.spark.fi/dev/savings/sdai-token" },
          { label: "Ethena: staking USDe", href: "https://docs.ethena.fi/solution-design/staking-usde" },
        ],
      },
      {
        question: "How do unstaking mechanics and freeze controls differ?",
        answer: "sDAI holders can redeem shares atomically for DAI with no cooldown or protocol withdrawal fee, carrying inherited freeze exposure from DAI's upstream reserves rather than a direct vault blacklist. sUSDe supports two unstaking modes controlled by cooldownDuration (capped at 90 days): when set to zero (observed at 0 seconds on Ethereum on December 7, 2026), eligible holders can redeem directly via ERC-4626; when nonzero (such as the one-day window observed in October 2026), shares burn into a cooldown silo before USDe withdrawal. The staking contract also enforces direct jurisdictional and sanctions restrictions.",
        sources: [
          { label: "Spark: Savings documentation", href: "https://docs.spark.fi/products/spark-savings" },
          { label: "Ethena: staking controls", href: "https://docs.ethena.fi/solution-design/staking-usde/staking-key-functions" },
          { label: "Ethena: underlying system risks", href: "https://docs.ethena.fi/solution-overview/risks" },
        ],
      },
    ],
  },
  "apxusd-apyx-vs-apyusd-apyx": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "apxUSD targets the US dollar through Digital Asset Treasury preferred equity and a cash buffer, while apyUSD is its ERC-4626 vault share valued at apxUSD-denominated NAV. The distinction is the yield-accruing vault layer and queued unwrap, not two independent reserve pools.",
    answer: "apyUSD wraps apxUSD so preferred-equity dividend revenue distributed in apxUSD raises each share's redeemable apxUSD value over time. Because apyUSD tracks apxUSD-denominated NAV rather than a fixed one-dollar peg, a price above one dollar reflects accrued share value rather than automatically a peg premium. Holding apyUSD keeps apxUSD's preferred-equity, denylist and assets-only attestation risks while adding queued exit fees.",
    sections: [
      {
        question: "How does apyUSD's NAV accounting differ from apxUSD's dollar target?",
        answer: "apxUSD aims for one US dollar backed predominantly by Digital Asset Treasury preferred shares (such as Strategy STRC and STRCx) plus a cash and Treasury buffer. apyUSD holds apxUSD and recognizes vested yield inside totalAssets, increasing each share's apxUSD exchange rate. Compare apyUSD's market price to its current redeemable apxUSD value, then account for apxUSD's own dollar price.",
        sources: [
          { label: "Apyx: apxUSD overview", href: "https://docs.apyx.fi/product-overview/apxusd-overview" },
          { label: "Apyx: apyUSD overview", href: "https://docs.apyx.fi/product-overview/apyusd-overview" },
        ],
      },
      {
        question: "What constraints apply when exiting apyUSD versus apxUSD?",
        answer: "Unwrapping apyUSD into apxUSD uses UnlockReceipt escrow with a 10 bps upfront vault fee and a time-decaying receipt fee up to 2.5% (observed in December 2026 as a three-day minimum claim delay and a 20-day zero-fee target, configurable up to 90 days). Direct apxUSD redemption into USDC is restricted to whitelisted participants, with preferred-share liquidation spreads reflected in the settlement price; non-whitelisted holders exit on secondary pools.",
        sources: [
          { label: "Apyx: how Apyx works", href: "https://docs.apyx.fi/apyx-overview/how-apyx-works" },
          { label: "Apyx: third-party attestations", href: "https://docs.apyx.fi/collateral-and-custody/third-party-attestation" },
        ],
      },
    ],
  },
  "usdt-tether-vs-frax-frax": {
    updatedAt: "2026-12-24",
    sourcesCheckedAt: "2026-12-24",
    intro: "Tether's USDT and Legacy Frax Dollar (FRAX) both target one US dollar under very different backing and exit architectures. USDT is an issuer-redeemable liability with quarterly reserve reports, while legacy FRAX relies on protocol-owned liquidity and AMO balance-sheet management.",
    answer: "Tether discloses U.S. Treasuries and repos alongside precious metals, Bitcoin and secured loans in quarterly BDO Italia attestations, with direct issuer blacklist controls. Legacy FRAX's balance sheet consists mostly of Frax's own tokens (FRAX, sFRAX and LFRAX), with smaller frxUSD and USDe holdings and no independent reserve attestations. Crucially, FRAX holders have no guaranteed right to redeem directly for reserve assets.",
    sections: [
      {
        question: "How do exit routes and assurance disclosures differ?",
        answer: "Verified Tether customers can request direct fiat redemption subject to Tether's US$100,000 minimum and 0.10% fee ($1,000 minimum), backed by quarterly third-party assurance reports. Legacy FRAX relies on AMO smart contracts, governance-managed pools and secondary markets for exit, with self-published balance-sheet reporting and inherited freeze exposure from its frxUSD, USDe and other stablecoin holdings.",
        sources: [
          { label: "Tether: reserve disclosures", href: "https://tether.to/en/transparency" },
          { label: "Tether: redemption minimum and fees", href: "https://tether.to/en/fees/" },
          { label: "Frax: FRAX v3 overview", href: "https://docs.frax.finance/frax-v3-100-cr-and-more/overview" },
          { label: "Frax: Legacy FRAX balance sheet", href: "https://api.frax.finance/v2/lfrax/balance-sheet/latest" },
        ],
      },
    ],
  },
  "usdc-circle-vs-frax-frax": {
    updatedAt: "2026-12-24",
    sourcesCheckedAt: "2026-12-24",
    intro: "Circle's USDC and Legacy Frax Dollar (FRAX) both target one US dollar, pairing a regulated issuer-redeemable stablecoin against a protocol-managed balance sheet. Their reserve transparency, redemption rights and regulatory status differ across every operational layer.",
    answer: "Circle backs USDC with U.S. Treasuries, overnight repos and segregated bank cash through the BlackRock-managed Circle Reserve Fund at BNY Mellon, with monthly Deloitte examinations and EU MiCA EMT authorization. Legacy FRAX is backed mostly by Frax's own tokens (FRAX, sFRAX and LFRAX), with smaller frxUSD and USDe holdings and no third-party examinations or MiCA authorization. USDC carries direct freeze controls, while FRAX inherits freeze exposure.",
    sections: [
      {
        question: "What redemption rights do holders have for USDC versus legacy FRAX?",
        answer: "Eligible Circle Mint customers can redeem USDC 1:1 under Circle's U.S. terms or Circle Europe's MiCA terms, with zero Circle fee on Standard redemptions and 5 bps on gross Express redemptions. Legacy FRAX grants holders no guaranteed direct redemption claim against reserve assets, leaving exits dependent on AMO operations and secondary market liquidity.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Frax: FRAX v3 overview", href: "https://docs.frax.finance/frax-v3-100-cr-and-more/overview" },
          { label: "Frax: Legacy FRAX balance sheet", href: "https://api.frax.finance/v2/lfrax/balance-sheet/latest" },
        ],
      },
    ],
  },
  "xaut-tether-vs-xaum-matrixdock": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Tether Gold (XAUT) and Matrixdock Gold (XAUm) represent one fine troy ounce of physical gold rather than a fixed US dollar. Both track gold. Vault locations, assurance scope and minimum bar sizes separate the two tokens.",
    answer: "TG Commodities backs XAUT with LBMA Good Delivery bars in Swiss vaults under an undisclosed custodian, publishing quarterly BDO attestations reconciling assets and token liabilities. Matrixdock backs XAUm with LBMA 99.99% bars at Brink's and Malca-Amit in Singapore and Hong Kong, though its terms also permit unallocated gold; Bureau Veritas inspects vaulted bars semi-annually without reconciling liabilities. Both carry direct issuer freeze controls.",
    sections: [
      {
        question: "How do physical bar minimums and redemption fees compare?",
        answer: "Both issuers charge verified KYC customers a 25 bps issuer redemption fee, excluding delivery and ancillary costs, but bar minimums differ substantially. XAUT requires a full London Good Delivery bar (a 430 XAUT deposit, with excess tokens returned) for physical delivery in Switzerland only. XAUm physical pickup or secured delivery in Singapore or Hong Kong starts at one 1 kg bar (32.148 XAUm), alongside KYC redemption into USDC or USD fiat within T+3 days.",
        sources: [
          { label: "Tether Gold: reserves and reports", href: "https://gold.tether.to/reports" },
          { label: "Tether Gold: FAQ and redemption terms", href: "https://gold.tether.to/faq" },
          { label: "Matrixdock: XAUm minting and redeeming", href: "https://docs.matrixdock.com/#/english/gold-token-xaum/minting-and-redeeming" },
          { label: "Matrixdock: physical gold vault audits", href: "https://docs.matrixdock.com/#/english/gold-token-xaum/physical-gold-vault-audit" },
        ],
      },
    ],
  },
  "fxusd-f-x-protocol-vs-crvusd-curve": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "f(x) Protocol's fxUSD and Curve's crvUSD both target one US dollar through crypto-collateralized CDP vaults with CeFi-dependent governance. Both rely heavily on custodied wrapped Bitcoin, yet their liquidation mechanics and direct redemption paths differ.",
    answer: "fxUSD is overcollateralized by WBTC and wstETH using automatic position rebalancing, liquidations and a Stability Pool that arbitrages Curve, while allowing permissionless onchain collateral redemption at oracle price when below peg. crvUSD mints against WBTC, cbBTC, ETH, tBTC and liquid-staking tokens using LLAMMA soft-liquidation bands, PegKeeper Curve pools and dynamic borrow rates without a direct collateral-redemption rail. Both carry centralized collateral dependency through wrapped Bitcoin custodians.",
    sections: [
      {
        question: "How do liquidation and direct redemption mechanics compare during volatility?",
        answer: "f(x) Protocol documents permissionless atomic fxUSD redemption into underlying collateral at oracle prices for a 50 bps protocol fee when fxUSD trades below peg, alongside automated rebalancing and Stability Pool absorption. crvUSD avoids hard single-tick liquidations by gradually converting borrower collateral inside LLAMMA AMM bands, leaving token holders to exit via Curve pools rather than redeeming directly against vaults.",
        sources: [
          { label: "f(x) Protocol: documentation", href: "https://fxprotocol.gitbook.io/fx-docs" },
          { label: "f(x) Protocol: rebalances and liquidations", href: "https://fxprotocol.gitbook.io/fx-docs/developers/processing-the-rebalances-and-liquidations" },
          { label: "Curve: crvUSD overview", href: "https://docs.curve.finance/developer/crvusd/overview" },
          { label: "Curve: crvUSD resources", href: "https://resources.curve.finance/" },
        ],
      },
    ],
  },
  "usdf-falcon-vs-susdf-falcon": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "USDf is Falcon Finance's overcollateralized synthetic dollar targeting one US dollar. sUSDf is its ERC-4626 savings wrapper valued at USDf-denominated NAV rather than a fixed dollar peg. The difference is the yield-accruing vault layer and its admin controls, not two separate backing pools.",
    answer: "Depositing USDf into the Ethereum sUSDf vault mints shares whose USDf exchange rate rises as Falcon's delta-neutral strategy rewards vest. Because sUSDf tracks USDf-denominated NAV, a market price above one dollar reflects accrued USDf per share rather than automatically a peg premium. sUSDf inherits all underlying USDf reserve, custody and hedging exposures while adding vault-level cooldown and restriction powers.",
    sections: [
      {
        question: "Why can sUSDf trade above one dollar against USDf's fixed peg?",
        answer: "sUSDf uses ERC-4626 non-rebasing share accounting: vesting USDf rewards increase the USDf backing each share rather than sending additional tokens to holders. Compare sUSDf's market price with its live redeemable USDf value, then account for USDf's dollar price. Measuring sUSDf against a fixed one-dollar peg ignores accrued share value.",
        sources: [
          { label: "Falcon Finance: sUSDf savings documentation", href: "https://docs.falcon.finance/earn/susdf-yield-bearing-token" },
          { label: "Falcon Finance: terms of use", href: "https://docs.falcon.finance/resources/terms-of-use" },
        ],
      },
      {
        question: "How do exit constraints differ between sUSDf and USDf?",
        answer: "Native onchain sUSDf unwrapping into USDf carries no local protocol fee and had a zero-second cooldown as of October 2026, though administrators can impose a cooldown up to 90 days and restrict accounts. Redeeming the resulting USDf through Falcon's whitelisted platform rail is a separate step with a $10,000 minimum, a documented seven-day account-credit cooldown and separate wallet-withdrawal fees.",
        sources: [
          { label: "Falcon Finance: USDf redeem guide", href: "https://docs.falcon.finance/resources/quick-app-guide/navigating-the-swap-tab/redeem" },
          { label: "Falcon Finance: FAQ", href: "https://docs.falcon.finance/resources/frequently-asked-questions-faq" },
        ],
      },
    ],
  },
  "usdc-circle-vs-musd-metamask": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's USDC and MetaMask USD (MUSD) both target one US dollar backed by short-term U.S. Treasuries and cash with direct issuer freeze controls. They differ in issuance architecture, independent assurance track record and published redemption terms.",
    answer: "Circle issues USDC directly against the BlackRock-managed Circle Reserve Fund at BNY Mellon and segregated bank accounts, publishing monthly Deloitte examinations covering assets and liabilities. Bridge (a Stripe company) issues MUSD as an M0 extension backed 100% by M tokens whose T-bills and cash are verified onchain by M0 validators. MetaMask notes independent attestation history is still being built, and redemption fee disclosures diverge.",
    sections: [
      {
        question: "How do reserve verification and redemption disclosures compare?",
        answer: "Circle publishes monthly Deloitte examination reports and a public redemption schedule (zero Circle fee on Standard redemptions, 5 bps on gross Express) alongside U.S. and EEA MiCA terms. MUSD relies on M0's real-time validator dashboard and Bridge's 1:1 issuance infrastructure, with no public numeric redemption fee schedule published in the reviewed Bridge or MetaMask documentation.",
        sources: [
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "MetaMask: MetaMask USD launch overview", href: "https://metamask.io/en-GB/news/introducing-metamask-usd-your-dollar-your-wallet" },
          { label: "Consensys Diligence: MetaMask USD audit", href: "https://diligence.security/audits/2025/08/metamask-usd-token/" },
          { label: "M0 Protocol: minting and burning", href: "https://docs.m0.org/protocol/minting-burning" },
        ],
      },
    ],
  },
  "eurc-circle-vs-eure-monerium": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's EURC and Monerium's EURe both target one euro as MiCA-authorized e-money tokens with direct issuer freeze controls. Both operate under European EMI licenses, but their reserve reporting cadence and direct SEPA access models differ.",
    answer: "Circle Internet Financial Europe SAS (ACPR-licensed in France) backs EURC with euro cash across undisclosed EEA banks and publishes monthly Deloitte examinations covering assets and liabilities. Monerium ehf (licensed by the Central Bank of Iceland) backs EURe with segregated EUR bank deposits and the State Street EUR Liquidity LVNAV Fund, publishing semi-annual financial information. Redemption separates institutional Circle Mint accounts from Monerium's SEPA-linked accounts.",
    sections: [
      {
        question: "How do direct euro redemption channels and fees compare?",
        answer: "Circle Mint targets eligible institutional accounts with zero Circle fee on Standard redemptions (two business days processing before bank settlement), 5 bps on gross Express redemptions, and zero EEA burn fee under Circle Europe terms. Monerium connects KYC-verified individual and business accounts directly to SEPA transfers for 1:1 euro minting and redemption with zero Monerium SEPA fee, leaving third-party bank and onchain transaction costs separate.",
        sources: [
          { label: "Circle: EURC MiCA white paper", href: "https://www.circle.com/fr/legal/mica-eurc-whitepaper" },
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Monerium: financial information", href: "https://monerium.com/financial-information/" },
          { label: "Monerium: business terms of service", href: "https://monerium.com/policies/business-terms-of-service/" },
        ],
      },
    ],
  },
  "lusd-liquity-vs-bold-liquity": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Liquity's LUSD (V1) and BOLD (V2) both target one US dollar through immutable, governance-free crypto vaults with no admin freeze controls. Collateral scope, borrowing rates and redemption ordering separate the two protocol generations.",
    answer: "LUSD accepts ETH only at a 110% minimum collateral ratio with a one-time borrowing fee and zero ongoing interest, which can push LUSD above one dollar during tight supply. BOLD expands immutable collateral to WETH, wstETH and rETH with user-set interest rates routing 75% of revenue to Stability Pools. Both support permissionless atomic collateral redemption minus a dynamic fee starting at 50 bps.",
    sections: [
      {
        question: "How does redemption ordering change between LUSD and BOLD?",
        answer: "When holders redeem LUSD onchain, Liquity V1 draws ETH from the lowest-collateralized Troves first, exposing low-ratio borrowers regardless of cost. In Liquity V2, BOLD redemptions first split across collateral branches in proportion to each branch's outside debt (debt exceeding its Stability Pool balance), then redeem against the lowest user-set interest rates within each selected branch; a fully covered branch receives no allocation while another redeemable branch has positive outside debt, whereas if all redeemable branches have zero outside debt Liquity allocates by total branch debt.",
        sources: [
          { label: "Liquity V1: LUSD redemptions", href: "https://docs.liquity.org/liquity-v1/faq/lusd-redemptions" },
          { label: "Liquity V1: borrowing overview", href: "https://docs.liquity.org/liquity-v1/faq/borrowing" },
          { label: "Liquity V2: BOLD and Earn", href: "https://docs.liquity.org/v2-faq/bold-and-earn" },
          { label: "Liquity V2: redemptions and delegation", href: "https://docs.liquity.org/v2-faq/redemptions-and-delegation" },
        ],
      },
    ],
  },
  "eurc-circle-vs-eurs-stasis": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's EURC and STASIS's EURS both target one euro under centralized issuers with direct contract freeze controls. They diverge sharply on EU MiCA authorization, reserve custody concentration and third-party assurance.",
    answer: "Circle Internet Financial Europe SAS issues EURC as an ACPR-authorized MiCA e-money token backed by euro cash across undisclosed EEA institutions, with monthly Deloitte examinations. STSS (Malta) Limited issues EURS without EU MiCA e-money token authorization, separating its regulatory standing from Circle Europe's EMT regime. STASIS reports 100% euro cash at Lietuvos bankas via NexPay UAB through daily self-reported statements.",
    sections: [
      {
        question: "How do MiCA status and issuer redemption terms compare?",
        answer: "EURC holds MiCA EMT authorization in the EEA and settles via Circle Mint with zero Circle fee on Standard redemptions, 5 bps on gross Express redemptions and zero EEA burn fee under Circle Europe terms. STASIS Terms of Business section 8.8 state zero issuer redemption fees for 1:1 EUR par settlement (network fees separate), while EURS operates outside the EU MiCA e-money token framework.",
        sources: [
          { label: "Circle: EURC MiCA white paper", href: "https://www.circle.com/fr/legal/mica-eurc-whitepaper" },
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "STASIS: reserve transparency", href: "https://stasis.net/transparency" },
          { label: "STASIS: terms of business", href: "https://stasis.net/terms" },
        ],
      },
    ],
  },
  "brla-brla-digital-vs-brl1-brl1": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Avenia's BRLA and BRL1 Consortium's BRL1 both target one Brazilian real through centralized Brazilian issuers with direct contract freeze controls. Independent reserve assurance, asset mix and documented payout rails distinguish the two tokens.",
    answer: "Avenia backs BRLA with BRL cash and cash equivalents across five named Brazilian institutions led by Banco Itau Unibanco and Woovi, with monthly UHY Bendoraytes examinations covering assets and liabilities. BRL1 Consortium S.A. holds BRL repurchase agreements (counterparty undisclosed), federal LFT bonds and Banco XP cash. BRL1 publishes ad-hoc internally prepared, board-approved reports that are explicitly not independently audited.",
    sections: [
      {
        question: "What do the issuers document about cashing out to Brazilian reais?",
        answer: "Avenia's platform terms describe KYC and KYB redemption paid via PIX to matching account-holder details, targeting two-business-day settlement with external-delay exceptions, though public quote docs do not fix a universal numeric fee. BRL1's overview describes an issuer-managed 1:1 BRL route without publishing a numeric redemption fee or binding bank-payout SLA.",
        sources: [
          { label: "Avenia: BRLA transparency page", href: "https://brladigital.notion.site/BRLA-Transparency-Page-238ba143aa2f4338902ee91ebe50298a" },
          { label: "Avenia: platform terms and PIX payouts", href: "https://app.avenia.io/Avenia-TC.pdf" },
          { label: "BRL1: how it works and reserve reports", href: "https://brl1.io/en/como_funciona" },
          { label: "BRL1: official overview", href: "https://brl1.io/en/" },
        ],
      },
    ],
  },
  "eurc-circle-vs-eur0-usual": {
    updatedAt: "2026-12-07",
    sourcesCheckedAt: "2026-12-07",
    intro: "Circle's EURC and Usual's EUR0 both target one euro and carry direct contract freeze controls. EURC is a MiCA-authorized bank-cash e-money token, whereas EUR0 wraps tokenized Eurozone Treasury-bill fund shares through Usual's collateral module.",
    answer: "Circle Internet Financial Europe SAS issues EURC under an ACPR EMI license against euro bank cash examined monthly by Deloitte. Usual mints EUR0 against Spiko EUTBL (tokenized Eurozone sovereign Treasury-bill fund shares) without a MiCA EMT authorization for EUR0 itself or monthly third-party EUR0 examinations. Converting EUR0 into bank euros therefore involves an extra step beyond EUR0's direct RWA redemption rail.",
    sections: [
      {
        question: "What do holders actually receive when redeeming EUR0 versus EURC?",
        answer: "Eligible Circle Mint and EEA holders redeem EURC for bank euros under Circle's terms (zero Circle fee on Standard, 5 bps gross on Express, zero EEA burn fee). EUR0's permissioned direct redemption burns EUR0 for Spiko EUTBL at par minus 3 bps, restricted to Spiko Permission Manager KYC and KYB allowlisted addresses; non-allowlisted holders use Usual's EURC Swapper Engine, which can queue for T+1 to T+5 when buffers empty.",
        sources: [
          { label: "Circle: EURC MiCA white paper", href: "https://www.circle.com/fr/legal/mica-eurc-whitepaper" },
          { label: "Circle: reserve disclosures", href: "https://www.circle.com/transparency" },
          { label: "Usual: EUR0 protocol overview", href: "https://tech.usual.money/overview/features/eur0" },
          { label: "Usual: EUR0 product documentation", href: "https://docs.usual.money/usual-products/usd0-stablecoin/eur0-stablecoin" },
        ],
      },
    ],
  },
};

export interface ComparisonFaqItem {
  question: string;
  answer: string;
}

export interface ComparisonSnippetAnswer {
  question: string;
  answer: string;
  caveat: string;
}

function getStablecoinOrThrow(id: string): StablecoinMeta {
  const coin = TRACKED_META_BY_ID.get(id);
  if (!coin) {
    throw new Error(`Missing stablecoin metadata for static comparison page: ${id}`);
  }
  return coin;
}


/** Lowercase a backing label for prose, but keep acronyms such as "RWA" intact. */
function formatCohortLabel(label: string): string {
  return label.split(" ").map((word) => (word === word.toUpperCase() ? word : word.toLowerCase())).join(" ");
}

export function assertStaticComparePairs() {
  const slugs = new Set<string>();
  const unorderedKeys = new Set<string>();

  for (const [leftId, rightId] of STATIC_COMPARE_PAIRS) {
    if (leftId === rightId) {
      throw new Error(`Static comparison pair cannot compare a coin with itself: ${leftId}`);
    }
    if (FROZEN_IDS.has(leftId) || FROZEN_IDS.has(rightId)) {
      throw new Error(`Static comparison pair includes frozen stablecoin: ${leftId} vs ${rightId}`);
    }

    const slug = buildStaticComparisonSlug(leftId, rightId);
    if (slugs.has(slug)) {
      throw new Error(`Duplicate static comparison slug: ${slug}`);
    }
    slugs.add(slug);

    const unorderedKey = [leftId, rightId].sort().join("::");
    if (unorderedKeys.has(unorderedKey)) {
      throw new Error(`Duplicate static comparison pair: ${leftId} vs ${rightId}`);
    }
    unorderedKeys.add(unorderedKey);
  }
}

function describeBlacklistability(coin: StablecoinMeta): string {
  return getFreezeStatusLabel(getResolvedBlacklistStatus(coin.id), "staticCompareLabel");
}

const NOT_RECORDED = "Not recorded";

function describeReserveSignal(coin: StablecoinMeta): string {
  const proof = coin.proofOfReserves;
  if (proof?.type === "real-time" && !lacksVerifiedReserveReport(proof)) return "Real-time reserve reporting";
  // The storage type cannot distinguish an examination from an audit, so the
  // blanket "{provider} attestations" label is replaced by the shared resolver.
  const proofLabel = getProofOfReservesLabel(proof);
  if (proofLabel) return proofLabel;
  if (coin.collateral) return coin.collateral.split(/[.;]/)[0]?.trim() || NOT_RECORDED;
  return coin.reserves?.length ? "Collateral profile disclosed" : NOT_RECORDED;
}

// Dated grades come from the same scores-latest release mirror the profile
// static HTML cites, so a compare page and its two profiles always agree.
interface ComparisonGrades {
  asOf: string;
  left: SnapshotSafetyAssessment;
  right: SnapshotSafetyAssessment;
}

function getComparisonGrades(left: StablecoinMeta, right: StablecoinMeta): ComparisonGrades | null {
  const leftAssessment = getSnapshotSafetyAssessment(left.id);
  const rightAssessment = getSnapshotSafetyAssessment(right.id);
  if (!leftAssessment || !rightAssessment) return null;
  return { asOf: PUBLIC_DATASET_CURRENT_DATE, left: leftAssessment, right: rightAssessment };
}

function formatGradeScore(assessment: SnapshotSafetyAssessment): string {
  const score = assessment.score !== null ? ` ${assessment.score}/100` : "";
  return `${assessment.grade}${score}${formatSafetyQualifierSuffix(assessment)}`;
}

function formatGradeClause(assessment: SnapshotSafetyAssessment): string {
  const article = assessment.grade.startsWith("A") || assessment.grade === "F" ? "an" : "a";
  const qualifiers = formatSafetyQualifierSuffix(assessment);
  return assessment.score !== null
    ? `${article} ${assessment.grade} Safety Score grade (${assessment.score}/100${qualifiers})`
    : `${article} ${assessment.grade} Safety Score grade${qualifiers}`;
}

function describeCoinWithGrade(coin: StablecoinMeta, assessment: SnapshotSafetyAssessment): string {
  const sameNameAndSymbol = coin.name.trim().toLowerCase() === coin.symbol.trim().toLowerCase();
  return sameNameAndSymbol
    ? `${coin.symbol} (${formatGradeScore(assessment)})`
    : `${coin.name} (${coin.symbol}, ${formatGradeScore(assessment)})`;
}

function buildComparisonGradeSentence(left: StablecoinMeta, right: StablecoinMeta, grades: ComparisonGrades): string {
  return `In the Pharos Safety Score release of ${grades.asOf}, ${left.symbol} held ${formatGradeClause(grades.left)} and ${right.symbol} held ${formatGradeClause(grades.right)}.`;
}

function comparisonPegLabel(coin: StablecoinMeta): string {
  return getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
}

export function buildComparisonIntro(left: StablecoinMeta, right: StablecoinMeta): string {
  const reference = (coin: StablecoinMeta, plural = false) => {
    if (coin.flags.navToken) return `${plural ? "are" : "is"} valued at ${comparisonPegLabel(coin)}`;
    const label = PEG_LABELS[coin.flags.pegCurrency].replace(/\b[A-Z][a-z]+$/, (word) => word.toLowerCase());
    const commodity = coin.flags.pegCurrency === "GOLD" || coin.flags.pegCurrency === "SILVER";
    return `${commodity ? (plural ? "track" : "tracks") : (plural ? "target" : "targets")} ${label}`;
  };
  const pegSentence = comparisonPegLabel(left) === comparisonPegLabel(right)
    ? `Both ${reference(left, true)}.`
    : `${left.symbol} ${reference(left)}, while ${right.symbol} ${reference(right)}.`;
  const structure = (coin: StablecoinMeta) => {
    const { backing, governance } = coin.flags;
    const backingProse = BACKING_DESCRIPTORS[backing].sentenceLabel.replace(/^Crypto/, "crypto");
    return `${backingProse} with ${GOVERNANCE_PROSE_LABELS[governance]} governance`;
  };
  if (left.flags.backing === right.flags.backing && left.flags.governance === right.flags.governance) {
    const profileDetails = [left, right].map((coin) =>
      coin.oneLiner
        ? normalizeWhitespace(stripTermMarkup(coin.oneLiner))
        : coin.contracts?.length ? `${coin.symbol} has ${coin.contracts.length} tracked deployments in Pharos.` : "",
    );
    return [pegSentence, `Both ${left.symbol} and ${right.symbol} are ${structure(left)}.`, ...profileDetails].join(" ");
  }

  const design = (coin: StablecoinMeta) => {
    const { brand, jurisdiction } = coin;
    const label = brand && !coin.name.toLowerCase().includes(brand.toLowerCase())
      ? `${coin.symbol} (${brand})`
      : coin.name;
    const location = jurisdiction?.country ? ` Pharos lists ${jurisdiction.country} as its jurisdiction.` : "";
    return `${label} is ${structure(coin)}.${location}`;
  };
  return `${pegSentence} ${design(left)} ${design(right)}`;
}

function buildComparisonSummary(left: StablecoinMeta, right: StablecoinMeta): string {
  const leftChains = left.contracts?.length;
  const rightChains = right.contracts?.length;
  const chainSentence = !leftChains || !rightChains
    ? "Deployment coverage is incomplete."
    : leftChains === rightChains
      ? `Both have ${leftChains} tracked deployments in Pharos.`
      : `${left.symbol} has ${leftChains} tracked deployments, while ${right.symbol} has ${rightChains}.`;
  const reserveSentence =
    left.flags.backing === right.flags.backing
      ? `Both sit in the ${formatCohortLabel(BACKING_LABELS_SHORT[left.flags.backing])} cohort.`
      : `${left.symbol} is ${BACKING_LABELS_SHORT[left.flags.backing].toLowerCase()}, while ${right.symbol} is ${BACKING_LABELS_SHORT[right.flags.backing].toLowerCase()}.`;

  return `${chainSentence} ${reserveSentence} Use the rows below to separate headline market share from the mechanics that matter during stress: redemption path, reserve signal, blacklistability, and venue depth.`;
}

function buildComparisonDescription(left: StablecoinMeta, right: StablecoinMeta): string {
  const grades = getComparisonGrades(left, right);
  if (grades) {
    const scope = `Safety Scores as of ${grades.asOf}: reserves, redemption, freeze controls and chain reach.`;
    return composeDescription([[
      `${describeCoinWithGrade(left, grades.left)} vs ${describeCoinWithGrade(right, grades.right)}, ${scope}`,
      `${left.symbol} (${formatGradeScore(grades.left)}) vs ${right.symbol} (${formatGradeScore(grades.right)}), ${scope}`,
    ]]);
  }
  const scope = `${left.symbol} vs ${right.symbol} comparison: peg stability, liquidity, reserves, blacklist controls, chain reach, and live Pharos risk signals`;
  return composeDescription([[`${scope} for ${left.name} and ${right.name}.`, `${scope}.`]]);
}

// Fits about 60 characters once the root " | Pharos" suffix is added.
const COMPARISON_TITLE_MAX_LENGTH = 51;

export function buildComparisonTitle(shortTitle: string): string {
  const title = `${shortTitle}: Safety Scores, Reserves & Risk`;
  return title.length <= COMPARISON_TITLE_MAX_LENGTH ? title : `${shortTitle}: Safety Scores & Risk`;
}

function buildStaticComparisonPages(): StaticComparisonPage[] {
  return STATIC_COMPARE_PAIRS.map(([leftId, rightId]) => {
    const left = getStablecoinOrThrow(leftId);
    const right = getStablecoinOrThrow(rightId);
    const shortTitle = `${left.symbol} vs ${right.symbol}`;
    const slug = buildStaticComparisonSlug(left.id, right.id);
    const editorial = COMPARISON_EDITORIAL[slug];
    return {
      slug,
      href: `/compare/${slug}/`,
      title: buildComparisonTitle(shortTitle),
      shortTitle,
      description: buildComparisonDescription(left, right),
      intro: editorial?.intro ?? buildComparisonIntro(left, right),
      summary: editorial?.summary ?? buildComparisonSummary(left, right),
      left,
      right,
      ...(editorial ? { editorial } : {}),
    };
  });
}

// Both `assertStaticComparePairs()` and `buildStaticComparisonPages()` run at
// module evaluation (Next.js build time). A bare throw here surfaces as an
// opaque bundler-wrapped stack, so wrap it to prepend an actionable prefix
// pointing back at the STATIC_COMPARE_PAIRS source before re-throwing.
function buildStaticComparisonPagesOrThrow(): StaticComparisonPage[] {
  try {
    assertStaticComparePairs();
    return buildStaticComparisonPages();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[compare-pages] Invalid STATIC_COMPARE_PAIRS (see src/lib/compare-links.ts): ${detail}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
}

export const STATIC_COMPARISON_PAGES: StaticComparisonPage[] = buildStaticComparisonPagesOrThrow();

export const STATIC_COMPARISON_PAGE_BY_SLUG = new Map(STATIC_COMPARISON_PAGES.map((page) => [page.slug, page]));

export function getStaticComparisonPagesForCoin(coinId: string): StaticComparisonPage[] {
  return STATIC_COMPARISON_PAGES
    .filter((page) => page.left.id === coinId || page.right.id === coinId)
    .sort((left, right) => Number(Boolean(right.editorial)) - Number(Boolean(left.editorial)));
}

export function buildComparisonResearchLinks(page: StaticComparisonPage) {
  return [
    {
      href: buildStablecoinUrl(page.left.id),
      label: `${page.left.name} (${page.left.symbol}) profile`,
    },
    {
      href: buildStablecoinUrl(page.right.id),
      label: `${page.right.name} (${page.right.symbol}) profile`,
    },
    {
      href: buildComparePrefillUrl([page.left.id, page.right.id]),
      label: `Open the live ${page.shortTitle} compare tool`,
    },
    {
      href: "/depeg/",
      label: "Review peg history and active depegs",
    },
    {
      href: "/flows/",
      label: "Check mint/burn pressure",
    },
    {
      href: "/yield/",
      label: "Review yield context",
    },
    {
      href: "/dependency-map/",
      label: "Trace collateral and wrapper dependencies",
    },
    {
      href: "/liquidity/",
      label: "Check DEX liquidity depth before sizing an exit",
    },
  ];
}

export function buildComparisonSnippetAnswer(page: StaticComparisonPage): ComparisonSnippetAnswer {
  const { left, right } = page;
  const grades = getComparisonGrades(left, right);
  const gradeSentence = grades ? buildComparisonGradeSentence(left, right, grades) : null;
  if (page.editorial) {
    return {
      question: `What is the main difference between ${left.symbol} and ${right.symbol}?`,
      answer: gradeSentence ? `${page.editorial.answer} ${gradeSentence}` : page.editorial.answer,
      caveat: `Sources checked ${page.editorial.sourcesCheckedAt}; see the linked issuer documentation below. Open the live ${page.shortTitle} compare tool for current market data. This brief does not rank either token as categorically safer.`,
    };
  }
  const nowSec = Math.floor(Date.now() / 1_000);
  const structuralAnswer = [left, right].map((coin) => describeStaticSafetyLens(coin, nowSec)).join(" ");

  return {
    question: `Which is safer, ${left.symbol} or ${right.symbol}?`,
    answer: gradeSentence ? `${gradeSentence} ${structuralAnswer}` : structuralAnswer,
    caveat: `Open the live ${page.shortTitle} compare tool before acting; peg, liquidity, reserve, flow, and Safety Score data can change after this static brief is generated.`,
  };
}

export interface ComparisonRowSource {
  label: string;
  href: string;
}

export interface ComparisonRow {
  label: string;
  left: string;
  right: string;
  leftSources?: ComparisonRowSource[];
  rightSources?: ComparisonRowSource[];
}

export interface ComparisonEvidenceRow {
  label: string;
  left: string | null;
  right: string | null;
  leftSources?: ComparisonRowSource[];
  rightSources?: ComparisonRowSource[];
}

/**
 * The reviewed evidence rows, in the order they follow `Reserve signal`. The
 * route's table note switches to the evidence-scoped wording only when one of
 * these rows is actually present, so structural-only pairs keep their original
 * provenance note.
 */
const COMPARISON_EVIDENCE_ROW_LABELS = {
  reportPeriod: "Latest reviewed report period",
  assuranceScope: "Assurance scope",
  eligibility: "Direct redemption eligibility",
  minimum: "Redemption minimum",
  feeBasis: "Redemption fee basis",
} as const;

const COMPARISON_EVIDENCE_ROW_LABEL_SET: ReadonlySet<string> = new Set(
  Object.values(COMPARISON_EVIDENCE_ROW_LABELS),
);

/** Whether this page's row projection admitted at least one reviewed evidence row. */
export function hasComparisonEvidenceRows(rows: readonly ComparisonRow[]): boolean {
  return rows.some((row) => COMPARISON_EVIDENCE_ROW_LABEL_SET.has(row.label));
}

const SUSPENDED_ROUTE_ELIGIBILITY = "Route suspended";

interface ComparisonFact {
  value: string;
  sources: ComparisonRowSource[];
}

interface ComparisonReportEvidence {
  period: string | null;
  scope: string;
  sources: ComparisonRowSource[];
}

function isHttpSourceUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

/**
 * Citations point readers at a human-readable page. Machine JSON endpoints
 * (an `/api/` path segment, an `api.` host or a `.json` file) are never
 * rendered as a public source: a fact whose only citation is one of those is
 * withheld rather than published with an unreadable link.
 */
function isCitationPageUrl(url: string): boolean {
  if (!isHttpSourceUrl(url)) return false;
  try {
    const parsed = new URL(url);
    if (/\.json$/i.test(parsed.pathname)) return false;
    // Bridge serves raw JSON on this host. Its reserves dashboard is a separate source.
    if (parsed.hostname.startsWith("api.") || parsed.hostname === "transparency.bridge.xyz") return false;
    return !parsed.pathname.toLowerCase().split("/").includes("api");
  } catch {
    return false;
  }
}

function toCitationSources(
  sources: readonly { label: string; url: string }[],
): ComparisonRowSource[] {
  return sources
    .filter((source) => isCitationPageUrl(source.url))
    .map((source) => ({ label: source.label, href: source.url }));
}

function getComparisonReportEvidence(coin: StablecoinMeta): ComparisonReportEvidence | null {
  const report = coin.proofOfReserves?.latestReport;
  // The reviewed structured report is the authority: never infer a period or
  // scope from the storage type, provider note or build date.
  if (!report || lacksVerifiedReserveReport(coin.proofOfReserves) || report.confidence !== "verified") return null;
  const sources = toCitationSources(report.sources);
  if (sources.length === 0) return null;
  return {
    period: report.periodEnd !== undefined && isValidIsoDateOnly(report.periodEnd) ? report.periodEnd : null,
    scope: `${PROOF_ASSURANCE_METHOD_LABELS[report.assuranceMethod]}; ${PROOF_ASSURANCE_SCOPE_LABELS[report.scope]}; ${LIABILITY_RECONCILIATION_LABELS[report.liabilityReconciliation]}`,
    sources,
  };
}

type RedemptionDoc = NonNullable<RedemptionBackstopConfig["docs"]>[number];

function docsSupporting(
  docs: readonly RedemptionDoc[] | undefined,
  support: RedemptionDocSourceSupport,
): ComparisonRowSource[] {
  return (docs ?? [])
    .filter((doc) => doc.supports?.includes(support))
    .filter((doc) => isCitationPageUrl(doc.url))
    .map((doc) => ({ label: doc.label, href: doc.url }));
}

function mergeRowSources(...groups: readonly ComparisonRowSource[][]): ComparisonRowSource[] {
  const seen = new Set<string>();
  const merged: ComparisonRowSource[] = [];
  for (const group of groups) {
    for (const source of group) {
      if (seen.has(source.href)) continue;
      seen.add(source.href);
      merged.push(source);
    }
  }
  return merged;
}

function formatUsdAmount(value: number): string {
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function formatTokenAmount(value: number): string {
  return value.toLocaleString("en-US", { maximumSignificantDigits: 17 });
}

function withReviewedDate(value: string, reviewedAt: string): string {
  // The review date is a parenthetical on the fact, so a value that already
  // ends a sentence keeps its full stop last: "… are separate (reviewed DATE)."
  const suffix = ` (reviewed ${reviewedAt})`;
  return value.endsWith(".") ? `${value.slice(0, -1)}${suffix}.` : `${value}${suffix}`;
}

function todayFromSeconds(nowSec: number): string {
  return new Date(nowSec * 1_000).toISOString().slice(0, 10);
}

function sourceLabelFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return "Route suspension source";
  }
}

function resolvePhysicalMinimumTokens(
  config: RedemptionBackstopConfig,
  today: string,
): { tokens: number; reviewedAt: string } | null {
  const route = config.physicalToUsd;
  if (route) {
    // On the expiry day the review is still current; the following day is not.
    if (route.reviewExpiresAt < today) return null;
    const tokens = route.lot.minimumTokens ?? config.physicalCommodityDelivery?.minimumDeliveryTokens;
    return tokens == null ? null : { tokens, reviewedAt: route.reviewedAt };
  }
  const tokens = config.physicalCommodityDelivery?.minimumDeliveryTokens;
  if (tokens == null || !config.reviewedAt) return null;
  return { tokens, reviewedAt: config.reviewedAt };
}

function resolveRedemptionEligibility(config: RedemptionBackstopConfig, today: string): ComparisonFact | null {
  if (config.routeStatus === "suspended") {
    const suspension = config.routeSuspension;
    if (!suspension) return null;
    const sources = suspension.sources
      .filter((source) => isCitationPageUrl(source.url))
      .map((source) => ({ label: sourceLabelFromUrl(source.url), href: source.url }));
    return sources.length ? { value: withReviewedDate(SUSPENDED_ROUTE_ELIGIBILITY, suspension.reviewedAt), sources } : null;
  }
  const accessSources = mergeRowSources(docsSupporting(config.docs, "access"));
  if (accessSources.length === 0) return null;
  const physicalRoute = config.physicalToUsd;
  if (physicalRoute) {
    if (physicalRoute.reviewExpiresAt < today) return null;
    // The config's access-scoped docs are the issuer terms; the physical
    // evidence array also carries LBMA and dealer-model sources that cannot
    // support an issuer eligibility claim.
    return {
      value: withReviewedDate(
        REDEMPTION_HOLDER_ELIGIBILITY_LABELS[physicalRoute.eligibility],
        physicalRoute.reviewedAt,
      ),
      sources: accessSources,
    };
  }
  const eligibility = config.holderEligibility ?? resolveDefaultHolderEligibility(config);
  if (eligibility === "unknown" || !config.reviewedAt) return null;
  return {
    value: withReviewedDate(REDEMPTION_HOLDER_ELIGIBILITY_LABELS[eligibility], config.reviewedAt),
    sources: accessSources,
  };
}

interface ComparisonMinimum {
  amount: string;
  unit: "usd" | "physical" | "bar-deposit";
  reviewedAt: string;
  sources: ComparisonRowSource[];
}

function formatComparisonMinimum(minimum: ComparisonMinimum | null): string | null {
  if (!minimum) return null;
  const { amount, unit, reviewedAt } = minimum;
  return withReviewedDate(unit === "bar-deposit" ? `${amount} deposit for a full bar; excess tokens returned` : amount, reviewedAt);
}

function resolveRedemptionMinimum(
  config: RedemptionBackstopConfig,
  coin: StablecoinMeta,
  today: string,
): ComparisonMinimum | null {
  const sources = mergeRowSources(
    docsSupporting(config.docs, "access"),
    docsSupporting(config.v9RouteReviewTerms?.docs, "access"),
  );
  if (sources.length === 0) return null;
  const reviewedMinimum = config.v9RouteReviewTerms?.minRedeemUsd;
  if (reviewedMinimum !== undefined) {
    if (!Number.isFinite(reviewedMinimum)) return null;
    const reviewedAt = config.v9RouteReviewTerms?.reviewedAt ?? config.reviewedAt;
    return reviewedAt ? { amount: formatUsdAmount(reviewedMinimum), unit: "usd", reviewedAt, sources } : null;
  }
  const physical = resolvePhysicalMinimumTokens(config, today);
  if (!physical) return null;
  return {
    amount: `${formatTokenAmount(physical.tokens)} ${coin.symbol}`,
    unit: config.physicalToUsd?.barClass === "good-delivery" ? "bar-deposit" : "physical",
    reviewedAt: physical.reviewedAt,
    sources,
  };
}

function resolveFeeBasisReviewedAt(
  override: ReviewedRedemptionTerms["compactFeeBasis"],
  config: RedemptionBackstopConfig,
  today: string,
): string | null {
  switch (override.termsClock) {
    case "config":
      return config.reviewedAt ?? null;
    case "route-review-terms":
      return config.v9RouteReviewTerms?.reviewedAt ?? null;
    case "physical": {
      const route = config.physicalToUsd;
      if (!route || route.reviewExpiresAt < today) return null;
      return route.reviewedAt;
    }
  }
}

function resolveRedemptionFeeBasis(
  config: RedemptionBackstopConfig,
  coinId: string,
  today: string,
): ComparisonFact | null {
  const feeDescription = config.costModel.feeDescription?.trim();
  if (!feeDescription) return null;
  const configSources = docsSupporting(config.docs, "fees");
  const routeSources = docsSupporting(config.v9RouteReviewTerms?.docs, "fees");
  const sources = mergeRowSources(configSources, routeSources);
  if (sources.length === 0) return null;
  const override = COMPACT_REDEMPTION_FEE_TERMS[coinId];
  if (override) {
    const reviewedAt = resolveFeeBasisReviewedAt(override, config, today);
    return reviewedAt ? { value: withReviewedDate(override.feeBasis, reviewedAt), sources } : null;
  }
  // Only a fee-scoped review can date this claim. An effective date or a
  // contract read in the prose can rule out an older review, never supply one.
  const reviewedAt = [
    configSources.length ? config.reviewedAt : undefined,
    routeSources.length ? config.v9RouteReviewTerms?.reviewedAt : undefined,
  ].filter((date): date is string => Boolean(date)).sort().at(-1);
  const citedDates = feeDescription.match(/\b(?:\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9} \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9} \d{4})\b/g) ?? [];
  const dated = reviewedAt && citedDates.every((date) => Date.parse(`${date} UTC`) <= Date.parse(reviewedAt));
  return { value: dated ? withReviewedDate(feeDescription, reviewedAt) : feeDescription, sources };
}

interface ComparisonSideEvidence {
  report: ComparisonReportEvidence | null;
  eligibility: ComparisonFact | null;
  minimum: ComparisonMinimum | null;
  feeBasis: ComparisonFact | null;
}

function buildComparisonSideEvidence(coin: StablecoinMeta, nowSec: number, today: string): ComparisonSideEvidence {
  const config = getCurrentRedemptionConfig(coin.id, nowSec);
  return {
    report: getComparisonReportEvidence(coin),
    eligibility: config ? resolveRedemptionEligibility(config, today) : null,
    minimum: config && config.routeStatus !== "suspended" ? resolveRedemptionMinimum(config, coin, today) : null,
    feeBasis: config && config.routeStatus !== "suspended" ? resolveRedemptionFeeBasis(config, coin.id, today) : null,
  };
}

function describeStaticSafetyLens(coin: StablecoinMeta, nowSec: number): string {
  const { symbol, proofOfReserves } = coin;
  const proof = getProofOfReservesStyle(proofOfReserves);
  const custody = projectCustodyClientSummary(coin);
  const custodian = custody?.providers.find(({ roleLabel, name }) =>
    (roleLabel === "Custodian" || roleLabel === "Bank") &&
    !/\b(?:vault|smart contract|0x[\da-f]{6,})\b/i.test(name),
  );
  const config = getCurrentRedemptionConfig(coin.id, nowSec);
  const today = todayFromSeconds(nowSec);
  const eligibility = config ? resolveRedemptionEligibility(config, today) : null;
  const minimum = config && config.routeStatus !== "suspended" ? resolveRedemptionMinimum(config, coin, today) : null;
  const standing = buildRegulatoryStandingView(coin);
  const minimumSentence = minimum && (minimum.unit === "usd"
    ? `${symbol} has a ${minimum.amount} direct redemption minimum (last reviewed ${minimum.reviewedAt}).`
    : `The physical redemption minimum is ${minimum.amount} (last reviewed ${minimum.reviewedAt}).`);

  return [
    proof ? `Pharos classifies ${symbol}'s reserve reporting as “${proof.label}”.` : null,
    custody && custodian
      ? `The ${custody.reviewedAt} custody review for ${symbol} lists ${custodian.shortName.replace(/\.+$/, "")}.`
      : null,
    getResolvedBlacklistStatus(coin.id) === null
      ? `${symbol}'s freeze controls are unconfirmed in the registry.`
      : `Pharos records ${describeBlacklistability(coin).toLowerCase()} for ${symbol}.`,
    eligibility ? `Pharos lists direct redemption access for ${symbol} as “${eligibility.value}”.` : null,
    minimumSentence,
    standing ? `Pharos's compliance review reports that ${standing.summary}` : null,
    standing?.reviewedAt ? `Pharos reviewed its GENIUS Act posture on ${standing.reviewedAt}.` : null,
  ].filter(Boolean).join(" ");
}

function appendComparisonEvidenceRow(
  rows: ComparisonEvidenceRow[],
  label: string,
  left: string | null,
  right: string | null,
  leftSources?: ComparisonRowSource[],
  rightSources?: ComparisonRowSource[],
): void {
  // A row with no evidenced side is omitted entirely, never rendered empty.
  if (left === null && right === null) return;
  rows.push({
    label,
    left,
    right,
    ...(left !== null && leftSources?.length ? { leftSources } : {}),
    ...(right !== null && rightSources?.length ? { rightSources } : {}),
  });
}

/**
 * Source-linked evidence for every registered comparison. Cells stay
 * `null` until the final row assembler turns them into "Not recorded", so a
 * one-sided omission is never mistaken for an observed value.
 */
export function buildComparisonEvidenceRows(
  page: StaticComparisonPage,
  nowSec = Math.floor(Date.now() / 1_000),
): ComparisonEvidenceRow[] {
  const today = todayFromSeconds(nowSec);
  const left = buildComparisonSideEvidence(page.left, nowSec, today);
  const right = buildComparisonSideEvidence(page.right, nowSec, today);
  const rows: ComparisonEvidenceRow[] = [];
  appendComparisonEvidenceRow(
    rows,
    COMPARISON_EVIDENCE_ROW_LABELS.reportPeriod,
    left.report?.period ?? null,
    right.report?.period ?? null,
    left.report?.sources,
    right.report?.sources,
  );
  appendComparisonEvidenceRow(
    rows,
    COMPARISON_EVIDENCE_ROW_LABELS.assuranceScope,
    left.report?.scope ?? null,
    right.report?.scope ?? null,
    left.report?.sources,
    right.report?.sources,
  );
  appendComparisonEvidenceRow(
    rows,
    COMPARISON_EVIDENCE_ROW_LABELS.eligibility,
    left.eligibility?.value ?? null,
    right.eligibility?.value ?? null,
    left.eligibility?.sources,
    right.eligibility?.sources,
  );
  appendComparisonEvidenceRow(
    rows,
    COMPARISON_EVIDENCE_ROW_LABELS.minimum,
    formatComparisonMinimum(left.minimum),
    formatComparisonMinimum(right.minimum),
    left.minimum?.sources,
    right.minimum?.sources,
  );
  appendComparisonEvidenceRow(
    rows,
    COMPARISON_EVIDENCE_ROW_LABELS.feeBasis,
    left.feeBasis?.value ?? null,
    right.feeBasis?.value ?? null,
    left.feeBasis?.sources,
    right.feeBasis?.sources,
  );
  return rows;
}

function finalizeComparisonEvidenceRow(row: ComparisonEvidenceRow): ComparisonRow {
  return {
    label: row.label,
    left: row.left ?? NOT_RECORDED,
    right: row.right ?? NOT_RECORDED,
    ...(row.leftSources ? { leftSources: row.leftSources } : {}),
    ...(row.rightSources ? { rightSources: row.rightSources } : {}),
  };
}

export function buildComparisonAtAGlanceRows(
  page: StaticComparisonPage,
  nowSec = Math.floor(Date.now() / 1_000),
): ComparisonRow[] {
  const { left, right } = page;
  const grades = getComparisonGrades(left, right);
  return [
    ...(grades
      ? [{
          label: `Safety Score (as of ${grades.asOf})`,
          left: formatGradeScore(grades.left),
          right: formatGradeScore(grades.right),
        }]
      : []),
    {
      label: "Governance",
      left: GOVERNANCE_LABELS[left.flags.governance],
      right: GOVERNANCE_LABELS[right.flags.governance],
    },
    {
      label: "Backing",
      left: BACKING_LABELS_SHORT[left.flags.backing],
      right: BACKING_LABELS_SHORT[right.flags.backing],
    },
    {
      label: "Peg target",
      left: comparisonPegLabel(left),
      right: comparisonPegLabel(right),
    },
    {
      label: "Yield-bearing",
      left: left.flags.yieldBearing ? "Yes" : "No",
      right: right.flags.yieldBearing ? "Yes" : "No",
    },
    {
      label: "Governance + backing lens",
      left: `${GOVERNANCE_LABELS[left.flags.governance]} / ${BACKING_LABELS_SHORT[left.flags.backing]}`,
      right: `${GOVERNANCE_LABELS[right.flags.governance]} / ${BACKING_LABELS_SHORT[right.flags.backing]}`,
    },
    {
      label: "Blacklist controls",
      left: describeBlacklistability(left),
      right: describeBlacklistability(right),
    },
    {
      label: "Reserve signal",
      left: describeReserveSignal(left),
      right: describeReserveSignal(right),
    },
    ...buildComparisonEvidenceRows(page, nowSec).map(finalizeComparisonEvidenceRow),
    {
      label: "Tracked chains",
      left: describeTrackedChains(left),
      right: describeTrackedChains(right),
    },
  ];
}

function buildComparisonCoinThingJsonLd(coin: StablecoinMeta) {
  const url = `${SITE_URL}${buildStablecoinUrl(coin.id)}`;

  return {
    "@type": "Thing",
    "@id": `${url}#stablecoin`,
    name: coin.name,
    alternateName: coin.symbol,
    url,
    identifier: [buildPharosUrnJsonLdIdentifier("coin", coin.id)],
  };
}

export function buildStaticComparisonJsonLd(
  page: StaticComparisonPage,
  rows: readonly ComparisonRow[] = buildComparisonAtAGlanceRows(page),
) {
  const pageUrl = `${SITE_URL}${page.href}`;
  const itemListId = `${pageUrl}#comparison-rows`;
  const leftThing = buildComparisonCoinThingJsonLd(page.left);
  const rightThing = buildComparisonCoinThingJsonLd(page.right);

  return [
    {
      "@context": "https://schema.org",
      "@type": "WebPage",
      "@id": `${pageUrl}#webpage`,
      name: page.title,
      description: page.description,
      url: pageUrl,
      inLanguage: "en",
      isPartOf: { "@id": `${SITE_URL}#website` },
      about: [leftThing, rightThing],
      mainEntity: { "@id": itemListId },
    },
    {
      "@context": "https://schema.org",
      "@type": "ItemList",
      "@id": itemListId,
      name: `${page.shortTitle} structural comparison rows`,
      numberOfItems: rows.length,
      itemListElement: rows.map((row, index) => ({
        "@type": "ListItem",
        position: index + 1,
        item: {
          "@type": "PropertyValue",
          name: row.label,
          value: `${page.left.symbol}: ${row.left}; ${page.right.symbol}: ${row.right}`,
        },
      })),
    },
  ];
}

export function buildComparisonFaqItems(page: StaticComparisonPage): ComparisonFaqItem[] {
  const { left, right } = page;
  const grades = getComparisonGrades(left, right);
  const safetyAnswer = page.editorial?.safetyAnswer ?? `Safety is not decided by ticker alone. Use this static page for the structural comparison, then open the live ${page.shortTitle} compare tool and Safety Scores page for current V10 Backing, Exit, and Economic Control pillars plus peg behavior, dependency exposure, evidence quality, and whole-score limits.`;

  return [
    {
      question: `What is the main difference between ${left.symbol} and ${right.symbol}?`,
      // Curated pairs keep the FAQ answer equal to the visible short answer.
      answer: page.editorial ? buildComparisonSnippetAnswer(page).answer : page.intro,
    },
    {
      question: `Which is safer: ${left.symbol} or ${right.symbol}?`,
      answer: grades ? `${buildComparisonGradeSentence(left, right, grades)} ${safetyAnswer}` : safetyAnswer,
    },
    {
      question: `Where can I compare current ${left.symbol} and ${right.symbol} data?`,
      answer: page.editorial?.marketAnswer ?? `Open the live ${page.shortTitle} comparison from this page to see current peg behavior, liquidity, flows, and Safety Scores. Use this brief to understand the structural differences, then check each coin's latest evidence before making a decision.`,
    },
  ];
}
