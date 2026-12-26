import { describe, expect, it, vi } from "vitest";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import type { DexLiquidityMap } from "@shared/types/dex-liquidity";
import type { DexLiquidityHistoryPoint } from "@shared/types/dex-liquidity-history";
import type { DepegEvent } from "@shared/types/peg";
import type { YieldRankingsResponse } from "@shared/types/yield";
import { makeReportCardsV9Card, makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { makeSafetyMapReportCardsNextResponse, makeSafetyMapReportCardsResponse } from "./build-safety-score-map.test-support";
import { attachDailySocialGrades, buildSafetySocial, buildMarketSocial, buildLiquiditySocial, buildStabilitySocial, buildYieldSocial, captureDailySocial } from "../lib/daily-social-capture";

const now = Date.parse("2026-09-10T12:00:00Z") / 1000;
const base = { editionDate: "2026-09-10", scheduledAt: now, capturedAt: now, asOf: now - 30 };
const asset = (id: string, current: number, previous: number) => makeStablecoin({ id, symbol: id, circulating: { peggedEUR: current }, circulatingPrevWeek: { peggedEUR: previous }, price: 2000 });
describe("daily social source arithmetic", () => {
  it("uses published USD supply without price multiplication and excludes restored/frozen/stale data", () => {
    const bad = asset("bad", 1e12, 1);
    const result = buildMarketSocial("market-growth", [asset("good", 20e6, 10e6), { ...bad, frozen: true }, { ...bad, id: "restored", supplyRestored: true }, { ...bad, id: "stale", supplyObservedAt: now - 3601 }], base);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].value).toBe(10e6);
  });
  it("uses the same denominator cohort at both share dates", () => {
    const result = buildMarketSocial("market-share", [asset("a", 30e6, 10e6), asset("b", 20e6, 10e6), asset("new", 1000e6, 0)], base);
    expect(result.rows[0].id).toBe("a");
    expect(result.rows[0].value).toBeCloseTo(10);
    expect(result.rows[0].shareBeforePct).toBe(50);
    expect(result.rows[0].shareAfterPct).toBe(60);
    expect(result.highlights[0].value).toBe("2 assets");
  });
  it("joins published grades by ID rather than inferring from numeric scores or symbols", () => {
    const snapshot = buildMarketSocial("market-growth", [asset("a", 30e6, 10e6), asset("b", 20e6, 10e6)], base);
    const publication = makeSafetyMapReportCardsResponse({
      cards: [makeReportCardsV9Card({ id: "a", score: 73, grade: "B" }), makeReportCardsV9Card({ id: "other-id", score: 85, grade: "A" })],
      fixtureId: "current-publication", methodologyVersion: "10.01", defaultUpdatedAt: now - 100, asOfSec: now - 100,
    });
    const result = attachDailySocialGrades(snapshot, publication);
    expect(result.rows[0].safetyGrade).toBe("B");
    expect(result.rows[1].safetyGrade).toBeUndefined();
    expect(result.safetyAsOf).toBe(now - 100);
    expect(result.asOf).toBe(now - 100);
    expect(result.safetyPublicationId).toBe(publication.safetyScoreIdentity.publicationGenerationId);

    const nextPublication = makeSafetyMapReportCardsNextResponse({
      cards: [makeReportCardsV9Card({ id: "a", score: 73, grade: "B" }), makeReportCardsV9Card({ id: "other-id", score: 85, grade: "A" })],
      fixtureId: "current-publication", methodologyVersion: "10.01", defaultUpdatedAt: now - 100, asOfSec: now - 100,
    });
    expect(attachDailySocialGrades(snapshot, ReportCardsV9ReaderResponseSchema.parse(nextPublication)).rows[0]?.safetyGrade).toBe("B");

    expect(() => attachDailySocialGrades(snapshot, { ...publication, asOfSec: now - 7201 })).toThrow();
    expect(() => attachDailySocialGrades(snapshot, { ...publication, publicationHealth: { ...publication.publicationHealth, status: "held" } })).toThrow();
  });
  it("excludes technical gaps from safety ranking and keeps partial ratings visibly flagged", () => {
    const partial = makeReportCardsV9PartialCard("backing", "A", { id: "partial" });
    const gap = makeReportCardsV9PipelineGapCard("control", "B", { id: "gap" });
    const publication = makeSafetyMapReportCardsResponse({ cards: [gap, partial], fixtureId: "availability", methodologyVersion: "10.01", defaultUpdatedAt: now, asOfSec: now });
    const assets = [asset("gap", 30e6, 10e6), asset("partial", 20e6, 10e6)];
    const board = buildSafetySocial(publication, assets, base);
    expect(board.rows).toEqual([expect.objectContaining({ id: "partial", value: partial.score, safetyGrade: partial.grade, context: expect.stringContaining("Partial evidence") })]);
    const market = buildMarketSocial("market-growth", assets, base);
    market.rows[0]!.safetyGrade = "A";
    const joined = attachDailySocialGrades(market, publication);
    expect(joined.rows.find(row => row.id === "gap")).toMatchObject({ context: expect.stringContaining("Pipeline gap") });
    expect(joined.rows.find(row => row.id === "gap")?.safetyGrade).toBeUndefined();
    expect(joined.rows.find(row => row.id === "partial")).toMatchObject({ safetyGrade: partial.grade, context: expect.stringContaining("Partial evidence") });
  });
  it("keeps fresh market data without inventing a rating when optional safety capture fails", async () => {
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    try {
      const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("report-cards")
        ? new Response("{}", { status: 503 })
        : new Response(JSON.stringify({ peggedAssets: [asset("a", 20e6, 10e6)] }), { headers: { "x-data-age": "30" } }));
      const result = await captureDailySocial("market-growth", base, now, fetcher);
      expect(result.rows[0].value).toBe(10e6);
      expect(result.rows[0].safetyGrade).toBeUndefined();
      expect(result.highlights).toContainEqual({ label: "Safety grades", value: "Unavailable for this capture" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("reports zero qualifying gainers truthfully", () => {
    const result = buildMarketSocial("market-growth", [asset("a", 10e6, 20e6)], base);
    expect(result.unit).toBe("count");
    expect(result.rows[0].value).toBe(0);
  });
  it("requires a dated measured liquidity baseline under the same methodology and coverage", () => {
    const row = { totalTvlUsd: 20e6, updatedAt: now - 60, trendworthy: true, hasMeasuredLiquidityEvidence: true, methodologyVersion: "3", coverageClass: "primary" };
    const map = { a: row } as unknown as DexLiquidityMap;
    const previous = { date: now - 7 * 86400, tvl: 12e6, trendworthy: true, hasMeasuredLiquidityEvidence: true, methodologyVersion: "3", coverageClass: "primary" } as DexLiquidityHistoryPoint;
    expect(buildLiquiditySocial(map, { a: [previous] }, [asset("a", 30e6, 20e6)], base).rows[0].value).toBe(8e6);
    for (const invalid of [{ ...previous, methodologyVersion: "2" }, { ...previous, date: now - 10 * 86400 }, { ...previous, trendworthy: false }, { ...previous, tvl: null }]) {
      expect(() => buildLiquiditySocial(map, { a: [invalid] }, [asset("a", 30e6, 20e6)], base)).toThrow();
    }
    expect(() => buildLiquiditySocial({ a: { ...row, totalTvlUsd: null } } as unknown as DexLiquidityMap, { a: [previous] }, [asset("a", 30e6, 20e6)], base)).toThrow();
  });
  it("separates recoveries from coverage-loss closures and includes old ongoing incidents", () => {
    const event = { id: 1, startedAt: now - 86400, endedAt: now - 60, peakDeviationBps: 150, closeReason: "recovered-primary" } as DepegEvent;
    const result = buildStabilitySocial([event, { ...event, id: 2, closeReason: "coverage-lost-supply" }, { ...event, id: 3, startedAt: now - 30 * 86400, endedAt: null }], base);
    expect(result.rows.map((row) => row.value)).toEqual([2, 1, 1]);
  });
  it("excludes reviewed disputes from the weekly incident counts", () => {
    const event = { id: 1, startedAt: now - 86400, endedAt: now - 60, peakDeviationBps: 150, closeReason: "recovered-primary" } as DepegEvent;
    const result = buildStabilitySocial([
      event,
      { ...event, id: 2, provenance: { auditVerdict: "disputed" } },
      { ...event, id: 3, provenance: { auditVerdict: "false_positive" } },
      { ...event, id: 4, provenance: { auditVerdict: "confirmed" } },
      { ...event, id: 5, startedAt: now - 30 * 86400, endedAt: null, closeReason: null, provenance: null },
    ], base);
    expect(result.rows.map((row) => row.value)).toEqual([2, 2, 1]);
  });

  it("accepts an archive total that excludes disputed rows the listing carries", async () => {
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    try {
      const depegEvent = {
        id: 1, stablecoinId: "a", symbol: "A", pegType: "peggedUSD", direction: "below" as const,
        peakDeviationBps: 150, startedAt: now - 86400, endedAt: now - 60, startPrice: 0.99,
        peakPrice: 0.985, recoveryPrice: 1, pegReference: 1, source: "live" as const,
        confirmationSources: null, pendingReason: null, closeReason: "recovered-primary", provenance: null,
      };
      const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(
        String(url).includes("stablecoins")
          ? { peggedAssets: [asset("a", 20e6, 10e6)], _meta: { updatedAt: now, status: "fresh" } }
          : { events: [depegEvent, { ...depegEvent, id: 2, provenance: { auditVerdict: "disputed" } }], total: 1, totalExact: true, nextCursor: null },
      ), { headers: { "x-data-age": "0" } }));
      const result = await captureDailySocial("stability", base, now, fetcher);
      expect(result.rows.map((row) => row.value)).toEqual([1, 1, 0]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["recovered-primary", null, 1],
    ["recovered-dex", null, 1],
    ["recovered-native", null, 1],
    [null, 1, 1],
    [null, null, 0],
    ["coverage-lost-supply", null, 0],
    ["superseded-direction", 1, 0],
    ["orphan-tracking-removed", 1, 0],
  ] as const)("counts only positively classified recovery %s with price %s", (closeReason, recoveryPrice, expected) => {
    const event: DepegEvent = {
      id: 1, stablecoinId: "usdc-circle", symbol: "USDC", pegType: "peggedUSD",
      direction: "below", peakDeviationBps: 150, startedAt: now - 86400,
      endedAt: now - 60, peakPrice: 0.985, recoveryPrice, pegReference: 1, closeReason,
      startPrice: 0.99, source: "live", confirmationSources: null, pendingReason: null, provenance: null,
    };
    expect(buildStabilitySocial([event], base).rows.find((row) => row.id === "recovered")?.value).toBe(expected);
  });
  it("fails closed for stale and undated responses", async () => {
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    for (const meta of [undefined, { updatedAt: now - 8000, status: "fresh" }, { updatedAt: now, status: "stale" }]) {
      const fetcher = vi.fn(async () => new Response(JSON.stringify({ peggedAssets: [], _meta: meta }), { headers: { "content-type": "application/json" } }));
      await expect(captureDailySocial("market-growth", base, now, fetcher)).rejects.toThrow("Stale or undated");
    }
    vi.unstubAllEnvs();
  });
  it("includes edge cache age and rejects explicit stale warnings", async () => {
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    const cases: Record<string, string>[] = [{ "x-data-age": "10", age: "8000" }, { "x-data-age": "10", warning: '110 - "Response is stale"' }];
    for (const headers of cases) {
      const fetcher = vi.fn(async () => new Response(JSON.stringify({ peggedAssets: [asset("a", 20e6, 10e6)], _meta: { updatedAt: now, status: "fresh" } }), { headers }));
      await expect(captureDailySocial("market-growth", base, now, fetcher)).rejects.toThrow("Stale or undated");
    }
    vi.unstubAllEnvs();
  });
  it("requires qualified yields, sufficient depth, safety, identity and clean warnings", () => {
    const row = { id: "a", name: "Coin A", symbol: "A", currentApy: 8, safetyScore: 80, safetyGrade: "A", sourceTvlUsd: 2e6,
      yieldSource: "source", warningSignals: [], provenance: { sourceFreshness: "fresh", scoreQualified: true, usedDefaultSafety: false, anomalies: [], sourceObservedAt: now - 60,
        safetyScoreIdentity: { model: "v9", publicationGenerationId: "pub" } } };
    const data = { rankings: [row], updatedAt: now, provenance: { safetySnapshot: { kind: "ok", publishedAt: now - 100, safetyScoreIdentity: { publicationGenerationId: "pub" } } } } as unknown as YieldRankingsResponse;
    expect(buildYieldSocial(data, [asset("a", 20e6, 10e6)], base).rows[0].value).toBe(8);
    expect(buildYieldSocial(data, [asset("a", 20e6, 10e6)], base).rows[0].safetyGrade).toBe("A");
    for (const patch of [{ warningSignals: ["spike"] }, { sourceTvlUsd: 999999 }, { safetyScore: 69 },
      { provenance: { ...row.provenance, usedDefaultSafety: true } }, { provenance: { ...row.provenance, sourceObservedAt: now - 8000 } },
      { provenance: { ...row.provenance, safetyScoreIdentity: { model: "v9", publicationGenerationId: "different" } } }]) {
      expect(() => buildYieldSocial({ ...data, rankings: [{ ...row, ...patch }] } as unknown as YieldRankingsResponse, [asset("a", 20e6, 10e6)], base)).toThrow();
    }
  });
  it("refuses a truncated incident archive", async () => {
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).includes("stablecoins")
      ? { peggedAssets: [asset("a", 20e6, 10e6)], _meta: { updatedAt: now, status: "fresh" } }
      : { events: [], total: 1, totalExact: true, nextCursor: null }), { headers: { "x-data-age": "0" } }));
    await expect(captureDailySocial("stability", base, now, fetcher)).rejects.toThrow("Incomplete");
    vi.unstubAllEnvs();
  });
});
