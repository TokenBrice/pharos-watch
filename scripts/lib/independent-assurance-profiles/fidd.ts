import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

// Pin the November 30 column (Table 3 for gross cash/Treasuries and net other liabilities, page 1 for NAV/surplus/tokens).
// The composition uses gross cash plus Treasuries; the ratio also deducts the $102,087.57 net other liabilities.
// Keep the printed whole-token count; NAV minus surplus implies $0.47 less than whole tokens.

export const PROFILE: CompilerProfile = {
  product: "FIDD",
  profile: "fidd-v1",
  officialIndexUrl: "https://www.fidelitydigitalassets.com/stablecoin",
  reportUrl: "https://fwc.widen.net/content/ugpzsop1fk/original/Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---November.pdf?u=5lvvtn&download=true",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-23T23:59:00-05:00",
  attestor: "PricewaterhouseCoopers LLP",
  engagement: "Independent accountants' examination under AICPA attestation standards (AICPA 2025 Criteria for the Presentation and Disclosure of Redeemable Tokens Outstanding and the Availability of Assets for Redemption: Specific to Asset-Backed Fiat-Pegged Tokens)",
  conclusion: "unmodified",
  unit: "USD",
  normalizeAmount: (raw) => raw.replace(/^\(/, "-").replace(/[$,\s]/g, ""),
  assetRows: [
    {
      code: "cash-deposits",
      label: "Cash deposits held in bank deposit accounts at The Bank of New York Mellon (November 30 column)",
      pattern: /ASOFNOVEMBER30,2026\s+CashDepos\s+itsHeldinBankDepositAccounts\s+\$(21,486,002\.20)/,
    },
    {
      code: "us-treasury-bills",
      label: "U.S. Treasury bills (November 30 column)",
      pattern: /ASOFNOVEMBER30,2026[\s\S]*?U\.S\.Treasur\s+yBil\s+ls\s+\$(32,330,844\.23)/,
    },
  ],
  liabilityRows: [
    {
      code: "ethereum",
      label: "FIDD redeemable Ethereum Mainnet tokens outstanding",
      pattern: /NumberofOut\s+standingFI\s+DDTokens\s+¹\s+(51,210,\s+469)/,
    },
  ],
  adjustments: [
    {
      code: "net-other-liabilities",
      label: "Net Other Assets (Liabilities) (November 30 column)",
      pattern: /ASOFNOVEMBER30,2026\s+CashDepos[\s\S]*?(\(\s+\$102,\s+087\.\s+57)\)/,
      kind: "net-other-assets",
      treatment: "Deducted from gross cash and Treasury bills to reach the reported Total Net Asset Value of the Reserve; not shown as a reserve asset.",
    },
  ],
  requiredText: [
    { label: "PricewaterhouseCoopers LLP", pattern: /PricewaterhouseCoopers/ },
    { label: "AICPA 2025 Criteria", pattern: /AICPA\) 2025 Criteria/ },
    { label: "favorable PwC opinion", pattern: /fairly stated, in all material respects/i },
    { label: "November 30 examined instant", pattern: /November 30, 2026, the last business day of the calendar month at 5:00 PM Eastern\s+Time/ },
    { label: "November 4 examined instant", pattern: /November 4, 2026, a randomly selected business day/ },
    { label: "signature block", pattern: /Boston, Massachusetts\s+December 23, 2026/ },
    { label: "November 30 column header", pattern: /ASOFNOVEMBER30,2026/ },
    { label: "November 4 column header", pattern: /ASOFNOVEMBER4,2026/ },
    { label: "November 4 cash column", pattern: /\$19,\s*746,\s*459\.\s*71/ },
    { label: "November 4 Treasury column", pattern: /\$29,\s*633,\s*605\.\s*56/ },
    { label: "November 4 net-other bucket", pattern: /\$13,\s+055\.\s+45\)/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    {
      label: "November 30 Total Net Asset Value of the Reserve",
      expected: "53714758.86",
      pattern: /\$49,367,009\.82\s+TotalNetAs\s+setValueoftheRes\s+erve\s+\$(53,714,758\.86)/,
    },
    {
      label: "November 30 reserve surplus",
      expected: "2504290.33",
      pattern: /\$2,506,546\.39\s+Res\s+erveSurplus\S{0,2}\s+\$(2,504,290\.33)/,
    },
    {
      label: "November 30 outstanding FIDD tokens",
      expected: "51210469",
      pattern: /NumberofOut\s+standingFI\s+DDTokens\s+¹\s+(51,210,\s+469)/,
    },
  ],
  reportedAssetTotal: "53816846.43",
  computedAssetTotal: "53816846.43",
  reportedLiabilityTotal: "51210469",
};
