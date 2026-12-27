import {
  countVisibleMainTags,
  extractVisibleText,
  isHiddenElement,
  parseAttributes,
  wordCount,
} from "../seo-html-parse.mjs";
import {
  VOID_ELEMENT_NAMES,
  collectElementTags,
  elementOuterHtml,
  getAnchorHrefs,
  stripNonElementMarkup,
} from "./markup.mjs";
import { NON_USD_HUB_ROUTES } from "./routes.mjs";

function findVisiblePreview(main, name, attribute, value) {
  const tags = collectElementTags(main);
  let hiddenDepth = 0;
  for (const [index, tag] of tags.entries()) {
    if (tag.closing) {
      if (hiddenDepth > 0) hiddenDepth -= 1;
    } else if (!tag.selfClosing && !VOID_ELEMENT_NAMES.has(tag.name)) {
      if (hiddenDepth === 0 && !isHiddenElement(tag.attrs)) {
        if (tag.name === name && tag.attrs.get(attribute) === value) return elementOuterHtml(main, tags, index);
      } else {
        hiddenDepth += 1;
      }
    }
  }
  return "";
}

export function collectStaticPreviewErrors(route, html) {
  const main = /<main\b[^>]*>[\s\S]*?<\/main>/i.exec(stripNonElementMarkup(html))?.[0] ?? "";
  if (route === "/alt-pegs/" || route === "/dependency-map/") {
    const altPegs = route === "/alt-pegs/";
    const preview = findVisiblePreview(main, "section", "aria-labelledby",
      altPegs ? "alt-peg-regions-heading" : "dependency-upstream-summary-heading");
    const minimumWords = altPegs ? 100 : 60;
    const links = new Set(getAnchorHrefs(preview));
    const hasLinks = altPegs
      ? NON_USD_HUB_ROUTES.every((href) => links.has(href))
      : [...links].filter((href) => href.startsWith("/stablecoin/")).length >= 8;
    return wordCount(extractVisibleText(preview)) < minimumWords || !hasLinks
      ? [`${route}: static preview needs at least ${minimumWords} visible words and its expected profile or peg links`] : [];
  }

  const home = route === "/";
  const preview = home
    ? findVisiblePreview(main, "div", "data-testid", "homepage-overview-static")
    : findVisiblePreview(main, "table", "aria-labelledby", "peg-at-a-glance");
  const body = /<tbody\b[^>]*>[\s\S]*?<\/tbody>/i.exec(preview)?.[0] ?? "";
  const rows = countVisibleMainTags(`<main>${body}</main>`, "tr");
  const linkedProfiles = new Set(getAnchorHrefs(body).filter((href) => href.startsWith("/stablecoin/"))).size;
  if (home) {
    return rows === 20 && linkedProfiles === 20 ? [] : ["/: static B3 overview needs 20 linked data rows"];
  }
  const errors = [];
  if (wordCount(extractVisibleText(main)) < 150) errors.push(`${route}: active peg hub needs at least 150 visible words`);
  if (rows === 0 || linkedProfiles === 0) errors.push(`${route}: static peg at-a-glance table needs linked data rows`);
  return errors;
}

const SNIPPET_LOADING_PATTERN = /\b(?:(?:PSI|Deviation|Active depegs|Loading(?: research dossier)?)\s*(?:…|&hellip;|\.{3})|Loading (?:cohort|research dossier)|Updated\s*—)/i;
// Unprefixed hidden classes are hidden at mobile widths. The existing text
// extractor also drops invisible content such as React's streamed scripts.
const MOBILE_FINANCIAL_SNIPPET_TEXT = new Map([
  ["/", /\bPharos Watch provides independent stablecoin analytics, safety scores, and risk ratings for [\d,]+ active stablecoins\b/i],
  ["/stablecoin/usdt-tether/", /\bUSDT \(Tether\) is [^.]{1,120}\bbacked by short-term U\.S\. Treasuries\b[^.!?]*\./i],
  ["/stablecoin/usdc-circle/", /\bUSDC is [^.]{1,120}\bbacked by U\.S\. Treasuries\b[^.!?]*\./i],
]);

export function collectSnippetTextErrors(route, html) {
  const main = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i)?.[0] ?? "";
  const eligibleMain = main.replace(
    /<(?:div|span|section)(?=[\s>])[^>]*>/gi,
    (tag) => parseAttributes(tag).has("data-nosnippet") ? tag.replace(/>$/, " hidden>") : tag,
  );
  const errors = [];
  const visibleEligible = extractVisibleText(eligibleMain);
  const loading = visibleEligible.match(SNIPPET_LOADING_PATTERN)?.[0];
  if (loading) errors.push(`${route}: snippet-eligible <main> contains loading text ("${loading}")`);
  if (/^\/compare\/[^/]+\/$/.test(route) && /\bno honest static answer\b/i.test(visibleEligible)) {
    errors.push(`${route}: compare page contains retired "no honest static answer" boilerplate`);
  }
  const financialText = MOBILE_FINANCIAL_SNIPPET_TEXT.get(route);
  if (financialText && !financialText.test(extractVisibleText(eligibleMain, { initiallyVisible: true }))) {
    errors.push(`${route}: mobile snippet-eligible <main> is missing the financial text`);
  }
  return errors;
}
