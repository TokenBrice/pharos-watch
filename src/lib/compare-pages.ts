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
  getProofOfReservesStyle,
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
import { COMPARISON_EVIDENCE_PILOT_SLUGS } from "@/lib/presentation-pilots.mjs";
import { STATIC_COMPARE_PAIRS, buildComparePrefillUrl, buildStaticComparisonSlug } from "@/lib/compare-links";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { composeDescription, lacksVerifiedReserveReport, normalizeWhitespace } from "@/lib/page-metadata";
import { getCurrentRedemptionConfig } from "@/lib/redemption-review-currency";
import { buildRegulatoryStandingView } from "@/lib/regulatory-standing";
import { getSnapshotSafetyAssessment, type SnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { projectCustodyClientSummary } from "@/lib/stablecoin-detail-custody-client";
import { stripTermMarkup } from "@/lib/term-markup";
import { buildStablecoinUrl } from "@shared/lib/urls";

export { STATIC_COMPARE_PAIRS };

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
    updatedAt: "2026-12-03",
    sourcesCheckedAt: "2026-12-03",
    intro: "Avenia's BRLA and Transfero's BRZ both target one Brazilian real. Avenia documents payouts through PIX, while Transfero describes BRZ redemption through regulated partners.",
    answer: "Avenia's terms describe verified-customer access and PIX payouts to matching account-holder details for BRLA. Transfero describes a partner-based redemption route for BRZ. The reviewed BRZ materials do not establish a current fee or a maximum end-to-end fiat payout time.",
    sections: [
      {
        question: "What can a holder verify about cashing out to reais?",
        answer: "Avenia's terms describe normal settlement within two business days, with exceptions for external delays. Transfero's BRZ page describes the redemption channel through partners. Pharos's October 14, 2026 review did not revalidate the historical BRZ tariff as current.",
        sources: [
          { label: "Avenia: platform terms and PIX payouts", href: "https://app.avenia.io/Avenia-TC.pdf" },
          { label: "Transfero: BRZ backing and redemption", href: "https://transfero.com/brz-stablecoin" },
        ],
      },
    ],
  },
  "usdc-circle-vs-usdg-paxos": {
    updatedAt: "2026-09-06",
    sourcesCheckedAt: "2026-09-06",
    intro: "USDC and Global Dollar (USDG) both target one US dollar. Circle and Paxos operate separate issuance and redemption arrangements, so the practical comparison starts with reserve disclosures and the cash-out route available to you.",
    answer: "USDC is Circle's dollar token; USDG is Paxos's Global Dollar. Both use dollar-denominated reserves, but holding either token does not by itself establish access to its issuer's direct redemption service. Compare the applicable account terms and the liquidity on the chain and venue you use.",
    sections: [
      {
        question: "How do USDC and USDG reserves compare?",
        answer: "Circle says most USDC reserves are invested in the Circle Reserve Fund, a government money market fund. Paxos describes USDG reserves as US dollar deposits, US Treasuries and cash equivalents. These asset categories alone do not establish a safety ranking: report dates, custodians and access to the reserves during stress also matter.",
        sources: [
          { label: "Circle: USDC reserves", href: "https://www.circle.com/usdc" },
          { label: "Paxos: mint and redeem", href: "https://www.paxos.com/mint-and-redeem" },
        ],
      },
      {
        question: "Can every holder redeem USDC or USDG directly for dollars?",
        answer: "Direct redemption and selling on an exchange are different exit routes. Circle's terms distinguish customer categories and make redemption subject to applicable eligibility and compliance requirements. Paxos also sets issuer-specific terms for its dollar stablecoins. Check the terms that apply to your jurisdiction and account; an exchange balance is not proof of a direct issuer account or an immediate bank payout.",
        sources: [
          { label: "Circle: USDC terms", href: "https://www.circle.com/legal/usdc-terms" },
          { label: "Paxos: dollar stablecoin terms", href: "https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions" },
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
  const status = getResolvedBlacklistStatus(coin.id);
  if (status === true) return "Issuer blacklist controls";
  if (status === "inherited") return "Upstream freeze exposure";
  if (status === "possible") return "Possible freeze or upstream-blacklist exposure";
  return "No clear blacklist signal";
}

function describeReserveSignal(coin: StablecoinMeta): string {
  if (coin.proofOfReserves?.type === "real-time") return "Real-time reserve reporting";
  // The storage type cannot distinguish an examination from an audit, so the
  // blanket "{provider} attestations" label is replaced by the shared resolver.
  const proofStyle = getProofOfReservesStyle(coin.proofOfReserves);
  if (proofStyle) return proofStyle.label;
  if (coin.collateral) return coin.collateral.split(/[.;]/)[0]?.trim() ?? "Collateral profile disclosed";
  return "Collateral profile disclosed";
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
  return assessment.score !== null ? `${assessment.grade} ${assessment.score}/100` : assessment.grade;
}

function formatGradeClause(assessment: SnapshotSafetyAssessment): string {
  const article = assessment.grade.startsWith("A") || assessment.grade === "F" ? "an" : "a";
  return assessment.score !== null
    ? `${article} ${assessment.grade} Safety Score grade (${assessment.score}/100)`
    : `${article} ${assessment.grade} Safety Score grade`;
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

function buildComparisonIntro(left: StablecoinMeta, right: StablecoinMeta): string {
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
        : `${coin.symbol} has ${coin.contracts?.length ?? 0} tracked deployments in Pharos.`,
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
  const leftChains = left.contracts?.length ?? 0;
  const rightChains = right.contracts?.length ?? 0;
  const chainSentence =
    leftChains === rightChains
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
      summary: buildComparisonSummary(left, right),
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

for (const slug of COMPARISON_EVIDENCE_PILOT_SLUGS) {
  if (!STATIC_COMPARISON_PAGE_BY_SLUG.has(slug)) {
    throw new Error(`[compare-pages] Evidence-row pilot slug is not a registered static comparison page: ${slug}`);
  }
}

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

const NOT_RECORDED = "Not recorded";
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
    if (parsed.hostname.toLowerCase().startsWith("api.")) return false;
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
  if (!report || report.confidence !== "verified") return null;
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
  return value.toLocaleString("en-US", { maximumSignificantDigits: 4 });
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
    return {
      value: withReviewedDate(SUSPENDED_ROUTE_ELIGIBILITY, suspension.reviewedAt),
      sources: suspension.sources
        .filter((source) => isCitationPageUrl(source.url))
        .map((source) => ({ label: sourceLabelFromUrl(source.url), href: source.url })),
    };
  }
  const accessSources = docsSupporting(config.docs, "access");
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
  unit: "usd" | "physical";
  reviewedAt: string;
  sources: ComparisonRowSource[];
}

function formatComparisonMinimum(minimum: ComparisonMinimum | null): string | null {
  if (!minimum) return null;
  const { amount, unit, reviewedAt } = minimum;
  return withReviewedDate(unit === "usd" ? amount : `${amount} deposit for a full bar; excess tokens returned`, reviewedAt);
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
    unit: "physical",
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
  const sources = mergeRowSources(
    docsSupporting(config.docs, "fees"),
    docsSupporting(config.v9RouteReviewTerms?.docs, "fees"),
  );
  if (sources.length === 0) return null;
  const override = COMPACT_REDEMPTION_FEE_TERMS[coinId];
  if (override) {
    const reviewedAt = resolveFeeBasisReviewedAt(override, config, today);
    return reviewedAt ? { value: withReviewedDate(override.feeBasis, reviewedAt), sources } : null;
  }
  if (!config.reviewedAt) return null;
  return { value: withReviewedDate(feeDescription, config.reviewedAt), sources };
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
    minimum: config ? resolveRedemptionMinimum(config, coin, today) : null,
    feeBasis: config ? resolveRedemptionFeeBasis(config, coin.id, today) : null,
  };
}

function describeStaticSafetyLens(coin: StablecoinMeta, nowSec: number): string {
  const { symbol, proofOfReserves } = coin;
  const proof = lacksVerifiedReserveReport(proofOfReserves) ? null : getProofOfReservesStyle(proofOfReserves);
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
    : `A full-bar redemption requires a ${minimum.amount} deposit (last reviewed ${minimum.reviewedAt}).`);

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
 * Bounded source-linked evidence rows for the W2/C8 pilot pairs. Cells stay
 * `null` until the final row assembler turns them into "Not recorded", so a
 * one-sided omission is never mistaken for an observed value.
 */
export function buildComparisonEvidenceRows(
  page: StaticComparisonPage,
  nowSec = Math.floor(Date.now() / 1_000),
): ComparisonEvidenceRow[] {
  if (!COMPARISON_EVIDENCE_PILOT_SLUGS.has(page.slug)) return [];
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
      left: `${left.contracts?.length ?? 0} deployments`,
      right: `${right.contracts?.length ?? 0} deployments`,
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
  const safetyAnswer = `Safety is not decided by ticker alone. Use this static page for the structural comparison, then open the live ${page.shortTitle} compare tool and Safety Scores page for current V10 Backing, Exit, and Economic Control pillars plus peg behavior, dependency exposure, evidence quality, and structural caps.`;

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
      answer: `Open the live ${page.shortTitle} comparison from this page to see current peg behavior, liquidity, flows, and Safety Scores. Use this brief to understand the structural differences, then check each coin's latest evidence before making a decision.`,
    },
  ];
}
