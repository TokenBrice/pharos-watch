import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { fetchIndependentAssuranceReserves } from "./independent-assurance";
import { fetchTextResponseWithRetry } from "./request";
import { formatValidIsoDate, lastDayOfMonth, monthNumberFromLabel } from "./report-date";
import type { AdapterContext, AdapterResult } from "./types";
import type { IndependentAssuranceProfile } from "./independent-assurance-types";

const WIDEN_HOST = "fwc.widen.net";
const FIDD_OCTOBER_2026_VIEWER_URL =
  "https://fwc.widen.net/s/bk9ks59hxt/fidelity-digital-assets---fidd-reserve-attestation-report---october";
const FIDD_OCTOBER_2026_REPORT_URL =
  "https://fwc.widen.net/content/oulzoztl4p/original/Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---October.pdf?u=zfczv1&download=true";
const FIDD_YEAR_CONTEXT_PREFIX = "FIDD report year:";

// Fidelity's WAF answers HTTP 403 to crawler user agents that carry no contact
// URI — the shared index UA (browser-shaped) and the neutral
// `Pharos/1.0 (stablecoin analytics)` UA both fail from plain curl — while the
// same signature with a contact URL is served (verified 2026-09-11). Only the
// index fetch overrides the shared UA; fwc.widen.net serves the viewer page and
// the reviewed PDF to the shared UA.
const FIDD_INDEX_USER_AGENT = "Pharos/1.0 (+https://pharos.watch)";

export function fiddReportDate(href: string, text: string): string | null {
  const datedMatch = decodeURIComponent(`${href} ${text}`).match(
    /---(january|february|march|april|may|june|july|august|september|october|november|december)-?((?:19|20)?\d{2})(?:\.pdf)?(?:[?#\s]|$)/i,
  );
  if (datedMatch) {
    const month = monthNumberFromLabel(datedMatch[1])!;
    const parsedYear = Number(datedMatch[2]);
    const year = datedMatch[2].length === 2 ? 2000 + parsedYear : parsedYear;
    return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!, 2000);
  }
  const yearlessMatch = decodeURIComponent(href).match(
    /---(january|february|march|april|may|june|july|august|september|october|november|december)(?:\.pdf)?(?:[?#]|$)/i,
  );
  const yearContext = text.match(/\bFIDD report year:((?:19|20)\d{2})\b/);
  if (!yearlessMatch || !yearContext) return null;
  const month = monthNumberFromLabel(yearlessMatch[1])!;
  const year = Number(yearContext[1]);
  // October 31, 2026 is a Saturday, so PwC's last-business-day examination is
  // as of October 30, 2026. Pin only the exact reviewed October URLs so any
  // revised or later report still dates to month-end.
  if (
    year === 2026 &&
    month === 10 &&
    (href === FIDD_OCTOBER_2026_VIEWER_URL || href === FIDD_OCTOBER_2026_REPORT_URL)
  ) {
    return "2026-10-30";
  }
  return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!, 2000);
}

interface AccordionYearRange {
  start: number;
  end: number;
  year: string;
}

/**
 * Maps each Fidelity year-accordion content panel (`<h5 class="coh-accordion-title">`
 * paired with `<div id="...">`) to its character span so yearless monthly slugs
 * like `---october` inherit only their enclosing year tab and never guess a year
 * outside the accordion.
 */
function extractAccordionYearRanges(html: string): AccordionYearRange[] {
  const ranges: AccordionYearRange[] = [];
  const headingPattern =
    /<h5\b[^>]*\bclass="[^"]*\bcoh-accordion-title\b[^"]*"[^>]*>\s*<a\b[^>]*\bhref="#([^"]+)"[^>]*>\s*((?:19|20)\d{2})\s*<\/a>\s*<\/h5>/gi;
  const divTagPattern = /<(\/?)div\b[^>]*>/gi;
  for (const heading of html.matchAll(headingPattern)) {
    const panelId = heading[1];
    const year = heading[2];
    const searchFrom = (heading.index ?? 0) + heading[0].length;
    const escapedId = panelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // eslint-disable-next-line security/detect-non-literal-regexp -- panelId is escaped above before matching the sibling panel div.
    const panelOpen = new RegExp(`<div\\b[^>]*\\bid="${escapedId}"[^>]*>`, "i");
    const tail = html.slice(searchFrom);
    const openMatch = panelOpen.exec(tail);
    if (!openMatch) continue;
    const start = searchFrom + openMatch.index;
    divTagPattern.lastIndex = start + openMatch[0].length;
    let depth = 1;
    let end = html.length;
    for (let tag = divTagPattern.exec(html); tag !== null; tag = divTagPattern.exec(html)) {
      depth += tag[1] === "/" ? -1 : 1;
      if (depth === 0) {
        end = tag.index + tag[0].length;
        break;
      }
    }
    ranges.push({ start, end, year });
  }
  return ranges;
}

