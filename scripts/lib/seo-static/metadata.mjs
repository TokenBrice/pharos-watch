import fs from "node:fs";
import path from "node:path";
import { isNegotiableMarkdownRoute } from "../../../shared/lib/markdown-route-policy.ts";
import { walkOutFiles } from "../seo-sitemap.mjs";
import { readJsonFile } from "./inputs.mjs";
import { routeFromFile } from "./page-records.mjs";
import { FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN } from "./profiles.mjs";
import { getRobotsConflicts, getRobotsDirectives, isIndexable } from "./robots.mjs";
import { PHAROS_HOSTNAME, canonicalUrlForRoute } from "./routes.mjs";
import { warnMobileReachability } from "./sitemap.mjs";
import { API_HOSTNAME, dossierOgFallbackPath, socialPreviewAssetIdentity } from "./runtime.mjs";

// Link previews: Slack reads about the first 32 KB of a page and misses later
// tags; Apple Messages limits the main resource to 1 MB.
const OG_IMAGE_MAX_BYTE_OFFSET = 32_768;
const PREVIEW_HTML_WARN_BYTES = 1_000_000;
const INDEXABLE_SNIPPET_LENGTHS = {
  title: { min: 35, max: 70 },
  description: { min: 110, max: 180 },
};
// Title and description hygiene (SEO plan PF10, TR2). Only templated titles
// ending in the root " | Pharos" suffix are checked for a second brand
// mention; absolute titles (e.g. "| Pharos Blog") opt out by construction.
const TITLE_BRAND_SUFFIX = " | Pharos";
const TITLE_BRAND_PATTERN = /\bPharos\b/;
// The homepage, and the Pharos Network chain whose own name is "Pharos".
const TITLE_BRAND_ALLOWED_ROUTES = new Set(["/", "/chains/pharos/"]);
const TITLE_DASH_PATTERN = /[\u2012-\u2015]/;
const TITLE_WARN_LENGTH = 60;
// Families whose titles or descriptions other SEO lanes are still rewriting:
// these report as warnings until their fix lands. Delete a prefix to enforce it.
const METADATA_RULE_WARN_ONLY_PREFIXES = {
  titleBrand: [
    "/about/", "/api/", "/changelog/", "/docs/", "/funding/", "/methodology/",
    "/privacy/", "/screener/", "/stability-index/", "/status/",
  ],
  titleDash: ["/depeg/"],
};

function isWarnOnlyMetadataRoute(rule, route) {
  return (METADATA_RULE_WARN_ONLY_PREFIXES[rule] ?? []).some((prefix) => route.startsWith(prefix));
}

function checkTitleAndDescriptionHygiene(record, errors, warnings, longTitles) {
  const report = (rule, message) =>
    (isWarnOnlyMetadataRoute(rule, record.route) ? warnings : errors).push(`${record.route}: ${message}`);
  const { title, description } = record;
  if (
    title.endsWith(TITLE_BRAND_SUFFIX)
    && !TITLE_BRAND_ALLOWED_ROUTES.has(record.route)
    && TITLE_BRAND_PATTERN.test(title.slice(0, -TITLE_BRAND_SUFFIX.length))
  ) {
    report("titleBrand", `<title> repeats "Pharos" before the suffix: ${title}`);
  }
  if (TITLE_DASH_PATTERN.test(title)) {
    report("titleDash", `<title> contains a figure, en or em dash (U+2012-U+2015): ${title}`);
  }
  const ellipsis = description.trimEnd().match(/(?:…|\.{3})$|(?<=\p{L})(?:…|\.{3})(?=\p{L})/u);
  if (ellipsis) {
    report("descriptionEllipsis", `meta description ${description.trimEnd().endsWith(ellipsis[0]) ? "ends in" : "truncated at"} "${ellipsis[0]}": ${description}`);
  }
  if (title.length > TITLE_WARN_LENGTH) longTitles.push(record.route);
}

const REQUIRED_GOOGLE_PREVIEW_DIRECTIVES = ["max-snippet:-1", "max-image-preview:large", "max-video-preview:-1"];

