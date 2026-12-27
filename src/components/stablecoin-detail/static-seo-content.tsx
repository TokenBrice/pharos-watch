import Link from "next/link";
import { IntentLink } from "@/components/intent-link";
import { Fragment, type ReactNode } from "react";
import { ArrowRight, Bell, Code2, Rss } from "lucide-react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import {
  BACKING_LABELS,
  GOVERNANCE_LABELS,
  STABLECOIN_STATUS_LABELS,
  getMechanismArchetypeCtaNoun,
  getProfilePegLabel,
  getProofOfReservesLabel,
  lacksVerifiedReserveReport,
  NO_VERIFIED_RESERVE_REPORT_LABEL,
  resolveMechanismArchetype,
} from "@shared/lib/classification";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getInfrastructureLabel } from "@shared/lib/infrastructure";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { getReserves } from "@shared/lib/reserve-templates";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { formatProseList, formatUtcDayLabel } from "@shared/lib/format";
import {
  GENIUS_APPLICABILITY_LABELS,
  GENIUS_AUTHORIZATION_STATUS_DESCRIPTIONS,
  GENIUS_DASP_OFFER_SALE_STATUS_LABELS,
  GENIUS_ENFORCEMENT_STATUS_LABELS,
} from "@shared/lib/genius";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import {
  resolveDefaultHolderEligibility,
  resolveReviewedRedemptionSettlement,
  type RedemptionBackstopConfig,
} from "@shared/lib/redemption-backstop-configs/shared";
import type {
  RedemptionHolderEligibility,
  RedemptionSettlementModel,
} from "@shared/types/redemption";
import type {
  StablecoinAiSummary,
} from "@shared/types/editorial";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import {
  AI_SUMMARY_UNAVAILABLE_NOTICE,
  buildStaticAiSummaryClaimValues,
  hasAvailableAiSummaryClaims,
  resolveAiSummaryClaims,
} from "@shared/lib/ai-summary-claims";
import { buildAiDisclosureLine, formatAiSummaryDate } from "@/components/ai-summary/ai-disclosure";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { formatCoinDisplayLabel, getPublicListingStatusReason } from "@shared/lib/metadata-copy";
import { buildFreezeControlDescriptor, describeFreezeControl } from "@/lib/stablecoin-detail-blacklistability-client";
import { isBlacklistTrackedStablecoinId } from "@shared/lib/blacklist-contract-specs";
import { isReserveDriftAlertEligible } from "@/lib/stablecoin-detail-client-coin";
import { buildStaticCompareHref } from "@/lib/compare-links";
import { buildContractDeploymentParts } from "@/lib/contract-deployment-summary";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { dateScore, formatFuzzyDate, isWithinPostLaunchRetentionWindow } from "@/lib/pre-launch";
import type { FaqItem } from "@/lib/faq";
import { normalizeWhitespace } from "@/lib/page-metadata";
import { formatSafetyQualifierSuffix, getSnapshotSafetyAssessment, type SnapshotReleasePin } from "@/lib/safety-grade-snapshot";
import { getCurrentRedemptionConfig } from "@/lib/redemption-review-currency";
import { STABLECOIN_HISTORICAL_CONTEXT } from "@/lib/stablecoin-detail-historical-context";
import { buildPegLandingUrl } from "@/lib/peg-landing";
import {
  buildBackingTaxonomyUrl,
  buildGovernanceTaxonomyUrl,
  buildInfrastructureTaxonomyUrl,
} from "@/lib/stablecoin-taxonomy-urls";
import { stripTermMarkup } from "@/lib/term-markup";
import { DETAIL_MODULE_TITLE_CLASS } from "@/components/stablecoin-detail/section-title-class";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getVariantAccessibleLabel, getVariantDisplay } from "@shared/lib/variant-display";
import { ListingStateBanner, type ActivePeerOfframp } from "@/components/stablecoin-detail/listing-state-banner";
import {
  getDisplayedVariantSiblings,
  getSameTickerStablecoins,
  SameTickerStablecoins,
} from "@/components/stablecoin-detail/same-ticker-stablecoins";

interface StablecoinDetailSeoContentProps {
  coin: StablecoinMeta;
  includeHeading?: boolean;
  /** Rendered after the dossier: skip the blocks the dossier and the FAQ below already carry. */
  afterDossier?: boolean;
  summary?: StablecoinAiSummary | null;
  /** Active cohort peers surfaced as an off-ramp on quarantined profiles. */
  activePeers?: readonly ActivePeerOfframp[];
  logos?: Record<string, string>;
}

const LINK_PILL_CLASS =
  "pharos-focus-ring inline-flex min-h-9 items-center rounded-full border border-border/60 bg-background/60 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground";
const STATIC_PILL_CLASS =
  "inline-flex min-h-9 items-center rounded-full border border-border/60 bg-background/60 px-3 py-1 text-xs font-medium text-muted-foreground";
const ACTION_LINK_CLASS =
  "pharos-focus-ring inline-flex min-h-10 items-center gap-2 rounded-full border border-border/60 bg-background/70 px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:border-foreground/30 hover:bg-accent";

const FACT_LABEL_CLASS = "pharos-label";
const FACT_VALUE_CLASS = "mt-1 text-sm leading-relaxed text-foreground";
const ACTION_ICON_CLASS = "h-3.5 w-3.5 shrink-0 text-muted-foreground";
const INLINE_LINK_CLASS = "pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline";

const EN_SENTENCE_SEGMENTER = new Intl.Segmenter("en", { granularity: "sentence" });
const ABBREVIATION_STOP_PATTERN = /\b(?:(?:[A-Z]\.){2,}|S\.r\.l\.|Inc\.|Ltd\.|Corp\.|No\.|vs\.|e\.g\.|i\.e\.)\s*$/;

function segmentSentences(text: string): string[] {
  const merged: string[] = [];
  for (const { segment } of EN_SENTENCE_SEGMENTER.segment(text)) {
    if (merged.length > 0 && ABBREVIATION_STOP_PATTERN.test(merged[merged.length - 1]!)) {
      merged[merged.length - 1] += segment;
    } else {
      merged.push(segment);
    }
  }
  return merged;
}

function summarizeText(text: string, maxLength = 280): string {
  const normalized = normalizeWhitespace(stripTermMarkup(text));
  if (normalized.length <= maxLength) return normalized;

  const sentences = segmentSentences(normalized);
  let complete = "";
  for (const segment of sentences) {
    const candidate = `${complete}${segment}`;
    if (candidate.trimEnd().length > maxLength) break;
    complete = candidate;
  }
  // A single long sentence is preferable to a fragment that can drop a
  // redemption restriction or other qualification.
  return complete.trimEnd() || sentences[0]!.trim();
}

function formatJurisdiction(coin: StablecoinMeta): string | null {
  const jurisdiction = coin.jurisdiction;
  if (!jurisdiction) return null;
  return [jurisdiction.country, jurisdiction.regulator, jurisdiction.license].filter(Boolean).join(" / ") || null;
}

function renderInlineList(items: readonly ReactNode[]): ReactNode {
  return items.map((item, index) => (
    <Fragment key={index}>
      {index > 0 ? (index === items.length - 1 ? (items.length === 2 ? " and " : ", and ") : ", ") : null}
      {item}
    </Fragment>
  ));
}

function ContractSummary({ coin }: { coin: StablecoinMeta }) {
  const { count, sample, chainNames, remaining: remainingCount, deploymentLabel } = buildContractDeploymentParts(
    coin.contracts,
  );

  const sampleChains = sample.map((contract, index) => {
    const meta = CHAIN_META[contract.chain];
    const label = chainNames[index];

    if (!meta) {
      return <span key={`${contract.chain}-${contract.address}`}>{label}</span>;
    }

    return (
      <Link
        key={`${contract.chain}-${contract.address}`}
        href={`/chains/${contract.chain}/`}
        className={INLINE_LINK_CLASS}
        aria-label={`View ${label} chain profile`}
      >
        {label}
      </Link>
    );
  });
  const remaining = remainingCount > 0 ? `, plus ${remainingCount} more` : "";

  return (
    <span>
      {count} {deploymentLabel} tracked across {renderInlineList(sampleChains)}
      {remaining}.
    </span>
  );
}

/**
 * The launch timeline a freshly promoted coin keeps from its pre-launch
 * dossier, oldest first, through its post-launch retention window. Rendered
 * only inside that window; sources link where the record carries one, and each
 * milestone keeps its reviewed description so caveats travel with the title.
 */
