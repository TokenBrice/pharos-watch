import { type CompilerProfile } from "./shared";

// Use the later of the two examined instants in the signed report.
export const PROFILE: CompilerProfile = {
  product: "CADD",
  profile: "cadd-v1",
  officialIndexUrl: "https://tetradg.com/cadd-reserve-attestations/",
  reportUrl: "https://drive.google.com/uc?export=download&id=1hfMxJ8EKihV395bAgHhZYtxhFvQ3oDwr&name=attestation.pdf",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T23:59:00Z",
  reportTimeZone: "UTC (as printed in the report)",
  reportIssuedAt: "2026-11-20T23:59:00Z",
  attestor: "Baker Tilly WM LLP",
  engagement: "Independent reasonable assurance engagement under Canadian Standard on Assurance Engagements (CSAE) 3000",
  conclusion: "unmodified",
  unit: "CAD",
  assetRows: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "cad-cash", label: "Canadian Dollar Cash", pattern: /As of October 30, 2026[\s\S]*?Canadian Dollar Cash\s+100%\s+\$([0-9][0-9,]*(?:\.[0-9]+)?)/ },
  ],
  liabilityRows: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "base-solana-arc-tempo-ethereum", label: "CADD in Circulation (Base, Solana, Arc, Tempo and Ethereum supply net of exclusions defined in the report)", pattern: /^\s*CADD in Circulation\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
  ],
  requiredText: [
    { label: "Baker Tilly examiner", pattern: /Baker Tilly WM LLP/i },
    { label: "CSAE 3000 engagement", pattern: /CSAE\)\s*3000/i },
    { label: "October 30 examined instant", pattern: /October 30, 2026 11:59 p\.m\. Coordinated\s+Universal Time/i },
    { label: "unmodified reasonable assurance opinion", pattern: /prepared, in all material respects, in accordance with the applicable\s+criteria/i },
    { label: "report signed November 20 2026", pattern: /November 20, 2026/i },
    { label: "circulation spans Base, Solana, Arc, Tempo and Ethereum", pattern: /Base, Solana, Arc,\s+Tempo and Ethereum chains/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "October 30 total reserve assets", expected: "2114306.37", pattern: /As of October 30, 2026[\s\S]*?Total CADD Reserve Assets\s+100%\s+\$([0-9][0-9,]*(?:\.[0-9]+)?)/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "October 30 CADD in Circulation", expected: "2103529.34", pattern: /^\s*CADD in Circulation\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "October 30 Fair Value of Assets", expected: "2114306.37", pattern: /^\s*Fair Value of Assets\s+[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "October 23 Fair Value of Assets", expected: "2080431.37", pattern: /^\s*Fair Value of Assets\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im },
  ],
  reportedAssetTotal: "2114306.37",
  computedAssetTotal: "2114306.37",
  reportedLiabilityTotal: "2103529.34",
};