/**
 * 1:1 Markdown twin parity over `out/`: every advertised alternate resolves to
 * a non-empty `<route>index.md`, every generated twin is advertised by an
 * exported HTML page, and every negotiable HTML route has its twin.
 */
export function findMarkdownTwinParityErrors(outDir, pageRecords) {
  const errors = [];
  const htmlRoutes = new Set(pageRecords.map((record) => record.route));
  const twinRoute = (filePath) => routeFromFile(filePath, outDir);
  const twins = new Map(
    [...walkOutFiles(outDir, (name) => name === "index.md")].map((filePath) => [twinRoute(filePath), fs.statSync(filePath).size]),
  );
  for (const record of pageRecords) {
    const expected = `${record.route}index.md`;
    const twinBytes = twins.get(record.route);
    if (record.markdownAlternate) {
      if (record.markdownAlternate !== expected) {
        errors.push(`${record.route}: Markdown alternate ${record.markdownAlternate} is not the route twin ${expected}`);
      } else if (!twinBytes) {
        errors.push(`${record.route}: advertises Markdown alternate ${expected} but out/ has no non-empty twin`);
      } else if (!isNegotiableMarkdownRoute(record.route)) {
        errors.push(`${record.route}: advertises a Markdown twin outside MARKDOWN_ROUTE_PREFIXES, so Accept negotiation skips it`);
      }
    } else if (twinBytes !== undefined) {
      errors.push(`${record.route}: generated Markdown twin is not advertised with <link rel="alternate" type="text/markdown">`);
    } else if (isNegotiableMarkdownRoute(record.route)) {
      errors.push(`${record.route}: negotiable Markdown route has no generated twin`);
    }
  }
  for (const route of twins.keys()) {
    if (!htmlRoutes.has(route)) errors.push(`${route}index.md: Markdown twin has no exported HTML page`);
  }
  return errors;
}

// The static export must include every same-origin image.
function localOgImagePath(value, parsed) {
  if (!value) return null;
  if (value.startsWith("/")) return value;
  if (parsed?.hostname !== PHAROS_HOSTNAME) return null;
  return parsed.pathname;
}

/** SEO plan W3.4: a methodology doc never repeats the `<h1>` of the product route it governs. */
export function validateDocRelatedRouteHeadings(pageRecords, errors) {
  const h1KeyByRoute = new Map(pageRecords.map((record) => [record.route, record.h1Key]));
  for (const record of pageRecords) {
    if (!record.docRelatedRoute || !/^\/docs\/[^/]+\/$/.test(record.route)) continue;
    if (record.h1Key && record.h1Key === h1KeyByRoute.get(record.docRelatedRoute)) {
      errors.push(`${record.route}: <h1> repeats ${record.docRelatedRoute}'s <h1>; set a distinct heading in shared/lib/public-docs.ts`);
    }
  }
}

