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
} from "@shared/lib/classification";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { ACTIVE_IDS, TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { PUBLIC_DOC_BY_SLUG } from "@shared/lib/public-docs";
import { getGeneratedMarkdownAssetPath } from "@shared/lib/markdown-route-policy";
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
import { DIGEST_DATES } from "@/lib/digest-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { buildArticleJsonLd } from "@/lib/json-ld";
import { formatDeathDate, formatUtcDayLabel } from "@shared/lib/format";
import { formatFuzzyDate, isLaunchedAwaitingData } from "@/lib/pre-launch";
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

export { hasRedundantName, hasVolatileAmount, normalizeWhitespace, trimTextAtWordBoundary };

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
    return DIGEST_DATES.has(decodeURIComponent(digestMatch[1]));
  }

  const docMatch = pathname.match(/^\/docs\/([^/]+)\/$/);
  if (docMatch) {
    return PUBLIC_DOC_BY_SLUG.has(decodeURIComponent(docMatch[1]));
  }

  return false;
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

function getMetadataDifferentiator(coin: StablecoinMeta): string | null {
  const blacklistStatus = getResolvedBlacklistStatus(coin.id);
  const variantParent = coin.variantOf ? TRACKED_META_BY_ID.get(coin.variantOf) : null;

  if (coin.variantKind && variantParent) {
    return `${coin.symbol} is tracked as a ${coin.variantKind.replace(/-/g, " ")} of ${variantParent.symbol}.`;
  }

  if (coin.flags.yieldBearing) {
    const source = coin.yieldConfig?.yieldSource;
    return source ? `Yield-bearing via ${source}.` : "Yield-bearing design.";
  }

  if (coin.proofOfReserves?.type === "real-time") {
    return "Real-time reserve reporting.";
  }

  if (coin.proofOfReserves?.provider) {
    return `${coin.proofOfReserves.provider} reserve attestations.`;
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

function buildStablecoinTitle(
  options: readonly (string | null | undefined | false)[],
  maxCoreLength = PROFILE_TITLE_MAX_CORE_LENGTH,
): string {
  const candidates = options.filter((option): option is string => Boolean(option));
  return candidates.find((option) => option.length <= maxCoreLength) ?? candidates[candidates.length - 1] ?? "";
}

/** Title qualifier: the curated issuer `brand`, else the name unless it only repeats the symbol. */
function getTitleBrand(coin: StablecoinMeta): string | null {
  return coin.brand ?? (hasRedundantName(coin) ? null : coin.name);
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

/** Control arm: the pre-2026-10-25 active chain, with `brand` standing in for a redundant name. */
function buildActiveControlTitle(coin: StablecoinMeta): string {
  const symbol = coin.symbol;
  const qualifier = hasRedundantName(coin) ? coin.brand : coin.name;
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
    `${symbol} Stablecoin Risk Profile: Peg, Liquidity & Safety`,
    `${symbol} Risk Profile: Peg, Liquidity & Safety`,
    `${symbol} Stablecoin Risk: Peg & Liquidity`,
    `${symbol} Risk Profile`,
  ]);
}

function activeTreatmentTitleOptions(symbol: string, qualifier: string, navToken: boolean): string[] {
  return navToken
    ? [`${symbol} (${qualifier}): Safety Score, Backing & Risk`, `${symbol} (${qualifier}): Backing & Risk`]
    : [`${symbol} Stablecoin (${qualifier}): Safety Score & Risk`, `${symbol} (${qualifier}): Safety Score, Reserves & Risk`];
}

/** Treatment arm (SEO plan W2.1): intent words and the issuer brand, never the grade value (D1). */
function buildActiveTreatmentTitle(coin: StablecoinMeta): string {
  const symbol = coin.symbol;
  const navToken = coin.flags.navToken;

  if (hasCollidingSymbol(coin)) {
    // A shared ticker always keeps its `{SYM} ({name})` disambiguator.
    const qualifiers = [...new Set([hasRedundantName(coin) ? null : coin.name, coin.brand ?? null])]
      .filter((qualifier): qualifier is string => Boolean(qualifier));
    if (qualifiers.length > 0) {
      return buildStablecoinTitle([
        ...qualifiers.flatMap((qualifier) => [
          ...activeTreatmentTitleOptions(symbol, qualifier, navToken),
          `${symbol} (${qualifier}): Safety Score & Risk`,
          `${symbol} (${qualifier}) Safety Score`,
        ]),
        `${symbol} (${qualifiers[qualifiers.length - 1]})`,
      ]);
    }
  }

  const brand = getTitleBrand(coin);
  return buildStablecoinTitle([
    ...(brand ? activeTreatmentTitleOptions(symbol, brand, navToken) : []),
    navToken ? `${symbol}: Safety Score, Backing & Risk` : `${symbol} Stablecoin: Safety Score & Risk`,
    `${symbol} Safety Score`,
  ]);
}

function buildStablecoinStatusTitle(coin: StablecoinMeta): string {
  if (coin.status === "frozen") {
    return buildStablecoinTitle([
      ...(hasRedundantName(coin) ? [] : [`${coin.symbol} (${coin.name}) Failed Stablecoin Archive`]),
      `${coin.symbol} Failed Stablecoin Archive & Timeline`,
      `${coin.symbol} Failed Stablecoin Archive`,
    ], FROZEN_TITLE_MAX_CORE_LENGTH);
  }

  if (coin.status === "pre-launch") {
    const brand = getTitleBrand(coin);
    const launched = isLaunchedAwaitingData(coin);
    const intent = launched ? "Status & Tracking" : coin.launchPhase === "beta" ? "Beta Access & Status" : "Launch Date & Status";
    return buildStablecoinTitle([
      brand ? `${coin.symbol} Stablecoin (${brand}): ${intent}` : null,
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

  return isStablecoinTitleTreatment(coin.id) ? buildActiveTreatmentTitle(coin) : buildActiveControlTitle(coin);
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

/** Inactive-record description budget; the lead fills what the reference-record suffix leaves. */
const INACTIVE_DESCRIPTION_MAX_LENGTH = 155;
const INACTIVE_DESCRIPTION_MIN_LENGTH = 110;
const INACTIVE_DESCRIPTION_SUFFIX = "Reference record; not Safety-graded.";
const INACTIVE_DESCRIPTION_SUFFIX_EXTENDED =
  "Reference record with issuer, contract, and listing-status context; not Safety-graded.";
const INACTIVE_DESCRIPTION_SUFFIX_MEDIUM =
  "Reference record with issuer and listing status; not Safety-graded.";
const INACTIVE_LEAD_MAX_LENGTH = INACTIVE_DESCRIPTION_MAX_LENGTH - INACTIVE_DESCRIPTION_SUFFIX.length - 1;
const INACTIVE_LEAD_MIN_LENGTH = 50;
/** A dropped clause opening like this continues a series or qualifies the kept head. */
const CONTINUATION_CLAUSE_OPENER = /^(?:and|or|nor|but|yet|not|rather than|instead|except|unless|though|although|only|plus)\b/i;
/** A dropped clause opening like this modifies the whole head, so a series inside it stays intact when dropped. */
const MODIFIER_CLAUSE_OPENER = /^(?:a|an|the|backed|collateralized|secured|issued|minted|priced|redeemable|used|with|which|that|whose|where|via|kept|held|tied|built|now|formerly)\b/i;

/**
 * The curated one-liner cut back to whole clauses within the lead budget,
 * trying earlier cuts before giving up. A comma cut is refused when the
 * dropped clause opens with a continuation or contrast ("and", "not", "rather
 * than"), or when it ends a series the kept head started ("A, B and C"), so
 * the kept lead never changes meaning.
 */
function trimOneLinerToClause(text: string): string | null {
  if (text.length <= INACTIVE_LEAD_MAX_LENGTH) return text;
  const cuts = [...text.matchAll(/;\s|\s[—–]\s|,\s/g)].filter((match) => match.index < INACTIVE_LEAD_MAX_LENGTH).reverse();
  for (const cut of cuts) {
    const head = text.slice(0, cut.index).replace(/[\s,;:.]+$/, "");
    if (head.length < INACTIVE_LEAD_MIN_LENGTH) break;
    if ((head.match(/\(/g) ?? []).length !== (head.match(/\)/g) ?? []).length) continue;
    if (cut[0].startsWith(",")) {
      const droppedClause = text.slice(cut.index + cut[0].length).split(/;|\s[—–]\s/)[0]!;
      if (CONTINUATION_CLAUSE_OPENER.test(droppedClause)) continue;
      if (!MODIFIER_CLAUSE_OPENER.test(droppedClause) && /\s(?:and|or|nor)\s/i.test(droppedClause)) continue;
    }
    return `${head}.`;
  }
  return null;
}

/** Short identity for inactive records; it avoids calling an out-of-scope instrument a stablecoin. */
function buildInactiveIdentitySentence(coin: StablecoinMeta): string {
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

function buildStablecoinDetailDescription(coin: StablecoinMeta): string {
  const body = getMetadataOneLiner(coin) ?? buildStructureSentence(coin);

  if (coin.status === "pre-launch") {
    const latestMilestone = getLatestDatedMilestoneDate(coin);
    const launchedAwaitingData = isLaunchedAwaitingData(coin);
    return composeDescription([
      body,
      launchedAwaitingData
        ? (coin.launchDate ? `Launched ${formatFuzzyDate(coin.launchDate)}; not yet tracked.` : "Launched; not yet tracked.")
        : null,
      latestMilestone ? `Latest milestone: ${formatDayLabel(latestMilestone)}.` : null,
      !launchedAwaitingData && coin.expectedLaunchDate ? `Target: ${formatFuzzyDate(coin.expectedLaunchDate)}.` : null,
    ], PROFILE_DESCRIPTION_MAX_LENGTH);
  }

  if (coin.status === "quarantined" || coin.status === "delisted") {
    const oneLiner = getMetadataOneLiner(coin);
    const lead = [oneLiner ? trimOneLinerToClause(oneLiner) : null, buildInactiveIdentitySentence(coin)];
    const compact = composeDescription([lead, INACTIVE_DESCRIPTION_SUFFIX], INACTIVE_DESCRIPTION_MAX_LENGTH);
    if (compact.length >= INACTIVE_DESCRIPTION_MIN_LENGTH) return compact;
    return composeDescription([
      lead,
      [INACTIVE_DESCRIPTION_SUFFIX_EXTENDED, INACTIVE_DESCRIPTION_SUFFIX_MEDIUM, INACTIVE_DESCRIPTION_SUFFIX],
    ], INACTIVE_DESCRIPTION_MAX_LENGTH);
  }

  // Canonical snippets can outlive both the deploy and a scoring generation.
  // Numeric assessments belong to explicitly dated share artifacts.
  return composeDescription([body, getMetadataDifferentiator(coin)], PROFILE_DESCRIPTION_MAX_LENGTH);
}

export function buildStablecoinDetailMetadata(coin: StablecoinMeta): Metadata {
  if (coin.status === "frozen") {
    // `frozenAt` can predate Pharos (an issuer's historical freeze date), so the
    // description claims no tracking window; it dates the death from the obituary.
    const identity = hasRedundantName(coin) ? coin.name : `${coin.name} (${coin.symbol})`;
    const died = coin.obituary ? ` that died in ${formatDeathDate(coin.obituary.deathDate)}` : "";
    const description = composeDescription([
      `Historical data and obituary for ${identity}, a now-defunct stablecoin${died}.`,
      coin.obituary?.epitaph,
    ], PROFILE_DESCRIPTION_MAX_LENGTH);
    return buildPageMetadata({
      title: buildStablecoinStatusTitle(coin),
      description,
      canonical: buildStablecoinUrl(coin.id),
    });
  }

  if (coin.status === "pre-launch") {
    return buildPageMetadata({
      title: buildStablecoinStatusTitle(coin),
      description: buildStablecoinDetailDescription(coin),
      canonical: buildStablecoinUrl(coin.id),
    });
  }

  if (coin.status === "quarantined" || coin.status === "delisted") {
    return buildPageMetadata({
      title: buildStablecoinStatusTitle(coin),
      description: buildStablecoinDetailDescription(coin),
      canonical: buildStablecoinUrl(coin.id),
    });
  }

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
  googleBot: {
    index: true,
    follow: true,
    "max-snippet": -1,
    "max-image-preview": "large",
    "max-video-preview": -1,
  },
}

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

  const openGraph: Metadata["openGraph"] =
    ogType === "article"
      ? {
          title: socialTitle,
          description: socialDescription,
          url: canonical,
          ...SITE_OPEN_GRAPH_IDENTITY,
          type: "article",
          ...(publishedTime ? { publishedTime } : {}),
          images: [resolvedImage],
        }
      : {
          title: socialTitle,
          description: socialDescription,
          url: canonical,
          ...SITE_OPEN_GRAPH_IDENTITY,
          type: "website",
          images: [resolvedImage],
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
      "@id": `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}`,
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
const MECHANISM_EXPLAINER_DATE_MODIFIED =
  (sitemapDates as Record<string, string>)["/learn/mechanisms/"] ?? MECHANISM_EXPLAINER_DATE_PUBLISHED;

/**
 * Build an `Article` JSON-LD document for a per-archetype explainer page.
 */
export function buildArchetypeArticleJsonLd(archetype: MechanismArchetype): Record<string, unknown> {
  const url = `${SITE_ORIGIN}${getMechanismExplainerPath(archetype)}`;
  // Author and publisher reference the root `#organization` node instead of an inline Organization.
  return buildArticleJsonLd({
    id: url,
    headline: `${getMechanismArchetypeLabel(archetype)} stablecoins, explained`,
    description: getMechanismArchetypeOneLiner(archetype),
    url,
    mainEntityOfPage: url,
    inLanguage: "en",
    datePublished: MECHANISM_ARCHETYPE_PUBLISHED_AT[archetype],
    dateModified: MECHANISM_EXPLAINER_DATE_MODIFIED,
    extra: {
      isPartOf: `${SITE_ORIGIN}/learn/mechanisms/`,
      about: {
        "@type": "DefinedTerm",
        name: getMechanismArchetypeLabel(archetype),
        termCode: archetype,
      },
    },
  });
}
