import { verifyAssuranceProfile, verifyAssuranceRegistry } from "../lib/independent-assurance-profiles/verify";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getIndependentAssuranceManifest, reconcileIndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import { PROFILE as audd } from "../lib/independent-assurance-profiles/audd";
import { PROFILE as audm } from "../lib/independent-assurance-profiles/audm";
import { PROFILE as ausd } from "../lib/independent-assurance-profiles/ausd";
import { PROFILE as brla } from "../lib/independent-assurance-profiles/brla";
import { PROFILE as fdusd } from "../lib/independent-assurance-profiles/fdusd";
import { PROFILE as gusd } from "../lib/independent-assurance-profiles/gusd";
import { PROFILE as myrc } from "../lib/independent-assurance-profiles/myrc";
import { PROFILE as usdg } from "../lib/independent-assurance-profiles/usdg";
import { PROFILE as rlusd } from "../lib/independent-assurance-profiles/rlusd";
import { assertProfileText, MODIFIED_OPINION_PATTERN, prepareAssuranceExtractionText } from "../lib/independent-assurance-profiles/shared";
import { straitsxProfile } from "../lib/independent-assurance-profiles/straitsx";

// Extracted layout of the November 2026 examination: two examined columns,
// with footnote markers (including a superscript ³) printed inline beside the row labels.
const headers = "November 6, 2026         November 30, 2026";
const table = `
${headers}
GUSD issued and in circulation1    34,550,407.44    33,800,888.00
Market value of the reserve 2:
Cash deposits held at U.S. regulated
financial institutions    $ 35,520,745.03    $ 35,236,270.24
Net cash receivable (payable) due to
timing and settlement differences³    (970,337.59)    (1,435,382.24)
Total Reserve    $ 34,550,407.44    $ 33,800,888.00
`;
const monthEndTotals = ["35236270.24", "-1435382.24", "33800888.00", "33800888.00"];

function extracted(pattern: RegExp, text = table): string | undefined {
  const raw = text.match(pattern)?.[1];
  return raw == null ? undefined : gusd.normalizeAmount!(raw);
}

const columnOrder = gusd.requiredText.find((check) => check.label === "examined column order")!;

describe("GUSD November examination extraction", () => {
  it("extracts every latest-column amount without subtracting the payable twice", () => {
    expect(gusd.assetRows.map((row) => extracted(row.pattern))).toEqual(["33800888.00"]);
    expect(gusd.liabilityRows.map((row) => extracted(row.pattern))).toEqual(["33800888.00"]);
    expect(gusd.adjustments!.map((row) => extracted(row.pattern))).toEqual(["-1435382.24"]);
    expect(gusd.reportedTotals.map((row) => extracted(row.pattern))).toEqual(monthEndTotals);
  });

  it("does not mix the earlier examined instant into month-end accounting", () => {
    const earlierChanged = table
      .replaceAll("34,550,407.44", "1,234,567.89")
      .replace("35,520,745.03", "1,334,567.89")
      .replace("970,337.59", "100,000.00");
    expect(gusd.reportedTotals.map((row) => extracted(row.pattern, earlierChanged))).toEqual(monthEndTotals);
  });

  it("rejects reversed or missing month-end column headers", () => {
    expect(columnOrder.pattern.test(table)).toBe(true);
    expect(columnOrder.pattern.test(table.replace(
      headers,
      "November 30, 2026         November 6, 2026",
    ))).toBe(false);
    expect(columnOrder.pattern.test(table.replace("November 30, 2026", "November 29, 2026"))).toBe(false);
  });

  it.each([
    ["(970,337.59)", "970,337.59"],
    ["(1,435,382.24)", "1,435,382.24"],
    ["(970,337.59)", ""],
  ])("withholds settlement extraction when signed column %s becomes %s", (before, after) => {
    expect(extracted(gusd.adjustments![0].pattern, table.replace(before, after))).toBeUndefined();
  });
});

