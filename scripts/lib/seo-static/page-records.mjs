import fs from "node:fs";
import path from "node:path";
import {
  collectStructuredDataNodes,
  countVisibleMainTags,
  decodeHtml,
  extractJsonLdBlocks,
  extractVisibleText,
  getCanonical,
  getMetaContents,
  isHiddenElement,
  normalizeTextForSearch,
  parseAttributes,
  wordCount,
} from "../seo-html-parse.mjs";
import { collectElementTags, stripNonElementMarkup, VOID_ELEMENT_NAMES } from "./markup.mjs";
import { collectSnippetTextErrors, collectStaticPreviewErrors } from "./previews.mjs";
import { STABLECOIN_PROFILE_ROUTE_PATTERN, collectStablecoinProfileRenderErrors } from "./profiles.mjs";
import { isIndexable } from "./robots.mjs";
import { PHAROS_ORIGIN, STATIC_PREVIEW_ROUTES, isRetiredInternalRoute } from "./routes.mjs";
import { JSDOM } from "./runtime.mjs";
import { STRUCTURED_DATA_ROUTE_MATRIX, findStructuredDataSiteDataUrls } from "./structured-data.mjs";

// These families dropped their route-level loading.tsx (2026-10-25 SEO plan,
// TR3): its Suspense fallback put a skeleton in the static <main> and streamed
// the real h1, copy and JSON-LD into a hidden div after it. /flows/ also
// dropped its page-level Suspense boundary for the same reason (#1653).
const VISIBLE_MAIN_H1_ROUTE_PATTERN = /^\/(?:depeg|compare|safety-scores|screener|yield|flows|liquidity|compliance)\//;
const BAILOUT_PATTERN = /BAILOUT_TO_CLIENT_SIDE_RENDERING|next-dynamic-bailout-to-csr/;
const EMPTY_BAILOUT_TEMPLATE_PATTERN = /<template\s+data-dgst=(["'])BAILOUT_TO_CLIENT_SIDE_RENDERING\1><\/template>/g;

const RICHNESS_CHECKS = [
  {
    label: "stablecoin detail",
    pattern: /^\/stablecoin\/[^/]+\/$/,
    minVisibleWords: 60,
  },
  {
    label: "chain detail",
    pattern: /^\/chains\/[^/]+\/$/,
    minVisibleWords: 35,
  },
  {
    label: "failure scenario dossier",
    pattern: /^\/learn\/scenarios\/[^/]+\/$/,
    minVisibleWords: 300,
  },
  {
    label: "FreezeWatch coin sub-hub",
    pattern: /^\/freezewatch\/[^/]+\/$/,
    minVisibleWords: 200,
  },
  {
    label: "freeze-free stablecoins hub",
    pattern: /^\/stablecoins\/freeze-free\/$/,
    minVisibleWords: 200,
  },
];

const LOADING_SHELL_PATTERN = /\b(?:loading|placeholder|skeleton|fetching|pending)\b/gi;
const MAX_LOADING_WORD_RATIO = 0.15;
const MAX_LOADING_WORD_COUNT = 4;

export function routeFromFile(filePath, outDir) {
  const relDir = path.relative(outDir, path.dirname(filePath)).replace(/\\/g, "/");
  if (!relDir) return "/";
  return `/${relDir}/`;
}

/** The `<link rel="alternate" type="text/markdown">` destination, as a site path. */
function getMarkdownAlternatePath(html) {
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(tag);
    if (attrs.get("rel")?.toLowerCase() !== "alternate" || attrs.get("type")?.toLowerCase() !== "text/markdown") continue;
    const href = attrs.get("href") ?? "";
    try {
      const url = new URL(href, PHAROS_ORIGIN);
      return url.origin === PHAROS_ORIGIN ? url.pathname : href;
    } catch {
      return href;
    }
  }
  return null;
}

function extractAttr(html, regex) {
  const match = html.match(regex);
  return match?.[1] ?? "";
}

function hasFatalCsrBailoutMarker(html) {
  return BAILOUT_PATTERN.test(html.replace(EMPTY_BAILOUT_TEMPLATE_PATTERN, ""));
}

function analyzeStaticRichness(record) {
  return record.richness ?? { words: 0, loadingWords: 0, loadingWordRatio: 0 };
}

function selectRichnessRecords(pageRecords, check) {
  return pageRecords
    .filter((record) => check.pattern.test(record.route) && isIndexable(record.robotsTags))
    .sort((a, b) => a.route.localeCompare(b.route));
}

/**
 * Parse only the heading fragment, keeping jsdom out of the page-record workers.
 * @param {ReturnType<typeof readSeoPageRecord>} page
 */
export function withHeadingKey({ h1Html, ...record }) {
  const text = JSDOM.fragment(h1Html).querySelector("h1")?.textContent ?? "";
  // textContent already decoded character references. Do not decode them a second time.
  return { ...record, h1Key: text.toLowerCase().replace(/[^a-z0-9]+/g, "") };
}

export function buildSeoPageRecord(filePath, outDir, structuredDataRouteMatrix = STRUCTURED_DATA_ROUTE_MATRIX) {
  return withHeadingKey(readSeoPageRecord(filePath, outDir, structuredDataRouteMatrix));
}

// Keep the full crawl graph authoritative. A second graph approximates the
// links usable before interaction at mobile widths, including visible summaries.
function collectLinks(tags) {
  const hrefs = [], mobileHrefs = [];
  const stack = [];
  for (const { name, closing, selfClosing, attrs } of tags) {
    if (closing) {
      stack.pop();
      continue;
    }
    const parent = stack.at(-1);
    const summary = parent?.closed && !parent.summary && name === "summary";
    if (summary) parent.summary = true;
    const hidden = parent?.hidden || (parent?.closed && !summary) || attrs.has("inert") || isHiddenElement(attrs);
    if (name === "a" && attrs.get("href")) {
      hrefs.push(attrs.get("href"));
      if (!hidden) mobileHrefs.push(attrs.get("href"));
    }
    if (!selfClosing && !VOID_ELEMENT_NAMES.has(name)) {
      stack.push({ hidden, closed: name === "details" && !attrs.has("open"), summary: false });
    }
  }
  return { hrefs, mobileHrefs };
}

export function readSeoPageRecord(filePath, outDir, structuredDataRouteMatrix) {
  const html = fs.readFileSync(filePath, "utf8");
  const robotsTags = [
    ...getMetaContents(html, "name", "robots"),
    ...getMetaContents(html, "name", "googlebot"),
  ];
  const route = routeFromFile(filePath, outDir);
  const retired = isRetiredInternalRoute(route);
  const indexable = !retired && isIndexable(robotsTags);
  const structuredData = [];
  const structuredDataNodes = [];
  const structuredDataErrors = [];
  const structuredDataSiteDataUrlGroups = [];

  extractJsonLdBlocks(html).forEach((block, index) => {
    let parsed;
    try {
      parsed = JSON.parse(block.trim());
    } catch (error) {
      structuredDataErrors.push(`invalid JSON-LD block #${index + 1}: ${error.message}`);
      return;
    }
    structuredData.push(parsed);
    structuredDataNodes.push(...collectStructuredDataNodes(parsed));
    if (indexable) {
      structuredDataSiteDataUrlGroups.push(findStructuredDataSiteDataUrls(parsed));
    }
  });

  const richnessCheck = RICHNESS_CHECKS.find((check) => check.pattern.test(route));
  const visibleFaqRequired = structuredDataRouteMatrix.some(
    (expectation) =>
      expectation.requireVisibleFaq
      && (expectation.route === route || expectation.pattern?.test(route)),
  );
  const visibleText = richnessCheck || visibleFaqRequired ? extractVisibleText(html) : "";
  const words = richnessCheck ? wordCount(visibleText) : 0;
  const loadingWords = richnessCheck ? (visibleText.match(LOADING_SHELL_PATTERN)?.length ?? 0) : 0;
  const ogImageTag = [...html.matchAll(/<meta\b[^>]*>/gi)]
    .find((match) => parseAttributes(match[0]).get("property")?.toLowerCase() === "og:image");
  const elementMarkup = stripNonElementMarkup(html);
  const tags = collectElementTags(elementMarkup);
  const h1Html = /<h1(?=[\s>])[\s\S]*?<\/h1\s*>/i.exec(elementMarkup)?.[0] ?? "";

  return {
    filePath,
    route,
    title: decodeHtml(extractAttr(html, /<title>([^<]*)<\/title>/i)),
    description: getMetaContents(html, "name", "description")[0] ?? "",
    canonical: getCanonical(html),
    markdownAlternate: getMarkdownAlternatePath(html),
    ogTitle: getMetaContents(html, "property", "og:title")[0] ?? "",
    ogDescription: getMetaContents(html, "property", "og:description")[0] ?? "",
    ogType: getMetaContents(html, "property", "og:type")[0] ?? "",
    ogSiteName: getMetaContents(html, "property", "og:site_name")[0] ?? "",
    ogImage: getMetaContents(html, "property", "og:image")[0] ?? "",
    ogImageByteOffset: ogImageTag ? Buffer.byteLength(html.slice(0, ogImageTag.index)) : null,
    htmlBytes: Buffer.byteLength(html),
    twitterCard: getMetaContents(html, "name", "twitter:card")[0] ?? "",
    twitterImage: getMetaContents(html, "name", "twitter:image")[0] ?? "",
    robotsTags,
    retired,
    indexable,
    googleBotTags: getMetaContents(html, "name", "googlebot"),
    h1Count: (html.match(/<h1\b/gi) ?? []).length,
    // A sliced string can retain the entire page until the worker posts its batch.
    h1Html: Buffer.from(h1Html).toString(),
    docRelatedRoute: extractAttr(html, /data-doc-related-route="([^"]+)"/i) || null,
    visibleMainH1Count: VISIBLE_MAIN_H1_ROUTE_PATTERN.test(route) ? countVisibleMainTags(html, "h1") : null,
    hasFatalCsrBailout: hasFatalCsrBailoutMarker(html),
    ...collectLinks(tags),
    // Public dataset mirrors resolve to these API reference anchors.
    datasetAnchorIds: route === "/api/reference/" ? tags
      .map((tag) => tag.attrs.get("id")).filter((id) => id?.startsWith("dataset-")) : [],
    structuredData,
    structuredDataNodes,
    structuredDataErrors,
    structuredDataSiteDataUrlGroups,
    normalizedVisibleText: visibleFaqRequired ? normalizeTextForSearch(visibleText) : "",
    richness: richnessCheck
      ? {
          words,
          loadingWords,
          loadingWordRatio: words > 0 ? loadingWords / words : 0,
        }
      : null,
    staticPreviewErrors: STATIC_PREVIEW_ROUTES.has(route) ? collectStaticPreviewErrors(route, html) : [],
    profileRenderErrors: STABLECOIN_PROFILE_ROUTE_PATTERN.test(route)
      ? collectStablecoinProfileRenderErrors(route, html, filePath, tags)
      : [],
    snippetTextErrors: indexable ? collectSnippetTextErrors(route, html) : [],
  };
}

export function validateRichness(pageRecords, errors) {
  for (const check of RICHNESS_CHECKS) {
    for (const record of selectRichnessRecords(pageRecords, check)) {
      const richness = analyzeStaticRichness(record);
      if (richness.words < check.minVisibleWords) {
        errors.push(
          `${record.route}: ${check.label} static HTML visible text is too thin (${richness.words} words, expected at least ${check.minVisibleWords})`,
        );
      }
      if (richness.loadingWords > MAX_LOADING_WORD_COUNT && richness.loadingWordRatio > MAX_LOADING_WORD_RATIO) {
        errors.push(
          `${record.route}: ${check.label} static HTML is dominated by loading shell text (${richness.loadingWords}/${richness.words} loading words)`,
        );
      }
    }
  }
}
