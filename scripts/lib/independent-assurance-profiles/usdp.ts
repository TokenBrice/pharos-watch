import type { CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "USDP",
  profile: "usdp-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/usdp",
  reportUrl: "https://framerusercontent.com/assets/BgOxpoo1ulZlz8wW58pA6NRKQg.pdf",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T17:00:00-04:00",
  reportTimeZone: "Eastern Daylight Time (UTC-4)",
  reportIssuedAt: "2026-11-25T23:59:00-05:00",
  attestor: "KPMG LLP",
  engagement: "Independent accountants examination under AICPA attestation standards",
  conclusion: "unmodified",
  unit: "USD",
  // Latest (October 30) column only; earlier October 22 amounts are not additive.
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
    { label: "examined instant", pattern: /October 30,\s+2026 at\s+5:00 PM Eastern Time/ },
    { label: "assurance standard", pattern: /attestation standards established by the American Institute/ },
    { label: "unmodified conclusion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i }],
  reportedTotals: [
    { label: "Exhibit C redemption assets", expected: "22536743", pattern: /^\s*Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit A natively minted tokens", expected: "22498494", pattern: /^\s*Total USDP natively minted tokens\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: "22282835", pattern: /^\s*Less: Amount of USDP redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C access-restricted temporary difference", expected: "215659", pattern: /^\s*USDP access-restricted tokens\s+\([0-9][0-9,]*\)\s+\(([0-9][0-9,]*)\)\s*$/m },
  ],
  reportedAssetTotal: "22536743",
  computedAssetTotal: "22536743",
  reportedLiabilityTotal: "22498494",
};