const text = readFileSync(new URL("../../worker/src/cron/reserve-adapters/__tests__/fixtures/myrc-report-2026-08.txt", import.meta.url), "utf8");
function amount(pattern: RegExp, source = text) {
  return source.match(pattern)?.[1]?.replaceAll(",", "");
}

it("keeps the revised November AUDM cash column separate from the four chain supplies", () => {
  const revised = `
Catena Digital   Stablecoin and Wrapped Token Relief) Instrument 2025/867
30th November 2026   1:1 ratio
Westpac Banking Corporation   Asset Class   Balance   Blockchain   Token supply
Cash   $3,486,817.78   Ethereum   $3,178,842.25
Cash          $80.00   Redbelly      $51,012.00
Cash          $15.00   Solana       $174,815.02
Cash              $-   Base          $81,128.52
Total Reserve Accounts AUD   $3,486,912.78   Total AUDM   $3,485,797.79
Drew Bradford   CEO`;
  const manifest = getIndependentAssuranceManifest("AUDM");
  assertProfileText(revised, audm);
  expect(audm.assetRows.map((row) => amount(row.pattern, revised))).toEqual(manifest.assets.map((row) => row.amount));
  expect(audm.liabilityRows.map((row) => amount(row.pattern, revised))).toEqual(manifest.liabilities.map((row) => row.amount));
  const superseded = revised.replace("$3,486,912.78   Total AUDM   $3,485,797.79", "$3,485,797.79   Total AUDM   $3,486,912.78");
  expect(() => assertProfileText(superseded, audm)).toThrow("AUDM reserve total");
});

it.each([
  { profile: fdusd, heading: "Fixed Deposit", text: `
AOGB CPA Limited
International Standard on Assurance Engagements 3000 (Revised)
independent limited assurance conclusion
30 November 2026 at 9:00pm Eastern Time (1 December 2026 at 10:00am Hong Kong Time)
nothing has come to our attention that the report is not prepared, in all material respects
Hong Kong, 14 December 2026
issued and in circulation 278,330,633.31 FDUSD
(172,240,650.83 in Ethereum), 53,933,394.15 in BSC, 43,582,686.71 FDUSD in SUI,
8,528,075.94 FDUSD in SOL, 44,738.03 FDUSD in Arbitrum, 1,087.65 FDUSD in TON
(A) Sub-total: 166,923,697.70
(B) US$ held in custody accounts: 112,581,424.15
(A) + (B) Total assets held in Reserve Accounts: US$279,505,121.85
` },
  { profile: brla, heading: "Repurchase Agreements", text: `
UHY Bendoraytes REASONABLE ASSURANCE REPORT NBC TO 3000 ISAE 3000
November 30, 2026 at 9:00:00 PM BRT (UTC-3) adequately presented, in all material respects
December 16, 2026 CAROLINE MEDEIROS VASQUES
Cash or Equivalent 353,147,884.39
Stark Bank S.A. (20018183) 627,746.13
Woovi Instituição de Pagamento Ltda 6,583,113.36
Banco BTG Pactual S.A. (208) 15.77
Banco Itaú Unibanco S.A. (341) 340,597,450.97
XP Investimentos (102) 5,339,558.16
Grand Total 353,147,884.39
Polygon PoS Chain 18,360,383.69
Celo Chain 275,724,338.23
Gnosis Chain 2,961,184.26
Ethereum Mainnet 32,668.12
Base Chain 427,353.08
BNB Smart Chain 87,323.94
Avalanche C-Chain 0.99
Tempo Chain 50,100.00
Arc Chain 100.99
Grand Total 297,643,453.30
` },
])("rejects an unreadable sleeve for $profile.product", ({ profile, heading, text }) => {
  const manifest = getIndependentAssuranceManifest(profile.product);
  expect(() => assertProfileText(text, profile)).not.toThrow();
  expect(profile.assetRows.map((row) => amount(row.pattern, text))).toEqual(manifest.assets.map((row) => row.amount));
  expect(profile.liabilityRows.map((row) => amount(row.pattern, text))).toEqual(manifest.liabilities.map((row) => row.amount));
  const unreadableRows = [`${heading}    unreadable`, heading.replace(" ", "\n   ") + "    unreadable"];
  if (profile === fdusd) unreadableRows.push("(B)\n  Sub-total: unreadable");
  for (const row of unreadableRows) {
    expect(() => assertProfileText(`${text}  ${row}`, profile)).toThrow(/rejected unexpected .* sleeve/);
  }
  expect(() => assertProfileText(`${text}\f  ${heading}    unreadable`, profile)).toThrow(/rejected unexpected .* sleeve/);
});

