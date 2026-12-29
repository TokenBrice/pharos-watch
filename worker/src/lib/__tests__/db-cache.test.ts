import { afterEach, describe, expect, expectTypeOf, it, vi, beforeEach } from "vitest";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import {
  boundedJson,
  claimCacheWindow,
  getCache,
  getCacheJson,
  type CacheJsonRead,
  type GetCacheJsonSchema,
  getCaches,
  parseObjectMetadata,
  prepareCacheUpsert,
  readCacheWithPolicy,
  reportCacheRowSize,
  setCacheIfAbsent,
  setCacheIfNewer,
  setCachesAt,
  shouldSkipFreshCache,
  type CachePolicy,
  setCache,
  writeFreshnessSentinel,
} from "../db-cache";
import { getPriceCache, savePriceCache } from "../price-cache";
import {
  batchExecute,
  buildPaginatedQuery,
  chunkArray,
  executeAtomicBatch,
  keyPrefixRange,
  prepareMultiRowInsertStatements,
} from "../db";
import { getFirstSeenDates } from "../supply-history-db";
import { normalizeBlacklistSyncStateKey } from "../blacklist-cache-keys";
import { D1_RESOURCE_WINDOW_MS, runWithOverloadRetry } from "../d1-overload-retry";
import { createLazyStablecoinsCacheLoader } from "../stablecoins-cache";

const fixtures = setupSqliteFixtures(afterEach);

interface FullPriceCacheRow {
  asset_id: string;
  price: number;
  updated_at: number;
  source: string | null;
  confidence: "high" | "single-source" | "low" | "fallback" | null;
  observed_at: number | null;
  observed_at_mode: "upstream" | "local_fetch" | "unknown" | null;
  synced_at: number | null;
  agree_sources_json: string | null;
  consensus_sources_json: string | null;
}

const USDC_FULL_ROW: FullPriceCacheRow = {
  asset_id: "usdc-circle", price: 0.9998, updated_at: 1800000000, source: "coingecko", confidence: "high",
  observed_at: 1799999900, observed_at_mode: "upstream", synced_at: 1800000010,
  agree_sources_json: JSON.stringify(["coingecko", "defillama"]), consensus_sources_json: JSON.stringify(["coingecko"]),
};

describe("setCacheIfAbsent", () => {
  it("preserves the first value and timestamp on a key conflict", async () => {
    const { sqlite, db } = fixtures.open();

    expect(await setCacheIfAbsent(db, "write-once", "first", 100)).toBe(true);
    expect(await setCacheIfAbsent(db, "write-once", "second", 200)).toBe(false);
    expect(sqlite.prepare(
      "SELECT value, updated_at FROM cache WHERE key = 'write-once'",
    ).get()).toEqual({ value: "first", updated_at: 100 });
  });
});

describe("claimCacheWindow", () => {
  it("grants one concurrent claim per window and rejects pre-window timestamps", async () => {
    const { sqlite, db } = fixtures.open();
    const claim = (value: string, updatedAt: number) => claimCacheWindow(db, "claim", value, { updatedAt, windowStartSec: 3_600 });
    expect(await Promise.all([claim("a", 3_700), claim("b", 3_701)])).toEqual([true, false]);
    expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = 'claim'").get()).toEqual({ value: "a", updated_at: 3_700 });
    await expect(claim("c", 3_599)).rejects.toThrow(RangeError);
    expect(await claimCacheWindow(db, "claim", "d", { updatedAt: 7_200, windowStartSec: 7_200 })).toBe(true);
  });
});

describe("reportCacheRowSize", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ["a", 1_799_999, null], ["a", 1_800_000, "warn"], ["é", 900_000, "warn"], ["a", 2_000_000, "error"],
  ] as const)("logs %s x %i at %s", (char, count, level) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    reportCacheRowSize("k", char.repeat(count));
    expect([warn.mock.calls.length, error.mock.calls.length]).toEqual([+(level === "warn"), +(level === "error")]);
    if (level) expect(JSON.parse(String((level === "warn" ? warn : error).mock.calls[0]![0])))
      .toMatchObject({ event: "cache_row_size_near_limit", metadata: { key: "k", bytes: count * (char === "a" ? 1 : 2) } });
  });

  it("bounds key prefixes as half-open ranges", () => {
    expect(keyPrefixRange("detail:")).toEqual(["detail:", "detail;"]);
    for (const prefix of ["", "a\uffff"]) expect(() => keyPrefixRange(prefix)).toThrow(RangeError);
  });
});

