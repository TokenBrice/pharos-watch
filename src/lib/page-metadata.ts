import type { Metadata } from "next";
import socialPreviewImages from "@/generated/social-preview-images.json";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { ACTIVE_IDS, TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { PUBLIC_DOC_BY_SLUG } from "@shared/lib/public-docs";
import { getGeneratedMarkdownAssetPath, isExportedMarkdownFamilyRoute } from "@shared/lib/markdown-route-policy";
import { METHODOLOGY_ARCHIVE_PATHS, METHODOLOGY_CHANGELOG_SITEMAP_PATHS } from "@shared/lib/methodology-versions/windows.generated";
import { CHANGELOG_MONTH_ARCHIVES } from "@/lib/changelog-history";
import {
  hasRedundantName,
  normalizeWhitespace,
  trimTextAtWordBoundary,
} from "@shared/lib/metadata-copy";
import { isStaticDigestEdition } from "@/lib/digest-registry";
import { SITE_OPEN_GRAPH_IDENTITY, SITE_TWITTER_IDENTITY } from "@/lib/site-identity";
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
