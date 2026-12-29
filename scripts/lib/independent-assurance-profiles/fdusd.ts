import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://cdn.prod.website-files.com/675ab99bf1f7ea944d49a55b/6b21f7d1397859527edc7908_ISAE3000%20-%20Attestation%20Report%20on%20Reserves%20Account%20Nov%202026)%20-%20Final.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T21:00:00-05:00",
  reportTimeZone: "Eastern Time (standard time, UTC-5; the report also prints 1 December 2026 at 10:00am HKT)",
  reportIssuedAt: "2026-12-14T23:59:00+08:00",
  conclusion: "nothing-came-to-attention",
  reportedAssetTotal: "279505121.85",
  computedAssetTotal: "279505121.85",
  reportedLiabilityTotal: "278330633.31",
} as const;

const periodChecks = {
  reportDateTime: /30 November 2026 at 9:00pm Eastern Time/,
  hktCrossReference: /1 December 2026 at 10:00am Hong Kong Time/,
  attestorReportDate: /Hong Kong,\s+14 December 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "FDUSD",
  profile: "fdusd-v1",
  officialIndexUrl: "https://firstdigitallabs.webflow.io/transparency",
  attestor: "AOGB CPA Limited",
  engagement: "Independent limited assurance engagement under ISAE 3000 (Revised) issued by the IAASB",
  unit: "USD",
  assetRows: [
    {
      code: "treasury-bills",
      label: "United States Treasury Bills (seven maturities, 01-Dec-26 through 12-Jan-27)",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /\(A\) Sub-total:\s+([\d,]+(?:\.\d{2})?)/,
    },
    {
      code: "custody-cash",
      label: "US$ held in custody accounts",
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
      pattern: /\(B\) US\$ held in custody accounts:\s+([\d,]+(?:\.\d{2})?)/,
    },
  ],
  liabilityRows: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "ethereum", label: "Ethereum FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) in Ethereum\)/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "bsc", label: "BSC FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) in BSC/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "sui", label: "Sui FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) FDUSD in SUI/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "solana", label: "Solana FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) FDUSD in SOL/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "arbitrum", label: "Arbitrum FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) FDUSD in Arbitrum/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { code: "ton", label: "TON FDUSD supply", pattern: /([\d,]+(?:\.\d{2})?) FDUSD in TON/ },
  ],
  requiredText: [
    { label: "AOGB CPA Limited", pattern: /AOGB CPA Limited/ },
    { label: "ISAE 3000 (Revised)", pattern: /International Standard on Assurance Engagements 3000 \(Revised\)/ },
    { label: "limited assurance", pattern: /limited assurance/i },
    { label: "report date and time", pattern: periodChecks.reportDateTime },
    { label: "HKT cross-reference", pattern: periodChecks.hktCrossReference },
    { label: "attestor's report date", pattern: periodChecks.attestorReportDate },
    { label: "independent limited assurance conclusion", pattern: /independent limited assurance conclusion/ },
    { label: "favorable conclusion", pattern: /nothing has come to our attention[\s\S]*?not prepared, in all material respects/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
    { label: "unexpected fixed-deposit sleeve", pattern: /(?:^|\f)[ \t]*(?:Fixed\s+Deposits?\b|\(B\)\s+Sub-total:)/im },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "FDUSD reserve accounts total", expected: period.reportedAssetTotal, pattern: /\(A\) \+ \(B\) Total assets held in Reserve Accounts:\s+US\$?([\d,]+(?:\.\d{2})?)/ },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored pattern over an offline reviewed PDF text dump; bounded digit runs, no nested quantifier ambiguity.
    { label: "FDUSD supply total", expected: period.reportedLiabilityTotal, pattern: /issued and in circulation[\s\S]{0,300}?([\d,]+(?:\.\d{2})?) FDUSD/ },
  ],
};