describe("cache conflict updates", () => {
  it("overwrites every value and clock unconditionally without replacing an existing key", async () => {
    const { sqlite, db } = fixtures.open();
    await prepareCacheUpsert(db, { key: "current", value: "initial", updatedAt: 200 }).run();
    sqlite.prepare("INSERT INTO cache VALUES ('rowid-anchor', '{}', 1)").run();
    const original = sqlite.prepare("SELECT rowid FROM cache WHERE key = 'current'").get();
    for (const [value, updatedAt] of [["older", 100], ["equal", 100], ["equal", 300]] as const) {
      await prepareCacheUpsert(db, { key: "current", value, updatedAt }).run();
      expect(await getCache(db, "current")).toEqual({ value, updatedAt });
      expect(sqlite.prepare("SELECT rowid FROM cache WHERE key = 'current'").get()).toEqual(original);
    }
  });

  it("retains inclusive if-newer admission and advances unchanged-payload freshness", async () => {
    const { db } = fixtures.open();
    expect(await setCacheIfNewer(db, "current", "initial", 200))
      .toEqual({ written: true, skippedBecauseNewer: false });
    expect(await setCacheIfNewer(db, "current", "older", 199))
      .toEqual({ written: false, skippedBecauseNewer: true });
    expect(await getCache(db, "current")).toEqual({ value: "initial", updatedAt: 200 });
    expect(await setCacheIfNewer(db, "current", "equal", 200))
      .toEqual({ written: true, skippedBecauseNewer: false });
    expect(await getCache(db, "current")).toEqual({ value: "equal", updatedAt: 200 });
    expect(await setCacheIfNewer(db, "current", "equal", 201))
      .toEqual({ written: true, skippedBecauseNewer: false });
    expect(await getCache(db, "current")).toEqual({ value: "equal", updatedAt: 201 });
  });

  it("rolls back earlier current-row updates when a later batched update fails", async () => {
    const { sqlite, db } = fixtures.open();
    await setCachesAt(db, [{ key: "first", value: "old" }, { key: "second", value: "old" }], 200);
    sqlite.exec(`CREATE TRIGGER reject_second_cache_update BEFORE UPDATE ON cache
      WHEN NEW.key = 'second' BEGIN SELECT RAISE(ABORT, 'cache update rejected'); END`);
    await expect(setCachesAt(db, [
      { key: "first", value: "new" }, { key: "second", value: "new" },
    ], 100)).rejects.toThrow("cache update rejected");
    expect(await getCache(db, "first")).toEqual({ value: "old", updatedAt: 200 });
    expect(await getCache(db, "second")).toEqual({ value: "old", updatedAt: 200 });
  });

  it("does not start a default-mode batch after cancellation", async () => {
    const { db } = fixtures.open();
    const prepare = vi.spyOn(db, "prepare");
    const controller = new AbortController();
    controller.abort(new Error("cache publication aborted"));
    await expect(setCachesAt(db, [{ key: "current", value: "new" }], 100, { signal: controller.signal }))
      .rejects.toThrow("cache publication aborted");
    expect(prepare).not.toHaveBeenCalled();
  });
});

function makeDb(options: {
  fullRows?: FullPriceCacheRow[];
  fullError?: Error;
}) {
  const queries: string[] = [];

  const db = makeNoopD1({
    prepare: (sql: string) => {
      queries.push(sql);
      return {
        all: async <T>() => {
          const isFullPriceCacheQuery = sql.includes("source, confidence, observed_at");
          if (isFullPriceCacheQuery) {
            if (options.fullError) throw options.fullError;
            return { results: (options.fullRows ?? []) as T[], success: true, meta: {} };
          }
          return { results: [] as T[], success: true, meta: {} };
        },
      };
    },
  });

  return { db, queries };
}

describe("getPriceCache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns metadata from the full-schema query", async () => {
    const { db, queries } = makeDb({
      fullRows: [
        USDC_FULL_ROW,
      ],
    });

    const cache = await getPriceCache(db);

    expect(cache.get("usdc-circle")).toEqual({
      price: 0.9998,
      updatedAt: 1800000000,
      source: "coingecko",
      confidence: "high",
      observedAt: 1799999900,
      observedAtMode: "upstream",
      syncedAt: 1800000010,
      hasExplicitClocks: true,
      agreeSources: ["coingecko", "defillama"],
      consensusSources: ["coingecko"],
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("source, confidence, observed_at");
  });

  it("retains an explicitly unknown quote clock and falls back only for legacy rows", async () => {
    for (const [observedAt, syncedAt] of [[null, null], [null, 1800000010], [1799999900, null]] as const) {
      const { db } = makeDb({ fullRows: [{
        asset_id: "usdc-circle", price: 0.9998, updated_at: 1800000000,
        source: "coingecko", confidence: "high", observed_at: observedAt,
        observed_at_mode: "upstream", synced_at: syncedAt,
        agree_sources_json: "[]", consensus_sources_json: "[]",
      }] });
      expect((await getPriceCache(db)).get("usdc-circle")).toMatchObject({
        observedAt: syncedAt == null ? observedAt ?? 1800000000 : observedAt,
        syncedAt: syncedAt ?? 1800000000,
        hasExplicitClocks: false,
      });
    }
  });

  it("keeps malformed source JSON unknown instead of empty", async () => {
    const { db } = makeDb({
      fullRows: [
        { ...USDC_FULL_ROW, agree_sources_json: "{bad-json", consensus_sources_json: JSON.stringify({ not: "array" }) },
      ],
    });

    const cache = await getPriceCache(db);

    expect(cache.get("usdc-circle")?.agreeSources).toBeUndefined();
    expect(cache.get("usdc-circle")?.consensusSources).toBeUndefined();
  });

  it("propagates missing metadata-column errors without fallback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, queries } = makeDb({
      fullError: new Error("D1_ERROR: no such column: agree_sources_json"),
    });

    await expect(getPriceCache(db)).rejects.toThrow("no such column: agree_sources_json");

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("source, confidence, observed_at");
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: "price_cache_full_column_query_failed",
      errorMessage: "D1_ERROR: no such column: agree_sources_json",
    });
  });

});

