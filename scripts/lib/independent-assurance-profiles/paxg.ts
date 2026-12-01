import { linePattern, type CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "PAXG",
  profile: "paxg-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/paxg",
  reportUrl: "https://framerusercontent.com/assets/MYK9AZ20FCoqgvSxOMgztIRvaM.pdf",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T17:00:00-04:00",
  reportTimeZone: "Eastern Daylight Time (UTC-4)",
  reportIssuedAt: "2026-11-25T23:59:00-05:00",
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
    { label: "October 30, 2026 report date", pattern: /October 30, 2026 at 5:00 PM Eastern Time/ },
    { label: "AICPA examination", pattern: /attestation standards established by the American Institute/ },
    { label: "favorable opinion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i }],
  reportedTotals: [
    { label: "PAXG gold assets", expected: "446552", pattern: linePattern("Total redemption assets in fine troy ounces of gold \\(Exhibit B\\)") },
    { label: "PAXG natively minted tokens", expected: "446552", pattern: linePattern("Total PAXG natively minted tokens \\(Exhibit A line a\\)") },
    { label: "PAXG redeemable tokens", expected: "444601", pattern: /^\s*Less: Amount of PAXG redeemable tokens outstandingi\s+(\d[\d,]*)\s*$/m },
    { label: "PAXG access-restricted temporary difference", expected: "1951", pattern: /^\s*PAXG access-restricted tokens\s+\((\d[\d,]*)\)\s*$/m },
  ],
  reportedAssetTotal: "446552",
  computedAssetTotal: "446552",
  reportedLiabilityTotal: "446552",
};