describe("MYRC examined schedule extraction", () => {
  it("extracts actual cash/fund and net-circulation amounts without deducting authorized tokens twice", () => {
    expect(myrc.assetRows.map((row) => amount(row.pattern))).toEqual(["1200903.77", "600000.00"]);
    expect(myrc.liabilityRows.map((row) => amount(row.pattern))).toEqual(["1800903.74"]);
    expect(myrc.adjustments?.map((row) => amount(row.pattern))).toEqual(["4564394.91"]);
    expect(myrc.reportedTotals.map((row) => amount(row.pattern))).toEqual(myrc.reportedTotals.map((row) => row.expected));
    expect(myrc.requiredText.every((check) => check.pattern.test(text))).toBe(true);
    expect(myrc.rejectedText.some((check) => check.pattern.test(text))).toBe(false);
    expect(myrc).not.toHaveProperty("reportIssuedAt");
  });

  it.each([
    ["31 August 2026 at 11:59 PM GMT+8", "30 September 2026 at 11:59 PM GMT+8"],
    ["Malaysian Ringgit Coin (“MYRC”)", "Malaysian Ringgit Coin (“OTHER”)"],
    ["is fairly stated", "is not fairly stated"],
    ["AF 002378", "AF 999999"],
    ["6,365,298.65", "6,365,299.65"],
  ])("rejects changed examined identity, period or criterion: %s", (before, after) => {
    const changed = text.replaceAll(before, after);
    expect(myrc.requiredText.every((check) => check.pattern.test(changed))).toBe(false);
  });

  it("detects changed accounting totals instead of flattening the reported/breakdown difference", () => {
    const changed = text.replaceAll("1,800,903.77", "1,800,903.78");
    expect(myrc.reportedTotals.some((row) => amount(row.pattern, changed) !== row.expected)).toBe(true);
    expect(myrc.reportedAssetTotal).toBe("1800903.74");
    expect(myrc.computedAssetTotal).toBe("1800903.77");
  });

  it("withholds a renamed fund category and an absent examination extraction", () => {
    expect(amount(myrc.assetRows[1].pattern, text.replace("Halogen Shariah MYR Liquid", "Unreviewed Asset"))).toBeUndefined();
    expect(myrc.requiredText.every((check) => check.pattern.test(""))).toBe(false);
  });
});

const reportText = (name: string) => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), "utf8");
type Row = { code: string; label: string; pattern: RegExp };
const extractRows = (rows: readonly Row[], profile: typeof rlusd, source: string) => rows.map(({ code, label, pattern }) => {
  const raw = source.match(pattern)?.[1];
  return { code, label, amount: raw && (profile.normalizeAmount?.(raw) ?? raw.replaceAll(",", "")) };
});
const reviewedRows = (rows: readonly { code: string; label: string; amount: string }[]) =>
  rows.map(({ code, label, amount }) => ({ code, label, amount }));

