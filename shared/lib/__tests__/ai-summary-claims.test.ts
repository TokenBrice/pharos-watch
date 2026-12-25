import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import fdusd from "../../data/stablecoins/coins/fdusd-first-digital.json";
import { buildStaticAiSummaryClaimValues, hasAvailableAiSummaryClaims, resolveAiSummaryClaims, validateAiSummaryClaimTokens } from "../ai-summary-claims";
import type { AiSummaryClaimToken } from "../../types/editorial";
import { ReportCardGradeSchema } from "../../types/report-card-grade";

const gradeToken: AiSummaryClaimToken = { token: "grade", placeholder: "{{grade}}", source: "report-card.grade", factsAsOf: "2026-09-01" };

describe("AI summary claim tokens", () => {
  it("admits static prose and glossary markup without requiring live inputs", () => {
    expect(hasAvailableAiSummaryClaims("Unknown grade is N/A; use {{term:cdp}}CDPs{{/term}}.", undefined)).toBe(true);
  });

  it("withholds supported placeholders with absent or unregistered values", () => {
    expect([
      hasAvailableAiSummaryClaims("Grade {{grade}}.", [gradeToken]),
      hasAvailableAiSummaryClaims("Grade {{grade}}.", undefined, { "report-card.grade": "D" }),
      hasAvailableAiSummaryClaims("Grade {{grade}}.", [gradeToken], { "report-card.grade": null }),
    ]).toEqual([false, false, false]);
  });

  it.each(ReportCardGradeSchema.options)("admits and preserves %s grade", (grade) => {
    expect([
      hasAvailableAiSummaryClaims("Grade {{grade}}.", [gradeToken], { "report-card.grade": grade }),
      resolveAiSummaryClaims("Grade {{grade}}.", [gradeToken], { "report-card.grade": grade }).text,
    ]).toEqual([true, `Grade ${grade}.`]);
  });

  it("requires every present live claim, including finite score and observed zero supply", () => {
    const tokens: AiSummaryClaimToken[] = [
      { token: "score", placeholder: "{{score}}", source: "report-card.score", factsAsOf: "2026-09-01" },
      { token: "supplyUsd", placeholder: "{{supplyUsd}}", source: "stablecoin.circulating-usd", factsAsOf: "2026-09-01" },
    ];
    const text = "Score {{score}}; supply {{supplyUsd}}.";
    expect([
      hasAvailableAiSummaryClaims(text, tokens, { "report-card.score": 0, "stablecoin.circulating-usd": 0 }),
      hasAvailableAiSummaryClaims(text, tokens, { "report-card.score": 45 }),
      hasAvailableAiSummaryClaims(text, tokens, { "report-card.score": Number.NaN, "stablecoin.circulating-usd": 0 }),
      hasAvailableAiSummaryClaims(text, tokens, { "report-card.score": 45, "stablecoin.circulating-usd": -1 }),
    ]).toEqual([true, false, false, false]);
  });

  it.each([
    ["A-", "USDT carries an A- overall grade."],
    ["F", "USDT carries an F overall grade."],
    ["B+", "USDT carries a B+ overall grade."],
  ])("uses the right article before a resolved %s grade", (grade, expected) => {
    expect(resolveAiSummaryClaims("USDT carries a {{grade}} overall grade.", [gradeToken], { "report-card.grade": grade }).text).toBe(expected);
  });

  it.each([null, undefined, "D+", "D-"])("renders unavailable or invalid grade %s as N/A", (grade) => {
    expect(resolveAiSummaryClaims("Grade {{grade}}.", [gradeToken], { "report-card.grade": grade }).text).toBe("Grade N/A.");
  });

  it("resolves registered current values, formats supply, and fails unresolved/malicious closed", () => {
    expect(resolveAiSummaryClaims(
      "Grade {{grade}}, score {{score}}, supply {{supplyUsd}}.",
      [
        gradeToken,
        { token: "score", placeholder: "{{score}}", source: "report-card.score", factsAsOf: "2026-09-01" },
        { token: "supplyUsd", placeholder: "{{supplyUsd}}", source: "stablecoin.circulating-usd", factsAsOf: "2026-09-02" },
      ],
      { "report-card.grade": "B+", "report-card.score": 76.4, "stablecoin.circulating-usd": 12_340_000 },
    )).toEqual({ text: "Grade B+, score 76, supply $12.3M.", factsAsOf: ["2026-09-01", "2026-09-02"], issues: [] });
    expect([
      resolveAiSummaryClaims("Grade {{grade}}.", [gradeToken], { "report-card.grade": "<img src=x onerror=alert(1)>" }).text,
      resolveAiSummaryClaims("Grade {{grade}}.", [gradeToken]).text,
    ]).toEqual(["Grade N/A.", "Grade N/A."]);
  });

  it("enforces schema parity, calendar-valid factsAsOf, and closed N/A rendering", () => {
    expect(validateAiSummaryClaimTokens("{{grade}} and {{grade}} plus {{score}}", [gradeToken])).toEqual([
      { code: "placeholder-count", token: "grade" },
      { code: "unregistered-placeholder", token: "{{score}}" },
    ]);
    expect(validateAiSummaryClaimTokens("{{grade}}", [{ ...gradeToken, source: "stablecoin.circulating-usd" } as unknown as AiSummaryClaimToken])).toEqual([
      { code: "wrong-registration", token: "grade" },
      { code: "unregistered-placeholder", token: "{{grade}}" },
    ]);
    expect([
      validateAiSummaryClaimTokens("Grade {{grade}}.", [{ ...gradeToken, factsAsOf: "2026-99-99" }]),
      validateAiSummaryClaimTokens("Grade {{grade}}.", [{ ...gradeToken, factsAsOf: "2026-02-30" }]),
      validateAiSummaryClaimTokens("Grade {{grade}}.", [gradeToken]),
    ]).toEqual([[{ code: "invalid-facts-as-of", token: "grade" }], [{ code: "invalid-facts-as-of", token: "grade" }], []]);
    expect([
      resolveAiSummaryClaims("Grade {{grade}}.", [{ ...gradeToken, factsAsOf: "2026-99-99" }]).text,
      resolveAiSummaryClaims("Grade {{grade}}.", undefined).text,
      resolveAiSummaryClaims("Grade {{grade}}.", [{ ...gradeToken, placeholder: "{{score}}" } as unknown as AiSummaryClaimToken]).text,
    ]).toEqual(["Grade N/A.", "Grade N/A.", "Grade N/A."]);
  });

  it("keeps every data-file claim token in one-to-one schema parity", () => {
    const summaries = JSON.parse(readFileSync(resolve("data/ai-summaries.json"), "utf8")) as Record<string, { text: string; claimTokens?: AiSummaryClaimToken[] }>;
    for (const [id, summary] of Object.entries(summaries)) expect(validateAiSummaryClaimTokens(summary.text, summary.claimTokens), id).toEqual([]);
  });

  it("handles new claim tokens", () => {
    const t = ([["chainCount", "stablecoin.chain-count"], ["micaStatus", "compliance.mica-status"], ["dewsBand", "stress-signals.dews-band"], ["topReserveShare", "reserves.top-share-pct"]] as const).map(([token, source]) => ({ token, placeholder: `{{${token}}}`, source, factsAsOf: "2026-12-01" }) as AiSummaryClaimToken);
    const s = "{{chainCount}} a {{micaStatus}} {{dewsBand}} {{topReserveShare}}", v = { "stablecoin.chain-count": 9, "compliance.mica-status": "authorized", "stress-signals.dews-band": "WATCH", "reserves.top-share-pct": 85.14 };
    expect([hasAvailableAiSummaryClaims(s, t, v), resolveAiSummaryClaims(s, t, v).text, ...[{ "stablecoin.chain-count": 0 }, { "compliance.mica-status": "x" }, { "stress-signals.dews-band": "x" }, { "reserves.top-share-pct": 101 }].map((b) => hasAvailableAiSummaryClaims(s, t, { ...v, ...b })), buildStaticAiSummaryClaimValues({ contracts: [{ chain: "ethereum", address: "0x1", decimals: 6 }], mica: { status: "pending" } })]).toEqual([true, "9 an Authorized Watch 85.1%", false, false, false, false, { "stablecoin.chain-count": 1, "compliance.mica-status": "pending" }]);
  });
});

