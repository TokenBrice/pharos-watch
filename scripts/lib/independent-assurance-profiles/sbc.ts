import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

// The September 2026 MCCPA report examines management's assertion that the fair
// value of SBC reserve assets equals or exceeds SBC issued as of September 30,
// 2026 at 11:50pm Eastern Time. The report carries a material source
// limitation: MCCPA "was not retained to, and has not attempted to,
// independently confirm the authenticity and accuracy" of company-provided
// data and records — which is preserved verbatim in the engagement field and
// requiredText guards rather than hidden. The report nonetheless expresses an
// unmodified examination opinion on management's assertion under AICPA direct
// examination standards, so the manifest conclusion remains an independent
// examination ("unmodified").

const period = {
  reportUrl: "https://brale.xyz/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-09-2026.pdf",
  reportDate: "2026-09-30",
  reportAsOf: "2026-09-30T23:50:00-04:00",
  reportTimeZone: "Eastern Daylight Time (UTC-4)",
  reportIssuedAt: "2026-10-13T23:59:00-05:00",
  conclusion: "unmodified",
  reportedAssetTotal: "21593854",
  computedAssetTotal: "21593855",
  reportedLiabilityTotal: "21593854",
} as const;

const periodChecks = {
  reportDate: /September\s+30,\s+2026,?\s+at\s+11:50pm\s+Eastern\s+Time/,
  signatureBlock: /Lincolnshire, IL\s+October 13, 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "SBC",
  profile: "sbc-v1",
  officialIndexUrl: "https://brale.xyz/stablecoins/SBC",
  attestor: "Michael Coglianese, CPA, P.C. (MCCPA)",
  engagement: "AICPA attestation standards direct examination of management's assertion; MCCPA relied on data and records provided by Brale Inc. and was not retained to, and has not attempted to, independently confirm the authenticity and accuracy of those data and records",
  unit: "USD",
  assetRows: [
    {
      code: "cash-and-cash-equivalents",
      label: "Cash and cash equivalents in unencumbered segregated accounts",
      pattern: linePattern("Cash and cash equivalents"),
    },
    {
      code: "us-government-backed-debt",
      label: "U.S. government backed debt",
      pattern: linePattern("US government backed debt"),
    },
  ],
  liabilityRows: [
    {
      code: "all-supported-blockchains",
      label: "SBC issued across all supported blockchains (Algorand, Aptos, Arbitrum, Avalanche, Base, Canton, Celo, Chia, Coreum, Ethereum, Ethereum Classic, Hedera, Kusama, Monad, Optimism, Polygon, PulseChain, Radius, Robinhood Chain, Solana, Spark, Starknet, Stellar, Tron, TX, Tempo, Verona, World Chain, XRP Ledger, Xion)",
      pattern: linePattern("SBC Issued"),
    },
  ],
  requiredText: [
    { label: "MCCPA examiner", pattern: /Michael Coglianese|MCCPA/ },
    { label: "AICPA direct examination", pattern: /attestation standards for a direct examination/i },
    { label: "favorable MCCPA opinion", pattern: /fairly stated, in all material respects/i },
    { label: "report date", pattern: periodChecks.reportDate },
    { label: "signature block", pattern: periodChecks.signatureBlock },
    { label: "examiner source limitation", pattern: /independently confirm the authenticity/i },
    { label: "supported blockchains", pattern: /Supported Blockchains/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    {
      label: "Fair Value of Reserve Assets",
      expected: period.reportedAssetTotal,
      pattern: linePattern("Fair Value of Reserve Assets"),
    },
    {
      label: "SBC Issued",
      expected: period.reportedLiabilityTotal,
      pattern: linePattern("SBC Issued"),
    },
  ],
};
