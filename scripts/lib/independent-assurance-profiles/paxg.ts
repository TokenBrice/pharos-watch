import { MODIFIED_OPINION_PATTERN, linePattern, type CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "PAXG",
  profile: "paxg-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/paxg",
  reportUrl: "https://framerusercontent.com/assets/l9DYLigrfO3kNBvpX7ECGtlYBXE.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-21T23:59:00-05:00",
  attestor: "KPMG LLP",
  engagement: "Independent accountants' examination under AICPA attestation standards",
  conclusion: "unmodified",
  unit: "fine-troy-ounce",
  assetRows: [
    { code: "allocated-gold", label: "London Good Delivery gold in fine troy ounces", pattern: linePattern("London Good Delivery gold in fine troy ounces of gold") },
  ],
  // Exhibit A columns: Ethereum, Solana, Robinhood and Base, plus Exhibit A line b
  // temporarily access-restricted (frozen) tokens that remain outstanding and fully backed by reserves.
  liabilityRows: [
    { code: "ethereum", label: "PAXG redeemable Ethereum tokens", pattern: /^\s*d\. Total PAXG redeemable tokens outstanding\s+(\d[\d,]*)\s+\d[\d,]*\s+\d[\d,]*\s+\d[\d,]*\s+\d[\d,]*\s*$/m },
    { code: "solana", label: "PAXG redeemable Solana tokens", pattern: /^\s*d\. Total PAXG redeemable tokens outstanding\s+\d[\d,]*\s+(\d[\d,]*)\s+\d[\d,]*\s+\d[\d,]*\s+\d[\d,]*\s*$/m },
    { code: "robinhood", label: "PAXG redeemable Robinhood tokens", pattern: /^\s*d\. Total PAXG redeemable tokens outstanding\s+\d[\d,]*\s+\d[\d,]*\s+(\d[\d,]*)\s+\d[\d,]*\s+\d[\d,]*\s*$/m },
    { code: "base", label: "PAXG redeemable Base tokens", pattern: /^\s*d\. Total PAXG redeemable tokens outstanding\s+\d[\d,]*\s+\d[\d,]*\s+\d[\d,]*\s+(\d[\d,]*)\s+\d[\d,]*\s*$/m },
    { code: "access-restricted", label: "PAXG temporarily access-restricted tokens backed by reserves", pattern: /^\s*Total PAXG nonredeemable tokensi\s+\d[\d,]*\s+N\/A\s+N\/A\s+N\/A\s+(\d[\d,]*)\s*$/m },
  ],
  requiredText: [
    { label: "KPMG LLP", pattern: /KPMG LLP/ },
    { label: "November 30, 2026 report date", pattern: /November 30, 2026 at 5:00 PM Eastern Time/ },
    { label: "AICPA examination", pattern: /attestation standards established by the American Institute/ },
    { label: "favorable opinion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: MODIFIED_OPINION_PATTERN }],
  reportedTotals: [
    { label: "PAXG gold assets", expected: "448142", pattern: linePattern("Total redemption assets in fine troy ounces of gold \\(Exhibit B\\)") },
    { label: "PAXG natively minted tokens", expected: "448141", pattern: linePattern("Total PAXG natively minted tokens \\(Exhibit A line a\\)") },
    { label: "PAXG redeemable tokens", expected: "447727", pattern: /^\s*Less: Amount of PAXG redeemable tokens outstandingi\s+(\d[\d,]*)\s*$/m },
    { label: "PAXG access-restricted temporary difference", expected: "414", pattern: /^\s*PAXG access-restricted tokens\s+\((\d[\d,]*)\)\s*$/m },
  ],
  reportedAssetTotal: "448142",
  computedAssetTotal: "448142",
  reportedLiabilityTotal: "448141",
};
