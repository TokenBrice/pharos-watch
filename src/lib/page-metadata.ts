import type { Metadata } from "next";
import sitemapDates from "@/generated/sitemap-dates.json";
import socialPreviewImages from "@/generated/social-preview-images.json";
import {
  BACKING_PROSE_LABELS,
  GOVERNANCE_PROSE_LABELS,
  PEG_LABELS_SHORT,
  getProfilePegLabel,
  getMechanismArchetypeLabel,
  getMechanismArchetypeOneLiner,
  getMechanismExplainerPath,
  lacksVerifiedReserveReport,
} from "@shared/lib/classification";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { ACTIVE_IDS, TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { PUBLIC_DOC_BY_SLUG } from "@shared/lib/public-docs";
import { getGeneratedMarkdownAssetPath, isExportedMarkdownFamilyRoute } from "@shared/lib/markdown-route-policy";
import { METHODOLOGY_CHANGELOG_SITEMAP_PATHS } from "@shared/lib/methodology-versions/registry";
import { METHODOLOGY_ARCHIVE_PATHS } from "@shared/lib/methodology-versions/archives";
import { CHANGELOG_MONTH_ARCHIVES } from "@/lib/changelog-history";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import {
  hasRedundantName,
  hasVolatileAmount,
  normalizeWhitespace,
  trimTextAtWordBoundary,
} from "@shared/lib/metadata-copy";
import { isStaticDigestEdition } from "@/lib/digest-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { buildArticleJsonLd, PHAROS_PERSON_TOKENBRICE_NODE } from "@/lib/json-ld";
import { ARCHETYPE_CONTENT } from "@/lib/mechanism-explainers";
import { formatDeathDate, formatUtcDayLabel } from "@shared/lib/format";
import { formatFuzzyDate, isLaunchedAwaitingData, isWithinPostLaunchRetentionWindow } from "@/lib/pre-launch";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import { SITE_OPEN_GRAPH_IDENTITY, SITE_TWITTER_IDENTITY } from "@/lib/site-identity";
import { isStablecoinTitleTreatment } from "@/lib/stablecoin-title-cohort";
import { stripTermMarkup } from "@/lib/term-markup";
import { getRouteCapabilities } from "@/lib/route-capabilities";

interface BuildPageMetadataInput {
  socialPreview?: PageSocialPreview;
  title: string;
  description: string;
  canonical: string;
  robots?: Metadata["robots"];
  /**
   * Emit `title` as `{ absolute }`, bypassing the root `"%s | Pharos"`
   * template. Only for pages whose title already carries the brand.
   */
  titleAbsolute?: boolean;
  /** Open Graph object type. Defaults to `"website"`. */
  ogType?: "website" | "article";
  /** `og:article:published_time`; requires `ogType: "article"`. */
  publishedTime?: string;
}

/**
 * The `.md` twins are written by
 * `scripts/maintenance/generate-markdown-exports.ts`. The route *families* come
 * from `shared/lib/markdown-route-policy.ts` (shared with
 * `functions/_middleware.ts`); the per-family guards below mirror exactly what
 * the generator writes, so an unknown slug or date never advertises an
 * alternate that would 404.
 */
const METHODOLOGY_MARKDOWN_PATHS: ReadonlySet<string> = new Set<string>([
  "/methodology/",
  ...METHODOLOGY_CHANGELOG_SITEMAP_PATHS,
  ...METHODOLOGY_ARCHIVE_PATHS,
]);

export { hasRedundantName, normalizeWhitespace, trimTextAtWordBoundary };

function canonicalPathname(canonical: string): string | null {
  try {
    const url = new URL(canonical, SITE_ORIGIN);
    return url.origin === SITE_ORIGIN ? url.pathname : null;
  } catch {
    return null;
  }
}

function hasGeneratedMarkdownAsset(pathname: string): boolean {
  if (pathname === "/changelog/" || pathname === "/docs/") return true;
  if (CHANGELOG_MONTH_ARCHIVES.some((archive) => archive.path === pathname)) return true;
  if (METHODOLOGY_MARKDOWN_PATHS.has(pathname)) return true;

  const stablecoinMatch = pathname.match(/^\/stablecoin\/([^/]+)\/$/);
  if (stablecoinMatch) {
    return TRACKED_META_BY_ID.has(decodeURIComponent(stablecoinMatch[1]));
  }

  const digestMatch = pathname.match(/^\/digest\/([^/]+)\/$/);
  if (digestMatch) {
    return isStaticDigestEdition(decodeURIComponent(digestMatch[1]));
  }

  const docMatch = pathname.match(/^\/docs\/([^/]+)\/$/);
  if (docMatch) {
    return PUBLIC_DOC_BY_SLUG.has(decodeURIComponent(docMatch[1]));
  }

  return isExportedMarkdownFamilyRoute(pathname);
}

function getMarkdownAlternateForCanonical(canonical: string): string | null {
  const pathname = canonicalPathname(canonical);
  if (!pathname) return null;

  const assetPath = getGeneratedMarkdownAssetPath(pathname);
  if (!assetPath) return null;

  return hasGeneratedMarkdownAsset(pathname) ? assetPath : null;
}

export type DescriptionPart = string | readonly (string | null | undefined)[] | null | undefined;

/**
 * Compose a meta description from whole sentences. Parts are appended in
 * priority order (which is also output order) and skipped when they do not
 * fit; an array part lists alternatives, preferred first, and contributes the
 * first one that fits. The result never ends in "…": only when not even the
 * first part fits is its shortest alternative cut at a word boundary.
 */
export function composeDescription(parts: readonly DescriptionPart[], maxLength = 160): string {
  const alternativesByPart = parts.map((part) =>
    (typeof part === "string" ? [part] : (part ?? []))
      .map((text) => (text ? normalizeWhitespace(text) : ""))
      .filter(Boolean),
  );

  let description = "";
  for (const alternatives of alternativesByPart) {
    for (const text of alternatives) {
      const candidate = description ? `${description} ${text}` : text;
      if (candidate.length <= maxLength) {
        description = candidate;
        break;
      }
    }
  }
  if (description) return description;

  const fallback = alternativesByPart.find((alternatives) => alternatives.length > 0)?.at(-1) ?? "";
  return trimTextAtWordBoundary(fallback, maxLength, "");
}

export function summarizeText(text: string, maxLength: number): string {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return normalized;

  const sentenceMatch = normalized.match(/^(.+?[.!?])(?:\s|$)/);
  if (sentenceMatch && sentenceMatch[1].length <= maxLength) {
    return sentenceMatch[1];
  }

  return trimTextAtWordBoundary(normalized, maxLength);
}

function getReserveDifferentiator(coin: StablecoinMeta): string | null {
  const reserveName = coin.reserves?.[0]?.name;
  if (!reserveName) return null;
  const cleanedReserveName = reserveName.replace(/\s*\([^)]*\)/g, "").trim();
  if (!cleanedReserveName) return null;
  return `Reserve base: ${cleanedReserveName}.`;
}