function PostLaunchTimeline({ milestones }: { milestones: NonNullable<StablecoinMeta["milestones"]> }) {
  const ordered = [...milestones].sort((left, right) => dateScore(left.date) - dateScore(right.date));
  return (
    <div className="pharos-inset px-3 py-3">
      <p className="pharos-label">Launch timeline</p>
      <ol className="mt-2 space-y-1.5 text-sm leading-relaxed text-foreground">
        {ordered.map((milestone) => (
          <li key={`${milestone.date}-${milestone.title}`}>
            <time dateTime={milestone.date} className="pharos-numeric text-xs text-muted-foreground">
              {formatFuzzyDate(milestone.date)}
            </time>
            <span aria-hidden="true" className="text-muted-foreground"> · </span>
            {milestone.sourceUrl ? (
              <a href={milestone.sourceUrl} rel="noopener noreferrer" className={INLINE_LINK_CLASS}>
                {milestone.title}
              </a>
            ) : (
              milestone.title
            )}
            {milestone.description ? (
              <span className="block text-xs text-muted-foreground">{milestone.description}</span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function VariantRelationshipSummary({ coin }: { coin: StablecoinMeta }) {
  if (!coin.variantOf || !coin.variantKind) return null;

  const parent = TRACKED_META_BY_ID.get(coin.variantOf);
  if (!parent) return null;

  const display = getVariantDisplay(coin.variantKind);
  const variantLabel = getVariantAccessibleLabel(coin.variantKind).toLowerCase();
  const siblings = getDisplayedVariantSiblings(coin);

  return (
    <div className="pharos-inset px-3 py-3">
      <p className="pharos-label">Variant relationship</p>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        {formatCoinDisplayLabel(coin)} is modeled as a {variantLabel} of{" "}
        <Link
          href={buildStablecoinUrl(parent.id)}
          className={INLINE_LINK_CLASS}
          aria-label={`View ${formatCoinDisplayLabel(parent)} parent asset`}
        >
          {formatCoinDisplayLabel(parent)}
        </Link>
        . Pharos treats parent stress, redemption, mint authority, and dependency context as relevant to this variant
        before interpreting its own live metrics.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <span
          className={`inline-flex min-h-8 items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${display.badgeClass}`}
        >
          {display.fullLabel}
        </span>
        {siblings.map((sibling) => (
          <Link
            key={sibling.id}
            href={buildStablecoinUrl(sibling.id)}
            className={LINK_PILL_CLASS}
            aria-label={`View related ${sibling.name} (${sibling.symbol}) variant`}
          >
            {sibling.name} ({sibling.symbol})
          </Link>
        ))}
      </div>
    </div>
  );
}

function describeReserveEvidence(coin: StablecoinMeta): string {
  const proof = coin.proofOfReserves;
  // Mid-sentence form of the shared absence label, never a named provider (ADR-29).
  if (lacksVerifiedReserveReport(proof)) return NO_VERIFIED_RESERVE_REPORT_LABEL.replace(/^No/, "no");
  if (proof) {
    const label = getProofOfReservesLabel(proof);
    return proof.provider ? `${label} from ${proof.provider}` : label;
  }
  if (coin.liveReservesConfig?.adapter === "alchemix-myt") {
    return "a dated reserve review of gross V3 MYT vault assets alongside a display-only on-chain vault probe";
  }
  if (coin.liveReservesConfig) {
    return "a live reserve feed";
  }
  if (coin.id === "msusd-metronome" && coin.reserveReview?.knownUnknownExposurePct === 100) {
    return "reviewed collateral eligibility with no verified msUSD allocation";
  }
  if (coin.id === "dusd-alto" && coin.reserveReview?.scope === "selected-slices") {
    return "an on-chain estimate of the outside collateral at the protocol's own oracle prices";
  }
  if (coin.reserveReview?.scope === "selected-slices") {
    if (coin.reserveReview.knownUnknownExposurePct === 100) return "a reserve review with unresolved allocation";
    return coin.reserveReview.scopedWeights ? "a scoped reserve report" : "a review of selected holdings";
  }
  if (coin.reserves?.length) {
    return "a reviewed reserve composition";
  }
  return "no proof-of-reserves report listed";
}

function buildSafetyAnswer(coin: StablecoinMeta, release?: SnapshotReleasePin): string {
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const reserveEvidence = describeReserveEvidence(coin);
  const freezeControl = describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).sentence;

  if (coin.status === "frozen") {
    return `${coin.name} is a frozen Pharos archive, not a current safety endorsement. The archived profile records a ${governanceLabel} governance model, ${backingLabel} backing, ${reserveEvidence}, and notes that ${freezeControl}.`;
  }

  if (coin.status === "quarantined" || coin.status === "delisted") {
    return `${coin.name} is not in Pharos's active universe. ${coin.listingStatusReview ? getPublicListingStatusReason(coin.listingStatusReview.reason) : "Its listing is retained only as a static catalog record."}`;
  }

  const coinFact = buildCoinSpecificRiskSentence(coin);

  if (isTokenizedFundId(coin.id)) {
    return `Pharos tracks ${formatCoinDisplayLabel(coin)} as a tokenized fund for reserve and dependency transparency and does not assign fund shares a stablecoin Safety Score letter grade. ${coinFact} See the Tokenized fund panel on this page for holdings, NAV pricing, redemption terms, and investor eligibility.`;
  }

  const asOf = formatIsoDayLabel(release?.snapshotDate ?? PUBLIC_DATASET_CURRENT_DATE);
  const liveRead =
    "The grade moves as reserve, redemption, peg and control evidence changes; the live Safety Score on this page shows the current reading.";

  const assessment = release ? (release.assessments[coin.id] ?? null) : getSnapshotSafetyAssessment(coin.id);
  if (!assessment) {
    return `As of ${asOf}, Pharos had not published a Safety Score grade for ${coin.symbol}, so this answer makes no overall safety call. ${coinFact} The live Safety Score on this page shows a grade once one is published.`;
  }

  const gradeClause = assessment.score !== null
    ? `${assessment.grade} (${assessment.score}/100${formatSafetyQualifierSuffix(assessment)})`
    : `${assessment.grade}${formatSafetyQualifierSuffix(assessment)}`;
  const tierSentence = {
    safe: "That grade is in the Score's upper band, which does not rule out losses.",
    neutral: "That is a middle-band grade: it meets baseline expectations but carries meaningful weaknesses.",
    risky: "That is a low-band grade, which flags significant structural risk.",
  }[assessment.bucket];

  return `As of ${asOf}, Pharos grades ${coin.symbol} ${gradeClause} on its Safety Score. ${coinFact} ${tierSentence} ${liveRead}`;
}

/**
 * Report type plus the provider only when its whole field is a short name:
 * a cut provider note can drop the qualification ("issuer states …, but no
 * dated report is publicly retrievable"), which stays in the profile facts.
 */
function compactReserveEvidence(coin: StablecoinMeta): string {
  const proof = coin.proofOfReserves;
  if (!proof || lacksVerifiedReserveReport(proof)) return describeReserveEvidence(coin);
  const label = getProofOfReservesLabel(proof);
  const provider = proof.provider?.trim();
  // A trailing abbreviation ("S.r.l.") still reads as a name; a mid-field stop or clause does not.
  const named = provider && provider.length <= 60 && !/[();]|[.,]\s/.test(provider) ? ` from ${provider.replace(/\.$/, "")}` : "";
  const selfAttested = proof.attestorTier === "self" && proof.type !== "self-reported" ? " (self-attested)" : "";
  return `${label}${selfAttested}${named}`;
}

/**
 * Static/verdict reserve-evidence label grounded in the coin's reviewed
 * provenance. Never labels static, historical, scoped, or undisclosed slices
 * as "(a live reserve feed)".
 */
function compactVerdictReserveEvidence(coin: StablecoinMeta, isUnknownAllocation: boolean): string {
  const proof = coin.proofOfReserves;
  if (lacksVerifiedReserveReport(proof)) return NO_VERIFIED_RESERVE_REPORT_LABEL.replace(/^No/, "no");
  if (proof) return compactReserveEvidence(coin);
  if (coin.liveReservesConfig?.adapter === "alchemix-myt") {
    return "a dated reserve review of gross V3 MYT vault assets alongside a display-only on-chain vault probe";
  }
  if (coin.id === "msusd-metronome" && coin.reserveReview?.knownUnknownExposurePct === 100) {
    return "reviewed collateral eligibility with no verified msUSD allocation";
  }
  if (coin.id === "dusd-alto" && coin.reserveReview?.scope === "selected-slices") {
    return "an on-chain estimate of outside collateral at the protocol's own oracle prices";
  }
  if (coin.reserveReview?.scope === "selected-slices") {
    if (isUnknownAllocation) return "a reserve review with unresolved allocation";
    return coin.reserveReview.scopedWeights ? "a scoped reserve report" : "a review of selected holdings";
  }
  if (isUnknownAllocation) return "no proof-of-reserves report listed";
  if (coin.reserves?.length) return "a reviewed reserve composition";
  return "no proof-of-reserves report listed";
}

function buildCoinSpecificVerdictSentence(coin: StablecoinMeta): string {
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const parent = coin.variantOf && coin.variantKind ? TRACKED_META_BY_ID.get(coin.variantOf) : undefined;
  const archetype = resolveMechanismArchetype(coin, TRACKED_META_BY_ID);

  const review = coin.reserveReview;
  const issuancePaths = coin.id === "dusd-alto" && review?.scope === "selected-slices";
  const holdingsOnly = review?.scope === "selected-slices" && !review.scopedWeights && !issuancePaths;
  const isScopedWeights = review?.scope === "selected-slices" && Boolean(review.scopedWeights) && !issuancePaths;
  const slices = (coin.reserves?.length ? getReserves(coin)!.reserves : []).filter((slice) => slice.pct > 0);
  if (!holdingsOnly) slices.sort((left, right) => right.pct - left.pct);

  // A single aggregate bucket gives no weights within it. Multiple reviewed
  // weights can be known even when every upstream exposure is unresolved.
  const hasWeights = !holdingsOnly && slices.length > 1;
  const unresolved = review?.knownUnknownExposurePct;
  const isUnknownAllocation = !hasWeights && (unresolved === 100
    || (holdingsOnly && review.nonLinkDispositions?.some((row) => row.disposition === "insufficient-evidence") === true));
  const dated = review?.compositionAsOf
    ? ` as of ${formatIsoDayLabel(review.compositionAsOf)}`
    : review?.reviewedAt
      ? ` in its ${formatIsoDayLabel(review.reviewedAt)} review`
      : "";
  const reserveEvidence = compactVerdictReserveEvidence(coin, isUnknownAllocation);

  const fallbackUsesBackingLabel = !isUnknownAllocation && slices.length === 0;
  const subjectNoun = parent && coin.variantKind
    ? `This ${getVariantAccessibleLabel(coin.variantKind).toLowerCase()} of ${formatCoinDisplayLabel(parent)}`
    : archetype
      ? `This ${getMechanismArchetypeCtaNoun(archetype)} stablecoin`
      : fallbackUsesBackingLabel
        ? "This stablecoin"
        : `This ${backingLabel} stablecoin`;

  let backingClause: string;
  if (isUnknownAllocation) {
    backingClause = `has an undisclosed or unverified reserve allocation (${reserveEvidence})`;
  } else if (issuancePaths && slices.length > 0) {
    const top = slices[0]!;
    backingClause = `shows ${formatPercent(top.pct)} ${top.name} among reviewed outside collateral${dated} (${reserveEvidence})`;
  } else if (isScopedWeights && slices.length > 0) {
    const top = slices[0]!;
    const denominator = SCOPED_RESERVE_DENOMINATORS[coin.id] ?? "its scoped reserve report";
    backingClause = `records ${formatPercent(top.pct)} ${top.name} of ${denominator}${dated} (${reserveEvidence})`;
  } else if (holdingsOnly && slices.length > 0) {
    backingClause = `identifies ${slices[0]!.name} among selected holdings${dated} (${reserveEvidence})`;
  } else if (slices.length > 0) {
    const top = slices[0]!;
    backingClause = coin.id === "alusdb-alchemix"
      ? `records ${formatPercent(top.pct)} ${top.name} of gross Base MYT vault assets${dated} (${reserveEvidence})`
      : `is led by ${formatPercent(top.pct)} ${top.name}${dated} (${reserveEvidence})`;
  } else {
    backingClause = `is classified as ${backingLabel} (${reserveEvidence})`;
  }
  if (hasWeights && unresolved != null && unresolved >= 1) {
    backingClause += unresolved === 100
      ? ", with underlying exposure fully unresolved"
      : `, with ${formatPercent(unresolved)} of underlying exposure unresolved`;
  }

  const redemptionConfig = getCurrentRedemptionConfig(coin.id);
  const controlFacts = [
    describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).compact,
    redemptionConfig ? describeRedemptionFact(coin.id, redemptionConfig) : null,
  ].filter((fact): fact is string => fact !== null);

  if (controlFacts.length === 0) {
    return `${subjectNoun} ${backingClause}.`;
  }
  return `${subjectNoun} ${backingClause}, where ${controlFacts.join(", and ")}.`;
}

/**
 * First-fold answer for "Is {X} safe?" on active stablecoin profiles
 * (Operator A6): leads with the dated Safety Score grade when published
 * (or dated unrated notice when absent), followed by a coin-specific
 * one-sentence verdict grounded in mechanism, backing/reserve evidence,
 * freeze controls, and redemption eligibility. Null for funds and inactive records.
 */
export function buildFirstFoldSafetySummary(coin: StablecoinMeta, release?: SnapshotReleasePin): string | null {
  if (!isActiveStablecoinMeta(coin) || isTokenizedFundId(coin.id)) return null;
  const snapshotDate = release?.snapshotDate ?? PUBLIC_DATASET_CURRENT_DATE;
  const displayLabel = formatCoinDisplayLabel(coin);
  const assessment = release ? (release.assessments[coin.id] ?? null) : getSnapshotSafetyAssessment(coin.id);
  const lead = assessment
    ? `As of ${snapshotDate}, ${displayLabel} holds a Pharos Safety Score of ${
        assessment.score !== null
          ? `${assessment.grade} (${assessment.score}/100${formatSafetyQualifierSuffix(assessment)})`
          : `${assessment.grade}${formatSafetyQualifierSuffix(assessment)}`
      }.`
    : `As of ${snapshotDate}, Pharos had not published a Safety Score grade for ${displayLabel}.`;
  return `${lead} ${buildCoinSpecificVerdictSentence(coin)}`;
}

/** Leading "{SYM} is {Issuer}'s …" in the curated one-liner, for a label that only repeats the ticker. */
function getOneLinerIssuer(coin: StablecoinMeta): string | null {
  const text = coin.oneLiner ? normalizeWhitespace(stripTermMarkup(coin.oneLiner)) : "";
  const [lead, verb, ...words] = text.split(" ");
  if (lead !== coin.symbol || (verb !== "is" && verb !== "was")) return null;
  const name: string[] = [];
  for (const word of words.slice(0, 4)) {
    if (!/^[A-Z]/.test(word)) return null;
    const possessive = /^(.+?)['’]s?$/.exec(word)?.[1];
    if (possessive) return [...name, possessive].join(" ");
    name.push(word);
  }
  return null;
}

function getWebsiteHost(coin: StablecoinMeta): string | null {
  const website = coin.links?.find((link) => link.label === "Website")?.url;
  try {
    return website ? new URL(website).hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  "stablecoin",
  "token",
  "coin",
  "dollar",
  "usd",
  "us",
  "the",
  "legacy",
  "by",
  "euro",
  "eur",
  "pound",
  "gbp",
  "franc",
  "chf",
  "peso",
  "yen",
  "real",
  "savings",
  "yield",
  "protocol",
  "finance",
]);

/**
 * Concise issuer qualifier for coins whose ticker is shared by another tracked
 * record (e.g. `usdf-falcon` → `"Falcon USDf"`), keeping unique tickers bare.
 */
export function formatFaqQuestionSubject(coin: StablecoinMeta): string {
  if (getSameTickerStablecoins(coin).length === 0) return coin.symbol;
  const ticker = coin.symbol.trim().toLowerCase();
  const stripped = coin.name
    .split(/\s+/)
    .filter((word) => {
      const clean = word.replace(/[()]/g, "").toLowerCase();
      return clean && clean !== ticker && !GENERIC_NAME_WORDS.has(clean);
    })
    .join(" ")
    .trim();
  const qualifier = coin.brand
    ?? (stripped && stripped.toLowerCase() !== ticker ? stripped : null)
    ?? getOneLinerIssuer(coin)
    ?? getWebsiteHost(coin);
  if (!qualifier) return formatCoinDisplayLabel(coin);
  if (qualifier.toLowerCase().includes(ticker)) return qualifier;
  return `${qualifier} ${coin.symbol}`;
}

/**
 * Same-ticker peer label that tells the records apart: the display label,
 * unless the name only repeats the ticker ("USDX", "USDH Stablecoin") or two
 * records share it; then the ticker plus the curated brand, the one-liner's
 * issuer, or the website host.
 */
export function formatSameTickerPeerLabel(other: StablecoinMeta, group: readonly StablecoinMeta[]): string {
  const label = formatCoinDisplayLabel(other);
  const ticker = other.symbol.trim().toLowerCase();
  const distinctive = other.name.toLowerCase().split(/\s+/)
    .some((word) => word && word !== ticker && !GENERIC_NAME_WORDS.has(word));
  const shared = group.some((peer) => peer.id !== other.id && formatCoinDisplayLabel(peer) === label);
  if (distinctive && !shared) return label;
  const differentiator = other.brand ?? getOneLinerIssuer(other) ?? getWebsiteHost(other);
  return differentiator ? `${other.symbol} (${differentiator})` : label;
}

/** Keep same-ticker disambiguation by the identity, independently of the safety answer. */
export function SameTickerNotice({ coin }: { coin: StablecoinMeta }) {
  const sameTicker = getSameTickerStablecoins(coin);
  if (sameTicker.length === 0) return null;
  const group = [coin, ...sameTicker];
  return (
    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
      Not to be confused with:{" "}
      {sameTicker.map((other, index) => (
        <Fragment key={other.id}>
          {index > 0 ? ", " : null}
          <Link href={buildStablecoinUrl(other.id)} className={INLINE_LINK_CLASS}>
            {formatSameTickerPeerLabel(other, group)}
          </Link>
          {/* An inactive record is never a silent substitute for a live profile. */}
          {isActiveStablecoinMeta(other) ? null : ` (${STABLECOIN_STATUS_LABELS[other.status ?? "active"].toLowerCase()})`}
        </Fragment>
      ))}
    </p>
  );
}

export function StablecoinFirstFoldAnswer({ coin, includePeers = true }: { coin: StablecoinMeta; includePeers?: boolean }) {
  const summary = buildFirstFoldSafetySummary(coin);
  const questionSubject = formatFaqQuestionSubject(coin);
  return (
    <>
      {includePeers ? <SameTickerNotice coin={coin} /> : null}
      {summary ? (
        <section aria-labelledby="stablecoin-first-fold-safety-title" className="mt-3">
          <h2 id="stablecoin-first-fold-safety-title" className="text-sm font-semibold text-foreground">
            Is {questionSubject} safe?
          </h2>
          <p className="mt-1 text-pretty text-sm leading-relaxed text-muted-foreground">{summary}</p>
        </section>
      ) : null}
    </>
  );
}

function formatIsoDayLabel(isoDate: string): string {
  return formatUtcDayLabel(new Date(`${isoDate}T00:00:00Z`));
}

const REDEMPTION_ELIGIBILITY_SUBJECTS: Record<RedemptionHolderEligibility, string | null> = {
  "any-holder": "any holder",
  "verified-customer": "customers the issuer has verified",
  "whitelisted-primary": "whitelisted primary-market participants",
  "pre-incident-holder": "holders from before a recorded incident",
  "issuer-discretionary": "holders the issuer accepts case by case",
  unknown: null,
};

function getRedemptionEligibility(config: RedemptionBackstopConfig): RedemptionHolderEligibility {
  return config.holderEligibility ?? resolveDefaultHolderEligibility(config);
}

function describeRedemptionFact(coinId: string, config: RedemptionBackstopConfig): string | null {
  if (config.routeStatus === "suspended") return "its reviewed redemption route is suspended";
  const qualifiedFact = REDEMPTION_DISPLAY_QUALIFICATIONS[coinId]?.riskFact;
  if (qualifiedFact) return qualifiedFact;
  const eligibility = getRedemptionEligibility(config);
  switch (eligibility) {
    case "any-holder":
      return "any holder can use its reviewed redemption route";
    case "unknown":
      return null;
    default:
      return `direct redemption is limited to ${REDEMPTION_ELIGIBILITY_SUBJECTS[eligibility]}`;
  }
}

/**
 * One coin-specific sentence from build-time evidence. The release's scores
 * mirror carries no pillar breakdown, so this names recorded freeze controls
 * and redemption eligibility, falling back to the backing classification.
 */
function buildCoinSpecificRiskSentence(coin: StablecoinMeta): string {
  const redemptionConfig = getCurrentRedemptionConfig(coin.id);
  const facts = [
    describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).compact,
    redemptionConfig ? describeRedemptionFact(coin.id, redemptionConfig) : null,
  ].filter((fact): fact is string => fact !== null);
  if (facts.length === 0) {
    const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
    return `Pharos classifies its backing as ${backingLabel}, with ${describeReserveEvidence(coin)}.`;
  }
  return `Pharos's reviews record that ${facts.join(", and ")}.`;
}

function formatBpsAsPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(3))}%`;
}

function describeRedemptionFee(config: RedemptionBackstopConfig): string | null {
  // The v9 route terms carry extra terms of the same reviewed schedule.
  const cost = { ...config.costModel, ...config.v9RouteCostTerms };
  const min = cost.kind === "fee-bps" ? cost.feeBps : cost.feeBpsMin;
  const max = cost.feeBpsMax ?? (cost.kind === "fee-bps" ? cost.feeBps : undefined);
  const suffix = config.outputAssetType === "physical-commodity-delivery" ? ", before delivery and third-party costs" : "";
  if (max === 0) return `The reviewed terms charge no percentage redemption fee${suffix}.`;
  if (max !== undefined && (min === undefined || min === max)) {
    return min === undefined
      ? `The reviewed redemption fee is at most ${formatBpsAsPercent(max)}${suffix}.`
      : `The reviewed redemption fee is ${formatBpsAsPercent(max)}${suffix}.`;
  }
  if (max !== undefined && min !== undefined) {
    return `The reviewed redemption fee ranges from ${formatBpsAsPercent(min)} to ${formatBpsAsPercent(max)}${suffix}.`;
  }
  // A minimum alone is a floor, never evidence of the payable maximum.
  if (min !== undefined) return `The reviewed redemption fee is at least ${formatBpsAsPercent(min)}${suffix}.`;
  return "The fee is variable or not fully published.";
}

interface RedemptionDisplayQualification {
  /** Omit the umbrella route-review date when it does not date the claims below. */
  undated?: true;
  /** Who can redeem, for what; replaces the generic eligibility and output clause. */
  route?: string;
  settlement?: string;
  fee?: string;
  /** Primary records the qualification rests on, rendered as answer links. */
  sources?: readonly { label: string; url: string }[];
  /** Replaces the generic eligibility clause in the "Is X safe?" risk sentence. */
  riskFact?: string;
}

/**
 * Sourced display wording for reviewed routes whose public terms are narrower
 * than the coarse settlement and fee labels their scoring config carries. Each
 * entry restates that config's own reviewed notes and fee description; free
 * text is never pattern-matched into a claim. Presentation only, behind the
 * same current-review gate: the config files are hashed into the Safety Score
 * evaluation build manifest and stay untouched.
 */
const REDEMPTION_DISPLAY_QUALIFICATIONS: Readonly<Record<string, RedemptionDisplayQualification>> = {
  "usdgo-osl": {
    undated: true,
    route: "onboarded Anchorage Digital Bank clients can redeem USDGO for US dollars at par; holders who are not clients have no contractual redemption right until onboarded",
    settlement: "Completed-payout timing is not bounded by the reviewed sources; Pharos records no public payout-timing bound for this route.",
    fee: "Anchorage's Covered Stablecoin Service Fee Schedule (updated Aug 25, 2026; reviewed by Pharos on Oct 7, 2026) charges no covered-stablecoin service fee for USDGO; that is the issuer service fee only, and client, bank and network costs are separate.",
    sources: [
      { label: "Anchorage covered stablecoin terms", url: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-terms" },
      { label: "fee schedule", url: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule" },
      { label: "reserve examination", url: "https://www.anchorage.com/platform/usdgo-reserve-attestations" },
    ],
  },
  "thbill-theo": {
    settlement: "Theo's documentation states T+1 and its product page T+0; Pharos adopts neither as a bound.",
  },
  "rlusd-ripple": {
    settlement: "Pharos has not established a payout-time bound for this route.",
    fee: "Ripple Mint discloses no mint or redeem fee; that is the issuer fee only, not an all-in cost guarantee, and Customer Agreement conditions and bank or payment costs still apply.",
  },
  "chfau-allunity": {
    settlement: "AllUnity's Redemption Policy aims to complete a redemption within five business days after documentation is fully received and verified; that is a target, not a guaranteed bank-credit deadline.",
    fee: "AllUnity's Redemption Policy charges no issuer administrative, processing or redemption fee; holders pay third-party blockchain gas.",
  },
  "usdpt-western-union": {
    settlement: "The reviewed Anchorage disclosures publish no redemption completion timeframe; the terms commit only to commercially reasonable efforts to process requests promptly.",
    fee: "Anchorage's Covered Stablecoin Service Fee Schedule charges no service fee for USDPT; that is the issuer fee only, and network, Western Union cash-out and other third-party charges are separate.",
  },
  "eurau-allunity": {
    fee: "AllUnity advertises no-cost minting and redemption for institutions; that is its currently advertised issuer fee only, the governing terms defer redemption fees to a separate fee schedule, and holders pay third-party blockchain gas.",
  },
  "alusd-alchemix": {
    route: "any holder on Ethereum, Optimism, or Arbitrum can queue alUSD in the V3 Transmuter for chain-specific mixUSDC MYT vault shares (subject to per-chain deposit caps and V3 issuance); unwrapping MYT shares to USDC is a separate vault withdrawal",
    settlement: "Requests vest over a fixed block term set at deposit: nominally about 120.8 days on Ethereum, 90 days on Optimism, and 152.2 days on Arbitrum at the reviewed blocks.",
    fee: "Vested claims carried 0% transmutationFee at review, but both transmutationFee and the early-exit fee (1% on Ethereum/Optimism, 2.5% on Arbitrum on unvested alUSD) are admin-mutable up to 100% and read live at claim, and bad debt scales payouts down pro rata.",
    sources: [
      { label: "Alchemix V3 Transmuter docs", url: "https://docs.alchemix.fi/user/concepts/transmuter" },
      { label: "pinned Transmuter.sol", url: "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol" },
    ],
  },
  "alusdb-alchemix": {
    route: "any holder on Base can queue alUSDb in the V3 Transmuter for Base mixUSDC MYT vault shares (subject to V3 issuance and deposit cap); unwrapping MYT shares to USDC is a separate vault withdrawal",
    settlement: "Requests vest over a fixed block term set at deposit: nominally 28 days (12,096,000 Base blocks at 200 ms) at the reviewed block.",
    fee: "Vested claims carried 0% transmutationFee at review, but both transmutationFee and the 1% early-exit fee on unvested alUSDb are admin-mutable up to 100% and read live at claim, and bad debt scales payouts down pro rata.",
    sources: [
      { label: "Alchemix V3 Transmuter docs", url: "https://docs.alchemix.fi/user/concepts/transmuter" },
      { label: "Base Transmuter contract", url: "https://basescan.org/address/0x5b1c7180c630d3b2b6782df70f43ae5ea80425ba" },
      { label: "pinned Transmuter.sol", url: "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol" },
    ],
  },
};

const REDEMPTION_SETTLEMENT_SENTENCES: Record<RedemptionSettlementModel, string> = {
  atomic: "Redemption settles atomically on-chain.",
  immediate: "Settlement is immediate.",
  "same-day": "Settlement is same-day.",
  days: "Settlement takes multiple days.",
  queued: "Requests go through a redemption queue.",
};

function formatTokenAmount(value: number): string {
  return value.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

function formatUsdAmount(value: number): string {
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

function describeRedemptionOutput(coin: StablecoinMeta, config: RedemptionBackstopConfig): string {
  const physical = config.physicalCommodityDelivery;
  const minimum = physical
    ? `, starting at ${formatTokenAmount(physical.minimumDeliveryTokens)} ${coin.symbol}`
    : config.v9RouteReviewTerms?.minRedeemUsd
      ? `, with a ${formatUsdAmount(config.v9RouteReviewTerms.minRedeemUsd)} minimum`
      : "";
  const outputSymbols = config.outputAssets?.map((asset) =>
    asset.startsWith("asset:") ? asset.slice("asset:".length).toUpperCase() : TRACKED_META_BY_ID.get(asset)?.symbol,
  );
  if (outputSymbols?.every((symbol): symbol is string => Boolean(symbol))) {
    const listed = outputSymbols.slice(0, 3);
    const rest = outputSymbols.length - listed.length;
    return `for ${formatProseList(rest > 0 ? [...listed, `${rest} other assets`] : listed)}${minimum}`;
  }
  // A reviewed fiat payout is a known identity; only an output the review
  // could not identify stays unresolved.
  const hasUnresolvedIdentity = config.unresolvedOutputAssetKeys?.some((key) => !key.startsWith("fiat:"));
  if (hasUnresolvedIdentity) {
    return `for an unresolved output asset${minimum}`;
  }
  switch (config.outputAssetType) {
    case "stable-single":
      return `for a single stable asset, such as cash or a stablecoin${minimum}`;
    case "stable-basket":
      return `for a basket of stable assets${minimum}`;
    case "bluechip-collateral":
      return `for blue-chip crypto collateral${minimum}`;
    case "physical-commodity-delivery":
      return `for physical metal${minimum}`;
    case "mixed-collateral":
      return `for a mix of collateral assets${minimum}`;
    case "nav":
      return `at its net asset value${minimum}`;
  }
}

/**
 * "How do you redeem X?" from the reviewed redemption route. Null without a
 * current review; the answer never implies that the reader qualifies.
 */
function buildRedemptionAnswer(coin: StablecoinMeta): string | null {
  if (!isActiveStablecoinMeta(coin)) return null;
  const config = getCurrentRedemptionConfig(coin.id);
  if (!config?.reviewedAt) return null;
  if (config.routeStatus === "suspended") {
    return `Pharos records the reviewed redemption route for ${coin.symbol} as suspended.`;
  }
  const output = describeRedemptionOutput(coin, config);
  const subject = REDEMPTION_ELIGIBILITY_SUBJECTS[getRedemptionEligibility(config)];
  const qualification = REDEMPTION_DISPLAY_QUALIFICATIONS[coin.id];
  const lead = qualification?.undated
    ? "Under the route Pharos reviewed,"
    : `Under the route Pharos reviewed on ${formatIsoDayLabel(config.reviewedAt)},`;
  return [
    qualification?.route
      ? `${lead} ${qualification.route}.`
      : subject
        ? `${lead} ${subject} can redeem ${coin.symbol} ${output}.`
        : `${lead} ${coin.symbol} redeems ${output}; holder eligibility is not documented.`,
    qualification?.settlement ?? REDEMPTION_SETTLEMENT_SENTENCES[resolveReviewedRedemptionSettlement(config)],
    qualification?.fee ?? describeRedemptionFee(config),
    qualification?.sources
      ? `Sources: ${formatProseList(qualification.sources.map((source) => `[${source.label}](${source.url})`))}.`
      : null,
    "Whether a given holder qualifies is set by the route's own terms, not by this summary.",
  ]
    .filter(Boolean)
    .join(" ");
}

function formatPercent(value: number): string {
  return value < 0.1 ? "under 0.1%" : `${Number(value.toFixed(1))}%`;
}

/** What a scoped report's shares are measured against, per reviewed composition basis. */
const SCOPED_RESERVE_DENOMINATORS: Record<string, string> = {
  "nusd-nexus": "nominal pool balances",
  "satusd-river": "gross product deposits",
};

function buildBackingAnswer(coin: StablecoinMeta): string {
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const review = coin.reserveReview;
  const issuancePaths = coin.id === "dusd-alto" && review?.scope === "selected-slices";
  const holdingsOnly = review?.scope === "selected-slices" && !review.scopedWeights && !issuancePaths;
  const hasEvidenceGap = holdingsOnly && (review.knownUnknownExposurePct === 100
    || review.nonLinkDispositions?.some((row) => row.disposition === "insufficient-evidence"));
  const slices = (coin.reserves?.length ? getReserves(coin)!.reserves : []).filter((slice) => slice.pct > 0);
  if (!holdingsOnly) slices.sort((left, right) => right.pct - left.pct);
  let lead: string;
  if (slices.length > 0) {
    const listed = (issuancePaths ? slices : slices.slice(0, 3))
      .map((slice) => holdingsOnly ? slice.name : `${formatPercent(slice.pct)} ${slice.name}`);
    const rest = slices.length - listed.length;
    const dated = review?.compositionAsOf
      ? ` as of ${formatIsoDayLabel(review.compositionAsOf)}`
      : review?.reviewedAt
        ? ` in its review of ${formatIsoDayLabel(review.reviewedAt)}`
        : "";
    const remainder = hasEvidenceGap ? (rest === 1 ? "other entry" : "other entries")
      : `${holdingsOnly ? "other" : "smaller"} ${rest === 1 ? "holding" : "holdings"}`;
    const composition = formatProseList(rest > 0 ? [...listed, `${rest} ${remainder}`] : listed);
    const recorder = coin.status === "frozen" ? "The archived Pharos profile records" : "Pharos records";
    const subject = issuancePaths ? `these shares of ${coin.symbol}'s reviewed outside collateral`
      : hasEvidenceGap ? `${coin.symbol}'s reserve review findings`
      : holdingsOnly ? `${coin.symbol}'s identified holdings`
      : review?.scope === "selected-slices"
        ? SCOPED_RESERVE_DENOMINATORS[coin.id]
          ? `these shares of ${SCOPED_RESERVE_DENOMINATORS[coin.id]} for ${coin.symbol}`
          : `these shares of ${coin.symbol}'s scoped reserve report`
      : coin.id === "alusdb-alchemix"
        ? `these shares of gross Base MYT vault assets for ${coin.symbol}`
        : `${coin.symbol}'s reserves`;
    lead = `${recorder} ${subject}${dated} as ${composition}${composition.endsWith(".") ? "" : "."}`;
  } else if (coin.collateral) {
    lead = `${coin.symbol}'s collateral, per its Pharos profile: ${summarizeText(coin.collateral, 240)}`;
  } else {
    lead = `Pharos has no reserve composition on file for ${coin.symbol}.`;
  }

  const proof = coin.proofOfReserves;
  const proofLabel = getProofOfReservesLabel(proof);
  // Some provider fields carry review prose rather than a name; only short names read as an attestor.
  const attestor = proof?.provider && proof.provider.length <= 80 && !/\.\s/.test(proof.provider) ? proof.provider : null;
  const periodEnd = proof?.latestReport?.periodEnd;
  const evidence = proofLabel && !lacksVerifiedReserveReport(proof)
    ? `Reserve evidence: ${proofLabel}${attestor ? ` by ${attestor}` : ""}${
        periodEnd ? `, latest period ending ${formatIsoDayLabel(periodEnd)}` : ""
      }.`
    : `Reserve evidence: ${describeReserveEvidence(coin)}.`;

  return [lead, evidence, `Pharos classifies the backing as ${backingLabel}.`].join(" ");
}

function buildAlertCommand(coin: StablecoinMeta): string | null {
  const tokenizedFund = isTokenizedFundId(coin.id);
  const navToken = coin.flags.navToken === true;
  const types: string[] = [];
  if (!navToken) {
    types.push("dews", "depeg");
  }
  if (!tokenizedFund) {
    types.push("safety");
  }
  if ((tokenizedFund || navToken) && isReserveDriftAlertEligible(coin)) {
    types.push("reserve");
  }
  if (types.length === 0 && isBlacklistTrackedStablecoinId(coin.id)) {
    types.push("freeze");
  }
  return types.length > 0 ? `/subscribe ${types.join(",")} ${coin.id}` : null;
}

/**
 * Data-derived Q&A for AI-search citation on the coin long tail. Every answer
 * is assembled from checked-in data — StablecoinMeta fields, reviewed historical context,
 * reviewed redemption routes, plus the scores-latest dataset mirror (refreshed from the
 * live API at each Pages release) for the dated safety grade. No editorial claims beyond
 * those sources.
 */
function buildRegulatoryAnswer(coin: StablecoinMeta): string | null {
  if (!isActiveStablecoinMeta(coin) || isTokenizedFundId(coin.id)) return null;
  const { genius, jurisdiction, mica, symbol } = coin;
  const regulator = genius?.licensingRegulator ?? jurisdiction?.regulator ??
    genius?.primaryFederalRegulator ?? genius?.stateRegulator;
  const country = jurisdiction?.country ?? genius?.issuerDomicile;
  if (!genius && !mica && !regulator && !country) return null;

  const answers: string[] = [];
  if (genius) {
    const date = formatIsoDayLabel(genius.reviewedAt);
    const enforcement = genius.enforcementStatus === "prohibited-or-revoked"
      ? `“${GENIUS_ENFORCEMENT_STATUS_LABELS[genius.enforcementStatus]}” enforcement status`
      : null;
    const offerSale = genius.daspOfferSaleStatus === "restricted" ||
      genius.daspOfferSaleStatus === "foreign-lawful-order-condition-active"
      ? `“${GENIUS_DASP_OFFER_SALE_STATUS_LABELS[genius.daspOfferSaleStatus]}” offer and sale status for digital asset service providers`
      : null;
    const restrictions = [enforcement, offerSale].filter((item): item is string => item !== null);
    if (restrictions.length) {
      answers.push(`Pharos's ${date} review records ${formatProseList(restrictions)} for ${symbol}.`);
      if (coin.id === "a7a5-old-vector") answers.push("The review attributes those restrictions to U.S. sanctions.");
    }
    const description = GENIUS_AUTHORIZATION_STATUS_DESCRIPTIONS[genius.authorizationStatus]
      .replace(/^[A-Z]/, (initial) => initial.toLowerCase());
    answers.push(genius.authorizationStatus === "not-applicable"
      ? `Pharos's ${date} GENIUS Act review classifies ${symbol} as “${GENIUS_APPLICABILITY_LABELS[genius.applicability]}” and marks GENIUS authorization as not applicable.`
      : `According to Pharos's ${date} GENIUS Act review of ${symbol}, ${description}`);
  }
  if (regulator) {
    answers.push(`Pharos's licensing record for ${symbol} cites “${regulator.replace(/\.+$/, "")}”.`);
  }
  if (country) answers.push(`Pharos lists ${country} as the issuer's jurisdiction.`);
  if (mica) {
    answers.push(`Pharos's MiCA review classifies ${symbol} as “${MICA_STATUS_BADGE_STYLES[mica.status].label}”.`);
  }
  if (!genius && !mica) answers.push(`Pharos has no GENIUS Act or MiCA review on file for ${symbol}.`);
  return [...answers, "See [Pharos's compliance tracker](/compliance/) for evidence and regime details."].join(" ");
}

export function buildStablecoinFaqItems(coin: StablecoinMeta, release?: SnapshotReleasePin): FaqItem[] {
  const pegLabel = getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;

  const identityAnswer = [
    coin.oneLiner
      ? normalizeWhitespace(stripTermMarkup(coin.oneLiner))
      : isActiveStablecoinMeta(coin) && isTokenizedFundId(coin.id)
        ? `${formatCoinDisplayLabel(coin)} is a ${backingLabel} tokenized fund ${coin.flags.navToken ? "with" : "denominated in"} ${pegLabel} and a ${governanceLabel} governance model.`
        : coin.flags.navToken
          ? `${formatCoinDisplayLabel(coin)} is a ${backingLabel} yield-bearing token with ${pegLabel} and a ${governanceLabel} governance model.`
          : `${formatCoinDisplayLabel(coin)} is a ${backingLabel} stablecoin tracking ${pegLabel}, with a ${governanceLabel} governance model.`,
    coin.pegMechanism
      ? coin.flags.navToken
        ? `Pharos records its ${pegLabel} accounting mechanism as: ${summarizeText(coin.pegMechanism, 240)}`
        : `Pharos records its ${pegLabel} peg mechanism as: ${summarizeText(coin.pegMechanism, 240)}`
      : coin.flags.navToken
        ? `Its accounting reference is ${pegLabel}.`
        : `Its peg target is ${pegLabel}.`,
  ].join(" ");

  const redemptionAnswer = buildRedemptionAnswer(coin);
  const regulatoryAnswer = buildRegulatoryAnswer(coin);
  const historicalContext = STABLECOIN_HISTORICAL_CONTEXT[coin.id];

  const freezeAnswer = [
    `Based on tracked contract metadata and blacklist coverage, ${describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).sentence}.`,
    coin.status === "frozen"
      ? `${coin.symbol} is a frozen Pharos archive; the recorded history below is read-only.`
      : isActiveStablecoinMeta(coin)
        ? isBlacklistTrackedStablecoinId(coin.id)
          ? `Live freeze and blacklist events for ${coin.symbol}, when applicable, appear in the live dossier on this page.`
          : null
        : `${coin.symbol} is outside active monitoring; this static record preserves the reviewed control context.`,
  ]
    .filter(Boolean)
    .join(" ");

  const identityQuestion = `What is ${formatCoinDisplayLabel(coin)}?`;
  const questionSubject = formatFaqQuestionSubject(coin);

  return [
    { question: identityQuestion, answer: /[.!?]$/.test(identityAnswer) ? identityAnswer : `${identityAnswer}.` },
    { question: `Is ${questionSubject} safe?`, answer: buildSafetyAnswer(coin, release) },
    { question: `What backs ${questionSubject}?`, answer: buildBackingAnswer(coin) },
    { question: `Can ${questionSubject} be frozen or blacklisted?`, answer: freezeAnswer },
    ...(redemptionAnswer ? [{ question: `How do you redeem ${questionSubject}?`, answer: redemptionAnswer }] : []),
    ...(regulatoryAnswer ? [{ question: `Is ${questionSubject} regulated?`, answer: regulatoryAnswer }] : []),
    ...(coin.id === "usdp-paxos" && isActiveStablecoinMeta(coin) ? [{
      question: "How does USDP maintain its dollar peg?",
      answer: "Paxos backs USDP with cash deposits and U.S. Treasury-collateralized repos held in segregated accounts. Under the [Paxos redemption terms](https://www.paxos.com/terms-and-conditions/stablecoin-terms-conditions), eligible verified customers can redeem one USDP for one U.S. dollar on the Paxos platform. That conversion supports the dollar peg. Paxos previously operated under NYDFS oversight and now issues USDP under OCC oversight. The [OCC active national trust bank directory](https://www.occ.gov/topics/charters-and-licensing/financial-institution-lists/trust-by-name.pdf) lists Paxos Trust Company, N.A. under charter 25379.",
    }] : []),
    ...(historicalContext ? [historicalContext.faq] : []),
  ];
}

/** FAQ source links become anchors in HTML and plain labels in JSON-LD. */
export function renderStablecoinFaqAnswer(answer: string): ReactNode {
  const parts = answer.split(/\[([^\]]+)\]\((https:\/\/[^)\s]+|\/compliance\/)\)/);
  if (parts.length === 1) return answer;
  return parts.map((part, index) => {
    if (index % 3 === 2) return null;
    if (index % 3 === 0) return part;
    const href = parts[index + 1];
    return href.startsWith("/") ? (
      <IntentLink key={index} href={href} className={INLINE_LINK_CLASS}>{part}</IntentLink>
    ) : (
      <a key={index} href={href} target="_blank" rel="noopener noreferrer" className={INLINE_LINK_CLASS}>{part}</a>
    );
  });
}

