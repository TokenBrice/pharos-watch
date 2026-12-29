import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://www.audxtoken.com/_files/ugd/539754_7003e13cc2e74fadaab233f837d87e65.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:00+11:00",
  reportTimeZone: "AEDT (as printed in the report; normalized conservatively to UTC)",
  conclusion: "nothing-came-to-attention",
  reportedAssetTotal: "3476490.50",
  computedAssetTotal: "3476490.50",
  reportedLiabilityTotal: "3476188.24",
} as const;

const periodChecks = {
  reportDate: /30(?:th)? of November 2026/i,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "AUDX",
  profile: "audx-v1",
  officialIndexUrl: "https://www.audxtoken.com/transparency",
  attestor: "Aura Partners",
  engagement: "Independent limited assurance engagement under ASAE 3000 and ASAE 3100",
  unit: "AUD",
  assetRows: [
    {
      code: "designated-bank-accounts",
      label: "Australian Dollar reserves held in designated TAU accounts",
      pattern: linePattern("TOTAL Australian Dollar Reserves"),
    },
  ],
  liabilityRows: [
    { code: "polygon", label: "Polygon AUDX supply", pattern: linePattern("Polygon") },
    { code: "ethereum", label: "Ethereum AUDX supply", pattern: linePattern("Ethereum") },
    { code: "conflux", label: "Conflux AUDX supply", pattern: linePattern("Conflux") },
    { code: "redbelly", label: "Redbelly AUDX supply", pattern: linePattern("Redbelly") },
    { code: "xdc", label: "XDC AUDX supply", pattern: linePattern("XDC") },
    { code: "ink", label: "Ink AUDX supply", pattern: linePattern("Ink") },
    { code: "solana", label: "Solana AUDX supply", pattern: linePattern("Solana") },
    { code: "base", label: "Base AUDX supply", pattern: linePattern("Base") },
  ],
  requiredText: [
    { label: "Aura Partners", pattern: /AURAPARTNERS|Aura Partners/i },
    { label: "ASAE 3000", pattern: /ASAE 3000/i },
    { label: "ASAE 3100", pattern: /ASAE 3100/i },
    { label: "AUDX report date", pattern: periodChecks.reportDate },
    { label: "favorable AUDX conclusion", pattern: /nothing has come to our[\s\S]*attention/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "AUDX supply total", expected: period.reportedLiabilityTotal, pattern: linePattern("TOTAL AUDX Supply") },
    { label: "AUDX reserve total", expected: period.reportedAssetTotal, pattern: linePattern("TOTAL Australian Dollar Reserves") },
  ],
};
