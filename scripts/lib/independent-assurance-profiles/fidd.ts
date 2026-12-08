import type { CompilerProfile } from "./shared";

// Pin the October 30 column (Table 3 for gross cash/Treasuries, Table 1 & page 1 for NAV/surplus/tokens).
// Gross cash plus Treasuries exclude the separately pinned $7,087,453.40 net other liabilities.
// Keep the printed whole-token count; NAV minus surplus implies $0.43 more than whole tokens.

export const PROFILE: CompilerProfile = {
  product: "FIDD",
  profile: "fidd-v1",
  officialIndexUrl: "https://www.fidelitydigitalassets.com/stablecoin",
  reportUrl: "https://fwc.widen.net/content/oulzoztl4p/original/Fidelity-Digital-Assets---FIDD-Reserve-Attestation-Report---October.pdf?u=zfczv1&download=true",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T17:00:00-04:00",
  reportTimeZone: "Eastern Daylight Time (UTC-4)",
  reportIssuedAt: "2026-11-24T23:59:00-04:00",
  attestor: "PricewaterhouseCoopers LLP",
  engagement: "Independent accountants' examination under AICPA attestation standards (AICPA 2025 Criteria for the Presentation and Disclosure of Redeemable Tokens Outstanding and the Availability of Assets for Redemption: Specific to Asset-Backed Fiat-Pegged Tokens)",
  conclusion: "unmodified",
  unit: "USD",
  normalizeAmount: (raw) => raw.replace(/[$,\s]/g, ""),
  assetRows: [
    {
      code: "cash-deposits",
      label: "Cash deposits held in bank deposit accounts at The Bank of New York Mellon (October 30 column)",
      pattern: /ASOFOCTOBER30,2026\s+CashDepos\s+itsHeldinBankDepositAccounts\s+\$(20,446,256\.98)/,
    },
    {
      code: "us-treasury-bills",
      label: "U.S. Treasury bills (October 30 column)",
      pattern: /ASOFOCTOBER30,2026[\s\S]*?U\.S\.Treasur\s+yBil\s+ls\s+\$(36,556,390\.08)/,
    },
  ],
  liabilityRows: [
    {
      code: "ethereum",
      label: "FIDD redeemable Ethereum Mainnet tokens outstanding",
      pattern: /NumberofOut\s+standingFI\s+DDTokens\s+¹\s+(47,410,\s+463)/,
    },
  ],
  requiredText: [
    { label: "PricewaterhouseCoopers LLP", pattern: /PricewaterhouseCoopers/ },
    { label: "AICPA 2025 Criteria", pattern: /AICPA\) 2025 Criteria/ },
    { label: "favorable PwC opinion", pattern: /fairly stated, in all material respects/i },
    { label: "October 30 examined instant", pattern: /October 30, 2026, the last business day of the calendar month at 5:00 PM Eastern Time/ },
    { label: "October 13 examined instant", pattern: /October 13, 2026, a randomly selected business day/ },
    { label: "signature block", pattern: /Boston, Massachusetts\s+November 24, 2026/ },
    { label: "October 30 column header", pattern: /ASOFOCTOBER30,2026/ },
    { label: "October 13 column header", pattern: /ASOFOCTOBER13,2026/ },
    { label: "October 13 cash column", pattern: /\$21,\s+725,\s+819\.\s+96/ },
    { label: "October 13 Treasury column", pattern: /\$32,\s+633,\s+116\.\s+68/ },
    { label: "October 30 token column fragment", pattern: /47,410,\s+463/ },
    { label: "October 30 net-other bucket", pattern: /\$7,\s+087,\s+453\.\s+40\)/ },
    { label: "October 13 net-other bucket", pattern: /\$44,\s+219\.\s+96\)/ },
  ],
  rejectedText: [
    { label: "qualified/adverse/disclaimed conclusion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i },
  ],
  reportedTotals: [
    {
      label: "October 30 Total Net Asset Value of the Reserve",
      expected: "49915193.66",
      pattern: /\$54,314,716\.68\s+TotalNetAs\s+setValueoftheRes\s+erve\s+\$(49,915,193\.66)/,
    },
    {
      label: "October 30 reserve surplus",
      expected: "2504730.23",
      pattern: /\$2,504,259\.25\s+Res\s+erveSurplus\S{0,2}\s+\$(2,504,730\.23)/,
    },
    {
      label: "October 30 outstanding FIDD tokens",
      expected: "47410463",
      pattern: /NumberofOut\s+standingFI\s+DDTokens\s+¹\s+(47,410,\s+463)/,
    },
  ],
  reportedAssetTotal: "57002647.06",
  computedAssetTotal: "57002647.06",
  reportedLiabilityTotal: "47410463",
};
