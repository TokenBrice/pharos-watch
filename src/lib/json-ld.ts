import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { MEDIA_APPEARANCES } from "@/lib/media-appearances";
import { buildPharosUrnJsonLdIdentifier } from "@/lib/pharos-urn-json-ld";
import { SITE_ALTERNATE_NAMES, SITE_NAME } from "@/lib/site-identity";

/**
 * Escapes JSON-LD strings for safe embedding inside <script type="application/ld+json">.
 *
 * - `<` and `>` prevent malicious payloads from injecting parent script tags.
 * - `/` prevents `</script>` from terminating the JSON-LD block (the HTML parser
 *   does not know it is inside JSON, only that it is inside a <script> element).
 */
export function safeJsonLd(data: Record<string, unknown> | Record<string, unknown>[]): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\//g, "\\u002f");
}

const PHAROS_SITE_DESCRIPTION =
  "Pharos tracks stablecoins across supported chains with depeg alerts, liquidity scores, on-chain safety signals, dependency-risk scoring, and report-card-style risk summaries.";

const SITE_CANONICAL_URL = `${SITE_URL}/`;

const PHAROS_RASTER_LOGO_FALLBACK_URL = `${SITE_URL}/pharos-mark.png`;

function isSvgPathname(url: URL): boolean {
  return url.pathname.toLowerCase().endsWith(".svg");
}

/**
 * Google Search excludes `.svg` URLs from JSON-LD `image` and
 * `primaryImageOfPage`. Keep raster URLs (`.png`, `.jpg`, `.webp`, ...) as-is
 * and substitute a valid raster fallback whenever an input resolves to `.svg`.
 */
export function resolveJsonLdRasterImageUrl(
  pathOrUrl: string | undefined,
  fallbackUrl?: string,
): string | undefined {
  if (!pathOrUrl) return undefined;
  let resolved: URL;
  try {
    resolved = new URL(pathOrUrl, SITE_URL);
  } catch {
    return undefined;
  }
  if (!isSvgPathname(resolved)) return resolved.toString();
  if (fallbackUrl) {
    try {
      const resolvedFallback = new URL(fallbackUrl, SITE_URL);
      if (!isSvgPathname(resolvedFallback)) return resolvedFallback.toString();
    } catch {
      // Fall through to the Pharos raster mark.
    }
  }
  return PHAROS_RASTER_LOGO_FALLBACK_URL;
}

export const PHAROS_PERSON_TOKENBRICE_NODE = {
  "@type": "Person",
  "@id": `${SITE_URL}#person-tokenbrice`,
  name: "TokenBrice",
  url: "https://tokenbrice.xyz",
  image: `${SITE_URL}/tokenbrice.png`,
  sameAs: [
    "https://x.com/TokenBrice",
    "https://github.com/TokenBrice",
    "https://farcaster.xyz/tokenbrice",
  ],
  knowsAbout: ["stablecoins", "DeFi risk", "tokenomics", "pegged assets", "on-chain analytics"],
  affiliation: { "@id": `${SITE_URL}#organization` },
} as const;

