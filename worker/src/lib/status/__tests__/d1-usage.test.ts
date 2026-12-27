import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY } from "@shared/lib/operational-cache-keys";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  D1_TABLES_WITHOUT_GROWTH_TRACKING,
  getD1UsageSummary,
  refreshD1CapacityMonitoring,
  refreshD1TableGrowthSnapshot,
} from "../d1-usage";

const CONFIG = { accountId: "acct-123", apiToken: "cf-token", databaseId: "db-123" };
const NOW = 1_712_600_000;
const DAY_SEC = 86_400;

afterEach(() => {
  vi.restoreAllMocks();
});

const databaseInfo = (body: unknown) => ({ match: "/d1/database/db-123", body });
const mockSuccessfulDatabaseInfo = (result: Record<string, unknown> = {}) => databaseInfo({
  success: true,
  result: {
    uuid: "db-123", name: "stablecoin-db", file_size: 1_589_248_000, num_tables: 56, region: "EEUR",
    read_replication: { mode: "disabled" }, ...result,
  },
});
const analytics = (account: object, errors?: object[]) => ({ match: "/graphql", body: { errors, data: { viewer: { accounts: [account] } } } });
const mockSuccessfulAnalytics = (groups: object[] = []) => analytics({ d1AnalyticsAdaptiveGroups: groups });
const growthRow = (tableName: string, rowCount: unknown, patch: object = {}) => ({
  tableName, rowCount, previousRowCount: null, rowCountDelta: null, oldestTimestamp: null, newestTimestamp: null, ...patch,
});
const growthSnapshot = (checkedAt: number, tables: object[] = []) => ({
  checkedAt, utcDay: Math.floor(checkedAt / DAY_SEC) * DAY_SEC, previousCheckedAt: null, tables, topGrowers: [], failedTables: [],
});
const cacheRead = (snapshot: ReturnType<typeof growthSnapshot>) => ({
  match: "SELECT value, updated_at FROM cache WHERE key = ?",
  matchBinds: [D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY],
  rows: [{ key: D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY, value: JSON.stringify({ version: 1, snapshot }), updated_at: snapshot.checkedAt }],
});
const cacheWrite = { match: "INSERT INTO cache (key, value, updated_at)", rows: [], runMeta: { changes: 1 } };

const emptyGrowth = (window: string, windowSeconds: number) => ({
  window, windowSeconds, sampleCount: 1, spanHours: 0, valid: false, growthBytesPerDay: null,
});

