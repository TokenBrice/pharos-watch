import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://cdn.sanity.io/files/ior4a5y3/production/d64cae000667fdbce0e5777528cd99f7fde08cb4.pdf/RLUSD%20Attestation%20Report%20-%20Nov%2726_Final.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T22:00:00Z",
  reportTimeZone: "America/New_York (5:00pm Eastern Time; EST, UTC-05:00)",
  reportIssuedAt: "2026-12-18T00:00:00Z",
  conclusion: "unmodified",
  // Gross holdings: the three asset rows before the $5,000,000 timing deduction.
  // The report prints only the net Market Value, pinned in `netMarketValue`.
  reportedAssetTotal: "2874471047",
  computedAssetTotal: "2874471047",
  reportedLiabilityTotal: "2723179293",
  // Page six's asset table and page three's Deloitte signature are images.
  reviewedImageExtraction: {
    reportSha256: "f87c64d55cbda2f8f6976e84bffbbad102ec04d4c04ab64b4f23d7419410281a",
    reportByteLength: 408115,
    normalizedTextSha256: "a14310d2f2dcdd2690905d0169ed891574d8199639409b072128c5fda9563e92",
    pageCount: 6,
    tool: "Poppler pdftotext -layout; rendered pages 3 and 6 checked visually, and the November 30 image column, including its negative timing adjustment, reconciled to the printed text-layer totals",
    text: "Signed by Deloitte & Touche LLP\nReviewed November 30 image column\nU.S. Treasury bills 1,938,368,999\nGovernment money-market funds 559,637,223\nCash and deposit accounts 376,464,825\nAdjustments due to timing (5,000,000)\nImage total Market Value of the Reserve 2,869,471,047",
  },
} as const;

const netMarketValue = "2869471047";

const periodChecks = {
  report: /RLUSD Reserve Report\s+November 2026/,
  examinedInstants: /November 9, 2026, and November 30,\s+2026, at 5:00pm Eastern Time/,
  examinedColumnOrder: /November 9, 2026\s+November 30, 2026/,
  signatureDate: /December 18, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "RLUSD",
  profile: "rlusd-v1",
  officialIndexUrl: "https://ripple.com/products/stablecoin/transparency/",
  attestor: "Deloitte & Touche LLP",
  engagement: "AICPA attestation standards examination providing reasonable assurance over management’s RLUSD Reserve Report assertion, including reserve market value by asset class and outstanding stablecoin units",
  unit: "USD",
  assetRows: [
    { code: "treasury-bills", label: "U.S. Treasury bills", pattern: linePattern("U\\.S\\. Treasury bills") },
    { code: "government-mmf", label: "Government money-market funds", pattern: linePattern("Government money-market funds") },
    { code: "cash", label: "Cash and deposit accounts", pattern: linePattern("Cash and deposit accounts") },
  ],
  liabilityRows: [
    { code: "outstanding-rlusd", label: "Outstanding RLUSD across NYDFS-approved XRPL, Ethereum, Base, Unichain, Optimism, Ink, Robinhood and XRPL EVM Sidechain networks", pattern: /^\s*Outstanding Stablecoin Units\s+[0-9,]+\s+([0-9,]+)\s*$/m },
  ],
  adjustments: [
    {
      code: "timing-adjustment",
      label: "Adjustments due to timing (November 30 image column)",
      pattern: /^\s*Adjustments due to timing\s+(\([0-9,]+\))\s*$/m,
      kind: "net-other-assets",
      treatment: "Deducted from gross holdings to reach the reported Market Value of the Reserve: RLUSD purchased but not yet minted and/or redeemed but not yet paid. Not a reserve asset.",
    },
  ],
  normalizeAmount: (raw) => raw.replace(/^\(/, "-").replace(/[$,)\s]/g, ""),
  requiredText: [
    { label: "RLUSD November report", pattern: periodChecks.report },
    { label: "Standard Custody issuer", pattern: /Standard Custody & Trust Company, LLC/ },
    { label: "examined instants", pattern: periodChecks.examinedInstants },
    { label: "examined column order", pattern: periodChecks.examinedColumnOrder },
    { label: "AICPA examination", pattern: /attestation standards established by the American\s+Institute of Certified Public Accountants \(AICPA\)/ },
    { label: "favorable conclusion", pattern: /In our opinion,[\s\S]*?fairly stated, in all material respects/ },
    { label: "complete approved network scope", pattern: /NYDFS-approved blockchain networks include XRPL, Ethereum, Base, Unichain, Optimism, Ink, Robinhood and the XRPL\s+EVM Sidechain/ },
    { label: "Deloitte signature", pattern: /Signed by Deloitte & Touche LLP/ },
    { label: "signature date", pattern: periodChecks.signatureDate },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: MODIFIED_OPINION_PATTERN }],
  reportedTotals: [
    { label: "outstanding RLUSD", expected: period.reportedLiabilityTotal, pattern: /^\s*Outstanding Stablecoin Units\s+[0-9,]+\s+([0-9,]+)\s*$/m },
    { label: "net market value of reserve", expected: netMarketValue, pattern: /^\s*Market value of the Reserves\s+\$\s*[0-9,]+\s+\$\s*([0-9,]+)\s*$/m },
    { label: "image net reserve total", expected: netMarketValue, pattern: linePattern("Image total Market Value of the Reserve") },
  ],
};
