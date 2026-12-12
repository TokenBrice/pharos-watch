import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getIndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import { PROFILE as audd } from "../lib/independent-assurance-profiles/audd";
import { PROFILE as audm } from "../lib/independent-assurance-profiles/audm";
import { PROFILE as ausd } from "../lib/independent-assurance-profiles/ausd";
import { PROFILE as brla } from "../lib/independent-assurance-profiles/brla";
import { PROFILE as fdusd } from "../lib/independent-assurance-profiles/fdusd";
import { PROFILE as gusd } from "../lib/independent-assurance-profiles/gusd";
import { PROFILE as myrc } from "../lib/independent-assurance-profiles/myrc";
import { PROFILE as usdg } from "../lib/independent-assurance-profiles/usdg";
import { PROFILE as rlusd } from "../lib/independent-assurance-profiles/rlusd";
import { assertProfileText, prepareAssuranceExtractionText } from "../lib/independent-assurance-profiles/shared";

// Extracted layout of the October 2026 examination: two examined columns,
// with footnote markers printed inline beside the row labels.
const headers = "October 7, 2026         October 30, 2026";
const table = `
${headers}
GUSD issued and in circulation1    38,211,732.26    35,602,333.53
Market value of the reserve 2:
Cash deposits held at U.S. regulated
financial institutions    $ 39,082,074.82    $ 36,572,671.12
Net cash receivable (payable) due to
timing and settlement differences 3    (870,342.56)    (970,337.59)
Total Reserve    $ 38,211,732.26    $ 35,602,333.53
`;
const monthEndTotals = ["36572671.12", "-970337.59", "35602333.53", "35602333.53"];

function extracted(pattern: RegExp, text = table): string | undefined {
  const raw = text.match(pattern)?.[1];
  return raw == null ? undefined : gusd.normalizeAmount!(raw);
}

const columnOrder = gusd.requiredText.find((check) => check.label === "examined column order")!;