describe("getD1UsageSummary", () => {
  const idleQuota = {
    observed24h: 0, projectedMonthly: 0, utilizationPercent: 0, thresholdState: "normal", crossedThresholdPercent: null, nextThresholdPercent: 80,
  };
  const unavailableQuota = {
    observed24h: null, projectedMonthly: null, utilizationPercent: null, thresholdState: "unavailable",
    crossedThresholdPercent: null, nextThresholdPercent: null,
  };
  it("preserves the public summary shape for valid REST and GraphQL payloads", async () => {
    mockFetch([
      mockSuccessfulDatabaseInfo(),
      mockSuccessfulAnalytics([
        { sum: { readQueries: 900_000, writeQueries: 700_000, rowsRead: 1_600_000_000, rowsWritten: 1_500_000 } },
        { sum: { readQueries: 42_012, writeQueries: 9_241, rowsRead: 33_139_670, rowsWritten: 55_568 } },
      ]),
    ]);

    await expect(getD1UsageSummary(CONFIG, NOW)).resolves.toEqual({
      checkedAt: NOW,
      windowStart: NOW - 86_400,
      windowEnd: NOW,
      databaseId: "db-123",
      databaseName: "stablecoin-db",
      databaseSizeBytes: 1_589_248_000,
      numTables: 56,
      region: "EEUR",
      readReplicationMode: "disabled",
      readQueries24h: 942_012,
      writeQueries24h: 709_241,
      rowsRead24h: 1_633_139_670,
      rowsWritten24h: 1_555_568,
      capacity: {
        observedAt: NOW,
        databaseSizeBytes: 1_589_248_000,
        maximumSizeBytes: 10_000_000_000,
        utilizationRatio: 0.158925,
        utilizationPercent: 15.89,
        thresholdState: "normal",
        crossedThresholdPercent: null,
        nextThresholdPercent: 60,
        sampleCount: 1,
        forecastBasis: "insufficient-history",
        forecastSpanHours: 0,
        growthBytesPerDay: null,
        growthWindows: [
          emptyGrowth("24h", 86_400),
          emptyGrowth("72h", 259_200),
          emptyGrowth("7d", 604_800),
          emptyGrowth("30d", 2_592_000),
        ],
        conservativeWindow: null,
        nextThresholdAt: null,
        exhaustionAt: null,
        daysUntilExhaustion: null,
        hourlyMinMax24h: {
          windowSeconds: 86_400,
          sampleCount: 1,
          minDatabaseSizeBytes: 1_589_248_000,
          maxDatabaseSizeBytes: 1_589_248_000,
          swingBytes: 0,
        },
      },
      quota: {
        rowsRead: {
          observed24h: 1_633_139_670,
          projectedMonthly: 48_994_190_100,
          includedMonthlyAllowance: 25_000_000_000,
          utilizationPercent: 195.98,
          thresholdState: "warning",
          crossedThresholdPercent: 95,
          nextThresholdPercent: null,
        },
        rowsWritten: {
          observed24h: 1_555_568,
          projectedMonthly: 46_667_040,
          includedMonthlyAllowance: 50_000_000,
          utilizationPercent: 93.33,
          thresholdState: "watch",
          crossedThresholdPercent: 80,
          nextThresholdPercent: 95,
        },
      },
      tableGrowth: null,
    });
  });

  it("handles REST success with missing optional database fields intentionally", async () => {
    mockFetch([databaseInfo({ success: true, result: {} }), mockSuccessfulAnalytics([])]);

    await expect(getD1UsageSummary(CONFIG, NOW)).resolves.toMatchObject({
      databaseId: "db-123", databaseName: null, databaseSizeBytes: null, numTables: null, region: null, readReplicationMode: null,
      readQueries24h: 0, writeQueries24h: 0, rowsRead24h: 0, rowsWritten24h: 0, capacity: null, tableGrowth: null,
      quota: {
        rowsRead: { ...idleQuota, includedMonthlyAllowance: 25_000_000_000 },
        rowsWritten: { ...idleQuota, includedMonthlyAllowance: 50_000_000 },
      },
    });
  });

  it.each([
    ["GraphQL returns errors", "D1 analytics quota exceeded", undefined, analytics({ d1AnalyticsAdaptiveGroups: [] }, [{ message: "D1 analytics quota exceeded" }])],
    ["GraphQL analytics nodes are missing", "Cloudflare D1 analytics response was missing d1AnalyticsAdaptiveGroups", undefined, analytics({})],
    ["GraphQL analytics metrics are malformed", "Cloudflare D1 analytics sum.readQueries must be a finite number when present", undefined,
      mockSuccessfulAnalytics([{ sum: { readQueries: "not-a-number" } }])],
    ["REST reports an unsuccessful envelope", "database token rejected", { success: false, errors: [{ message: "database token rejected" }] }],
    ["Cloudflare returns invalid JSON", "Cloudflare D1 database info fetch failed: invalid JSON response", "not-json"],
  ])("fails clearly when %s", async (_case, message, info, response = mockSuccessfulAnalytics()) => {
    mockFetch([info ? databaseInfo(info) : mockSuccessfulDatabaseInfo(), response]);
    await expect(getD1UsageSummary(CONFIG, NOW)).rejects.toThrow(message);
  });

  it("keeps a present-but-null analytics metric unavailable instead of a zero-volume claim", async () => {
    mockFetch([mockSuccessfulDatabaseInfo(),
      mockSuccessfulAnalytics([{ sum: { readQueries: null, writeQueries: null, rowsRead: null, rowsWritten: null } }])]);
    await expect(getD1UsageSummary(CONFIG, NOW)).resolves.toMatchObject({
      readQueries24h: null, writeQueries24h: null, rowsRead24h: null, rowsWritten24h: null,
      quota: { rowsRead: unavailableQuota, rowsWritten: unavailableQuota },
    });
  });

  it.each([
    ["keeps", 50 * 3_600, true],
    ["drops", 50 * 3_600 + 1, false],
  ] as const)("%s a cached table-growth snapshot at the 50-hour age gate", async (_label, ageSec, expected) => {
    mockFetch([mockSuccessfulDatabaseInfo({ file_size: null }), mockSuccessfulAnalytics([])]);
    const snapshot = growthSnapshot(NOW - ageSec);
    const summary = await getD1UsageSummary(CONFIG, NOW, mockD1([cacheRead(snapshot)]));
    expect(summary.tableGrowth).toEqual(expected ? snapshot : null);
  });
});