/**
 * Never asserts an absence the live dossier contradicts: a coin without a
 * report but with live or reviewed reserve evidence says so and points at the
 * Reserves module; only a coin with none of the three reads "none listed".
 */
function ProofOfReservesValue({ coin, linkReserves }: { coin: StablecoinMeta; linkReserves: boolean }) {
  const proof = coin.proofOfReserves;

  if (!proof) {
    if (!coin.liveReservesConfig && !coin.reserves?.length) return <span>No proof-of-reserves report listed.</span>;
    return (
      <span>
        {`No attestation report listed; Pharos tracks ${describeReserveEvidence(coin)}`}
        {linkReserves ? (
          <>
            {" "}in{" "}
            <a href="#reserves" className={INLINE_LINK_CLASS}>
              Reserves
            </a>
          </>
        ) : null}
        .
      </span>
    );
  }

  const label = getProofOfReservesLabel(proof);
  if (lacksVerifiedReserveReport(proof)) return <span>{label}.</span>;
  const providerText = proof.provider ? `${label} by ${proof.provider}` : label;

  return (
    <span>
      {providerText}{" "}
      <a
        href={proof.url}
        target="_blank"
        rel="noopener noreferrer"
        className="pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-2 hover:underline"
      >
        Reserve source
      </a>
    </span>
  );
}

