import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://learn.anchorage.com/11.30.26_USDPT-Stablecoin-Attestation-Report.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:59Z",
  reportTimeZone: "Coordinated Universal Time (as printed: November 30, 2026 at 11:59:59 PM UTC)",
  conclusion: "unmodified",
  reportedAssetTotal: "22594536",
  computedAssetTotal: "22594536",
  reportedLiabilityTotal: "22473301",
} as const;

const periodChecks = {
  reportDateTime: /November 30, 2026, at 11:59:59 PM Coordinated Universal Time/,
  reportSignatureDate: /December 18, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "USDPT",
  profile: "usdpt-v1",
  officialIndexUrl: "https://www.anchorage.com/platform/usdpt-reserve-attestations-anchorage-digital",
  attestor: "Deloitte & Touche LLP",
  engagement: "Independent accountant's examination under AICPA attestation standards (reasonable assurance)",
  unit: "USD",
  assetRows: [
    {
      code: "cash",
      label: "Cash in FDIC-insured demand deposit accounts at major commercial banks",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*Cash\s+\$([\d,]+(?:\.\d{2})?)\s*$/m,
    },
    {
      code: "mmf-09250c572",
      label: "Money market fund (CUSIP 09250C572), at net asset value",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*a\.\s+09250C572\s+N\/A\s+\$([\d,]+(?:\.\d{2})?)\s*$/m,
    },
    {
      code: "mmf-46655r119",
      label: "JPMorgan JLTXX money market fund (CUSIP 46655R119), at net asset value",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*b\.\s+46655R119\s+N\/A\s+\$([\d,]+(?:\.\d{2})?)\s*$/m,
    },
  ],
  liabilityRows: [
    {
      code: "solana",
      label: "Solana USDPT redeemable tokens outstanding",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*d\.\s+Total USDPT redeemable tokens outstanding\s+([\d,]+(?:\.\d{2})?)\s*$/m,
    },
  ],
  requiredText: [
    { label: "AICPA attestation standards", pattern: /American Institute of Certified Public Accountants \(AICPA\)/ },
    { label: "report date and time", pattern: periodChecks.reportDateTime },
    { label: "reasonable assurance", pattern: /reasonable assurance/ },
    { label: "favorable opinion", pattern: /In our opinion[\s\S]*?fairly stated, in all material respects/ },
    { label: "report signature date", pattern: periodChecks.reportSignatureDate },
    { label: "no nonredeemable tokens", pattern: /There are no temporary or permanent USDPT nonredeemable tokens\./ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "USDPT reserve assets total", expected: period.reportedAssetTotal, pattern: /^\s*Total reserve assets in United States Dollar\s+([\d,]+(?:\.\d{2})?)\s*$/m },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "USDPT redeemable tokens total", expected: period.reportedLiabilityTotal, pattern: /^\s*Total USDPT redeemable tokens outstanding\s+([\d,]+(?:\.\d{2})?)\s*$/m },
  ],
};