/**
 * The provider as a short third-party attestor name, or null when the record
 * is issuer-reported or unverified, or when the provider field carries review
 * prose whose qualification a name-only snippet would drop.
 */
function getNamedReserveAttestor(proof: StablecoinMeta["proofOfReserves"]): string | null {
  const provider = proof?.provider?.trim();
  if (!provider || provider.length > 60 || /[.;,](?:\s|$)/.test(provider)) return null;
  if (proof!.type === "self-reported" || proof!.type === "real-time") return null;
  return proof!.attestorTier === "self" || lacksVerifiedReserveReport(proof) ? null : provider;
}

function getMetadataDifferentiator(coin: StablecoinMeta, body: string): string | null {
  const blacklistStatus = getResolvedBlacklistStatus(coin.id);
  const variantParent = coin.variantOf ? TRACKED_META_BY_ID.get(coin.variantOf) : null;

  if (coin.variantKind && variantParent) {
    return `${coin.symbol} is tracked as a ${coin.variantKind.replace(/-/g, " ")} of ${variantParent.symbol}.`;
  }

  if (coin.flags.yieldBearing) {
    const source = coin.yieldConfig?.yieldSource;
    return source ? `Yield-bearing via ${source}.` : "Yield-bearing design.";
  }

  if (coin.proofOfReserves?.type === "real-time" && !lacksVerifiedReserveReport(coin.proofOfReserves)) {
    return "Real-time reserve reporting.";
  }

  // A body that already names its attestations would read the noun twice.
  const attestor = getNamedReserveAttestor(coin.proofOfReserves);
  if (attestor && !/attestation/i.test(body)) {
    return `${attestor} reserve attestations.`;
  }

  if (blacklistStatus === true) {
    return "Issuer can freeze addresses.";
  }

  if (blacklistStatus === "inherited") {
    return "Freeze risk inherited from upstream collateral.";
  }

  if (blacklistStatus === "possible") {
    return "Blacklist or freeze exposure is possible.";
  }

  if (coin.flags.rwa) {
    return "Real-world asset reserve structure.";
  }

  return getReserveDifferentiator(coin) ?? null;
}

