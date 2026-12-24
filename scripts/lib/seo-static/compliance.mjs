import fs from "node:fs";
import path from "node:path";
import { COIN_DATA_DIR, buildStablecoinHref, readActiveStablecoinIds, readJsonFile } from "./inputs.mjs";
import {
  collectElementTags,
  elementOuterHtml,
  extractMarkupText,
  openingElementTags,
  stripNonElementMarkup,
} from "./markup.mjs";

const COMPLIANCE_DATA_DIR = path.resolve("shared/data/stablecoins/domains/compliance");

// B2 (moved to the regime hubs by PR-06b): `/compliance/` prerenders no
// workbench panel rows; `/compliance/mica/` and `/compliance/genius-act/` own
// the crawlable regime tables, visible without JS. Representative rows come
// from the checked-in compliance sources, not an inventory.
const COMPLIANCE_ROUTE = "/compliance/";
const COMPLIANCE_MICA_ROUTE = "/compliance/mica/";
const COMPLIANCE_GENIUS_ROUTE = "/compliance/genius-act/";
export const COMPLIANCE_ROUTES = new Set([COMPLIANCE_ROUTE, COMPLIANCE_MICA_ROUTE, COMPLIANCE_GENIUS_ROUTE]);
const COMPLIANCE_EXPANDED_MICA_STATUSES = new Set(["authorized", "pending", "transitional", "non-compliant"]);
/** GENIUS outcomes the hub lists compactly, outside its signal table. */
const COMPLIANCE_NEUTRAL_GENIUS_STATUSES = new Set(["no-public-authorization-found", "not-applicable"]);

/**
 * One MiCA row absent from the GENIUS signal table and one GENIUS row absent
 * from the MiCA in-scope table, derived from the checked-in compliance sources
 * and active registry so the cross-hub assertion never hard-codes coin ids.
 *
 * @returns {{ status: "ok", mica: { id: string, href: string } | null, genius: { id: string, href: string, reviewedAt: string | null } | null } | { status: "unavailable", reason: string }}
 */
