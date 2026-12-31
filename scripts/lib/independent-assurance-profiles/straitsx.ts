import { linePattern, MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  XSGD: {
    reportUrl: "https://cdn.prod.website-files.com/6119d1f2b05f8e65b1739721/6b336632776418ddf9b21d00_XSGD_SCS_Reserve_Account_Report_(30_November_2026).pdf",
    reportDate: "2026-11-30",
    reportAsOf: "2026-11-30T23:59:00+08:00",
    reportTimeZone: "Singapore Time (GMT+8)",
    conclusion: "unqualified",
  },
  XUSD: {
    reportUrl: "https://cdn.prod.website-files.com/6119d1f2b05f8e65b1739721/6b3366a4fab3f0a39654d4c8_XUSD_SCS_Reserve_Account_Report_(30_Nov_2026).pdf",
    reportDate: "2026-11-30",
    reportAsOf: "2026-11-30T23:59:00+08:00",
    reportTimeZone: "Singapore Time (GMT+8)",
    conclusion: "unqualified",
  },
} as const;
const examinedInstant = /30 November 2026 at 11\.59 PM Singapore Time/i;

// Both November reports print zero Monad circulation, asserted in requiredText.
// A positive Monad supply fails extraction until it returns as a liability row.
const XSGD_CHAINS = ["ERC20", "ZRC2", "POS", "HTS", "AVAX", "ARB", "XRP", "LAT", "BASE", "SOL", "XLAYER"] as const;
const XUSD_CHAINS = ["ERC20", "BEP20", "POS", "SOL"] as const;

export function straitsxProfile(
  product: "XSGD" | "XUSD",
  unit: "SGD" | "USD",
  assetTotal: string,
  liabilityTotal: string,
): CompilerProfile {
  const xsgd = product === "XSGD";
  return {
    product,
    profile: "straitsx-v1",
    officialIndexUrl: `https://www.straitsx.com/${product.toLowerCase()}`,
    ...period[product],
    attestor: "KK Yap & Associates",
    engagement: "Independent accountant's reasonable-assurance examination under SSAE 3000 (Revised)",
    unit,
    assetRows: xsgd
      ? [
          { code: "cash", label: "Cash", pattern: linePattern("Cash") },
          { code: "short-dated-government-or-repo", label: "Bonds or notes denominated in SGD with no more than three months residual maturity or eligible overnight reverse repos", pattern: /^\s*Bonds or notes denominated in SGD[^\n]*?\s+([0-9][0-9,]*)\s*$/im },
        ]
      : [
          { code: "cash", label: "Cash", pattern: linePattern("Cash") },
          { code: "fixed-deposits", label: "Fixed Deposits", pattern: linePattern("Fixed Deposits") },
          { code: "short-dated-government-or-repo", label: "U.S. Treasury or eligible overnight reverse-repo instruments", pattern: /^\s*Bonds or notes denominated in USD[^\n]*?\s+([0-9][0-9,]*)\s*$/im },
        ],
    liabilityRows: (xsgd ? XSGD_CHAINS : XUSD_CHAINS).map((chain) => ({
      code: chain.toLowerCase(),
      label: `${product} ${chain} circulation`,
      pattern: linePattern(`${product} \\(${chain}\\)`),
    })),
    requiredText: [
      { label: "KK Yap & Associates", pattern: /KK YAP & ASSOCIATES/i },
      { label: "SSAE 3000", pattern: /SSAE\)?\s*3000/i },
      { label: "reasonable assurance", pattern: /reasonable assurance/i },
      { label: `${product} report date`, pattern: examinedInstant },
      { label: `${product} zero Monad circulation`, pattern: new RegExp(`^\\s*${product} \\(MONAD\\)\\d*\\s+0\\s*$`, "m") },
      { label: "favorable StraitsX conclusion", pattern: /in our opinion[\s\S]*fairly stated/i },
    ],
    rejectedText: [
      { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
    ],
    reportedTotals: [
      { label: `${product} circulation total`, expected: liabilityTotal.replace(/,/g, ""), pattern: linePattern(`A\\. Total par value1 of ${product} in circulation`) },
      { label: `${product} reserve total`, expected: assetTotal.replace(/,/g, ""), pattern: linePattern("B\\. Marked-to-market value of Reserve Assets held in a trust account") },
    ],
    reportedAssetTotal: assetTotal.replace(/,/g, ""),
    computedAssetTotal: assetTotal.replace(/,/g, ""),
    reportedLiabilityTotal: liabilityTotal.replace(/,/g, ""),
  };
}
