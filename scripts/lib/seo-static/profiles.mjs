import fs from "node:fs";
import path from "node:path";
import { parse } from "parse5";
import { STABLECOIN_DETAIL_HISTORY_PILOT_IDS } from "../../../src/lib/presentation-pilots.mjs";
import { countVisibleMainTags, extractVisibleText, nodeHasSchemaType } from "../seo-html-parse.mjs";
import { readCheckedInCoin } from "./inputs.mjs";
import { collectElementTags, stripNonElementMarkup, VOID_ELEMENT_NAMES } from "./markup.mjs";
import { PHAROS_ORIGIN } from "./routes.mjs";

export const FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN = /^\/learn\/scenarios\/([^/]+)\/$/;
export const LOADING_DOSSIER_TEXT = "Loading research dossier";

export const CORE_FLAGSHIP_FAILURE_SCENARIO_IDS = new Set([
  "usdt-tether",
  "usdc-circle",
  "usde-ethena",
]);

/**
 * Inspect whether the initial static profile flush renders `#how-it-breaks`
 * and `#failure-scenario` (outside any hidden streamed segment) with both a
 * `RouteMap` (`[data-route-layout]`) and `Key figures` (`[aria-label="Key figures"]`).
 */
export function inspectFailureScenarioModule(tags, { isLoadingShell = false } = {}) {
  let streamDepth = 0;
  let scenarioDepth = 0;
  let hasHowItBreaks = false;
  let hasSection = false;
  let hasRouteLayout = false;
  let hasKeyFigures = false;
  for (const { name, attrs, closing, selfClosing } of tags) {
    if (closing) {
      if (streamDepth && name === "div") streamDepth--;
      if (scenarioDepth) scenarioDepth--;
      continue;
    }
    const id = attrs.get("id");
    if (name === "div" && !selfClosing && (streamDepth || (attrs.has("hidden") && id?.startsWith("S:")))) {
      streamDepth++;
      continue;
    }
    if (streamDepth) continue;
    if (id === "how-it-breaks") hasHowItBreaks = true;
    if (scenarioDepth === 0) {
      if (id === "failure-scenario") {
        hasSection = true;
        if (!selfClosing && !VOID_ELEMENT_NAMES.has(name)) scenarioDepth = 1;
      }
    } else {
      if (attrs.has("data-route-layout")) hasRouteLayout = true;
      if (attrs.get("aria-label") === "Key figures") hasKeyFigures = true;
      if (!selfClosing && !VOID_ELEMENT_NAMES.has(name)) scenarioDepth++;
    }
  }
  return { hasHowItBreaks, hasSection, hasRouteLayout, hasKeyFigures, isLoadingShell: Boolean(isLoadingShell) };
}

function pushFailureScenarioModuleErrors(route, moduleState, errors, context) {
  // Degraded-data or unseeded static exports render DetailLoadingShell alongside
  // StablecoinDetailSeoContent (which only renders the #how-it-breaks link);
  // hydrated browser smoke still enforces #failure-scenario on both modes.
  if (!moduleState || moduleState.isLoadingShell) return;
  if (!moduleState.hasSection) {
    errors.push(`${route}: ${context} is missing the #failure-scenario module`);
    return;
  }
  if (!moduleState.hasRouteLayout) {
    errors.push(`${route}: #failure-scenario is missing [data-route-layout]`);
  }
  if (!moduleState.hasKeyFigures) {
    errors.push(`${route}: #failure-scenario is missing [aria-label="Key figures"]`);
  }
}

/**
 * An indexable dossier and its profile's `#how-it-breaks` section (which keeps
 * the approved thesis, stages and figures) link each other, the dossier's
 * Article is about the profile's `#stablecoin` node, the profile renders
 * `#failure-scenario` with `[data-route-layout]` and `[aria-label="Key figures"]`,
 * and the hub links every indexable dossier.
 */