describe("AI summary editorial corrections", () => {
  const summaries = JSON.parse(readFileSync(resolve("data/ai-summaries.json"), "utf8")) as Record<string, { text: string; updatedAt: string; authoredBy: string; reviewedBy?: string; factsAsOf?: string }>;
  it("preserves USDF, Hubble, RedCoin, BRLA, and FDUSD editorial corrections", () => {
    const usdf = summaries["usdf-flipcash"];
    expect(usdf.text).not.toMatch(/no DEX pair|no Jupiter market|platform demonstration/);
    expect(usdf.text).toContain("neither is an admitted price source");
    expect(usdf.text).toContain("launched but awaiting data while the quote's source is unresolved");
    expect([usdf.authoredBy, usdf.updatedAt, usdf.reviewedBy]).toEqual(["ai", "2026-10-27", undefined]);
    expect(summaries["usdh-hubble"].text).not.toMatch(/borrow app remains (?:live|operational)/);
    expect(summaries["usdh-hubble"].text).toContain("Hubble governance switched off new borrowing and collateral deposits on December 18, 2026");
    expect(summaries["hkd-hsbc"].text).not.toMatch(/names no blockchain|no reserve report/);
    expect(summaries["hkd-hsbc"].text).toContain("not independent verification of public-chain supply");
    expect(summaries["brla-brla-digital"].text).toMatch(/November 2026 report.*cash and cash equivalents/);
    expect(summaries["brla-brla-digital"].factsAsOf).toBe("2026-12-24");
    expect(fdusd.oneLiner).toContain("backed by U.S. Treasury bills and U.S. dollars held in custody accounts");
  });
});
