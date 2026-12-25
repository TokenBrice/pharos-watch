import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "USDP",
  profile: "usdp-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/usdp",
  reportUrl: "https://framerusercontent.com/assets/VxDuqOd6jBMsdZGIdRv1rP3Hqss.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-21T23:59:00-05:00",
  attestor: "KPMG LLP",
  engagement: "Independent accountants examination under AICPA attestation standards",
  conclusion: "unmodified",
  unit: "USD",
  // Latest (November 30) column only; earlier November 12 amounts are not additive.
  assetRows: [
    { code: "cash", label: "Cash", pattern: /^\s*Cash\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { code: "reverse-repo", label: "Repurchase agreements, at fair value", pattern: /^\s*Repurchase agreements, at fair value\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  // Exhibit A line d redeemable tokens per chain plus line b temporarily access-restricted (frozen)
  // tokens that remain outstanding and fully backed by reserves; sum equals Exhibit A line a total.
  liabilityRows: [
    { code: "ethereum", label: "USDP redeemable ethereum tokens", pattern: /^\s*d\. Total USDP redeemable tokens outstanding\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "solana", label: "USDP redeemable solana tokens", pattern: /^\s*d\. Total USDP redeemable tokens outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "access-restricted", label: "USDP temporarily access-restricted tokens backed by reserves", pattern: /^\s*Total USDP nonredeemable tokensi\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+N\/A\s+N\/A\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s*$/m },
  ],
  requiredText: [
    { label: "KPMG LLP", pattern: /KPMG LLP/ },
    { label: "examined instant", pattern: /November 30,\s+2026\s+at\s+5:00 PM Eastern Time/ },
    { label: "assurance standard", pattern: /attestation standards established by the American Institute/ },
    { label: "unmodified conclusion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: MODIFIED_OPINION_PATTERN }],
  reportedTotals: [
    { label: "Exhibit C redemption assets", expected: "22322847", pattern: /^\s*Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit A natively minted tokens", expected: "22282837", pattern: /^\s*Total USDP natively minted tokens\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: "22268503", pattern: /^\s*Less: Amount of USDP redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C access-restricted temporary difference", expected: "14334", pattern: /^\s*USDP access-restricted tokens\s+\([0-9][0-9,]*\)\s+\(([0-9][0-9,]*)\)\s*$/m },
  ],
  reportedAssetTotal: "22322847",
  computedAssetTotal: "22322847",
  reportedLiabilityTotal: "22282837",
};