describe("readCacheWithPolicy", () => {
  const policy: CachePolicy<{ count: number }> = {
    key: "policy-test", storage: "d1-kv", schemaId: "count:v1", ttlSec: 30,
    stale: "reject", invalid: "retain",
    decode: JSON.parse, encode: JSON.stringify,
  };

  it.each([30, null])("keeps timestamp admission independent of TTL %s", async (ttlSec) => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    insert.run(policy.key, '{"count":4}', 160);
    expect(await readCacheWithPolicy(db, { ...policy, ttlSec }, 100)).toMatchObject({ state: "fresh", usable: true });
    insert.run(policy.key, '{"count":4}', 161);
    expect(await readCacheWithPolicy(db, { ...policy, ttlSec, stale: "accept" }, 100)).toMatchObject({
      state: "invalid", value: null, usable: false, reason: "future-timestamp",
    });
    insert.run(policy.key, '{"count":4}', 1);
    expect(await readCacheWithPolicy(db, { ...policy, ttlSec }, 100)).toMatchObject({
      state: ttlSec == null ? "fresh" : "stale", usable: ttlSec == null,
    });
  });

  it("applies invalid deletion to an invalid clock", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(policy.key, '{"count":4}', 161);
    expect(await readCacheWithPolicy(db, { ...policy, invalid: "delete" }, 100)).toMatchObject({
      state: "invalid", reason: "future-timestamp",
    });
    expect(await getCache(db, policy.key)).toBeNull();
  });

  it("accepts the exact TTL and applies stale accept versus reject one second later", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(policy.key, '{"count":4}', 100);
    expect(await readCacheWithPolicy(db, policy, 130))
      .toEqual({ state: "fresh", value: { count: 4 }, updatedAt: 100, usable: true });
    expect(await readCacheWithPolicy(db, policy, 131))
      .toEqual({ state: "stale", value: { count: 4 }, updatedAt: 100, usable: false });
    expect(await readCacheWithPolicy(db, { ...policy, stale: "accept" }, 131))
      .toEqual({ state: "stale", value: { count: 4 }, updatedAt: 100, usable: true });
  });

  it.each(["throw", "null"] as const)("applies retain versus delete when decoding returns %s", async (mode) => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(policy.key, "invalid", 100);
    const decode = () => {
      if (mode === "throw") throw new Error("invalid payload");
      return null;
    };
    for (const invalid of ["retain", "delete"] as const) {
      expect(await readCacheWithPolicy(db, { ...policy, decode, invalid }, 101))
        .toEqual({ state: "invalid", value: null, updatedAt: 100, usable: false });
      expect(await getCache(db, policy.key)).toEqual(invalid === "retain"
        ? { value: "invalid", updatedAt: 100 } : null);
    }
  });

  it("returns missing without decoding an absent key", async () => {
    const { db } = fixtures.open();
    const decode = vi.fn(() => { throw new Error("absent"); });
    expect(await readCacheWithPolicy(db, { ...policy, decode }, 100))
      .toEqual({ state: "missing", value: null, updatedAt: null, usable: false });
    expect(decode).not.toHaveBeenCalled();
  });

});