export function validateMetadata(pageRecords, { enforceSnippetQuality, enforceGooglePreviewDirectives }, errors, warnings) {
  warnMobileReachability(pageRecords, warnings);
  const longTitleRoutes = [];
  const largeHtmlRecords = [];
  for (const record of pageRecords) {
    if (/^\/stablecoin\/[^/]+\/yield\/$/.test(record.route)) {
      errors.push(`${record.route}: retired yield route still exports HTML`);
    }
    if (record.hasFatalCsrBailout) {
      errors.push(`${record.route}: CSR bailout marker found in HTML`);
    }

    if (!record.title) errors.push(`${record.route}: missing <title>`);
    if (!record.description) errors.push(`${record.route}: missing meta description`);
    const indexable = !record.retired && isIndexable(record.robotsTags);
    if (indexable && enforceSnippetQuality) {
      errors.push(...(record.snippetTextErrors ?? []));
      if (record.title && record.title.length < INDEXABLE_SNIPPET_LENGTHS.title.min) {
        errors.push(
          `${record.route}: <title> is too short for search snippets (${record.title.length} chars, minimum ${INDEXABLE_SNIPPET_LENGTHS.title.min})`,
        );
      }
      if (record.title && record.title.length > INDEXABLE_SNIPPET_LENGTHS.title.max) {
        errors.push(
          `${record.route}: <title> is too long for search snippets (${record.title.length} chars, maximum ${INDEXABLE_SNIPPET_LENGTHS.title.max})`,
        );
      }
      if (record.description && record.description.length < INDEXABLE_SNIPPET_LENGTHS.description.min) {
        errors.push(
          `${record.route}: meta description is too short for search snippets (${record.description.length} chars, minimum ${INDEXABLE_SNIPPET_LENGTHS.description.min})`,
        );
      }
      if (record.description && record.description.length > INDEXABLE_SNIPPET_LENGTHS.description.max) {
        errors.push(
          `${record.route}: meta description is too long for search snippets (${record.description.length} chars, maximum ${INDEXABLE_SNIPPET_LENGTHS.description.max})`,
        );
      }
      checkTitleAndDescriptionHygiene(record, errors, warnings, longTitleRoutes);
    }
    if (indexable && !record.canonical) errors.push(`${record.route}: missing canonical`);
    if (indexable && record.canonical) {
      const expectedCanonical = canonicalUrlForRoute(record.route);
      if (record.canonical !== expectedCanonical) {
        errors.push(
          `${record.route}: canonical does not self-match local route: ${record.canonical} (expected ${expectedCanonical})`,
        );
      }
    }
    if (!record.ogTitle) errors.push(`${record.route}: missing og:title`);
    if (!record.ogDescription) errors.push(`${record.route}: missing og:description`);
    if (!record.ogImage) {
      errors.push(`${record.route}: missing or empty og:image`);
    } else if (record.ogImageByteOffset > OG_IMAGE_MAX_BYTE_OFFSET) {
      errors.push(
        `${record.route}: first og:image tag starts at byte ${record.ogImageByteOffset} (maximum ${OG_IMAGE_MAX_BYTE_OFFSET}); link-preview crawlers read only the start of a page`,
      );
    }
    if (record.htmlBytes > PREVIEW_HTML_WARN_BYTES) largeHtmlRecords.push(record);
    if (!record.twitterCard) errors.push(`${record.route}: missing twitter:card`);
    if (indexable && !record.ogSiteName) errors.push(`${record.route}: missing og:site_name`);

    const robotsConflicts = getRobotsConflicts(record.robotsTags);
    for (const conflict of robotsConflicts) {
      errors.push(`${record.route}: conflicting robots directives (${conflict}) in ${record.robotsTags.join(" | ")}`);
    }

    if (indexable && enforceGooglePreviewDirectives) {
      const previewDirectives = getRobotsDirectives([...record.robotsTags, ...record.googleBotTags]);
      for (const directive of REQUIRED_GOOGLE_PREVIEW_DIRECTIVES) {
        if (!previewDirectives.has(directive)) {
          errors.push(`${record.route}: missing Google preview directive ${directive}`);
        }
      }
    }

    if (indexable && !record.ogType) {
      errors.push(`${record.route}: missing og:type`);
    }

    for (const error of record.structuredDataErrors) {
      errors.push(`${record.route}: ${error}`);
    }
    if (indexable) {
      for (const siteDataUrls of record.structuredDataSiteDataUrlGroups) {
        for (const entry of siteDataUrls.slice(0, 5)) {
          errors.push(
            `${record.route}: structured data URL points under /_site-data/ at ${entry.path}: ${entry.value}`,
          );
        }
        if (siteDataUrls.length > 5) {
          errors.push(`${record.route}: structured data has ${siteDataUrls.length - 5} additional /_site-data/ URLs`);
        }
      }
    }

    if (indexable && record.h1Count !== 1) {
      errors.push(`${record.route}: expected exactly one <h1> on indexable page, got ${record.h1Count}`);
    }
    if (indexable && record.visibleMainH1Count != null && record.visibleMainH1Count !== 1) {
      errors.push(
        `${record.route}: expected exactly one visible <h1> inside <main>, got ${record.visibleMainH1Count} (a route-level loading boundary moves it into hidden streamed HTML)`,
      );
    }
  }
  return { longTitleRoutes, largeHtmlRecords };
}

