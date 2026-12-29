import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

const issued = linePattern("USDA issued and in circulation");

const period = {
  reportUrl: "https://anzens-usda-trust-reports.s3.eu-central-1.amazonaws.com/proof-of-reserves/2026/The%20Network%20Firm_Anzens_USDA%20Proof%20of%20Reserves_2026-11.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:00Z",
  reportTimeZone: "UTC",
  conclusion: "unmodified",
  reportedAssetTotal: "4470274",
  computedAssetTotal: "4470274",
  reportedLiabilityTotal: "3929099",
} as const;

const periodChecks = {
  examinedIssuerInstant: /We have examined management of Anzens, Inc\.\u2019s \(the \u201cCompany\u201d\) assertions as of November 30, 2026,\s+23:59 UTC/,
  accountantSignature: /The Network Firm LLP\s+Miami, Florida\s+December 15, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "USDA",
  profile: "usda-v1",
  officialIndexUrl: "https://www.anzens.com/attestation",
  attestor: "The Network Firm LLP",
  engagement: "AICPA reasonable assurance examination of Anzens, Inc. management assertions over USDA circulation and reserve fair values",
  unit: "USD",
  requiredText: [
    { label: "examined issuer and instant", pattern: periodChecks.examinedIssuerInstant },
    { label: "Cardano USDA fingerprint", pattern: /asset16fq594uun90f2jajmecjcdt4jnsnq7r3jdqsw5\u201d on the Cardano network at 23:59 UTC/ },
    { label: "AICPA examination", pattern: /attestation standards established by the AICPA/ },
    { label: "opinion", pattern: /In our opinion, management\u2019s assertions are fairly stated as of the Report Date and Time, in all material\s+respects/ },
    { label: "accountant signature", pattern: periodChecks.accountantSignature },
    { label: "fund form", pattern: /book-entry shares in the Invesco Short Duration U\.S\.\s+Government Securities Fund/ },
    { label: "cash custodian", pattern: /BitGo Trust Company, Inc\. [^\n]+ to\s+safeguard fiat currency reserves/ },
  ],
  rejectedText: [
    { label: "modified opinion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  assetRows: [
    {
      code: "ustb",
      label: "Invesco Short Duration U.S. Government Securities Fund (86851T204), fair value",
      pattern: /^\s*Invesco Short Duration U\.S\. Government Securities Fund\s+86851T204\s+[\d,]+\s+\d+\.\d+\s+([\d,]+)\s*$/m,
    },
    { code: "cash", label: "U.S. Dollars", pattern: /^\s*U\.S\. Dollars\s+-\s+-\s+-\s+([\d,]+)\s*$/m },
  ],
  liabilityRows: [{ code: "cardano", label: "USDA issued and in circulation on Cardano", pattern: issued }],
  reportedTotals: [
    { label: "fair value headline", expected: period.reportedAssetTotal, pattern: linePattern("Fair Value of Reserve Assets") },
    { label: "fair value schedule", expected: period.reportedAssetTotal, pattern: linePattern("Total Fair Value of Reserve Assets:") },
    { label: "Cardano circulation", expected: period.reportedLiabilityTotal, pattern: /on the Cardano network at the Report Date\s+and Time is ([\d,]+)\./ },
  ],
};
