import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

const period = {
  // Attachment identity, not a download link: Notion answers HTTP 400 without a short-lived signature.
  // Unsigned public link that redirects to a freshly signed copy of these bytes:
  // https://brladigital.notion.site/signed/attachment%3A5f03eeae-db0f-459d-9ba4-1a871d77a170%3AAvenia_-_Transparency_Report_-_20261130_(Audit_Attestation).pdf?table=block&id=43e7f28f-0ae4-81de-bd97-db568807e754
  reportUrl: "https://file.notion.com/f/f/7cc5d753-b4f1-4267-9ad1-3e6bd0141d8d/5f03eeae-db0f-459d-9ba4-1a871d77a170/Avenia_-_Transparency_Report_-_20261130_(Audit_Attestation).pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T21:00:00-03:00",
  reportTimeZone: "BRT (UTC-3, as printed in the assurance report and the enclosed Transparency Report)",
  reportIssuedAt: "2026-12-16T23:59:00-03:00",
  conclusion: "unmodified",
  reportedAssetTotal: "353147884.39",
  computedAssetTotal: "353147884.39",
  reportedLiabilityTotal: "297643453.30",
} as const;

const totals = {
  polygonCirculation: "18360383.69",
  celoCirculation: "275724338.23",
};

const periodChecks = {
  examinedPeriod: /November\s+30,\s+2026/i,
  reportDate: /December 16, 2026/i,
  circulationGrandTotal: /^\s*Grand Total\s+(297,643,453\.30)\s*$/im,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "BRLA",
  profile: "brla-v1",
  officialIndexUrl: "https://brladigital.notion.site/BRLA-Transparency-Page-238ba143aa2f4338902ee91ebe50298a",
  attestor: "UHY Bendoraytes & Cia Auditores Independentes",
  engagement: "Independent auditors' reasonable assurance engagement under NBC TO 3000 (ISAE 3000 equivalent)",
  unit: "BRL",
  assetRows: [
    { code: "stark-bank-cash", label: "Stark Bank S.A.", pattern: linePattern("Stark Bank S\\.A\\. \\(20018183\\)") },
    { code: "woovi-cash", label: "Woovi Instituição de Pagamento Ltda", pattern: linePattern("Woovi Instituição de Pagamento Ltda") },
    { code: "btg-pactual-cash", label: "Banco BTG Pactual S.A.", pattern: linePattern("Banco BTG Pactual S\\.A\\. \\(208\\)") },
    { code: "itau-unibanco-cash", label: "Banco Itaú Unibanco S.A.", pattern: linePattern("Banco Itaú Unibanco S\\.A\\. \\(341\\)") },
    { code: "xp-investimentos-cash", label: "XP Investimentos CCTVM S.A.", pattern: linePattern("XP Investimentos \\(102\\)") },
  ],
  liabilityRows: [
    { code: "polygon", label: "Polygon PoS Chain BRLA redeemable tokens", pattern: linePattern("Polygon PoS Chain") },
    { code: "celo", label: "Celo Chain BRLA redeemable tokens", pattern: linePattern("Celo Chain") },
    { code: "gnosis", label: "Gnosis Chain BRLA redeemable tokens", pattern: linePattern("Gnosis Chain") },
    { code: "ethereum", label: "Ethereum Mainnet BRLA redeemable tokens", pattern: linePattern("Ethereum Mainnet") },
    { code: "base", label: "Base Chain BRLA redeemable tokens", pattern: linePattern("Base Chain") },
    { code: "bnb-smart-chain", label: "BNB Smart Chain BRLA redeemable tokens", pattern: linePattern("BNB Smart Chain") },
    { code: "avalanche", label: "Avalanche C-Chain BRLA redeemable tokens", pattern: linePattern("Avalanche C-Chain") },
    { code: "tempo", label: "Tempo Chain BRLA redeemable tokens", pattern: linePattern("Tempo Chain") },
    { code: "arc", label: "Arc Chain BRLA redeemable tokens", pattern: linePattern("Arc Chain") },
  ],
  requiredText: [
    { label: "UHY Bendoraytes", pattern: /UHY\s+BENDORAYTES|UHY\s+Bendoraytes/i },
    { label: "NBC TO 3000", pattern: /NBC TO 3000/i },
    { label: "ISAE 3000", pattern: /ISAE 3000/i },
    { label: "reasonable assurance report", pattern: /REASONABLE ASSURANCE REPORT/i },
    { label: "examined instant", pattern: /9:00:00 PM BRT \(UTC-3\)/i },
    { label: "favorable BRLA conclusion", pattern: /adequately presented, in all material respects/i },
    { label: "examined period", pattern: periodChecks.examinedPeriod },
    { label: "report date", pattern: periodChecks.reportDate },
    { label: "signing accountant", pattern: /CAROLINE MEDEIROS VASQUES/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
    { label: "unexpected repurchase-agreement sleeve", pattern: /(?:^|\f)[ \t]*Repurchase\s+Agreements?\b/im },
  ],
  reportedTotals: [
    { label: "cash or equivalent total", expected: period.reportedAssetTotal, pattern: linePattern("Cash or Equivalent") },
    { label: "reserve grand total", expected: period.reportedAssetTotal, pattern: linePattern("Grand Total") },
    { label: "circulation grand total", expected: period.reportedLiabilityTotal, pattern: periodChecks.circulationGrandTotal },
    { label: "polygon circulation", expected: totals.polygonCirculation, pattern: linePattern("Polygon PoS Chain") },
    { label: "celo circulation", expected: totals.celoCirculation, pattern: linePattern("Celo Chain") },
  ],
};
