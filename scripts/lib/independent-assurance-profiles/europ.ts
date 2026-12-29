import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://schuman.io/wp-content/uploads/2026/07/SALVUS_Attestation_relative_au_nombre_de_jetons_EUROP_30_06_2026.pdf",
  reportDate: "2026-06-30",
  reportAsOf: "2026-06-30T08:00:00Z",
  reportTimeZone: "UTC",
  reportIssuedAt: "2026-07-03T10:06:52+02:00",
  conclusion: "nothing-came-to-attention",
  reportedAssetTotal: "7200276.54",
  computedAssetTotal: "7200276.13",
  reportedLiabilityTotal: "6840292.27",
} as const;

const periodChecks = {
  europReportDate: /June 30, 2026/i,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "EUROP",
  profile: "europ-v1",
  // WordPress ANDs space-separated search terms with case-insensitive LIKE, so
  // this also finds differently separated names such as the Dec 30 2025
  // `2025.12.30-Schuman-_-Salvus-Attestation_Letter-Signed-All.pdf`, which
  // `search=SALVUS_Attestation` missed. The adapter's filename filter stays strict.
  officialIndexUrl: "https://schuman.io/wp-json/wp/v2/media?search=Salvus+Attestation&per_page=100",
  attestor: "KPMG S.A.",
  engagement: "Statutory-auditor attestation under French CNCC professional doctrine; neither an audit nor a review",
  unit: "EUR",
  assetRows: [
    { code: "cash", label: "Cash held at regulated financial institutions", pattern: linePattern("Cash Held at Regulated Financial Institutions") },
    { code: "cash-equivalents", label: "Cash equivalents held at regulated financial institutions", pattern: linePattern("Cash Equivalents Held at Regulated Financial Institutions") },
  ],
  liabilityRows: [
    { code: "ethereum", label: "Ethereum EURØP in circulation", pattern: linePattern("Ethereum") },
    { code: "polygon", label: "Polygon EURØP in circulation", pattern: linePattern("Polygon") },
    { code: "avalanche", label: "Avalanche EURØP in circulation", pattern: linePattern("Avalanche") },
    { code: "plasma", label: "Plasma EURØP in circulation", pattern: linePattern("Plasma") },
  ],
  requiredText: [
    { label: "KPMG S.A.", pattern: /KPMG S\.A\./i },
    { label: "statutory auditor", pattern: /statutory auditor/i },
    { label: "neither an audit nor a review", pattern: /neither an audit nor a review/i },
    { label: "EUROP report date", pattern: periodChecks.europReportDate },
    { label: "favorable EUROP conclusion", pattern: /no matters to report/i },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    { label: "EUROP circulation total", expected: period.reportedLiabilityTotal, pattern: linePattern("EURØP in Circulation") },
    { label: "EUROP headline reserve total", expected: period.reportedAssetTotal, pattern: linePattern("EURØP Cash and cash equivalent Reserve") },
  ],
};