describe("refreshD1TableGrowthSnapshot", () => {
  it("records bounded per-table rows, deltas, timestamps, and top growers", async () => {
    const previous = growthSnapshot(NOW - DAY_SEC, [growthRow("cron_runs", 10), growthRow("supply_history", 100)]);
    const db = mockD1([
      cacheWrite,
      cacheRead(previous),
      { match: "FROM sqlite_master", rows: [{ name: "cron_runs" }, { name: "supply_history" }] },
      { match: 'FROM "cron_runs"', rows: [{ row_count: 15, oldest_timestamp: NOW - 21_000, newest_timestamp: NOW - 1_000 }] },
      { match: 'FROM "supply_history"', rows: [{ row_count: 120, oldest_timestamp: NOW - 31_000, newest_timestamp: NOW - 500 }] },
    ]);

    await expect(refreshD1TableGrowthSnapshot(db, NOW)).resolves.toEqual({
      ...growthSnapshot(NOW, [
        growthRow("cron_runs", 15, { previousRowCount: 10, rowCountDelta: 5, oldestTimestamp: NOW - 21_000, newestTimestamp: NOW - 1_000 }),
        growthRow("supply_history", 120, { previousRowCount: 100, rowCountDelta: 20, oldestTimestamp: NOW - 31_000, newestTimestamp: NOW - 500 }),
      ]),
      previousCheckedAt: NOW - DAY_SEC,
      topGrowers: [
        { tableName: "supply_history", rowCount: 120, rowCountDelta: 20 },
        { tableName: "cron_runs", rowCount: 15, rowCountDelta: 5 },
      ],
    });
    expect(db.getHistory().filter((entry) => entry.sql.includes("FROM \""))).toHaveLength(2);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("uses the cached UTC-day snapshot to avoid rerunning measurement", async () => {
    const cached = growthSnapshot(NOW);
    const db = mockD1([cacheRead(cached)]);
    await expect(refreshD1TableGrowthSnapshot(db, NOW + 3_600)).resolves.toEqual(cached);
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM sqlite_master"))).toBe(false);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("rejects malformed cached table-growth rows instead of returning cast data", async () => {
    const db = mockD1([cacheWrite, cacheRead(growthSnapshot(NOW, [growthRow("supply_history", "poisoned")])), { match: "FROM sqlite_master", rows: [] }]);
    await expect(refreshD1TableGrowthSnapshot(db, NOW)).resolves.toEqual(growthSnapshot(NOW));
  });

  it.each([undefined, "invalid", "0", -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "marks malformed census counts as failed without losing valid zero (%s)",
    async (rowCount) => {
      const db = mockD1([
        cacheWrite,
        { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
        { match: "FROM sqlite_master", rows: [{ name: "cron_runs" }, { name: "supply_history" }, { name: "cache" }] },
        { match: 'FROM "cron_runs"', rows: [], first: rowCount === undefined ? null : { row_count: rowCount } },
        { match: 'FROM "supply_history"', rows: [{ row_count: 0 }] },
        { match: 'FROM "cache"', rows: [{ row_count: 3 }] },
      ]);
      const snapshot = await refreshD1TableGrowthSnapshot(db, NOW);
      expect(snapshot?.failedTables).toEqual(["cron_runs"]);
      expect(snapshot?.tables).toEqual([growthRow("supply_history", 0), growthRow("cache", 3)]);
      expect(() => db.assertAllMatchesUsed()).not.toThrow();
    },
  );

});

describe("refreshD1TableGrowthSnapshot census resilience", () => {
  const fixtures = setupSqliteFixtures(afterEach);

  const cachedSnapshot = (checkedAt: number, rowCount: number) =>
    JSON.stringify({ version: 1, snapshot: growthSnapshot(checkedAt, [growthRow("supply_history", rowCount)]) });

  it.each([false, true])("stops once the run is cancelled, publishing nothing (final table %s)", async (final) => {
    const { db, sqlite } = fixtures.open();
    const controller = new AbortController();
    const reads: string[] = [];
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const cancelling = new Proxy(db, { get: (target, property, receiver) => property !== "prepare"
      ? Reflect.get(target, property, receiver)
      : (sql: string) => {
        if (sql.includes(" AS row_count")) { reads.push(sql); controller.abort(); }
        return target.prepare(final && sql.includes("FROM sqlite_master") ? `${sql} LIMIT 1` : sql);
      } }) as D1Database;
    await expect(refreshD1TableGrowthSnapshot(cancelling, 1_800_000_000, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(reads).toHaveLength(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM cache WHERE key = ?").get(D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY)).toEqual({ n: 0 });
  });

  it("tracks or exempts every migrated table exactly once", async () => {
    const { db, sqlite } = fixtures.open();
    const reads = vi.spyOn(db, "prepare");
    sqlite.exec("INSERT INTO cron_runs(job,started_at,duration_ms,status) VALUES ('a',3,1,'ok'),('b',7,1,'ok')");
    const snapshot = await refreshD1TableGrowthSnapshot(db, 1_800_000_000);
    const [sql] = reads.mock.calls.find(([q]) => q.includes('FROM "cron_runs"'))!;
    expect(sqlite.prepare("EXPLAIN " + sql).all().some(row => row.opcode === "Count")).toBe(true);
    expect(sqlite.prepare(sql).get()).toEqual({ row_count: 2, oldest_timestamp: 3, newest_timestamp: 7 });
    expect(snapshot?.failedTables).toEqual([]);
    expect([...snapshot!.tables.map((row) => row.tableName), ...D1_TABLES_WITHOUT_GROWTH_TRACKING].sort()).toEqual(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
        .map((row) => (row as { name: string }).name).sort());
  });

  it("nulls deltas and excludes growers when the baseline is three days old", async () => {
    const observedAt = 1_800_000_000;
    const previousCheckedAt = observedAt - 3 * DAY_SEC;
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY,
      cachedSnapshot(previousCheckedAt, 1),
      previousCheckedAt,
    );

    const snapshot = await refreshD1TableGrowthSnapshot(db, observedAt);
    const supplyHistory = snapshot?.tables.find((row) => row.tableName === "supply_history");

    expect(supplyHistory?.previousRowCount).toBe(1);
    expect(supplyHistory?.rowCountDelta).toBeNull();
    expect(snapshot?.topGrowers.some((row) => row.tableName === "supply_history")).toBe(false);
  });

  it.each([new Error("measurement failed"), null, undefined, "invalid", "0", -1, 0.5, NaN, Infinity])(
    "isolates a failed or invalid table count in a mixed SQLite census (%s)",
    async (rowCount) => {
      const { db } = fixtures.open();
      const first = async () => {
        if (rowCount instanceof Error) throw rowCount;
        return rowCount === undefined ? null : { row_count: rowCount };
      };
      const invalidDb = new Proxy(db, { get: (target, property, receiver) => property !== "prepare"
        ? Reflect.get(target, property, receiver)
        : (sql: string) => sql.includes('FROM "supply_history"') ? { first } : target.prepare(sql) }) as D1Database;
      const snapshot = await refreshD1TableGrowthSnapshot(invalidDb, 1_800_000_000);
      expect(snapshot).toMatchObject({ checkedAt: 1_800_000_000, failedTables: ["supply_history"] });
      expect(snapshot?.tables.some((row) => row.tableName === "supply_history")).toBe(false);
      expect(snapshot?.tables.find((row) => row.tableName === "cron_runs")?.rowCount).toBe(0);
    },
  );

  it("preserves observed zero, negative deltas and nullable timestamps", async () => {
    const observedAt = 1_800_000_000;
    const { db, sqlite } = fixtures.open();
    const previousCheckedAt = observedAt - DAY_SEC;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      D1_TABLE_GROWTH_SNAPSHOT_CACHE_KEY, cachedSnapshot(previousCheckedAt, 3), previousCheckedAt,
    );
    for (const [tbl, ts] of [["dex_measured_execution_target_cohorts", observedAt - 120], ["dex_measured_execution_quote_cohorts", observedAt - 60]] as const) {
      sqlite.prepare(`INSERT INTO ${tbl} (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at) VALUES ('g', 'usdc-circle', 0, '[]', 2, 1, ?)`).run(ts);
    }
    sqlite.prepare("INSERT INTO dex_measured_execution_targets (generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, captured_at, target_json) VALUES ('g','t','usdc-circle','p','uni','ethereum','pool',?,'{}')").run(observedAt);
    sqlite.prepare("INSERT INTO dex_measured_execution_quotes (generation_id, target_generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, status, quoted_at) VALUES ('g','g','t','usdc-circle','p','uni','ethereum','pool','measured',?)").run(observedAt);
    sqlite.exec("CREATE TABLE dex_unknown_retained (value INTEGER); INSERT INTO dex_unknown_retained VALUES (1)");
    const snapshot = await refreshD1TableGrowthSnapshot(db, observedAt);
    expect(snapshot?.tables.find((row) => row.tableName === "supply_history")).toMatchObject({
      rowCount: 0, previousRowCount: 3, rowCountDelta: -3, oldestTimestamp: null, newestTimestamp: null,
    });
    for (const [tableName, ts] of [["dex_measured_execution_target_cohorts", observedAt - 120], ["dex_measured_execution_quote_cohorts", observedAt - 60]] as const) {
      expect(snapshot?.tables.find((row) => row.tableName === tableName)).toMatchObject({ rowCount: 1, oldestTimestamp: ts, newestTimestamp: ts });
    }
    for (const tableName of ["dex_measured_execution_quotes", "dex_measured_execution_targets"]) {
      expect(snapshot?.tables.some((row) => row.tableName === tableName)).toBe(false);
    }
    expect(snapshot?.tables.find((row) => row.tableName === "dex_unknown_retained")).toMatchObject({ rowCount: 1, oldestTimestamp: null, newestTimestamp: null });
    expect(snapshot?.failedTables).toEqual([]);
    expect(snapshot?.topGrowers).toEqual([]);
  });
});

describe("refreshD1CapacityMonitoring", () => {
  const fixtures = setupSqliteFixtures(afterEach);

  it("reuses the fresh capacity assessment without another HTTP request", async () => {
    const fetch = mockFetch([mockSuccessfulDatabaseInfo({ file_size: 4_000_000_000 })]);
    const { db } = fixtures.open();
    await expect(refreshD1CapacityMonitoring(db, CONFIG, NOW)).resolves.toMatchObject({
      assessment: { observedAt: NOW, databaseSizeBytes: 4_000_000_000, utilizationPercent: 40 },
      error: null,
    });
    await expect(refreshD1CapacityMonitoring(db, CONFIG, NOW + 1)).resolves.toMatchObject({ assessment: { observedAt: NOW }, error: null });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns capacity-observation failure telemetry without alert reporting", async () => {
    mockFetch([{
      match: "/d1/database/db-123",
      body: { success: false, errors: [{ message: "control plane unavailable" }] },
    }]);
    const { db } = fixtures.open();
    await expect(refreshD1CapacityMonitoring(db, CONFIG, NOW)).resolves.toEqual({
      assessment: null,
      error: "control plane unavailable",
    });
  });
});
