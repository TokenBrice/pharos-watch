import fs from "node:fs";
import path from "node:path";
import { STABLECOIN_DETAIL_HISTORY_PILOT_IDS } from "../../../src/lib/presentation-pilots.mjs";
import { countVisibleMainTags, extractVisibleText, nodeHasSchemaType } from "../seo-html-parse.mjs";
import { readCheckedInCoin } from "./inputs.mjs";
import { collectElementTags, extractMarkupText, stripEmbeddedScripts, stripNonElementMarkup } from "./markup.mjs";
import { PHAROS_ORIGIN } from "./routes.mjs";

export const FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN = /^\/learn\/scenarios\/([^/]+)\/$/;

/**
 * An indexable dossier and its profile's `#how-it-breaks` section (which keeps
 * the approved thesis, stages and figures) link each other, the dossier's
 * Article is about the profile's `#stablecoin` node, and the hub links every
 * indexable dossier.
 */
export function validateFailureScenarioDossiers(pageRecords, errors) {
  const byRoute = new Map(pageRecords.map((record) => [record.route, record]));
  const hub = byRoute.get("/learn/scenarios/");
  for (const record of pageRecords) {
    const coinId = FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN.exec(record.route)?.[1];
    if (!coinId || !record.indexable) continue;
    const profile = `/stablecoin/${coinId}/`;
    if (byRoute.has(profile) && !byRoute.get(profile).hrefs.includes(record.route)) {
      errors.push(`${profile}: How it breaks does not link its dossier ${record.route}`);
    }
    if (!record.hrefs.some((href) => href === `${profile}#how-it-breaks` || href === `${PHAROS_ORIGIN}${profile}#how-it-breaks`)) {
      errors.push(`${record.route}: failure scenario dossier does not link back to ${profile}#how-it-breaks`);
    }
    const about = `${PHAROS_ORIGIN}${profile}#stablecoin`;
    if (!record.structuredDataNodes.some((node) => nodeHasSchemaType(node, "Article") && node.about?.["@id"] === about)) {
      errors.push(`${record.route}: failure scenario Article is not about ${about}`);
    }
    if (hub && !hub.hrefs.includes(record.route)) {
      errors.push(`/learn/scenarios/: hub does not link indexable dossier ${record.route}`);
    }
  }
}

export const STABLECOIN_PROFILE_ROUTE_PATTERN = /^\/stablecoin\/[^/]+\/$/;
// An unresolved AI-summary claim rendered as "N/A" ("USDT carries a N/A overall grade").
const UNRESOLVED_GRADE_CLAIM_PATTERN = /\bN\/A (?:overall grade|report card)\b/;
const UNRESOLVED_MARKDOWN_CLAIM_PATTERN = /\b(?:N\/A (?:overall grade|report card|grade)\b|N\/A\s*\/\s*100\b|(?:grade|score) (?:of )?N\/A\b)/i;
const UNRESOLVED_OVERVIEW_CLAIM_PATTERN = /\bN\/A\b|\{\{[^{}\r\n]*\}\}/i;

const LOADING_DOSSIER_TEXT = "Loading research dossier";
// The server-rendered static profile (StablecoinDetailSeoContent), outside the dossier's Suspense boundary.
const STATIC_PROFILE_MARKER = 'id="stablecoin-static-profile-title"';
const HISTORY_PREVIEW_CAPTION_PATTERN = /Latest [\d,]+ of [\d,]+ archived incidents · as of \d{4}-\d{2}-\d{2} UTC\. Recorded history; coverage may be incomplete\./;
const STABLECOIN_CATALOG_PATH = path.resolve("shared/data/stablecoins/coins.generated.json");
let navTokenProfileIdsCache;

/** NAV profiles never get a Depeg preview; the catalog is the authority. */
function getNavTokenProfileIds() {
  if (navTokenProfileIdsCache) return navTokenProfileIdsCache;
  navTokenProfileIdsCache = new Set();
  try {
    const catalog = JSON.parse(fs.readFileSync(STABLECOIN_CATALOG_PATH, "utf8"));
    for (const coin of Array.isArray(catalog) ? catalog : []) {
      if (coin?.flags?.navToken === true) navTokenProfileIdsCache.add(coin.id);
    }
  } catch {
    // A missing catalog only skips the NAV assertion; profile checks still run.
  }
  return navTokenProfileIdsCache;
}

