import {
  BACKING_LABELS,
  GOVERNANCE_LABELS,
  getMechanismArchetypeCtaNoun,
  getProfilePegLabel,
  getProofOfReservesLabel,
  lacksVerifiedReserveReport,
  NO_VERIFIED_RESERVE_REPORT_LABEL,
  resolveMechanismArchetype,
} from "@shared/lib/classification";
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
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { formatCoinDisplayLabel, getPublicListingStatusReason, normalizeWhitespace } from "@shared/lib/metadata-copy";
import { buildFreezeControlDescriptor, describeFreezeControl } from "@/lib/stablecoin-detail-blacklistability-client";
import { isBlacklistTrackedStablecoinId } from "@shared/lib/blacklist-contract-specs";
import { isReserveDriftAlertEligible } from "@/lib/stablecoin-detail-client-coin";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import type { FaqItem } from "@/lib/faq";
import {
  formatSafetyQualifierSuffix,
  getSnapshotSafetyAssessment,
  type SnapshotReleasePin,
} from "@/lib/safety-grade-snapshot";
import { buildRedemptionAnswer, describeRedemptionFact } from "@/lib/redemption-facts";
import { STABLECOIN_HISTORICAL_CONTEXT } from "@/lib/stablecoin-detail-historical-context";
import { stripTermMarkup } from "@/lib/term-markup";
import { getVariantAccessibleLabel } from "@shared/lib/variant-display";
import { getSameTickerStablecoins } from "@/lib/stablecoin-profile-peers";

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

export function summarizeText(text: string, maxLength = 280): string {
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

export function formatJurisdiction(coin: StablecoinMeta): string | null {
  const jurisdiction = coin.jurisdiction;
  if (!jurisdiction) return null;
  return [jurisdiction.country, jurisdiction.regulator, jurisdiction.license].filter(Boolean).join(" / ") || null;
}

export function describeReserveEvidence(coin: StablecoinMeta): string {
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

  const controlFacts = [
    describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).compact,
    describeRedemptionFact(coin),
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

export const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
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

function formatIsoDayLabel(isoDate: string): string {
  return formatUtcDayLabel(new Date(`${isoDate}T00:00:00Z`));
}

/**
 * One coin-specific sentence from build-time evidence. The release's scores
 * mirror carries no pillar breakdown, so this names recorded freeze controls
 * and redemption eligibility, falling back to the backing classification.
 */
function buildCoinSpecificRiskSentence(coin: StablecoinMeta): string {
  const facts = [
    describeFreezeControl(buildFreezeControlDescriptor(coin, getResolvedBlacklistStatus(coin.id))).compact,
    describeRedemptionFact(coin),
  ].filter((fact): fact is string => fact !== null);
  if (facts.length === 0) {
    const backingLabel = BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing;
    return `Pharos classifies its backing as ${backingLabel}, with ${describeReserveEvidence(coin)}.`;
  }
  return `Pharos's reviews record that ${facts.join(", and ")}.`;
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

export function buildAlertCommand(coin: StablecoinMeta): string | null {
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
