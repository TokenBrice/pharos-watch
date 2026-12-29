import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://files.buildwithfern.com/agora.docs.buildwithfern.com/d631edda5c3898c419ed023261d22491d81df87e6c9a600f5d15ecd765183b5a/docs/assets/2026%20Oct%20-%20Agora%20Dollar%20Reserve%20Report.pdf",
  reportDate: "2026-10-31",
  reportAsOf: "2026-10-31T23:59:00+00:00",
  reportTimeZone: "UTC (as printed in the report)",
  reportIssuedAt: "2026-11-30T23:59:00Z",
  conclusion: "unmodified",
  reportedAssetTotal: "149579515",
  computedAssetTotal: "149579516",
  reportedLiabilityTotal: "148916181",
  // Pages 2-9 use vector-outlined glyphs with no embedded text layer.
  reviewedImageExtraction: {
    reportSha256: "d631edda5c3898c419ed023261d22491d81df87e6c9a600f5d15ecd765183b5a",
    reportByteLength: 2673343,
    normalizedTextSha256: "c22517866d36874d5ab617b490d5a5f39dba912200fe550ee8161c21fec91d1c",
    pageCount: 9,
    tool: "Poppler pdftotext -layout; rendered pages 2-9 checked visually (vector-outlined glyphs) and October 31 schedules reconciled to Management's Report",
    text: [
      "Reviewed October 31, 2026 visual schedule transcription (pages 2, 5, 6, 8, 9)",
      "October 31, 2026 149,579,515",
      "Total U.S. Treasury Securities 48,818,649",
      "U.S. Treasury Repurchase Agreements 84,930,410",
      "Cash held in the Agora Reserve Fund at regulated financial institutions 3,212",
      "Total Agora Reserve Fund Assets 133,752,270",
      "Cash held at regulated financial institutions 12,630,641",
      "Stablecoins held in segregated wallets 3,196,604",
      "Total Other AUSD Reserve Assets 15,827,245",
      "Total AUSD Reserve Assets as of October 31, 2026 149,579,515",
      "Total 176,104,046 148,916,181 27,187,864",
    ].join("\n"),
  },
} as const;

const totals = {
  fundSubtotal: "133752270",
  otherAssetsSubtotal: "15827245",
  totalSupply: "176104046",
  excludedAusdCreated: "27187864",
  treasurySecurities: "48818649",
  treasuryRepos: "84930410",
};

const periodChecks = {
  usTreasurySecurities: /^\s*Total U\.S\. Treasury Securities\s+(48,818,649)\s*$/im,
  usTreasuryRepos: /^\s*U\.S\. Treasury Repurchase Agreements\s+(84,930,410)\s*$/im,
  fundCash: /^\s*Cash held in the Agora Reserve Fund at regulated financial institutions\s+(3,212)\s*$/im,
  companyCash: /^\s*Cash held at regulated financial institutions\s+(12,630,641)\s*$/im,
  stablecoinsHeld: /^\s*Stablecoins held in segregated wallets\s+(3,196,604)\s*$/im,
  ausdInCirculationAcrossAll: /^\s*Total\s+176,104,046\s+(148,916,181)\s+27,187,864\s*$/im,
  ausdCreatedExcluded: /^\s*Total\s+176,104,046\s+148,916,181\s+(27,187,864)\s*$/im,
  reportDatesInUtc: /October 14, and October 31, 2026, at 11:59 PM\s+Coordinated/i,
  signatureDate: /November 30, 2026/i,
  reserveAssetsTotal: /^\s*Total AUSD Reserve Assets as of October 31, 2026\s+(149,579,515)\s*$/im,
  fundSubtotal: /^\s*Total Agora Reserve Fund Assets\s+(133,752,270)\s*$/im,
  otherAssetsSubtotal: /^\s*Total Other AUSD Reserve Assets\s+(15,827,245)\s*$/im,
  totalSupply: /^\s*Total\s+(176,104,046)\s+148,916,181\s+27,187,864\s*$/im,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "AUSD",
  profile: "ausd-v1",
  officialIndexUrl: "https://docs.agora.finance/developer/transparency",
  attestor: "Grant Thornton LLP",
  engagement: "Independent certified public accountants' examination under AICPA attestation standards",
  unit: "USD",
  assetRows: [
    {
      code: "us-treasury-securities",
      label: "Short-dated U.S. Treasury securities held in the Agora Reserve Fund",
      pattern: periodChecks.usTreasurySecurities,
    },
    {
      code: "us-treasury-repos",
      label: "Overnight U.S. Treasury repurchase agreements held in the Agora Reserve Fund",
      pattern: periodChecks.usTreasuryRepos,
    },
    {
      code: "fund-cash",
      label: "Cash held in the Agora Reserve Fund at regulated financial institutions",
      pattern: periodChecks.fundCash,
    },
    {
      code: "company-cash",
      label: "Cash held by Agora Bermuda Limited at regulated financial institutions",
      pattern: periodChecks.companyCash,
    },
    {
      code: "stablecoins",
      label: "U.S. dollar stablecoins held in segregated wallets",
      pattern: periodChecks.stablecoinsHeld,
    },
  ],
  liabilityRows: [
    {
      code: "ausd-in-circulation",
      label: "AUSD in circulation across all AUSD Approved Blockchains",
      pattern: periodChecks.ausdInCirculationAcrossAll,
    },
  ],
  adjustments: [
    {
      code: "ausd-created-excluded",
      kind: "excluded-circulation",
      label: "AUSD Created: minted but not distributed, excluded from circulation",
      pattern: periodChecks.ausdCreatedExcluded,
      treatment: "Total supply 176,104,046 less AUSD Created solely custodied by the Company 27,187,864 equals 148,916,181 in circulation (with a 1-unit whole-token rounding difference across printed network totals). This is excluded circulation, not an asset-netting adjustment.",
    },
  ],
  requiredText: [
    { label: "Grant Thornton", pattern: /GRANT THORNTON/i },
    { label: "AICPA attestation standards", pattern: /American Institute of Certified Public Accountants/i },
    { label: "examined assertion", pattern: /We have examined management/i },
    { label: "October report dates in UTC", pattern: periodChecks.reportDatesInUtc },
    { label: "favorable AUSD conclusion", pattern: /fairly stated, in all material respects/i },
    { label: "signature date", pattern: periodChecks.signatureDate },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "October 31 reserve assets total", expected: period.reportedAssetTotal, pattern: periodChecks.reserveAssetsTotal },
    { label: "October 31 fund subtotal", expected: totals.fundSubtotal, pattern: periodChecks.fundSubtotal },
    { label: "October 31 other assets subtotal", expected: totals.otherAssetsSubtotal, pattern: periodChecks.otherAssetsSubtotal },
    { label: "October 31 AUSD in circulation", expected: period.reportedLiabilityTotal, pattern: periodChecks.ausdInCirculationAcrossAll },
    { label: "October 31 total supply", expected: totals.totalSupply, pattern: periodChecks.totalSupply },
    { label: "October 31 excluded AUSD Created", expected: totals.excludedAusdCreated, pattern: periodChecks.ausdCreatedExcluded },
    { label: "October 31 Treasury securities", expected: totals.treasurySecurities, pattern: periodChecks.usTreasurySecurities },
    { label: "October 31 Treasury repos", expected: totals.treasuryRepos, pattern: periodChecks.usTreasuryRepos },
  ],
};
