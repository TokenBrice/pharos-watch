#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendGscReportPreamble,
  appendGscReportSection,
  collectInputEntries,
  compareText,
  findHeader,
  formatGscUsage,
  parseCsv,
  parseCsvNumber,
  parsePositiveNumber,
  recordFromCsvRow,
  runAsyncDirect,
  runGscCli,
  uniqueHeaders,
  writeGscUnknownOption,
  writeGscUsage,
} from "../lib/gsc-report.mts";

// Site position curve fitted to Pharos's own Search Console data (Poisson grid
// fit, 2026-10-25 SEO plan OS1): expected CTR = min(0.6, A * position^-B).
// A flat target is 6-12x too high at positions 6-9, and industry curves sit
// 5-10x above what this SERP mix allows. `--target-ctr` overrides it flat.
const CTR_CURVE_A = 0.132;
const CTR_CURVE_B = 1.64;
const CTR_CURVE_CAP = 0.6;
const DEFAULT_BRAND_PATTERN = "pharos";
const DEFAULT_MIN_IMPRESSIONS = 100;
const DEFAULT_TOP_COUNT = 20;
const DEFAULT_SYNTHETIC_MIN_WORDS = 8;
// Branded rows this close to 1 on a page other than `/` are sitelinks under the home result: they keep their
// observed clicks/impressions but leave expected-CTR scoring, which would otherwise read them as copy gaps.
const BRAND_SITELINK_MAX_POSITION = 1.2;
// Non-US mobile deep-SERP spike rule (2026-11-26 incident: 307 -> 853 impressions, position 6.98 -> 38.08).
// The CTR guard is 1%, not 0.5%: shallow-ranking countries in the segment kept clicking (0.59% on Nov 26).
const SPIKE_TRAILING_DAYS = 14;
const SPIKE_MIN_HISTORY_DAYS = 7;
const SPIKE_IMPRESSION_RATIO = 2;
const DEEP_SERP_POSITION = 18;
const SPIKE_MAX_CTR = 0.01;
const SHALLOW_SPIKE_RATIO = 2.5;
const SHALLOW_SPIKE_MAX_CTR = 0.003;
const SHALLOW_SPIKE_POSITION = 10;
// Unmerged fetcher diagnostic: its URL variants would duplicate pages.csv totals.
const RAW_PAGES_FILE = "pages-raw.csv";
const BOT_OPERATOR_RULES = new Set(["search-operator", "quoted-string", "url-or-path", "address-or-long-token"]);
const SITE_ORIGIN = "https://pharos.watch";
const STABLECOIN_COINS_DIR = fileURLToPath(new URL("../../shared/data/stablecoins/coins/", import.meta.url));

const CLICK_HEADERS = ["Clicks"];
const IMPRESSION_HEADERS = ["Impressions"];
const CTR_HEADERS = ["CTR", "Click through rate", "Click-through rate"];
const POSITION_HEADERS = ["Position", "Average position", "Avg position"];
const PAGE_HEADERS = ["Page", "Pages", "Top pages", "Landing page", "Landing Page", "Page URL", "URL", "URLs"];
const QUERY_HEADERS = ["Query", "Queries", "Top queries", "Search query", "Search Query"];
const DATE_HEADERS = ["Date"];
const COUNTRY_HEADERS = ["Country"];
const DEVICE_HEADERS = ["Device"];
const DASHBOARD_PATHS = new Set([
  "/coverage/",
  "/liquidity/",
  "/safety-scores/",
  "/stability-index/",
  "/freezewatch/",
  "/flows/",
  "/timeline/",
  "/dependency-map/",
  "/yield/",
  "/funding/",
  "/alt-pegs/",
  "/cemetery/",
  "/compliance/",
  "/screener/",
]);

