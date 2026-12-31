import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://files.buildwithfern.com/agora.docs.buildwithfern.com/fa62027050876d120bff4a86678521549e2bdbbe638618cc8bb0baa85718b172/docs/assets/2026%20Nov%20-%20Agora%20Dollar%20Reserve%20Report.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:00+00:00",
  reportTimeZone: "UTC (as printed in the report)",
  reportIssuedAt: "2026-12-24T23:59:00Z",
  conclusion: "unmodified",
  reportedAssetTotal: "152653062",
  computedAssetTotal: "152653061",
  reportedLiabilityTotal: "152031453",
} as const;

const totals = {
  fundSubtotal: "131132784",
  otherAssetsSubtotal: "21520279",
  totalSupply: "168997886",
  excludedAusdCreated: "16966432",
  treasurySecurities: "53171229",
  treasuryRepos: "77960697",
};

const periodChecks = {
  usTreasurySecurities: /^\s*Total U\.S\. Treasury Securities\s+(53,171,229)\s*$/im,
  usTreasuryRepos: /^\s*U\.S\. Treasury Repurchase Agreements\s+(77,960,697)\s*$/im,
  fundCash: /^\s*Cash held in the Agora Reserve Fund at regulated financial institutions\s+(857)\s*$/im,
  companyCash: /^\s*Cash held at regulated financial institutions\s+(14,815,992)\s*$/im,
  stablecoinsHeld: /^\s*Stablecoins held in segregated wallets\s+(6,704,286)\s*$/im,
  ausdInCirculationAcrossAll: /^\s*AUSD in Circulation, as defined in criteria below\s+147,437,039\s+(152,031,453)\s*$/im,
  ausdCreatedExcluded: /^\s*Total\s+168,997,886\*\s+152,031,454\*\s+(16,966,432)\s*$/im,
  reportDatesInUtc: /November 24, and November 30, 2026, at 11:59 PM\s+Coordinated/i,
  signatureDate: /New York, New York\s+December 24, 2026/i,
  reserveAssetsTotal: /^\s*Total AUSD Reserve Assets as of November 30, 2026\s+(152,653,062)\s*$/im,
  fundSubtotal: /^\s*Total Agora Reserve Fund Assets\s+(131,132,784)\s*$/im,
  otherAssetsSubtotal: /^\s*Total Other AUSD Reserve Assets\s+(21,520,279)\s*$/im,
  totalSupply: /^\s*Total\s+(168,997,886)\*\s+152,031,454\*\s+16,966,432\s*$/im,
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
      treatment: "Total supply 168,997,886 less AUSD out of circulation 16,966,432 equals 152,031,454 across the printed network totals; Management's Report prints 152,031,453 (1-unit whole-token rounding). Both network totals are adjusted for 106,082.67 frozen AUSD on Ethereum. This is excluded circulation, not an asset-netting adjustment.",
    },
  ],
  requiredText: [
    { label: "Grant Thornton", pattern: /GRANT THORNTON/i },
    { label: "AICPA attestation standards", pattern: /American Institute of Certified Public Accountants/i },
    { label: "examined assertion", pattern: /We have examined management/i },
    { label: "November report dates in UTC", pattern: periodChecks.reportDatesInUtc },
    { label: "favorable AUSD conclusion", pattern: /fairly stated, in all material respects/i },
    { label: "signature date", pattern: periodChecks.signatureDate },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "November 30 reserve assets total", expected: period.reportedAssetTotal, pattern: periodChecks.reserveAssetsTotal },
    { label: "November 30 fund subtotal", expected: totals.fundSubtotal, pattern: periodChecks.fundSubtotal },
    { label: "November 30 other assets subtotal", expected: totals.otherAssetsSubtotal, pattern: periodChecks.otherAssetsSubtotal },
    { label: "November 30 AUSD in circulation", expected: period.reportedLiabilityTotal, pattern: periodChecks.ausdInCirculationAcrossAll },
    { label: "November 30 total supply", expected: totals.totalSupply, pattern: periodChecks.totalSupply },
    { label: "November 30 excluded AUSD Created", expected: totals.excludedAusdCreated, pattern: periodChecks.ausdCreatedExcluded },
    { label: "November 30 Treasury securities", expected: totals.treasurySecurities, pattern: periodChecks.usTreasurySecurities },
    { label: "November 30 Treasury repos", expected: totals.treasuryRepos, pattern: periodChecks.usTreasuryRepos },
  ],
};