export const PHAROS_ORG_NODE = {
  "@type": "Organization",
  "@id": `${SITE_URL}#organization`,
  name: SITE_NAME,
  alternateName: SITE_ALTERNATE_NAMES,
  url: SITE_CANONICAL_URL,
  logo: {
    "@type": "ImageObject",
    "@id": `${SITE_URL}#logo`,
    url: `${SITE_URL}/pharos-mark.png`,
    contentUrl: `${SITE_URL}/pharos-mark.png`,
    width: 512,
    height: 512,
  },
  description: PHAROS_SITE_DESCRIPTION,
  foundingDate: "2026-01-29",
  sameAs: [
    "https://x.com/PharosWatch",
    "https://github.com/TokenBrice/pharos-watch",
    "https://t.me/pharoswatch",
    "https://www.wikidata.org/wiki/Q141899217",
  ],
  contactPoint: [
    {
      "@type": "ContactPoint",
      contactType: "corrections and data issues",
      url: "https://github.com/TokenBrice/pharos-watch/issues",
      availableLanguage: "en",
    },
    {
      "@type": "ContactPoint",
      contactType: "community and alerts",
      url: "https://t.me/pharoswatch",
      availableLanguage: "en",
    },
  ],
  ethicsPolicy: `${SITE_URL}/about/#principles`,
  correctionsPolicy: `${SITE_URL}/about/#corrections-policy`,
  funding: {
    "@type": "Grant",
    "@id": `${SITE_URL}/funding/#community-support`,
    name: "Pharos community funding ledger",
    url: `${SITE_URL}/funding/`,
    description:
      "Community support and future paid API access for heavy programmatic usage keep Pharos freely accessible.",
  },
  founder: { "@id": `${SITE_URL}#person-tokenbrice` },
  // Third-party broadcasts and episodes about Pharos. Modeled as plain
  // CreativeWork rather than VideoObject on purpose: this exists to corroborate
  // the organization entity, and VideoObject would invite rich-result warnings
  // for the thumbnail/description fields we have no reason to publish here.
  subjectOf: MEDIA_APPEARANCES.map((appearance) => ({
    "@type": "CreativeWork",
    "@id": appearance.href,
    name: appearance.title,
    url: appearance.href,
    datePublished: appearance.date,
    author: { "@type": "Organization", name: appearance.host },
  })),
} as const;

/**
 * Compact Organization for Dataset `creator` / `publisher`: keeps the `@type`
 * and `name` Dataset rich results require plus the `@id` that joins it to the
 * full node the root layout emits once per page, instead of re-inlining that
 * node (~5 KB) into every Dataset.
 */
export function buildPharosOrganizationSummaryNode() {
  return { "@type": "Organization", "@id": PHAROS_ORG_NODE["@id"], name: SITE_NAME, url: SITE_CANONICAL_URL } as const;
}

type JsonLdNode = Record<string, unknown>;

export interface StablecoinItemListEntryInput {
  id: string;
  name: string;
  symbol: string;
  href?: string;
}

export interface StablecoinItemListEntryOptions<T extends StablecoinItemListEntryInput> {
  schemaType?: "Thing" | "WebPage";
  resolveUrl?: (coin: T) => string;
  resolveId?: (coin: T, url: string) => string;
  resolveImage?: (coin: T) => string | undefined;
  resolveDescription?: (coin: T) => string | undefined;
  includeMainEntityOfPage?: boolean;
}

/** Build the common ListItem payload used by stablecoin directories and profiles. */
export function buildStablecoinItemListEntries<T extends StablecoinItemListEntryInput>(
  coins: readonly T[],
  {
    schemaType = "WebPage",
    resolveUrl = (coin) => `${SITE_URL}${buildStablecoinUrl(coin.id)}`,
    resolveId = (_coin, url) => url,
    resolveImage,
    resolveDescription,
    includeMainEntityOfPage = false,
  }: StablecoinItemListEntryOptions<T> = {},
): JsonLdNode[] {
  return coins.map((coin) => {
    const url = resolveUrl(coin);
    const image = resolveJsonLdRasterImageUrl(resolveImage?.(coin));
    const description = resolveDescription?.(coin);
    return {
      item: {
        "@type": schemaType,
        "@id": resolveId(coin, url),
        name: `${coin.name} (${coin.symbol})`,
        url,
        ...(image ? { image } : {}),
        ...(description ? { description } : {}),
        ...(includeMainEntityOfPage ? { mainEntityOfPage: url } : {}),
      },
    };
  });
}

const SCHEMA_CONTEXT = "https://schema.org";

const PHAROS_ORG_REF = { "@id": `${SITE_URL}#organization` } as const;
const PHAROS_PERSON_REF = { "@id": `${SITE_URL}#person-tokenbrice` } as const;

export interface CollectionItemListJsonLdOptions {
  /** Absolute page URL, e.g. `${SITE_URL}/cemetery/`. */
  url: string;
  name: string;
  description?: string;
  /** Defaults to `${url}#collection`. */
  collectionId?: string;
  /** Defaults to `${url}#itemlist`. */
  itemListId?: string;
  /** Defaults to `name`. */
  itemListName?: string;
  itemListDescription?: string;
  itemListOrder?: string;
  inLanguage?: string;
  about?: JsonLdNode;
  datePublished?: string;
  dateModified?: string;
  /** Defaults to `entries.length`. */
  numberOfItems?: number;
  /**
   * Per-page mapped entries. Each object is merged into a `ListItem` wrapper
   * that supplies `@type` and `position`, so callers keep their own item shape
   * (`{ item: {...} }` for nested nodes, flat `name`/`url` for link indexes).
   */
  entries: readonly JsonLdNode[];
}