export function StablecoinDetailSeoContent({
  coin,
  includeHeading = true,
  afterDossier = false,
  summary = null,
  activePeers,
  logos,
}: StablecoinDetailSeoContentProps) {
  const pegHref = buildPegLandingUrl(coin.flags.pegCurrency);
  const pegLabel = getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
  const governanceLabel = GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance;
  const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
  const active = isActiveStablecoinMeta(coin);
  const activeTokenizedFund = active && isTokenizedFundId(coin.id);
  const summaryUpdatedAt = summary?.updatedAt ? formatAiSummaryDate(summary.updatedAt) : null;
  // Live claims are withheld until the interactive dossier has their inputs.
  // Active tokenized funds and inactive records have no interactive Safety Score,
  // so omit a grade-claiming summary instead of promising one.
  const staticClaimValues = buildStaticAiSummaryClaimValues(coin);
  const summaryText = summary
    ? hasAvailableAiSummaryClaims(summary.text, summary.claimTokens, staticClaimValues)
      ? resolveAiSummaryClaims(summary.text, summary.claimTokens, staticClaimValues).text
      : active && !activeTokenizedFund
        ? AI_SUMMARY_UNAVAILABLE_NOTICE
        : null
    : null;
  const compareHref = buildStaticCompareHref([coin.id]);
  const alertCommand = buildAlertCommand(coin);
  const [identityAnswer, safetyAnswer] = buildStablecoinFaqItems(coin);
  const historicalContext = STABLECOIN_HISTORICAL_CONTEXT[coin.id];
  const jurisdiction = formatJurisdiction(coin);
  const hasContracts = (coin.contracts?.length ?? 0) > 0;
  // Profiles with a dossier list every address in its contract module.
  const primaryContract = afterDossier ? undefined : coin.contracts?.[0];
  // Pinned to the dataset edition, never the wall clock, so a build is reproducible.
  const retainedLaunchDate = isWithinPostLaunchRetentionWindow(coin, PUBLIC_DATASET_CURRENT_DATE) ? coin.launchDate : undefined;

  // Below the dossier the folded profile is one more module in the page's
  // run, so its title takes the module scale ("Explore next" above it), not
  // the pre-hydration card's section scale.
  const profileHeading = (
    <h2
      id="stablecoin-static-profile-title"
      className={afterDossier ? DETAIL_MODULE_TITLE_CLASS : "text-lg font-semibold tracking-tight text-foreground"}
    >
      About {coin.symbol}
    </h2>
  );
  // Facts the record actually carries; a missing field is omitted rather than
  // printed as "not specified".
  const profileBody = (
    <div className="space-y-4">
      <dl
        className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4"
        aria-label={activeTokenizedFund ? "Tokenized fund taxonomy" : "Stablecoin taxonomy"}
      >
        <div>
          <dt className={FACT_LABEL_CLASS}>Governance</dt>
          <dd className="mt-1">
            <IntentLink
              href={buildGovernanceTaxonomyUrl(coin.flags.governance)}
              className={LINK_PILL_CLASS}
              aria-label={`Browse ${governanceLabel} stablecoins`}
            >
              {governanceLabel}
            </IntentLink>
          </dd>
        </div>
        <div>
          <dt className={FACT_LABEL_CLASS}>Backing</dt>
          <dd className="mt-1">
            <IntentLink
              href={buildBackingTaxonomyUrl(coin.flags.backing)}
              className={LINK_PILL_CLASS}
              aria-label={`Browse ${backingLabel} stablecoins`}
            >
              {backingLabel}
            </IntentLink>
          </dd>
        </div>
        <div>
          <dt className={FACT_LABEL_CLASS}>{coin.flags.navToken ? "Denomination" : "Peg"}</dt>
          <dd className="mt-1">
            {pegHref ? (
              <IntentLink href={pegHref} className={LINK_PILL_CLASS} aria-label={`Browse ${pegLabel} stablecoins`}>
                {pegLabel}
              </IntentLink>
            ) : (
              <span className={STATIC_PILL_CLASS}>{pegLabel}</span>
            )}
          </dd>
        </div>
        {(coin.infrastructures ?? []).length > 0 ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Infrastructure</dt>
            <dd className="mt-1 flex flex-wrap gap-2">
              {(coin.infrastructures ?? []).map((infrastructure) => (
                <IntentLink
                  key={infrastructure}
                  href={buildInfrastructureTaxonomyUrl(infrastructure)}
                  className={LINK_PILL_CLASS}
                  aria-label={`Browse ${getInfrastructureLabel(infrastructure)} infrastructure stablecoins`}
                >
                  {getInfrastructureLabel(infrastructure)}
                </IntentLink>
              ))}
            </dd>
          </div>
        ) : null}
        {coin.collateral ? (
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>Collateral</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.collateral}</dd>
          </div>
        ) : null}
        {coin.pegMechanism ? (
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>{coin.flags.navToken ? "Accounting mechanism" : "Peg mechanism"}</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.pegMechanism}</dd>
          </div>
        ) : null}
        {jurisdiction ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Jurisdiction</dt>
            <dd className={FACT_VALUE_CLASS}>{jurisdiction}</dd>
          </div>
        ) : null}
        <div>
          <dt className={FACT_LABEL_CLASS}>Proof of reserves</dt>
          <dd className={FACT_VALUE_CLASS}>
            <ProofOfReservesValue coin={coin} linkReserves={afterDossier && active} />
          </dd>
        </div>
        {hasContracts ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Contracts</dt>
            <dd className={FACT_VALUE_CLASS}>
              <ContractSummary coin={coin} />
            </dd>
          </div>
        ) : null}
        {primaryContract ? (
          // Inactive records have no dossier contract module, so the primary
          // address is printed here in full, never truncated.
          <div className="col-span-full">
            <dt className={FACT_LABEL_CLASS}>Primary contract</dt>
            <dd className={FACT_VALUE_CLASS}>
              {CHAIN_META[primaryContract.chain]?.name ?? primaryContract.chain}:{" "}
              <code className="break-all font-mono text-xs">{primaryContract.address}</code>
            </dd>
          </div>
        ) : null}
        {coin.identifiers?.isin ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>ISIN</dt>
            <dd className={FACT_VALUE_CLASS}>{coin.identifiers.isin.join(", ")}</dd>
          </div>
        ) : null}
        {retainedLaunchDate ? (
          <div>
            <dt className={FACT_LABEL_CLASS}>Launched</dt>
            <dd className={FACT_VALUE_CLASS}>
              <time dateTime={retainedLaunchDate}>{formatFuzzyDate(retainedLaunchDate)}</time>
            </dd>
          </div>
        ) : null}
      </dl>

      {retainedLaunchDate && coin.milestones?.length ? <PostLaunchTimeline milestones={coin.milestones} /> : null}

      <VariantRelationshipSummary coin={coin} />

      <SameTickerStablecoins coin={coin} />

      {summary && summaryText ? (
        <div className="pharos-inset px-3 py-2.5">
          <p className="pharos-label">
            AI summary{summaryUpdatedAt ? ` / Updated ${summaryUpdatedAt}` : ""}
          </p>
          <p className="mt-1 text-sm leading-relaxed text-foreground">{summarizeText(summaryText, 520)}</p>
          {(() => {
            const disclosure = buildAiDisclosureLine(summary);
            return disclosure ? (
              <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">{disclosure}</p>
            ) : null;
          })()}
        </div>
      ) : null}

      <p className="border-t border-border/50 pt-3 text-xs leading-relaxed text-muted-foreground">
        From Pharos&apos;s reviewed {activeTokenizedFund ? "tokenized fund" : "coin"} profile.
        {active
          ? activeTokenizedFund
            ? afterDossier
              ? " Tokenized fund — not a stablecoin; not Safety-graded. Live price, supply, reserve, and liquidity data are in the dossier above"
              : " Tokenized fund — not a stablecoin; not Safety-graded. Live price, supply, reserve, and liquidity data load in the dossier on this page"
            : afterDossier
              ? " Live price, supply, reserve, liquidity and safety data are in the dossier above"
              : " Live price, supply, reserve, liquidity and safety data load in the dossier on this page"
          : " This inactive record is not part of current live monitoring"}
        {summaryText && summaryUpdatedAt ? `; the summary above was last updated ${summaryUpdatedAt}` : ""}.
      </p>
    </div>
  );

  return (
    <div className={afterDossier ? "mb-2 space-y-4" : "mb-6 space-y-4"}>
      {includeHeading && (coin.status === "delisted" || coin.status === "quarantined") ? (
        // Inactive records have no dossier hero, so this is their visible page title.
        <>
          <h1 className="pharos-page-title break-words text-xl leading-tight tracking-normal sm:text-2xl">
            {formatCoinDisplayLabel(coin)}
          </h1>
          {/* No dossier carries the first fold here, so the shared-ticker bar sits under the title. */}
          <StablecoinFirstFoldAnswer coin={coin} />
        </>
      ) : includeHeading ? (
        <h1 className="sr-only">
          {coin.status === "frozen"
            ? `${coin.name} (${coin.symbol}) frozen stablecoin archive`
            : activeTokenizedFund
                  ? `${coin.name} (${coin.symbol}) tokenized fund profile`
                  : `${coin.name} (${coin.symbol}) stablecoin analytics`}
        </h1>
      ) : null}

      <ListingStateBanner coin={coin} activePeers={activePeers} logos={logos} />

      {afterDossier ? null : (
      <section aria-labelledby="stablecoin-identity-answer-title" className="pharos-card-shell px-4 py-4 sm:px-5">
        <p className="pharos-label mb-2">Answer first</p>
        <h2 id="stablecoin-identity-answer-title" className="text-lg font-semibold tracking-tight text-foreground">
          {identityAnswer.question}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{identityAnswer.answer}</p>
        <div className="mt-4 border-t border-border/50 pt-4">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">{safetyAnswer.question}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{safetyAnswer.answer}</p>
        </div>
        {historicalContext ? (
          <div className="mt-4 border-t border-border/50 pt-4">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">{historicalContext.profileHeading}</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{historicalContext.faq.answer}</p>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm">
              {historicalContext.references.map((reference) => (
                <IntentLink key={reference.url} href={reference.url} className={INLINE_LINK_CLASS}>
                  {reference.label}
                </IntentLink>
              ))}
            </div>
          </div>
        ) : null}
      </section>
      )}

      {afterDossier ? (
        // Below the dossier the profile repeats what the modules show live, so
        // it folds closed; the facts stay in the server HTML for crawlers.
        <section aria-labelledby="stablecoin-static-profile-title" className="border-t border-border/50 pt-4">
          <DisclosurePanel
            variant="plain"
            summaryClassName="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg py-1 text-foreground sm:min-h-9"
            chevronClassName="h-4 w-4"
            contentClassName="mt-3"
            summary={
              <>
                {profileHeading}
                <span className="hidden text-sm font-normal text-muted-foreground sm:inline">
                  Classification, backing and deployments
                </span>
              </>
            }
          >
            {profileBody}
          </DisclosurePanel>
        </section>
      ) : (
        <section aria-labelledby="stablecoin-static-profile-title" className="pharos-card-shell overflow-hidden px-4 py-4 sm:px-5">
          {profileHeading}
          <div className="mt-3">{profileBody}</div>
          <div className="mt-4 border-t border-border/50 pt-4">
            <div className="pharos-inset px-3 py-3">
              <p className="pharos-label">Next actions</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <IntentLink href="/stablecoins/" className={ACTION_LINK_CLASS}>
                  <ArrowRight aria-hidden="true" className={ACTION_ICON_CLASS} />
                  All tracked stablecoins
                </IntentLink>
                {isActiveStablecoinMeta(coin) ? (
                  <IntentLink href={compareHref} className={ACTION_LINK_CLASS}>
                    <ArrowRight aria-hidden="true" className={ACTION_ICON_CLASS} />
                    Compare {coin.symbol}
                  </IntentLink>
                ) : null}
                {active && alertCommand ? (
                  <IntentLink href="/pharoswatchbot/#getting-started" className={ACTION_LINK_CLASS}>
                    <Bell aria-hidden="true" className={ACTION_ICON_CLASS} />
                    Telegram alerts
                  </IntentLink>
                ) : null}
                <a href="/feed/digest.xml" className={ACTION_LINK_CLASS}>
                  <Rss aria-hidden="true" className={ACTION_ICON_CLASS} />
                  Digest RSS
                </a>
                <IntentLink href="/api/" className={ACTION_LINK_CLASS}>
                  <Code2 aria-hidden="true" className={ACTION_ICON_CLASS} />
                  API access
                </IntentLink>
              </div>
              {active ? (
                alertCommand ? (
                  <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                    Alert command:{" "}
                    <code className="rounded-sm bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-foreground">
                      {alertCommand}
                    </code>
                  </p>
                ) : null
              ) : (
                <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                  This record preserves static and historical context; live actions are available only for active assets.
                </p>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
