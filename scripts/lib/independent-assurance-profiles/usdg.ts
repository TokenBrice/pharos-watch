import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "USDG",
  profile: "usdg-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/usdg",
  reportUrl: "https://framerusercontent.com/assets/c843uA8uUisbW2KlVFJsqHa3Vo.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-23T23:59:00+08:00",
  attestor: "KPMG LLP",
  engagement: "Independent reasonable assurance under Singapore Standard on Assurance Engagements 3000",
  conclusion: "unmodified",
  unit: "USD",
  // The November 12 comparison column is not additive.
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
    { label: "examined instant", pattern: /12 November 2026 and 30 November 2026 at 5:00 PM United\s+States Eastern Time/ },
    { label: "examined column order", pattern: /November 12, 2026\s+November 30, 2026/ },
    // Page 4 reads 23 December 2026. Poppler cannot map the second digit.
    { label: "signature date", pattern: /Singapore\s+2\S December 2026/ },
    { label: "no repurchase agreements", pattern: /^\s*Repurchase agreements, at fair value\s+-\s+-\s*$/m },
    { label: "assurance standard", pattern: /Singapore Standard on Assurance Engagements 3000/ },
    { label: "examined exhibits", pattern: /Exhibits A, B and C have been properly prepared and presented, in all material respects, in\s+accordance with the Criteria/ },
    { label: "unmodified conclusion", pattern: /In our opinion, the Management.s Assertion has been properly stated[\s\S]*?in all material respects/ },
    { label: "all tokens redeemable", pattern: /All USDG tokens are redeemable\. There are no temporary or permanent USDG nonredeemable tokens/ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: MODIFIED_OPINION_PATTERN }],
  reportedTotals: [
    { label: "Exhibit A redeemable tokens", expected: "2582046813", pattern: /USDG tokens as of November 30, 2026[\s\S]*?Total USDG redeemable tokens\s+d\.\s+[\d,]+\s+[\d,]+\s+[\d,]+\s+[\d,]+\s+[\d,]+\s+[\d,]+\s+[\d,]+\s+([\d,]+)\s*$/m },
    { label: "Exhibit B redemption assets", expected: "2587539431", pattern: /^\s*Total Redemption Assets\s+\$[\d,]+\s+\$([\d,]+)\s*$/m },
    { label: "Exhibit C redemption assets", expected: "2587539431", pattern: /^\s*Total Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: "2582046813", pattern: /^\s*Less: Amount of USDG redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  reportedAssetTotal: "2587539431",
  computedAssetTotal: "2587539431",
  reportedLiabilityTotal: "2582046813",
};