function expectReviewedExtraction(profile: typeof rlusd, source: string) {
  const manifest = getIndependentAssuranceManifest(profile.product);
  assertProfileText(source, profile);
  expect(extractRows(profile.assetRows, profile, source)).toEqual(reviewedRows(manifest.assets));
  expect(extractRows(profile.liabilityRows, profile, source)).toEqual(reviewedRows(manifest.liabilities));
  expect(extractRows(profile.adjustments!, profile, source)).toEqual(reviewedRows(manifest.adjustments!));
}

it("extracts AUSD's November 30 schedules from the text layer, never the November 24 ones", () => {
  const source = reportText("ausd-november-2026");
  const { extraction } = getIndependentAssuranceManifest("AUSD");
  expect(createHash("sha256").update(source).digest("hex")).toBe(extraction.normalizedTextSha256);
  expect(ausd).not.toHaveProperty("reviewedImageExtraction");
  expectReviewedExtraction(ausd, source);
  expect(() => assertProfileText(source.replaceAll("152,653,062", "147,934,724"), ausd)).toThrow("November 30 reserve assets total");
});

it("deducts RLUSD's signed timing adjustment from gross holdings to reach the printed total", () => {
  const manifest = getIndependentAssuranceManifest("RLUSD");
  expect(manifest.adjustments).toEqual([expect.objectContaining({ kind: "net-other-assets", amount: "-5000000" })]);
  expect(manifest.reportedAssetTotal).toBe("2874471047");
  expect(BigInt(manifest.reportedAssetTotal) + BigInt(manifest.adjustments![0].amount)).toBe(2_869_471_047n);
  expect(rlusd.reportedTotals.filter(({ expected }) => expected === "2869471047")).toHaveLength(2);
  expect(reconcileIndependentAssuranceManifest(manifest).collateralizationRatio).toBeCloseTo(2_869_471_047 / 2_723_179_293, 12);
});

describe.each([rlusd])("$product reviewed visual extraction", (profile) => {
  const manifest = getIndependentAssuranceManifest(profile.product);
  const layout = reportText(`${profile.product.toLowerCase()}-november-2026`);
  const artifact = {
    reportSha256: manifest.reportSha256,
    reportByteLength: manifest.reportByteLength,
    normalizedTextSha256: createHash("sha256").update(layout).digest("hex"),
    pageCount: manifest.extraction.pageCount,
    text: layout,
  };

  it("matches the reviewed totals and exact artifact", () => {
    const prepared = prepareAssuranceExtractionText(profile, artifact);
    expectReviewedExtraction(profile, prepared);
    expect(rlusd.requiredText.find((r) => r.label === "examined column order")!.pattern.test("November 30, 2026 November 9, 2026")).toBe(false);
    for (const row of rlusd.reportedTotals) expect(amount(row.pattern, prepared), row.label).toBe(row.expected);
    for (const field of ["product", "profile", "officialIndexUrl", "reportUrl", "reportDate", "reportAsOf", "reportTimeZone", "reportIssuedAt", "attestor", "engagement", "conclusion", "unit", "reportedAssetTotal", "computedAssetTotal", "reportedLiabilityTotal"] as const) {
      expect(rlusd[field], field).toBe(manifest[field]);
    }
    expect(artifact.normalizedTextSha256).toBe(manifest.extraction.normalizedTextSha256);
  });

  it.each(["reportSha256", "reportByteLength", "normalizedTextSha256", "pageCount"] as const)("refuses image transcription when %s changes", (key) => {
    const changed = { ...artifact, [key]: typeof artifact[key] === "number" ? artifact[key] + 1 : "changed" };
    expect(() => prepareAssuranceExtractionText(profile, changed)).toThrow(/re-review the report/);
  });
});

it("extracts USDG's four November totals, never the comparison column", () => {
  const exhibits = `USDG tokens as of November 30, 2026
Total USDG redeemable tokens  d.  1 1 1 1 1 1 1 2,582,046,813
Total Redemption Assets  $1  $2,587,539,431
Total Redemption assets  $1  $2,587,539,431
Less: Amount of USDG redeemable tokens outstandingi  1  2,582,046,813`;
  expect(usdg.reportedTotals.map((row) => amount(row.pattern, exhibits))).toEqual(["2582046813", "2587539431", "2587539431", "2582046813"]);
});