export function buildCompliancePanelExpectation({
  complianceDir = COMPLIANCE_DATA_DIR,
  coinDataDir = COIN_DATA_DIR,
} = {}) {
  const unavailable = (reason) => ({ status: "unavailable", reason });
  const activeIds = readActiveStablecoinIds(coinDataDir);
  if (!activeIds) return unavailable("active-registry-unavailable");
  let fileNames;
  try {
    fileNames = fs.readdirSync(complianceDir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return unavailable("compliance-sources-missing");
  }

  let mica = null;
  let genius = null;
  for (const fileName of fileNames) {
    const entry = readJsonFile(path.join(complianceDir, fileName));
    if (!entry || typeof entry.id !== "string" || !activeIds.has(entry.id)) continue;
    const micaStatus = entry.mica?.status;
    const geniusStatus = entry.genius?.authorizationStatus;
    if (mica === null
      && COMPLIANCE_EXPANDED_MICA_STATUSES.has(micaStatus)
      && (geniusStatus === undefined || COMPLIANCE_NEUTRAL_GENIUS_STATUSES.has(geniusStatus))) {
      mica = { id: entry.id, href: buildStablecoinHref(entry.id) };
    }
    if (genius === null
      && geniusStatus === "issuer-announced-intent"
      && !COMPLIANCE_EXPANDED_MICA_STATUSES.has(micaStatus)) {
      genius = {
        id: entry.id,
        href: buildStablecoinHref(entry.id),
        reviewedAt: typeof entry.genius?.reviewedAt === "string" ? entry.genius.reviewedAt : null,
      };
    }
    if (mica !== null && genius !== null) break;
  }
  return { status: "ok", mica, genius };
}

function readComplianceRoute(pageRecords, route) {
  const record = pageRecords.find((entry) => entry.route === route && entry.filePath && fs.existsSync(entry.filePath));
  if (!record) return null;
  const html = stripNonElementMarkup(fs.readFileSync(record.filePath, "utf8"));
  return { route, html, tags: collectElementTags(html) };
}

/** The table's outer HTML, or an error when it is missing, repeated or inside a `hidden` element. */
function readComplianceHubTable(page, tableId, errors) {
  const matches = openingElementTags(page.tags, (tag) => tag.attrs.get("data-table-id") === tableId);
  if (matches.length !== 1) {
    errors.push(`${page.route}: expected exactly one ${tableId} table, found ${matches.length}`);
    return "";
  }
  const tableHtml = elementOuterHtml(page.html, page.tags, matches[0].index);
  const hiddenAncestor = openingElementTags(page.tags, (tag) => tag.attrs.has("hidden"))
    .some(({ index }) => elementOuterHtml(page.html, page.tags, index).includes(tableHtml));
  if (hiddenAncestor) errors.push(`${page.route}: ${tableId} sits inside a hidden element; rows must be visible without JavaScript`);
  if (!(tableHtml.match(/href="\/stablecoin\/[^"#]*\/"/g) ?? []).length) {
    errors.push(`${page.route}: ${tableId} renders no profile links`);
  }
  return tableHtml;
}

export function validateComplianceRegimePanels(pageRecords, errors, warnings, expectation) {
  const hub = readComplianceRoute(pageRecords, COMPLIANCE_ROUTE);
  if (hub) {
    if (/data-table-id="compliance-(?:overview|mica-authorization|genius-authorization|genius-watch)"/.test(hub.html)) {
      errors.push(`${COMPLIANCE_ROUTE}: prerenders workbench panel rows; the regime hubs own the static tables`);
    }
    for (const href of [COMPLIANCE_MICA_ROUTE, COMPLIANCE_GENIUS_ROUTE]) {
      if (!hub.html.includes(`href="${href}"`)) errors.push(`${COMPLIANCE_ROUTE}: missing a link to ${href}`);
    }
  }

  const micaPage = readComplianceRoute(pageRecords, COMPLIANCE_MICA_ROUTE);
  const micaHtml = micaPage ? readComplianceHubTable(micaPage, "compliance-mica-authorization", errors) : "";
  if (micaPage && micaHtml && !/href="https?:\/\//.test(micaHtml)) {
    errors.push(`${COMPLIANCE_MICA_ROUTE}: MiCA table carries no reviewed source destinations`);
  }

  const geniusPage = readComplianceRoute(pageRecords, COMPLIANCE_GENIUS_ROUTE);
  // The GENIUS hub omits its detail table when no row qualifies; it is required whenever a representative exists.
  const geniusTableRequired = expectation?.status !== "ok" || expectation.genius !== null
    || /data-table-id="compliance-genius-watch"/.test(geniusPage?.html ?? "");
  const geniusHtml = geniusPage && geniusTableRequired ? readComplianceHubTable(geniusPage, "compliance-genius-watch", errors) : "";
  if (geniusPage) {
    if (geniusHtml && !/Reviewed \d{4}-\d{2}-\d{2}/.test(extractMarkupText(geniusHtml))) {
      errors.push(`${COMPLIANCE_GENIUS_ROUTE}: GENIUS table carries no reviewed date for its rows`);
    }
    const watchMatches = openingElementTags(geniusPage.tags, (tag) => tag.attrs.get("id") === "implementation-watch");
    if (watchMatches.length !== 1) {
      errors.push(`${COMPLIANCE_GENIUS_ROUTE}: expected exactly one #implementation-watch section, found ${watchMatches.length}`);
    } else if (geniusHtml && !elementOuterHtml(geniusPage.html, geniusPage.tags, watchMatches[0].index).includes(geniusHtml)) {
      errors.push(`${COMPLIANCE_GENIUS_ROUTE}: the GENIUS table is outside #implementation-watch`);
    }
  }

  // The workbench links both hubs; a hub missing from the export is a lost crawl surface, not a skipped check.
  for (const [page, route] of [[micaPage, COMPLIANCE_MICA_ROUTE], [geniusPage, COMPLIANCE_GENIUS_ROUTE]]) {
    if (!page) errors.push(`${route}: compliance regime hub is missing from the export`);
  }
  if (!micaPage && !geniusPage) return;
  if (expectation?.status !== "ok") {
    warnings.push(`${COMPLIANCE_ROUTE}*: compliance hub representatives unavailable (${expectation?.reason ?? "not-provided"})`);
    return;
  }
  const { mica, genius } = expectation;
  if (mica && micaPage && !micaHtml.includes(`href="${mica.href}"`)) errors.push(`${COMPLIANCE_MICA_ROUTE}: MiCA row ${mica.href} is missing from the MiCA table`);
  if (mica && geniusHtml.includes(`href="${mica.href}"`)) errors.push(`${COMPLIANCE_GENIUS_ROUTE}: MiCA row ${mica.href} leaked into the GENIUS table`);
  if (genius && geniusPage && !geniusHtml.includes(`href="${genius.href}"`)) errors.push(`${COMPLIANCE_GENIUS_ROUTE}: GENIUS row ${genius.href} is missing from the GENIUS table`);
  if (genius && micaHtml.includes(`href="${genius.href}"`)) errors.push(`${COMPLIANCE_MICA_ROUTE}: GENIUS row ${genius.href} leaked into the MiCA table`);
  if (genius?.reviewedAt && geniusHtml && !extractMarkupText(geniusHtml).includes(`Reviewed ${genius.reviewedAt}`)) {
    errors.push(`${COMPLIANCE_GENIUS_ROUTE}: GENIUS row ${genius.href} does not carry its recorded review date ${genius.reviewedAt}`);
  }
}
