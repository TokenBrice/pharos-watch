import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { DailyDigestResponseOutputSchema } from "@shared/types/digest";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { describe, it, expect } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeDigestRow } from "../../test-helpers/__shared/fixtures";
import { handleDailyDigest } from "../daily-digest";

describe("handleDailyDigest", () => {
  it("returns the complete nullable uncached contract when no daily edition exists", async () => {
    const db = mockD1([{ match: "FROM daily_digest", rows: [] }]);
    const res = await handleDailyDigest(db);
    const body = await readJsonResponse(res, 200);
    expect(DailyDigestResponseOutputSchema.safeParse(body).success).toBe(true);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Data-Age")).toBe("unavailable");
    expect(body).toEqual({
      digest: null, digestTitle: null, digestExtended: null, generatedAt: null, editionNumber: null,
      riskSignal: null, changeSummary: null, nextTriggers: null, forwardLookOutcomes: null,
      riskTape: null, standingConditions: null,
    });
  });

  it("numbers the latest daily edition with ROW_NUMBER and rowid tie-breaking", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const ins = sqlite.prepare("INSERT INTO daily_digest (digest_text, digest_title, generated_at, input_data, digest_meta) VALUES (?, ?, ?, '{}', ?)");
      ins.run("First", "First", 1_700_000_000, null);
      ins.run("Tie rerun", "Tie rerun", 1_700_000_000, null);
      ins.run("Hidden", "Hidden", 1_700_086_400, '{"internal":true}');
      expect(await readJsonResponse(await handleDailyDigest(db), 200)).toMatchObject({ digest: "Tie rerun", editionNumber: 2 });
    } finally { sqlite.close(); }
  });

  it("returns 200 with digest text and live riskSignal fields matching the output contract", async () => {
    const row = makeDigestRow({
      input_data: JSON.stringify({
        activeDepegCount: null,
        topDepegs: [{
          stablecoinId: "pmusd-protocol",
          symbol: "PMUSD",
          bps: -5284,
          mcapUsd: 65e6,
          severityBasis: "peak-fallback",
          peakBasis: "peer-relative",
        }],
        riskTape: [{ id: "risk-tape:depegs", label: "Depegs", value: "PMUSD 5284bps", tone: "critical" }],
        nextTriggers: [{ id: "trigger:depeg:pmusd", label: "PMUSD depeg widening", metric: "depeg-bps", comparator: "abs-gte", thresholdLabel: "5500 bps off peg", thresholdValue: 5500, symbol: "PMUSD", rationale: "r", detail: "d" }],
      }),
    });
    const res = await handleDailyDigest(mockD1([{ match: "daily_digest", rows: [row], first: row }]));
    const body = await readJsonResponse<{ riskTape: unknown[]; nextTriggers: unknown[]; riskSignal: Record<string, unknown> }>(res, 200);
    expect(DailyDigestResponseOutputSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      digest: row.digest_text,
      digestTitle: row.digest_title,
      generatedAt: row.generated_at,
      riskSignal: {
        kind: "depeg",
        stablecoinId: "pmusd-protocol",
        symbol: "PMUSD",
        bps: -5284,
        severity: "critical",
        severityBasis: "peak-fallback",
        peakBasis: "peer-relative",
        activeCount: null,
      },
    });
    expect(body.riskTape).toHaveLength(1);
    expect(body.nextTriggers).toHaveLength(1);
    expect(res.headers.has("X-Data-Age")).toBe(true);
  });
});