function assertWidenHost(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`fidd-independent-assurance: ${label} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== WIDEN_HOST) {
    throw new Error(`fidd-independent-assurance: ${label} host is not the reviewed Widen host`);
  }
}

export function fiddIndependentAssuranceProfile(
  viewerUrlPattern: string,
): IndependentAssuranceProfile {
  // eslint-disable-next-line security/detect-non-literal-regexp -- reviewed adapter config from the tracked coin JSON; compiled once when the profile is built, never from user input.
  const viewerPattern = new RegExp(viewerUrlPattern, "i");
  return {
    adapterName: "fidd-independent-assurance",
    product: "FIDD",
    profile: "fidd-v1",
    requiredAssetCodes: ["cash-deposits", "us-treasury-bills"],
    classifications: {
      "cash-deposits": {
        name: "Cash deposits held in bank deposit accounts at The Bank of New York Mellon",
        risk: "very-low",
        assetClass: "bank-deposit",
        issuerOrObligor: "The Bank of New York Mellon",
        riskFactors: ["counterparty", "custody", "concentration"],
        liquidityHorizon: "immediate",
      },
      "us-treasury-bills": {
        name: "U.S. Treasury bills",
        risk: "very-low",
        assetClass: "treasury-bill",
        issuerOrObligor: "United States Treasury",
        riskFactors: ["duration", "liquidity", "custody"],
        liquidityHorizon: "one-day",
      },
    },
    isReportCandidate: (href) => /fidelity-digital-assets---fidd-reserve-attestation-report/i.test(href),
    reportDateFromCandidate: fiddReportDate,
    indexHeaders: { "User-Agent": FIDD_INDEX_USER_AGENT },
    prepareIndexHtml: async (html, signal, ctx, manifest) => {
      if (!manifest) throw new Error("fidd-independent-assurance: viewer discovery requires the reviewed manifest");
      const yearRanges = extractAccordionYearRanges(html);
      const viewerByUrl = new Map<string, string | null>();
      for (const match of html.matchAll(/href\s*=\s*"([^"]+)"/gi)) {
        const url = match[1].replace(/&amp;/g, "&");
        if (!viewerPattern.test(url)) continue;
        const pos = match.index ?? 0;
        const accordionYear = yearRanges.find((range) => pos >= range.start && pos < range.end)?.year ?? null;
        if (!viewerByUrl.has(url) || (viewerByUrl.get(url) == null && accordionYear != null)) {
          viewerByUrl.set(url, accordionYear);
        }
      }
      const viewerCandidates = [...viewerByUrl.entries()]
        .map(([url, accordionYear]) => {
          const contextText = accordionYear ? `${FIDD_YEAR_CONTEXT_PREFIX}${accordionYear}` : "";
          const date = fiddReportDate(url, contextText);
          return date ? { url, date, year: accordionYear ?? date.slice(0, 4) } : null;
        })
        .filter((candidate): candidate is { url: string; date: string; year: string } => candidate != null)
        .sort((a, b) => b.date.localeCompare(a.date));
      if (viewerCandidates.length === 0) {
        throw new Error("fidd-independent-assurance: no dated attestation viewer link found");
      }
      // Newer reports are detected from dated index links alone; only the
      // unique reviewed-period viewer is fetched and must resolve its download.
      const reviewed = viewerCandidates.filter((candidate) => candidate.date === manifest.reportDate);
      if (reviewed.length !== 1) {
        throw new Error("fidd-independent-assurance: reviewed-period viewer link is missing or duplicated on the official index");
      }
      const viewer = reviewed[0]!;
      const newest = viewerCandidates[0]!;
      assertWidenHost(viewer.url, "viewer");
      const response = await fetchTextResponseWithRetry(viewer.url, signal, 15_000, ctx, {
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": "Mozilla/5.0 Pharos reserve verifier",
        },
        maxRetries: 0,
        validateResponse: (res) => assertWidenHost(res.url || viewer.url, "viewer response"),
      });
      assertWidenHost(response.finalUrl, "viewer response");
      const downloadAnchor = response.body.match(/<a\b[^>]*\bid="download"[^>]*\bhref\s*=\s*"([^"]+)"[^>]*>/i);
      if (!downloadAnchor) {
        throw new Error("fidd-independent-assurance: download link is missing from the Widen viewer page");
      }
      const absolute = new URL(downloadAnchor[1].replace(/&amp;/g, "&"), viewer.url).href;
      assertWidenHost(absolute, "download");
      const rewrittenAnchor =
        `${downloadAnchor[0].replace(downloadAnchor[1], absolute)}${FIDD_YEAR_CONTEXT_PREFIX}${viewer.year} `;
      return {
        html: response.body.replace(downloadAnchor[0], rewrittenAnchor),
        newerUnreviewedReport: newest.date > manifest.reportDate ? { reportDate: newest.date, reportUrl: newest.url } : null,
      };
    },
  };
}

export async function fetchFiddIndependentAssuranceReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const params = parseLiveReserveAdapterParams("fidd-independent-assurance", config.params) as
    LiveReserveAdapterParamsByKey["fidd-independent-assurance"];
  const profile = fiddIndependentAssuranceProfile(params.viewerUrlPattern);
  return fetchIndependentAssuranceReserves(coin, config, signal, profile, params, ctx);
}