function countHistoryPreviewRows(html) {
  const host = html.indexOf('data-testid="depeg-history-preview"');
  if (host < 0) return null;
  const tableStart = html.indexOf("<table", host);
  const tableEnd = tableStart < 0 ? -1 : html.indexOf("</table>", tableStart);
  if (tableStart < 0 || tableEnd < 0) return null;
  const table = html.slice(tableStart, tableEnd);
  const body = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(table);
  return body ? (body[1].match(/<tr\b/gi) ?? []).length : 0;
}

/**
 * C1 semantic sentinels. The payload must be real table text, not a matching
 * sentence inside an RSC string, and the inactive Depeg panel must carry the
 * same facts as the rest of the HTML. Profiles outside the pilot are untouched.
 */
function validateStablecoinProfileHistoryPreview(route, html, errors) {
  const profileId = route.slice("/stablecoin/".length, -1);
  const stripped = stripEmbeddedScripts(html);
  const hasHistoryShell = /data-history-tab=["']/.test(stripped);
  if (!hasHistoryShell) return;
  const previewCount = (stripped.match(/data-testid="depeg-history-preview"/g) ?? []).length;
  const anchorCount = (stripped.match(/id=["']depeg-history["']/g) ?? []).length;
  const isPilot = STABLECOIN_DETAIL_HISTORY_PILOT_IDS.has(profileId);
  const isNav = getNavTokenProfileIds().has(profileId);

  if (isNav) {
    if (previewCount > 0) errors.push(`${route}: NAV profile renders a depeg history preview`);
    if (anchorCount > 0) errors.push(`${route}: NAV profile renders a #depeg-history panel`);
    return;
  }
  if (!isPilot) return;
  if (anchorCount !== 1) {
    errors.push(`${route}: History preview must own exactly one #depeg-history (found ${anchorCount})`);
  }
  if (previewCount !== 1) {
    errors.push(`${route}: History preview must render exactly once (found ${previewCount})`);
    return;
  }
  if (!HISTORY_PREVIEW_CAPTION_PATTERN.test(extractMarkupText(stripped))) {
    errors.push(`${route}: History preview is missing its capture date or coverage caption`);
  }
  const rows = countHistoryPreviewRows(stripped);
  if (rows == null) {
    errors.push(`${route}: History preview table is not parseable`);
  } else if (rows === 0) {
    errors.push(`${route}: History preview renders no incident rows`);
  } else if (rows > 6) {
    errors.push(`${route}: History preview renders ${rows} incident rows (maximum 6)`);
  }
}

// Only synchronous dossier landmarks belong in the initial flush. Chart
// internals and later interactive chunks may still use streamed segments.
const CORE_PROFILE_IDS = new Set([
  "stablecoin-static-profile-title", "overview", "risk", "report-card", "info", "how-it-breaks",
  "reserves", "mechanism", "collateralization", "mint-authority", "bridging", "freeze-seizure", "failure-scenario", "oracle",
  "backing-evidence", "exit-evidence", "control-evidence", "contracts", "key-links",
]);

function checkStreamedProfile(route, tags, errors) {
  let depth = 0;
  for (const { name, attrs, closing, selfClosing } of tags) {
    if (closing) {
      if (depth && name === "div") depth--;
      continue;
    }
    const id = attrs.get("id");
    if (name === "div" && !selfClosing && (depth || (attrs.has("hidden") && id?.startsWith("S:")))) depth++;
    if (depth && (name === "h1" || CORE_PROFILE_IDS.has(id) || attrs.has("data-safety-grade-track")
      || attrs.get("href") === "/about/#editorial-ai-policy")) {
      errors.push(`${route}: core profile module ${id || name} is inside a hidden streamed segment`);
      return;
    }
  }
}

export function collectStablecoinProfileRenderErrors(route, html, filePath, tags) {
  const errors = [];
  checkStreamedProfile(route, tags ?? collectElementTags(stripNonElementMarkup(html)), errors);
  const unresolved = html.match(UNRESOLVED_GRADE_CLAIM_PATTERN);
  if (unresolved) errors.push(`${route}: profile HTML renders an unresolved claim ("${unresolved[0]}")`);
  const markdownPath = path.join(path.dirname(filePath), "index.md");
  if (fs.existsSync(markdownPath)) {
    const markdown = fs.readFileSync(markdownPath, "utf8");
    const overview = markdown.split(/^#{1,2} /m).find((section) => /^Overview[ \t]*\r?\n/.test(section));
    const unresolvedMarkdown = markdown.match(UNRESOLVED_MARKDOWN_CLAIM_PATTERN)
      ?? overview?.match(UNRESOLVED_OVERVIEW_CLAIM_PATTERN);
    if (unresolvedMarkdown) errors.push(`${route}: profile Markdown renders an unresolved claim ("${unresolvedMarkdown[0]}")`);
  }
  if (html.includes(LOADING_DOSSIER_TEXT) && !html.includes(STATIC_PROFILE_MARKER)) {
    errors.push(`${route}: profile HTML is a "${LOADING_DOSSIER_TEXT}" shell without the static profile`);
  }
  if (html.includes("/compare/?coins=")) {
    errors.push(`${route}: profile HTML links to a /compare/?coins= facet URL (use buildComparePrefillUrl)`);
  }
  validateStablecoinProfileHistoryPreview(route, html, errors);
  validateInactiveProfile(route, html, errors);
  return errors;
}

// Delisted and quarantined profiles have no dossier hero: the static profile's
// visible <h1> is their page title, and review bookkeeping stays off the page.
// The checked-in registry status decides which profiles are inactive; the
// banner marker must agree with it, so dropping the banner cannot skip a check.
const INACTIVE_PROFILE_MARKER = /\bdata-listing-state="(delisted|quarantined)"/;
const INACTIVE_LISTING_STATES = new Set(["delisted", "quarantined"]);

function validateInactiveProfile(route, html, errors) {
  const status = readCheckedInCoin(route.split("/")[2])?.status;
  const expected = INACTIVE_LISTING_STATES.has(status) ? status : null;
  const marked = html.match(INACTIVE_PROFILE_MARKER)?.[1] ?? null;
  if (!expected && !marked) return;
  if (expected !== marked) {
    errors.push(`${route}: inactive profile listing-state banner reads ${marked ?? "nothing"}, registry status is ${status ?? "unknown"}`);
  }
  const visibleH1Count = countVisibleMainTags(html, "h1");
  if (visibleH1Count !== 1) {
    errors.push(`${route}: inactive profile needs exactly one visible <h1> inside <main>, got ${visibleH1Count}`);
  }
  const mainText = extractVisibleText(html);
  const repeated = mainText.match(/(?<![\w$-])([\w$.-]{2,}) \(\1\)/);
  if (repeated) errors.push(`${route}: inactive profile repeats a name as its own symbol ("${repeated[0]}")`);
  const trackerRef = mainText.match(/#\d{3,}\b/);
  if (trackerRef) errors.push(`${route}: inactive profile shows an internal tracker reference (${trackerRef[0]})`);
}

/**
 * Profiles are indexed in their prerendered state, hidden streamed segments
 * included: no unresolved grade claim, and a loading dossier never stands
 * alone without the static profile. The one-h1 rule covers profiles above.
 */

export function validateStablecoinProfileRender(pageRecords, errors) {
  for (const record of pageRecords) {
    if (!STABLECOIN_PROFILE_ROUTE_PATTERN.test(record.route)) continue;
    if (Array.isArray(record.profileRenderErrors)) {
      errors.push(...record.profileRenderErrors);
      continue;
    }
    if (!record.filePath || !fs.existsSync(record.filePath)) continue;
    const html = fs.readFileSync(record.filePath, "utf8");
    errors.push(...collectStablecoinProfileRenderErrors(record.route, html, record.filePath));
  }
}
