import { collectPdfAnchors } from "./helpers";
import { decodedAnchorLabel, decodeUrlish, readHtmlAttribute } from "./html";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { fetchIndependentAssuranceReserves } from "./independent-assurance";
import { fetchTextResponseWithRetry } from "./request";
import { formatValidIsoDate, lastDayOfMonth, monthNumberFromLabel } from "./report-date";
import type { AdapterFn } from "./types";
import type { HtmlAssuranceProfile } from "./independent-assurance-types";

const WIDEN_HOST = "fwc.widen.net";
const FIDD_YEAR_CONTEXT_PREFIX = "FIDD report year:";

// Fidelity's WAF answers HTTP 403 to crawler user agents that carry no contact
// URI — the shared index UA (browser-shaped) and the neutral
// `Pharos/1.0 (stablecoin analytics)` UA both fail from plain curl — while the
// same signature with a contact URL is served (verified 2026-09-11). Only the
// index fetch overrides the shared UA; fwc.widen.net serves the viewer page and
// the reviewed PDF to the shared UA.
const FIDD_INDEX_USER_AGENT = "Pharos/1.0 (+https://pharos.watch)";

export function fiddReportDate(href: string, text: string): string | null {
  const datedMatch = decodedAnchorLabel(href, text).match(
    /---(january|february|march|april|may|june|july|august|september|october|november|december)-?((?:19|20)?\d{2})(?:\.pdf)?(?:[?#\s]|$)/i,
  );
  if (datedMatch) {
    const month = monthNumberFromLabel(datedMatch[1])!;
    const parsedYear = Number(datedMatch[2]);
    const year = datedMatch[2].length === 2 ? 2000 + parsedYear : parsedYear;
    return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!, 2000);
  }
  const yearlessMatch = decodeUrlish(href).match(
    /---(january|february|march|april|may|june|july|august|september|october|november|december)(?:\.pdf)?(?:[?#]|$)/i,
  );
  const yearContext = text.match(/\bFIDD report year:((?:19|20)\d{2})\b/);
  if (!yearlessMatch || !yearContext) return null;
  const month = monthNumberFromLabel(yearlessMatch[1])!;
  const year = Number(yearContext[1]);
  // PwC examines the last business day. When that is not the month-end, pin the
  // exact reviewed URLs to the examined date here.
  return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!, 2000);
}

// Fidelity links year headings to panels by fragment ID. A yearless viewer
// inherits a date only inside that panel, including its nested divs.
function collectFiddViewers(html: string, viewerPattern: RegExp) {
  const years = new Map<string, string>();
  const viewers = new Map<string, string | null>();
  let heading = false;
  let year: string | null = null;
  let depth = 0;
  collectPdfAnchors(html, {
    tag(tag) {
      if (/^<h5\b/i.test(tag)) heading = /\bcoh-accordion-title\b/.test(readHtmlAttribute(tag, "class") ?? "");
      else if (/^<\/h5>/i.test(tag)) heading = false;
      else if (/^<div\b/i.test(tag)) {
        year ??= years.get(readHtmlAttribute(tag, "id") ?? "") ?? null;
        if (year) depth++;
      } else if (/^<\/div>/i.test(tag) && depth && --depth === 0) year = null;
    },
    anchor({ href, text }) {
      if (heading && href.startsWith("#") && /^(?:19|20)\d{2}$/.test(text)) years.set(href.slice(1), text);
      if (viewerPattern.test(href) && viewers.get(href) == null) viewers.set(href, year);
    },
  });
  if (depth) throw new Error("fidd-independent-assurance: unterminated year panel");
  return viewers;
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
): HtmlAssuranceProfile {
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
      const viewerCandidates = [...collectFiddViewers(html, viewerPattern)]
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
      const downloads: { href: string; start: number; end: number }[] = [];
      collectPdfAnchors(response.body, {
        anchor({ href }, tag, start) {
          if (readHtmlAttribute(tag, "id") === "download") downloads.push({ href, start, end: start + tag.length });
        },
      });
      if (downloads.length !== 1) {
        throw new Error("fidd-independent-assurance: download link is missing from the Widen viewer page or duplicated");
      }
      const { href, start, end } = downloads[0]!;
      const absolute = new URL(href, viewer.url).href;
      assertWidenHost(absolute, "download");
      return {
        html: response.body.slice(0, start) + `<a href="${absolute}">${FIDD_YEAR_CONTEXT_PREFIX}${viewer.year} `
          + response.body.slice(end),
        newerUnreviewedReport: newest.date > manifest.reportDate ? { reportDate: newest.date, reportUrl: newest.url } : null,
      };
    },
  };
}

export const fetchFiddIndependentAssuranceReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const params = parseLiveReserveAdapterParams("fidd-independent-assurance", config.params) as
    LiveReserveAdapterParamsByKey["fidd-independent-assurance"];
  const profile = fiddIndependentAssuranceProfile(params.viewerUrlPattern);
  return fetchIndependentAssuranceReserves(coin, config, signal, profile, params, ctx);
};
