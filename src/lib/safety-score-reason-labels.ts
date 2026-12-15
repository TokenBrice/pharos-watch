import { SAFETY_SCORE_GAP_CAUSE_LABELS } from "@shared/lib/classification";
import type { SafetyScoreExitPayoutAssets } from "@shared/types/safety-score-v9-public-breakdowns";
import type { V9QualityPillar } from "@shared/types/safety-score-v9";
import type { V9LocalAuthorityExposure } from "@shared/types/safety-score-v9-public";
import { normalizeChain, prettifyProtocol } from "@/lib/dex-display-constants";
import { describeFailureDomain } from "@/lib/failure-domain-labels";
import { readV9PricedUnknown, V9_PILLAR_KEYS, type V9PricedUnknown } from "@/lib/safety-score-v9-card-readers";

export function formatLocalAuthorityShare(share: number): string {
  const percent = share * 100;
  if (percent < 0.1) return "<0.1%";
  // Avoid implying full coverage when a small unexposed remainder exists.
  if (percent < 100 && percent >= 99.5) return ">99%";
  return `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
}

/**
 * Display-only summary beside the unchanged Control number. The score prices
 * each deployment's exposure separately, so this never states an effective
 * Control value; "as low as" stays unless every priced slice is shown at the
 * same quality.
 */
export function formatLocalAuthorityExposure(exposure: V9LocalAuthorityExposure): string {
  const uniform = exposure.moreCount === 0 && exposure.slices.every((slice) => slice.quality === exposure.worstQuality);
  const coverage = exposure.coveredShare === null ? "across overlapping deployments"
    : `on ${formatLocalAuthorityShare(exposure.coveredShare)} of supply`;
  return `Local admins: ${uniform ? "" : "as low as "}${Number(exposure.worstQuality.toFixed(1))} ${coverage}, priced in the score rather than this Control number.`;
}

export function describeExitPayout(assets: SafetyScoreExitPayoutAssets | null | undefined): string {
  return assets?.map((asset) => asset.symbol ?? asset.key.replace(/^fiat:/, "")).join(" + ") ?? "Payout unavailable";
}

export function describeExitCapacity(
  capacity: { executableUsd: number; requestedNotionalUsd: number; inputCapacityUsd?: number; testedNotionalUsd?: number; evidenceKind?: string },
  usd: (value: number) => string,
  included = true,
): string {
  const credit = `${usd(capacity.executableUsd)} of ${usd(capacity.requestedNotionalUsd)} ${included ? "credited" : "valued capacity (excluded)"}`;
  if (capacity.inputCapacityUsd === undefined || capacity.testedNotionalUsd === undefined) return credit;
  const basis = capacity.evidenceKind === "reserve-based-amm-simulation" ? "Modeled input" : "Input";
  return `${basis} ${usd(capacity.inputCapacityUsd)} of ${usd(capacity.testedNotionalUsd)} tested · ${credit}`;
}

export function describeExitConversion(
  conversion: { inputCapacityUsd: number | null; requestedNotionalUsd?: number | null; testedNotionalUsd?: number; maxCostBps: number | null },
  usd: (value: number) => string,
): string {
  const tested = conversion.testedNotionalUsd ?? conversion.requestedNotionalUsd;
  if (conversion.inputCapacityUsd === null || tested == null) return "Conversion input test unavailable";
  const ceiling = conversion.maxCostBps === null ? "" : ` · ${conversion.maxCostBps} bps ceiling`;
  return `Conversion input ${usd(conversion.inputCapacityUsd)} of ${usd(tested)} tested${ceiling}`;
}

/**
 * Reader label for a scored exit route. DEX routes arrive labelled with
 * internal ordinals ("Ethereum AMM 10"); the capacity record names the venue,
 * so they read "Curve on Ethereum", or "DEX pool on Ethereum" without one.
 */
export function describeExitRouteVenue(route: {
  label: string;
  routeFamily: string;
  capacity?: { chain: string | null; protocol: string | null } | null;
}): string {
  if (!route.routeFamily.startsWith("dex")) return route.label;
  const chain = route.capacity?.chain ?? /^(\S+) AMM\b/.exec(route.label)?.[1] ?? null;
  const protocol = route.capacity?.protocol;
  const venue = protocol ? prettifyProtocol(protocol) : "DEX pool";
  return chain ? `${venue} on ${normalizeChain(chain)}` : venue;
}

/**
 * Render-time humanization of Safety Score evaluator reasons (dossier UX D13).
 *
 * The evaluator writes reasons for auditability: they embed machine keys
 * (`chain:solana`, `bridge-meta:<coin>:<hash>`, `mechanism:loss-absorption`),
 * camelCase datum names (`materialSupplyShare`) and version pins. Published
 * payloads stay unchanged; this module maps them to reader-facing wording and
 * folds identical reasons ("Bridged supply share unresolved on 25 bridge
 * routes") so one unresolved datum class cannot fill a card 25 times over.
 */

/** Visible reasons per list; the rest fold behind a disclosure. */
export const SAFETY_SCORE_VISIBLE_REASON_LIMIT = 3;

const DATUM_LABELS: Record<string, string> = {
  materialSupplyShare: "bridged supply share",
  incidentState: "incident state",
  keyCustody: "key custody",
  executionScope: "execution scope",
  capAuthority: "cap authority",
  claimImpairment: "claim impairment",
  settlement: "settlement time",
  observationConfidence: "observation confidence",
  shareAccountingNavOracle: "share accounting and NAV oracle",
  lossAbsorptionEmergencyControls: "loss absorption and emergency controls",
  assuranceAndReconciliation: "assurance and reconciliation",
  encumbranceAndAllocation: "encumbrance and allocation",
  claimAndSegregation: "claim and segregation",
  navValuation: "NAV valuation",
};

const ROUTE_TYPE_LABELS: Record<string, string> = {
  "offchain-issuer": "issuer redemption",
  "collateral-redeem": "collateral redemption",
  collate: "collateral redemption",
  "queue-redeem": "queued redemption",
  "basket-redeem": "basket redemption",
  "stablecoin-redeem": "stablecoin redemption",
  "psm-swap": "PSM swap",
  "physical-to-usd": "physical redemption",
};

/**
 * Embedded evaluator keys. `.` is excluded so a sentence period never joins the
 * key; segments are one flat character class (no nested quantifiers), and a
 * trailing `:` is handed back to the sentence by `describeKeyToken`.
 */
const EVALUATOR_KEY_PATTERN =
  /\b(?:chain|bridge-meta|bridge-route|mint-meta|mint-control|upgrade-control|mechanism|oracle|redemption-rail|redemption|dex-protocol|dex|common-mode|venue|reserve):[A-Za-z0-9%_~+:-]+/g;
const CAMEL_CASE_PATTERN = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g;
// The decimal and integer alternatives have distinct terminators, so a failed
// pin cannot repartition one long digit run between overlapping quantifiers.
const VERSION_PIN_PATTERN = /\bv(?:\d+\.\d+|\d+)\s+/g;

function describeKeyToken(token: string): string {
  const key = token.replace(/:+$/, "");
  return `${describeEvaluatorKey(key)}${token.slice(key.length)}`;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function slugWords(slug: string): string {
  return slug.replace(/[-_]+/g, " ").trim();
}

/** `materialSupplyShare` → "bridged supply share"; unknown camelCase splits to words. */
function describeEvidenceDatum(datum: string): string {
  const explicit = DATUM_LABELS[datum];
  if (explicit) return explicit;
  return datum.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").toLowerCase();
}

interface KeyNoun {
  /** Label for a single key, usable mid-sentence ("a bridge route", "Solana"). */
  one: string;
  /** Plural noun for grouped counts ("bridge routes"); null when the key names one thing. */
  many: string | null;
  /** Grouping class: keys of the same class fold into one counted line. */
  kind: string;
}

function describeRouteKey(key: string): KeyNoun {
  const parts = key.split(":");
  const executionIndex = parts.indexOf("execution");
  if (executionIndex >= 0) {
    return { one: "a redemption execution", many: "redemption executions", kind: "route:execution" };
  }
  if (parts[0] === "dex") return { one: "a DEX route", many: "DEX routes", kind: "route:dex" };
  // `redemption:redemption:<uuid>:redemption:<coin>:<route-type>` — the route type
  // is the segment after the coin id.
  const lastRedemption = parts.lastIndexOf("redemption");
  const routeType = lastRedemption >= 0 ? parts[lastRedemption + 2] : undefined;
  const label = routeType === undefined ? null : ROUTE_TYPE_LABELS[routeType] ?? slugWords(routeType);
  if (label === null) return { one: "a redemption route", many: "redemption routes", kind: "route:redemption" };
  return { one: `the ${label} route`, many: `${label} routes`, kind: `route:${routeType}` };
}

function describeKeyNoun(key: string): KeyNoun {
  if (key.startsWith("chain:")) return { one: describeFailureDomain(key).label, many: null, kind: key };
  if (key.startsWith("bridge-meta:")) return { one: "a bridge route", many: "bridge routes", kind: "bridge-meta" };
  if (key.startsWith("mint-meta:")) return { one: "a mint control", many: "mint controls", kind: "mint-meta" };
  if (key.startsWith("bridge-route:")) {
    // Protocol routes name one bridge; contract/authority routes fold together.
    const isProtocol = key.split("+").some((part) => part.startsWith("bridge-route:protocol:"));
    return isProtocol
      ? { one: describeFailureDomain(key).label, many: null, kind: key }
      : { one: describeFailureDomain(key).label, many: "bridge contracts", kind: "bridge-route" };
  }
  if (key.startsWith("mechanism:")) {
    return { one: `the ${slugWords(key.slice("mechanism:".length))} review`, many: null, kind: key };
  }
  if (key.startsWith("oracle:")) {
    return { one: `the ${slugWords(key.slice("oracle:".length))} oracle`, many: null, kind: key };
  }
  // `dex-protocol:<venue>` is a failure domain (a named venue); `dex:` is a route key.
  if (key.startsWith("dex-protocol:")) {
    return { one: `the ${prettifyProtocol(key.slice("dex-protocol:".length))} venue`, many: null, kind: key };
  }
  if (key.startsWith("redemption:") || key.startsWith("dex:")) return describeRouteKey(key);
  if (key.startsWith("mint-control:")) return { one: "a mint control", many: "mint controls", kind: "mint-control" };
  if (key.startsWith("upgrade-control:")) return { one: "an upgrade control", many: "upgrade controls", kind: "upgrade-control" };
  if (key.startsWith("redemption-rail:")) {
    return { one: `the ${slugWords(key.slice("redemption-rail:".length))} redemption rail`, many: null, kind: key };
  }
  if (key.startsWith("common-mode:reserve-issuer:")) {
    return { one: "a shared reserve issuer", many: "shared reserve issuers", kind: "common-mode:reserve-issuer" };
  }
  if (key.startsWith("venue:")) return { one: `the ${slugWords(key.slice("venue:".length))} venue`, many: null, kind: key };
  if (key.startsWith("reserve:")) return { one: "a reserve slice", many: "reserve slices", kind: "reserve" };
  return { one: "an evaluated input", many: "evaluated inputs", kind: key.split(":")[0] ?? key };
}

/** Reader-facing label for one evaluator key (`chain:solana` → "Solana"). */
function describeEvaluatorKey(key: string): string {
  return describeKeyNoun(key).one;
}

function roundLongDecimals(text: string): string {
  // Start only at the first digit of a run; otherwise a missing decimal point
  // retries every digit suffix. Preserve the prefix without lookbehind so the
  // expression also works on the supported Safari 15.4 browser floor.
  return text.replace(/(^|[^\d])(\d+\.\d{4,})/g, (_match, prefix: string, value: string) =>
    `${prefix}${Number(value).toFixed(3)}`);
}

/** Inline fallback: resolve keys, split camelCase datums, drop version pins. */
function humanizeInline(message: string): string {
  return roundLongDecimals(message)
    .replace(EVALUATOR_KEY_PATTERN, describeKeyToken)
    .replace(CAMEL_CASE_PATTERN, (token) => describeEvidenceDatum(token))
    .replace(VERSION_PIN_PATTERN, "")
    .trim();
}

interface HumanizedReason {
  groupKey: string;
  one: string;
  many: ((count: number) => string) | null;
}

function humanizeReasonParts(rawMessage: string): HumanizedReason {
  const message = rawMessage.trim();

  const controlDatum = /^The (\w+) datum for independently identified control (\S+?) remains unresolved\.?$/.exec(message);
  if (controlDatum) {
    const datum = capitalize(describeEvidenceDatum(controlDatum[1]!));
    const noun = describeKeyNoun(controlDatum[2]!);
    return {
      groupKey: `control-datum:${controlDatum[1]}:${noun.kind}`,
      one: `${datum} unresolved for ${noun.one}`,
      many: noun.many === null ? null : (count) => `${datum} unresolved on ${count} ${noun.many}`,
    };
  }

  const routeDatum = /^The (\w+) datum for route (\S+?) has not been established\.?$/.exec(message);
  if (routeDatum) {
    const datum = capitalize(describeEvidenceDatum(routeDatum[1]!));
    const noun = describeKeyNoun(routeDatum[2]!);
    return {
      groupKey: `route-datum:${routeDatum[1]}:${noun.kind}`,
      one: `${datum} not established for ${noun.one}`,
      many: noun.many === null ? null : (count) => `${datum} not established on ${count} ${noun.many}`,
    };
  }

  const condition = /^([a-z][a-z-]*) condition at (\S+?)\.?$/.exec(message);
  if (condition) {
    const text = `${capitalize(slugWords(condition[1]!))} condition flagged in ${describeEvaluatorKey(condition[2]!)}`;
    return { groupKey: text, one: text, many: null };
  }

  const ownShare =
    /^This asset's own reviewed share is ([\d.]+%) at (\S+?), (.+?) \(also (\d+) reviewed paths across (\d+) (assets|independent root liabilities) share [^)]+\)\.?$/
      .exec(message);
  if (ownShare) {
    const [, share, key, qualifier, paths, holders, holderNoun] = ownShare;
    const text = `${describeCommonModeShare(share!, key!, qualifier!)}, shared by ${paths} paths across ${holders} ${
      holderNoun === "assets" ? "assets" : "issuers"
    }`;
    return { groupKey: text, one: text, many: null };
  }

  const unpublishedInput = /^Reviewed (\d{4}-\d{2}-\d{2}): the (\w+) input is not published by the issuer\./.exec(message);
  if (unpublishedInput) {
    const text = `${capitalize(describeEvidenceDatum(unpublishedInput[2]!))} is not published by the issuer (reviewed ${unpublishedInput[1]})`;
    return { groupKey: text, one: text, many: null };
  }

  const staleReview = /^The (\S+?) (mechanism|economic-control) review is not a current known fact\.?$/.exec(message);
  if (staleReview) {
    const subject = staleReview[1]!;
    const label = subject.includes(":")
      ? describeEvaluatorKey(subject).replace(/^the /, "")
      : describeEvidenceDatum(subject);
    const kind = staleReview[2] === "mechanism" ? "review" : "control review";
    const text = `${capitalize(label)} ${kind} is not yet current`;
    return { groupKey: text, one: text, many: null };
  }

  const wrapperDiscount = /^Reviewed wrapper-local (\w+) risk contributes ([\d.]+) discount points\.?$/.exec(message);
  if (wrapperDiscount) {
    const text = `Wrapper ${describeEvidenceDatum(wrapperDiscount[1]!)} risk costs ${roundLongDecimals(wrapperDiscount[2]!)} points`;
    return { groupKey: text, one: text, many: null };
  }

  const wrapperFallback = /^Wrapper-local (\w+) is ([\w-]+); the [\w-]+ fallback discount bounds the unresolved local layer\.?$/.exec(message);
  if (wrapperFallback) {
    const text = `Wrapper ${describeEvidenceDatum(wrapperFallback[1]!)} is ${slugWords(wrapperFallback[2]!)}; a standard discount covers it`;
    return { groupKey: text, one: text, many: null };
  }

  // Unrecognized reasons keep their producer wording and punctuation; only
  // embedded keys, camelCase datums and version pins are rewritten.
  const text = humanizeInline(message);
  return { groupKey: text, one: text, many: null };
}

/**
 * The evaluator's common-mode share is not always a measurement: for chain
 * domains it is the conservative upper bound of reviewed exposure, and every
 * share is deployment- or access-scoped, never a claim on reserves. The
 * producer's qualifier (`commonModeReasonQualifier` in evaluate-set.ts) carries
 * the bound, the severity band and the scope, so the reader text keeps all three.
 *
 * DEX venues use a different denominator: `summarizeDexDomainExposure` divides
 * the venue's executable capacity by the policy's reference exit request, not
 * by supply, and the reason cites the `.upper` bound (1 until every route is
 * complete and current), so it always reads as an upper bound on coverage.
 */
function describeCommonModeShare(share: string, key: string, qualifier: string): string {
  const name = describeEvaluatorKey(key);
  const range = /from ([\d.]+%) to below ([\d.]+%)/.exec(qualifier);
  const floor = /at or above ([\d.]+%)/.exec(qualifier);
  const band = range ? `${range[1]}–${range[2]} band` : floor ? `at or above the ${floor[1]} threshold` : null;
  if (key.startsWith("dex-protocol:")) {
    const notes = ["upper bound", "exit-access exposure", band].filter(Boolean).join("; ");
    return `${name.charAt(0).toUpperCase()}${name.slice(1)} can fill up to ${share} of the reference exit request (${notes})`;
  }
  const upperBound = /\bupper bound\b/.test(qualifier);
  const [verb, scope] = key.startsWith("chain:")
    ? [`is deployed on ${name}`, "deployment exposure"]
    : key.startsWith("bridge-route:")
      ? [`relies on ${name} for bridging`, "deployment exposure"]
      : key.startsWith("mint-control:") || key.startsWith("upgrade-control:")
        ? [`sits on deployments controlled by ${name}`, "deployment exposure"]
        : [`is exposed to ${name}`, /\bdeployment\b/.test(qualifier) ? "deployment exposure" : "reviewed exposure"];
  const notes = [upperBound ? "conservative upper bound" : null, scope, band].filter(Boolean).join("; ");
  return `${upperBound ? "Up to " : ""}${share} of reviewed supply ${verb} (${notes})`;
}

export function humanizeSafetyScoreReason(message: string): string {
  return humanizeReasonParts(message).one;
}

export interface SafetyScoreReasonGroup {
  key: string;
  text: string;
  count: number;
}

/**
 * Humanize and fold reasons. Repeated raw messages count once (one reason can
 * reach a surface through both a pillar and the score attribution); reasons of
 * one template and key class collapse to one counted line; identical rewritten
 * lines collapse to one. Order follows first occurrence.
 */
export function groupSafetyScoreReasons(messages: readonly string[]): SafetyScoreReasonGroup[] {
  const groups = new Map<string, { parts: HumanizedReason; count: number }>();
  for (const message of new Set(messages.map((raw) => raw.trim()))) {
    if (message.length === 0) continue;
    const parts = humanizeReasonParts(message);
    const existing = groups.get(parts.groupKey);
    if (existing) existing.count += 1;
    else groups.set(parts.groupKey, { parts, count: 1 });
  }
  return [...groups.entries()].map(([key, { parts, count }]) => ({
    key,
    text: count > 1 && parts.many !== null ? parts.many(count) : parts.one,
    count,
  }));
}

/**
 * Excluded score component keys (`partialEvidence.excludedComponentKeys`) in
 * plain words, e.g. the USDC issuer-redemption cost gap → "issuer redemption cost".
 */
function describeExcludedScoreComponent(key: string): string {
  if (key === "dependency:parent") return "the parent asset's score";
  if (key.startsWith("peg:")) return "the peg input";
  if (key.startsWith("wrapper-local:")) return `wrapper ${describeEvidenceDatum(key.slice("wrapper-local:".length))}`;
  if (key.startsWith("mechanism:")) return `${slugWords(key.slice("mechanism:".length))} review`;
  if (key.startsWith("reserve:")) return `reserve ${slugWords(key.slice("reserve:".length))}`;
  if (key.startsWith("redemption:") || key.startsWith("dex:")) {
    const parts = key.split(":");
    if (parts.includes("execution")) return "redemption execution evidence";
    const lastRedemption = parts.lastIndexOf("redemption");
    const routeType = lastRedemption >= 0 ? parts[lastRedemption + 2] : undefined;
    const datum = lastRedemption >= 0 ? parts[lastRedemption + 3] : undefined;
    const routeLabel = routeType === undefined
      ? parts[0] === "dex" ? "DEX route" : "redemption route"
      : ROUTE_TYPE_LABELS[routeType] ?? slugWords(routeType);
    return datum === undefined ? `${routeLabel} route` : `${routeLabel} ${describeEvidenceDatum(datum)}`;
  }
  return "an evidence input";
}

const PARTIAL_EVIDENCE_CAUSE_LABELS: Record<string, string> = {
  A: "data pipeline unavailable",
  B: "public data awaiting curation",
};

const PILLAR_SHORT_LABELS: Record<V9QualityPillar, string> = { backing: "Backing", exit: "Exit", control: "Control" };
const PILLAR_LABELS: Record<V9QualityPillar, string> = { backing: "Backing", exit: "Exit", control: "Economic Control" };

function listWords(words: readonly string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** One missing pillar or component: what and why (`label`), plus the score's treatment (`note`). */
export interface PartialEvidenceGap {
  label: string;
  note: string | null;
}

export interface PartialEvidenceDescription {
  /** Most decisive first. */
  gaps: PartialEvidenceGap[];
  /** Plain sentences naming what is missing, why, and the score's assumption. */
  summary: string;
  /** Machine-readable reason code (data-integrity R3/R4). */
  reasonCode: string;
}

export function formatPartialEvidenceGap(gap: PartialEvidenceGap): string {
  return gap.note === null ? gap.label : `${gap.label} (${gap.note})`;
}

/** One-line headline for compact surfaces: the decisive gap, then a count of the rest. */
export function formatPartialEvidenceHeadline(description: PartialEvidenceDescription): string {
  const [primary, ...rest] = description.gaps;
  return `${primary!.label}${rest.length > 0 ? ` +${rest.length}` : ""}`;
}

/** A priced unknown's cause and the score it stands in with: "unresolved · assumed 50/100". */
export function formatPricedUnknown(priced: V9PricedUnknown): string {
  return `${SAFETY_SCORE_GAP_CAUSE_LABELS[priced.cause]} · assumed ${priced.score.toFixed(0)}/100`;
}

/** Table and full cards alike; full cards add exact component keys and their priced unknowns live in the trace. */
export interface PartialEvidenceCard {
  ratingStatus?: string | null;
  partialEvidence?: {
    reasonCode?: string;
    excludedPillars: readonly string[];
    causes: readonly string[];
    excludedComponentKeys?: readonly string[];
  } | null;
  pillars?: Record<V9QualityPillar, {
    score: number | null;
    aggregationDisposition?: string | null;
    pricedUnknown?: V9PricedUnknown;
  }>;
  scoreTrace?: Parameters<typeof readV9PricedUnknown>[0]["scoreTrace"];
}

/**
 * One rule for every partial card: an unavailable pillar of a rated card
 * stands in at an assumed score (issuer non-disclosure C, or unresolved U); only A/B
 * exclusions leave evidence out, and only A is a data-pipeline unavailability.
 */
export function describePartialEvidence(card: PartialEvidenceCard): PartialEvidenceDescription | null {
  const partial = card.partialEvidence;
  if (partial == null) return null;
  const listedPillars = new Set(partial.excludedPillars);
  const abCauses = partial.causes.filter((cause): cause is "A" | "B" => cause === "A" || cause === "B");
  const abLabel = abCauses.map((cause) => SAFETY_SCORE_GAP_CAUSE_LABELS[cause]).join(", ");
  const abReason = abCauses.map((cause) => PARTIAL_EVIDENCE_CAUSE_LABELS[cause]).join("; ");
  const gaps: PartialEvidenceGap[] = [];
  const sentences: string[] = [];
  const excludedAB: V9QualityPillar[] = [];

  for (const key of V9_PILLAR_KEYS) {
    const pillar = card.pillars?.[key];
    if (pillar?.aggregationDisposition === "excluded-a-b"
      || (pillar === undefined && listedPillars.has(key) && abCauses.length > 0)) {
      excludedAB.push(key);
      continue;
    }
    if (pillar?.aggregationDisposition !== "unavailable" && !listedPillars.has(key)) continue;
    const priced = card.ratingStatus === "rated" && card.pillars ? readV9PricedUnknown({ ...card, pillars: card.pillars }, key) : null;
    if (priced !== null) {
      const assumed = priced.score.toFixed(0);
      gaps.push({ label: `${PILLAR_SHORT_LABELS[key]} ${SAFETY_SCORE_GAP_CAUSE_LABELS[priced.cause]}`, note: `assumed ${assumed}` });
      sentences.push(priced.cause === "C"
        ? `The issuer does not disclose ${PILLAR_LABELS[key]} evidence; the score assumes ${assumed}/100 in its place.`
        : `${PILLAR_LABELS[key]} is unresolved; the score assumes ${assumed}/100 until it is.`);
    } else if (card.ratingStatus === "rated") {
      gaps.push({ label: `${PILLAR_SHORT_LABELS[key]} unknown`, note: null });
      sentences.push(`${PILLAR_LABELS[key]} has no usable evidence; the score uses an assumed value in its place.`);
    } else {
      gaps.push({ label: `${PILLAR_SHORT_LABELS[key]} unavailable`, note: null });
      sentences.push(`${PILLAR_LABELS[key]} has no usable evidence.`);
    }
  }

  if (excludedAB.length > 0) {
    gaps.push({ label: `${listWords(excludedAB.map((key) => PILLAR_SHORT_LABELS[key]))} excluded · ${abLabel || "evidence unavailable"}`, note: null });
    sentences.push(`${listWords(excludedAB.map((key) => PILLAR_LABELS[key]))} ${excludedAB.length > 1 ? "are" : "is"} left out of the score for now${
      abReason ? ` (${abReason})` : ""}${card.ratingStatus === "rated" ? "; the measured pillars carry the weight" : ""}.`);
  }

  // Component keys under a missing pillar (`backing:reviewed`) restate it, so
  // only components of measured pillars are named separately.
  const components = [...new Set((partial.excludedComponentKeys ?? [])
    .filter((key) => !listedPillars.has(key.split(":")[0] ?? ""))
    .map(describeExcludedScoreComponent))];
  if (excludedAB.length === 0 && abCauses.length > 0) {
    gaps.push({
      label: components.length === 0 ? `Partial evidence · ${abLabel}`
        : `${components.length === 1 ? capitalize(components[0]!.replace(/^the /, "")) : `${components.length} inputs`} excluded · ${abLabel}`,
      note: null,
    });
  }
  if (components.length > 0 || (excludedAB.length === 0 && abCauses.length > 0)) {
    const subject = components.length === 0 ? "Some evidence" : capitalize(listWords(components));
    sentences.push(`${subject} ${components.length > 1 ? "are" : "is"} left out of the score for now${
      abReason ? ` (${abReason})` : ""}; the remaining inputs carry ${components.length > 1 ? "their" : "its"} weight.`);
  }

  if (gaps.length === 0) {
    gaps.push({ label: "Partial evidence", note: null });
    sentences.push("Some evidence is left out of the score for now.");
  }
  return { gaps, summary: sentences.join(" "), reasonCode: partial.reasonCode ?? "partial-evidence-pipeline-gap" };
}
