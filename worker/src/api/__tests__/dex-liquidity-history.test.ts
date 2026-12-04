import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { describe, it, expect } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeDexLiquidityHistoryRow } from "../../test-helpers/__shared/fixtures";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleDexLiquidityHistory, handleDexLiquidityChartHistory } from "../dex-liquidity-history";
import { summarizeDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { DexLiquidityHistoryResponseSchema } from "@shared/types/dex-liquidity";

describe("handleDexLiquidityHistory", () => {
  const row = makeDexLiquidityHistoryRow();


  it("reads the chart projection without loading or parsing executable-route dossiers", async () => {
    const db = mockD1([{ match: "dex_liquidity_history", rows: [{ ...row, exit_route_summary_json: null }] }]);
    const response = await handleDexLiquidityChartHistory(
      db, new URL("https://x/api/dex-liquidity-chart-history?stablecoin=usdt-tether&days=90"),
    );
    const body = DexLiquidityHistoryResponseSchema.parse(await readJsonResponse(response, 200));
    expect(body[0]).toMatchObject({ tvl: row.total_tvl_usd, volume24h: row.total_volume_24h_usd });
    expect(body[0]).not.toHaveProperty("exitRouteObservations");
    expect(db.getHistory()[0]!.sql).toContain("NULL AS exit_route_summary_json");
    expect(db.getHistory()[0]!.sql).toContain("stablecoin_id = ? AND snapshot_date >= ?");
    expect(db.getHistory()[0]!.binds[0]).toBe("usdt-tether");
    // Without a confirmed producer lookup the history is undated: never edge-cached as fresh.
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Data-Freshness")).toBe("unknown");
    const nowSec = Math.floor(Date.now() / 1000);
    const dated = await handleDexLiquidityHistory(mockD1([
      { match: "as started_at FROM cron_runs", rows: [], first: { started_at: nowSec } },
      { match: "dex_liquidity_history", rows: [row] },
    ]), new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"));
    expect(dated.headers.get("X-Data-Updated-At")).toBe(String(nowSec));
    expect(dated.headers.get("Cache-Control")).toBe("public, s-maxage=3600, max-age=300");
  });
  it.each([
    { coverage_class: "primary", coverage_confidence: null },
    { coverage_class: "invalid", coverage_confidence: 1 },
    { coverage_class: "primary", coverage_confidence: 2 },
  ])("isolates a malformed historical coverage point %j", async (coverage) => {
    const badDate = row.snapshot_date + 86_400;
    const db = mockD1([{ match: "dex_liquidity_history", rows: [
      row, makeDexLiquidityHistoryRow({ snapshot_date: badDate, ...coverage }),
    ] }]);
    const res = await handleDexLiquidityHistory(db, new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"));
    const body = DexLiquidityHistoryResponseSchema.parse(await readJsonResponse(res, 200));
    expect(body).toHaveLength(2);
    expect(body[0].score).toBe(row.liquidity_score);
    expect(body[1]).toMatchObject({
      date: badDate, score: null, unavailableReason: "invalid-coverage-evidence",
      coverageClass: null, coverageConfidence: null, liquidityEvidenceClass: null,
      hasMeasuredLiquidityEvidence: false, trendworthy: false,
    });
    expect(body[1].exitRouteObservations).toBeUndefined();
  });

  it("returns 200 with history array", async () => {
    const db = mockD1([{ match: "dex_liquidity_history", rows: [row] }]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = (await readJsonResponse(res, 200)) as Array<{
      tvl: number;
      volume24h: number;
      score: number | null;
      date: number;
      coverageClass: string;
      coverageConfidence: number;
      methodologyVersion: string;
    }>;
    expect(body).toHaveLength(1);
    expect(body[0]).toHaveProperty("tvl");
    expect(body[0]).toHaveProperty("volume24h");
    expect(body[0]).toHaveProperty("score");
    expect(body[0]).toHaveProperty("date");
    expect(body[0]).toHaveProperty("coverageClass");
    expect(body[0]).toHaveProperty("coverageConfidence");
    expect(body[0]).toHaveProperty("liquidityEvidenceClass");
    expect(body[0]).toHaveProperty("hasMeasuredLiquidityEvidence");
    expect(body[0]).toHaveProperty("trendworthy");
    expect(body[0]).toHaveProperty("methodologyVersion");
  });

  it("returns validated prospective route summaries and ignores legacy absence", async () => {
    const withSummary = makeDexLiquidityHistoryRow({
      exit_route_summary_json: JSON.stringify({
        observations: [
          {
            routeId: "dex:test",
            routeFamily: "dex-orderbook",
            scope: { kind: "venue", venue: "test", protocol: "test" },
            requestedNotionalUsd: 1_000_000,
            settlementHorizonSec: 300,
            maxCostBps: 200,
            executableUsd: 100_000,
            completionRatio: 0.1,
            output: { kind: "fiat", currency: "USD" },
            evidenceKind: "direct-orderbook-depth",
            confidence: "medium",
            scoreEligible: false,
            observedAt: 1_700_000_000,
            freshnessSeconds: 0,
            commonModeKeys: ["venue:test"],
          },
        ],
        coverage: {
          status: "populated",
          capabilityMatrixVersion: "test",
          retainedPoolCount: 1,
          observationCount: 1,
          scoreEligibleObservationCount: 0,
          unsupportedPoolCount: 0,
          evidenceCounts: { "direct-orderbook-depth": 1 },
          unsupportedReasons: {},
        },
      }),
    });
    const db = mockD1([{ match: "dex_liquidity_history", rows: [withSummary] }]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body[0]).toMatchObject({
      exitRouteObservations: [{ routeId: "dex:test", scoreEligible: false }],
      exitRouteObservationCoverage: { capabilityMatrixVersion: "test" },
    });
  });

  it("returns 200 with empty array when no data", async () => {
    const db = mockD1([{ match: "dex_liquidity_history", rows: [] }]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = await readJsonResponse(res, 200);
    expect(body).toEqual([]);
  });

  it("passes the stored methodology_version through unchanged", async () => {
    const db = mockD1([
      { match: "dex_liquidity_history", rows: [makeDexLiquidityHistoryRow({ methodology_version: "5.91" })] },
    ]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = (await res.json()) as Array<{ methodologyVersion: string }>;
    expect(body[0]?.methodologyVersion).toBe("5.91");
  });

  it("marks low-confidence snapshots as informational rather than trendworthy", async () => {
    const db = mockD1([
      {
        match: "dex_liquidity_history",
        rows: [
          makeDexLiquidityHistoryRow({
            coverage_class: "fallback",
            coverage_confidence: 0.5,
          }),
        ],
      },
    ]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = (await res.json()) as Array<{
      liquidityEvidenceClass: string;
      hasMeasuredLiquidityEvidence: boolean;
      trendworthy: boolean;
    }>;
    expect(body[0]?.liquidityEvidenceClass).toBe("observed_unmeasured");
    expect(body[0]?.hasMeasuredLiquidityEvidence).toBe(false);
    expect(body[0]?.trendworthy).toBe(false);
  });

  it("keeps legacy snapshots at unknown completeness and nulls recorded non-complete days", async () => {
    const asOfSec = 1_790_000_000;
    const availability = (pools: Array<{ volumeUsd: number | null; observedAtSec: number | null }>) =>
      JSON.stringify({
        "24h": summarizeDexVolumeWindow(pools, "24h", { asOfSec, maxObservationAgeSec: 86_400 }).availability,
      });
    const db = mockD1([
      {
        match: "dex_liquidity_history",
        rows: [
          makeDexLiquidityHistoryRow({ total_volume_24h_usd: 7_000, snapshot_date: asOfSec - 3 * 86_400 }),
          {
            ...makeDexLiquidityHistoryRow({ total_volume_24h_usd: 0, snapshot_date: asOfSec - 2 * 86_400 }),
            volume_availability_json: availability([{ volumeUsd: 0, observedAtSec: asOfSec - 60 }]),
          },
          {
            ...makeDexLiquidityHistoryRow({ total_volume_24h_usd: 4_000, snapshot_date: asOfSec - 86_400 }),
            volume_availability_json: availability([
              { volumeUsd: 4_000, observedAtSec: asOfSec - 60 },
              { volumeUsd: 9_000, observedAtSec: asOfSec - 180 * 3600 },
            ]),
          },
        ],
      },
    ]);
    const res = await handleDexLiquidityHistory(
      db,
      new URL("https://x/api/dex-liquidity-history?stablecoin=usdt-tether"),
    );
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(DexLiquidityHistoryResponseSchema.safeParse(body).success).toBe(true);
    // Legacy: historical number kept, no completeness claimed.
    expect(body[0]).toMatchObject({ volume24h: 7_000 });
    expect(body[0]).not.toHaveProperty("volume24hAvailability");
    // Complete measured zero stays an observed zero.
    expect(body[1]).toMatchObject({ volume24h: 0, volume24hAvailability: { completeness: "complete" } });
    // Mixed fresh + 180h-old flow: no measured statistic, labelled partial sum only.
    expect(body[2]).toMatchObject({
      volume24h: null,
      volume24hAvailability: { completeness: "partial", reason: "pool-observations-stale", partialGrossUsd: 4_000 },
    });
  });
});

registerStablecoinParameterContract({
  name: "DEX liquidity history",
  path: "/api/dex-liquidity-history",
  invoke: handleDexLiquidityHistory,
});

registerStablecoinParameterContract({
  name: "DEX liquidity chart history",
  path: "/api/dex-liquidity-chart-history",
  invoke: handleDexLiquidityChartHistory,
});
