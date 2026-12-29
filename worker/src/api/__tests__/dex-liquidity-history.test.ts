import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { describe, it, expect, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleDexLiquidityHistory, handleDexLiquidityChartHistory } from "../dex-liquidity-history";
import { DEX_TVL_NULL_EFFECTIVE_SEC as NULL_SEC } from "../../lib/dex-liquidity-response";
import { summarizeDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { DexLiquidityHistoryResponseSchema as Schema } from "@shared/types/dex-liquidity-history";
import canonicalIds from "@shared/data/stablecoins/canonical-order.json";
import { sha256Hex } from "@shared/lib/sha256";
import { matchReviewedDexHistoryDisposition as matchDisp, type ReviewedDexHistoryDisposition } from "../../data/dex-liquidity/reviewed-history-dispositions";

type DexLiquidityHistoryRow = {
  stablecoin_id: string;
  total_tvl_usd: number;
  total_volume_24h_usd: number;
  liquidity_score: number | null;
  snapshot_date: number;
  coverage_class: string | null;
  coverage_confidence: number | null;
  methodology_version: string;
  exit_route_summary_json?: string | null;
};

function mkRow(overrides: Partial<DexLiquidityHistoryRow> = {}): DexLiquidityHistoryRow {
  return {
    stablecoin_id: "usdt-tether",
    total_tvl_usd: 500_000_000,
    total_volume_24h_usd: 10_000_000,
    liquidity_score: 85,
    snapshot_date: Math.floor(Date.now() / 1000) - 86400,
    coverage_class: "primary",
    coverage_confidence: 1,
    methodology_version: "3.2",
    exit_route_summary_json: null,
    ...overrides,
  };
}

/** Reads a registry entry through the production matcher: a wrong fingerprint still names its entry. */
const entryFor = (date: number): ReviewedDexHistoryDisposition => {
  const match = matchDisp("usdt-tether", date, Number.NaN, "");
  if (match.status !== "fingerprint-mismatch") throw new Error(`no reviewed USDT entry at ${date}`);
  return match.entry;
};
const usdtHistory = (rows: Record<string, unknown>[], clock?: () => number) =>
  handleDexLiquidityHistory(mockD1([{ match: "dex_liquidity_history", rows }]), new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"), clock);
const readHistory = async (rows: Record<string, unknown>[], clock?: () => number) => Schema.parse(await readJsonResponse(await usdtHistory(rows, clock), 200));

const ROUTE_JSON = JSON.stringify({
  observations: [{ routeId: "dex:test", routeFamily: "dex-orderbook", scope: { kind: "venue", venue: "test", protocol: "test" },
    requestedNotionalUsd: 1e6, settlementHorizonSec: 300, maxCostBps: 200, executableUsd: 1e5, completionRatio: 0.1,
    output: { kind: "fiat", currency: "USD" }, evidenceKind: "direct-orderbook-depth", confidence: "medium", scoreEligible: false,
    observedAt: 1_700_000_000, freshnessSeconds: 0, commonModeKeys: ["venue:test"] }],
  coverage: { status: "populated", capabilityMatrixVersion: "test", retainedPoolCount: 1, observationCount: 1,
    scoreEligibleObservationCount: 0, unsupportedPoolCount: 0, evidenceCounts: { "direct-orderbook-depth": 1 }, unsupportedReasons: {} },
});

describe("handleDexLiquidityHistory", () => {
  const row = mkRow();

  it("reads the chart projection without loading or parsing executable-route dossiers", async () => {
    const db = mockD1([{ match: "dex_liquidity_history", rows: [{ ...row, exit_route_summary_json: null }] }]);
    const res = await handleDexLiquidityChartHistory(db, new URL("https://x/api/dex-liquidity-chart-history?stablecoin=usdt-tether&days=90"));
    const body = Schema.parse(await readJsonResponse(res, 200));
    expect(body[0]).toMatchObject({ tvl: row.total_tvl_usd, volume24h: row.total_volume_24h_usd });
    expect(body[0]).not.toHaveProperty("exitRouteObservations");
    expect(db.getHistory()[0]!.sql).toContain("NULL AS exit_route_summary_json");
    expect(db.getHistory()[0]!.sql).toContain("stablecoin_id = ? AND snapshot_date >= ?");
    expect(db.getHistory()[0]!.binds[0]).toBe("usdt-tether");
    expect([res.headers.get("Cache-Control"), res.headers.get("X-Data-Freshness")]).toEqual(["no-store", "unknown"]);
    const nowSec = NULL_SEC - 600;
    using _clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    const dated = await handleDexLiquidityHistory(mockD1([
      { match: "as started_at FROM cron_runs", rows: [], first: { started_at: nowSec } },
      { match: "dex_liquidity_history", rows: [row] },
    ]), new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"));
    expect([dated.headers.get("X-Data-Updated-At"), dated.headers.get("Cache-Control")]).toEqual([String(nowSec), "public, s-maxage=600, max-age=300"]);
  });

  it.each([
    { coverage_class: "primary", coverage_confidence: null },
    { coverage_class: "invalid", coverage_confidence: 1 },
    { coverage_class: "primary", coverage_confidence: 2 },
  ])("isolates a malformed historical coverage point %j", async (cov) => {
    const badDate = row.snapshot_date + 86_400;
    const rows = [{ ...row, total_tvl_usd: 0 }, mkRow({ snapshot_date: badDate, ...cov })];
    const body = await readHistory(rows, () => NULL_SEC);
    expect(body.map((p) => p.tvl)).toEqual([0, null]);
    expect((await readHistory(rows, () => NULL_SEC - 1))[1].tvl).toBe(row.total_tvl_usd);
    expect(body[0].score).toBe(row.liquidity_score);
    expect(body[1]).toMatchObject({ date: badDate, score: null, unavailableReason: "invalid-coverage-evidence",
      coverageClass: null, coverageConfidence: null, liquidityEvidenceClass: null, hasMeasuredLiquidityEvidence: false, trendworthy: false });
    expect(body[1].exitRouteObservations).toBeUndefined();
  });

  it("maps history rows, route summaries, empty results, methodology versions, and fallback confidence", async () => {
    const basic = await readHistory([row]);
    expect(basic).toHaveLength(1);
    for (const k of ["tvl", "volume24h", "score", "date", "coverageClass", "coverageConfidence", "liquidityEvidenceClass", "hasMeasuredLiquidityEvidence", "trendworthy", "methodologyVersion"]) {
      expect(basic[0]).toHaveProperty(k);
    }
    expect((await readHistory([mkRow({ exit_route_summary_json: ROUTE_JSON })]))[0]).toMatchObject({
      exitRouteObservations: [{ routeId: "dex:test", scoreEligible: false }],
      exitRouteObservationCoverage: { capabilityMatrixVersion: "test" },
    });
    expect(await readHistory([])).toEqual([]);
    expect((await readHistory([mkRow({ methodology_version: "5.91" })]))[0]?.methodologyVersion).toBe("5.91");
    expect((await readHistory([mkRow({ coverage_class: "fallback", coverage_confidence: 0.5 })]))[0]).toMatchObject({
      liquidityEvidenceClass: "observed_unmeasured", hasMeasuredLiquidityEvidence: false, trendworthy: false,
    });
  });

  it("keeps legacy snapshots at unknown completeness and nulls recorded non-complete days", async () => {
    const asOfSec = 1_790_000_000;
    const avail = (pools: Array<{ volumeUsd: number | null; observedAtSec: number | null }>) => JSON.stringify({ "24h": summarizeDexVolumeWindow(pools, "24h", { asOfSec, maxObservationAgeSec: 86_400 }).availability });
    const body = await readHistory([
      mkRow({ total_volume_24h_usd: 7_000, snapshot_date: asOfSec - 3 * 86_400 }),
      { ...mkRow({ total_volume_24h_usd: 0, snapshot_date: asOfSec - 2 * 86_400 }), volume_availability_json: avail([{ volumeUsd: 0, observedAtSec: asOfSec - 60 }]) },
      { ...mkRow({ total_volume_24h_usd: 4_000, snapshot_date: asOfSec - 86_400 }),
        volume_availability_json: avail([{ volumeUsd: 4_000, observedAtSec: asOfSec - 60 }, { volumeUsd: 9_000, observedAtSec: asOfSec - 180 * 3600 }]) },
    ]);
    expect(body[0]).toMatchObject({ volume24h: 7_000 });
    expect(body[0]).not.toHaveProperty("volume24hAvailability");
    expect(body[1]).toMatchObject({ volume24h: 0, volume24hAvailability: { completeness: "complete" } });
    expect(body[2]).toMatchObject({ volume24h: null, volume24hAvailability: { completeness: "partial", reason: "pool-observations-stale", partialGrossUsd: 4_000 } });
  });

  it("pins the 169 approved dispositions", () => {
    const found = canonicalIds.flatMap((id) => Array.from({ length: 365 }, (_, day) => matchDisp(id, 1_767_225_600 + day * 86_400, Number.NaN, "")))
      .flatMap((m) => m.status === "none" ? [] : [m.entry]);
    expect([found.length, ...["quarantine", "annotate"].map((d) => found.filter((e) => e.disposition === d).length)]).toEqual([169, 147, 22]);
    expect(sha256Hex(JSON.stringify(found.map((e) => JSON.stringify(e)).sort()))).toBe("ea8454e0702cdc113834ee892cb3db10d3e40822e5e9189d12619a33c3c56ae5");
  });

  it("matches dispositions only within the 1e-6 TVL + version fingerprint and refuses an invalid registry at load", async () => {
    const s = entryFor(1_772_064_000);
    const match = (scale: number, version = s.methodologyVersion) => matchDisp("usdt-tether", s.snapshotDate, s.storedTvlUsd * scale, version);
    expect(match(1)).toEqual({ status: "matched", entry: s });
    expect([match(1 + 5e-7), match(1 + 2e-6), match(1, "9.9")].map((m) => m.status)).toEqual(["matched", "fingerprint-mismatch", "fingerprint-mismatch"]);
    expect(matchDisp("usdt-tether", 1_700_000_000, 100, "2.1")).toEqual({ status: "none" });
    vi.resetModules(); vi.doMock("@shared/data/stablecoins/canonical-order.json", () => ({ default: [] }));
    try {
      await expect(import("../../data/dex-liquidity/reviewed-history-dispositions")).rejects.toThrow(/\[0\]: unknown stablecoin id/);
    } finally { vi.doUnmock("@shared/data/stablecoins/canonical-order.json"); vi.resetModules(); }
  });

  it("applies reviewed quarantine, annotate, mismatch pass-through, and invalid-coverage precedence", async () => {
    const q = entryFor(1_772_064_000), a = entryFor(1_780_272_000);
    const rowFor = (e: ReviewedDexHistoryDisposition, score: number) => mkRow({
      snapshot_date: e.snapshotDate, total_tvl_usd: e.storedTvlUsd, methodology_version: e.methodologyVersion,
      liquidity_score: score, exit_route_summary_json: ROUTE_JSON,
    });
    const qRow = rowFor(q, 77), aRow = rowFor(a, 82);
    const pre = await readHistory([qRow, aRow], () => NULL_SEC - 1);
    expect(pre[0]).toMatchObject({ tvl: q.storedTvlUsd, score: 77, unavailableReason: null, trendworthy: true, reviewedDisposition: { disposition: "quarantine", cause: q.cause, reason: q.reason } });
    expect(pre[0]?.exitRouteObservations).toHaveLength(1);
    const post = await readHistory([qRow, aRow], () => NULL_SEC);
    expect(post[0]).toMatchObject({ tvl: null, score: null, unavailableReason: "reviewed-valuation-fault", coverageClass: "primary", trendworthy: false,
      reviewedDisposition: { disposition: "quarantine", cause: q.cause, reason: q.reason } });
    expect(post[0]?.exitRouteObservations).toBeUndefined();
    expect(post[1]).toMatchObject({ tvl: a.storedTvlUsd, score: 82, unavailableReason: null, trendworthy: true, reviewedDisposition: { disposition: "annotate", cause: a.cause, reason: a.reason } });
    expect(post[1]?.exitRouteObservations).toHaveLength(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mis = await readHistory([{ ...qRow, total_tvl_usd: q.storedTvlUsd * 1.05 }], () => NULL_SEC);
      expect(mis[0]).toMatchObject({ tvl: q.storedTvlUsd * 1.05, score: 77, unavailableReason: null, trendworthy: true });
      expect(mis[0]?.reviewedDisposition).toBeUndefined();
      expect(warn.mock.calls.filter((args) => args.some((x) => typeof x === "string" && x.includes("fingerprint mismatch")))).toHaveLength(1);
    } finally { warn.mockRestore(); }
    const inv = await readHistory([{ ...qRow, coverage_class: "invalid", coverage_confidence: 1 }], () => NULL_SEC);
    expect(inv[0]).toMatchObject({ tvl: null, score: null, unavailableReason: "invalid-coverage-evidence", coverageClass: null, trendworthy: false });
    expect(inv[0]?.reviewedDisposition).toBeUndefined();
  });
});

registerStablecoinParameterContract({ name: "DEX liquidity history", path: "/api/dex-liquidity-history", invoke: handleDexLiquidityHistory });
registerStablecoinParameterContract({ name: "DEX liquidity chart history", path: "/api/dex-liquidity-chart-history", invoke: handleDexLiquidityChartHistory });