describe("GUSD October examination extraction", () => {
  it("extracts every latest-column amount without subtracting the payable twice", () => {
    expect(gusd.assetRows.map((row) => extracted(row.pattern))).toEqual(["35602333.53"]);
    expect(gusd.liabilityRows.map((row) => extracted(row.pattern))).toEqual(["35602333.53"]);
    expect(gusd.adjustments!.map((row) => extracted(row.pattern))).toEqual(["-970337.59"]);
    expect(gusd.reportedTotals.map((row) => extracted(row.pattern))).toEqual(monthEndTotals);
  });

  it("does not mix the earlier examined instant into month-end accounting", () => {
    const earlierChanged = table
      .replaceAll("38,211,732.26", "1,234,567.89")
      .replace("39,082,074.82", "1,334,567.89")
      .replace("870,342.56", "100,000.00");
    expect(gusd.reportedTotals.map((row) => extracted(row.pattern, earlierChanged))).toEqual(monthEndTotals);
  });

  it("rejects reversed or missing month-end column headers", () => {
    expect(columnOrder.pattern.test(table)).toBe(true);
    expect(columnOrder.pattern.test(table.replace(
      headers,
      "October 30, 2026         October 7, 2026",
    ))).toBe(false);
    expect(columnOrder.pattern.test(table.replace("October 30, 2026", "October 31, 2026"))).toBe(false);
  });

  it.each([
    ["(870,342.56)", "870,342.56"],
    ["(970,337.59)", "970,337.59"],
    ["(870,342.56)", ""],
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
31 October 2026 at 9:00pm Eastern Time (1 November 2026 at 9:00am Hong Kong Time)
nothing has come to our attention that the report is not prepared, in all material respects
Hong Kong, 16 November 2026
issued and in circulation 300,401,056.99 FDUSD
(190,691,522.21 in Ethereum), 57,552,946.18 in BSC, 43,582,686.71 FDUSD in SUI,
8,528,076.21 FDUSD in SOL, 44,738.03 FDUSD in Arbitrum, 1,087.65 FDUSD in TON
(A) Sub-total: 267,345,802.82
(B) US$ held in custody accounts: 34,366,523.64
(A) + (B) Total assets held in Reserve Accounts: US$301,712,326.46
` },
  { profile: brla, heading: "Repurchase Agreements", text: `
UHY Bendoraytes REASONABLE ASSURANCE REPORT NBC TO 3000 ISAE 3000
October 31, 2026 at 11:59:59 PM +UTC adequately presented, in all material respects
November 16, 2026 CAROLINE MEDEIROS VASQUES
Cash or Equivalent 181,324,465.25
Stark Bank S.A. (20018183) 951,268.75
Woovi Instituição de Pagamento Ltda 46,262,566.18
Banco BTG Pactual S.A. (208) 323,403.89
Banco Itaú Unibanco S.A. (341) 128,358,011.34
XP Investimentos (102) 5,429,215.09
Grand Total 181,324,465.25
Polygon PoS Chain 18,412,308.29
Moonbeam Chain 4,294.09
Celo Chain 152,831,655.82
Gnosis Chain 2,874,685.81
Grand Total 174,122,944.01
` },
])("rejects an unreadable October sleeve for $profile.product", ({ profile, heading, text }) => {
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

it("binds USDG visual evidence to the reviewed October PDF and reconciles the later column", () => {
  const manifest = getIndependentAssuranceManifest("USDG");
  const artifact = {
    reportSha256: manifest.reportSha256, reportByteLength: manifest.reportByteLength,
    normalizedTextSha256: manifest.extraction.normalizedTextSha256, pageCount: manifest.extraction.pageCount,
    text: `Total Redemption Assets    $3,121,100,848    $3,010,206,586
Total Redemption assets    $3,121,100,848    $3,010,206,586
Less: Amount of USDG redeemable tokens outstandingi    3,117,690,283    3,005,563,294`,
  };
  const prepared = prepareAssuranceExtractionText(usdg, artifact);
  expect(usdg.reportedTotals.map((row) => amount(row.pattern, prepared)))
    .toEqual(["3005563294", "3010206586", "3010206586", "3005563294"]);
  expect(() => prepareAssuranceExtractionText(usdg, { ...artifact, reportSha256: "0".repeat(64) }))
    .toThrow(/re-review the report/);
});

describe("RLUSD reviewed offline compiler", () => {
  const manifest = getIndependentAssuranceManifest("RLUSD");
  const rlusdText = readFileSync(new URL("./fixtures/rlusd-october-2026.txt", import.meta.url), "utf8");
  const artifact: Parameters<typeof prepareAssuranceExtractionText>[1] = {
    reportSha256: manifest.reportSha256,
    reportByteLength: manifest.reportByteLength,
    normalizedTextSha256: createHash("sha256").update(rlusdText).digest("hex"),
    pageCount: manifest.extraction.pageCount,
    text: rlusdText,
  };

  it("rejects a reversed examined-column header rather than blending periods", () => {
    const check = rlusd.requiredText.find((entry) => entry.label === "examined column order")!;
    expect(check.pattern.test("October 30, 2026 October 13, 2026")).toBe(false);
  });

  it("extracts only the later examined book from exact pdftotext -layout output", () => {
    const prepared = prepareAssuranceExtractionText(rlusd, artifact);
    for (const check of rlusd.requiredText) expect(check.pattern.test(prepared), check.label).toBe(true);
    for (const check of rlusd.rejectedText) expect(check.pattern.test(prepared), check.label).toBe(false);
    for (const [rows, amounts] of [[rlusd.assetRows, manifest.assets], [rlusd.liabilityRows, manifest.liabilities]] as const) {
      expect(rows.map((row) => prepared.match(row.pattern)?.[1]?.replaceAll(",", "")))
        .toEqual(amounts.map((row) => row.amount));
      expect(rows.map(({ code, label }) => ({ code, label }))).toEqual(amounts.map(({ code, label }) => ({ code, label })));
    }
    for (const total of rlusd.reportedTotals) expect(prepared.match(total.pattern)?.[1]?.replaceAll(",", ""), total.label).toBe(total.expected);
    for (const field of ["product", "profile", "officialIndexUrl", "reportUrl", "reportDate", "reportAsOf", "reportTimeZone", "reportIssuedAt", "attestor", "engagement", "conclusion", "unit", "reportedAssetTotal", "computedAssetTotal", "reportedLiabilityTotal"] as const) {
      expect(rlusd[field], field).toBe(manifest[field]);
    }
    expect(artifact.normalizedTextSha256).toBe(manifest.extraction.normalizedTextSha256);
  });

  it.each(["reportSha256", "reportByteLength", "normalizedTextSha256", "pageCount"] as const)("refuses image transcription when %s changes", (key) => {
    const changed = { ...artifact, [key]: typeof artifact[key] === "number" ? artifact[key] + 1 : "changed" };
    expect(() => prepareAssuranceExtractionText(rlusd, changed)).toThrow(/re-review the report/);
  });
});

describe("AUSD reviewed offline compiler", () => {
  const manifest = getIndependentAssuranceManifest("AUSD");
  const ausdText = readFileSync(new URL("./fixtures/ausd-october-2026.txt", import.meta.url), "utf8");
  const artifact: Parameters<typeof prepareAssuranceExtractionText>[1] = {
    reportSha256: manifest.reportSha256,
    reportByteLength: manifest.reportByteLength,
    normalizedTextSha256: createHash("sha256").update(ausdText).digest("hex"),
    pageCount: manifest.extraction.pageCount,
    text: ausdText,
  };

  it("extracts October 31 amounts and binds page 1 text plus reviewed visual schedules", () => {
    const prepared = prepareAssuranceExtractionText(ausd, artifact);
    expect(() => assertProfileText(prepared, ausd)).not.toThrow();
    for (const [rows, amounts] of [[ausd.assetRows, manifest.assets], [ausd.liabilityRows, manifest.liabilities]] as const) {
      expect(rows.map((row) => prepared.match(row.pattern)?.[1]?.replaceAll(",", "")))
        .toEqual(amounts.map((row) => row.amount));
      expect(rows.map(({ code, label }) => ({ code, label }))).toEqual(amounts.map(({ code, label }) => ({ code, label })));
    }
    expect(ausd.adjustments!.map((row) => prepared.match(row.pattern)?.[1]?.replaceAll(",", "")))
      .toEqual(manifest.adjustments!.map((row) => row.amount));
    expect(artifact.normalizedTextSha256).toBe(manifest.extraction.normalizedTextSha256);
  });

  it.each(["reportSha256", "reportByteLength", "normalizedTextSha256", "pageCount"] as const)("refuses image transcription when %s changes", (key) => {
    const changed = { ...artifact, [key]: typeof artifact[key] === "number" ? artifact[key] + 1 : "changed" };
    expect(() => prepareAssuranceExtractionText(ausd, changed)).toThrow(/re-review the report/);
  });
});

it("extracts AUDD November amounts above chain labels", () => {
  const m = getIndependentAssuranceManifest("AUDD");
  for (const [i, row] of audd.liabilityRows.entries()) {
    const prefix = i < 2 ? `Acc: ${i ? "XXXX-XX6566" : "XX9639"} 100% cash $1 ` : "";
    expect(amount(row.pattern, `${i === 1 ? "Value at Westpac " : ""}${m.liabilities[i].amount}\n${prefix}${row.label.replace(" AUDD circulation", "")}`)).toBe(m.liabilities[i].amount);
  }
  expect(audd.requiredText.find(({ label }) => label === "examined instant")!.pattern.test("11:59pm UTC on 30th November 2026")).toBe(true);
});