it("takes USDG's unreadable signature digit only from the reviewed report", () => {
  const { extraction: { normalizedTextSha256, pageCount }, ...manifest } = getIndependentAssuranceManifest("USDG");
  const prepare = (reportSha256 = manifest.reportSha256) =>
    prepareAssuranceExtractionText(usdg, { ...manifest, reportSha256, normalizedTextSha256, pageCount, text: "Singapore\n 2\x16 December 2026" });
  const signed = (text: string) => [usdg.requiredText.find(({ label }) => label === "signature date")!.pattern.test(text), usdg.rejectedText.some(({ pattern }) => pattern.test(text))];
  expect([signed(prepare()), signed("Singapore\n 29 December 2026")]).toEqual([[true, false], [false, true]]);
  expect(() => prepare("changed")).toThrow(/re-review the report/);
});

it("extracts AUDD November amounts above chain labels", () => {
  const m = getIndependentAssuranceManifest("AUDD");
  for (const [i, row] of audd.liabilityRows.entries()) {
    const prefix = i < 2 ? `Acc: ${i ? "XXXX-XX6566" : "XX9639"} 100% cash $1 ` : "";
    expect(amount(row.pattern, `${i === 1 ? "Value at Westpac " : ""}${m.liabilities[i].amount}\n${prefix}${row.label.replace(" AUDD circulation", "")}`)).toBe(m.liabilities[i].amount);
  }
  expect(audd.requiredText.find(({ label }) => label === "examined instant")!.pattern.test("11:59pm UTC on 30th November 2026")).toBe(true);
  expect(MODIFIED_OPINION_PATTERN.test("unqualified opinion")).toBe(false);
  for (const p of ["qualified\nopinion", "adverse  opinion", "disclaimer\nof\nopinion", "except\nfor"]) expect(MODIFIED_OPINION_PATTERN.test(p)).toBe(true);
  expect(straitsxProfile("XSGD", "SGD", "1", "1").liabilityRows).toHaveLength(11);
  expect(straitsxProfile("XUSD", "USD", "1", "1").liabilityRows.map((r) => r.code)).toEqual(["erc20", "bep20", "pos", "sol"]);
  for (const [product, unit] of [["XSGD", "SGD"], ["XUSD", "USD"]] as const) {
    const zeroMonad = straitsxProfile(product, unit, "1", "1").requiredText.find(({ label }) => label.includes("Monad"))!.pattern;
    expect([`${product} (MONAD)5    0`, `${product} (MONAD)5    10`, ""].map((row) => zeroMonad.test(row))).toEqual([true, false, false]);
  }
});

describe("offline assurance review", () => {
  it("reports all differing pins with row paths and leaves extraction independent", () => {
    const manifest = getIndependentAssuranceManifest("GUSD");
    const changed = {
      ...gusd, reportDate: "2000-01-01", reportedAssetTotal: "1",
      assetRows: gusd.assetRows.map((row) => ({ ...row, label: "changed" })),
    };
    expect(verifyAssuranceProfile("GUSD", changed, manifest)).toEqual([
      expect.stringContaining("GUSD.reportDate"),
      expect.stringContaining("GUSD.reportedAssetTotal"),
      expect.stringContaining("GUSD.assets[0].label"),
    ]);
    expect(verifyAssuranceProfile("GUSD", gusd, manifest)).toEqual([]);
  });

  it("rejects missing products in either registry", () => {
    expect(verifyAssuranceRegistry({ GUSD: gusd }, { AUDD: audd })).toEqual([
      "No reviewed manifest for GUSD", "No offline compiler profile for AUDD",
    ]);
  });
});
