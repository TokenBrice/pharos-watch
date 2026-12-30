import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://assets.ctfassets.net/jg6lo9a2ukvr/5oPozLW1EEW8f6MS9e9UCj/6906c41dc33271aa7aae910e8088a7eb/GUSD_Reserves_Report__November_2026.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-18T23:59:00-08:00",
  conclusion: "unmodified",
  reportedAssetTotal: "33800888.00",
  computedAssetTotal: "33800888.00",
  reportedLiabilityTotal: "33800888.00",
} as const;

const totals = {
  cashDeposits: "35236270.24",
  netSettlementDifference: "-1435382.24",
};

const periodChecks = {
  examinedInstants: /as of November 6, 2026, and as of November 30, 2026/,
  unmodifiedOpinion: /In our opinion, Management.s Assertion that the Company complied with the requirements of item 3\(a\) of the DFS\s+Letter as of November 6, 2026, and as of November 30, 2026, is fairly stated, in all material respects/,
  signed: /San Francisco, California\s+December 18, 2026/,
  examinedColumnOrder: /^\s*November 6, 2026\s+November 30, 2026\s*$/m,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "GUSD",
  profile: "gusd-v1",
  // Gemini publishes its monthly attestations through a public Contentful
  // delivery collection (space jg6lo9a2ukvr, content_type=gusdAttestation,
  // newest first) that powers the /dollar attestation list. The delivery token
  // is public client-bundle configuration, not a secret, and is the reviewed
  // official index. The November 30 index entry points to the November 30
  // BPM examination.
  officialIndexUrl: "https://cdn.contentful.com/spaces/jg6lo9a2ukvr/entries?access_token=AIRFWcFNIs83Nw7SKtdz1wLW9j94yxYlS5ef5qHGo8A&content_type=gusdAttestation&order=-fields.reportDate&limit=1000&include=1",
  attestor: "BPM LLP",
  engagement: "Independent accountants' examination under AICPA attestation standards",
  unit: "USD",
  // The Reserve (market value) is gross cash deposits less a net timing and
  // settlement difference. Reported totals must equal the asset sum, so the
  // net reserve is the asset row and the gross/receivable bridge is pinned via
  // reportedTotals and recorded as an adjustment. Latest (November 30) column only.
  assetRows: [
    {
      code: "cash-deposits",
      label: "Cash deposits held at U.S. regulated financial institutions, net of timing and settlement differences",
      pattern: /^\s*Total Reserve\s+\$?\s*[0-9][0-9,]*\.[0-9]+\s+\$?\s*([0-9][0-9,]*\.[0-9]+)\s*$/m,
    },
  ],
  adjustments: [
    {
      code: "net-cash-receivable",
      alreadyNettedIntoAssets: true,
      label: "Net cash receivable (payable) due to timing and settlement differences",
      treatment: "Deducted from gross cash deposits to arrive at the reported Total Reserve",
      pattern: /Net cash receivable \(payable\) due to\s*\n\s*\d*\s*timing and settlement differences\s*[\d³]*\s+\([0-9][0-9,]*\.[0-9]+\)\s+(\([0-9][0-9,]*\.[0-9]+\))/,
    },
  ],
  // GUSD is issued natively on Ethereum; the NEAR contract is a bridged
  // representation of the same units, so one row covers every chain.
  liabilityRows: [
    { code: "ethereum", label: "GUSD issued and in circulation", pattern: /^\s*GUSD issued and in circulation\d*\s+\$?[0-9][0-9,]*\.[0-9]+\s+([0-9][0-9,]*\.[0-9]+)\s*$/m },
  ],
  requiredText: [
    { label: "BPM letterhead", pattern: /bpm\.com|bpm@bpm\.com/ },
    { label: "examined instants", pattern: periodChecks.examinedInstants },
    { label: "AICPA attestation standards", pattern: /attestation standards established by the American Institute of\s+Certified Public Accountants/ },
    { label: "unmodified opinion", pattern: periodChecks.unmodifiedOpinion },
    { label: "signed December 18", pattern: periodChecks.signed },
    { label: "reserve depositories", pattern: /cash deposits at State Street and Western Alliance Bank/ },
    { label: "5pm Eastern end of day", pattern: /5pm Eastern Time/ },
    { label: "NYDFS DFS letter", pattern: /New York\s+State Department of Financial Services/ },
    { label: "examined column order", pattern: periodChecks.examinedColumnOrder },
    { label: "negative settlement pair", pattern: /timing and settlement differences\s*[\d³]*\s+\([\d,]+\.\d+\)\s+\([\d,]+\.\d+\)/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    {
      label: "cash deposits (November 30)",
      expected: totals.cashDeposits,
      pattern: /Cash deposits held at U\.S\. regulated\s*\n\s*financial institutions\s+\$\s*[0-9][0-9,]*\.[0-9]+\s+\$\s*([0-9][0-9,]*\.[0-9]+)/,
    },
    {
      label: "net settlement difference (November 30)",
      expected: totals.netSettlementDifference,
      pattern: /Net cash receivable \(payable\) due to\s*\n\s*\d*\s*timing and settlement differences\s*[\d³]*\s+\([0-9][0-9,]*\.[0-9]+\)\s+(\([0-9][0-9,]*\.[0-9]+\))/,
    },
    {
      label: "Total Reserve",
      expected: period.reportedAssetTotal,
      pattern: /^\s*Total Reserve\s+\$?\s*[0-9][0-9,]*\.[0-9]+\s+\$?\s*([0-9][0-9,]*\.[0-9]+)\s*$/m,
    },
    { label: "GUSD issued and in circulation", expected: period.reportedLiabilityTotal, pattern: /^\s*GUSD issued and in circulation\d*\s+\$?[0-9][0-9,]*\.[0-9]+\s+([0-9][0-9,]*\.[0-9]+)\s*$/m },
  ],
  // Parenthesized figures denote the net payable; normalize to a signed decimal.
  normalizeAmount: (raw) => {
    const negative = raw.startsWith("(") && raw.endsWith(")");
    const digits = raw.replace(/[$,()]/g, "");
    return negative ? `-${digits}` : digits;
  },
};