/**
 * Build the paired `CollectionPage` + `ItemList` nodes every Pharos hub route
 * emits. The `ItemList` is a sibling node referenced by `mainEntity` (rather
 * than nested), which is what the majority of hubs already did and what the
 * chain-profile structured-data tests pin.
 */
export function buildCollectionItemListJsonLd({
  url,
  name,
  description,
  collectionId,
  itemListId,
  itemListName = name,
  itemListDescription,
  itemListOrder,
  inLanguage,
  about,
  datePublished,
  dateModified,
  numberOfItems,
  entries,
}: CollectionItemListJsonLdOptions): [JsonLdNode, JsonLdNode] {
  const normalizedUrl = url === SITE_URL ? SITE_CANONICAL_URL : url;
  const resolvedCollectionId = collectionId ?? `${normalizedUrl}#collection`;
  const resolvedItemListId = itemListId ?? `${normalizedUrl}#itemlist`;
  return [
    {
      "@context": SCHEMA_CONTEXT,
      "@type": "CollectionPage",
      "@id": resolvedCollectionId,
      name,
      ...(description ? { description } : {}),
      url: normalizedUrl,
      ...(inLanguage ? { inLanguage } : {}),
      isPartOf: { "@id": `${SITE_URL}#website` },
      mainEntity: { "@id": resolvedItemListId },
      ...(about ? { about } : {}),
      ...(datePublished ? { datePublished } : {}),
      ...(dateModified ? { dateModified } : {}),
    },
    {
      "@context": SCHEMA_CONTEXT,
      "@type": "ItemList",
      "@id": resolvedItemListId,
      name: itemListName,
      ...(itemListDescription ? { description: itemListDescription } : {}),
      ...(itemListOrder ? { itemListOrder } : {}),
      numberOfItems: numberOfItems ?? entries.length,
      itemListElement: entries.map((entry, index) => ({
        "@type": "ListItem",
        position: index + 1,
        ...entry,
      })),
    },
  ];
}

export type ArticleJsonLdType = "Article" | "BlogPosting" | "NewsArticle" | "TechArticle";

export interface ArticleJsonLdOptions {
  /** Schema.org Article subtype. Defaults to `Article`. */
  type?: ArticleJsonLdType;
  additionalType?: string;
  /** Node `@id`; omitted when absent. */
  id?: string;
  headline: string;
  description?: string;
  /** Absolute canonical URL of the page carrying the article. */
  mainEntityOfPage: string;
  /** Emitted as `url` when the node is also addressable on its own. */
  url?: string;
  image?: string | readonly string[];
  datePublished?: string;
  dateModified?: string;
  /**
   * Which Pharos node is credited as author. Both resolve to `@id` references
   * into the site-wide graph emitted by the root layout — never inline
   * duplicates of the Organization/Person nodes.
   */
  author?: "organization" | "person";
  keywords?: readonly string[];
  identifier?: readonly unknown[];
  inLanguage?: string;
  /** Long-tail fields owned by a single caller (citations, wordCount, …). */
  extra?: JsonLdNode;
}

/**
 * Build an Article-family node with the Pharos author/publisher graph wired by
 * reference. Article nodes never inline the Organization literal — the
 * canonical node ships once from the root layout (Dataset nodes carry only
 * `buildPharosOrganizationSummaryNode()`).
 */
export function buildArticleJsonLd({
  type = "Article",
  additionalType,
  id,
  headline,
  description,
  mainEntityOfPage,
  url,
  image,
  datePublished,
  dateModified,
  author = "organization",
  keywords,
  identifier,
  inLanguage,
  extra,
}: ArticleJsonLdOptions): JsonLdNode {
  return {
    "@context": SCHEMA_CONTEXT,
    "@type": type,
    ...(additionalType ? { additionalType } : {}),
    ...(id ? { "@id": id } : {}),
    headline,
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    mainEntityOfPage,
    ...(image ? { image } : {}),
    ...(datePublished ? { datePublished } : {}),
    ...(dateModified ? { dateModified } : {}),
    author: author === "person" ? PHAROS_PERSON_REF : PHAROS_ORG_REF,
    publisher: PHAROS_ORG_REF,
    ...(inLanguage ? { inLanguage } : {}),
    ...(keywords ? { keywords } : {}),
    ...(identifier ? { identifier } : {}),
    ...extra,
  };
}

