import { type CompilerProfile } from "./shared";

const AUD_AMOUNT = "([0-9][0-9,]*(?:\\.[0-9]+)?)";
// November 2026 prints the Base supply cell as "$-" (nil); amountFromMatch maps "-" to an explicit 0.
const AUD_AMOUNT_OR_NIL = "(-|[0-9][0-9,]*(?:\\.[0-9]+)?)";

export const PROFILE: CompilerProfile = {
  product: "AUDM",
  profile: "audm-v1",
  officialIndexUrl: "https://www.macropod.com/transparency",
  reportUrl: "https://docs.macropod.com/legal/reserve-verification-report-30th-november-2026.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:59+10:00",
  reportTimeZone: "Australian Eastern Standard Time (AEST, UTC+10)",
  attestor: "Catena Digital Pty Ltd (trading as Macropod Global) — issuer CEO",
  engagement:
    "Issuer self-attestation under paragraph 12 of ASIC Corporations (Stablecoin and Wrapped Token Relief) Instrument 2025/867; not an independent examination",
  conclusion: "issuer-attested",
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
    { code: "base", label: "Base AUDM on-chain supply", pattern: new RegExp(`Base\\s+\\$${AUD_AMOUNT_OR_NIL}`) },
  ],
  requiredText: [
    { label: "Catena Digital", pattern: /Catena Digital/ },
    { label: "Westpac", pattern: /Westpac Banking Corporation/ },
    { label: "ASIC 2025/867", pattern: /Stablecoin and\s+Wrapped Token Relief/ },
    { label: "1:1 ratio", pattern: /1:1 ratio/ },
    { label: "AUDM report date", pattern: /30th November 2026/ },
    { label: "CEO signature", pattern: /CEO/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i },
  ],
  reportedTotals: [
    { label: "AUDM reserve total", expected: "3485797.79", pattern: new RegExp(`Total Reserve Accounts AUD\\s+\\$${AUD_AMOUNT}`) },
    { label: "AUDM on-chain total", expected: "3486912.78", pattern: new RegExp(`Total AUDM\\s+\\$${AUD_AMOUNT}`) },
  ],
  reportedAssetTotal: "3485797.79",
  computedAssetTotal: "3485797.79",
  reportedLiabilityTotal: "3486912.78",
};
