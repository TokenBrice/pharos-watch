import { MODIFIED_OPINION_PATTERN, type CompilerProfile } from "./shared";

const period = {
  reportUrl: "https://framerusercontent.com/assets/a6gPmqlTHzJPJwIGBUfLe5Nl9x0.pdf",
  reportDate: "2026-11-30",
  reportAsOf: "2026-11-30T17:00:00-05:00",
  reportTimeZone: "Eastern Standard Time (UTC-5)",
  reportIssuedAt: "2026-12-21T23:59:00-05:00",
  conclusion: "unmodified",
  reportedAssetTotal: "2319550078",
  computedAssetTotal: "2319550078",
  reportedLiabilityTotal: "2311861258",
} as const;

const totals = {
  exhibitCRedeemableTokens: "2311579132",
  exhibitCAccessRestrictedTemporary: "282126",
};

const periodChecks = {
  examinedInstant: /November 30,\s+2026\s+at 5:00\s+PM\s+Eastern\s+Time/,
};

const examinedDate = /types of PYUSD tokens as of November 30, 2026/;
function examinedColumn(row: RegExp) {
  return new RegExp(examinedDate.source + row.source, row.flags);
}

export const PROFILE: CompilerProfile = {
  ...period,
  product: "PYUSD",
  profile: "pyusd-v1",
  officialIndexUrl: "https://www.paxos.com/transparency/pyusd",
  attestor: "KPMG LLP",
  engagement: "Independent accountants examination under AICPA attestation standards",
  unit: "USD",
  // Latest (November 30) column only; earlier November 12 amounts are not additive.
  assetRows: [
    { code: "cash", label: "Cash", pattern: /^\s*Cash\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { code: "reverse-repo", label: "Repurchase agreements, at fair value", pattern: /^\s*Repurchase agreements, at fair value\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { code: "treasury-bills", label: "Obligations of U.S. Treasury, at fair value", pattern: /^\s*Obligations of U\.S\. Treasury, at fair value\s+-\s+\$?([0-9][0-9,]*)\s*$/m },
  ],
  // Exhibit A line d redeemable tokens per chain plus line b temporarily access-restricted (frozen)
  // tokens that remain outstanding and fully backed by reserves; sum equals Exhibit A line a total.
  liabilityRows: [
    { code: "ethereum", label: "PYUSD redeemable ethereum tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "solana", label: "PYUSD redeemable solana tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "arbitrum", label: "PYUSD redeemable arbitrum tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "stellar", label: "PYUSD redeemable stellar tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "polygon", label: "PYUSD redeemable polygon tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "ink", label: "PYUSD redeemable ink tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "x-layer", label: "PYUSD redeemable x-layer tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s*$/m) },
    { code: "stable", label: "PYUSD redeemable stable tokens", pattern: examinedColumn(/[\s\S]*?Total PYUSD redeemable tokens\s+d\.\s+outstanding\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s+[0-9][0-9,]*\s*$/m) },
    { code: "access-restricted", label: "PYUSD temporarily access-restricted tokens backed by reserves", pattern: examinedColumn(/[\s\S]*?Total PYUSD nonredeemable tokensi\s+[0-9][0-9,]*\s+[0-9][0-9,]*\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+N\/A\s+([0-9][0-9,]*)\s*$/m) },
  ],
  requiredText: [
    { label: "KPMG LLP", pattern: /KPMG LLP/ },
    { label: "examined instant", pattern: periodChecks.examinedInstant },
    { label: "assurance standard", pattern: /attestation standards established by the American Institute/ },
    { label: "unmodified conclusion", pattern: /In our opinion, Management.s Assertion is fairly stated, in all material respects/ },
    { label: "frozen tokens backed by reserves", pattern: /These tokens remain outstanding and are fully backed by reserves at all times\./ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: MODIFIED_OPINION_PATTERN }],
  reportedTotals: [
    { label: "Exhibit C redemption assets", expected: period.reportedAssetTotal, pattern: /^\s*Redemption assets\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit A natively minted tokens", expected: period.reportedLiabilityTotal, pattern: /^\s*tokens \(Exhibit A line a\)\s+[0-9][0-9,]*\s+([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C redeemable tokens", expected: totals.exhibitCRedeemableTokens, pattern: /^\s*Less: Amount of PYUSD redeemable tokens outstandingi\s+\$?[0-9][0-9,]*\s+\$?([0-9][0-9,]*)\s*$/m },
    { label: "Exhibit C access-restricted temporary difference", expected: totals.exhibitCAccessRestrictedTemporary, pattern: /^\s*PYUSD access-restricted tokens\s+\([0-9][0-9,]*\)\s+\(([0-9][0-9,]*)\)\s*$/m },
  ],
};
