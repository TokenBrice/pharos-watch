import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  YIELD_BENCHMARK_AGE_FALLBACK_BOUND_SEC,
  getYieldBenchmarkDisplayLabel,
  getYieldRankingBenchmarkKey,
  resolveYieldBenchmarkAge,
  resolveYieldBenchmarkDisplayHealth,
  resolveYieldDisplayRebaseReferenceRate,
  resolveYieldRowBenchmark,
  resolveYieldScatterBenchmarkFrame,
} from "@/lib/yield-benchmark";
import type { YieldBenchmarkKey } from "@shared/types/yield-vocabulary";
import type { YieldBenchmarkRegistry, YieldRanking, YieldRankingProvenance } from "@shared/types/yield";
import type { YieldRankingSummary } from "@shared/types/yield-summary";
import { makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { classifyYieldBenchmarkFreshness } from "@shared/lib/yield-benchmark-freshness";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import { getYieldBenchmarkSelectionMode } from "@/lib/yield-workbench-row";
import { resolveYieldZone } from "@/lib/yield-scatter";
import { buildPysNeutralizeInput, buildRankChangeChipDisplay, formatSignedPysDelta, selectPysRowDrags, YIELD_LEADERBOARD_CSV_COLUMNS, YIELD_COMPARE_CSV_COLUMNS } from "@/lib/yield-presentation";
import { computePYS } from "@shared/lib/yield-scoring";
import type { YieldViewModelRow } from "@/lib/yield-view-model";
import { buildCsvWithPreamble } from "@/lib/exports/csv";
import { formatPreambleCsv } from "@/lib/exports/preamble";

describe("Yield benchmarks", () => {
  // Age markers resolve against the wall clock; pin it so day counts are exact.
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-09-12T00:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("row benchmark selection evidence", () => {
    it.each([
      ["fallback-usd", false], ["native", true],
    ] as const)("preserves %s selection independently of feed fallback %s", (selectionMode, isFallback) => {
      const row = makeYieldRanking({ benchmarkSelectionMode: selectionMode, benchmarkIsFallback: isFallback });
      const summary = projectYieldRankingsSummary({
        rankings: [row], updatedAt: 1, riskFreeRate: 4.25, scalingFactor: 8, medianApy: 5,
      }).rankings[0];
      for (const candidate of [row, summary]) {
        expect(getYieldBenchmarkSelectionMode(candidate)).toBe(selectionMode);
        expect(resolveYieldRowBenchmark(candidate, BENCHMARKS).selectionMode).toBe(selectionMode);
      }
    });
  });
  const BENCHMARKS: YieldBenchmarkRegistry = {
    USD: {
      key: "USD",
      label: "USD 3M T-Bill",
      currency: "USD",
      rate: 4.25,
      recordDate: "2026-03-26",
      fetchedAt: 1774483200,
      ageSeconds: 0,
      source: "fred-dgs3mo",
      isFallback: false,
      fallbackMode: null,
      isProxy: false,
    },
    EUR: {
      key: "EUR",
      label: "EUR 3M compounded €STR",
      currency: "EUR",
      rate: 1.94,
      recordDate: "2026-03-26",
      fetchedAt: 1774483200,
      ageSeconds: 0,
      source: "ecb-estr-3m",
      isFallback: false,
      fallbackMode: null,
      isProxy: false,
    },
    CHF: {
      key: "CHF",
      label: "CHF 3M compounded SARON",
      currency: "CHF",
      rate: -0.05,
      recordDate: "2026-03-25",
      fetchedAt: 1774483200,
      ageSeconds: 0,
      source: "six-sar3mc",
      isFallback: false,
      fallbackMode: null,
      isProxy: false,
    },
  };

  function buildProvenance(benchmarkKey: YieldBenchmarkKey): YieldRankingProvenance {
    return makeYieldProvenance({
      benchmarkKey,
      benchmarkLabel: BENCHMARKS[benchmarkKey]?.label,
      benchmarkCurrency: benchmarkKey,
      benchmarkRate: BENCHMARKS[benchmarkKey]?.rate,
      benchmarkRecordDate: BENCHMARKS[benchmarkKey]?.recordDate ?? null,
    });
  }

  function buildRanking(id: string, benchmarkKey: "USD" | "EUR" | "CHF"): YieldRanking {
    return makeYieldRanking({
      id,
      symbol: id.toUpperCase(),
      name: id,
      benchmarkKey,
      benchmarkLabel: BENCHMARKS[benchmarkKey]?.label,
      benchmarkCurrency: benchmarkKey,
      benchmarkRate: BENCHMARKS[benchmarkKey]?.rate,
      benchmarkRecordDate: BENCHMARKS[benchmarkKey]?.recordDate ?? null,
      provenance: buildProvenance(benchmarkKey),
    });
  }



  describe("resolveYieldBenchmarkAge", () => {
    const NOW = Date.parse("2026-09-12T00:00:00Z");

    it("flags a record older than the default daily-series bound", () => {
      const age = resolveYieldBenchmarkAge({ ageSeconds: 60, recordDate: "2026-08-01" }, NOW);
      expect(age.stale).toBe(true);
      expect(age.boundSeconds).toBe(YIELD_BENCHMARK_AGE_FALLBACK_BOUND_SEC);
      expect(age.marker).toBe("42d old");
    });

    it("stays fresh inside the default bound (a 3d-old observation on an old payload does not tint)", () => {
      // 3 days is past the retired 48h fallback but inside the daily-series
      // bound the fallback now mirrors — exactly the healthy cached entry that
      // must never render amber.
      const age = resolveYieldBenchmarkAge({ ageSeconds: 60, recordDate: "2026-09-09" }, NOW);
      expect(age.ageSeconds).toBe(3 * 24 * 60 * 60);
      expect(age.stale).toBe(false);
      expect(age.marker).toBe("");
      expect(age.reason).toBeNull();
    });

    it("measures against the published per-key bound when the payload carries one", () => {
      const withinBound = resolveYieldBenchmarkAge(
        { ageSeconds: 60, recordDate: "2026-08-01", maxRecordAgeSec: 45 * 24 * 60 * 60 },
        NOW,
      );
      expect(withinBound.stale).toBe(false);

      const pastBound = resolveYieldBenchmarkAge(
        { ageSeconds: 60, recordDate: "2026-07-24", maxRecordAgeSec: 45 * 24 * 60 * 60 },
        NOW,
      );
      expect(pastBound.stale).toBe(true);
    });

    it("does not let a cached record age override the actual observation date", () => {
      const age = resolveYieldBenchmarkAge(
        { ageSeconds: 60, recordDate: "2026-08-01", recordAgeSec: 3600 },
        NOW,
      );
      expect(age.stale).toBe(true);
      expect(age.ageSeconds).toBe(42 * 24 * 60 * 60);
    });

    it("flags a fetch age past the bound even without a record date", () => {
      const age = resolveYieldBenchmarkAge({ ageSeconds: 6 * 24 * 60 * 60 }, NOW);
      expect(age.stale).toBe(true);
      expect(age.marker).toBe("6d old");
    });

    it("fails closed for missing or future observation evidence", () => {
      expect(resolveYieldBenchmarkAge({ ageSeconds: 60, recordDate: "2026-10-01" }, NOW).stale).toBe(true);
      expect(resolveYieldBenchmarkAge({}, NOW).stale).toBe(true);
      expect(resolveYieldBenchmarkAge(null, NOW).stale).toBe(true);
    });

    it("applies the 48h fetch bound even when today's observation is within its five-day bound", () => {
      const age = resolveYieldBenchmarkAge({
        ageSeconds: 49 * 3600,
        recordDate: "2026-09-12",
        maxRecordAgeSec: 5 * 86400,
      }, NOW);
      expect(age.stale).toBe(true);
      expect(age.boundSeconds).toBe(48 * 3600);
      expect(classifyYieldBenchmarkFreshness(
        { ageSeconds: 49 * 3600, isFallback: false, fallbackMode: null },
        { recordDate: "2026-09-12", maxRecordAgeSec: 5 * 86400, nowSec: NOW / 1000 },
      )).toBe("stale");
    });
  });

  describe("resolveYieldBenchmarkDisplayHealth", () => {
    const NOW = Date.parse("2026-09-12T00:00:00Z");
    const DAY = 24 * 60 * 60;
    const entry = (fetchAgeSec: number | null, overrides: Record<string, unknown> = {}) => ({
      ageSeconds: fetchAgeSec,
      fetchedAt: fetchAgeSec === null ? null : NOW / 1000 - fetchAgeSec,
      recordDate: "2026-09-11",
      isFallback: false,
      fallbackMode: null,
      ...overrides,
    });

    it("warns only beyond the daily producer's public stale band (12x, inclusive)", () => {
      expect(resolveYieldBenchmarkDisplayHealth(entry(12 * DAY), NOW)).toEqual({ warning: false, marker: "" });
      expect(resolveYieldBenchmarkDisplayHealth(entry(12 * DAY), NOW + 1)).toEqual({ warning: true, marker: "12d old" });
    });

    it.each([undefined, 5 * DAY])("uses the Easter-adjusted CETES deadline with legacy bound %s", (maxRecordAgeSec) => {
      const deadline = Date.parse("2026-04-02T12:00:00Z");
      const placement = { key: "MXN" as const, fetchedAt: deadline / 1000 - 60, recordDate: "2026-03-26", maxRecordAgeSec };
      expect(resolveYieldBenchmarkAge(placement, deadline)).toMatchObject({ stale: false, boundSeconds: 7.5 * DAY });
      expect(resolveYieldBenchmarkAge(placement, deadline + 1000).stale).toBe(true);
      expect(resolveYieldBenchmarkDisplayHealth(placement, deadline).warning).toBe(false);
      expect(resolveYieldBenchmarkDisplayHealth(placement, deadline + 1000).warning).toBe(true);
      expect(resolveYieldBenchmarkAge({ ...placement, recordDate: "2026-04-02" },
        Date.parse("2026-04-02T05:59:59Z")).stale).toBe(true);
    });

    it("keeps scoring-stale, fallback and calendar-bounded records neutral while the fetch generation is fresh", () => {
      const cases = [
        entry(60, { recordDate: "2026-08-01" }),
        entry(60, { recordDate: "2026-10-01" }),
        entry(60, { recordDate: null }),
        entry(49 * 3600),
        entry(60, { isFallback: true, fallbackMode: "eur-retained" }),
        entry(60, { recordDate: "2026-08-01", maxRecordAgeSec: 45 * DAY }),
      ];
      for (const value of cases) {
        // Score qualification is unchanged; only the reader display gate is separate.
        expect(resolveYieldBenchmarkDisplayHealth(value, NOW).warning).toBe(false);
        expect(getYieldBenchmarkDisplayLabel({ label: "Benchmark", ...value })).toBe("Benchmark");
      }
      expect(resolveYieldBenchmarkAge(cases[0], NOW).stale).toBe(true);
      expect(resolveYieldBenchmarkAge(cases[3], NOW).stale).toBe(true);
      expect(resolveYieldBenchmarkAge(cases[5], NOW).stale).toBe(false);
    });

    it("treats a missing or invalid fetch clock as unavailable, never zero-age evidence", () => {
      expect(resolveYieldBenchmarkDisplayHealth(entry(null), NOW)).toEqual({ warning: true, marker: "unavailable" });
      expect(resolveYieldBenchmarkDisplayHealth(entry(60, { fetchedAt: Number.NaN }), NOW).warning).toBe(true);
      expect(resolveYieldBenchmarkDisplayHealth(null, NOW).warning).toBe(true);
      expect(getYieldBenchmarkDisplayLabel({ label: "Benchmark", ...entry(13 * DAY) })).toBe("Benchmark (13d old)");
    });
  });

  describe("resolveYieldRowBenchmark", () => {
    it("keeps the row's published rate and native label", () => {
      const resolved = resolveYieldRowBenchmark(buildRanking("eur-a", "EUR"), BENCHMARKS, 4.25);
      expect(resolved.rate).toBe(1.94);
      expect(resolved.label).toBe("EUR 3M compounded €STR");
      expect(resolved.isFallback).toBe(false);
      expect(resolved.selectionMode).toBe("native");
      expect(resolved.displayFallback).toBe(false);
      expect(resolved.publishedRate).toBe(1.94);
    });

    it("resolves a missing row rate from the registry by benchmark key before the USD frame", () => {
      const { benchmarkRate: _drop, ...row } = buildRanking("eur-b", "EUR");
      const resolved = resolveYieldRowBenchmark(row as YieldRanking, BENCHMARKS, 4.25);
      expect(resolved.rate).toBe(1.94);
      expect(resolved.label).toBe("EUR 3M compounded €STR");
    });

    it.each(["CHF", "EUR"] as const)("identifies a USD display fallback separately from the published %s selection", (key) => {
      const { benchmarkRate: _drop, ...row } = buildRanking("foreign", key);
      const usdOnly: YieldBenchmarkRegistry = { USD: BENCHMARKS.USD };
      const resolved = resolveYieldRowBenchmark(row, usdOnly, null);
      expect(resolved.rate).toBeCloseTo(4.25 + 4.25 ** 2 / 400);
      expect(resolved.key).toBe("USD");
      expect(resolved.label).toBe("USD 3M T-Bill (display fallback)");
      expect(resolved.selectionMode).toBe("native");
      expect(resolved.isFallback).toBe(false);
      expect(resolved.displayFallback).toBe(true);
      expect(resolved.publishedRate).toBeNull();
      expect(resolveYieldZone(80, 3, resolved.rate)).toBe("play-it-safe");
      expect(resolveYieldZone(80, 5, resolved.rate)).toBe("sweet-spot");
      expect(row.benchmarkSelectionMode).toBe("native");
    });

    it.each([0, -0.05])("retains a finite published local rate of %s before USD fallback", (rate) => {
      const row = { ...buildRanking("chf", "CHF"), benchmarkRate: rate };
      const resolved = resolveYieldRowBenchmark(row, { USD: BENCHMARKS.USD }, 4.25);
      expect(resolved.rate).toBe(rate);
      expect(resolved.key).toBe("CHF");
      expect(resolved.label).toBe("CHF 3M compounded SARON");
      expect(resolved.displayFallback).toBe(false);
    });

    it("takes identity from the first finite registry entry, not an unavailable row label", () => {
      const row = { ...buildRanking("eur", "EUR"), benchmarkRate: Number.NaN, benchmarkLabel: "Old EUR label" };
      const resolved = resolveYieldRowBenchmark(row, BENCHMARKS, 4.25);
      expect(resolved.rate).toBe(1.94);
      expect(resolved.label).toBe("EUR 3M compounded €STR");
      expect(resolved.displayFallback).toBe(false);
      const noFiniteRegistry = {
        CHF: { ...BENCHMARKS.CHF!, rate: Number.NaN },
        USD: { ...BENCHMARKS.USD!, rate: Number.POSITIVE_INFINITY },
      };
      const usdFrame = resolveYieldRowBenchmark({ ...buildRanking("chf", "CHF"), benchmarkRate: Number.NaN }, noFiniteRegistry, 3);
      expect(usdFrame.rate).toBe(3);
      expect(usdFrame.key).toBe("USD");
      expect(usdFrame.label).toBe("USD 3M T-Bill (display fallback)");
      expect(usdFrame.displayFallback).toBe(true);
    });

    it("labels a fallback-usd proxy selection even though benchmarkIsFallback is false", () => {
      const row = makeYieldRanking({ benchmarkSelectionMode: "fallback-usd" });
      const resolved = resolveYieldRowBenchmark(row, BENCHMARKS, 4.25);
      expect(resolved.isFallback).toBe(true);
      expect(resolved.selectionMode).toBe("fallback-usd");
      expect(resolved.label).toBe("USD 3M T-Bill (fallback)");
    });

    it.each([
      ["fallback-usd", false],
      ["native", true],
    ] as const)("preserves summary selection %s separately from fallback evidence", (selectionMode, isFallback) => {
      const summaryRow = {
        ...makeYieldRanking({ benchmarkIsFallback: isFallback, benchmarkSelectionMode: selectionMode }),
        alternateSourceCount: 3,
      } as YieldRankingSummary;
      const resolved = resolveYieldRowBenchmark(summaryRow, BENCHMARKS, 4.25);
      expect(resolved.selectionMode).toBe(selectionMode);
      expect(resolved.isFallback).toBe(true);
    });

    it("resolves to a null rate only when nothing resolves at all", () => {
      const { benchmarkRate: _drop, ...row } = makeYieldRanking({ benchmarkKey: "CHF" });
      const display = resolveYieldRowBenchmark(row, null, 4.25);
      expect(display.rate).toBe(4.25);
      expect(display.label).toBe("USD benchmark (display fallback)");
      const unavailable = resolveYieldRowBenchmark(row, null, null);
      expect(unavailable.rate).toBeNull();
      expect(unavailable.key).toBeNull();
      expect(unavailable.label).toBe("Benchmark unavailable");
      expect(unavailable.displayFallback).toBe(false);
      expect(resolveYieldZone(80, 3, unavailable.rate)).toBeNull();
    });

    it("converts a raw keyed CMT quote once and preserves normalized producer fields", () => {
      const registry = { USD: { ...BENCHMARKS.USD!, rate: 4 } };
      const row = makeYieldRanking({ benchmarkKey: "USD", benchmarkRate: undefined });
      expect(resolveYieldRowBenchmark(row, registry, 4.04).rate).toBe(4.04);
      expect(resolveYieldRowBenchmark({ ...row, benchmarkRate: 4.04 }, registry, 4.04).rate).toBe(4.04);
      expect(resolveYieldRowBenchmark(row, null, 4.04).rate).toBe(4.04);
    });
  });



  describe("resolveYieldScatterBenchmarkFrame", () => {
    it.each(["warning", "legacy-source"] as const)("excludes the xGLD comparison identified by %s from rows and frames", (identity) => {
      const xgld = makeYieldRanking({
        id: "xgld-unitas", benchmarkKey: "USD", benchmarkRate: 4,
        warningSignals: identity === "warning" ? ["benchmark-unit-mismatch"] : [],
        provenance: makeYieldProvenance({ sourceKey: identity === "legacy-source" ? "onchain:xgld-unitas" : "onchain:gold" }),
      });
      const summary = projectYieldRankingsSummary({
        rankings: [xgld], updatedAt: 1, riskFreeRate: 4.04, scalingFactor: 8, medianApy: 5,
      }).rankings[0];
      for (const row of [xgld, summary]) {
        expect(resolveYieldRowBenchmark(row, BENCHMARKS, 4.04)).toMatchObject({ publishedRate: null, rate: null });
        expect(resolveYieldScatterBenchmarkFrame({ rankings: [row], benchmarks: BENCHMARKS }).referenceBenchmark).toBeNull();
        expect(resolveYieldScatterBenchmarkFrame({ rankings: [row, buildRanking("eur", "EUR")], benchmarks: BENCHMARKS }).referenceBenchmark)
          .toBe(BENCHMARKS.EUR);
      }
    });
    it("uses the provenance benchmark key when the top-level key is absent", () => {
      const { benchmarkKey: _benchmarkKey, ...rankingWithoutBenchmarkKey } = buildRanking("eur-fallback", "USD");
      const ranking: YieldRanking = {
        ...rankingWithoutBenchmarkKey,
        provenance: buildProvenance("EUR"),
      };

      const result = resolveYieldScatterBenchmarkFrame({
        rankings: [ranking],
        benchmarks: BENCHMARKS,
        fallbackBenchmark: BENCHMARKS.USD,
      });

      expect(getYieldRankingBenchmarkKey(ranking)).toBe("EUR");
      expect(result.hasMixedBenchmarks).toBe(false);
      expect(result.usesDefaultBenchmarkFrame).toBe(false);
      expect(result.sharedBenchmarkKey).toBe("EUR");
      expect(result.referenceBenchmark?.key).toBe("EUR");
    });

    it("uses the shared native benchmark when the visible set is homogeneous", () => {
      const result = resolveYieldScatterBenchmarkFrame({
        rankings: [buildRanking("eur-a", "EUR"), buildRanking("eur-b", "EUR")],
        benchmarks: BENCHMARKS,
        fallbackBenchmark: BENCHMARKS.USD,
      });

      expect(result.hasMixedBenchmarks).toBe(false);
      expect(result.usesDefaultBenchmarkFrame).toBe(false);
      expect(result.sharedBenchmarkKey).toBe("EUR");
      expect(result.referenceBenchmark?.key).toBe("EUR");
    });

    it("uses the USD default benchmark frame when the visible set mixes currencies", () => {
      const result = resolveYieldScatterBenchmarkFrame({
        rankings: [buildRanking("usd-a", "USD"), buildRanking("eur-a", "EUR"), buildRanking("chf-a", "CHF")],
        benchmarks: BENCHMARKS,
        fallbackBenchmark: BENCHMARKS.USD,
      });

      expect(result.hasMixedBenchmarks).toBe(true);
      expect(result.usesDefaultBenchmarkFrame).toBe(true);
      expect(result.sharedBenchmarkKey).toBeNull();
      expect(result.referenceBenchmark?.key).toBe("USD");
    });
  });

  describe("resolveYieldDisplayRebaseReferenceRate (v8.43 re-base window)", () => {
    const healthy = {
      ...BENCHMARKS.USD,
      recordDate: "2026-09-12",
      fetchedAt: Date.parse("2026-09-12T00:00:00Z") / 1000,
      maxRecordAgeSec: 5 * 86400,
    };

    it.each(["v8.43", "v8.44", "8.43"])("allows healthy evidence for %s", (version) => {
      expect(resolveYieldDisplayRebaseReferenceRate(version, 3.5, healthy)).toBe(3.5);
    });

    it.each(["v8.42", "v8.4", null, undefined, "not-a-version"])("does not rebase methodology %s", (version) => {
      expect(resolveYieldDisplayRebaseReferenceRate(version, 3.5, healthy)).toBeNull();
    });

    it("rejects fallback, stale and absent reference evidence", () => {
      expect(resolveYieldDisplayRebaseReferenceRate("v8.44", 3.5, { ...healthy, isFallback: true })).toBeNull();
      expect(resolveYieldDisplayRebaseReferenceRate("v8.44", 3.5, BENCHMARKS.USD)).toBeNull();
      expect(resolveYieldDisplayRebaseReferenceRate("v8.44", 3.5, undefined)).toBeNull();
      expect(resolveYieldDisplayRebaseReferenceRate("v8.44", null, healthy)).toBeNull();
    });
  });
});

describe("yield CSV projections", () => {
  const leaderboardHeaders = ["ID", "Symbol", "Name", "APY 30d (%)", "PYS", "PYS qualification", "PYS null reason", "Safety grade", "Safety score", "Safety provenance", "Yield source", "Yield type", "Source posture", "Source confidence", "Source risk penalty", "Source risk score", "Source age seconds", "Venue risk tier", "Evidence completeness (%)", "Benchmark", "TVL USD", "Stability (%)", "Warnings", "Provider URL"];
  const compareHeaders = ["ID", "Symbol", "Name", "APY 30d (%)", "PYS", "PYS qualification", "PYS null reason", "Safety grade", "Safety score", "Safety provenance", "Source", "Source posture", "Source risk score", "Venue risk tier", "Depth", "Stability (%)", "Benchmark", "TVL USD", "Warnings", "Provider URL"];

  it.each([
    ["leaderboard", YIELD_LEADERBOARD_CSV_COLUMNS],
    ["compare", YIELD_COMPARE_CSV_COLUMNS],
  ] as const)("exports an unavailable safety card as unknown, never NR in the %s CSV", (_name, columns) => {
    const row: YieldViewModelRow = {
      ...makeYieldRanking({
        pharosYieldScore: null,
        pysNullReason: "safety-unrated",
        safetyScore: null,
        safetyGrade: null,
        provenance: makeYieldProvenance({ safetyProvenance: "safety-snapshot-unavailable" }),
      }),
      peg: "USD", viewRank: 1, rankLabel: "#1", opportunity: "lending-opportunity",
      sourceDepthLens: "moderate", sourcePosture: "clean", cohortPercentile: null,
    };
    const cells = Object.fromEntries(columns.map((column) => [column.header, column.accessor(row, 0)]));
    expect(cells["Safety grade"]).toBe("unknown");
    expect(cells["Safety score"]).toBe("unknown");
    expect(cells["Safety provenance"]).toBe("safety-snapshot-unavailable");
  });

  it("keeps NR for a row published as not rated", () => {
    const row: YieldViewModelRow = {
      ...makeYieldRanking({ safetyScore: null, safetyGrade: "NR" }),
      peg: "USD", viewRank: 1, rankLabel: "#1", opportunity: "lending-opportunity",
      sourceDepthLens: "moderate", sourcePosture: "clean", cohortPercentile: null,
    };
    const cells = Object.fromEntries(YIELD_LEADERBOARD_CSV_COLUMNS.map((column) => [column.header, column.accessor(row, 0)]));
    expect(cells["Safety grade"]).toBe("NR");
    expect(cells["Safety score"]).toBe("NR");
  });

  it.each([
    ["scored", 50, "live-report-card", 5_000_000],
    ["NR", null, "live-report-card", 5_000_000],
    ["null TVL", 50, "live-report-card", null],
    ["unknown provenance", 50, undefined, 5_000_000],
  ] as const)("preserves both CSV byte projections for %s", (_name, pys, safetyProvenance, tvl) => {
    const row: YieldViewModelRow = {
      ...makeYieldRanking({
        pharosYieldScore: pys, sourceTvlUsd: tvl, pysNullReason: pys == null ? "missing-inputs" : null,
        provenance: makeYieldProvenance({ safetyProvenance }),
      }),
      peg: "USD", viewRank: 1, rankLabel: "#1", opportunity: "lending-opportunity",
      sourceDepthLens: "moderate", sourcePosture: "clean", cohortPercentile: null,
    };
    const common = ["usdc-circle", "USDC", "USD Coin", 5, pys ?? "NR", pys == null ? "NR" : "rated",
      pys == null ? "missing-inputs" : "", "A", 80, safetyProvenance ?? "unknown"];
    const leaderboardCells = [...common, "Compound V3 USDC", "lending-opportunity", "clean", "curated",
      "unknown", "unknown", "unknown", "unknown", "unknown", "USD 3M T-Bill", tvl ?? "unknown", 90, "", "https://example.com/compound"];
    const compareCells = [...common, "Compound V3 USDC", "clean", "unknown", "unknown", "moderate",
      90, "USD 3M T-Bill", tvl ?? "unknown", "", "https://example.com/compound"];
    const preamble = { endpoint: "yield-rankings", asOfISO: "2026-04-23T00:00:00.000Z", sourceUrl: "https://pharos.watch/yield/", methodologyLabel: "Yield current" };
    expect(buildCsvWithPreamble([row], YIELD_LEADERBOARD_CSV_COLUMNS, preamble))
      .toBe([formatPreambleCsv(preamble), leaderboardHeaders.join(","), leaderboardCells.join(",")].join("\n"));
    expect(buildCsvWithPreamble([row], YIELD_COMPARE_CSV_COLUMNS, preamble))
      .toBe([formatPreambleCsv(preamble), compareHeaders.join(","), compareCells.join(",")].join("\n"));
    const leaderboard = Object.fromEntries(YIELD_LEADERBOARD_CSV_COLUMNS.map((column) => [column.header, column.accessor(row, 0)]));
    for (const column of YIELD_COMPARE_CSV_COLUMNS) {
      const header = column.header === "Source" ? "Yield source" : column.header;
      if (header in leaderboard) expect(column.accessor(row, 0), header).toBe(leaderboard[header]);
    }
  });
});

describe("formatSignedPysDelta", () => {
  it("formats signed PYS deltas and suppresses non-finite values", () => {
    expect(formatSignedPysDelta(2.345)).toBe("+2.35 PYS");
    expect(formatSignedPysDelta(-12.34)).toBe("-12.3 PYS");
    expect(formatSignedPysDelta(0)).toBe("+0.00 PYS");
    expect(formatSignedPysDelta(Number.NaN)).toBe("");
  });
});

describe("buildRankChangeChipDisplay", () => {
  it("renders positive rankDelta as an upward rank improvement", () => {
    const display = buildRankChangeChipDisplay({
      rankDelta: 4,
      pysDelta: 2.5,
      primaryDriver: "apy",
    });

    expect(display).toMatchObject({
      arrow: "▲",
      signedRank: "+4",
      short: "APY",
    });
    expect(display?.colorClass).toContain("state-positive");
  });

  it("renders negative rankDelta as a rank decline", () => {
    const display = buildRankChangeChipDisplay({
      rankDelta: -2,
      pysDelta: -1.2,
      primaryDriver: "source-risk",
    });

    expect(display).toMatchObject({
      arrow: "▼",
      signedRank: "-2",
      short: "Source risk",
    });
    expect(display?.colorClass).toContain("state-danger");
  });
});

describe("selectPysRowDrags", () => {
  // Live USDG inputs (2026-11-02): 7.36% vs the 4.18% USD hurdle, 87 safety,
  // 63% stability, 1.235x source-risk penalty, published PYS 62.
  const usdg = buildPysNeutralizeInput({
    apy30d: 7.357279948805456,
    safetyScore: 87,
    scalingFactor: 8,
    benchmarkSpread: 3.177279948805456,
    hurdleRebase: 0,
    sourceRiskPenalty: 1.235,
    sustainabilityMult: 0.63,
  });

  it("names stability and source-risk costs in PYS points, largest first", () => {
    expect(selectPysRowDrags(62, usdg)).toEqual([
      { label: "stability", points: -37 },
      { label: "source risk", points: -15 },
    ]);
  });

  it("omits costs under five points and unscored rows", () => {
    const steady = { ...usdg, sourceRiskPenalty: 1.02, apyVarianceScore: 0.02 };
    expect(selectPysRowDrags(computePYS(steady), steady)).toEqual([]);
    expect(selectPysRowDrags(null, usdg)).toEqual([]);
  });
});
