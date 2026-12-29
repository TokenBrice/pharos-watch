import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://www.audd.digital/documents/assurance/2026-11-agreed-upon-procedures.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T23:59:00Z",
  reportTimeZone: "UTC (as printed in the report)",
  reportIssuedAt: "2026-12-07T23:59:00Z",
  conclusion: "agreed-upon-procedures",
  reportedAssetTotal: "10419563.29",
  computedAssetTotal: "10419563.29",
  reportedLiabilityTotal: "10258637.67",
} as const;

const periodChecks = {
  examinedInstant: /11:59pm UTC on 30\s*th November 2026/i,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "AUDD",
  profile: "audd-v1",
  officialIndexUrl: "https://www.audd.digital/transparency/",
  attestor: "William Buck Audit (Vic) Pty Ltd",
  engagement: "Report of Factual Findings under ASRS 4400 Agreed-Upon Procedures Engagements (not an assurance engagement)",
  unit: "AUD",
  assetRows: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "banking-circle", label: "AUD cash held at Banking Circle (AUDC Reserve Account)", pattern: /^\s*Acc:\s+XX9639\s+100% cash\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\b/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "westpac", label: "AUD cash held at Westpac under the AMAL Bare Trust", pattern: /^\s*Acc:\s+XXXX-XX6566\s+100% cash\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\b/im },
  ],
  liabilityRows: [
    // November's amounts precede their chain labels; Stellar/XRP labels share reserve-account lines.
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "stellar", label: "Stellar AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\nAcc:\s+XX9639\s+100% cash\s+\$?[0-9][0-9,]*(?:\.[0-9]+)?\s+Stellar\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "xrpl", label: "XRP Ledger AUDD circulation", pattern: /^\s*Value at Westpac\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*\nAcc:\s+XXXX-XX6566\s+100% cash\s+\$?[0-9][0-9,]*(?:\.[0-9]+)?\s+XRP Ledger\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "ethereum", label: "Ethereum AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*Ethereum\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "solana", label: "Solana AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*Solana\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "hedera", label: "Hedera AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*Hedera\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "base", label: "Base AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*Base\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "xdc", label: "XDC AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*XDC\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "redbelly", label: "Redbelly AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*Redbelly\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { code: "arc", label: "ARC AUDD circulation", pattern: /^\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*\n\s*ARC\s*$/im },
  ],
  requiredText: [
    { label: "William Buck examiner", pattern: /William Buck Audit \(Vic\) Pty Ltd/i },
    { label: "ASRS 4400 engagement", pattern: /ASRS 4400/i },
    { label: "examined instant", pattern: periodChecks.examinedInstant },
    { label: "AUP is not an assurance engagement", pattern: /not an assurance engagement/i },
    { label: "factual finding reserves at minimum equal onchain", pattern: /minimum equal to the AUDD[\s\S]*?Onchain amounts/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "AUDD reserve account total", expected: period.reportedAssetTotal, pattern: /^\s*Total:\s+\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s+[0-9][0-9,]*(?:\.[0-9]+)?\s*$/im },
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored per-line pattern over an offline reviewed PDF text dump.
    { label: "AUDD on-chain total", expected: period.reportedLiabilityTotal, pattern: /^\s*Total:\s+\$?[0-9][0-9,]*(?:\.[0-9]+)?\s+([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/im },
  ],
};
