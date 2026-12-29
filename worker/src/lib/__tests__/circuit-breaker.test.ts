import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { filterD1HistoryEntries, matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import type { CircuitRecord } from "../circuit-breaker";
import {
  claimCircuitProbe,
  getCircuitRecord,
  recordFencedOutcomeDecision,
  recordOutcome,
  recordOutcomeDecision,
  settleHalfOpenNeutral,
  recoverBreakerOnNoCandidate,
  getCircuitStates,
  getCircuitRecordsForSources,
  listActiveCircuitSources,
  filterInactiveCircuitStates,
  mapCronStatusToCircuitOutcome,
  resetCircuitBreakerStateForTests,
  shouldAttemptFetch,
} from "../circuit-breaker";
import { admitDlYieldsFetch } from "../dl-yields-policy";
import { CIRCUIT_SOURCE } from "../constants";
import { boundedWindowWait } from "../d1-overload-retry";
import { CIRCUIT_OPEN_THRESHOLD, CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { countPublicImpactOpenCircuits, getCircuitImpactStatus } from "@shared/lib/public-health";

const fixtures = createLatestSchemaFixtureTracker();

function makeRecord(overrides: Partial<CircuitRecord> = {}): CircuitRecord {
  return {
    state: "closed",
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastSuccessAt: null,
    openedAt: null,
    ...overrides,
  };
}

/** Writes a raw circuit cache row for a source; `record` may be a pre-serialized string. */
function seedCircuitRow(sqlite: DatabaseSync, source: string, record: Parameters<typeof makeRecord>[0] | string, updatedAt: number) {
  sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
    `circuit:${source}`, typeof record === "string" ? record : JSON.stringify(makeRecord(record)), updatedAt,
  );
}
const cacheWrite = (db: ReturnType<typeof mockDbWithCircuit>) =>
  db.getHistory().find((entry) => entry.sql.includes("INSERT INTO cache"));

function mockDbWithCircuit(source: string, record: CircuitRecord | null) {
  const cacheRows = record
    ? [{ key: `circuit:${source}`, value: JSON.stringify(record), updated_at: 100 }]
    : [];
  return mockD1([{ match: "cache", rows: cacheRows }]);
}

function countCircuitRecordReads(
  db: { getHistory: () => Array<{ sql: string; binds: unknown[] }> },
  source: string,
): number {
  return filterD1HistoryEntries(db, "SELECT value, updated_at FROM cache WHERE key = ?", [0, `circuit:${source}`]).length;
}

function circuitCacheKeysTouched(db: { getHistory: () => Array<{ sql: string; binds: unknown[] }> }): string[] {
  return db
    .getHistory()
    .filter((entry) =>
      (
        entry.sql.includes("FROM cache WHERE key = ?") ||
        entry.sql.includes("INSERT INTO cache") ||
        entry.sql.includes("DELETE FROM cache WHERE key = ?")
      ) &&
      typeof entry.binds[0] === "string"
    )
    .map((entry) => String(entry.binds[0]));
}

describe("circuit-breaker", () => {
  it.each([true, false])("preserves the cutoff across overlapping handles and a late success=%s", async (success) => {
    const { sqlite, db } = fixtures.open();
    const other = createSqliteD1(sqlite);
    const source = CIRCUIT_SOURCE.DL_YIELDS;
    await recordOutcome(db, source, true);
    expect(await Promise.all([shouldAttemptFetch(db, source), shouldAttemptFetch(other, source)])).toEqual([true, true]);
    const now = Math.floor(Date.now() / 1000);
    await recordOutcome(db, source, false, { openImmediately: true, cooldownSec: 86_400 });
    await recordOutcome(other, source, success);
    expect(await getCircuitRecord(createSqliteD1(sqlite), source)).toMatchObject({ state: "open", probeAfter: now + 86_400 });
    expect(await shouldAttemptFetch(other, source)).toBe(false);
    await vi.advanceTimersByTimeAsync(86_400_000);
    const attempts = await Promise.all([shouldAttemptFetch(db, source), shouldAttemptFetch(other, source)]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(await shouldAttemptFetch(createSqliteD1(sqlite), source)).toBe(false);
  });

  it.each([1.9, 0.9, -1, Number.NaN, Infinity])("persists only safe positive integer cooldowns for %s", async (cooldownSec) => {
    const { sqlite, db } = fixtures.open();
    const source = CIRCUIT_SOURCE.DL_YIELDS;
    await recordOutcome(db, source, false, { openImmediately: true, cooldownSec });
    const fresh = await getCircuitRecord(createSqliteD1(sqlite), source);
    expect(fresh.probeAfter).toBe(cooldownSec === 1.9 ? Math.floor(Date.now() / 1000) + 1 : undefined);
  });

  it("fences delayed closed-era outcomes from the single new probe", async () => {
    const { sqlite, db } = fixtures.open();
    const first = await admitDlYieldsFetch(db);
    const delayed = await admitDlYieldsFetch(createSqliteD1(sqlite));
    await first!.settle(false, 402);
    await vi.advanceTimersByTimeAsync(86_400_000);
    const probe = await admitDlYieldsFetch(db);
    await delayed!.settle(true);
    expect((await getCircuitRecord(createSqliteD1(sqlite), CIRCUIT_SOURCE.DL_YIELDS)).state).toBe("half-open");
    await probe!.settle(true);
    expect((await getCircuitRecord(createSqliteD1(sqlite), CIRCUIT_SOURCE.DL_YIELDS)).state).toBe("closed");
  });

  it("neutrally releases a probe when the admission CAS commits during cancellation", async () => {
    const { sqlite, db } = fixtures.open();
    const source = CIRCUIT_SOURCE.DL_YIELDS;
    await recordOutcome(db, source, false, { openImmediately: true, cooldownSec: 86_400 });
    await vi.advanceTimersByTimeAsync(86_400_000);
    const controller = new AbortController();
    const racingDb = createSqliteD1(sqlite, { onRun: (sql) => {
      if (sql.includes("UPDATE cache")) controller.abort(new Error("lease lost"));
    } });
    await expect(admitDlYieldsFetch(racingDb, controller.signal)).rejects.toThrow("lease lost");
    expect(await getCircuitRecord(createSqliteD1(sqlite), source)).toMatchObject({ state: "open", consecutiveFailures: 1 });
    const next = await admitDlYieldsFetch(db);
    expect(next).not.toBeNull();
    await next!.settle(false, 410);
    expect(await getCircuitRecord(createSqliteD1(sqlite), source)).toMatchObject({
      state: "open", consecutiveFailures: 2, probeAfter: Math.floor(Date.now() / 1000) + 86_400,
    });
  });

  it("honors a long cooldown across isolates and clears it on recovery", async () => {
    const { db } = fixtures.open();
    const source = CIRCUIT_SOURCE.DL_YIELDS;
    await recordOutcome(db, source, false, { openImmediately: true, cooldownSec: 86_400 });
    resetCircuitBreakerStateForTests();
    await vi.advanceTimersByTimeAsync(86_399_000);
    expect(await shouldAttemptFetch(db, source)).toBe(false);
    expect((await claimCircuitProbe(db, source)).admitted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await shouldAttemptFetch(db, source)).toBe(true);
    expect((await recordOutcome(db, source, true)).after.probeAfter).toBeUndefined();
  });

  beforeEach(() => {
    resetCircuitBreakerStateForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-15T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fixtures.closeAll();
  });

  describe("mapCronStatusToCircuitOutcome", () => {
    it.each([
      ["ok", "success"], [undefined, "success"], ["degraded", "neutral"],
      ["skipped_locked", "neutral"], ["skipped_neutral", "neutral"], ["error", "failure"],
    ] as const)("maps %s to %s", (status, outcome) => {
      expect(mapCronStatusToCircuitOutcome(status)).toBe(outcome);
    });
  });


  describe("getCircuitRecord", () => {

    it("parses stored state correctly", async () => {
      const stored = makeRecord({
        state: "open",
        consecutiveFailures: 3,
        lastFailureAt: 1000,
        openedAt: 1000,
      });
      const db = mockDbWithCircuit("test-source", stored);
      const record = await getCircuitRecord(db, "test-source");
      expect(record).toEqual(stored);
    });

    it("fails closed for malformed JSON instead of inventing a closed record", async () => {
      const db = mockD1([matchRows("cache", [{ key: "circuit:test", value: "not-json", updated_at: 100 }])]);
      await expect(getCircuitRecord(db, "test")).rejects.toThrow("Invalid circuit record for test");
    });

    it.each(["consecutiveFailures", "lastFailureAt", "lastSuccessAt", "openedAt", "firstOpenedAt"])(
      "rejects persisted JSON overflow in %s",
      async (field) => {
        const stored = JSON.stringify({ ...makeRecord({ state: "open", consecutiveFailures: 3 }), [field]: "overflow" })
          .replace('"overflow"', "1e999");
        const db = mockD1([matchRows("cache", [{ key: "circuit:overflow", value: stored, updated_at: 100 }])]);
        await expect(getCircuitRecord(db, "overflow")).rejects.toThrow("Invalid circuit record for overflow");
        expect(await getCircuitStates(db)).toEqual({});
      },
    );


    it("memoizes repeated reads briefly and returns defensive copies", async () => {
      const db = mockDbWithCircuit("memo-source", makeRecord({ state: "closed" }));
      const first = await getCircuitRecord(db, "memo-source");
      first.state = "open";

      const second = await getCircuitRecord(db, "memo-source");

      expect(second.state).toBe("closed");
      expect(countCircuitRecordReads(db, "memo-source")).toBe(1);
    });

    it("deduplicates concurrent reads for the same source", async () => {
      const db = mockDbWithCircuit("pending-source", makeRecord({ state: "closed" }));

      await Promise.all([
        getCircuitRecord(db, "pending-source"),
        getCircuitRecord(db, "pending-source"),
      ]);

      expect(countCircuitRecordReads(db, "pending-source")).toBe(1);
    });

    it("drops memoized reads when isolate-local state is reset", async () => {
      const db = mockDbWithCircuit("reset-source", makeRecord({ state: "closed" }));

      await getCircuitRecord(db, "reset-source");
      resetCircuitBreakerStateForTests();
      await getCircuitRecord(db, "reset-source");

      expect(countCircuitRecordReads(db, "reset-source")).toBe(2);
    });

    it("refreshes backing state exactly when the memo expires", async () => {
      const { db, sqlite } = fixtures.open();
      expect(await getCircuitRecord(db, "expiry")).toEqual(makeRecord());
      const changed = makeRecord({ state: "open", consecutiveFailures: 3 });
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("circuit:expiry", JSON.stringify(changed), 100);
      vi.advanceTimersByTime(4_999);
      expect(await getCircuitRecord(db, "expiry")).toEqual(makeRecord());
      vi.advanceTimersByTime(1);
      expect(await getCircuitRecord(db, "expiry")).toEqual(changed);
    });

    it("does not let a pre-write deferred read repopulate stale memo state", async () => {
      const { db } = fixtures.open();
      await getCircuitRecord(db, "racing");
      // Outcome captures the current memo before a separate expired read begins.
      const write = recordOutcome(db, "racing", false);
      vi.advanceTimersByTime(5_000);
      const originalPrepare = db.prepare.bind(db);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = originalPrepare(sql);
        if (!sql.startsWith("SELECT value, updated_at")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          const bound = bind(...args);
          const first = bound.first.bind(bound);
          bound.first = (async () => {
            const old = await first();
            await gate;
            return old;
          }) as typeof bound.first;
          return bound;
        };
        return statement;
      });
      const oldRead = getCircuitRecord(db, "racing");
      const outcome = await write;
      release();
      expect(await oldRead).toEqual(makeRecord());
      expect(await getCircuitRecord(db, "racing")).toEqual(outcome.after);
      expect(outcome.after.consecutiveFailures).toBe(1);
    });

    it("invalidates a read that finished while the D1 write was pending", async () => {
      const { db } = fixtures.open();
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (!sql.includes("INSERT INTO cache")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          const bound = bind(...args);
          const run = bound.run.bind(bound);
          bound.run = async <T>() => {
            expect(await getCircuitRecord(db, "racing")).toEqual(makeRecord());
            return run<T>();
          };
          return bound;
        };
        return statement;
      });
      const outcome = await recordOutcome(db, "racing", false);
      expect((await getCircuitRecord(db, "racing")).consecutiveFailures).toBe(outcome.after.consecutiveFailures);
    });

    it("isolates memo records for the same source in different databases", async () => {
      const first = fixtures.open();
      const second = fixtures.open();
      await recordOutcome(first.db, "shared-source", false);
      expect((await getCircuitRecord(first.db, "shared-source")).consecutiveFailures).toBe(1);
      expect(await getCircuitRecord(second.db, "shared-source")).toEqual(makeRecord());
    });
  });


  describe("shouldAttemptFetch", () => {
    /** Every statement is refused for 9 s; `prepare` counts all attempts. */
    function overloadedDb(record?: Partial<CircuitRecord>) {
      const { db: inner, sqlite } = fixtures.open();
      if (record) seedCircuitRow(sqlite, "src", record, 100);
      const clearsAtMs = Date.now() + 9_000;
      const prepare = vi.fn((sql: string) => {
        if (Date.now() < clearsAtMs) throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
        return inner.prepare(sql);
      });
      const stored = () => JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:src'").get() as { value: string }).value);
      return { db: { ...inner, prepare } as D1Database, prepare, stored };
    }
    const probeReady = () => makeRecord({ state: "open", consecutiveFailures: 3, openedAt: Math.floor(Date.now() / 1000) - CIRCUIT_PROBE_INTERVAL_SEC - 1 });

    it("wakes an aborted overload wait at once, without a second read or a half-open write", async () => {
      const record = probeReady(), { db, prepare, stored } = overloadedDb(record), controller = new AbortController();
      const settled = vi.fn();
      const outcome = shouldAttemptFetch(db, "src", { retry: boundedWindowWait(Date.now() + 60_000), signal: controller.signal })
        .then(() => settled("admitted"), (error: Error) => settled(error.message));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).not.toHaveBeenCalled();
      controller.abort(new Error("lease lost"));
      await outcome;
      expect(settled).toHaveBeenCalledWith("lease lost");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(stored()).toEqual(record);
    });

    it("keeps one caller's abort from cancelling another caller's concurrent read", async () => {
      const { db } = overloadedDb({ state: "closed" }), first = new AbortController(), second = new AbortController();
      const retry = boundedWindowWait(Date.now() + 60_000);
      const aborted = shouldAttemptFetch(db, "src", { retry, signal: first.signal }).catch((error: Error) => error.message);
      const live = shouldAttemptFetch(db, "src", { retry, signal: second.signal });
      await vi.advanceTimersByTimeAsync(1_000);
      first.abort(new Error("lease lost"));
      expect(await aborted).toBe("lease lost");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await live).toBe(true);
    });

    it.each(["directly", "after its overload retry"])("keeps a newer open record when an older closed read of another scope settles last (%s)", async (order) => {
      const { db: inner, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "src", { state: "closed" }, 100);
      const retried = order !== "directly";
      let attempts = 0, releaseClosed!: () => void;
      const gate = new Promise<void>((resolve) => { releaseClosed = resolve; });
      // The read that sees `closed` is held; when retried, it belongs to the caller that started last.
      const db = { ...inner, prepare: (sql: string) => {
        const attempt = ++attempts;
        if (retried && attempt === 1) throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
        if (attempt !== (retried ? 2 : 1)) return inner.prepare(sql);
        return { bind: (...args: unknown[]) => ({ first: async () => {
          const closed = await inner.prepare(sql).bind(...args).first();
          await gate;
          return closed;
        } }) };
      } } as D1Database;
      const retry = boundedWindowWait(Date.now() + 60_000);
      const read = () => shouldAttemptFetch(db, "src", { retry, signal: new AbortController().signal });
      const openExternally = () => sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'circuit:src'").run(JSON.stringify(
        makeRecord({ state: "open", consecutiveFailures: 3, openedAt: Math.floor(Date.now() / 1000) })));
      const first = read();
      await vi.advanceTimersByTimeAsync(1);
      if (!retried) openExternally();
      const second = read();
      await vi.advanceTimersByTimeAsync(1);
      if (retried) openExternally();
      await vi.advanceTimersByTimeAsync(retried ? 12_000 : 1);
      expect(await (retried ? first : second)).toBe(false);
      releaseClosed();
      expect(await (retried ? second : first)).toBe(true);
      const issued = attempts;
      expect(await read()).toBe(false);
      expect(attempts).toBe(issued);
    });

    it.each(["memoized probe-ready", "corrupt"])("writes nothing when the caller aborts by the time a %s record is read", async (kind) => {
      const { db, sqlite } = fixtures.open(), controller = new AbortController(), memoized = kind !== "corrupt";
      seedCircuitRow(sqlite, "src", memoized ? probeReady() : "not-json", 100);
      if (memoized) await getCircuitRecord(db, "src");
      const before = sqlite.prepare("SELECT value, updated_at FROM cache").all();
      const outcome = shouldAttemptFetch(db, "src", { signal: controller.signal });
      controller.abort(new Error("lease lost"));
      await expect(outcome).rejects.toThrow("lease lost");
      expect(sqlite.prepare("SELECT value, updated_at FROM cache").all()).toEqual(before);
    });

    it.each([[true, true], [false, false]])("waits out a D1 resource window only when the caller passes a bound (%s)", async (bounded, admitted) => {
      const { db } = overloadedDb();
      const outcome = shouldAttemptFetch(db, "src", bounded ? { retry: boundedWindowWait(Date.now() + 60_000) } : {})
        .catch(() => false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await outcome).toBe(admitted);
    });

    it("allows fetch when circuit is closed", async () => {
      const db = mockDbWithCircuit("src", makeRecord({ state: "closed" }));
      expect(await shouldAttemptFetch(db, "src")).toBe(true);
    });

    it("allows fetch when no record exists (default closed)", async () => {
      const db = mockD1([{ match: "cache", rows: [] }]);
      expect(await shouldAttemptFetch(db, "unknown")).toBe(true);
    });

    it.each([
      ["blocks fetch when circuit is open and probe interval not elapsed", false, 100],
      ["allows probe after 30 min (transitions open → half-open)", true, 1801],
    ] as const)("%s", async (_title, allowed, ageSec) => {
      const now = Math.floor(Date.now() / 1000);
      const db = mockDbWithCircuit("src", makeRecord({
        state: "open",
        openedAt: now - ageSec,
      }));
      expect(await shouldAttemptFetch(db, "src")).toBe(allowed);
    });

    it("invalidates cached state after an open to half-open transition", async () => {
      const now = Math.floor(Date.now() / 1000);
      const db = mockDbWithCircuit("half-open-memo", makeRecord({
        state: "open",
        openedAt: now - 1801,
      }));

      expect(await shouldAttemptFetch(db, "half-open-memo")).toBe(true);
      await getCircuitRecord(db, "half-open-memo");

      expect(countCircuitRecordReads(db, "half-open-memo")).toBe(2);
    });

    it("allows probe when in half-open state", async () => {
      const now = Math.floor(Date.now() / 1000);
      const db = mockDbWithCircuit("src", makeRecord({ state: "half-open", lastFailureAt: now - 60 }));
      expect(await shouldAttemptFetch(db, "src")).toBe(true);
    });

    it("skips open/half-open probes when allowHalfOpenProbe is false", async () => {
      const now = Math.floor(Date.now() / 1000), opt = { allowHalfOpenProbe: false };
      const openDb = mockDbWithCircuit("src", makeRecord({ state: "open", consecutiveFailures: 3, openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC - 1 }));
      expect(await shouldAttemptFetch(openDb, "src", opt)).toBe(false);
      expect(openDb.getHistory().some(({ sql }) => sql.includes("INSERT INTO cache"))).toBe(false);
      expect(await shouldAttemptFetch(mockDbWithCircuit("src", makeRecord({ state: "half-open", openedAt: now - 60 })), "src", opt)).toBe(false);
      expect(await shouldAttemptFetch(mockDbWithCircuit("src", makeRecord({ state: "closed" })), "src", opt)).toBe(true);
    });

    it("reverts to open when a half-open probe never recorded an outcome", async () => {
      const now = Math.floor(Date.now() / 1000);
      const db = mockDbWithCircuit("src", makeRecord({
        state: "half-open",
        // Two probe intervals after the failure that opened the circuit: the
        // admitted probe aborted before recording an outcome.
        lastFailureAt: now - 3601,
        openedAt: now - 3601,
      }));
      expect(await shouldAttemptFetch(db, "src")).toBe(false);
    });

    it("stamps openedAt on open → half-open and preserves firstOpenedAt across failed probes until recovery", async () => {
      const now = Math.floor(Date.now() / 1000), orig = now - CIRCUIT_PROBE_INTERVAL_SEC - 1;
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "dexscreener-liquidity", { state: "open", consecutiveFailures: 3, lastFailureAt: now - 86_400, openedAt: orig }, orig);
      expect(await shouldAttemptFetch(db, "dexscreener-liquidity", { allowHalfOpenProbe: "preview" })).toBe(true);
      expect(await getCircuitRecord(db, "dexscreener-liquidity")).toMatchObject({ state: "open", openedAt: orig });
      expect(await shouldAttemptFetch(db, "dexscreener-liquidity")).toBe(true);
      expect(await getCircuitRecord(db, "dexscreener-liquidity")).toMatchObject({ state: "half-open", openedAt: now, firstOpenedAt: orig, lastFailureAt: now - 86_400 });
      expect(await shouldAttemptFetch(db, "dexscreener-liquidity")).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect((await recordOutcome(db, "dexscreener-liquidity", false)).after).toMatchObject({ state: "open", openedAt: now + 60, firstOpenedAt: orig });
      expect((await recordOutcome(db, "dexscreener-liquidity", true)).after).toEqual(makeRecord({ lastSuccessAt: now + 60, lastFailureAt: now + 60 }));
    });

    it("settles a neutral half-open probe back to open without altering failures or touching closed circuits", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        "circuit:half-open-src",
        JSON.stringify(makeRecord({ state: "half-open", consecutiveFailures: 3, lastFailureAt: now - 5_000, openedAt: now - 10 })),
        now - 10,
      );
      const settled = await settleHalfOpenNeutral(db, "half-open-src");
      expect(settled?.after).toMatchObject({ state: "open", consecutiveFailures: 3, lastFailureAt: now - 5_000, openedAt: now });
      expect(await shouldAttemptFetch(db, "half-open-src")).toBe(false);
      // Closed circuits stay closed on neutral outcome.
      await recordOutcomeDecision(db, "closed-src", "neutral");
      expect((await getCircuitRecord(db, "closed-src")).state).toBe("closed");
    });
  });


  describe("recordOutcome — success", () => {
    it("resets consecutiveFailures to 0", async () => {
      const stored = makeRecord({ state: "closed", consecutiveFailures: 2 });
      const { db, sqlite } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("circuit:src", JSON.stringify(stored), 100);
      const expected = makeRecord({ lastSuccessAt: Math.floor(Date.now() / 1000) });
      expect(await recordOutcome(db, "src", true)).toEqual({ before: stored, after: expected });
      const row = sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:src'").get();
      expect(JSON.parse(String(row?.value))).toEqual(expected);
    });

    it("transitions half-open and open circuits to closed", async () => {
      const now = Math.floor(Date.now() / 1000);
      const ho = await recordOutcome(mockDbWithCircuit("src", makeRecord({ state: "half-open", consecutiveFailures: 3 })), "src", true);
      expect(ho.before.state).toBe("half-open");
      expect(ho.after).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      expect((await recordOutcome(mockDbWithCircuit("src", makeRecord({ state: "open", consecutiveFailures: 5, openedAt: now - 3600 })), "src", true)).after.state).toBe("closed");
    });

    it("stores only the authoritative circuit record cache row", async () => {
      const db = mockDbWithCircuit("src", makeRecord({ state: "closed" }));
      await recordOutcome(db, "src", true);
      const write = cacheWrite(db);
      expect(write?.binds[0]).toBe("circuit:src");
      expect(JSON.parse(String(write?.binds[1]))).toMatchObject({ state: "closed", consecutiveFailures: 0, lastSuccessAt: Math.floor(Date.now() / 1000) });
      expect(circuitCacheKeysTouched(db)).toEqual(["circuit:src", "circuit:src"]);
    });

  });

  describe("malformed outcome repair", () => {
    it.each(["not-json", JSON.stringify({ state: "unknown" })])("denies admission then repairs success for %s", async (value) => {
      const { db, sqlite } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("circuit:dwellir-evm", value, 100);
      // Denial, not a throw: the predicate must not fail its caller's request.
      expect(await shouldAttemptFetch(db, "dwellir-evm")).toBe(false);
      await recordOutcome(db, "dwellir-evm", true);
      expect(await getCircuitRecord(db, "dwellir-evm")).toEqual(makeRecord({ lastSuccessAt: Math.floor(Date.now() / 1000) }));
      expect(await shouldAttemptFetch(db, "dwellir-evm")).toBe(true);
    });

    it("repairs a failure to an open circuit, without reopening admission", async () => {
      const { db, sqlite } = fixtures.open();
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run("circuit:dwellir-evm", "not-json", 100);
      const outcome = await recordOutcome(db, "dwellir-evm", false);
      expect(outcome.after).toMatchObject({
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD + 1,
        lastFailureAt: Math.floor(Date.now() / 1000),
      });
      expect(await shouldAttemptFetch(db, "dwellir-evm")).toBe(false);
    });

    it("applies the same fail-closed repair to every source", async () => {
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "coingecko-prices", "not-json", 100);
      expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
      expect((await recordOutcome(db, "coingecko-prices", false)).after)
        .toMatchObject({ state: "open", consecutiveFailures: CIRCUIT_OPEN_THRESHOLD + 1 });
      expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
    });

    it("persists the repair on denial so the breaker can probe again", async () => {
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "coingecko-prices", "not-json", 100);
      expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
      const repaired = sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:coingecko-prices'").get() as { value: string };
      expect(JSON.parse(repaired.value)).toMatchObject({ state: "open", consecutiveFailures: CIRCUIT_OPEN_THRESHOLD, openedAt: Math.floor(Date.now() / 1000) });
      vi.advanceTimersByTime((CIRCUIT_PROBE_INTERVAL_SEC + 1) * 1_000);
      expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(true);
    });

    it("still denies admission when the fail-closed repair cannot be persisted", async () => {
      const { db, sqlite } = fixtures.open(), prepare = db.prepare.bind(db);
      seedCircuitRow(sqlite, "coingecko-prices", "not-json", 100);
      vi.spyOn(db, "prepare").mockImplementation((sql) => { if (sql.includes("INSERT INTO cache") || sql.includes("UPDATE cache")) throw new Error("D1 unavailable"); return prepare(sql); });
      expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
    });

  it("denies a future-dated open record and repairs it without erasing the outage", async () => {
    const { db, sqlite } = fixtures.open(), now = Math.floor(Date.now() / 1000);
    seedCircuitRow(sqlite, "coingecko-prices", { state: "open", consecutiveFailures: 3, lastFailureAt: now - 60, openedAt: now - 60 }, now + 120);
    expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
    expect((await recordOutcome(db, "coingecko-prices", false)).after).toMatchObject({ state: "open", consecutiveFailures: CIRCUIT_OPEN_THRESHOLD + 1, lastFailureAt: now });
    expect(await shouldAttemptFetch(db, "coingecko-prices")).toBe(false);
  });

  it("labels a future-dated row invalid instead of publishing its stored state", async () => {
    const { db, sqlite } = fixtures.open(), now = Math.floor(Date.now() / 1000);
    seedCircuitRow(sqlite, "coingecko-prices", { state: "open", consecutiveFailures: 3, lastFailureAt: now - 60, openedAt: now - 60 }, now + 120);
    expect(await getCircuitRecordsForSources(db, ["coingecko-prices"])).toEqual({ records: {}, invalidSources: ["coingecko-prices"] });
  });
  });


  describe("recordOutcome — failure", () => {

    it.each([
      [2, "closed", "open", 3], [1, "closed", "closed", 2], [5, "open", "open", 6],
    ] as const)("records failure %s/%s as %s/%s", async (failures, before, state, count) => {
      const db = mockDbWithCircuit("src", makeRecord({ state: before, consecutiveFailures: failures }));
      expect((await recordOutcome(db, "src", false)).after)
        .toMatchObject({ state, consecutiveFailures: count });
    });

    it("half-open probe failure reopens circuit", async () => {
      const stored = makeRecord({ state: "half-open", consecutiveFailures: 3 });
      const db = mockDbWithCircuit("src", stored);
      const outcome = await recordOutcome(db, "src", false);
      expect(outcome.after).toMatchObject({ state: "open", consecutiveFailures: 4 });
    });
  });


  describe("getCircuitStates", () => {
    it("seeks lowercase circuit keys and skips malformed records and neighbouring keys", async () => {
      const { sqlite } = fixtures.open();
      let sql = "";
      const db = createSqliteD1(sqlite, { onAll: (query) => { sql = query; } });
      const closed = makeRecord();
      const open = makeRecord({ state: "open", consecutiveFailures: 3 });
      for (const [key, value] of [
        ["circuit:source-b", JSON.stringify(open)], ["circuit:source-a", JSON.stringify(closed)],
        ["circuit:bad", "not-json"], ["circuit:invalid", "{}"],
        ...["circuit9", "circuit;", "Circuit:upper"].map((key) => [key, JSON.stringify(closed)]),
      ]) sqlite.prepare("INSERT INTO cache VALUES (?, ?, 100)").run(key!, value!);
      const states = await getCircuitStates(db);
      expect(states).toEqual({ "source-a": closed, "source-b": open });
      expect(Object.keys(states)).toEqual(["source-b", "source-a"]);
      sqlite.prepare("INSERT INTO cache VALUES (?, '{}', 100)").run(`circuit:${CIRCUIT_SOURCE.DEXSCREENER_PRICES}`);
      await expect(getCircuitStates(db)).rejects.toThrow("Invalid circuit record");
      expect(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail))
        .toContain("SEARCH cache USING INDEX sqlite_autoindex_cache_1 (key>? AND key<?)");
    });
  });

  describe("filterInactiveCircuitStates", () => {
    it("drops retired circuit cache rows that are not configured sources", () => {
      const states = filterInactiveCircuitStates({
        [CIRCUIT_SOURCE.DEXSCREENER_PRICES]: makeRecord({ state: "open", consecutiveFailures: 3 }),
        "pyth-prices": makeRecord({ state: "open", consecutiveFailures: 30 }),
        "geckoterminal-address-prices": makeRecord({ state: "open", consecutiveFailures: 13 }),
      });

      expect(states[CIRCUIT_SOURCE.DEXSCREENER_PRICES]?.state).toBe("open");
      expect(states["pyth-prices"]).toBeUndefined();
      expect(states["geckoterminal-address-prices"]).toBeUndefined();
    });
  });

  it("does not list retired provider circuits and includes active direct DEX circuits", () => {
    const active = listActiveCircuitSources();
    expect(active).not.toContain("pyth-prices");
    expect(active).not.toContain("redstone-prices");
    expect(active).toContain(CIRCUIT_SOURCE.TON_DEX_API);
  });

  it("excludes retained DefiLlama confirmation state from active public outages", () => {
    const legacy = "defillama-confirm";
    const circuits = {
      [legacy]: makeRecord({ state: "open", consecutiveFailures: 30 }),
      [CIRCUIT_SOURCE.DL_STABLECOINS]: makeRecord({ state: "open", consecutiveFailures: 3 }),
      [CIRCUIT_SOURCE.CG_PRICES]: makeRecord({ state: "open", consecutiveFailures: 3 }),
    };
    expect(listActiveCircuitSources()).not.toContain(legacy);
    expect(filterInactiveCircuitStates(circuits)).toEqual({
      [CIRCUIT_SOURCE.DL_STABLECOINS]: circuits[CIRCUIT_SOURCE.DL_STABLECOINS],
      [CIRCUIT_SOURCE.CG_PRICES]: circuits[CIRCUIT_SOURCE.CG_PRICES],
    });
    expect(countPublicImpactOpenCircuits(circuits)).toBe(2);
    expect(getCircuitImpactStatus(countPublicImpactOpenCircuits(circuits))).toBe("healthy");
  });


  describe("recoverBreakerOnNoCandidate", () => {
    it("records success when breaker is half-open so it can close on the next read", async () => {
      const db = mockDbWithCircuit("src", makeRecord({ state: "half-open", consecutiveFailures: 3 }));
      await recoverBreakerOnNoCandidate(db, "src");
      const w = cacheWrite(db);
      expect(w?.binds[0]).toBe("circuit:src");
      expect(JSON.parse(String(w?.binds[1]))).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });

    it("is a no-op when breaker is already closed", async () => {
      const db = mockDbWithCircuit("src", makeRecord({ state: "closed" }));
      await recoverBreakerOnNoCandidate(db, "src");
      expect(cacheWrite(db)).toBeUndefined();
    });

    it("records success when breaker is open (allowing recovery on next probe window)", async () => {
      const db = mockDbWithCircuit("src", makeRecord({ state: "open", consecutiveFailures: 5, openedAt: Math.floor(Date.now() / 1000) - 3600 }));
      await recoverBreakerOnNoCandidate(db, "src");
      const w = cacheWrite(db);
      expect(w?.binds[0]).toBe("circuit:src");
      expect(JSON.parse(String(w?.binds[1]))).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });

    it("leaves a repaired corrupt row open instead of publishing an unmeasured success", async () => {
      const db = mockD1([matchRows("cache", [{ key: "circuit:src", value: "not-json", updated_at: 100 }])]);
      await recoverBreakerOnNoCandidate(db, "src");
      const writes = db.getHistory().filter((entry) => entry.sql.includes("UPDATE cache"));
      expect(writes).toHaveLength(1);
      expect(writes[0]?.binds[2]).toBe("circuit:src");
      expect(JSON.parse(String(writes[0]?.binds[0]))).toMatchObject({ state: "open", lastSuccessAt: null });
    });
  });

  describe("claimCircuitProbe and recordFencedOutcomeDecision", () => {
    it("prevents a delayed closed-era success from closing a newly opened circuit", async () => {
      const { db } = fixtures.open();
      for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD; i++) {
        await recordOutcome(db, "dwellir-evm", false);
      }
      expect((await getCircuitRecord(db, "dwellir-evm")).state).toBe("open");

      const rejected = await recordFencedOutcomeDecision(db, "dwellir-evm", "success", { kind: "closed-era" });
      expect(rejected).toBeNull();
      expect((await getCircuitRecord(db, "dwellir-evm")).state).toBe("open");
    });

    it("prevents a stale half-open probe generation from settling a newer generation even within the same second", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "dwellir-evm", {
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC - 10,
      }, now - CIRCUIT_PROBE_INTERVAL_SEC - 10);

      const gen1 = await claimCircuitProbe(db, "dwellir-evm");
      expect(gen1.admitted).toBe(true);
      expect(gen1.claimedHalfOpen).toBe(true);
      expect(gen1.probe?.stateToken).toBeTruthy();

      // Re-open and create a second half-open generation without advancing wall-clock seconds.
      await recordOutcome(db, "dwellir-evm", false);
      const reopened = await getCircuitRecord(db, "dwellir-evm");
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'circuit:dwellir-evm'").run(JSON.stringify({
        ...reopened,
        openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC - 5,
      }));
      resetCircuitBreakerStateForTests();

      const gen2 = await claimCircuitProbe(db, "dwellir-evm");
      expect(gen2.admitted).toBe(true);
      expect(gen2.probe?.stateToken).toBeTruthy();
      expect(gen2.probe?.stateToken).not.toBe(gen1.probe?.stateToken);

      // Stale generation-1 settlements (success, failure, neutral) all fail the fence.
      expect(await recordFencedOutcomeDecision(db, "dwellir-evm", "success", {
        kind: "half-open-probe",
        probe: gen1.probe!,
      })).toBeNull();
      expect(await recordFencedOutcomeDecision(db, "dwellir-evm", "failure", {
        kind: "half-open-probe",
        probe: gen1.probe!,
      })).toBeNull();
      expect(await recordFencedOutcomeDecision(db, "dwellir-evm", "neutral", {
        kind: "half-open-probe",
        probe: gen1.probe!,
      })).toBeNull();
      expect((await getCircuitRecord(db, "dwellir-evm")).state).toBe("half-open");

      // Matching generation-2 success closes cleanly.
      const closed = await recordFencedOutcomeDecision(db, "dwellir-evm", "success", {
        kind: "half-open-probe",
        probe: gen2.probe!,
      });
      expect(closed?.after).toMatchObject({ state: "closed", consecutiveFailures: 0, openedAt: null });
    });

    it("enforces exclusive half-open probe ownership so a second job never adopts an active stateToken", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "dwellir-evm", {
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC - 10,
      }, now - CIRCUIT_PROBE_INTERVAL_SEC - 10);

      const winner = await claimCircuitProbe(db, "dwellir-evm");
      expect(winner.admitted).toBe(true);
      expect(winner.claimedHalfOpen).toBe(true);
      expect(winner.probe?.stateToken).toBeTruthy();

      const overlapping = await claimCircuitProbe(db, "dwellir-evm");
      expect(overlapping).toEqual({
        admitted: false,
        state: "half-open",
        probe: null,
        claimedHalfOpen: false,
      });
    });

    it("never resurrects a circuit row deleted by an operator between CAS read and write", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "dwellir-evm", {
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC - 10,
      }, now - CIRCUIT_PROBE_INTERVAL_SEC - 10);

      const claimed = await claimCircuitProbe(db, "dwellir-evm");
      expect(claimed.admitted).toBe(true);
      expect(claimed.probe).toBeTruthy();

      // Simulate operator DELETE between CAS read and conditional UPDATE.
      const prepare = db.prepare.bind(db);
      let deletedOnce = false;
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (!deletedOnce && sql.includes("UPDATE cache")) {
          deletedOnce = true;
          sqlite.prepare("DELETE FROM cache WHERE key = 'circuit:dwellir-evm'").run();
        }
        return prepare(sql);
      });

      // Half-open failure settlement must see 0 updated rows, re-read missing row (= closed),
      // and return null without resurrecting the deleted open row.
      const settled = await recordFencedOutcomeDecision(db, "dwellir-evm", "failure", {
        kind: "half-open-probe",
        probe: claimed.probe!,
      });
      expect(settled).toBeNull();
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:dwellir-evm'").get()).toBeUndefined();
      expect((await getCircuitRecord(db, "dwellir-evm")).state).toBe("closed");
    });

    it("stops closed-era CAS retries cleanly without INSERT if an observed row is deleted mid-flight", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      seedCircuitRow(sqlite, "dwellir-evm", makeRecord({
        state: "closed",
        consecutiveFailures: 2,
        lastFailureAt: now - 30,
      }), now - 30);

      // Simulate operator DELETE between initial read and conditional UPDATE.
      const prepare = db.prepare.bind(db);
      let deletedOnce = false;
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (!deletedOnce && sql.includes("UPDATE cache")) {
          deletedOnce = true;
          sqlite.prepare("DELETE FROM cache WHERE key = 'circuit:dwellir-evm'").run();
        }
        return prepare(sql);
      });

      const settled = await recordFencedOutcomeDecision(db, "dwellir-evm", "failure", { kind: "closed-era" });
      expect(settled).toBeNull();
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:dwellir-evm'").get()).toBeUndefined();
      expect((await getCircuitRecord(db, "dwellir-evm")).consecutiveFailures).toBe(0);
    });

    it("does not overwrite a concurrent recovery during abandoned-probe preview or CAS repair, and suppresses unresolved log on lost CAS", async () => {
      const now = Math.floor(Date.now() / 1000);
      const { db, sqlite } = fixtures.open();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const expiredHalfOpen = makeRecord({
        state: "half-open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        openedAt: now - CIRCUIT_PROBE_INTERVAL_SEC * 2 - 5,
        stateToken: "stale-probe",
      });
      seedCircuitRow(sqlite, "dwellir-evm", expiredHalfOpen, now - 10);

      // Populate isolate memo with the expired half-open row.
      expect((await getCircuitRecord(db, "dwellir-evm")).state).toBe("half-open");

      // Another isolate closes the circuit 1s later in D1 while this isolate still holds the 5s memo.
      const recovered = makeRecord({ state: "closed", consecutiveFailures: 0, lastSuccessAt: now });
      sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = 'circuit:dwellir-evm'")
        .run(JSON.stringify(recovered), now);

      // Preview admission must re-read fresh D1 state, see closed, return true, and NOT overwrite D1.
      expect(await shouldAttemptFetch(db, "dwellir-evm", { allowHalfOpenProbe: "preview" })).toBe(true);
      const storedAfterPreview = JSON.parse(
        (sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:dwellir-evm'").get() as { value: string }).value,
      );
      expect(storedAfterPreview).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      expect(warn.mock.calls.some(([line]) => String(line).includes("circuit_probe_unresolved"))).toBe(false);

      // Now simulate a race where D1 still has expired half-open at fresh read time,
      // but another isolate closes it right before the conditional UPDATE runs.
      sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = 'circuit:dwellir-evm'")
        .run(JSON.stringify(expiredHalfOpen), now - 10);
      resetCircuitBreakerStateForTests();
      const prepare = db.prepare.bind(db);
      let racedOnce = false;
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (!racedOnce && sql.includes("UPDATE cache")) {
          racedOnce = true;
          sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = 'circuit:dwellir-evm'")
            .run(JSON.stringify(recovered), now);
        }
        return prepare(sql);
      });

      const racedClaim = await claimCircuitProbe(db, "dwellir-evm");
      expect(racedClaim.admitted).toBe(false);
      const storedAfterRace = JSON.parse(
        (sqlite.prepare("SELECT value FROM cache WHERE key = 'circuit:dwellir-evm'").get() as { value: string }).value,
      );
      expect(storedAfterRace).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      expect(warn.mock.calls.some(([line]) => String(line).includes("circuit_probe_unresolved"))).toBe(false);
    });
  });
});
