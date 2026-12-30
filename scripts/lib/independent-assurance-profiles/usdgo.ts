import { MODIFIED_OPINION_PATTERN, linePattern, scheduleAmountPattern, type CompilerProfile } from "./shared";


const period = {
  reportUrl: "https://learn.anchorage.com/11.30.26_USDGO-Stablecoin-Attestation-Report.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:59Z",
  reportTimeZone: "UTC",
  reportIssuedAt: "2026-12-18T23:59:00Z",
  conclusion: "unmodified",
  reportedAssetTotal: "954067049",
  computedAssetTotal: "954067049",
  reportedLiabilityTotal: "949516613",
} as const;

const periodChecks = {
  reportDate: /November 30, 2026[\s\S]*11:59:59 PM Coordinated Universal Time/i,
  accountantSignatureDate: /December 18, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "USDGO",
  profile: "usdgo-v1",
  officialIndexUrl: "https://www.anchorage.com/platform/usdgo-reserve-attestations",
  attestor: "Deloitte & Touche LLP",
  engagement: "Independent accountant's examination under AICPA attestation standards",
  unit: "USD",
  assetRows: [
    { code: "cash", label: "Cash", pattern: linePattern("Cash") },
    { code: "buidl", label: "BUIDL at fair value", pattern: linePattern("BUIDL, at fair value") },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "stbxx", label: "STBXX money market fund (CUSIP 38151N205)", pattern: /^\s*a\.\s+38151N205\s+N\/A\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "jltxx", label: "JLTXX money market fund (CUSIP 46655R119)", pattern: /^\s*b\.\s+46655R119\s+N\/A\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
    { code: "treasury-bills", label: "U.S. Treasury bills at net asset value", pattern: linePattern("U\\.S\\. Treasury bills, at net asset value") },
  ],
  liabilityRows: [
    {
      code: "solana",
      label: "Solana USDGO redeemable tokens",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*a\.\s+Total USDGO natively minted tokens\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im,
    },
    {
      code: "morph",
      label: "Morph USDGO redeemable tokens",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*a\.\s+Total USDGO natively minted tokens\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im,
    },
    {
      code: "ethereum",
      label: "Ethereum USDGO redeemable tokens",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /^\s*a\.\s+Total USDGO natively minted tokens\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im,
    },
  ],
  requiredText: [
    { label: "AICPA attestation standards", pattern: /American Institute of Certi(?:f|ﬁ)ied Public Accountants[\s\S]*AICPA/i },
    { label: "USDGO November 2026 report date", pattern: periodChecks.reportDate },
    { label: "USDGO accountant signature date", pattern: periodChecks.accountantSignatureDate },
    { label: "favorable examination conclusion", pattern: /fairly stated, in all[\s\S]{0,120}?material respects/i },
    { label: "USDGO Schedule I", pattern: /Schedule I: Total USDGO Natively Minted Tokens/i },
    { label: "USDGO Schedule II", pattern: /Schedule II: Composition of Reserve Assets/i },
    { label: "USDGO Schedule III", pattern: /Schedule III: Comparison Between the Reserve Assets/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "USDGO redeemable token total", expected: period.reportedLiabilityTotal, pattern: /^\s*Total USDGO redeemable tokens outstanding\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)(?:\s+\(Schedule I\))?\s*$/im },
    { label: "USDGO reserve asset total", expected: period.reportedAssetTotal, pattern: scheduleAmountPattern("Schedule II:", "Total") },
  ],
};
