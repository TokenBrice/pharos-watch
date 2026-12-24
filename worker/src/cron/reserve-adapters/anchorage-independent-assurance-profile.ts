import { decodeUrlish } from "./html";
import type { HtmlAssuranceProfile } from "./independent-assurance-types";
import { formatValidIsoDate } from "./report-date";

// Anchorage publishes Deloitte's monthly USAT and USDPT examinations on
// anchorage.com/platform/usat-reserve-attestations and
// anchorage.com/platform/usdpt-reserve-attestations-anchorage-digital; the
// report links follow the same learn.anchorage.com host the USDGO manifest
// already pins. The schema.org JSON-LD on the pages is stale relative to the
// rendered anchor list, so discovery reads the anchors the page actually
// serves. Only reviewed products are registered; absent products fail closed.
function anchorageReportCandidate(product: "USAT" | "USDPT") {
  // eslint-disable-next-line security/detect-non-literal-regexp -- product is a fixed 'USAT' | 'USDPT' union, not runtime input.
  const hrefPattern = new RegExp(`${product}[-_ ]Stablecoin[-_ ]Attestation[-_ ]Report`, "i");
  return (href: string): boolean => hrefPattern.test(decodeUrlish(href));
}

export function anchorageReportDate(product: "USAT" | "USDPT" | "USDGO") {
  // eslint-disable-next-line security/detect-non-literal-regexp -- product is a fixed 'USAT' | 'USDPT' union, not runtime input.
  const fileNamePattern = new RegExp(`^(\\d{2})[.](\\d{2})[.](\\d{2})_${product}[-_ ]Stablecoin[-_ ]Attestation`, "i");
  return (href: string): string | null => {
    const fileName = decodeUrlish(new URL(href).pathname.split("/").pop() ?? "");
    const match = fileName.match(fileNamePattern);
    if (!match) return null;
    return formatValidIsoDate(2000 + Number(match[3]), Number(match[1]), Number(match[2]));
  };
}

const USAT_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  adapterName: "anchorage-independent-assurance",
  product: "USAT",
  profile: "usat-v1",
  requiredAssetCodes: ["cash", "reverse-repo"],
  classifications: {
    cash: {
      name: "Cash at major commercial banks (FDIC-insured demand deposits)",
      risk: "very-low",
      assetClass: "bank-deposit",
      issuerOrObligor: "Major U.S. commercial banks; uninsured balances above the FDIC limit are disclosed in the report",
      riskFactors: ["counterparty", "custody", "liquidity", "concentration"],
      liquidityHorizon: "immediate",
    },
    "reverse-repo": {
      name: "Reverse repurchase agreements collateralized by U.S. Treasury securities",
      risk: "very-low",
      assetClass: "repo",
      issuerOrObligor: "U.S. Treasury (collateral) via U.S. commercial banks and broker-dealers",
      riskFactors: ["counterparty", "liquidity", "custody"],
      liquidityHorizon: "one-day",
    },
  },
  isReportCandidate: anchorageReportCandidate("USAT"),
  reportDateFromCandidate: anchorageReportDate("USAT"),
};

// Western Union's USDPT rides the same monthly Deloitte flow; usdpt-v1 reviews
// the July 2026 examination, whose cash row discloses uninsured FDIC balances
// and whose money-market-funds row lists the funds by CUSIP.
export const USDPT_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  discovery: "html-anchor",
  adapterName: "anchorage-independent-assurance",
  product: "USDPT",
  profile: "usdpt-v1",
  requiredAssetCodes: ["cash", "mmf-09250c572", "mmf-46655r119"],
  classifications: {
    cash: {
      name: "Demand deposits at FDIC-insured depository institutions",
      risk: "very-low",
      assetClass: "bank-deposit",
      issuerOrObligor:
        "FDIC-insured depository institutions; uninsured balances above the FDIC limit are disclosed in the report",
      riskFactors: ["credit", "counterparty", "custody", "legal"],
      liquidityHorizon: "immediate",
    },
    "mmf-09250c572": {
      name: "Money market fund (CUSIP 09250C572)",
      risk: "low",
      assetClass: "money-market-fund",
      issuerOrObligor:
        "BlackRock Select Treasury Based Liquidity Fund, OnChain Shares (DOLXX; CUSIP 09250C572; the report lists the CUSIP only)",
      riskFactors: ["credit", "duration", "liquidity", "custody", "counterparty"],
      liquidityHorizon: "one-day",
    },
    "mmf-46655r119": {
      name: "JPMorgan JLTXX (CUSIP 46655R119)",
      risk: "low",
      coinId: "jltxx-jpmorgan",
      depType: "collateral",
      assetClass: "money-market-fund",
      issuerOrObligor:
        "JPMorgan OnChain Liquidity-Token Money Market Fund (JLTXX; CUSIP 46655R119)",
      riskFactors: ["credit", "duration", "liquidity", "custody", "counterparty"],
      liquidityHorizon: "one-day",
    },
  },
  isReportCandidate: anchorageReportCandidate("USDPT"),
  reportDateFromCandidate: anchorageReportDate("USDPT"),
};

export const ANCHORAGE_ASSURANCE_PROFILES: Record<"USAT" | "USDPT", HtmlAssuranceProfile> = {
  USAT: USAT_INDEPENDENT_ASSURANCE_PROFILE,
  USDPT: USDPT_INDEPENDENT_ASSURANCE_PROFILE,
};

