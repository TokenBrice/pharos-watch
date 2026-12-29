import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

// Pin the November 30 column (Table 3 for gross cash/Treasuries and net other liabilities, page 1 for NAV/surplus/tokens).
// The composition uses gross cash plus Treasuries; the ratio also deducts the $102,087.57 net other liabilities.
// Keep the printed whole-token count; NAV minus surplus implies $0.47 less than whole tokens.

const period = {
  reportUrl: "https://fwc.widen.net/content/ugpzsop1fk/original/Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---November.pdf?u=5lvvtn&download=true",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-23T23:59:00-05:00",
  conclusion: "unmodified",
  reportedAssetTotal: "53816846.43",
  computedAssetTotal: "53816846.43",
  reportedLiabilityTotal: "51210469",
} as const;

const totals = {
  totalNetAssetValueReserve: "53714758.86",
  reserveSurplus: "2504290.33",
};

const periodChecks = {
  cashDeposits: /ASOFNOVEMBER30,2026\s+CashDepos\s+itsHeldinBankDepositAccounts\s+\$(21,486,002\.20)/,
  treasuryBillsColumn: /ASOFNOVEMBER30,2026[\s\S]*?U\.S\.Treasur\s+yBil\s+ls\s+\$(32,330,844\.23)/,
  fiddRedeemableEthereumMainnetTokens: /NumberofOut\s+standingFI\s+DDTokens\s+¹\s+(51,210,\s+469)/,
  netOtherAssetsLiabilitiesColumn: /ASOFNOVEMBER30,2026\s+CashDepos[\s\S]*?(\(\s+\$102,\s+087\.\s+57)\)/,
  closingInstant: /November 30, 2026, the last business day of the calendar month at 5:00 PM Eastern\s+Time/,
  comparisonInstant: /November 4, 2026, a randomly selected business day/,
  signatureBlock: /Boston, Massachusetts\s+December 23, 2026/,
  closingColumn: /ASOFNOVEMBER30,2026/,
  comparisonColumn: /ASOFNOVEMBER4,2026/,
  cashColumn: /\$19,\s*746,\s*459\.\s*71/,
  treasuryColumn: /\$29,\s*633,\s*605\.\s*56/,
  netOtherBucket: /\$13,\s+055\.\s+45\)/,
  totalNetAssetValueReserve: /\$49,367,009\.82\s+TotalNetAs\s+setValueoftheRes\s+erve\s+\$(53,714,758\.86)/,
  reserveSurplus: /\$2,506,546\.39\s+Res\s+erveSurplus\S{0,2}\s+\$(2,504,290\.33)/,
};

export const PROFILE: CompilerProfile = {
  ...period,
  product: "FIDD",
  profile: "fidd-v1",
  officialIndexUrl: "https://www.fidelitydigitalassets.com/stablecoin",
  attestor: "PricewaterhouseCoopers LLP",
  engagement: "Independent accountants' examination under AICPA attestation standards (AICPA 2025 Criteria for the Presentation and Disclosure of Redeemable Tokens Outstanding and the Availability of Assets for Redemption: Specific to Asset-Backed Fiat-Pegged Tokens)",
  unit: "USD",
  normalizeAmount: (raw) => raw.replace(/^\(/, "-").replace(/[$,\s]/g, ""),
  assetRows: [
    {
      code: "cash-deposits",
      label: "Cash deposits held in bank deposit accounts at The Bank of New York Mellon (November 30 column)",
      pattern: periodChecks.cashDeposits,
    },
    {
      code: "us-treasury-bills",
      label: "U.S. Treasury bills (November 30 column)",
      pattern: periodChecks.treasuryBillsColumn,
    },
  ],
  liabilityRows: [
    {
      code: "ethereum",
      label: "FIDD redeemable Ethereum Mainnet tokens outstanding",
      pattern: periodChecks.fiddRedeemableEthereumMainnetTokens,
    },
  ],
  adjustments: [
    {
      code: "net-other-liabilities",
      label: "Net Other Assets (Liabilities) (November 30 column)",
      pattern: periodChecks.netOtherAssetsLiabilitiesColumn,
      kind: "net-other-assets",
      treatment: "Deducted from gross cash and Treasury bills to reach the reported Total Net Asset Value of the Reserve; not shown as a reserve asset.",
    },
  ],
  requiredText: [
    { label: "PricewaterhouseCoopers LLP", pattern: /PricewaterhouseCoopers/ },
    { label: "AICPA 2025 Criteria", pattern: /AICPA\) 2025 Criteria/ },
    { label: "favorable PwC opinion", pattern: /fairly stated, in all material respects/i },
    { label: "November 30 examined instant", pattern: periodChecks.closingInstant },
    { label: "November 4 examined instant", pattern: periodChecks.comparisonInstant },
    { label: "signature block", pattern: periodChecks.signatureBlock },
    { label: "November 30 column header", pattern: periodChecks.closingColumn },
    { label: "November 4 column header", pattern: periodChecks.comparisonColumn },
    { label: "November 4 cash column", pattern: periodChecks.cashColumn },
    { label: "November 4 Treasury column", pattern: periodChecks.treasuryColumn },
    { label: "November 4 net-other bucket", pattern: periodChecks.netOtherBucket },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: MODIFIED_OPINION_PATTERN },
  ],
  reportedTotals: [
    {
      label: "November 30 Total Net Asset Value of the Reserve",
      expected: totals.totalNetAssetValueReserve,
      pattern: periodChecks.totalNetAssetValueReserve,
    },
    {
      label: "November 30 reserve surplus",
      expected: totals.reserveSurplus,
      pattern: periodChecks.reserveSurplus,
    },
    {
      label: "November 30 outstanding FIDD tokens",
      expected: period.reportedLiabilityTotal,
      pattern: periodChecks.fiddRedeemableEthereumMainnetTokens,
    },
  ],
};
