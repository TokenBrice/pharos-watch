import { decodeUrlish, readHtmlAttribute } from "./html";
import { getIndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import type { HtmlAssuranceProfile } from "./independent-assurance-types";
import { collectPdfAnchors, decodeHtmlEntities } from "./helpers";
import { formatValidIsoDate, lastDayOfMonth, monthNumberFromLabel } from "./report-date";

// Ripple's archive uses month-only anchor labels and groups the reports under
// one heading per calendar year. The filename usually carries the year, with
// both month-day-year dates and abbreviated forms such as June'26. Some signed files
// omit it ("RLUSD Attestation Report (Sep)_Final Signed.pdf"),
// so prepareIndexHtml copies the enclosing archive year into the anchor text
// and the month-only filename is dated by that section, not by its neighbours.
const MONTH_LABEL =
  "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec";
const FILENAME_MONTH_DAY_YEAR = new RegExp(`\\b(${MONTH_LABEL})[ -]+(\\d{1,2})(?:st|nd|rd|th)?[ ,\\-]+(20\\d{2})\\b`, "i");
const FILENAME_MONTH_YEAR = new RegExp(`\\b(${MONTH_LABEL})(?:[ '\\u2019-]+(20\\d{2})|[ -]*['\\u2019](\\d{2}))\\b`, "i");
const FILENAME_MONTH = new RegExp(`\\b(${MONTH_LABEL})\\b`, "i");
const ARCHIVE_YEAR = /\b(?:19|20)\d{2}\b/;

function rlusdReportDate(href: string, text: string): string | null {
  const filename = (decodeHtmlEntities(decodeUrlish(href)).split("/").pop() ?? "").replace(/_/g, " ");
  const reviewed = getIndependentAssuranceManifest("RLUSD");
  const isReviewedUrl = new URL(href).href === new URL(reviewed.reportUrl).href;
  const fullDate = filename.match(FILENAME_MONTH_DAY_YEAR);
  const monthYear = fullDate ? null : filename.match(FILENAME_MONTH_YEAR);
  const monthLabel = fullDate?.[1] ?? monthYear?.[1] ?? filename.match(FILENAME_MONTH)?.[1];
  const yearLabel = fullDate?.[3] ?? monthYear?.[2] ?? monthYear?.[3] ?? text.match(ARCHIVE_YEAR)?.[0];
  const month = monthLabel ? monthNumberFromLabel(monthLabel) : null;
  if (!month || !yearLabel) return isReviewedUrl ? reviewed.reportDate : null;

  const year = Number(yearLabel) + (yearLabel.length === 2 ? 2000 : 0);
  if (fullDate && !formatValidIsoDate(year, month, Number(fullDate[2]))) return null;
  const archiveDate = formatValidIsoDate(year, month, lastDayOfMonth(year, month)!);
  // Archive months order discovery candidates. Only the exact reviewed PDF can
  // establish an earlier examined day within that month.
  return isReviewedUrl && archiveDate?.slice(0, 7) === reviewed.reportDate.slice(0, 7)
    ? reviewed.reportDate
    : archiveDate;
}

// Each yearly heading is followed by one grid holding that year's report
// links, so only anchors inside the grid belong to the year. Anchors outside
// every heading (and non-PDF links) keep their text unchanged and therefore
// stay undated.
function annotateArchiveSectionYears(html: string): string {
  let headingStart: number | null = null;
  let year: string | undefined;
  let gridDepth = 0;
  let cursor = 0;
  const fragments: string[] = [];
  collectPdfAnchors(html, {
    tag(tag, offset) {
      if (/^<div\b/i.test(tag)) {
        if (year) gridDepth++;
        else if (/\btext-heading2\b/.test(readHtmlAttribute(tag, "class") ?? "")) headingStart = offset + tag.length;
      } else if (/^<\/div>/i.test(tag)) {
        if (headingStart != null) {
          year = html.slice(headingStart, offset).trim().match(/^(?:19|20)\d{2}$/)?.[0];
          headingStart = null;
        } else if (gridDepth && --gridDepth === 0) year = undefined;
      }
    },
    anchor({ href, text }, tag, start, close) {
      if (!/\.pdf/i.test(href)) return;
      // Re-encode quotes after entity decoding so they cannot end the attribute.
      const url = href.replace(/"/g, "%22").replace(/'/g, "%27").replace(/</g, "%3C").replace(/>/g, "%3E");
      fragments.push(html.slice(cursor, start), `<a href="${url}">`, html.slice(start + tag.length, close));
      if (gridDepth && year && !ARCHIVE_YEAR.test(text)) fragments.push(` ${year}`);
      cursor = close;
    },
  });
  if (gridDepth) throw new Error("rlusd-independent-assurance: unterminated archive grid");
  return fragments.join("") + html.slice(cursor);
}

export const RLUSD_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  datePolicy: "reviewed-month",
  adapterName: "rlusd-independent-assurance",
  product: "RLUSD",
  profile: "rlusd-v1",
  requiredAssetCodes: ["treasury-bills", "government-mmf", "cash"],
  classifications: {
    "treasury-bills": {
      name: "U.S. Treasury bills", risk: "very-low", assetClass: "treasury-bill",
      issuerOrObligor: "United States Treasury", riskFactors: ["duration", "liquidity", "custody"], liquidityHorizon: "seven-days",
    },
    "government-mmf": {
      name: "Government money-market funds", risk: "very-low", assetClass: "money-market-fund",
      issuerOrObligor: "U.S. government money-market funds", riskFactors: ["counterparty", "liquidity", "custody"], liquidityHorizon: "one-day",
    },
    cash: {
      name: "Cash and deposit accounts", risk: "very-low", assetClass: "bank-deposit",
      issuerOrObligor: "U.S. regulated financial institutions", riskFactors: ["counterparty", "custody", "concentration"], liquidityHorizon: "immediate",
    },
  },
  isReportCandidate: (href) => /RLUSD/i.test(decodeUrlish(href)) && /(?:Reserves?|Attestation)[ _]Reports?/i.test(decodeUrlish(href)),
  reportDateFromCandidate: rlusdReportDate,
  // Candidate-scoped dating: only this profile publishes the verified reviewed
  // artifact when a non-reviewed index entry cannot be dated; the engine then
  // emits `undated-index-report-candidate` per entry instead of failing the
  // whole snapshot. The reviewed URL itself must still date to the manifest.
  prepareIndexHtml: async (html) => annotateArchiveSectionYears(html),
};