export function validateFailureScenarioDossiers(pageRecords, errors) {
  const byRoute = new Map(pageRecords.map((record) => [record.route, record]));
  const hub = byRoute.get("/learn/scenarios/");
  const checkedProfiles = new Set();
  for (const record of pageRecords) {
    const coinId = FAILURE_SCENARIO_DOSSIER_ROUTE_PATTERN.exec(record.route)?.[1];
    if (!coinId || !record.indexable) continue;
    const profile = `/stablecoin/${coinId}/`;
    const profileRecord = byRoute.get(profile);
    if (profileRecord) {
      if (!profileRecord.hrefs.includes(record.route)) {
        errors.push(`${profile}: How it breaks does not link its dossier ${record.route}`);
      }
      // If `#how-it-breaks` was already present, `collectStablecoinProfileRenderErrors`
      // checked `#failure-scenario`; check here too when `#how-it-breaks` was dropped.
      if (profileRecord.failureScenarioModule && !profileRecord.failureScenarioModule.hasHowItBreaks) {
        pushFailureScenarioModuleErrors(profile, profileRecord.failureScenarioModule, errors, `profile for indexable dossier ${record.route}`);
      }
      checkedProfiles.add(profile);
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
  if (hub) {
    for (const coinId of CORE_FLAGSHIP_FAILURE_SCENARIO_IDS) {
      const profile = `/stablecoin/${coinId}/`;
      if (checkedProfiles.has(profile)) continue;
      const profileRecord = byRoute.get(profile);
      if (!profileRecord?.failureScenarioModule) continue;
      if (!profileRecord.failureScenarioModule.hasHowItBreaks) {
        pushFailureScenarioModuleErrors(profile, profileRecord.failureScenarioModule, errors, "core flagship profile");
      }
    }
  }
}

export const STABLECOIN_PROFILE_ROUTE_PATTERN = /^\/stablecoin\/[^/]+\/$/;
// An unresolved AI-summary claim rendered as "N/A" ("USDT carries a N/A overall grade").
const UNRESOLVED_GRADE_CLAIM_PATTERN = /\bN\/A (?:overall grade|report card)\b/;
const UNRESOLVED_MARKDOWN_CLAIM_PATTERN = /\b(?:N\/A (?:overall grade|report card|grade)\b|N\/A\s*\/\s*100\b|(?:grade|score) (?:of )?N\/A\b)/i;
const UNRESOLVED_OVERVIEW_CLAIM_PATTERN = /\bN\/A\b|\{\{[^{}\r\n]*\}\}/i;

// The server-rendered static profile (StablecoinDetailSeoContent), outside the dossier's Suspense boundary.
const STATIC_PROFILE_MARKER = 'id="stablecoin-static-profile-title"';
const HISTORY_PREVIEW_CAPTION_PATTERN = /Latest [\d,]+ of [\d,]+ archived incidents · as of \d{4}-\d{2}-\d{2} UTC\. Recorded history; coverage may be incomplete\./;

// parse5 keeps template contents in a separate fragment. Only walk the
// exported document tree, including inactive (hidden) History tabs.
function* descendants(node) {
  for (const child of node.childNodes ?? []) {
    if (child.tagName === "script" || child.tagName === "style") continue;
    yield child;
    yield* descendants(child);
  }
}

function historyPreviewTable(html) {
  const host = descendants(parse(html)).find((node) =>
    node.attrs?.some(({ name, value }) => name === "data-testid" && value === "depeg-history-preview"));
  if (!host) return null;
  const table = descendants(host).find((node) => node.tagName === "table");
  if (!table) return null;
  const caption = table.childNodes.find((node) => node.tagName === "caption");
  const text = caption ? Array.from(descendants(caption), (node) => node.value ?? "").join("") : "";
  const rows = table.childNodes.filter((node) => node.tagName === "tbody")
    .flatMap((body) => body.childNodes.filter((node) => node.tagName === "tr"));
  return { caption: text.replace(/\s+/g, " "), rows: rows.length };
}

/**
 * C1 semantic sentinels. The payload must be real table text, not a matching
 * sentence inside an RSC string, and the inactive Depeg panel must carry the
 * same facts as the rest of the HTML. Profiles outside the pilot are untouched.
 */
function validateStablecoinProfileHistoryPreview(route, html, tags, errors) {
  const profileId = route.slice("/stablecoin/".length, -1);
  const isPilot = STABLECOIN_DETAIL_HISTORY_PILOT_IDS.has(profileId);
  const isNav = readCheckedInCoin(profileId)?.navToken;
  if (!isPilot && !isNav) return;
  const previewCount = tags.filter(({ attrs }) => attrs.get("data-testid") === "depeg-history-preview").length;
  const anchorCount = tags.filter(({ attrs }) => attrs.get("id") === "depeg-history").length;
  if (isNav) {
    if (previewCount > 0) errors.push(`${route}: NAV profile renders a depeg history preview`);
    if (anchorCount > 0) errors.push(`${route}: NAV profile renders a #depeg-history panel`);
    return;
  }
  if (!tags.some(({ attrs }) => attrs.get("data-history-tab") === "depeg")) errors.push(`${route}: History preview is missing its History shell`);
  if (anchorCount !== 1) {
    errors.push(`${route}: History preview must own exactly one #depeg-history (found ${anchorCount})`);
  }
  if (previewCount !== 1) {
    errors.push(`${route}: History preview must render exactly once (found ${previewCount})`);
    return;
  }
  const preview = historyPreviewTable(html);
  if (!HISTORY_PREVIEW_CAPTION_PATTERN.test(preview?.caption ?? "")) {
    errors.push(`${route}: History preview is missing its capture date or coverage caption`);
  }
  const rows = preview?.rows;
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
export const CORE_PROFILE_IDS = new Set([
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
  const elements = tags ?? collectElementTags(stripNonElementMarkup(html));
  checkStreamedProfile(route, elements, errors);
  const isLoadingShell = html.includes(LOADING_DOSSIER_TEXT);
  const scenarioModule = inspectFailureScenarioModule(elements, { isLoadingShell });
  if (scenarioModule.hasHowItBreaks) {
    pushFailureScenarioModuleErrors(route, scenarioModule, errors, "#how-it-breaks");
  }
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
  validateStablecoinProfileHistoryPreview(route, html, elements, errors);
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
