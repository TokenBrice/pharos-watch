import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

// Brazilian decimal format: dot thousands separators, comma decimal separator
// (e.g. "R$ 231.887.240,50" = 231887240.50).
const BRL_AMOUNT = "([\\d.]+,\\d{2})";
const normalizeBRL = (raw: string): string => raw.replace(/\./g, "").replace(/,/g, ".");

const period = {
  reportUrl: "https://dfg4lo8c2lfcn.cloudfront.net/report_brlv_12_2026_pt_e7e14df401.pdf",
  reportDate: "2026-12-03",
  reportAsOf: "2026-12-03T23:59:00-03:00",
  reportTimeZone: "Brasília Time (BRT, UTC-3)",
  reportIssuedAt: "2026-12-04T23:59:00-03:00",
  conclusion: "issuer-attested",
  reportedAssetTotal: "376927088.04",
  computedAssetTotal: "376927088.04",
  reportedLiabilityTotal: "371246557.74",
} as const;

const periodChecks = {
  ntHeader: /Nº NT-12\/2026 — Token BRLV/,
  brlvReportDate: /03\/12\/2026 às 23:59/,
  signedDate: /Curitiba,\s*4 de dezembro de 2026/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "BRLV",
  profile: "brlv-v1",
  officialIndexUrl: "https://www.crown-brlv.com/en/transparency/",
  attestor: "RMS Assessoria Fiscal, Tributária e Serviços de Auditoria Ltda",
  engagement:
    "Technical note NT-12/2026 on proof-of-reserves procedures by RMS Assessoria Fiscal, Tributária e Serviços de Auditoria Ltda (CRC PR 014421/O-7), signed by Rodrigo Molin da Silva (CRC PR 052428/O-6; CNAI 10106) and contracted/remunerated by AuditKey Ltda.; expressly not NBC TO 3000 assurance and expresses no opinion or conclusion. Reported Dec 3, 2026 balances are unchanged from NT-11/2026 (Nov 30, 2026).",
  unit: "BRL",
  normalizeAmount: normalizeBRL,
  assetRows: [
    {
      code: "treasury-bonds",
      label: "Títulos Públicos e Dívida Soberana",
      pattern: new RegExp(`Títulos Públicos e Dívida Soberana\\s+R\\$\\s*${BRL_AMOUNT}`),
    },
    {
      code: "cash-equivalents",
      label: "Caixa e Equivalentes de Caixa",
      pattern: new RegExp(`Caixa e Equivalentes de Caixa\\s+R\\$\\s*${BRL_AMOUNT}`),
    },
  ],
  liabilityRows: [
    {
      code: "base",
      label: "Base BRLV tokens in circulation",
      pattern: new RegExp(`Base\\s+[\\d.]+\\s+R\\$\\s*${BRL_AMOUNT}`),
    },
    {
      code: "ethereum",
      label: "Ethereum BRLV tokens in circulation",
      pattern: new RegExp(`Ethereum\\s+[\\d.]+\\s+R\\$\\s*${BRL_AMOUNT}`),
    },
  ],
  requiredText: [
    { label: "RMS Assessoria", pattern: /RMS Assessoria Fiscal, Tributária e Serviços de Auditoria Ltda/ },
    { label: "NT-12/2026 header", pattern: periodChecks.ntHeader },
    { label: "BRLV report date", pattern: periodChecks.brlvReportDate },
    { label: "signed date", pattern: periodChecks.signedDate },
    { label: "registered accountant signer", pattern: /CRC PR 052428\/O-6 — Auditor Independente CNAI 10106/ },
    { label: "not NBC TO 3000 assurance", pattern: /não constitui asseguração NBC TO 3000/i },
    { label: "no exceptions finding", pattern: /não identificamos exceções/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
    { label: "Portuguese modified conclusion", pattern: /\bressalva\b|opinião\s+adversa|abstenção\s+de\s+opinião/i },
  ],
  reportedTotals: [
    { label: "BRLV circulation total", expected: period.reportedLiabilityTotal, pattern: new RegExp(`Tokens em circulação\\s+R\\$\\s*${BRL_AMOUNT}`) },
    { label: "BRLV reserve total", expected: period.reportedAssetTotal, pattern: new RegExp(`Reservas colaterais totais\\s+R\\$\\s*${BRL_AMOUNT}`) },
  ],
};