describe("shouldSkipFreshCache", () => {
  const NOW_SEC = 1_700_000_000;

  it("rejects a future-dated clock instead of treating it as fresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
    try {
      const { sqlite, db } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("usds-status", "{}", NOW_SEC + 86_400);
      expect(await shouldSkipFreshCache(db, "usds-status", 6 * 3600)).toBe(false);
      // The if-newer producer write would keep rejecting a poisoned clock, so
      // the rejected row is dropped rather than left to absorb the refresh.
      expect(await getCache(db, "usds-status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the configured budget for an admitted clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
    try {
      const { sqlite, db } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("usds-status", "{}", NOW_SEC - 6 * 3600 + 1);
      expect(await shouldSkipFreshCache(db, "usds-status", 6 * 3600)).toBe(true);
      sqlite.prepare("UPDATE cache SET updated_at = ? WHERE key = ?")
        .run(NOW_SEC - 6 * 3600, "usds-status");
      expect(await shouldSkipFreshCache(db, "usds-status", 6 * 3600)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("savePriceCache", () => {
  it("bounds cache freshness timestamps to the local sync time", async () => {
    const statements: Array<{ sql: string; bindings: unknown[] }> = [];
    const db = makeNoopD1({
      prepare: (sql: string) => ({
        bind: (...bindings: unknown[]) => {
          statements.push({ sql, bindings });
          return { sql, bindings };
        },
      }),
      batch: async () => [{ success: true, meta: { changes: 1 }, results: [] }],
    });

    await savePriceCache(db, [{
      id: "future-priced-asset",
      price: 1,
      source: "coingecko",
      confidence: "single-source",
      observedAt: 1_800_003_700,
      observedAtMode: "upstream",
      syncedAt: 1_800_000_100,
    }]);

    expect(statements[0].bindings[2]).toBe(1_800_000_100);
    expect(statements[0].bindings[5]).toBe(1_800_003_700);
  });

  it("uses synced_at as the monotonic conflict guard while preserving observed_at as updated_at", async () => {
    const { db } = fixtures.open();

    await savePriceCache(db, [{
      id: "usdc-circle",
      price: 0.9999,
      source: "coingecko+pyth",
      confidence: "high",
      observedAt: 1800000000,
      observedAtMode: "upstream",
      syncedAt: 1800000100,
      agreeSources: ["coingecko", "pyth"],
      consensusSources: ["coingecko", "pyth"],
    }]);

    const expected = {
      price: 0.9999, updatedAt: 1800000000, source: "coingecko+pyth", confidence: "high",
      observedAt: 1800000000, observedAtMode: "upstream", syncedAt: 1800000100,
      hasExplicitClocks: true,
      agreeSources: ["coingecko", "pyth"], consensusSources: ["coingecko", "pyth"],
    };
    await savePriceCache(db, [{
      id: "usdc-circle", price: 0.8, source: "older", observedAt: 1800000050, syncedAt: 1800000099,
    }]);
    expect((await getPriceCache(db)).get("usdc-circle")).toEqual(expected);
    await savePriceCache(db, [{
      id: "usdc-circle", price: 1.01, source: "equal", observedAt: 1799999999, syncedAt: 1800000100,
    }]);
    expect((await getPriceCache(db)).get("usdc-circle")).toEqual({
      price: 1.01, updatedAt: 1799999999, source: "equal", confidence: null,
      observedAt: 1799999999, observedAtMode: null, syncedAt: 1800000100,
      hasExplicitClocks: true,
      agreeSources: [], consensusSources: [],
    });
  });
});

type CacheRow = { value: string; updated_at: number };

function makeUtilityDb(opts?: {
  cache?: Map<string, CacheRow>;
  lastBlocks?: Map<string, number>;
  priceRows?: Array<{ asset_id: string; price: number; updated_at: number }>;
  firstSeenRows?: Array<{ stablecoin_id: string; first_seen: number }>;
  transientFailures?: Record<string, number>;
}) {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const batchCalls: D1PreparedStatement[][] = [];
  const executedQueries: string[] = [];
  const transientFailures = new Map(Object.entries(opts?.transientFailures ?? {}));

  const maybeThrowTransientFailure = (sql: string) => {
    for (const [pattern, remaining] of transientFailures) {
      if (remaining <= 0 || !sql.includes(pattern)) continue;
      transientFailures.set(pattern, remaining - 1);
      throw new Error("D1 DB is overloaded");
    }
  };

  const db = makeNoopD1({
    prepare: (sql: string) => {
      const runForSql = async () => {
        executedQueries.push(sql);
        maybeThrowTransientFailure(sql);
        return { success: true, meta: { changes: 1 } };
      };

      const firstForSql = async <T>(args: unknown[]) => {
        executedQueries.push(sql);
        maybeThrowTransientFailure(sql);
        if (sql.includes("SELECT value, updated_at FROM cache")) {
          const key = String(args[0] ?? "");
          return (opts?.cache?.get(key) ?? null) as T | null;
        }
        if (sql.includes("SELECT last_block FROM blacklist_sync_state")) {
          const key = String(args[0] ?? "");
          const last = opts?.lastBlocks?.get(key);
          return (last == null ? null : { last_block: last }) as T | null;
        }
        return null as T | null;
      };

      const allForSql = async <T>(args: unknown[]) => {
        executedQueries.push(sql);
        maybeThrowTransientFailure(sql);
        if (sql.includes("FROM blacklist_sync_state") && sql.includes("IN (")) {
          const rows = (args as string[])
            .map((key) => {
              const last = opts?.lastBlocks?.get(key);
              return last == null ? null : ({ config_key: key, last_block: last } as T);
            })
            .filter((row): row is T => row != null);
          return { results: rows, success: true, meta: {} };
        }
        if (sql.includes("source, confidence, observed_at")) {
          return {
            results: (opts?.priceRows ?? []).map((r) => ({
              ...r,
              source: null,
              confidence: null,
              observed_at: null,
              observed_at_mode: null,
              synced_at: null,
              agree_sources_json: null,
              consensus_sources_json: null,
            })) as T[],
            success: true,
            meta: {},
          };
        }
        if (sql.includes("SELECT asset_id, price, updated_at FROM price_cache")) {
          return { results: (opts?.priceRows ?? []) as T[], success: true, meta: {} };
        }
        if (sql.includes("SELECT stablecoin_id, MIN(snapshot_date) as first_seen FROM supply_history")) {
          return { results: (opts?.firstSeenRows ?? []) as T[], success: true, meta: {} };
        }
        return { results: [] as T[], success: true, meta: {} };
      };

      return {
        bind: (...args: unknown[]) => {
          calls.push({ sql, args });
          return {
            run: runForSql,
            first: () => firstForSql(args),
            all: () => allForSql(args),
          };
        },
        run: runForSql,
        first: () => firstForSql([]),
        all: () => allForSql([]),
      };
    },
    batch: async (stmts: D1PreparedStatement[]) => {
      batchCalls.push(stmts);
      return [];
    },
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  });

  return { db, calls, batchCalls, executedQueries };
}

describe("db utility helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-03T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("chunks batch execution by configured chunk size", async () => {
    const { db, batchCalls } = makeUtilityDb();
    const stmts = Array.from({ length: 5 }, () => ({}) as D1PreparedStatement);

    await batchExecute(db, stmts, 2);

    expect(batchCalls).toHaveLength(3);
    expect(batchCalls.map((chunk) => chunk.length)).toEqual([2, 2, 1]);
  });

  it("executes a bounded atomic batch in one D1 transaction", async () => {
    const { db, batchCalls } = makeUtilityDb();
    const stmts = Array.from({ length: 100 }, () => ({}) as D1PreparedStatement);

    await executeAtomicBatch(db, stmts);

    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toHaveLength(100);
    await expect(executeAtomicBatch(db, [...stmts, {} as D1PreparedStatement])).rejects.toThrow(
      "at most 100 statements",
    );
  });

  it("retries an overloaded atomic batch and preserves per-statement results for CAS callers", async () => {
    const results = [
      { success: true, results: [{ total: 2 }], meta: { changes: 0 } },
      { success: true, results: [], meta: { changes: 1 } },
    ] as D1Result[];
    const batch = vi.fn()
      .mockRejectedValueOnce(new Error("D1 DB is overloaded"))
      .mockResolvedValueOnce(results);
    const db = makeNoopD1({ batch });
    const statements = [{}, {}] as D1PreparedStatement[];

    const pending = executeAtomicBatch(db, statements, { returnResults: true });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toBe(results);
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch).toHaveBeenNthCalledWith(1, statements);
    expect(batch).toHaveBeenNthCalledWith(2, statements);
  });

  it("passes resource-window opt-in through atomic batches and cache operations", async () => {
    const retry = { waitOutResourceWindow: true };
    const error = Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
    const call = vi.fn();
    const db = makeNoopD1({ batch: call, prepare: () => ({ bind: () => ({ first: call, all: call, run: call }) }) });
    for (const run of [
      () => executeAtomicBatch(db, [{} as D1PreparedStatement], retry),
      () => getCache(db, "k", undefined, "v", retry),
      () => getCaches(db, ["k"], undefined, retry),
      () => setCache(db, "k", "v", undefined, retry),
      () => setCacheIfNewer(db, "k", "v", 1, undefined, retry),
    ]) {
      call.mockReset().mockRejectedValueOnce(error).mockResolvedValueOnce(Object.assign([], { meta: { changes: 1 } }));
      const pending = run();
      await vi.advanceTimersByTimeAsync(D1_RESOURCE_WINDOW_MS - 1);
      expect(call).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      await pending;
    }
  });

  it("waits out one spent D1 resource window or long-running import only when the caller opts in", async () => {
    for (const err of [
      new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window"),
      new Error("D1_ERROR: Currently processing a long-running import."),
    ]) {
      for (const optIn of [true, false]) {
        const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce("ok");
        const pending = runWithOverloadRetry(fn, 3, undefined, { waitOutResourceWindow: optIn });
        await vi.advanceTimersByTimeAsync(D1_RESOURCE_WINDOW_MS - 1);
        expect(fn).toHaveBeenCalledTimes(optIn ? 1 : 2);
        await vi.advanceTimersByTimeAsync(1_001);
        await expect(pending).resolves.toBe("ok");
      }
    }
  });

  it("packs multi-row inserts under the D1 bind limit", () => {
    const { db, calls } = makeUtilityDb();
    const rows = Array.from({ length: 26 }, (_, index) => [
      `coin-${index}`,
      1_700_000_000,
      index,
      1,
    ] as const);

    const statements = prepareMultiRowInsertStatements(
      db,
      "INSERT OR REPLACE INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price)",
      rows,
    );

    expect(statements).toHaveLength(2);
    expect(calls.map((call) => call.args.length)).toEqual([100, 4]);
  });

  it("does not start batch execution when the abort signal is already aborted", async () => {
    const { db, batchCalls } = makeUtilityDb();
    const stmts = Array.from({ length: 2 }, () => ({}) as D1PreparedStatement);
    const controller = new AbortController();
    controller.abort(new Error("batch aborted"));

    await expect(batchExecute(db, stmts, { chunkSize: 1, signal: controller.signal })).rejects.toThrow(
      "batch aborted",
    );
    expect(batchCalls).toHaveLength(0);
  });

  it("stops batch execution between chunks when the abort signal fires", async () => {
    const controller = new AbortController();
    const batchCalls: D1PreparedStatement[][] = [];
    const db = makeNoopD1({
      prepare: () => {
        throw new Error("prepare unused");
      },
      batch: async (stmts: D1PreparedStatement[]) => {
        batchCalls.push(stmts);
        controller.abort(new Error("batch stopped"));
        return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
      },
      exec: async () => ({ count: 0, duration: 0 }),
      dump: async () => new ArrayBuffer(0),
    });
    const stmts = Array.from({ length: 3 }, () => ({}) as D1PreparedStatement);

    await expect(batchExecute(db, stmts, { chunkSize: 1, signal: controller.signal })).rejects.toThrow(
      "batch stopped",
    );
    expect(batchCalls).toHaveLength(1);
  });

  it("uses the shared chunkArray implementation while preserving the D1 default", () => {
    expect(chunkArray([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
    expect(chunkArray(Array.from({ length: 91 }, (_, index) => index)).map((chunk) => chunk.length)).toEqual([90, 1]);
    expect(() => chunkArray([1, 2, 3], 1.5)).toThrow(/positive integer chunkSize/);
  });

  it("builds paginated query with where + limit + offset", () => {
    const query = buildPaginatedQuery({
      conditions: ["stablecoin_id = ?", "event_type = ?"],
      limit: 50,
      offset: 100,
    });

    expect(query.where).toBe(" WHERE stablecoin_id = ? AND event_type = ?");
    expect(query.limitClause).toBe(" LIMIT ?");
    expect(query.offsetClause).toBe(" OFFSET ?");
    expect(query.paginationBindings).toEqual([50, 100]);
  });

  it("uses LIMIT -1 when only offset is provided", () => {
    const query = buildPaginatedQuery({ conditions: [], limit: 0, offset: 25 });
    expect(query.where).toBe("");
    expect(query.limitClause).toBe(" LIMIT -1");
    expect(query.offsetClause).toBe(" OFFSET ?");
    expect(query.paginationBindings).toEqual([25]);
  });

  it("maps cache row to camelCase and returns null when missing", async () => {
    const withCache = makeUtilityDb({
      cache: new Map([["stablecoins", { value: '{"ok":true}', updated_at: 1700000000 }]]),
    });
    await expect(getCache(withCache.db, "stablecoins")).resolves.toEqual({
      value: '{"ok":true}',
      updatedAt: 1700000000,
    });

    const noCache = makeUtilityDb();
    await expect(getCache(noCache.db, "stablecoins")).resolves.toBeNull();
  });

  it("setCache writes updated_at using current unix seconds", async () => {
    const { db, calls } = makeUtilityDb();
    await setCache(db, "stablecoins", '{"x":1}');

    const write = calls.find((c) => c.sql.includes("INSERT INTO cache"));
    expect(write).toBeDefined();
    expect(write?.args[0]).toBe("stablecoins");
    expect(write?.args[1]).toBe('{"x":1}');
    expect(write?.args[2]).toBe(Math.floor(Date.now() / 1000));
  });

  it.each(["replace", "if-newer"] as const)("retries %s conflict writes without changing their clock", async (mode) => {
    const { db, calls, executedQueries } = makeUtilityDb({ transientFailures: { "INSERT INTO cache": 1 } });
    const updatedAt = Math.floor(Date.now() / 1000);
    const pending = mode === "replace"
      ? setCache(db, "current", "value")
      : setCacheIfNewer(db, "current", "value", updatedAt);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(executedQueries.filter((sql) => sql.includes("INSERT INTO cache"))).toHaveLength(2);
    const writes = calls.filter((call) => call.sql.includes("INSERT INTO cache"));
    expect(writes.map((write) => write.args)).toEqual([
      ["current", "value", updatedAt], ["current", "value", updatedAt],
    ]);
    expect(writes.every((write) => write.sql.includes("ON CONFLICT(key) DO UPDATE"))).toBe(true);
  });

  it("refuses cache publication when the signal is already aborted", async () => {
    const { db, calls } = makeUtilityDb();
    const controller = new AbortController();
    controller.abort(new Error("publication aborted"));

    await expect(setCacheIfNewer(db, "stablecoins", '{"x":1}', 1700000000, controller.signal))
      .rejects.toThrow("publication aborted");
    await expect(writeFreshnessSentinel(db, "dews", 1700000000, "dews:1700000000", controller.signal))
      .rejects.toThrow("publication aborted");

    expect(calls).toEqual([]);
  });

  it("normalizes EVM blacklist cursor keys but preserves Tron keys", () => {
    expect(normalizeBlacklistSyncStateKey("ethereum-0xAbCDEF")).toBe("ethereum-0xabcdef");
    expect(normalizeBlacklistSyncStateKey("tron-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"))
      .toBe("tron-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
  });

  it("returns price cache map and supports empty save fast-path", async () => {
    const { db, batchCalls } = makeUtilityDb({
      priceRows: [
        { asset_id: "usdt-tether", price: 1.01, updated_at: 1700000000 },
        { asset_id: "usdc-circle", price: 0.99, updated_at: 1700000100 },
      ],
    });

    const map = await getPriceCache(db);
    expect(map.get("usdt-tether")).toEqual({
      price: 1.01,
      updatedAt: 1700000000,
      source: null,
      confidence: null,
      observedAt: 1700000000,
      observedAtMode: null,
      syncedAt: 1700000000,
      hasExplicitClocks: false,
      agreeSources: [],
      consensusSources: [],
    });
    expect(map.get("usdc-circle")).toEqual({
      price: 0.99,
      updatedAt: 1700000100,
      source: null,
      confidence: null,
      observedAt: 1700000100,
      observedAtMode: null,
      syncedAt: 1700000100,
      hasExplicitClocks: false,
      agreeSources: [],
      consensusSources: [],
    });

    await savePriceCache(db, []);
    expect(batchCalls).toHaveLength(0);
  });

  it("returns first-seen date map", async () => {
    const { db } = makeUtilityDb({
      firstSeenRows: [
        { stablecoin_id: "usdt-tether", first_seen: 1690000000 },
        { stablecoin_id: "usdc-circle", first_seen: 1680000000 },
      ],
    });

    const firstSeen = await getFirstSeenDates(db);
    expect(firstSeen.get("usdt-tether")).toBe(1690000000);
    expect(firstSeen.get("usdc-circle")).toBe(1680000000);
  });

  it("retries first-seen supply history reads after transient D1 overload", async () => {
    const { db } = makeUtilityDb({
      firstSeenRows: [
        { stablecoin_id: "usdt-tether", first_seen: 1690000000 },
      ],
      transientFailures: {
        "MIN(snapshot_date)": 1,
      },
    });

    const read = getFirstSeenDates(db);
    await vi.advanceTimersByTimeAsync(1_000);
    const firstSeen = await read;

    expect(firstSeen.get("usdt-tether")).toBe(1690000000);
  });

  it("uses a fresh first-seen cache row when available", async () => {
    const { db, executedQueries } = makeUtilityDb({
      cache: new Map([
        [
          "supply-history:first-seen-dates",
          {
            value: JSON.stringify({
              version: 1,
              firstSeenById: {
                "usdt-tether": 1690000000,
                "usdc-circle": 1680000000,
              },
            }),
            updated_at: Math.floor(Date.now() / 1000),
          },
        ],
      ]),
      firstSeenRows: [
        { stablecoin_id: "ignored", first_seen: 1 },
      ],
    });

    const firstSeen = await getFirstSeenDates(db);
    expect([...firstSeen]).toEqual([["usdt-tether", 1690000000], ["usdc-circle", 1680000000]]);
    expect(executedQueries.some((sql) => sql.includes("MIN(snapshot_date)"))).toBe(false);
  });

  it("adds priced observations to a fresh first-seen cache without querying supply history", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { db, calls, executedQueries } = makeUtilityDb({
      cache: new Map([
        [
          "supply-history:first-seen-dates",
          {
            value: JSON.stringify({
              version: 1,
              firstSeenById: {
                "usdt-tether": 1690000000,
              },
            }),
            updated_at: nowSec,
          },
        ],
      ]),
      firstSeenRows: [
        { stablecoin_id: "ignored", first_seen: 1 },
      ],
    });

    const firstSeen = await getFirstSeenDates(db, [
      { id: "new-priced-asset", observedAtSec: 1700000000 },
      { id: "future-priced-asset", observedAtSec: nowSec + 600 },
      { id: "bad-observation", observedAtSec: null },
    ]);

    expect([...firstSeen]).toEqual([
      ["usdt-tether", 1690000000],
      ["new-priced-asset", 1700000000],
      ["future-priced-asset", nowSec],
    ]);
    expect(executedQueries.some((sql) => sql.includes("MIN(snapshot_date)"))).toBe(false);
    expect(calls.some((call) => call.sql.includes("INSERT INTO cache"))).toBe(true);
  });

  it("merges stale cached price anchors with supply-history anchors", async () => {
    const { db } = makeUtilityDb({
      cache: new Map([
        [
          "supply-history:first-seen-dates",
          {
            value: JSON.stringify({
              version: 1,
              firstSeenById: {
                "priced-only": 1700000000,
                "history-asset": 1700000000,
              },
            }),
            updated_at: 1,
          },
        ],
      ]),
      firstSeenRows: [
        { stablecoin_id: "history-asset", first_seen: 1690000000 },
        { stablecoin_id: "history-only", first_seen: 1680000000 },
      ],
    });

    const firstSeen = await getFirstSeenDates(db);
    expect(firstSeen.get("priced-only")).toBe(1700000000);
    expect(firstSeen.get("history-asset")).toBe(1690000000);
    expect(firstSeen.get("history-only")).toBe(1680000000);
  });
});

describe("getCacheJson and merged JSON metadata helpers", () => {
  it("distinguishes missing, invalid JSON, schema mismatch, null rows, and valid JSON rows", async () => {
    const { db, sqlite } = fixtures.open();
    const absent = await getCacheJson(db, "absent");
    expectTypeOf(absent).toEqualTypeOf<CacheJsonRead<unknown>>();
    expect(absent).toEqual({
      status: "missing",
      value: null,
      updatedAt: null,
    });

    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("bad-json", "{broken", 100);
    expect(await getCacheJson(db, "bad-json")).toEqual({
      status: "invalid",
      value: null,
      updatedAt: 100,
      raw: "{broken",
    });

    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("valid", '{"count":4}', 200);
    const schema: GetCacheJsonSchema<{ count: number }> = {
      safeParse: (input: unknown) => (
        input != null && typeof input === "object" && typeof (input as { count?: unknown }).count === "number"
          ? { success: true as const, data: input as { count: number } }
          : { success: false as const }
      ),
    };
    const valid = await getCacheJson(db, "valid", { schema });
    expectTypeOf(valid).toEqualTypeOf<CacheJsonRead<{ count: number }>>();
    expect(valid).toEqual({
      status: "ok",
      value: { count: 4 },
      updatedAt: 200,
    });

    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("wrong-shape", '{"count":"no"}', 300);
    expect(await getCacheJson(db, "wrong-shape", { schema })).toEqual({
      status: "invalid",
      value: null,
      updatedAt: 300,
      raw: '{"count":"no"}',
    });

    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("null-row", "null", 350);
    expect(await getCacheJson(db, "null-row", { schema })).toEqual({
      status: "invalid",
      value: null,
      updatedAt: 350,
      raw: "null",
    });
    expect(await getCacheJson(db, "null-row")).toEqual({
      status: "ok",
      value: null,
      updatedAt: 350,
    });

    expect(parseObjectMetadata('{"a":1}')).toEqual({ a: 1 });
    expect(boundedJson({ ok: true }, 100)).toBe('{"ok":true}');
  });

  it("shares one lenient stablecoins cache D1 read across concurrent assessment consumers", async () => {
    const { db, executedQueries } = makeUtilityDb({
      cache: new Map([["stablecoins", {
        value: JSON.stringify({ peggedAssets: [{ id: "usdc-circle", symbol: "USDC", price: 1 }] }),
        updated_at: 1_700_000_000,
      }]]),
    });
    const loadOnce = createLazyStablecoinsCacheLoader(db);
    const [r1, r2, r3] = await Promise.all([loadOnce(), loadOnce(), loadOnce()]);
    expect(r1).toBe(r2);
    expect(r2).toBe(r3);
    expect(r1.kind).toBe("ok");
    expect(executedQueries.filter((sql) => sql.includes("FROM cache WHERE key = ?"))).toHaveLength(1);
  });
});
