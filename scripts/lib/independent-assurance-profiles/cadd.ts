import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

// Use the later of the two examined instants in the signed report.
const period = {
  reportUrl: "https://drive.google.com/uc?export=download&id=1SlpsXru5rr0ZVU5RRMJGDWGhxS0KDb_o&name=attestation.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:00Z",
  reportTimeZone: "UTC (as printed in the report)",
  reportIssuedAt: "2026-12-17T23:59:00Z",
  conclusion: "unmodified",
  reportedAssetTotal: "18949749.55",
  computedAssetTotal: "18949749.55",
  reportedLiabilityTotal: "18938972.52",
} as const;

const totals = {
  fairValueAssets: "5419211.65",
};

const periodChecks = {
  canadianDollarCash: /As of November 30, 2026[\s\S]*?Canadian Dollar Cash\s+100%\s+\$([0-9][0-9,.]*)/,
  examinedInstant: /November 30, 2026 11:59 p\.m\. Coordinated\s+Universal Time/i,
  reportSigned: /December 17, 2026/i,
  totalReserveAssets: /As of November 30, 2026[\s\S]*?Total CADD Reserve Assets\s+100%\s+\$([0-9][0-9,.]*)/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "CADD",
  profile: "cadd-v1",
  officialIndexUrl: "https://tetradg.com/cadd-reserve-attestations/",
  attestor: "Baker Tilly WM LLP",
  engagement: "Independent reasonable assurance engagement under Canadian Standard on Assurance Engagements (CSAE) 3000",
  unit: "CAD",
  assetRows: [
    { code: "cad-cash", label: "Canadian Dollar Cash", pattern: periodChecks.canadianDollarCash },
  ],
  liabilityRows: [
    { code: "base-solana-arc-tempo-ethereum", label: "CADD in Circulation (Base, Solana, Arc, Tempo and Ethereum supply net of exclusions defined in the report)", pattern: /^\s*CADD in Circulation\s+[0-9][0-9,.]*\s+([0-9][0-9,.]*)\s*$/im },
  ],
  requiredText: [
    { label: "Baker Tilly examiner", pattern: /Baker Tilly WM LLP/i },
    { label: "CSAE 3000 engagement", pattern: /CSAE\)\s*3000/i },
    { label: "November 30 examined instant", pattern: periodChecks.examinedInstant },
    { label: "unmodified reasonable assurance opinion", pattern: /prepared, in all material respects, in accordance with the applicable\s+criteria/i },
    { label: "report signed December 17 2026", pattern: periodChecks.reportSigned },
    { label: "circulation spans Base, Solana, Arc, Tempo and Ethereum", pattern: /Base, Solana, Arc,\s+Tempo and Ethereum chains/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "November 30 total reserve assets", expected: period.reportedAssetTotal, pattern: periodChecks.totalReserveAssets },
    { label: "November 30 CADD in Circulation", expected: period.reportedLiabilityTotal, pattern: /^\s*CADD in Circulation\s+[0-9][0-9,.]*\s+([0-9][0-9,.]*)\s*$/im },
    { label: "November 30 Fair Value of Assets", expected: period.reportedAssetTotal, pattern: /^\s*Fair Value of Assets\s+[0-9][0-9,.]*\s+([0-9][0-9,.]*)\s*$/im },
    { label: "November 17 Fair Value of Assets", expected: totals.fairValueAssets, pattern: /^\s*Fair Value of Assets\s+([0-9][0-9,.]*)\s+[0-9][0-9,.]*\s*$/im },
  ],
};