/** Returns the name of the rule marking a query as automated (operators, quotes, URLs, addresses, long text, tracker-prompt openers), else null. */
export function isSyntheticQuery(query, minWords = DEFAULT_SYNTHETIC_MIN_WORDS) {
  const q = String(query ?? "").trim();
  const words = q.split(/\s+/).filter(Boolean);
  if (/(?:^|\s)(?:-?site|inurl|intitle|filetype):/i.test(q) || / OR /.test(q)) return "search-operator";
  if (/"[^"]*"/.test(q)) return "quoted-string";
  if (/https?:\/\/|\.csv|\.json|\/api\//i.test(q)) return "url-or-path";
  if (/0x[0-9a-fA-F]{40}/.test(q) || words.some((word) => word.length >= 32)) return "address-or-long-token";
  if (words.length >= minWords) return "long-query";
  if (/^(?:evaluate |what risks should)/i.test(q)) return "prompt-style";
  return null;
}

/**
 * Splits a synthetic rule: query syntax only scrapers and rank trackers type (operators, quotes, URLs/paths,
 * addresses/long tokens) is `bot-operator`; long natural-language or prompt-style questions, the shape of LLM
 * search-grounding fan-out, are `ai-grounding`. Rule precedence in isSyntheticQuery decides mixed queries. Null for organic.
 */
export function syntheticClass(rule) {
  if (!rule) return null;
  return BOT_OPERATOR_RULES.has(rule) ? "bot-operator" : "ai-grounding";
}

/** Expected CTR at an average position on the site curve; null without a usable position. */
export function expectedCtr(position) {
  if (position === null || !Number.isFinite(position) || position <= 0) return null;
  return Math.min(CTR_CURVE_CAP, CTR_CURVE_A * position ** -CTR_CURVE_B);
}

/** Registry status by stablecoin id, read from the checked-in coin records. */
function loadStablecoinStatusById() {
  const statuses = new Map();
  for (const name of fs.readdirSync(STABLECOIN_COINS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const coin = JSON.parse(fs.readFileSync(path.join(STABLECOIN_COINS_DIR, name), "utf8"));
    if (typeof coin.id === "string") statuses.set(coin.id, coin.status ?? "active");
  }
  return statuses;
}

function stablecoinStatusBucket(status) {
  if (status === undefined) return "unlisted";
  if (status === "active" || status === "pre-launch" || status === "frozen") return status;
  return "inactive";
}

function parseBrandPattern(value) {
  try {
    return new RegExp(String(value), "i");
  } catch {
    throw new Error(`Invalid --brand-pattern regular expression: ${value}`);
  }
}

function findPerformanceTable(text) {
  const rows = parseCsv(text);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const headers = uniqueHeaders(rows[rowIndex] ?? []);
    const clicksHeader = findHeader(headers, CLICK_HEADERS);
    const impressionsHeader = findHeader(headers, IMPRESSION_HEADERS);
    const pageHeader = findHeader(headers, PAGE_HEADERS);
    const queryHeader = findHeader(headers, QUERY_HEADERS);
    if (!clicksHeader || !impressionsHeader || (!pageHeader && !queryHeader)) continue;

    return {
      headerRowIndex: rowIndex,
      headers,
      clicksHeader,
      impressionsHeader,
      ctrHeader: findHeader(headers, CTR_HEADERS),
      positionHeader: findHeader(headers, POSITION_HEADERS),
      pageHeader,
      queryHeader,
      records: rows.slice(rowIndex + 1).map((row) => recordFromCsvRow(headers, row)),
    };
  }
  return null;
}

function parseCount(value) {
  const parsed = parseCsvNumber(value);
  if (parsed === null) return null;
  return Math.max(0, Math.trunc(parsed));
}

function parseCtr(value) {
  const raw = String(value ?? "").trim();
  const parsed = parseCsvNumber(raw);
  if (parsed === null) return null;
  if (raw.includes("%") || parsed > 1) return parsed / 100;
  return parsed;
}

function parseTargetCtr(value) {
  const parsed = parseCtr(value);
  if (parsed === null || parsed <= 0 || parsed >= 1) {
    throw new Error(`Invalid target CTR: ${value}`);
  }
  return parsed;
}

function normalizeDimension(value) {
  return String(value ?? "").trim();
}

function normalizePageUrl(value) {
  const raw = normalizeDimension(value);
  if (!raw || /^total$/i.test(raw)) return null;
  try {
    const parsed = new URL(raw, SITE_ORIGIN);
    const pathname = parsed.pathname || "/";
    const queryKeys = [...new Set([...parsed.searchParams.keys()].filter(Boolean))].sort(compareText);
    return {
      path: pathname.endsWith("/") || pathname.includes(".") ? pathname : `${pathname}/`,
      url: parsed.origin === SITE_ORIGIN ? pathname : parsed.toString(),
      origin: parsed.origin,
      queryKeys,
      // Search Console lists in-page sitelinks (#context) as their own URL rows.
      fragment: parsed.hash.length > 1 ? parsed.hash : null,
    };
  } catch {
    return null;
  }
}

function pageFamilyForPath(pathname, stablecoinStatusById) {
  if (pathname === "/") return "home";
  if (pathname.startsWith("/stablecoin/")) {
    const id = pathname.split("/")[2] ?? "";
    return `stablecoin-detail:${stablecoinStatusBucket(stablecoinStatusById.get(id))}`;
  }
  if (pathname === "/stablecoins/") return "stablecoins-hub";
  if (/^\/stablecoins\/(backing|governance|infrastructure)\/[^/]+\/?$/.test(pathname)) {
    return "stablecoin-taxonomy-detail";
  }
  if (/^\/stablecoins\/(backing|governance|infrastructure)\/?$/.test(pathname)) return "stablecoin-taxonomy-hub";
  if (pathname.startsWith("/stablecoins/")) return "peg-taxonomy-detail";
  if (pathname === "/chains/") return "chains-hub";
  if (pathname.startsWith("/chains/")) return "chain-detail";
  if (pathname === "/compare/") return "compare-hub";
  if (pathname.startsWith("/compare/")) return "compare-detail";
  if (pathname.startsWith("/blog/")) return "blog";
  if (pathname.startsWith("/changelog/")) return "changelog";
  if (pathname.startsWith("/upcoming/")) return "upcoming";
  if (pathname.startsWith("/api/")) return "api";
  if (pathname.startsWith("/about/")) return "about";
  if (pathname === "/digest/") return "digest-hub";
  if (pathname.startsWith("/digest/")) return "digest-detail";
  if (pathname === "/docs/") return "docs-hub";
  if (pathname.startsWith("/docs/")) return "docs-detail";
  if (pathname === "/depeg/") return "depeg-hub";
  if (pathname.startsWith("/depeg/")) return "depeg-event";
  if (pathname === "/learn/case-studies/") return "case-studies-hub";
  if (pathname.startsWith("/learn/case-studies/")) return "case-study-detail";
  if (pathname === "/learn/mechanisms/") return "mechanisms-hub";
  if (pathname.startsWith("/learn/mechanisms/")) return "mechanism-detail";
  if (pathname === "/learn/glossary/") return "glossary-hub";
  if (pathname === "/learn/") return "learn-hub";
  if (pathname === "/methodology/") return "methodology-hub";
  if (pathname.startsWith("/methodology/")) return "methodology-detail";
  if (DASHBOARD_PATHS.has(pathname)) return "dashboard";
  if (pathname.startsWith("/admin/") || pathname.startsWith("/admin-api/")) return "non-indexable-or-retired";
  if (pathname.startsWith("/portfolio/") || pathname.startsWith("/blacklist/")) return "non-indexable-or-retired";
  return "static-hub";
}

function emptyAggregate() {
  return {
    clicks: 0,
    impressions: 0,
    positionWeighted: 0,
    positionImpressions: 0,
    rowCount: 0,
    // Observed branded-sitelink impressions removed from expectation scoring (never from observed totals).
    brandSitelinkImpressions: 0,
    brandImpressionsWithoutPageBreakdown: 0,
    // Expectation covers only rows with a usable position (or a flat override).
    expectedClicks: 0,
    expectationClicks: 0,
    expectationImpressions: 0,
  };
}

/** The row minus its branded-sitelink share for expectation scoring; null when nothing comparable remains. */
function scoredRemainder(row, discount) {
  const impressions = row.impressions - discount.impressions;
  const clicks = row.clicks - discount.clicks;
  // Sitelink rows exceeding the row total mean the grains disagree: leave the expectation unavailable, never clamp.
  if (impressions <= 0 || clicks < 0) return null;
  const position = row.position === null ? null : (row.position * row.impressions - discount.positionWeighted) / impressions;
  return { clicks, impressions, position };
}

function addMetrics(target, row, targetCtr, discount = null, hasPageBreakdown = true) {
  target.clicks += row.clicks;
  target.impressions += row.impressions;
  target.rowCount += 1;
  if (row.position !== null) {
    target.positionWeighted += row.position * row.impressions;
    target.positionImpressions += row.impressions;
  }
  if (!hasPageBreakdown) {
    target.brandImpressionsWithoutPageBreakdown += row.impressions;
    return;
  }
  if (discount) target.brandSitelinkImpressions += discount.impressions;
  const scored = discount ? scoredRemainder(row, discount) : row;
  if (!scored) return;
  const expected = targetCtr ?? expectedCtr(scored.position);
  if (expected !== null) {
    target.expectedClicks += expected * scored.impressions;
    target.expectationClicks += scored.clicks;
    target.expectationImpressions += scored.impressions;
  }
}

function sumAggregates(aggregates) {
  const total = emptyAggregate();
  for (const aggregate of aggregates) {
    for (const key of Object.keys(total)) total[key] += aggregate[key];
  }
  return total;
}

function finishAggregate(aggregate) {
  const ctr = aggregate.impressions > 0 ? aggregate.clicks / aggregate.impressions : 0;
  const averagePosition =
    aggregate.positionImpressions > 0 ? aggregate.positionWeighted / aggregate.positionImpressions : null;
  const hasExpectation = aggregate.expectationImpressions > 0;
  return {
    ...aggregate,
    ctr,
    averagePosition,
    expectedCtr: hasExpectation ? aggregate.expectedClicks / aggregate.expectationImpressions : null,
    actualToExpected:
      hasExpectation && aggregate.expectedClicks > 0 ? aggregate.expectationClicks / aggregate.expectedClicks : null,
    // Signed: positive means clicks below the curve, negative means above it.
    clickGap: hasExpectation ? Math.round(aggregate.expectedClicks - aggregate.expectationClicks) : null,
  };
}

function compareClickGap(left, right) {
  return (right.clickGap ?? Number.NEGATIVE_INFINITY) - (left.clickGap ?? Number.NEGATIVE_INFINITY);
}

function normalizeSourceLabel(value) {
  return String(value ?? "").replaceAll("\\", "/");
}

function captureKeyFor(entry, series = false) {
  // Standalone CSVs share their export directory; ZIP members retain their archive and directory.
  const containerExtension = path.extname(entry.containerPath).toLowerCase();
  const zip = containerExtension === ".zip";
  const file = zip ? entry.relativePath
    : containerExtension === ".csv" ? entry.containerPath : path.resolve(entry.containerPath, entry.relativePath);
  let directory = path.posix.dirname(normalizeSourceLabel(file));
  if (series) {
    if (path.posix.basename(directory) !== "series") return null;
    directory = path.posix.dirname(directory);
  }
  return zip ? `${entry.containerPath}:${directory}` : directory;
}

function parsePerformanceRows(entry, table) {
  const captureKey = captureKeyFor(entry);
  const grain = table.pageHeader ? (table.queryHeader ? "page-query" : "page") : "query";
  const rows = [];
  let skippedMetricRows = 0;
  for (const record of table.records) {
    const clicks = parseCount(record[table.clicksHeader]);
    const impressions = parseCount(record[table.impressionsHeader]);
    if (clicks === null || impressions === null) {
      const hasMetricText =
        String(record[table.clicksHeader] ?? "").trim() || String(record[table.impressionsHeader] ?? "").trim();
      if (hasMetricText) skippedMetricRows += 1;
      continue;
    }

    const page = table.pageHeader ? normalizePageUrl(record[table.pageHeader]) : null;
    const query = table.queryHeader ? normalizeDimension(record[table.queryHeader]) : "";
    if (!page && (!query || /^total$/i.test(query))) continue;

    rows.push({
      clicks,
      impressions,
      ctr: table.ctrHeader ? parseCtr(record[table.ctrHeader]) : null,
      position: table.positionHeader ? parseCsvNumber(record[table.positionHeader]) : null,
      page,
      query,
      sourceLabel: normalizeSourceLabel(entry.sourceLabel),
      captureKey,
      grain,
    });
  }
  return { rows, skippedMetricRows };
}

function aggregatePerformanceRows(rows, { targetCtr, minImpressions, topCount, brandPattern, syntheticMinWords, stablecoinStatusById }) {
  const siteAggregate = emptyAggregate();
  const pages = new Map();
  const queries = new Map();
  const families = new Map();
  const captures = new Set(rows.map((row) => row.captureKey));
  if (captures.size > 1) {
    throw new Error(`Ambiguous GSC performance captures: ${[...captures].join(", ")}. Analyze each export separately; date-window overlap is not proven.`);
  }
  // Sitelink rows (#fragment URLs) are folded into a per-page note, never summed into page totals.
  const sitelinks = new Map();
  for (const row of rows.filter((row) => row.page?.fragment)) {
    if (!sitelinks.has(row.page.path)) sitelinks.set(row.page.path, { impressions: 0, clicks: 0, fragments: new Set() });
    const note = sitelinks.get(row.page.path);
    note.impressions += row.impressions;
    note.clicks += row.clicks;
    note.fragments.add(row.page.fragment);
  }
  const pathRows = rows.filter((row) => !row.page?.fragment);
  const pageTotals = new Set();
  for (const row of pathRows.filter((row) => row.grain === "page" && row.page)) {
    if (pageTotals.has(row.page.path)) {
      throw new Error(`Ambiguous duplicate page totals for ${row.page.path}; retain one coherent export.`);
    }
    pageTotals.add(row.page.path);
  }

  // Branded page+query rows near position 1 off the home page are sitelinks; see BRAND_SITELINK_MAX_POSITION.
  const isBrandSitelink = (row) => row.grain === "page-query" && row.page.path !== "/" && brandPattern.test(row.query)
    && row.position !== null && row.position <= BRAND_SITELINK_MAX_POSITION;
  const sitelinkDiscount = (row) => ({ clicks: row.clicks, impressions: row.impressions, positionWeighted: row.position * row.impressions });
  const sitelinksByPage = new Map();
  const sitelinksByQuery = new Map();
  const queryPages = new Map();
  for (const row of pathRows.filter((row) => row.page && row.query)) {
    const byPath = queryPages.get(row.query) ?? new Map();
    queryPages.set(row.query, byPath);
    if (row.impressions > 0) {
      const entry = byPath.get(row.page.path) ?? { path: row.page.path, clicks: 0, impressions: 0 };
      entry.clicks += row.clicks;
      entry.impressions += row.impressions;
      byPath.set(entry.path, entry);
    }
    if (!isBrandSitelink(row)) continue;
    const discount = sitelinkDiscount(row);
    for (const [map, key] of [[sitelinksByPage, row.page.path], [sitelinksByQuery, row.query]]) {
      const entry = map.get(key) ?? { clicks: 0, impressions: 0, positionWeighted: 0 };
      entry.clicks += discount.clicks;
      entry.impressions += discount.impressions;
      entry.positionWeighted += discount.positionWeighted;
      map.set(key, entry);
    }
  }

  // Separate query totals are authoritative for overlapping combined rows.
  const queryTotals = new Set(pathRows.filter((row) => !row.page && row.query).map((row) => row.query));
  for (const row of pathRows) {
    const rowDiscount = row.page && row.query && isBrandSitelink(row) ? sitelinkDiscount(row) : null;
    if (row.page) {
      const authoritative = row.grain === "page" || !pageTotals.has(row.page.path);
      // A page total sheds all of its page's sitelink rows; a combined-only row sheds itself when it is one.
      const discount = row.grain === "page" ? sitelinksByPage.get(row.page.path) ?? null : rowDiscount;
      if (authoritative) addMetrics(siteAggregate, row, targetCtr, discount);

      const family = pageFamilyForPath(row.page.path, stablecoinStatusById);
      if (!families.has(family)) {
        families.set(family, {
          family,
          pages: new Set(),
          sources: new Set(),
          ...emptyAggregate(),
        });
      }
      const familyAggregate = families.get(family);
      familyAggregate.pages.add(row.page.path);
      familyAggregate.sources.add(row.sourceLabel);
      if (authoritative) addMetrics(familyAggregate, row, targetCtr, discount);

      if (!pages.has(row.page.path)) {
        pages.set(row.page.path, {
          path: row.page.path,
          displayUrl: row.page.origin === SITE_ORIGIN ? row.page.path : row.page.url,
          family,
          queries: new Set(),
          queryKeys: new Set(),
          sources: new Set(),
          ...emptyAggregate(),
        });
      }
      const pageAggregate = pages.get(row.page.path);
      if (row.query) pageAggregate.queries.add(row.query);
      for (const queryKey of row.page.queryKeys) pageAggregate.queryKeys.add(queryKey);
      pageAggregate.sources.add(row.sourceLabel);
      if (authoritative) addMetrics(pageAggregate, row, targetCtr, discount);
    }
    if (row.query && (!row.page || !queryTotals.has(row.query))) {
      if (!queries.has(row.query)) {
        queries.set(row.query, {
          query: row.query,
          sources: new Set(),
          ...emptyAggregate(),
        });
      }
      const queryAggregate = queries.get(row.query);
      queryAggregate.sources.add(row.sourceLabel);
      const discount = row.page ? rowDiscount : sitelinksByQuery.get(row.query) ?? null;
      const canScore = !brandPattern.test(row.query) || queryPages.has(row.query);
      addMetrics(queryAggregate, row, targetCtr, discount, canScore);
    }
  }

  const fragmentNotes = [...sitelinks.keys()]
    .filter((pagePath) => !pages.has(pagePath))
    .sort(compareText)
    .map((pagePath) => `Sitelink fragment rows without a page total: ${pagePath} (${[...sitelinks.get(pagePath).fragments].sort(compareText).join(", ")})`);
  const pageRows = [...pages.values()].map((page) => {
    const sitelink = sitelinks.get(page.path);
    return {
      ...finishAggregate(page),
      queryCount: page.queries.size,
      queryKeys: [...page.queryKeys].sort(compareText),
      sources: [...page.sources].sort(compareText),
      sitelinkImpressions: sitelink?.impressions ?? 0,
      sitelinkClicks: sitelink?.clicks ?? 0,
      sitelinkFragments: sitelink ? [...sitelink.fragments].sort(compareText) : [],
    };
  });
  const queryRows = [...queries.values()].map((query) => {
    const syntheticRule = isSyntheticQuery(query.query, syntheticMinWords);
    return {
      ...finishAggregate(query),
      brand: brandPattern.test(query.query),
      syntheticRule,
      syntheticClass: syntheticClass(syntheticRule),
      sources: [...query.sources].sort(compareText),
    };
  });
  const queryAggregates = [...queries.values()];
  const classOf = (query) => syntheticClass(isSyntheticQuery(query.query, syntheticMinWords));
  const splitBy = (predicate) => finishAggregate(sumAggregates(queryAggregates.filter(predicate)));
  const querySplit = {
    brand: splitBy((query) => brandPattern.test(query.query)),
    nonBrand: splitBy((query) => !brandPattern.test(query.query)),
    organic: splitBy((query) => !classOf(query)),
    synthetic: splitBy((query) => classOf(query) !== null),
    aiGrounding: splitBy((query) => classOf(query) === "ai-grounding"),
    botOperator: splitBy((query) => classOf(query) === "bot-operator"),
  };
  const syntheticByFamily = new Map();
  for (const row of pathRows.filter((row) => row.grain === "page-query" && row.page && row.query)) {
    const family = pageFamilyForPath(row.page.path, stablecoinStatusById);
    const entry = syntheticByFamily.get(family)
      ?? { family, impressions: 0, syntheticImpressions: 0, aiGroundingImpressions: 0, botOperatorImpressions: 0 };
    entry.impressions += row.impressions;
    const rowClass = syntheticClass(isSyntheticQuery(row.query, syntheticMinWords));
    if (rowClass) entry.syntheticImpressions += row.impressions;
    if (rowClass === "ai-grounding") entry.aiGroundingImpressions += row.impressions;
    if (rowClass === "bot-operator") entry.botOperatorImpressions += row.impressions;
    syntheticByFamily.set(family, entry);
  }
  const syntheticFamilies = [...syntheticByFamily.values()].filter((entry) => entry.syntheticImpressions > 0)
    .sort((left, right) => right.syntheticImpressions - left.syntheticImpressions || compareText(left.family, right.family));
  const topSyntheticQueries = queryRows
    .filter((query) => query.syntheticRule)
    .sort((left, right) => right.impressions - left.impressions || compareText(left.query, right.query))
    .slice(0, topCount);
  const familyRows = [...families.values()]
    .map((family) => ({
      ...finishAggregate(family),
      pageCount: family.pages.size,
      sources: [...family.sources].sort(compareText),
    }))
    .sort((left, right) => {
      const byGap = compareClickGap(left, right);
      if (byGap !== 0) return byGap;
      const byImpressions = right.impressions - left.impressions;
      if (byImpressions !== 0) return byImpressions;
      return compareText(left.family, right.family);
    });

  const priorityPages = pageRows
    .filter((page) => page.expectationImpressions >= minImpressions && page.clickGap > 0)
    .sort((left, right) => {
      const byGap = compareClickGap(left, right);
      if (byGap !== 0) return byGap;
      const byImpressions = right.impressions - left.impressions;
      if (byImpressions !== 0) return byImpressions;
      return compareText(left.path, right.path);
    })
    .slice(0, topCount);

  const lowSamplePages = pageRows
    .filter((page) => page.expectationImpressions < minImpressions && page.clickGap > 0)
    .sort((left, right) => {
      const byImpressions = right.impressions - left.impressions;
      if (byImpressions !== 0) return byImpressions;
      const byGap = compareClickGap(left, right);
      if (byGap !== 0) return byGap;
      return compareText(left.path, right.path);
    })
    .slice(0, Math.min(topCount, 10));

  // Use only observed page/query pairs. A query-only total can overlap all of them.
  const splitQueries = queryPages.size ? queryRows
    .filter(({ query, brand, syntheticRule }) => !brand && !syntheticRule && queryPages.get(query)?.size > 1)
    .map(({ query }) => {
      const paths = [...queryPages.get(query).values()].sort((a, b) => b.impressions - a.impressions || compareText(a.path, b.path));
      return { query, paths, pageImpressions: paths.reduce((sum, row) => sum + row.impressions, 0) };
    })
    .sort((a, b) => b.pageImpressions - a.pageImpressions || compareText(a.query, b.query)) : null;

  const queryOpportunities = queryRows
    .filter((query) => !query.brand && !query.syntheticRule && query.expectationImpressions >= minImpressions && query.clickGap > 0)
    .sort((left, right) => {
      const byGap = compareClickGap(left, right);
      if (byGap !== 0) return byGap;
      const byImpressions = right.impressions - left.impressions;
      if (byImpressions !== 0) return byImpressions;
      return compareText(left.query, right.query);
    })
    .slice(0, topCount);

  return {
    site: finishAggregate(siteAggregate),
    querySplit,
    syntheticFamilies,
    topSyntheticQueries,
    fragmentRowCount: rows.length - pathRows.length,
    fragmentNotes,
    families: familyRows,
    pages: pageRows.sort((left, right) => compareText(left.path, right.path)),
    queries: queryRows.sort((left, right) => compareText(left.query, right.query)),
    priorityPages,
    lowSamplePages,
    queryOpportunities,
    splitQueries,
  };
}

/** Rows of a fetcher series CSV keyed by `keyHeaders`; null when the file lacks those headers or the metrics. */
function readSeriesRows(entry, keyHeaders) {
  const [headerRow = [], ...body] = parseCsv(entry.text);
  const headers = uniqueHeaders(headerRow);
  const keys = keyHeaders.map((candidates) => findHeader(headers, candidates));
  const clicksHeader = findHeader(headers, CLICK_HEADERS);
  const impressionsHeader = findHeader(headers, IMPRESSION_HEADERS);
  const positionHeader = findHeader(headers, POSITION_HEADERS);
  if (keys.some((key) => !key) || !clicksHeader || !impressionsHeader || !positionHeader) return null;
  return body.map((row) => recordFromCsvRow(headers, row)).map((record) => ({
    keys: keys.map((key) => normalizeDimension(record[key])),
    clicks: parseCount(record[clicksHeader]),
    impressions: parseCount(record[impressionsHeader]),
    position: parseCsvNumber(record[positionHeader]),
  })).filter((row) => row.keys.every(Boolean) && row.clicks !== null && row.impressions !== null);
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Flags days whose non-US mobile impressions exceed SPIKE_IMPRESSION_RATIO x the median of the observed days in
 * the trailing SPIKE_TRAILING_DAYS calendar days (at least SPIKE_MIN_HISTORY_DAYS of them), at an average position
 * deeper than DEEP_SERP_POSITION and a CTR below SPIKE_MAX_CTR. Days without enough history are not judged.
 * `siteByDate` (series/date.csv) adds the sitewide position with and without the segment.
 */
export function flagNonUsMobileSpikes(days, siteByDate = new Map()) {
  return flagMobileSpikes(days, siteByDate, (day, baseline, ctr) =>
    day.impressions > SPIKE_IMPRESSION_RATIO * baseline && day.position > DEEP_SERP_POSITION && ctr < SPIKE_MAX_CTR);
}

function flagMobileSpikes(days, siteByDate, include) {
  const spikes = [];
  let evaluableDays = 0;
  for (const day of days) {
    const dayMs = Date.parse(day.date);
    const history = days.filter((other) => {
      const age = dayMs - Date.parse(other.date);
      return age > 0 && age <= SPIKE_TRAILING_DAYS * 86_400_000;
    }).map((other) => other.impressions);
    if (Number.isNaN(dayMs) || history.length < SPIKE_MIN_HISTORY_DAYS || day.position === null || day.impressions === 0) continue;
    evaluableDays += 1;
    const baselineImpressions = median(history);
    const ctr = day.clicks / day.impressions;
    if (!include(day, baselineImpressions, ctr)) continue;
    const site = siteByDate.get(day.date);
    const remainder = site && site.position !== null ? site.impressions - day.impressions : 0;
    spikes.push({
      ...day,
      ctr,
      baselineImpressions,
      ratio: baselineImpressions > 0 ? day.impressions / baselineImpressions : null,
      sitePosition: site?.position ?? null,
      sitePositionExcludingSegment: remainder > 0 ? (site.position * site.impressions - day.position * day.impressions) / remainder : null,
    });
  }
  return { spikes: spikes.sort((left, right) => compareText(left.date, right.date)), evaluableDays };
}

/** Analyze each geography independently. Missing series are unavailable, never inferred from site totals. */
function analyzeMobile(entries, topCount, notes) {
  const single = (fileName) => {
    const matches = entries.filter((entry) => entry.fileName.toLowerCase() === fileName);
    if (matches.length > 1) notes.push(`Ignored ${matches.length} ${fileName} files: analyze one capture at a time.`);
    return matches.length === 1 ? matches[0] : null;
  };
  const daysFor = (file) => {
    const entry = single(file);
    return entry ? readSeriesRows(entry, [DATE_HEADERS]) : null;
  };
  const siteEntry = single("date.csv");
  const countryEntry = single("country-device.csv");
  const seriesRows = daysFor("date-mobile-non-us.csv");
  const siteRows = siteEntry ? readSeriesRows(siteEntry, [DATE_HEADERS]) ?? [] : [];
  const countryRows = countryEntry ? readSeriesRows(countryEntry, [COUNTRY_HEADERS, DEVICE_HEADERS]) : null;
  const toDay = (row) => ({ date: row.keys[0], clicks: row.clicks, impressions: row.impressions, position: row.position });
  const siteByDate = new Map(siteRows.map((row) => [row.keys[0], toDay(row)]));
  const shallowMobile = [["US", "date-mobile-us.csv"], ["non-US", "date-mobile-non-us.csv"], ["all", "date-mobile.csv"]]
    .map(([segment, file]) => {
      const rows = file === "date-mobile-non-us.csv" ? seriesRows : daysFor(file);
      if (!rows) return { segment, file, spikes: null, evaluableDays: null };
      return { segment, file, ...flagMobileSpikes(rows.map(toDay), siteByDate, (day, baseline, ctr) =>
        baseline > 0 && day.impressions >= SHALLOW_SPIKE_RATIO * baseline && day.position > 0
        && day.position <= SHALLOW_SPIKE_POSITION && ctr < SHALLOW_SPIKE_MAX_CTR) };
    });
  const { spikes, evaluableDays } = seriesRows
    ? flagNonUsMobileSpikes(seriesRows.map(toDay), siteByDate)
    : { spikes: null, evaluableDays: null };
  if (spikes?.length) notes.push(`Flagged ${spikes.length} non-US mobile deep-SERP spike day(s): ${spikes.map((spike) => spike.date).join(", ")}.`);
  const deepSerpCountries = countryRows === null ? null : countryRows
    .filter(({ keys: [country, device], position }) => country.toLowerCase() !== "usa" && device.toUpperCase() === "MOBILE"
      && position !== null && position > DEEP_SERP_POSITION)
    .map(({ keys: [country], clicks, impressions, position }) => ({ country, clicks, impressions, position }))
    .sort((left, right) => right.impressions - left.impressions || compareText(left.country, right.country))
    .slice(0, topCount);
  return { nonUsMobile: { spikes, evaluableDays, deepSerpCountries }, shallowMobile };
}

export async function analyzeGscPerformanceInputs(inputPaths, options = {}) {
  const targetCtr = options.targetCtr ?? null;
  const brandPatternSource = options.brandPattern ?? DEFAULT_BRAND_PATTERN;
  const brandPattern = parseBrandPattern(brandPatternSource);
  const stablecoinStatusById = options.stablecoinStatusById ?? loadStablecoinStatusById();
  const minImpressions = options.minImpressions ?? DEFAULT_MIN_IMPRESSIONS;
  const syntheticMinWords = options.syntheticMinWords ?? DEFAULT_SYNTHETIC_MIN_WORDS;
  const topCount = options.topCount ?? DEFAULT_TOP_COUNT;
  const collected = collectInputEntries(inputPaths);
  const notes = [...collected.notes];
  const rows = [];
  let performanceFileCount = 0;
  let skippedMetricRows = 0;
  let pageRows = 0;
  let queryOnlyRows = 0;

  for (const entry of collected.entries) {
    if (entry.fileName.toLowerCase() === RAW_PAGES_FILE) {
      notes.push(`Skipped ${normalizeSourceLabel(entry.sourceLabel)}: unmerged URL variants; pages.csv is the page grain.`);
      continue;
    }
    const table = findPerformanceTable(entry.text);
    if (!table) continue;
    performanceFileCount += 1;
    const parsed = parsePerformanceRows(entry, table);
    skippedMetricRows += parsed.skippedMetricRows;
    rows.push(...parsed.rows);
    pageRows += parsed.rows.filter((row) => row.page).length;
    queryOnlyRows += parsed.rows.filter((row) => !row.page && row.query).length;
  }

  const aggregates = aggregatePerformanceRows(rows, { targetCtr, minImpressions, topCount, brandPattern, syntheticMinWords, stablecoinStatusById });
  if (aggregates.fragmentRowCount > 0) {
    notes.push(`Folded ${aggregates.fragmentRowCount} #fragment sitelink rows into per-page notes; they are not summed into page totals.`);
  }
  notes.push(...aggregates.fragmentNotes);
  const captureKey = rows[0]?.captureKey;
  const seriesEntries = collected.entries.filter((entry) => captureKeyFor(entry, true) === captureKey);
  const mobile = analyzeMobile(seriesEntries, topCount, notes);
  notes.sort(compareText);

  return {
    inputs: collected.inputs,
    notes,
    options: {
      targetCtr,
      brandPattern: brandPatternSource,
      minImpressions,
      syntheticMinWords,
      topCount,
    },
    parsedFileCounts: {
      csv: collected.entries.length,
      performance: performanceFileCount,
      pageRows,
      queryOnlyRows,
      skippedMetricRows,
    },
    rows,
    ...aggregates,
    ...mobile,
  };
}

function formatInteger(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function formatCtr(value) {
  return value === null ? "n/a" : `${(value * 100).toFixed(2)}%`;
}

function formatRatio(value) {
  return value === null ? "n/a" : `${value.toFixed(2)}x`;
}

function formatGap(value) {
  return value === null ? "n/a" : formatInteger(value);
}

function formatPosition(value) {
  return value === null ? "n/a" : value.toFixed(1);
}

function formatSources(sources) {
  if (!sources || sources.length === 0) return "";
  return ` | sources=${sources.slice(0, 3).join(", ")}${sources.length > 3 ? `, +${sources.length - 3}` : ""}`;
}

function formatAggregateMetrics(aggregate) {
  const discounted = aggregate.brandSitelinkImpressions > 0 ? [`brandSitelinkImpressionsUnscored=${formatInteger(aggregate.brandSitelinkImpressions)}`] : [];
  return [
    `impressions=${formatInteger(aggregate.impressions)}`,
    `clicks=${formatInteger(aggregate.clicks)}`,
    `ctr=${formatCtr(aggregate.ctr)}`,
    `avgPosition=${formatPosition(aggregate.averagePosition)}`,
    `expectedCtr=${formatCtr(aggregate.expectedCtr)}`,
    `actual/expected=${formatRatio(aggregate.actualToExpected)}`,
    `clickGap=${formatGap(aggregate.clickGap)}`,
    ...discounted,
    ...(aggregate.brandImpressionsWithoutPageBreakdown > 0
      ? [`adjustedExpectation=unavailable for ${formatInteger(aggregate.brandImpressionsWithoutPageBreakdown)} brand impressions without page breakdown`]
      : []),
  ].join(" | ");
}

function formatSitelinks(page) {
  if (page.sitelinkFragments.length === 0) return "";
  return ` | sitelinks=${page.sitelinkFragments.join(",")} (${formatInteger(page.sitelinkImpressions)} impr, ${formatInteger(page.sitelinkClicks)} clicks)`;
}

function positionBucket(value) {
  if (value === null) return "n/a";
  if (value <= 3) return "1-3";
  if (value <= 5) return "4-5";
  if (value <= 10) return "6-10";
  if (value <= 20) return "11-20";
  return "20+";
}

function labelsForPage(page, minImpressions) {
  const labels = [];
  if (page.expectationImpressions < minImpressions) labels.push("low-sample");
  if (page.queryKeys.length > 0) labels.push("noncanonical-query");
  if (page.family === "non-indexable-or-retired") labels.push("possible-noindex/retired");
  if (page.brandSitelinkImpressions * 2 > page.impressions) labels.push("sitelink-brand");
  if (page.expectationImpressions >= minImpressions && page.clickGap > 0) {
    labels.push(page.averagePosition !== null && page.averagePosition > 10 ? "ranking-first" : "quick-win");
  }
  return labels.length > 0 ? labels.join(",") : "none";
}

export function renderGscPerformanceReport(report) {
  const lines = [];
  appendGscReportPreamble(lines, {
    title: "GSC Performance CTR Inventory",
    detailLines: [
      report.options.targetCtr === null
        ? `Expected CTR: site position curve min(${formatCtr(CTR_CURVE_CAP)}, ${CTR_CURVE_A} x position^-${CTR_CURVE_B})`
        : `Expected CTR: flat --target-ctr override ${formatCtr(report.options.targetCtr)}`,
      `Brand query pattern: /${report.options.brandPattern}/i (excluded from query opportunities, as are synthetic queries)`,
      `Synthetic query rules: bot-operator = operators, quotes, URLs/paths, addresses/long tokens; ai-grounding = ${report.options.syntheticMinWords}+ words, prompt-style openings`,
      `Brand sitelinks: brand rows at position <= ${BRAND_SITELINK_MAX_POSITION} on pages other than / stay in observed totals but leave expected-CTR scoring`,
      `Minimum scored impressions for priority rows: ${formatInteger(report.options.minImpressions)}`,
      "Analyze 28-day exports: three-month windows carry decayed news-spike impressions.",
    ],
    inputs: report.inputs,
    notes: report.notes,
    parsedFileCounts: [
      ["CSV files", report.parsedFileCounts.csv],
      ["Performance CSV files", report.parsedFileCounts.performance],
      ["Page rows", report.parsedFileCounts.pageRows],
      ["Query-only rows", report.parsedFileCounts.queryOnlyRows],
      ...(report.parsedFileCounts.skippedMetricRows > 0
        ? [["Skipped rows with malformed metrics", report.parsedFileCounts.skippedMetricRows]]
        : []),
    ],
  });

  lines.push("Site CTR:");
  lines.push(`- ${formatAggregateMetrics(report.site)}`);
  lines.push("");

  lines.push("Query CTR by brand match:");
  lines.push(`- brand | ${formatAggregateMetrics(report.querySplit.brand)}`);
  lines.push(`- non-brand | ${formatAggregateMetrics(report.querySplit.nonBrand)}`);
  lines.push(`- organic | ${formatAggregateMetrics(report.querySplit.organic)}`);
  lines.push(`- synthetic | ${formatAggregateMetrics(report.querySplit.synthetic)}`);
  lines.push(`- synthetic:ai-grounding | ${formatAggregateMetrics(report.querySplit.aiGrounding)}`);
  lines.push(`- synthetic:bot-operator | ${formatAggregateMetrics(report.querySplit.botOperator)}`);
  lines.push("");

  const share = (part, whole) => `${((part / whole) * 100).toFixed(1)}%`;
  appendGscReportSection(lines, "Synthetic query share of impressions by family (page+query rows only):", report.syntheticFamilies, (entry) =>
    `${entry.family} | synthetic=${formatInteger(entry.syntheticImpressions)} of ${formatInteger(entry.impressions)} impressions (${share(entry.syntheticImpressions, entry.impressions)}) | ai-grounding=${formatInteger(entry.aiGroundingImpressions)} (${share(entry.aiGroundingImpressions, entry.impressions)}) | bot-operator=${formatInteger(entry.botOperatorImpressions)} (${share(entry.botOperatorImpressions, entry.impressions)})`,
  );

  appendGscReportSection(lines, "Top synthetic queries (audit the rule):", report.topSyntheticQueries, (query) =>
    `${query.query} | class=${query.syntheticClass} | rule=${query.syntheticRule} | impressions=${formatInteger(query.impressions)} | clicks=${formatInteger(query.clicks)}`,
  );

  appendGscReportSection(lines,
    `Non-brand split queries (possible cannibalization, observed page impressions, showing up to ${report.options.topCount} of ${report.splitQueries?.length ?? "unknown"}):`,
    report.splitQueries?.slice(0, report.options.topCount) ?? [],
    ({ query, paths, pageImpressions }) => `${query} | ${paths.length} pages | ${formatInteger(pageImpressions)} page impressions | ${paths.slice(0, 3).map((row) => `${row.path} (${formatInteger(row.impressions)} impressions, ${row.clicks} clicks)`).join(", ")}`,
    report.splitQueries ? "- none" : "- unavailable: no page+query rows");
  for (const { segment, file, spikes, evaluableDays } of report.shallowMobile) {
    appendGscReportSection(lines,
      `Shallow-SERP mobile bursts, ${segment} (>= ${SHALLOW_SPIKE_RATIO}x trailing ${SPIKE_TRAILING_DAYS}-day median, position <= ${SHALLOW_SPIKE_POSITION}, CTR < ${formatCtr(SHALLOW_SPIKE_MAX_CTR)}):`,
      spikes ?? [], (day) => `${day.date} | impressions=${formatInteger(day.impressions)} vs median ${formatInteger(day.baselineImpressions)} (${formatRatio(day.ratio)}) | clicks=${day.clicks} | ctr=${formatCtr(day.ctr)} | avgPosition=${formatPosition(day.position)}`,
      spikes === null ? `- unavailable: no usable series/${file} in this capture`
        : evaluableDays === 0 ? "- insufficient-history (0 evaluable days)" : "- none");
  }
  const { spikes, evaluableDays, deepSerpCountries } = report.nonUsMobile;
  appendGscReportSection(lines,
    `Non-US mobile deep-SERP spikes (impressions > ${SPIKE_IMPRESSION_RATIO}x trailing ${SPIKE_TRAILING_DAYS}-day median, position > ${DEEP_SERP_POSITION}, CTR < ${formatCtr(SPIKE_MAX_CTR)}):`,
    spikes ?? [], (spike) =>
      `${spike.date} | impressions=${formatInteger(spike.impressions)} vs median ${formatInteger(spike.baselineImpressions)} (${formatRatio(spike.ratio)}) | avgPosition=${formatPosition(spike.position)} | ctr=${formatCtr(spike.ctr)} | site avgPosition=${formatPosition(spike.sitePosition)}, ${formatPosition(spike.sitePositionExcludingSegment)} excluding this segment`,
    spikes === null ? "- unavailable: no usable series/date-mobile-non-us.csv in this capture"
      : evaluableDays === 0 ? "- insufficient-history (0 evaluable days)" : "- none");
  appendGscReportSection(lines, `Non-US mobile deep-SERP countries (whole window, position > ${DEEP_SERP_POSITION}):`, deepSerpCountries ?? [], (entry) =>
    `${entry.country} | impressions=${formatInteger(entry.impressions)} | clicks=${formatInteger(entry.clicks)} | avgPosition=${formatPosition(entry.position)}`,
    deepSerpCountries ? "- none" : "- unavailable: no usable series/country-device.csv in this capture");

  appendGscReportSection(lines, "Family CTR gaps:", report.families, (family) =>
    `${family.family} | pages=${formatInteger(family.pageCount)} | ${formatAggregateMetrics(family)}${formatSources(family.sources)}`,
  );

  appendGscReportSection(lines, "Priority pages below target:", report.priorityPages, (page) =>
    `${page.displayUrl} | family=${page.family} | ${formatAggregateMetrics(page)} | positionBucket=${positionBucket(page.averagePosition)} | queries=${formatInteger(page.queryCount)} | queryKeys=${page.queryKeys.join(",") || "none"} | labels=${labelsForPage(page, report.options.minImpressions)}${formatSitelinks(page)}${formatSources(page.sources)}`,
  );

  appendGscReportSection(lines, "Low-sample pages below target:", report.lowSamplePages, (page) =>
    `${page.displayUrl} | family=${page.family} | ${formatAggregateMetrics(page)} | positionBucket=${positionBucket(page.averagePosition)} | labels=${labelsForPage(page, report.options.minImpressions)}${formatSources(page.sources)}`,
  );

  appendGscReportSection(lines, "Query opportunities below target:", report.queryOpportunities, (query) =>
    `${query.query} | ${formatAggregateMetrics(query)}${formatSources(query.sources)}`,
  );

  lines.push("Recommended triage order:");
  lines.push("- Start with the largest family clickGap (clicks below the site curve), then inspect its priority pages.");
  lines.push(
    "- Compare high-impression query opportunities against the current title and meta description for matching pages.",
  );
  lines.push("- Re-run after each GSC export refresh; Search Console performance data lags live deploys.");

  return `${lines.join("\n")}\n`;
}

function usage() {
  return formatGscUsage([
    "Usage: npm run analyze:gsc-performance -- [options] <gsc-performance-export-dir-or-file> [...more paths]",
    "",
    "Accepts GSC performance export directories, ZIP files, CSV files, and XLSX/XLS files.",
    "XLSX/XLS files are reported as unsupported unless the data is exported as CSV; this script does not add dependencies.",
    "",
    "Options:",
    `  --target-ctr <value>      Flat target CTR (fraction or percent) instead of the site position curve`,
    `  --brand-pattern <regex>  Case-insensitive brand query pattern, default ${DEFAULT_BRAND_PATTERN}`,
    `  --min-impressions <n>    Minimum impressions for priority rows, default ${DEFAULT_MIN_IMPRESSIONS}`,
    `  --synthetic-min-words <n> Word count at which a query counts as synthetic, default ${DEFAULT_SYNTHETIC_MIN_WORDS}`,
    `  --top <n>                Number of page/query opportunities to print, default ${DEFAULT_TOP_COUNT}`,
  ]);
}

/**
 * @param {string[]} [argv]
 * @param {{ write(chunk: string): unknown }} [stdout]
 * @param {{ write(chunk: string): unknown }} [stderr]
 */
export async function runCli(argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr) {
  const args = [];
  const options = {
    targetCtr: null,
    brandPattern: DEFAULT_BRAND_PATTERN,
    minImpressions: DEFAULT_MIN_IMPRESSIONS,
    topCount: DEFAULT_TOP_COUNT,
    syntheticMinWords: DEFAULT_SYNTHETIC_MIN_WORDS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      writeGscUsage(stdout, usage());
      return 0;
    }
    if (arg === "--target-ctr") {
      options.targetCtr = parseTargetCtr(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--target-ctr=")) {
      options.targetCtr = parseTargetCtr(arg.slice("--target-ctr=".length));
    } else if (arg === "--brand-pattern") {
      options.brandPattern = parseBrandPattern(argv[index + 1]).source;
      index += 1;
    } else if (arg.startsWith("--brand-pattern=")) {
      options.brandPattern = parseBrandPattern(arg.slice("--brand-pattern=".length)).source;
    } else if (arg === "--min-impressions") {
      options.minImpressions = parsePositiveNumber(argv[index + 1], "--min-impressions", { integer: true });
      index += 1;
    } else if (arg.startsWith("--min-impressions=")) {
      options.minImpressions = parsePositiveNumber(
        arg.slice("--min-impressions=".length),
        "--min-impressions",
        { integer: true },
      );
    } else if (arg === "--synthetic-min-words") {
      options.syntheticMinWords = parsePositiveNumber(argv[index + 1], "--synthetic-min-words", { integer: true });
      index += 1;
    } else if (arg.startsWith("--synthetic-min-words=")) {
      options.syntheticMinWords = parsePositiveNumber(arg.slice("--synthetic-min-words=".length), "--synthetic-min-words", { integer: true });
    } else if (arg === "--top") {
      options.topCount = parsePositiveNumber(argv[index + 1], "--top", { integer: true });
      index += 1;
    } else if (arg.startsWith("--top=")) {
      options.topCount = parsePositiveNumber(arg.slice("--top=".length), "--top", { integer: true });
    } else if (arg.startsWith("-")) {
      writeGscUnknownOption(stderr, arg, usage());
      return 1;
    } else {
      args.push(arg);
    }
  }

  if (args.length === 0) {
    writeGscUsage(stderr, usage());
    return 1;
  }

  return runGscCli(async () => {
    const report = await analyzeGscPerformanceInputs(args, options);
    stdout.write(renderGscPerformanceReport(report));
    return 0;
  }, stderr);
}

runAsyncDirect(import.meta.url, process.argv[1], runCli);
