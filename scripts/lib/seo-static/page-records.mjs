import fs from "node:fs";
import path from "node:path";
import {
  collectStructuredDataNodes,
  countVisibleMainTags,
  decodeHtml,
  extractJsonLdBlocks,
  extractVisibleText,
  isHiddenElement,
  normalizeTextForSearch,
  parseAttributes,
  wordCount,
} from "../seo-html-parse.mjs";
import { collectElementTags, stripNonElementMarkup, VOID_ELEMENT_NAMES } from "./markup.mjs";
import { collectSnippetTextErrors, collectStaticPreviewErrors } from "./previews.mjs";
import {
  LOADING_DOSSIER_TEXT,
  STABLECOIN_PROFILE_ROUTE_PATTERN,
  collectStablecoinProfileRenderErrors,
  inspectFailureScenarioModule,
} from "./profiles.mjs";
import { isIndexable } from "./robots.mjs";
import { PHAROS_ORIGIN, STATIC_PREVIEW_ROUTES, isRetiredInternalRoute } from "./routes.mjs";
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

// Scan once. Preserve duplicate robots directives, the first nonempty value per
// name/property, and the byte position in the original UTF-8 HTML.
function pageMetadata(html) {
  const names = new Map(), properties = new Map();
  let canonical, markdownAlternate = null, ogImageByteOffset = null;
  const pattern = /<!--[\s\S]*?-->|<(script|style|template)\b[\s\S]*?<\/\1\s*>|<(meta|link)\b[^>]*>/gi;
  for (const { 0: tag, 2: kind, index } of html.matchAll(pattern)) {
    if (!kind) continue;
    const attrs = parseAttributes(tag);
    if (kind.toLowerCase() === "link") {
      const rel = attrs.get("rel")?.toLowerCase();
      const href = attrs.get("href") ?? "";
      if (rel?.split(/\s+/).includes("canonical")) canonical ??= href;
      if (markdownAlternate === null && rel === "alternate" && attrs.get("type")?.toLowerCase() === "text/markdown") {
        try {
          const url = new URL(href, PHAROS_ORIGIN);
          markdownAlternate = url.origin === PHAROS_ORIGIN ? url.pathname : href;
        } catch {
          markdownAlternate = href;
        }
      }
      continue;
    }
    const content = attrs.get("content");
    const property = attrs.get("property")?.toLowerCase();
    if (!content?.trim()) continue;
    if (property === "og:image") ogImageByteOffset ??= Buffer.byteLength(html.slice(0, index));
    for (const [key, target] of [[attrs.get("name")?.toLowerCase(), names], [property, properties]]) {
      if (!key) continue;
      if (!target.has(key)) target.set(key, []);
      target.get(key).push(content);
    }
  }
  const googleBotTags = names.get("googlebot") ?? [];
  return {
    canonical: canonical ?? "", markdownAlternate, ogImageByteOffset, googleBotTags,
    robotsTags: [...names.get("robots") ?? [], ...googleBotTags],
    description: names.get("description")?.[0] ?? "",
    twitterCard: names.get("twitter:card")?.[0] ?? "",
    twitterImage: names.get("twitter:image")?.[0] ?? "",
    ogTitle: properties.get("og:title")?.[0] ?? "",
    ogDescription: properties.get("og:description")?.[0] ?? "",
    ogType: properties.get("og:type")?.[0] ?? "",
    ogSiteName: properties.get("og:site_name")?.[0] ?? "",
    ogImage: properties.get("og:image")?.[0] ?? "",
  };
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

const HEADING_NAMED_ENTITIES = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"],
  ["nbsp", "\u00a0"], ["ensp", "\u2002"], ["emsp", "\u2003"], ["thinsp", "\u2009"],
  ["shy", "\u00ad"], ["zwnj", "\u200c"], ["zwj", "\u200d"],
  ["ndash", "\u2013"], ["mdash", "\u2014"], ["lsquo", "\u2018"], ["rsquo", "\u2019"],
  ["ldquo", "\u201c"], ["rdquo", "\u201d"], ["sbquo", "\u201a"], ["bdquo", "\u201e"],
  ["laquo", "\u00ab"], ["raquo", "\u00bb"], ["lsaquo", "\u2039"], ["rsaquo", "\u203a"],
  ["middot", "\u00b7"], ["bull", "\u2022"], ["hellip", "\u2026"], ["copy", "\u00a9"],
  ["reg", "\u00ae"], ["trade", "\u2122"], ["times", "\u00d7"], ["minus", "\u2212"],
  ["plusmn", "\u00b1"], ["deg", "\u00b0"], ["sect", "\u00a7"], ["euro", "\u20ac"],
  ["pound", "\u00a3"], ["yen", "\u00a5"], ["cent", "\u00a2"], ["rarr", "\u2192"],
  ["larr", "\u2190"], ["prime", "\u2032"], ["frasl", "\u2044"],
]);

function decodeHeadingEntitiesOnce(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi, (entity, dec, hex, named) => {
    if (dec) {
      const codePoint = Number(dec);
      return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
    }
    if (hex) {
      const codePoint = Number.parseInt(hex, 16);
      return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
    }
    return HEADING_NAMED_ENTITIES.get(named.toLowerCase()) ?? entity;
  });
}

function extractFirstHeadingText(h1Html) {
  if (!h1Html) return "";
  const withoutComments = h1Html.replace(/<!--[\s\S]*?-->/g, "");
  const tags = collectElementTags(withoutComments);
  const openIndex = tags.findIndex((tag) => !tag.closing && tag.name === "h1");
  if (openIndex === -1) return "";

  const openTag = tags[openIndex];
  const parts = [];
  let cursor = openTag.end;
  for (let index = openIndex + 1; index < tags.length; index += 1) {
    const tag = tags[index];
    if (tag.start > cursor) parts.push(withoutComments.slice(cursor, tag.start));
    cursor = tag.end;
    if (tag.closing && tag.name === "h1") {
      return decodeHeadingEntitiesOnce(parts.join(""));
    }
  }
  if (cursor < withoutComments.length) parts.push(withoutComments.slice(cursor));
  return decodeHeadingEntitiesOnce(parts.join(""));
}

/**
 * Pure heading-text extraction (no jsdom) with single-pass character-reference
 * decoding matching DOM `textContent`.
 * @param {ReturnType<typeof readSeoPageRecord>} page
 */
export function withHeadingKey({ h1Html, ...record }) {
  const text = extractFirstHeadingText(h1Html);
  // Character references were decoded once above; do not decode them a second time.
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
  const metadata = pageMetadata(html);
  const route = routeFromFile(filePath, outDir);
  const retired = isRetiredInternalRoute(route);
  const indexable = !retired && isIndexable(metadata.robotsTags);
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
  const elementMarkup = stripNonElementMarkup(html);
  const tags = collectElementTags(elementMarkup);
  const h1Html = /<h1(?=[\s>])[\s\S]*?<\/h1\s*>/i.exec(elementMarkup)?.[0] ?? "";

  return {
    filePath,
    route,
    title: decodeHtml(extractAttr(html, /<title>([^<]*)<\/title>/i)),
    ...metadata,
    htmlBytes: Buffer.byteLength(html),
    retired,
    indexable,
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
    failureScenarioModule: STABLECOIN_PROFILE_ROUTE_PATTERN.test(route)
      ? inspectFailureScenarioModule(tags, { isLoadingShell: html.includes(LOADING_DOSSIER_TEXT) })
      : null,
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
