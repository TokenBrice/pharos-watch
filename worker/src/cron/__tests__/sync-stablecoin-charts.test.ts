import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createMockD1Preset, findD1HistoryEntry, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { StablecoinChartResponseSchema } from "@shared/types/supply";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { mockFetchRetry } from "../../test-helpers/cron";

vi.mock("../../lib/fetch-retry", () => mockFetchRetry());

import { syncStablecoinCharts } from "../sync-stablecoin-charts";
import {
  STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS,
} from "../../lib/stablecoin-charts-reconciliation";
import { REVIEWED_CHART_BUCKET_REBASELINES, STABLECOIN_CHARTS_PERIMETER_CACHE_KEY } from "../../lib/stablecoin-charts-continuity";
import {
  CORE_STABLECOIN_AGGREGATE_UNIVERSE,
  CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
} from "@shared/lib/stablecoins/aggregate-universe";
import { normalizeStablecoinChartPoints, sampleHistoricalDatePoints } from "../../lib/stablecoin-charts-payload";
import { handleStablecoinCharts } from "../../api/cache-handlers";

const chartCacheQuery = (first: MockTableConfig["first"]): MockTableConfig => ({
  match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["stablecoin-charts"], rows: [], first,
});

const DEFAULT_CHART_D1_TABLES: MockTableConfig[] = [
  { match: "SELECT key, value, updated_at FROM cache WHERE key IN", rows: [] },
  { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
  { match: "INSERT OR IGNORE INTO cache", rows: [], runMeta: { changes: 1 } },
  { match: "INSERT INTO cache", rows: [], runMeta: { changes: 1 } },
  {
    match: "UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?",
    rows: [],
    runMeta: { changes: 1 },
  },
  { match: "FROM supply_history", rows: [] },
];

const mockD1 = createMockD1Preset(DEFAULT_CHART_D1_TABLES);
const sqliteFixtures = createLatestSchemaFixtureTracker();

function chartFixture() {
  const { db, sqlite } = sqliteFixtures.open();
  const read = sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?");
  const row = (key = "stablecoin-charts") => read.get(key) as { value: string; updated_at: number };
  async function sync(nowSec: number, body: unknown) {
    vi.setSystemTime(nowSec * 1000);
    mockFetch([{ match: "stablecoincharts/all", body }]);
    const result = await syncStablecoinCharts(db);
    return { status: result.status, ...JSON.parse(result.metadata ?? "{}") };
  }
  async function published(updatedAt: number, freshness = "fresh") {
    const cached = row();
    expect(cached.updated_at).toBe(updatedAt);
    const response = await handleStablecoinCharts(db);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Data-Updated-At")).toBe(String(updatedAt));
    expect(response.headers.get("X-Data-Age")).toBe(String(Date.now() / 1000 - updatedAt));
    expect(response.headers.get("X-Data-Freshness")).toBe(freshness);
    const points = StablecoinChartResponseSchema.parse(JSON.parse(cached.value));
    expect(StablecoinChartResponseSchema.parse(await response.json())).toMatchObject(points);
    return points;
  }
  return { sqlite, row, sync, published };
}

/** The FX reader loads the rates/meta pair in one statement. */
function fxPairRead(updatedAt: number, rates: Record<string, number>, meta?: Record<string, unknown>): MockTableConfig {
  return {
    match: "SELECT key, value, updated_at FROM cache WHERE key IN",
    matchBinds: ["fx-rates", "fx-rates-meta"],
    rows: [
      { key: "fx-rates", value: JSON.stringify(rates), updated_at: updatedAt },
      ...(meta ? [{ key: "fx-rates-meta", value: JSON.stringify(meta), updated_at: updatedAt }] : []),
    ],
  };
}

function makeRawChartPoints(
  count: number,
  nowSec: number,
): Array<{
  date: number;
  totalCirculating: Record<string, number>;
  totalCirculatingUSD: Record<string, number>;
}> {
  return Array.from({ length: count }, (_, i) => {
    const date = nowSec - (count - i) * 86_400;
    const circ = 1_000_000 + i * 1_000;
    return {
      date,
      totalCirculating: { peggedUSD: circ },
      totalCirculatingUSD: { peggedUSD: circ },
    };
  });
}

function makeRawChartPointsWithStringDates(
  count: number,
  nowSec: number,
): Array<{
  date: string;
  totalCirculating: Record<string, number>;
  totalCirculatingUSD: Record<string, number>;
}> {
  return makeRawChartPoints(count, nowSec).map((point) => ({
    ...point,
    date: String(point.date),
  }));
}

const getCacheInsert = (db: MockD1Database) => findD1HistoryEntry(db, "INSERT INTO cache", [0, "stablecoin-charts"]);

function getCadenceCompletion(db: MockD1Database): { sql: string; binds: unknown[] } | undefined {
  return db
    .getHistory()
    .find(
      (entry) =>
        entry.sql.includes("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")
        && entry.binds[2] === "stablecoin-charts:cadence"
        && String(entry.binds[0]).includes('\"state\":\"completed\"'),
    );
}

describe("syncStablecoinCharts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00Z"));
  });

  afterEach(() => {
    sqliteFixtures.closeAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("samples boundary and irregular dates without changing null buckets or keeping duplicate/latest points", () => {
    const now = Math.floor(Date.now() / 1000);
    const ages = [800, 799, 770, 740, 731, 730, 729, 723, 100, 96, 91, 90, 89, 88, 88, 87.5, 87, 0.5, 0];
    const points = ages.map((age, index) => ({
      date: now - age * 86400, totalCirculatingUSD: { peggedUSD: index, peggedEUR: null },
    }));
    const expected = [0, 2, 3, 5, 7, 8, 10, 11, 12, 13, 16, 17].map((index) => points[index]);
    const sampled = sampleHistoricalDatePoints(points, now);
    expect(JSON.stringify(sampled)).toBe(JSON.stringify(expected));
    expect(sampled.every((point, index) => point === expected[index])).toBe(true);
    expect(sampleHistoricalDatePoints([], now)).toEqual([]);
  });

  it("writes transformed chart payload to cache on happy path", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPoints(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
      {
        match: "FROM supply_history",
        rows: makeRawChartPoints(120, nowSec).flatMap((point) =>
          STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.map((config) => ({
            stablecoin_id: config.id, snapshot_date: point.date, circulating_usd: 0,
          }))),
      },
    ]);

    const result = await syncStablecoinCharts(db);

    expect(result.status).toBeUndefined();
    expect(result.itemCount).toBeGreaterThan(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      rawPoints: number;
      downsampledPoints: number;
      cacheWriteMode: string;
      casSkipped: boolean;
    };
    expect(metadata.rawPoints).toBe(120);
    expect(metadata.downsampledPoints).toBeGreaterThan(0);
    expect(metadata.cacheWriteMode).toBe("published");
    expect(metadata.casSkipped).toBe(false);

    const insert = getCacheInsert(db as MockD1Database);
    expect(insert).toBeDefined();
    expect(insert?.binds[0]).toBe("stablecoin-charts");

    const cached = JSON.parse(String(insert?.binds[1])) as Array<{ totalCirculatingUSD: Record<string, number> }>;
    expect(cached.length).toBeGreaterThan(0);
    expect(cached[0].totalCirculatingUSD.peggedUSD).toBeTypeOf("number");
    expect(getCadenceCompletion(db as MockD1Database)).toBeDefined();
  });

  it.each([false, true])("keeps invalid bucket gaps through overlays (overlay=%s), preserving observed zero", async (withOverlay) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const points = makeRawChartPoints(120, nowSec);
    const empty = points[100];
    const invalid = points[101];
    const zero = points[99];
    empty.totalCirculatingUSD = {};
    invalid.totalCirculatingUSD = { peggedUSD: Number.NaN, peggedJPY: Number.NaN };
    zero.totalCirculatingUSD = { peggedUSD: 0, peggedJPY: 0 };
    mockFetch([{ match: "stablecoincharts/all", body: points }]);
    const db = mockD1([{
      match: "FROM supply_history",
      rows: points.flatMap((point) =>
        STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.map((config) => ({
          stablecoin_id: config.id,
          snapshot_date: point.date,
          circulating_usd: withOverlay && config.id === "usg-tangent" ? 25 : 0,
        }))),
    }]);
    const result = await syncStablecoinCharts(db);
    const insert = getCacheInsert(db);
    expect(insert).toBeDefined();
    const cached = normalizeStablecoinChartPoints(JSON.parse(String(insert?.binds[1])));
    expect(cached).not.toBeNull();
    expect(cached?.some((point) => point.date === empty.date)).toBe(false);
    expect(cached?.find((point) => point.date === invalid.date)?.totalCirculatingUSD.peggedJPY).toBeNull();
    expect(cached?.find((point) => point.date === zero.date)?.totalCirculatingUSD.peggedJPY).toBe(0);
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ invalidBucketCount: 1 });
    const endpointDb = mockD1([chartCacheQuery({ value: String(insert?.binds[1]), updated_at: nowSec })]);
    const response = await handleStablecoinCharts(endpointDb);
    expect(response.status).toBe(200);
  });

  it("coerces upstream string dates before writing the cached chart payload", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPointsWithStringDates(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
    ]);

    const result = await syncStablecoinCharts(db);

    expect(result.status).toBeUndefined();
    const insert = getCacheInsert(db as MockD1Database);
    const cached = JSON.parse(String(insert?.binds[1])) as Array<{
      date: number;
      totalCirculatingUSD: Record<string, number>;
    }>;
    expect(cached.length).toBeGreaterThan(0);
    expect(typeof cached[0]?.date).toBe("number");
  });

  it("drops future-dated points and reads epoch-millisecond dates as seconds", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const points = makeRawChartPoints(120, nowSec);
    points[118] = { ...points[118]!, date: nowSec * 1000 };
    points[119] = { ...points[119]!, date: nowSec + 400 * 86_400 };
    mockFetch([{ match: "stablecoincharts/all", body: points }]);

    const db = mockD1([{ match: "FROM supply_history", rows: [] }]);
    const result = await syncStablecoinCharts(db);

    expect(result.status).toBeUndefined();
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ invalidDateCount: 1 });
    const insert = getCacheInsert(db as MockD1Database);
    const cached = normalizeStablecoinChartPoints(JSON.parse(String(insert?.binds[1])));
    expect(cached).not.toBeNull();
    expect(cached!.every((point) => point.date <= nowSec + 60)).toBe(true);
    expect(cached!.some((point) => point.date === nowSec)).toBe(true);
  });

  it("merges structural supplemental supply-history overlays into the cached chart payload", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPoints(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
      {
        match: "FROM supply_history",
        rows: makeRawChartPoints(120, nowSec).flatMap((point) =>
          STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.map((config) => ({
            stablecoin_id: config.id,
            snapshot_date: point.date,
            circulating_usd: point.date >= nowSec - 30 * 86_400
              ? (config.id === "usg-tangent" ? 13 : config.id === "paxg-paxos" ? 7 : 0)
              : 0,
          }))),
      },
    ]);

    const result = await syncStablecoinCharts(db);
    expect(result.status).toBeUndefined();
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      supplementalHistoryChunks: number;
      supplementalHistoryMaxBindCount: number;
    };
    // Chunked at the 90-bind limit; the config size drives how many chunks the
    // supplemental supply-history query splits into.
    expect(metadata.supplementalHistoryChunks).toBe(
      Math.ceil(STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.length / 90),
    );
    expect(metadata.supplementalHistoryMaxBindCount).toBeLessThanOrEqual(90);

    const supplyHistoryQueries = (db as MockD1Database)
      .getHistory()
      .filter((entry) => entry.sql.includes("FROM supply_history"));
    expect(supplyHistoryQueries.length).toBe(metadata.supplementalHistoryChunks);
    expect(Math.max(...supplyHistoryQueries.map((entry) => entry.binds.length))).toBeLessThanOrEqual(90);
    expect(supplyHistoryQueries.flatMap((entry) => entry.binds)).not.toContain("susds-sky");

    const insert = getCacheInsert(db as MockD1Database);
    const cached = JSON.parse(String(insert?.binds[1])) as Array<{
      date: number;
      totalCirculatingUSD: Record<string, number>;
    }>;
    const recentPoint = cached.find((point) => point.totalCirculatingUSD.peggedGOLD === 7);
    const targetPoint = cached.find((point) => point.date === nowSec - 30 * 86_400);

    expect(recentPoint?.totalCirculatingUSD.peggedUSD).toBeGreaterThan(25);
    expect(recentPoint?.totalCirculatingUSD.peggedGOLD).toBe(7);
    expect(targetPoint?.totalCirculatingUSD.peggedUSD).toBe(1_090_013);
  });

  it("returns degraded status when DefiLlama API fails", async () => {
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: { error: "upstream unavailable" },
        status: 500,
      },
    ]);

    const db = mockD1();
    const result = await syncStablecoinCharts(db);

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as { reason: string; apiStatus: number | null };
    expect(metadata.reason).toBe("DL API unavailable");
    expect(metadata.apiStatus).toBe(500);
    expect(getCacheInsert(db as MockD1Database)).toBeUndefined();
  });

  it("returns degraded and avoids cache write on invalid payload shape", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: [{ date: 1, totalCirculatingUSD: { peggedUSD: 1 } }],
      },
    ]);

    const db = mockD1();
    const result = await syncStablecoinCharts(db);

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as { reason: string; rawLength: number };
    expect(metadata.reason).toBe("DL API payload too small");
    expect(metadata.rawLength).toBe(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "defillama-payload-too-small",
      job: "sync-stablecoin-charts",
      level: "error",
      message: "Unexpected data length; skipping cache write",
      metadata: { rawLength: 1 },
    });
    expect(getCacheInsert(db as MockD1Database)).toBeUndefined();
  });

  it("returns degraded and preserves cache when downsampled output is too small", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: Array.from({ length: 120 }, () => ({
          date: nowSec - 60,
          totalCirculating: { peggedUSD: 1_000_000 },
          totalCirculatingUSD: { peggedUSD: 1_000_000 },
        })),
      },
    ]);

    const db = mockD1();
    const result = await syncStablecoinCharts(db);

    expect(result.status).toBe("degraded");
    const metadata = JSON.parse(result.metadata ?? "{}") as { reason: string; downsampledPoints: number };
    expect(metadata.reason).toBe("downsampled-payload-too-small");
    expect(metadata.downsampledPoints).toBeLessThan(10);
    expect(getCacheInsert(db as MockD1Database)).toBeUndefined();
  });

  it("preserves the cached history when the upstream payload is truncated", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const previousPayload = Array.from({ length: 300 }, (_, index) => ({
      date: nowSec - (300 - index) * 86_400,
      totalCirculatingUSD: { peggedUSD: 1_000_000 + index },
    }));
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPoints(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
      chartCacheQuery({ value: JSON.stringify(previousPayload), updated_at: nowSec - 3_600 }),
      {
        match: "FROM supply_history",
        rows: [],
      },
    ]);

    const result = await syncStablecoinCharts(db);

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      reason: string;
      quality: { reason: string; codes: string[] };
      previousPoints: number;
      nextPoints: number;
    };
    expect(metadata.reason).toBe("chart-history-truncated");
    expect(metadata.quality.codes).toContain("point-count-collapse");
    expect(metadata.previousPoints).toBe(300);
    expect(metadata.nextPoints).toBeLessThan(300);
    expect(getCacheInsert(db as MockD1Database)).toBeUndefined();
  });

  it("does not advance the last-write marker when a CAS skip cannot confirm a newer canonical chart cache", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPoints(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
      chartCacheQuery(null),
      {
        match: "INSERT INTO cache",
        rows: [],
        runMeta: { changes: 0 },
      },
    ]);

    const result = await syncStablecoinCharts(db);

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      cacheWriteMode: string;
      casSkipped: boolean;
      lastWriteAdvanced: boolean;
      canonicalReadbackUpdatedAt: number | null;
      cadence: { completed: boolean; retryable: boolean };
    };
    expect(metadata.cacheWriteMode).toBe("skipped-newer");
    expect(metadata.casSkipped).toBe(true);
    expect(metadata.lastWriteAdvanced).toBe(false);
    expect(metadata.canonicalReadbackUpdatedAt).toBeNull();
    expect(metadata.cadence).toMatchObject({ completed: false, retryable: true });
    expect(getCadenceCompletion(db as MockD1Database)).toBeUndefined();
  });

  it("advances the last-write marker after CAS skip only when readback confirms newer canonical chart cache", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: makeRawChartPoints(120, nowSec),
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedUSD: 1 }),
      chartCacheQuery({
        value: "[]",
        updated_at: nowSec + 5,
      }),
      {
        match: "INSERT INTO cache",
        rows: [],
        runMeta: { changes: 0 },
      },
    ]);

    const result = await syncStablecoinCharts(db);

    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      lastWriteAdvanced: boolean;
      canonicalReadbackUpdatedAt: number | null;
    };
    expect(metadata.lastWriteAdvanced).toBe(true);
    expect(metadata.canonicalReadbackUpdatedAt).toBe(nowSec + 5);
    expect(getCadenceCompletion(db as MockD1Database)).toBeDefined();
  });

  it("skips FX-based repair when the source freshness is stale even if usable sync is fresh", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: [
          ...makeRawChartPoints(119, nowSec),
          {
            date: nowSec - 60,
            totalCirculating: { peggedEUR: 100 },
            totalCirculatingUSD: { peggedEUR: 10_000 },
          },
        ],
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec - 60, { peggedEUR: 1.08 }, {
        usableSyncAt: nowSec - 60,
        mode: "cached-fallback",
        sourceUpdatedAtByPeg: { peggedEUR: nowSec - 9 * 3600 },
        sourceModeByPeg: { peggedEUR: "cached" },
        sourceCadenceByPeg: { peggedEUR: "intraday" },
        consecutiveFallbackRuns: 2,
      }),
    ]);

    const result = await syncStablecoinCharts(db);
    expect(result.itemCount).toBeGreaterThan(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as { fxFixes: number };
    expect(metadata.fxFixes).toBe(0);
  });

  it("does not rewrite older historical points with the current FX rate", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldPointDate = nowSec - 400 * 86_400;
    mockFetch([
      {
        match: "stablecoincharts/all",
        body: [
          ...makeRawChartPoints(119, nowSec),
          {
            date: oldPointDate,
            totalCirculating: { peggedEUR: 100 },
            totalCirculatingUSD: { peggedEUR: 500 },
          },
        ],
      },
    ]);

    const db = mockD1([
      fxPairRead(nowSec, { peggedEUR: 1.08 }, {
        usableSyncAt: nowSec,
        mode: "live",
        sourceUpdatedAtByPeg: { peggedEUR: nowSec },
        sourceModeByPeg: { peggedEUR: "live" },
        sourceCadenceByPeg: { peggedEUR: "intraday" },
        consecutiveFallbackRuns: 0,
      }),
      {
        match: "FROM supply_history",
        rows: STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS.map((config) => ({
          stablecoin_id: config.id, snapshot_date: oldPointDate, circulating_usd: 0,
        })),
      },
    ]);

    const result = await syncStablecoinCharts(db);
    expect(result.itemCount).toBeGreaterThan(0);
    const metadata = JSON.parse(result.metadata ?? "{}") as { fxFixes: number };
    expect(metadata.fxFixes).toBe(0);

    const insert = getCacheInsert(db as MockD1Database);
    const cached = JSON.parse(String(insert?.binds[1])) as Array<{
      date: number;
      totalCirculatingUSD: Record<string, number>;
    }>;
    const oldPoint = cached.find((point) => point.date === oldPointDate);
    expect(oldPoint?.totalCirculatingUSD.peggedEUR).toBe(500);
  });

  it.each([false, true])("keeps the original same-date baseline across rejections and recovery (gap: %s)", async (omitOnRecovery) => {
    const { sync, published } = chartFixture();
    const date = Date.UTC(2026, 11, 11) / 1000;
    const points = makeRawChartPoints(120, date);
    const buckets = { peggedUSD: 1_100_000, peggedEUR: 10_000_000, peggedJPY: 0, peggedGBP: null };
    const original = { date, totalCirculatingUSD: buckets };
    await sync(date, [...points, original]);
    expect((await published(date)).at(-1)).toEqual(original);

    for (const offset of [3600, 7200, 86_400, 90_000, 93_600]) {
      const now = date + offset;
      const recovered = offset >= 90_000;
      const peggedUSD = buckets.peggedUSD + offset;
      const revised = { date, totalCirculatingUSD: { ...buckets, peggedUSD, peggedEUR: 1_000_000 } };
      const next = { date: date + 86_400, totalCirculatingUSD: { peggedUSD, peggedEUR: recovered ? 11_000_000 : 1_000_000 } };
      const gap = omitOnRecovery && offset === 90_000;
      const result = await sync(now, [...points, ...(gap ? [] : [revised]), ...(now >= next.date ? [next] : [])]);
      expect(result.quarantinedBucketFindings).toEqual(recovered ? undefined : [
        ["bucket-value-drift", buckets.peggedEUR, 1_000_000, "peggedEUR", date],
      ]);
      const stored = await published(now);
      if (gap) expect(stored.some((entry) => entry.date === date)).toBe(false);
      else expect(stored.at(now >= next.date ? -2 : -1)).toEqual({ date, totalCirculatingUSD: { ...buckets, peggedUSD } });
      if (now >= next.date) expect(stored.at(-1)).toEqual({
        date: next.date, totalCirculatingUSD: { peggedUSD, peggedEUR: recovered ? 11_000_000 : null },
      });
    }
  });

  it("retains quarantine evidence when a later sample omits the baseline and then reports null", async () => {
    const { sync, published } = chartFixture();
    const date = Date.UTC(2026, 11, 11) / 1000;
    const points = makeRawChartPoints(120, date);
    const point = (date: number, peggedEUR: number | null) => ({ date, totalCirculatingUSD: { peggedUSD: 1_100_000, peggedEUR } });
    await sync(date, [...points, point(date, 10_000_000)]);
    for (const [offset, eur] of [[86_400, 1_000_000], [90_000, null], [93_600, 1_000_000]] as const) {
      const result = await sync(date + offset, [...points, point(date + 86_400, eur)]);
      if (eur != null) expect(result.quarantinedBucketFindings).toEqual([
        ["bucket-value-drift", 10_000_000, eur, "peggedEUR", date],
      ]);
      const stored = await published(date + offset);
      expect(stored.some((entry) => entry.date === date)).toBe(false);
      expect(stored.at(-1)).toEqual(point(date + 86_400, null));
    }
    const recovered = point(date + 172_800, 11_000_000);
    await sync(recovered.date, [...points, recovered]);
    const replay = recovered.date + 3600;
    await sync(replay, [...points, point(date, 1_000_000), point(date + 86_400, 1_000_000), recovered]);
    expect((await published(replay)).slice(-3)).toEqual([point(date, 10_000_000), point(date + 86_400, null), recovered]);
  });

  it("keeps the published history and API clock when only the newest 14 days disappear", async () => {
    const { row, sync, published } = chartFixture();
    const now = Date.UTC(2026, 11, 11, 12) / 1000;
    const points = makeRawChartPoints(230, now + 43_200);
    await sync(now, points);
    const chart = row();
    const perimeter = row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY);
    expect(await sync(now + 9 * 3600, points.slice(0, -14))).toMatchObject({
      status: "degraded", reason: "chart-history-truncated", previousPoints: 110, nextPoints: 96, lastWriteAdvanced: false,
      quality: { codes: ["history-end-truncated"] }, cadence: { completed: false, retryable: true },
    });
    expect(row()).toEqual(chart);
    expect(row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY)).toEqual(perimeter);
    expect((await published(now, "degraded")).at(-1)!.date).toBe(points.at(-1)!.date);
  });

  it("accepts planned v1 -> v2 drift once and checks the next revision against the accepted cutover", async () => {
    const { sqlite, row, sync, published } = chartFixture();
    const date = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC;
    const before = makeRawChartPoints(120, date).map(({ date }) => ({
      date, totalCirculatingUSD: { peggedUSD: 250_000_000, peggedEUR: 1_000_000, peggedGBP: 500_000 },
    }));
    // Legacy v1 chart without perimeter metadata.
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      "stablecoin-charts", JSON.stringify(sampleHistoricalDatePoints(before, date)), date,
    );
    const buckets = { peggedUSD: 240_000_000, peggedEUR: 230_000, peggedGBP: 140_000 };
    const candidate = [...before, { date, totalCirculatingUSD: buckets }];
    // A failed perimeter write must roll back the chart and leave the cutover retryable.
    const chart = row();
    sqlite.exec(`CREATE TRIGGER fail_perimeter_write BEFORE INSERT ON cache WHEN NEW.key = '${STABLECOIN_CHARTS_PERIMETER_CACHE_KEY}' BEGIN SELECT RAISE(ABORT, 'perimeter-write-failed'); END;`);
    await expect(sync(date + 3600, candidate)).rejects.toThrow(/perimeter-write-failed/);
    expect(row()).toEqual(chart);
    expect(row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY)).toBeUndefined();
    sqlite.exec("DROP TRIGGER fail_perimeter_write;");
    const cutover = await sync(date + 3600, candidate);
    expect(cutover.status).toBeUndefined();
    expect(row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY).updated_at).toBe(date + 3600);
    expect(cutover.perimeterCutover).toEqual({
      accepted: true,
      fromUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
      toUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
      cutoverDate: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
      acceptedFindings: [
        ["bucket-value-drift", 1_000_000, 230_000, "peggedEUR"],
        ["bucket-value-drift", 500_000, 140_000, "peggedGBP"],
      ],
    });
    expect(JSON.parse(row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY).value)).toEqual({
      universe: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
      cutoverDate: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
      acceptedFromUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE_V1,
      acceptedAt: date + 3600,
    });
    expect((await published(date + 3600)).at(-1)!.totalCirculatingUSD).toEqual(buckets);
    const revised = { peggedUSD: 241_000_000, peggedEUR: 1_000_000, peggedGBP: 500_000 };
    expect(await sync(date + 7200, [...before, { date, totalCirculatingUSD: revised }])).toMatchObject({
      cacheWriteMode: "published", perimeterCutover: null,
      quality: { reason: "chart-bucket-drift-quarantined", codes: ["bucket-value-drift"], buckets: ["peggedEUR", "peggedGBP"] },
    });
    expect((await published(date + 7200)).at(-1)!.totalCirculatingUSD).toEqual({ ...buckets, peggedUSD: revised.peggedUSD });
  });

  it("quarantines unreviewed CAD drift, preserves the cache for damaged candidates and releases it on re-baseline", async () => {
    const nowSec = Date.UTC(2026, 11, 12, 4) / 1000;
    const chartDate = Date.UTC(2026, 11, 12) / 1000;
    const previousUsd = 7_565_234;
    const baselineUsd = 22_023_779.99;
    const rebaselineDrift = ["bucket-value-drift", previousUsd, baselineUsd, "peggedCAD"];
    const previousPoints = makeRawChartPoints(120, chartDate - 86_400).map((point) => ({
      date: point.date,
      totalCirculatingUSD: { ...point.totalCirculatingUSD, peggedCAD: previousUsd },
    }));
    const { row, sync, published } = chartFixture();
    const beforeReview = REVIEWED_CHART_BUCKET_REBASELINES[0]!.reviewedAt - 30;
    await sync(beforeReview - 3600, previousPoints);
    const buckets = { peggedUSD: 1_090_000, peggedCAD: baselineUsd };
    // The reviewed step began a day before the review matched it.
    const stepped = { date: chartDate - 86_400, totalCirculatingUSD: { peggedUSD: 1_080_000, peggedCAD: 20_779_231 } };
    const upstreamPoints = [...previousPoints, stepped, { date: chartDate, totalCirculatingUSD: buckets }];
    expect(await sync(beforeReview, upstreamPoints)).toMatchObject({
      quality: { reason: "chart-bucket-drift-quarantined", buckets: ["peggedCAD"] },
      quarantinedBucketFindings: [[...rebaselineDrift, previousPoints.at(-1)!.date]],
    });
    const quarantinedChart = row();
    expect((await published(beforeReview)).at(-1)!.totalCirculatingUSD).toEqual({ ...buckets, peggedCAD: null });

    const damaged = [...previousPoints, { date: chartDate, totalCirculatingUSD: { ...buckets, peggedUSD: -1 } }];
    expect(await sync(nowSec, damaged)).toMatchObject({
      reason: "chart-history-truncated", continuityFindings: [["bucket-missing", 1, 0, "peggedUSD"]],
    });
    expect(row()).toEqual(quarantinedChart);

    expect(await sync(nowSec, upstreamPoints)).toMatchObject({
      cacheWriteMode: "published", perimeterCutover: null, previousPerimeterUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
      acceptedRebaselineFindings: [rebaselineDrift],
    });
    // The review releases the whole rejected interval, not only the latest point.
    expect((await published(nowSec)).slice(-2)).toEqual([stepped, { date: chartDate, totalCirculatingUSD: buckets }]);
    expect(JSON.parse(row(STABLECOIN_CHARTS_PERIMETER_CACHE_KEY).value)).not.toHaveProperty("quarantines");
    const next = { date: chartDate + 86_400, totalCirculatingUSD: { ...buckets, peggedCAD: baselineUsd * 1.01 } };
    expect((await sync(nowSec + 86_400, [...upstreamPoints, next])).acceptedRebaselineFindings).toBeUndefined();
    expect((await published(nowSec + 86_400)).at(-1)).toEqual(next);
  });

  it("fails closed when the chart perimeter cache row is malformed, invalid, or unreadable", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mockFetch([{ match: "stablecoincharts/all", body: makeRawChartPoints(120, nowSec) }]);
    const perimeter = { universe: CORE_STABLECOIN_AGGREGATE_UNIVERSE, cutoverDate: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE };
    const read = { match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: [STABLECOIN_CHARTS_PERIMETER_CACHE_KEY], rows: [] };
    for (const [label, value] of [
      ["corrupt JSON", "{corrupt-json"],
      ["invalid quarantine", JSON.stringify({
        ...perimeter, quarantines: [{ bucket: "peggedEUR", previous: 10_000_000, baselineDate: nowSec, throughDate: nowSec - 1 }],
      })],
      ["invalid acceptedFromUniverse", JSON.stringify({
        ...perimeter, acceptedFromUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE, acceptedAt: nowSec - 3_600,
      })],
    ] as const) {
      const db = mockD1([{ ...read, first: { value, updated_at: nowSec - 3_600 } }]);
      const result = await syncStablecoinCharts(db);
      expect(result.status, label).toBe("degraded");
      expect(JSON.parse(result.metadata ?? "{}"), label).toMatchObject({ reason: "chart-perimeter-baseline-invalid" });
      expect(getCacheInsert(db), label).toBeUndefined();
    }

    const readFailDb = mockD1([{ ...read, throwError: new Error("d1 perimeter read boom") }]);
    const readFailResult = await syncStablecoinCharts(readFailDb);
    expect(readFailResult.status).toBe("degraded");
    expect(JSON.parse(readFailResult.metadata ?? "{}")).toMatchObject({ reason: "chart-perimeter-baseline-read-failed" });
    expect(getCacheInsert(readFailDb)).toBeUndefined();
  });

  it("blocks v2 -> v1 regression, peggedUSD cutover drift, missing post-cutover perimeter re-arming, and unconfirmed perimeter writes", async () => {
    const cutoverNowSec = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC + 3_600;
    vi.setSystemTime(new Date(cutoverNowSec * 1000));

    const makeSeries = (endSec: number, buckets: Record<string, number>) =>
      Array.from({ length: 120 }, (_, i) => ({
        date: endSec - (119 - i) * 86_400,
        totalCirculating: buckets,
        totalCirculatingUSD: buckets,
      }));
    const v1Buckets = { peggedUSD: 250_000_000, peggedEUR: 1_000_000 };
    const v2Buckets = { peggedUSD: 240_000_000, peggedEUR: 230_000 };
    const prevPreCutover = sampleHistoricalDatePoints(
      makeSeries(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC - 86_400, v1Buckets),
      cutoverNowSec - 3_600,
    );
    const prevAtCutover = sampleHistoricalDatePoints(
      makeSeries(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC, v2Buckets),
      cutoverNowSec - 3_600,
    );

    // 1. Backward v2 -> v1 regression (lagging upstream payload before cutover) blocks without touching cache.
    mockFetch([{ match: "stablecoincharts/all", body: makeSeries(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC - 86_400, v2Buckets) }]);
    const reverseDb = mockD1([
      fxPairRead(cutoverNowSec, { peggedUSD: 1, peggedEUR: 1 }),
      chartCacheQuery({ value: JSON.stringify(prevAtCutover), updated_at: cutoverNowSec - 3_600 }),
      { match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: [STABLECOIN_CHARTS_PERIMETER_CACHE_KEY], rows: [], first: { value: JSON.stringify({ universe: CORE_STABLECOIN_AGGREGATE_UNIVERSE, cutoverDate: CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE }), updated_at: cutoverNowSec - 3_600 } },
    ]);
    const reverseResult = await syncStablecoinCharts(reverseDb);
    expect(reverseResult.status).toBe("degraded");
    expect(JSON.parse(reverseResult.metadata ?? "{}")).toMatchObject({
      reason: "chart-history-truncated",
      quality: { codes: expect.arrayContaining(["perimeter-universe-regression"]) },
    });
    expect(getCacheInsert(reverseDb)).toBeUndefined();

    // 2. peggedUSD drift during v1 -> v2 cutover stays fail-closed.
    mockFetch([{ match: "stablecoincharts/all", body: makeSeries(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC, { peggedUSD: 80_000_000, peggedEUR: 230_000 }) }]);
    const usdDriftDb = mockD1([
      fxPairRead(cutoverNowSec, { peggedUSD: 1, peggedEUR: 1 }),
      chartCacheQuery({ value: JSON.stringify(prevPreCutover), updated_at: cutoverNowSec - 3_600 }),
    ]);
    const usdDriftResult = await syncStablecoinCharts(usdDriftDb);
    expect(usdDriftResult.status).toBe("degraded");
    expect(JSON.parse(usdDriftResult.metadata ?? "{}")).toMatchObject({
      reason: "chart-history-truncated",
      quality: { codes: ["bucket-value-drift"] },
    });
    expect(getCacheInsert(usdDriftDb)).toBeUndefined();

    // 3. Missing perimeter row on a baseline strictly past cutover day never re-arms the cutover waiver (drift stays quarantined).
    const postCutoverSec = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC + 3 * 86_400;
    vi.setSystemTime(new Date((postCutoverSec + 3_600) * 1000));
    const prevPostCutover = sampleHistoricalDatePoints(
      makeSeries(postCutoverSec - 86_400, v1Buckets),
      postCutoverSec,
    );
    mockFetch([{ match: "stablecoincharts/all", body: makeSeries(postCutoverSec, v2Buckets) }]);
    const missingPostDb = mockD1([
      fxPairRead(postCutoverSec + 3_600, { peggedUSD: 1, peggedEUR: 1 }),
      chartCacheQuery({ value: JSON.stringify(prevPostCutover), updated_at: postCutoverSec }),
    ]);
    const missingPostResult = await syncStablecoinCharts(missingPostDb);
    expect(JSON.parse(missingPostResult.metadata ?? "{}")).toMatchObject({
      perimeterCutover: null,
      previousPerimeterUniverse: CORE_STABLECOIN_AGGREGATE_UNIVERSE,
      quality: { reason: "chart-bucket-drift-quarantined", buckets: ["peggedEUR"] },
    });

    // 4. Unconfirmed perimeter write degrades without advancing cadence.
    vi.setSystemTime(new Date(cutoverNowSec * 1000));
    mockFetch([{ match: "stablecoincharts/all", body: makeSeries(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC, v2Buckets) }]);
    const unconfirmedDb = mockD1([
      fxPairRead(cutoverNowSec, { peggedUSD: 1, peggedEUR: 1 }),
      chartCacheQuery({ value: JSON.stringify(prevPreCutover), updated_at: cutoverNowSec - 3_600 }),
      { match: "WHERE EXISTS", rows: [], runMeta: { changes: 0 } },
    ]);
    const unconfirmedResult = await syncStablecoinCharts(unconfirmedDb);
    expect(unconfirmedResult.status).toBe("degraded");
    expect(JSON.parse(unconfirmedResult.metadata ?? "{}")).toMatchObject({
      reason: "chart-perimeter-write-unconfirmed",
      lastWriteAdvanced: false,
    });
    expect(getCadenceCompletion(unconfirmedDb)).toBeUndefined();
  });
});
