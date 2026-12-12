import type { CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "USDG",
  profile: "usdg-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/usdg",
  reportUrl: "https://framerusercontent.com/assets/4NMxaHYuJDy57R5ExgOA8MKNBTk.pdf",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T17:00:00-04:00",
  reportTimeZone: "Eastern Daylight Time (UTC-4)",
  reportIssuedAt: "2026-12-10T23:59:00+08:00",
  attestor: "KPMG LLP",
  engagement: "Independent reasonable assurance under Singapore Standard on Assurance Engagements 3000",
  conclusion: "unmodified",
  unit: "USD",
  // Poppler omits part of the opinion and all of Exhibit A. Only the exact
  // reviewed artifact may supply those lines. Exhibit C remains machine-read.
  reviewedImageExtraction: {
    reportSha256: "b3514c81539986b53b77a3092e40360b9941c00aac452748895f875869bca433",
    reportByteLength: 2186012,
    normalizedTextSha256: "3da7a41d8abffd2f865b6783562de2c8bc710f9ca73c7913f9e17776f2fd25b1",
    pageCount: 14,
    tool: "Poppler pdftotext -layout with visual review of the page 4 opinion and page 8 Exhibit A seven-chain total against Exhibit C",
    text: "In our opinion, the Management's Assertion has been properly stated [...] in all material respects\nExhibit A October 30 redeemable tokens 3,005,563,294",
  },
  // The October 22 comparison column is not additive.
  assetRows: [
    { code: "cash", label: "Cash", pattern: /^\s*Cash\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { code: "government-mmf", label: "Government money market funds, at net asset value", pattern: /^\s*Government money market funds, at\s*\n\s*\$[\d,]+\s+\$([\d,]+)\s*\n\s*net asset value\s*$/m },
    { code: "treasury-bills", label: "Obligations of U.S. Treasury, at fair value", pattern: /^\s*Obligations of U\.S\. Treasury, at fair\s*\n\s*\$[\d,]+\s+\$([\d,]+)\s*\n\s*value\s*$/m },
  ],
  // Exhibit A's seven-chain total (Mantle added in September) is also printed in Exhibit C.
  liabilityRows: [
    { code: "all-native-chains", label: "USDG redeemable tokens: Ethereum, Solana, Ink, X Layer, Arbitrum One, Robinhood and Mantle (Exhibit A total carried to Exhibit C)", pattern: /^\s*Less: Amount of USDG redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  requiredText: [
    { label: "KPMG LLP", pattern: /KPMG LLP/ },
    { label: "examined instant", pattern: /22 October 2026 and 30 October 2026 at 5:00 PM United States\s+Eastern Time/ },
    { label: "examined column order", pattern: /October 22, 2026\s+October 30, 2026/ },
    { label: "signature date", pattern: /Singapore\s+10 December 2026/ },
    { label: "no repurchase agreements", pattern: /^\s*Repurchase agreements, at fair value\s+-\s+-\s*$/m },
    { label: "assurance standard", pattern: /Singapore Standard on Assurance Engagements 3000/ },
    { label: "examined exhibits", pattern: /Exhibits A, B and C have been properly prepared and presented, in all material respects, in\s+accordance with the Criteria/ },
    { label: "unmodified conclusion", pattern: /In our opinion, the Management.s Assertion has been properly stated[\s\S]*?in all material respects/ },
    { label: "all tokens redeemable", pattern: /All USDG tokens are redeemable\. There are no temporary or permanent USDG nonredeemable tokens/ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i }],
  reportedTotals: [
    { label: "Exhibit A redeemable tokens", expected: "3005563294", pattern: /^Exhibit A October 30 redeemable tokens ([\d,]+)$/m },
    { label: "Exhibit B redemption assets", expected: "3010206586", pattern: /^\s*Total Redemption Assets\s+\$[\d,]+\s+\$([\d,]+)\s*$/m },
    { label: "Exhibit C redemption assets", expected: "3010206586", pattern: /^\s*Total Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: "3005563294", pattern: /^\s*Less: Amount of USDG redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  reportedAssetTotal: "3010206586",
  computedAssetTotal: "3010206586",
  reportedLiabilityTotal: "3005563294",
};
