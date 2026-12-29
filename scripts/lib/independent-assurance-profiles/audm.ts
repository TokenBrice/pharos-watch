import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const AUD_AMOUNT = "([0-9][0-9,]*(?:\\.[0-9]+)?)";

const period = {
  reportUrl: "https://docs.macropod.com/legal/reserve-verification-report-30th-november-2026.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:59+10:00",
  reportTimeZone: "AEST (UTC+10) end-of-day convention for a date-only report",
  conclusion: "issuer-attested",
  reportedAssetTotal: "3486912.78",
  computedAssetTotal: "3486912.78",
  reportedLiabilityTotal: "3485797.79",
} as const;

const periodChecks = {
  reportDate: /30th November 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "AUDM",
  profile: "audm-v1",
  officialIndexUrl: "https://www.macropod.com/transparency",
  attestor: "Catena Digital Pty Ltd (trading as Macropod Global) — issuer CEO",
  engagement:
    "Issuer self-attestation under paragraph 12 of ASIC Corporations (Stablecoin and Wrapped Token Relief) Instrument 2025/867; not an independent examination",
  unit: "AUD",
  assetRows: [
    {
      code: "cash",
      label: "Cash held at Westpac Banking Corporation in the AUDM Trust Class A Reserve",
      // October and November list four Westpac Class A Reserve accounts whose sum is the
      // printed Total Reserve Accounts AUD; pin the total line, not the first account.
      pattern: new RegExp(`Total Reserve Accounts AUD\\s+\\$${AUD_AMOUNT}`),
    },
  ],
  liabilityRows: [
    { code: "ethereum", label: "Ethereum AUDM on-chain supply", pattern: new RegExp(`Ethereum\\s+\\$${AUD_AMOUNT}`) },
    { code: "redbelly", label: "Redbelly AUDM on-chain supply", pattern: new RegExp(`Redbelly\\s+\\$${AUD_AMOUNT}`) },
    { code: "solana", label: "Solana AUDM on-chain supply", pattern: new RegExp(`Solana\\s+\\$${AUD_AMOUNT}`) },
    { code: "base", label: "Base AUDM on-chain supply", pattern: new RegExp(`Base\\s+\\$${AUD_AMOUNT}`) },
  ],
  requiredText: [
    { label: "Catena Digital", pattern: /Catena Digital/ },
    { label: "Westpac", pattern: /Westpac Banking Corporation/ },
    { label: "ASIC 2025/867", pattern: /Stablecoin and\s+Wrapped Token Relief\) Instrument 2025\/867/ },
    { label: "1:1 ratio", pattern: /1:1 ratio/ },
    { label: "AUDM report date", pattern: periodChecks.reportDate },
    { label: "reserve and supply columns", pattern: /Asset Class\s+Balance\s+Blockchain\s+Token supply/ },
    { label: "CEO signature", pattern: /Drew Bradford\s+CEO/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "AUDM reserve total", expected: period.reportedAssetTotal, pattern: new RegExp(`Total Reserve Accounts AUD\\s+\\$${AUD_AMOUNT}`) },
    { label: "AUDM on-chain total", expected: period.reportedLiabilityTotal, pattern: new RegExp(`Total AUDM\\s+\\$${AUD_AMOUNT}`) },
  ],
};