export function summarizeMetadata({ longTitleRoutes, largeHtmlRecords }, warnings) {
  if (longTitleRoutes.length > 0) {
    warnings.push(
      `${longTitleRoutes.length} indexable <title>s exceed ${TITLE_WARN_LENGTH} chars (search truncation), e.g. ${longTitleRoutes.slice(0, 5).join(", ")}`,
    );
  }
  if (largeHtmlRecords.length > 0) {
    const largest = largeHtmlRecords.sort((a, b) => b.htmlBytes - a.htmlBytes).slice(0, 5);
    warnings.push(
      `${largeHtmlRecords.length} HTML pages exceed ${PREVIEW_HTML_WARN_BYTES} decoded bytes (Apple Messages' 1 MB preview limit), e.g. ${largest.map((record) => `${record.route} (${record.htmlBytes})`).join(", ")}`,
    );
  }
}

export function validateSocialPreviews(pageRecords, outDir, socialPreviewMapPath, errors) {
  const socialPreviewUrlByRoute = new Map();
  const socialPreviewMap = readJsonFile(socialPreviewMapPath);
  if (socialPreviewMap && typeof socialPreviewMap === "object" && !Array.isArray(socialPreviewMap)) {
    for (const [routeKey, entry] of Object.entries(socialPreviewMap)) {
      if (typeof entry?.url === "string" && socialPreviewAssetIdentity(entry.url)) {
        socialPreviewUrlByRoute.set(routeKey, entry.url);
      }
    }
  }

  const missingOgImagePaths = new Set();
  for (const record of pageRecords) {
    for (const [field, value] of [
      ["og:image", record.ogImage],
      ["twitter:image", record.twitterImage],
    ]) {
      const preview = URL.parse(value);
      let localPath = localOgImagePath(value, preview);
      if (preview?.hostname === API_HOSTNAME) {
        const id = /^\/stablecoin\/([^/]+)\/$/.exec(record.route)?.[1];
        localPath = id ? dossierOgFallbackPath(preview, id) : null;
        if (!localPath) {
          errors.push(`${record.route}: ${field} has an invalid API-hosted dossier preview`);
          continue;
        }
      }
      if (!localPath) continue;
      if (missingOgImagePaths.has(localPath)) {
        errors.push(`${record.route}: ${field} references missing file ${localPath}`);
        continue;
      }
      const filePath = path.join(outDir, localPath.replace(/^\/+/, ""));
      // R2-first exports omit out/og/v2/: admit a canonical /og/v2/ identity only
      // when it matches this route's registered preview-map entry (allowing
      // /depeg/ hub fallback for unverified-peak /depeg/<event>/ pages,
      // /learn/scenarios/ hub fallback for noindex withdrawn/draft dossier
      // notices absent from the map, and "/" fallback on non-public chrome
      // routes absent from the map), or exists on disk in out/. Never poison
      // other routes via missingOgImagePaths on a route-specific /og/v2/
      // mismatch.
      const routePreviewUrl = socialPreviewUrlByRoute.get(record.route);
      const isAllowedMappedEvergreenPreview =
        localPath.startsWith("/og/v2/")
        && socialPreviewAssetIdentity(localPath) !== null
        && (
          routePreviewUrl === localPath
          || (record.route.startsWith("/depeg/") && socialPreviewUrlByRoute.get("/depeg/") === localPath)
          || (
            !record.indexable
            && !socialPreviewUrlByRoute.has(record.route)
            && FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN.test(record.route)
            && socialPreviewUrlByRoute.get("/learn/scenarios/") === localPath
          )
          || (!socialPreviewUrlByRoute.has(record.route) && socialPreviewUrlByRoute.get("/") === localPath)
        );
      if (!isAllowedMappedEvergreenPreview && !fs.existsSync(filePath)) {
        if (!localPath.startsWith("/og/v2/")) missingOgImagePaths.add(localPath);
        errors.push(`${record.route}: ${field} references missing file ${localPath}`);
      }
    }
  }
}