/** Profile title core budget: core plus the root " | Pharos" suffix fits about 60 characters. */
const PROFILE_TITLE_MAX_CORE_LENGTH = 51;
/** Frozen archive titles keep their original budget; they are outside the 2026-10 title work. */
const FROZEN_TITLE_MAX_CORE_LENGTH = 61;
/** Matches the `check-seo-static` description ceiling. */
const PROFILE_DESCRIPTION_MAX_LENGTH = 180;
/** Active graded and inactive listing profiles fit a desktop snippet. */
const SNIPPET_MAX_LENGTH = 158;
/** Grade-free risk cue; a dated grade would outlive its scoring generation in the snippet cache. */
export const ACTIVE_DESCRIPTION_HOOK = "Safety Score, reserves & freeze risk.";
/** Tighter hook for a curated body that the full hook would cut below a substantive clause (SEO M1). */
const ACTIVE_DESCRIPTION_SHORT_HOOK = "Safety Score & reserves.";
/** A cut body shorter than this has lost the backing or risk fact; the short hook keeps more of it. */
const ACTIVE_BODY_SUBSTANTIVE_LENGTH = 60;
const ACTIVE_BODY_CLAUSE_MIN_LENGTH = 30;
const PROFILE_DESCRIPTION_MIN_LENGTH = 110;
/** Evergreen filler for a short curated body, so the snippet clears the `check-seo-static` floor. */
const ACTIVE_DESCRIPTION_TAIL = "Price, supply and liquidity data on Pharos.";
/** A sentence end that is not an initial or a common abbreviation ("U.S.", "Inc."). */
const FIRST_SENTENCE = /^(.+?(?<!\b(?:[A-Z]|Inc|Ltd|Co|Corp|vs|No|St))[.!?])\s+(?=[A-Z0-9"“(])/;

function buildStablecoinTitle(
  options: readonly (string | null | undefined | false)[],
  maxCoreLength = PROFILE_TITLE_MAX_CORE_LENGTH,
): string {
  const candidates = options.filter((option): option is string => Boolean(option));
  return candidates.find((option) => option.length <= maxCoreLength) ?? candidates[candidates.length - 1] ?? "";
}

/** Title qualifier: the curated issuer `brand`, else the name unless it only repeats the symbol. */
function getTitleBrand(coin: StablecoinMeta): string | null {
  if (coin.brand || !hasRedundantName(coin)) return coin.brand ?? coin.name;
  // Some shared tickers have no distinct name or brand. The recorded site still identifies them.
  const site = hasCollidingSymbol(coin) && coin.links?.find((link) => link.label === "Website");
  return site ? new URL(site.url).hostname.replace(/^www\./, "") : null;
}

/**
 * The name without whole-word repeats of the ticker, so `USDe (Ethena USDe)`
 * becomes `USDe (Ethena)` and `COPM (COPM by Minteo)` becomes `COPM (Minteo)`.
 * A name that opens with the ticker ("XO Cash") describes the token rather
 * than naming an issuer, so it yields null, as does a name that is the ticker.
 * A repeat inside the name ("Legacy Frax Dollar") stays: cutting it would
 * leave a fragment the issuer never used.
 */
export function stripSymbolFromQualifier(name: string, symbol: string): string | null {
  const text = name.trim();
  const ticker = symbol.trim().toLowerCase();
  if (!ticker) return text;
  const lower = text.toLowerCase();
  const pieces: string[] = [];
  let cursor = 0;
  let firstIndex = -1;
  for (let index = lower.indexOf(ticker); index !== -1; index = lower.indexOf(ticker, index + 1)) {
    const before = text[index - 1];
    const after = text[index + ticker.length];
    // "defi.money" and "M0" are not the tickers MONEY and M.
    if (index < cursor || (before && /[\w$.+-]/.test(before)) || (after && /[\w$+-]/.test(after))) continue;
    // A repeat with words on both sides is part of the name itself.
    if (index > 0 && /\w/.test(text.slice(index + ticker.length))) return text;
    if (firstIndex === -1) firstIndex = index;
    pieces.push(text.slice(cursor, index));
    cursor = index + ticker.length;
  }
  if (firstIndex === -1) return text;
  const stripped = normalizeWhitespace([...pieces, text.slice(cursor)].join(" "));
  if (firstIndex === 0 && !/^by\s/i.test(stripped)) return null;
  return stripped.replace(/^by\s+|[\s,–—-]+$|^[\s,–—-]+/gi, "").trim() || null;
}

/** Active title qualifier: the curated `brand`, else the name without its ticker repeats. */
function getActiveTitleQualifier(coin: StablecoinMeta): string | null {
  return coin.brand ?? stripSymbolFromQualifier(coin.name, coin.symbol);
}

/**
 * Disambiguators for a shared ticker, preferred first. A name that only
 * strips to nothing ("USDU Finance") is kept whole, since its remainder is
 * the one word that tells the records apart.
 */
function getCollidingTitleQualifiers(coin: StablecoinMeta): string[] {
  const named = hasRedundantName(coin) ? null : coin.name;
  return [...new Set([stripSymbolFromQualifier(coin.name, coin.symbol) ?? named, coin.brand ?? null])]
    .filter((qualifier): qualifier is string => Boolean(qualifier));
}

let symbolRecordCounts: Map<string, number> | null = null;

/** Tickers shared by two or more tracked records (any status), compared case-insensitively. */
function hasCollidingSymbol(coin: StablecoinMeta): boolean {
  symbolRecordCounts ??= TRACKED_STABLECOINS.reduce((counts, tracked) => {
    const key = tracked.symbol.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  }, new Map<string, number>());
  return (symbolRecordCounts.get(coin.symbol.trim().toLowerCase()) ?? 0) >= 2;
}

/** Control arm: honors curated `brand` before name-stripping on unique tickers; shared tickers keep their name disambiguator first. */
function buildActiveControlTitle(coin: StablecoinMeta): string {
  const symbol = coin.symbol;
  const qualifier = hasCollidingSymbol(coin)
    ? getCollidingTitleQualifiers(coin)[0]
    : getActiveTitleQualifier(coin);
  if (!qualifier) {
    return buildStablecoinTitle([
      `${symbol} Stablecoin Safety Score & Risk Profile`,
      `${symbol} Stablecoin Risk Profile: Peg, Liquidity & Safety`,
      `${symbol} Risk Profile: Peg, Liquidity & Safety`,
      `${symbol} Stablecoin Risk: Peg & Liquidity`,
      `${symbol} Risk Profile`,
    ]);
  }

  return buildStablecoinTitle([
    `${symbol} (${qualifier}) Stablecoin Safety Score & Risk Profile`,
    `${symbol} (${qualifier}) Stablecoin Risk Profile`,
    `${symbol} (${qualifier}) Risk Profile`,
    hasCollidingSymbol(coin) && `${symbol} (${qualifier})`,
    `${symbol} Stablecoin Risk Profile: Peg, Liquidity & Safety`,
    `${symbol} Risk Profile: Peg, Liquidity & Safety`,
    `${symbol} Stablecoin Risk: Peg & Liquidity`,
    `${symbol} Risk Profile`,
  ]);
}

/** Qualified treatment titles, longest intent first; the concise forms keep the qualifier before it is dropped. */
function activeTreatmentTitleOptions(symbol: string, qualifier: string, navToken: boolean): string[] {
  return [
    ...(navToken
      ? [`${symbol} (${qualifier}): Safety Score, Backing & Risk`, `${symbol} (${qualifier}): Safety Score & Backing`]
      : [`${symbol} Stablecoin (${qualifier}): Safety Score & Risk`, `${symbol} (${qualifier}): Safety Score, Reserves & Risk`]),
    `${symbol} (${qualifier}): Safety Score & Risk`,
    `${symbol} (${qualifier}) Safety Score`,
  ];
}

/** Treatment arm (SEO plan W2.1): intent words and the issuer brand, never the grade value (D1). */
function buildActiveTreatmentTitle(coin: StablecoinMeta): string {
  const symbol = coin.symbol;
  const navToken = coin.flags.navToken;

  if (hasCollidingSymbol(coin)) {
    // A shared ticker always keeps its `{SYM} ({name})` disambiguator.
    const qualifiers = getCollidingTitleQualifiers(coin);
    if (qualifiers.length > 0) {
      return buildStablecoinTitle([
        ...qualifiers.flatMap((qualifier) => activeTreatmentTitleOptions(symbol, qualifier, navToken)),
        `${symbol} (${qualifiers[qualifiers.length - 1]})`,
      ]);
    }
  }

  const brand = getActiveTitleQualifier(coin);
  return buildStablecoinTitle([
    ...(brand ? activeTreatmentTitleOptions(symbol, brand, navToken) : []),
    navToken ? `${symbol}: Safety Score, Backing & Risk` : `${symbol} Stablecoin: Safety Score & Risk`,
    `${symbol} Safety Score`,
  ]);
}

/** Both title cohorts distinguish the wrapper's mechanics from its parent's risk profile. */
function buildSavingsVariantTitle(coin: StablecoinMeta): string | null {
  const parent = coin.variantOf ? TRACKED_META_BY_ID.get(coin.variantOf) : null;
  if (!parent) return null;
  const kind = coin.variantKind;
  if (!kind || kind === "pure-wrapper" || kind === "senior-tranche") return null;

  const nameQualifier = stripSymbolFromQualifier(coin.name, coin.symbol);
  const issuer = nameQualifier && stripSymbolFromQualifier(nameQualifier, parent.symbol);
  const shared = hasCollidingSymbol(coin);
  const shortName = normalizeWhitespace(issuer?.replace(/\b(?:staked|savings|wrapped|vault|bond)\b/gi, "") ?? "");
  const qualifier = shared && kind !== "savings-passthrough"
    ? getCollidingTitleQualifiers(coin)[0]
    : coin.brand ?? (shortName || parent.brand);
  if (shared && !qualifier) return null;
  const qualified = qualifier ? `${coin.symbol} (${qualifier})` : coin.symbol;
  const intent = {
    "savings-passthrough": /\bstaked\b/i.test(coin.name) ? `Staked ${parent.symbol} Yield` : `${parent.symbol} Savings Yield`,
    "strategy-vault": "Vault Yield",
    "risk-absorption": /\b(?:staked|stk)/i.test(coin.name) ? "Staking & Loss Risk" : "Loss Absorption",
    "bond-maturity": "Bond Maturity",
  }[kind];
  const topic = kind === "savings-passthrough" || qualifier?.includes(parent.symbol)
    ? intent
    : `${parent.symbol} ${intent}`;
  const risk = topic.endsWith("Risk") ? "" : " & Risk";
  return [
    `${qualified}: ${topic}${risk}`,
    `${qualified}: ${intent}${risk}`,
    `${qualified}: ${intent}`,
    !shared && `${coin.symbol}: ${topic}${risk}`,
    kind === "strategy-vault" && `${qualified} Vault`,
  ].find((title) => title && title.length <= PROFILE_TITLE_MAX_CORE_LENGTH) || null;
}

function buildStablecoinStatusTitle(coin: StablecoinMeta): string {
  const title = buildProfileTitle(coin);
  const isin = coin.identifiers?.isin?.[0];
  if (!isin) return title;

  const maxLength = coin.status === "frozen" ? FROZEN_TITLE_MAX_CORE_LENGTH : PROFILE_TITLE_MAX_CORE_LENGTH;
  const shared = hasCollidingSymbol(coin);
  const qualifier = shared ? getCollidingTitleQualifiers(coin)[0] ?? getTitleBrand(coin) : getActiveTitleQualifier(coin);
  if (shared && !qualifier) return title;
  const identity = qualifier ? `${coin.symbol} (${qualifier})` : coin.symbol;
  const topic = coin.status === "frozen" ? "Failed Stablecoin Archive"
    : isTokenizedFundId(coin.id) ? "Tokenized Fund" : "Token Profile";
  return buildStablecoinTitle([
    `${title} | ISIN ${isin}`,
    `${identity}: ${topic} | ISIN ${isin}`,
    !shared && coin.status === "frozen" && `${coin.symbol}: ${topic} | ISIN ${isin}`,
    qualifier && `${identity} Profile | ISIN ${isin}`,
    qualifier && `${identity}: ISIN ${isin}`,
    !shared && `${coin.symbol}: ${topic} | ISIN ${isin}`,
    title,
  ], maxLength);
}

function buildProfileTitle(coin: StablecoinMeta): string {
  if (coin.status === "frozen") {
    const qualifier = hasRedundantName(coin) ? getTitleBrand(coin) : coin.name;
    return buildStablecoinTitle([
      qualifier && `${coin.symbol} (${qualifier}) Failed Stablecoin Archive`,
      `${coin.symbol} Failed Stablecoin Archive & Timeline`,
      `${coin.symbol} Failed Stablecoin Archive`,
    ], FROZEN_TITLE_MAX_CORE_LENGTH);
  }

  if (coin.status === "pre-launch") {
    const brand = coin.brand ?? stripSymbolFromQualifier(coin.name, coin.symbol) ?? getTitleBrand(coin);
    const launched = isLaunchedAwaitingData(coin);
    const intent = launched ? "Status & Tracking" : coin.launchPhase === "beta" ? "Beta Access & Status" : "Launch Date & Status";
    const shortIntent = launched ? "Status" : coin.launchPhase === "beta" ? "Beta Status" : "Launch Status";
    // A shared ticker keeps a shorter disambiguator before dropping it.
    const shortQualifier = hasCollidingSymbol(coin) ? getCollidingTitleQualifiers(coin).find((q) => q !== brand) : null;
    return buildStablecoinTitle([
      brand ? `${coin.symbol} Stablecoin (${brand}): ${intent}` : null,
      brand ? `${coin.symbol} (${brand}): ${intent}` : null,
      shortQualifier ? `${coin.symbol} (${shortQualifier}): ${intent}` : null,
      brand ? `${coin.symbol} (${brand}): ${shortIntent}` : null,
      hasCollidingSymbol(coin) && brand ? `${coin.symbol} (${brand})` : null,
      `${coin.symbol} Stablecoin: ${intent}`,
      launched ? `${coin.symbol} Status & Tracking` : `${coin.symbol} Launch Status`,
    ]);
  }

  if (coin.status === "quarantined" || coin.status === "delisted") {
    // Factual identity plus peg; the listing state itself is page copy, not title intent.
    const qualifier = getTitleBrand(coin);
    // A NAV record (fund share, ETF or commodity tracker) holds no par peg to name.
    const peg = coin.flags.navToken || coin.flags.pegCurrency === "VAR" || coin.flags.pegCurrency === "OTHER"
      ? null
      : PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? null;
    const pegCode = peg && /^[A-Z]{3}$/.test(coin.flags.pegCurrency) ? coin.flags.pegCurrency : null;
    return buildStablecoinTitle([
      qualifier && peg ? `${coin.symbol} (${qualifier}): ${peg} Token Profile & Status` : null,
      qualifier && pegCode ? `${coin.symbol} (${qualifier}): ${pegCode} Token Profile & Status` : null,
      peg ? `${coin.symbol}: ${peg} Token Profile & Status` : null,
      qualifier ? `${coin.symbol} (${qualifier}): Token Profile & Status` : null,
      hasCollidingSymbol(coin) && qualifier ? `${coin.symbol} (${qualifier}) Profile` : null,
      hasCollidingSymbol(coin) && qualifier ? `${coin.symbol} (${qualifier})` : null,
      `${coin.symbol}: Token Profile & Status`,
    ]);
  }

  if (isTokenizedFundId(coin.id)) {
    const qualifier = getTitleBrand(coin);
    return buildStablecoinTitle([
      qualifier ? `${coin.symbol} (${qualifier}): Tokenized Fund & Reserves` : null,
      qualifier ? `${coin.symbol} (${qualifier}): Tokenized Fund Profile` : null,
      `${coin.symbol}: Tokenized Fund, Backing & Risk`,
      `${coin.symbol} Tokenized Fund Profile`,
    ]);
  }

  return buildSavingsVariantTitle(coin)
    ?? (isStablecoinTitleTreatment(coin.id) ? buildActiveTreatmentTitle(coin) : buildActiveControlTitle(coin));
}

/** The curated `oneLiner`, unless it is missing or carries an amount that would go stale in the snippet cache. */
function getMetadataOneLiner(coin: StablecoinMeta): string | null {
  const oneLiner = coin.oneLiner ? normalizeWhitespace(stripTermMarkup(coin.oneLiner)) : "";
  return oneLiner && !hasVolatileAmount(oneLiner) ? oneLiner : null;
}

/** Fixed-structure identity sentence used when no metadata-safe `oneLiner` exists. */
function buildStructureSentence(coin: StablecoinMeta): string {
  const governancePhrase = GOVERNANCE_PROSE_LABELS[coin.flags.governance];
  const backingPhrase = BACKING_PROSE_LABELS[coin.flags.backing];
  const pegLabel = PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency;
  const profilePegLabel = getProfilePegLabel(
    coin.flags,
    coin.pegReferenceId ? TRACKED_META_BY_ID.get(coin.pegReferenceId)?.symbol : undefined,
  );
  const structure = coin.flags.navToken
    ? `${governancePhrase} yield-bearing token ${backingPhrase}, with ${profilePegLabel}`
    : coin.flags.backing === "algorithmic"
      ? `${governancePhrase} ${backingPhrase} pegged to ${pegLabel}`
      : `${governancePhrase} stablecoin ${backingPhrase}, pegged to ${pegLabel}`;
  const subject = hasRedundantName(coin) ? coin.symbol : `${coin.name} (${coin.symbol})`;
  const determiner = coin.brand ? `${coin.brand}'s` : "a";
  const lifecycle = coin.status === "pre-launch" && !isLaunchedAwaitingData(coin) ? "pre-launch " : "";
  return `${subject} is ${determiner} ${lifecycle}${structure}.`;
}

/** A dropped clause opening like this continues a series or qualifies the kept head. */
const CONTINUATION_CLAUSE_OPENER = /^(?:and|or|nor|but|yet|not|rather than|instead|except|unless|though|although|only|plus)\b/i;
/** A dropped clause opening like this modifies the whole head, so a series inside it stays intact when dropped. */
const MODIFIER_CLAUSE_OPENER = /^(?:a|an|the|backed|collateralized|secured|issued|minted|priced|redeemable|used|with|which|that|whose|where|via|kept|held|tied|built|now|formerly)\b/i;
/**
 * Active bodies also drop a trailing adverbial or participial phrase ("mostly
 * backed by …", "allocating across …"). A bare participle is not enough:
 * "tokenized Treasuries", "hedged positions" or "lending vaults" usually name
 * the next item of a series, so the participle must lead into a preposition,
 * article or possessive within two words.
 */
const MODIFIER_OBJECT_LEAD = /^(?:across|against|at|by|for|from|in|into|on|over|through|to|under|via|with|a|an|the|its|their|\S+['’]s)$/i;
function opensActiveModifier(clause: string): boolean {
  const [first = "", second = "", third = ""] = clause.split(/\s+/, 3);
  if (/ly$/i.test(first)) return /(?:ed|ing)$/i.test(second);
  if (!/(?:ed|ing)$/i.test(first) || second.endsWith(",")) return false;
  return MODIFIER_OBJECT_LEAD.test(second) || MODIFIER_OBJECT_LEAD.test(third);
}
/**
 * A trailing "with …" phrase the active lead may drop to keep the backing
 * clause before it, unless the phrase limits access, cost or redemption.
 */
const DROPPABLE_WITH_PHRASE = /^with\s(?![^.]*\b(?:only|limit|limited|delay|fee|minimum|KYC|eligible|verified|whitelist|gated|subject|approved|queue|lock|cooldown|penalty|discount|suspend|halt|wind|no|not|without)\b)[^,;—–]*$/i;
/** An article opener can still start the next noun of an Oxford-comma series ("A, the B, and C"). */
const ARTICLE_CLAUSE_OPENER = /^(?:a|an|the)\b/i;

/**
 * Every whole-clause cut of the curated one-liner within the lead budget,
 * longest first. A comma cut is refused when the dropped clause opens with a
 * continuation or contrast ("and", "not", "rather than"), or when it ends a
 * series the kept head started ("A, B and C"), so the kept lead never changes
 * meaning.
 */
function clauseCutsOf(
  text: string,
  maxLength: number,
  minLength: number,
  extraModifierOpener?: (clause: string) => boolean,
  withPhraseMinLength?: number,
): string[] {
  if (text.length <= maxLength) return [text];
  const heads: string[] = [];
  const opens = (clause: string) => MODIFIER_CLAUSE_OPENER.test(clause) || Boolean(extraModifierOpener?.(clause));
  const cutPattern = withPhraseMinLength ? /;\s|\s[—–]\s|,\s|\s(?=with\s)/g : /;\s|\s[—–]\s|,\s/g;
  const cuts = [...text.matchAll(cutPattern)].filter((match) => match.index < maxLength).reverse();
  for (const cut of cuts) {
    const head = text.slice(0, cut.index).replace(/[\s,;:.]+$/, "");
    if (head.length < minLength) break;
    if ((head.match(/\(/g) ?? []).length !== (head.match(/\)/g) ?? []).length) continue;
    if (cut[0] === " ") {
      const dropped = text.slice(cut.index + 1).replace(/\.$/, "");
      // "gold held with Brink's" or "pegged 1:1 with USD" needs its phrase.
      if (head.length < withPhraseMinLength! || /(?:ed|held|kept|1:1|par)$/i.test(head) || !DROPPABLE_WITH_PHRASE.test(dropped)) continue;
    } else if (cut[0].startsWith(",")) {
      const droppedClause = text.slice(cut.index + cut[0].length).split(/;|\s[—–]\s/)[0]!;
      if (CONTINUATION_CLAUSE_OPENER.test(droppedClause)) continue;
      // "B, and C" left in the dropped clause means the cut splits a series.
      if (/^[^,]*,\s(?:and|or)\s/i.test(droppedClause)) continue;
      // "issued by X, serviced by Y, and redeemable …" coordinates predicates: the cut would split them.
      const coordinated = droppedClause.split(/,\s/).slice(1).some((segment) => opens(segment.replace(/^(?:and|or)\s+/i, "")));
      const modifier = opens(droppedClause) && !coordinated
        && !(ARTICLE_CLAUSE_OPENER.test(droppedClause) && /,\s(?:and|or)\s/i.test(droppedClause));
      if (!modifier && /\s(?:and|or|nor)\s/i.test(droppedClause)) continue;
    }
    heads.push(`${head}.`);
  }
  return heads;
}

/**
 * The active snippet lead: the longest curated body that fits beside the full
 * hook, unless the full hook would cut it to a stub; then the longest body
 * that fits the tighter hook, so a backing or wind-down fact is not chopped
 * just to name freeze risk.
 */
function buildActiveLead(coin: StablecoinMeta, body: string, maxLength: number): string {
  const firstSentence = body.match(FIRST_SENTENCE)?.[1];
  const room = (hook: string) => maxLength - hook.length - 1;
  const bodies = [...new Set([
    body,
    ...(firstSentence ? clauseCutsOf(firstSentence, room(ACTIVE_DESCRIPTION_SHORT_HOOK), ACTIVE_BODY_CLAUSE_MIN_LENGTH, opensActiveModifier, ACTIVE_BODY_SUBSTANTIVE_LENGTH) : []),
    ...clauseCutsOf(body, room(ACTIVE_DESCRIPTION_SHORT_HOOK), ACTIVE_BODY_CLAUSE_MIN_LENGTH, opensActiveModifier, ACTIVE_BODY_SUBSTANTIVE_LENGTH),
  ])].sort((left, right) => right.length - left.length);
  const fit = (hook: string) => bodies.find((text) => text.length <= room(hook));
  const full = fit(ACTIVE_DESCRIPTION_HOOK);
  const short = fit(ACTIVE_DESCRIPTION_SHORT_HOOK);
  if (full && (full.length >= ACTIVE_BODY_SUBSTANTIVE_LENGTH || full === short)) return `${full} ${ACTIVE_DESCRIPTION_HOOK}`;
  if (short) return `${short} ${ACTIVE_DESCRIPTION_SHORT_HOOK}`;
  // The structure sentence stands in when no curated cut leaves room for a hook.
  return `${buildStructureSentence(coin)} ${ACTIVE_DESCRIPTION_HOOK}`;
}

/** Short identity that avoids calling an out-of-scope instrument a stablecoin. */
function buildTokenIdentitySentence(coin: StablecoinMeta): string {
  const backingPhrase = coin.flags.backing === "algorithmic"
    ? "with an algorithmic design"
    : BACKING_PROSE_LABELS[coin.flags.backing];
  const determiner = coin.brand ? `${coin.brand}'s` : "a";
  return `${coin.symbol} is ${determiner} ${GOVERNANCE_PROSE_LABELS[coin.flags.governance]} token ${backingPhrase}.`;
}

function formatDayLabel(isoDate: string): string {
  return formatUtcDayLabel(new Date(`${isoDate}T00:00:00Z`));
}

/** Newest day-precision milestone date (`YYYY-MM-DD`); fuzzy dates are never promoted to a day. */
export function getLatestDatedMilestoneDate(coin: Pick<StablecoinMeta, "milestones">): string | null {
  return (coin.milestones ?? []).reduce<string | null>(
    (latest, milestone) =>
      /^\d{4}-\d{2}-\d{2}$/.test(milestone.date) && (!latest || milestone.date > latest) ? milestone.date : latest,
    null,
  );
}

/**
 * "Launched Oct 2026." for a promoted coin inside its post-launch retention
 * window (exact launch day, pinned dataset-edition clock); otherwise null.
 */
export function buildPostLaunchSentence(
  coin: Pick<StablecoinMeta, "status" | "launchDate">,
  referenceDateIso: string = PUBLIC_DATASET_CURRENT_DATE,
): string | null {
  if (!coin.launchDate || !isWithinPostLaunchRetentionWindow(coin, referenceDateIso)) return null;
  return `Launched ${formatFuzzyDate(coin.launchDate.slice(0, 7))}.`;
}

export function buildStablecoinDetailDescription(
  coin: StablecoinMeta,
  referenceDateIso: string = PUBLIC_DATASET_CURRENT_DATE,
): string {
  const isin = coin.identifiers?.isin?.[0];
  const suffix = isin ? ` ISIN ${isin}.` : "";
  if (coin.status === "frozen") {
    // The obituary's death date can predate Pharos's tracking window.
    const identity = hasRedundantName(coin) ? coin.name : `${coin.name} (${coin.symbol})`;
    const died = coin.obituary ? ` that died in ${formatDeathDate(coin.obituary.deathDate)}` : "";
    return composeDescription([
      `Historical data and obituary for ${identity}, a now-defunct stablecoin${died}.${suffix}`,
      coin.obituary?.epitaph,
    ], PROFILE_DESCRIPTION_MAX_LENGTH);
  }
  return buildProfileDescription(coin, referenceDateIso, suffix.length) + suffix;
}

// Reserve the identifier's space before choosing a clause, so it cannot be skipped as an optional part.
function buildProfileDescription(coin: StablecoinMeta, referenceDateIso: string, reserved: number): string {
  const maxLength = PROFILE_DESCRIPTION_MAX_LENGTH - reserved;
  const minLength = PROFILE_DESCRIPTION_MIN_LENGTH - reserved;
  const snippetLimit = SNIPPET_MAX_LENGTH - reserved;
  const oneLiner = getMetadataOneLiner(coin);
  const body = oneLiner ?? buildStructureSentence(coin);

  if (coin.status === "pre-launch") {
    const milestone = getLatestDatedMilestoneDate(coin);
    const launched = isLaunchedAwaitingData(coin);
    const date = launched ? coin.launchDate : coin.expectedLaunchDate;
    const status = launched
      ? `Launched${date ? ` ${formatFuzzyDate(date)}` : ""}. Tracking pending.`
      : date ? `Target launch ${formatFuzzyDate(date)}.` : null;
    const dates = composeDescription([
      status,
      milestone && milestone !== date ? `Latest milestone on ${formatDayLabel(milestone)}.` : null,
    ]);
    const room = maxLength - (dates ? dates.length + 1 : 0);
    const lead = clauseCutsOf(body, room, 50, opensActiveModifier, ACTIVE_BODY_SUBSTANTIVE_LENGTH)[0]
      ?? buildStructureSentence(coin);
    const description = composeDescription([dates, [lead, buildTokenIdentitySentence(coin)]], maxLength);
    return description.length >= minLength || !dates
      ? description
      : composeDescription([description, "See the launch timeline and issuer details on Pharos."], maxLength);
  }

  if (coin.status === "quarantined" || coin.status === "delisted") {
    const status = `Pharos ${coin.status} this asset.`;
    const room = snippetLimit - status.length - 1;
    const lead = oneLiner && clauseCutsOf(oneLiner, room, 40)[0];
    return composeDescription([
      lead || buildTokenIdentitySentence(coin),
      status,
      [
        coin.contracts?.length && coin.reserves?.length ? "See issuer, contract and reserve details." : null,
        coin.contracts?.length ? "See the issuer and primary contract." : null,
        "See the listing history.",
      ],
    ], snippetLimit);
  }

  const differentiator = getMetadataDifferentiator(coin, body);
  const launched = buildPostLaunchSentence(coin, referenceDateIso);
  if (isTokenizedFundId(coin.id)) {
    return composeDescription([body, launched, differentiator], maxLength);
  }

  // A freshly promoted coin keeps its launch month: the hooked lead is cut to
  // leave room for it, and the standard description stands whenever no lead
  // fits beside it within the 110-158c budget.
  if (launched) {
    const room = snippetLimit - launched.length - 1;
    for (const lead of [
      buildActiveLead(coin, body, room),
      `${buildStructureSentence(coin)} ${ACTIVE_DESCRIPTION_SHORT_HOOK}`,
    ]) {
      if (lead.length > room) continue;
      const withLaunch = composeDescription([lead, launched, differentiator], snippetLimit);
      if (withLaunch.length >= minLength) return withLaunch;
    }
  }

  // Canonical snippets can outlive both the deploy and a scoring generation,
  // so the risk cue names what the page grades, never the grade itself.
  // Numeric assessments belong to explicitly dated share artifacts.
  const parts: DescriptionPart[] = [[buildActiveLead(coin, body, snippetLimit), body], differentiator];
  const description = composeDescription(parts, snippetLimit);
  return description.length >= minLength
    ? description
    : composeDescription([...parts, ACTIVE_DESCRIPTION_TAIL], snippetLimit);
}

export function buildStablecoinDetailMetadata(coin: StablecoinMeta): Metadata {
  return buildPageMetadata({
    title: buildStablecoinStatusTitle(coin),
    description: buildStablecoinDetailDescription(coin),
    canonical: buildStablecoinUrl(coin.id),
  });
}

type PageSocialPreview = (typeof socialPreviewImages)[keyof typeof socialPreviewImages];
const PAGE_SOCIAL_PREVIEWS: Readonly<Record<string, PageSocialPreview>> = socialPreviewImages;

/** Resolve public discovery imagery independently of volatile SEO copy. */
export function getPageSocialPreview(canonical: string): PageSocialPreview {
  const pathname = canonicalPathname(canonical);
  const key = pathname && !pathname.endsWith("/") ? `${pathname}/` : pathname;
  const preview = key && PAGE_SOCIAL_PREVIEWS[key];
  if (!preview) throw new Error(`Missing social preview for public destination: ${canonical}`);
  return preview;
}

const INDEXABLE_ROBOTS: Metadata["robots"] = {
  index: true,
  follow: true,
  "max-snippet": -1,
  "max-image-preview": "large",
  "max-video-preview": -1,
  googleBot: {
    index: true,
    follow: true,
    "max-snippet": -1,
    "max-image-preview": "large",
    "max-video-preview": -1,
  },
};

export function buildPageMetadata({
  title,
  description,
  canonical,
  robots,
  titleAbsolute = false,
  ogType = "website",
  publishedTime,
  socialPreview,
}: BuildPageMetadataInput): Metadata {
  const pathname = canonicalPathname(canonical);
  const publicRoute = getRouteCapabilities(pathname).chrome === "public";
  const preview = socialPreview ?? getPageSocialPreview(publicRoute ? canonical : "/");
  const socialTitle = preview.title;
  const socialDescription = preview.description;
  const resolvedImage = {
    url: preview.url,
    width: preview.width,
    height: preview.height,
    type: preview.type,
    alt: preview.alt,
  };
  const dossierId = /^\/stablecoin\/([^/]+)\/?$/.exec(pathname ?? "")?.[1];
  const coin = dossierId && ACTIVE_IDS.has(dossierId) ? TRACKED_META_BY_ID.get(dossierId) : undefined;
  if (coin && !isTokenizedFundId(coin.id)) {
    const hash = /^\/og\/v2\/image-([a-f0-9]{64})\.png$/.exec(preview.url)?.[1];
    if (!hash) throw new Error(`Invalid evergreen preview for active dossier: ${canonical}`);
    resolvedImage.url = `${API_ORIGIN}${API_PATHS.ogDossier(coin.id, hash)}`;
    resolvedImage.alt = `${coin.name} (${coin.symbol}) Safety Score scorecard, dated`;
  }
  const markdownAlternate = getMarkdownAlternateForCanonical(canonical);
  const alternates: Metadata["alternates"] = { canonical };

  if (markdownAlternate) {
    alternates.types = {
      "text/markdown": [{ title: `${title} (Markdown)`, url: markdownAlternate }],
    };
  }

  const openGraph: Metadata["openGraph"] = {
    title: socialTitle,
    description: socialDescription,
    url: canonical,
    ...SITE_OPEN_GRAPH_IDENTITY,
    images: [resolvedImage],
    ...(ogType === "article" ? { type: "article", ...(publishedTime && { publishedTime }) } : { type: "website" }),
  };

  return {
    title: titleAbsolute ? { absolute: title } : title,
    description,
    alternates,
    openGraph,
    twitter: {
      card: "summary_large_image",
      ...SITE_TWITTER_IDENTITY,
      title: socialTitle,
      description: socialDescription,
      images: [resolvedImage],
    },
    robots: robots ?? INDEXABLE_ROBOTS,
  };
}

/**
 * Build a `DefinedTermSet` document describing the tracked mechanism
 * archetypes. Emitted on the `/learn/mechanisms/` hub so search engines see
 * the page as a glossary of mechanism designs.
 */
export function buildDefinedTermSetJsonLd(): Record<string, unknown> {
  const hubUrl = `${SITE_ORIGIN}/learn/mechanisms/`;
  return {
    "@context": "https://schema.org",
    "@type": "DefinedTermSet",
    "@id": hubUrl,
    name: "Stablecoin Mechanism Archetypes",
    description: `${MECHANISM_ARCHETYPE_VALUES.length} mechanism archetypes covering every stablecoin design Pharos tracks.`,
    url: hubUrl,
    hasDefinedTerm: MECHANISM_ARCHETYPE_VALUES.map((archetype: MechanismArchetype) => ({
      "@type": "DefinedTerm",
      "@id": `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}#term`,
      name: getMechanismArchetypeLabel(archetype),
      termCode: archetype,
      description: getMechanismArchetypeOneLiner(archetype),
      inDefinedTermSet: hubUrl,
      url: `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}`,
    })),
  };
}

// First-publish date for the mechanism explainer cluster (git: 9de91c809,
// the commit that added src/app/learn/mechanisms). Archetypes added later carry
// their own first-publish date so a page's `datePublished` never predates its
// route. `dateModified` comes from the git-derived sitemap date for the cluster,
// so it only moves when the explainer content actually changes — not on every build.
const MECHANISM_EXPLAINER_DATE_PUBLISHED = "2026-05-16T00:00:00Z";
const MECHANISM_ARCHETYPE_PUBLISHED_AT: Record<MechanismArchetype, string> = {
  "fiat-cash": MECHANISM_EXPLAINER_DATE_PUBLISHED,
  tbill: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  cdp: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  "synthetic-delta-neutral": MECHANISM_EXPLAINER_DATE_PUBLISHED,
  algorithmic: MECHANISM_EXPLAINER_DATE_PUBLISHED,
  "rwa-credit-fund": "2026-05-20T00:00:00Z",
  "commodity-claim": "2026-08-08T00:00:00Z",
  "ucits-trs-fund": "2026-10-02T00:00:00Z",
  "shared-reserve": "2026-10-02T00:00:00Z",
  "protocol-position": "2026-10-02T00:00:00Z",
};
function getMechanismExplainerDateModified(archetype: MechanismArchetype): string {
  const path = getMechanismExplainerPath(archetype);
  const published = MECHANISM_ARCHETYPE_PUBLISHED_AT[archetype];
  const dates = sitemapDates as Record<string, string>;
  const candidate = dates[path] ?? dates["/learn/mechanisms/"] ?? published;
  return Date.parse(candidate) >= Date.parse(published) ? candidate : published;
}

/**
 * Build an `Article` JSON-LD document for a per-archetype explainer page.
 */
export function buildArchetypeArticleJsonLd(archetype: MechanismArchetype): Record<string, unknown> {
  const path = getMechanismExplainerPath(archetype);
  const url = `${SITE_ORIGIN}${path}`;
  // Author and publisher reference the root `#organization` node instead of an inline Organization.
  // `#article` and the hub's `#term` stay distinct nodes; the Article is about the term.
  return buildArticleJsonLd({
    id: `${url}#article`,
    headline: `${getMechanismArchetypeLabel(archetype)} stablecoins, explained`,
    description: getMechanismArchetypeOneLiner(archetype),
    url,
    mainEntityOfPage: url,
    image: `${SITE_ORIGIN}${getPageSocialPreview(path).url}`,
    inLanguage: "en",
    datePublished: MECHANISM_ARCHETYPE_PUBLISHED_AT[archetype],
    dateModified: getMechanismExplainerDateModified(archetype),
    extra: {
      editor: { "@id": PHAROS_PERSON_TOKENBRICE_NODE["@id"] },
      citation: ARCHETYPE_CONTENT[archetype].sources.map(({ label, href }) => ({
        "@type": "CreativeWork", name: label, url: href,
      })),
      isPartOf: `${SITE_ORIGIN}/learn/mechanisms/`,
      about: {
        "@type": "DefinedTerm",
        "@id": `${url}#term`,
        name: getMechanismArchetypeLabel(archetype),
        termCode: archetype,
      },
    },
  });
}