/** MIT data license as its canonical SPDX URI; editorial prose uses CC BY 4.0 (`PHAROS_EDITORIAL_LICENSE_URL`). */
export const PHAROS_DATA_LICENSE_URL = "https://spdx.org/licenses/MIT.html";

export interface DatasetJsonLdOptions<
  TCatalog extends JsonLdNode | undefined = JsonLdNode | undefined,
  TDistribution extends readonly JsonLdNode[] | undefined = readonly JsonLdNode[] | undefined,
> {
  /** Dataset slug used for the canonical Pharos URN (`urn:pharos:dataset:<urnSlug>`). */
  urnSlug: string;
  /** Node `@id`. Defaults to `${url}#dataset`. */
  id?: string;
  name: string;
  description: string;
  /** Canonical dataset URL (also used as `sameAs` unless overridden). */
  url: string;
  sameAs?: string;
  inLanguage?: string;
  includedInDataCatalog?: TCatalog;
  extraIdentifiers?: readonly JsonLdNode[];
  dateModified?: string;
  temporalCoverage?: string;
  keywords?: readonly string[];
  variableMeasured?: readonly JsonLdNode[];
  distribution?: TDistribution;
  /** Long-tail fields owned by specific dataset surfaces (`about`, `isBasedOn`, `additionalProperty`, …). */
  extra?: JsonLdNode;
}

/**
 * Build a `Dataset` JSON-LD node with the canonical Pharos organization
 * identity, MIT data license, URN identifier, and canonical URL/sameAs wiring.
 */
export function buildDatasetJsonLd<
  TCatalog extends JsonLdNode | undefined = undefined,
  TDistribution extends readonly JsonLdNode[] | undefined = undefined,
>({
  urnSlug,
  id,
  name,
  description,
  url,
  sameAs = url,
  inLanguage,
  includedInDataCatalog,
  extraIdentifiers,
  dateModified,
  temporalCoverage,
  keywords,
  variableMeasured,
  distribution,
  extra,
}: DatasetJsonLdOptions<TCatalog, TDistribution>) {
  const organization = buildPharosOrganizationSummaryNode();
  return {
    "@context": SCHEMA_CONTEXT,
    "@type": "Dataset" as const,
    "@id": id ?? `${url}#dataset`,
    name,
    description,
    url,
    ...(inLanguage ? { inLanguage } : {}),
    creator: organization,
    publisher: organization,
    isAccessibleForFree: true as const,
    license: PHAROS_DATA_LICENSE_URL,
    ...(includedInDataCatalog !== undefined ? { includedInDataCatalog } : {}),
    identifier: [
      buildPharosUrnJsonLdIdentifier("dataset", urnSlug),
      ...(extraIdentifiers ?? []),
    ],
    sameAs,
    ...(dateModified ? { dateModified } : {}),
    ...(temporalCoverage ? { temporalCoverage } : {}),
    ...(keywords ? { keywords } : {}),
    ...(variableMeasured ? { variableMeasured } : {}),
    ...(distribution !== undefined ? { distribution } : {}),
    ...extra,
  } as {
    "@context": string;
    "@type": "Dataset";
    "@id": string;
    name: string;
    description: string;
    url: string;
    inLanguage?: string;
    creator: ReturnType<typeof buildPharosOrganizationSummaryNode>;
    publisher: ReturnType<typeof buildPharosOrganizationSummaryNode>;
    isAccessibleForFree: true;
    license: string;
    includedInDataCatalog: TCatalog;
    identifier: JsonLdNode[];
    sameAs: string;
    dateModified?: string;
    temporalCoverage?: string;
    keywords?: readonly string[];
    variableMeasured?: readonly JsonLdNode[];
    distribution: TDistribution;
    [key: string]: unknown;
  };
}
