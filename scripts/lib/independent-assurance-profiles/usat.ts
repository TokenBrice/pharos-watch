import { MODIFIED_OPINION_PATTERN, scheduleAmountPattern, type CompilerProfile } from "./shared";


const period = {
  reportUrl: "https://learn.anchorage.com/11.30.26_USAT-Stablecoin-Attestation-Report.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:59Z",
  reportTimeZone: "UTC",
  reportIssuedAt: "2026-12-18T23:59:00Z",
  conclusion: "unmodified",
  reportedAssetTotal: "175340157",
  computedAssetTotal: "175340157",
  reportedLiabilityTotal: "174644408",
} as const;

const periodChecks = {
  reportDate: /November 30, 2026, at 11:59:59 PM Coordinated Universal Time/i,
  accountantSignatureDate: /December 18, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "USAT",
  profile: "usat-v1",
  officialIndexUrl: "https://www.anchorage.com/platform/usat-reserve-attestations",
  attestor: "Deloitte & Touche LLP",
  attestorIdentification: {
    method: "reviewed-inference",
    evidence: [
      "The November report's rendered first page names Deloitte & Touche LLP on the letterhead and bears its handwritten signature; reviewed visually on 2026-12-30.",
      "The letterhead is an image and the examiner name is absent from the Poppler text extraction.",
    ],
    reReviewTrigger: "Re-review the rendered letterhead and signature for each new report or if the examiner identity changes.",
  },
  engagement: "Independent accountant's examination under AICPA attestation standards",
  unit: "USD",
  assetRows: [
    { code: "cash", label: "Cash", pattern: scheduleAmountPattern("Schedule II:", "Cash") },
    { code: "reverse-repo", label: "Reverse repurchase agreements collateralized by U.S. Treasury securities, at fair value", pattern: scheduleAmountPattern("Schedule II:", "Reverse repurchase agreements collateralized by U\\.S\\. Treasury securities,") },
  ],
  liabilityRows: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "ethereum", label: "Ethereum USAT redeemable tokens", pattern: /^\s*f\.?\s+Total USAT redeemable tokens\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "celo", label: "Celo USAT redeemable tokens", pattern: /^\s*f\.?\s+Total USAT redeemable tokens\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "avalanche", label: "Avalanche USAT redeemable tokens", pattern: /^\s*f\.?\s+Total USAT redeemable tokens\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im },
  ],
  requiredText: [
    { label: "AICPA attestation standards", pattern: /attestation standards established by the American[\s\S]*Institute of Certified Public Accountants[\s\S]*AICPA/i },
    { label: "USAT November 2026 report date", pattern: periodChecks.reportDate },
    { label: "favorable examination conclusion", pattern: /fairly stated, in all[\s\S]{0,120}?material respects/i },
    { label: "independent accountant's report", pattern: /Independent Accountant(?:’|')s Report/i },
    { label: "USAT Schedule I", pattern: /Schedule I: Total USAT Natively Minted Tokens/i },
    { label: "USAT Schedule II", pattern: /Schedule II: Composition of Reserve Assets/i },
    { label: "USAT Schedule III", pattern: /Schedule III: Comparison Between the Reserve Assets/i },
    { label: "USAT accountant signature date", pattern: periodChecks.accountantSignatureDate },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "USAT redeemable token total", expected: period.reportedLiabilityTotal, pattern: /^\s*Total USAT redeemable tokens outstanding\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
    { label: "USAT reserve asset total", expected: period.reportedAssetTotal, pattern: scheduleAmountPattern("Schedule II:", "Total") },
  ],
};
