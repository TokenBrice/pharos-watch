import type { CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "PYUSD",
  profile: "pyusd-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/pyusd",
  reportUrl: "https://framerusercontent.com/assets/VfwLRk3Dn3DTGvutNQ1mgD2e3ms.pdf",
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
    { code: "treasury-bills", label: "Obligations of U.S. Treasury, at fair value", pattern: /^\s*Obligations of U\.S\. Treasury, at fair value\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  // Exhibit A line d redeemable tokens per chain plus line b temporarily access-restricted (frozen)
  // tokens that remain outstanding and fully backed by reserves; sum equals Exhibit A line a total.
  liabilityRows: [
    { code: "ethereum", label: "PYUSD redeemable ethereum tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "solana", label: "PYUSD redeemable solana tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "arbitrum", label: "PYUSD redeemable arbitrum tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "stellar", label: "PYUSD redeemable stellar tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "polygon", label: "PYUSD redeemable polygon tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "ink", label: "PYUSD redeemable ink tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "x-layer", label: "PYUSD redeemable x-layer tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m },
    { code: "stable", label: "PYUSD redeemable stable tokens", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s*$/m },
    { code: "access-restricted", label: "PYUSD temporarily access-restricted tokens backed by reserves", pattern: /types of PYUSD tokens as of October 30, 2026[\s\S]*?Total PYUSD nonredeemable tokensi\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+([0-9][0-9,]*)\s*$/m },
  ],
  requiredText: [
    { label: "KPMG LLP", pattern: /KPMG LLP/ },
    { label: "examined instant", pattern: /October 30,\s+2026\s+at 5:00\s+PM\s+Eastern\s+Time/ },
    { label: "assurance standard", pattern: /attestation standards established by the American Institute/ },
    { label: "unmodified conclusion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i }],
  reportedTotals: [
    { label: "Exhibit C redemption assets", expected: "2841351208", pattern: /^\s*Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit A natively minted tokens", expected: "2834081181", pattern: /^\s*tokens \(Exhibit A line a\)\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: "2833799055", pattern: /^\s*Less: Amount of PYUSD redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C access-restricted temporary difference", expected: "282126", pattern: /^\s*PYUSD access-restricted tokens\s+\([0-9][0-9,]*\)\s+\(([0-9][0-9,]*)\)\s*$/m },
  ],
  reportedAssetTotal: "2841351208",
  computedAssetTotal: "2841351208",
  reportedLiabilityTotal: "2834081181",
};
