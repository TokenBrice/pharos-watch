import { linePattern, MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  XSGD: {
    reportUrl: "https://cdn.prod.website-files.com/6119d1f2b05f8e65b1739721/6b0d2069d02f528fd6cc2caf_XSGD%20SCS%20Reserve%20Account%20Report%20(31%20October%202026).pdf",
    reportDate: "2026-10-31",
    reportAsOf: "2026-10-31T23:59:00+08:00",
    reportTimeZone: "Singapore Time (GMT+8)",
    conclusion: "unqualified",
  },
  XUSD: {
    reportUrl: "https://cdn.prod.website-files.com/6119d1f2b05f8e65b1739721/6b0d212df054333d8976760a_XUSD%20SCS%20Reserve%20Account%20Report%20(31%20Oct%202026).pdf",
    reportDate: "2026-10-31",
    reportAsOf: "2026-10-31T23:59:00+08:00",
    reportTimeZone: "Singapore Time (GMT+8)",
    conclusion: "unqualified",
  },
} as const;
const examinedInstant = /31 October 2026 at 11\.59 PM Singapore Time/i;

const XSGD_CHAINS = ["ERC20", "ZRC2", "POS", "HTS", "AVAX", "ARB", "XRP", "LAT", "BASE", "SOL", "XLAYER", "MONAD"] as const;
const XUSD_CHAINS = ["ERC20", "BEP20", "POS", "SOL", "MONAD"] as const;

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
