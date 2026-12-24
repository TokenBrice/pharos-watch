import { decodeUrlish } from "./html";
import { ASSURANCE_RECONCILIATION_TOLERANCES } from "@shared/lib/independent-assurance-tolerances";
import type { HtmlAssuranceProfile } from "./independent-assurance-types";
import { formatValidIsoDate, lastDayOfMonth } from "./report-date";

const AUDD_ASSURANCE_PATH = /^\/documents\/assurance\/(20\d{2})-(0[1-9]|1[0-2])-agreed-upon-procedures\.pdf$/i;

function isAuddAssurancePath(href: string): boolean {
  return AUDD_ASSURANCE_PATH.test(new URL(href, "https://www.audd.digital").pathname);
}

// AUDD's monthly William Buck ASRS 4400 report is an agreed-upon-procedures
// engagement ("not an assurance engagement; we do not express an opinion or an
// assurance conclusion"), so the adapter publishes through the
// static-validated / issuer-attested descriptor rather than the independent
// class of its AUDX sibling.
export const AUDD_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  deduplicateByUrl: isAuddAssurancePath,
  adapterName: "audd-independent-assurance",
  product: "AUDD",
  profile: "audd-v1",
  requiredAssetCodes: ["banking-circle", "westpac"],
  classifications: {
    "banking-circle": {
      name: "AUD cash at Banking Circle (AUDC Reserve Account)",
      risk: "very-low",
      assetClass: "bank-deposit",
      issuerOrObligor: "Banking Circle S.A.",
      riskFactors: ["counterparty", "custody", "liquidity", "concentration"],
      liquidityHorizon: "immediate",
    },
    westpac: {
      name: "AUD cash at Westpac under the AMAL Bare Trust",
      risk: "very-low",
      assetClass: "bank-deposit",
      issuerOrObligor: "Westpac Banking Corporation via AMAL Trustees Pty Ltd ATF AMAL Bare Trust",
      riskFactors: ["counterparty", "custody", "liquidity", "concentration"],
      liquidityHorizon: "immediate",
    },
  },
  reconciliation: ASSURANCE_RECONCILIATION_TOLERANCES.AUDD,
  isReportCandidate: (href) =>
    isAuddAssurancePath(href) || /Agreed[+_-]upon[+_-]procedures[+_-]report/i.test(decodeUrlish(href)),
  reportDateFromCandidate: auddReportDate,
};

const AUDD_REPORT_MONTHS: Readonly<Record<string, number>> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function auddReportDate(href: string): string | null {
  const pathname = new URL(href).pathname;
  const datedPath = pathname.match(AUDD_ASSURANCE_PATH);
  if (datedPath) {
    const year = Number(datedPath[1]);
    const month = Number(datedPath[2]);
    return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!);
  }
  const fileName = decodeUrlish(pathname.split("/").pop() ?? "");
  const match = fileName.match(/report[+_-]?([A-Za-z]{3,4})[+._-]?(?:20)?(\d{2})_?\.pdf$/i);
  if (!match) return null;
  const month = AUDD_REPORT_MONTHS[match[1].toLowerCase()];
  const year = 2000 + Number(match[2]);
  if (!month) return null;
  return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!);
}

