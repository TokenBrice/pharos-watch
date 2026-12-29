import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { recordLogDecodeFailure } from "../log-decode-quarantine";

const fixtures = createLatestSchemaFixtureTracker();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fixtures.closeAll();
});

describe("recordLogDecodeFailure", () => {
  it("preserves a concurrent quarantine receipt when an ambiguous attempt-2 retry replays", async () => {
    vi.useFakeTimers();
    const { sqlite } = fixtures.open();
    const key = "mint-burn:decode-quarantine:test:1";
    const baseDb = createSqliteD1(sqlite);

    const first = await recordLogDecodeFailure(baseDb, key, { logIndex: "0x1" }, 100, {
      updatedAt: 1000,
      reason: (q) => (q ? "quarantined" : "retry"),
    });
    expect(first).toEqual({ attempts: 1, quarantined: false, disposition: "decode-retry" });

    // Simulate Writer 1's attempt-2 CAS UPDATE committing in D1 before an ambiguous
    // overload response, while overlapping Writer 2 advances the row to attempt-3
    // quarantined before Writer 1's overload retry executes.
    let writer1Intercepted = false;
    const overlappingDb: D1Database = {
      ...baseDb,
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        if (!sql.includes("UPDATE cache SET value")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const run = bound.run.bind(bound);
            return {
              ...bound,
              async run() {
                const res = await run();
                if (!writer1Intercepted && Number(res.meta?.changes ?? 0) === 1) {
                  writer1Intercepted = true;
                  const third = await recordLogDecodeFailure(baseDb, key, { logIndex: "0x1" }, 300, {
                    updatedAt: 1002,
                    reason: (q) => (q ? "quarantined" : "retry"),
                  });
                  expect(third).toEqual({ attempts: 3, quarantined: true, disposition: "decode-retry-exhausted" });
                  throw new Error("D1 DB is overloaded");
                }
                return res;
              },
            };
          },
        } as D1PreparedStatement;
      },
    } as D1Database;

    const pending = recordLogDecodeFailure(overlappingDb, key, { logIndex: "0x1" }, 200, {
      updatedAt: 1001,
      reason: (q) => (q ? "quarantined" : "retry"),
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ attempts: 3, quarantined: true, disposition: "decode-retry-exhausted" });
    const stored = JSON.parse(
      String((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key) as { value: string }).value),
    ) as { attempts: number; quarantined: boolean; disposition: string };
    expect(stored).toMatchObject({ attempts: 3, quarantined: true, disposition: "decode-retry-exhausted" });
  });

  it("handles concurrent first-observation inserts via INSERT OR IGNORE and recomputes on conflict", async () => {
    const { sqlite } = fixtures.open();
    const key = "blacklist:decode-quarantine:test:2";
    const baseDb = createSqliteD1(sqlite);

    let insertedConcurrent = false;
    const racingDb: D1Database = {
      ...baseDb,
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        if (!sql.includes("INSERT OR IGNORE INTO cache")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const run = bound.run.bind(bound);
            return {
              ...bound,
              async run() {
                if (!insertedConcurrent) {
                  insertedConcurrent = true;
                  await recordLogDecodeFailure(baseDb, key, { logIndex: "0x2" }, 10, {
                    updatedAt: 1000,
                    reason: (q) => (q ? "quarantined" : "retry"),
                  });
                }
                return run();
              },
            };
          },
        } as D1PreparedStatement;
      },
    } as D1Database;

    const result = await recordLogDecodeFailure(racingDb, key, { logIndex: "0x2" }, 20, {
      updatedAt: 1001,
      reason: (q) => (q ? "quarantined" : "retry"),
    });
    expect(result).toEqual({ attempts: 2, quarantined: false, disposition: "decode-retry" });
    const stored = JSON.parse(
      String((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key) as { value: string }).value),
    ) as { attempts: number; observation: number };
    expect(stored).toMatchObject({ attempts: 2, observation: 20 });
  });

  it("does not double-count a lost first-insert response after a second observation updates the row", async () => {
    vi.useFakeTimers();
    const { sqlite } = fixtures.open();
    const key = "mint-burn:decode-quarantine:test:3";
    const baseDb = createSqliteD1(sqlite);

    // Writer A commits attempt 1 (observation 100) via INSERT OR IGNORE, then
    // loses its response while Writer B writes attempt 2 (observation 200).
    let writerAIntercepted = false;
    const lostFirstInsertDb: D1Database = {
      ...baseDb,
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        if (!sql.includes("INSERT OR IGNORE INTO cache")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const run = bound.run.bind(bound);
            return {
              ...bound,
              async run() {
                const res = await run();
                if (!writerAIntercepted && Number(res.meta?.changes ?? 0) === 1) {
                  writerAIntercepted = true;
                  const second = await recordLogDecodeFailure(baseDb, key, { logIndex: "0x3" }, 200, {
                    updatedAt: 1001,
                    reason: (q) => (q ? "quarantined" : "retry"),
                  });
                  expect(second).toEqual({ attempts: 2, quarantined: false, disposition: "decode-retry" });
                  throw new Error("D1 DB is overloaded");
                }
                return res;
              },
            };
          },
        } as D1PreparedStatement;
      },
    } as D1Database;

    const pendingA = recordLogDecodeFailure(lostFirstInsertDb, key, { logIndex: "0x3" }, 100, {
      updatedAt: 1000,
      reason: (q) => (q ? "quarantined" : "retry"),
    });
    await vi.runAllTimersAsync();
    const resultA = await pendingA;

    // Only two distinct scans (100, 200) have occurred — must NOT quarantine prematurely.
    expect(resultA).toEqual({ attempts: 2, quarantined: false, disposition: "decode-retry" });
    const afterAB = JSON.parse(
      String((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key) as { value: string }).value),
    ) as { attempts: number; quarantined: boolean; observations: number[] };
    expect(afterAB).toMatchObject({ attempts: 2, quarantined: false, observations: [100, 200] });

    // A third distinct observation (300) reaches the quarantine limit.
    const resultC = await recordLogDecodeFailure(baseDb, key, { logIndex: "0x3" }, 300, {
      updatedAt: 1002,
      reason: (q) => (q ? "quarantined" : "retry"),
    });
    expect(resultC).toEqual({ attempts: 3, quarantined: true, disposition: "decode-retry-exhausted" });
  });
});
