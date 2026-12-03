import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StatusHealthValue } from "@shared/types/status/core";
import {
  buildFallbackStatusState,
  buildDiscrepancy,
  getDiscrepancyStreak,
  getLatestStatusProbe,
  getProbePathIdentity,
  getStatusStateSnapshot,
  listRecentStatusTransitions,
  reconcileStatusState,
  summarizeStatusPersistenceIssues,
  STATUS_HYSTERESIS,
  STATUS_SYSTEM_FRESHNESS_SEC,
  updateDiscrepancyObservation,
  updateProbePathFailureStreaks,
  writeStatusProbeRun,
} from "../status-reliability";
import {
  type StatusPersistenceIssue,
} from "../status-reliability-shared";
import { decideNextStatus } from "../status-reliability-decision";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { reconcileStatusState as reconcileStatusStateFromStore } from "../status-state-store";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { buildDiscrepancy as buildDiscrepancyView } from "../status-discrepancy-view";

interface StatusStateRow {
  scope: string;
  current_status: StatusHealthValue;
  raw_status: StatusHealthValue;
  last_evaluated_at: number;
  last_changed_at: number;
  consecutive_healthy: number;
  consecutive_degraded: number;
  consecutive_stale: number;
  confidence: number;
  causes_json: string | null;
}

interface DiscrepancyStateRow {
  scope: string;
  consecutive_divergent: number;
  last_divergent_at: number | null;
  consecutive_probe_failures: number;
  last_probe_failure_at: number | null;
  updated_at: number;
}

interface StatefulDbOptions {
  failOnSql?: string;
  failMessage?: string;
  failBatchAfterApplyOnce?: boolean;
  failFirstOnSql?: string;
  failRunAfterApplyOnceOnSql?: string;
  seed?: Partial<StatusStateRow>;
}

const openDatabases: DatabaseSync[] = [];

function writeStatusStateRow(sqlite: DatabaseSync, seed: Partial<StatusStateRow>): void {
  const lastEvaluatedAt = seed.last_evaluated_at ?? 0;
  sqlite
    .prepare(
      `INSERT INTO status_state
       (scope, current_status, raw_status, last_evaluated_at, last_changed_at,
        consecutive_healthy, consecutive_degraded, consecutive_stale, confidence, causes_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      seed.scope ?? "global",
      seed.current_status ?? "healthy",
      seed.raw_status ?? "healthy",
      lastEvaluatedAt,
      seed.last_changed_at ?? 0,
      seed.consecutive_healthy ?? 0,
      seed.consecutive_degraded ?? 0,
      seed.consecutive_stale ?? 0,
      seed.confidence ?? 1,
      seed.causes_json ?? "[]",
      lastEvaluatedAt,
    );
}

/**
 * Real-schema status-reliability harness. `db` is a normal SQLite-backed D1
 * with narrowly scoped fault injection; `store` is a live view of the same
 * tables so assertions read what production SQL actually persisted.
 */
function makeStatefulDb(options: StatefulDbOptions = {}) {
  const { sqlite } = createLatestSchemaSqlite();
  openDatabases.push(sqlite);
  if (options.seed) writeStatusStateRow(sqlite, options.seed);

  const inner = createSqliteD1(sqlite);
  let batchPostApplyFailureUsed = false;
  let firstSqlFailureUsed = false;
  let runPostApplyFailureUsed = false;

  function createStatement(sql: string, boundValues: unknown[] = []): D1PreparedStatement {
    const bound = boundValues.length > 0
      ? inner.prepare(sql).bind(...boundValues)
      : inner.prepare(sql);
    return {
      bind: (...args: unknown[]) => createStatement(sql, args),
      all: async <T>() => bound.all<T>(),
      first: async <T>() => {
        if (options.failOnSql && sql.includes(options.failOnSql)) {
          throw new Error(options.failMessage ?? "missing migration");
        }
        if (options.failFirstOnSql && !firstSqlFailureUsed && sql.includes(options.failFirstOnSql)) {
          firstSqlFailureUsed = true;
          throw new Error(options.failMessage ?? "transient read failed");
        }
        return bound.first<T>();
      },
      run: async () => {
        if (options.failOnSql && sql.includes(options.failOnSql)) {
          throw new Error(options.failMessage ?? "missing migration");
        }
        const result = await bound.run();
        if (
          options.failRunAfterApplyOnceOnSql &&
          !runPostApplyFailureUsed &&
          sql.includes(options.failRunAfterApplyOnceOnSql)
        ) {
          runPostApplyFailureUsed = true;
          throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        }
        return result;
      },
    } as unknown as D1PreparedStatement;
  }

  const db = makeNoopD1({
    prepare: (sql: string) => createStatement(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      sqlite.exec("BEGIN IMMEDIATE");
      let postApplyFailureThisCall = false;
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        if (options.failBatchAfterApplyOnce && !batchPostApplyFailureUsed) {
          batchPostApplyFailureUsed = true;
          postApplyFailureThisCall = true;
          throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        // A post-apply failure models D1 losing the response after the writes
        // landed, so the rows stay committed and the caller must retry safely.
        sqlite.exec(postApplyFailureThisCall ? "COMMIT" : "ROLLBACK");
        throw error;
      }
    },
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
  });

  const store = {
    get stateRow(): StatusStateRow | null {
      return (sqlite.prepare("SELECT * FROM status_state WHERE scope = 'global'").get() ??
        null) as StatusStateRow | null;
    },
    set stateRow(row: StatusStateRow | null) {
      sqlite.prepare("DELETE FROM status_state WHERE scope = 'global'").run();
      if (row) writeStatusStateRow(sqlite, row);
    },
    get transitions() {
      return sqlite.prepare("SELECT * FROM status_transitions ORDER BY id").all() as Array<
        Record<string, unknown>
      >;
    },
    get probes() {
      return sqlite.prepare("SELECT * FROM status_probe_runs ORDER BY id").all() as Array<
        Record<string, unknown>
      >;
    },
    get discrepancy(): DiscrepancyStateRow | null {
      return (sqlite.prepare("SELECT * FROM status_discrepancy_state WHERE scope = 'global'").get() ??
        null) as DiscrepancyStateRow | null;
    },
    set discrepancy(row: DiscrepancyStateRow | null) {
      sqlite.prepare("DELETE FROM status_discrepancy_state WHERE scope = 'global'").run();
      if (!row) return;
      sqlite
        .prepare(
          `INSERT INTO status_discrepancy_state
           (scope, consecutive_divergent, last_divergent_at,
            consecutive_probe_failures, last_probe_failure_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.scope,
          row.consecutive_divergent,
          row.last_divergent_at,
          row.consecutive_probe_failures,
          row.last_probe_failure_at,
          row.updated_at,
        );
    },
  };

  return { db, store, sqlite };
}

function makeFailingDb(): D1Database {
  return makeNoopD1({
    prepare: () => ({
      bind: () => ({
        all: async () => {
          throw new Error("missing migration");
        },
        first: async () => {
          throw new Error("missing migration");
        },
        run: async () => {
          throw new Error("missing migration");
        },
      }),
      all: async () => {
        throw new Error("missing migration");
      },
      first: async () => {
        throw new Error("missing migration");
      },
      run: async () => {
        throw new Error("missing migration");
      },
    }),
    batch: async () => {
      throw new Error("missing migration");
    },
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  });
}

describe("status-reliability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const sqlite of openDatabases.splice(0)) sqlite.close();
  });

  it("initializes state and clamps invalid confidence", async () => {
    const { db, store } = makeStatefulDb();
    const causes = [{ code: "seed", layer: "availability", severity: "warning", message: "seed" }] as const;

    const result = await reconcileStatusState(db, 100, "healthy", Number.POSITIVE_INFINITY, [...causes]);

    expect(result.effectiveStatus).toBe("healthy");
    expect(result.transition).toMatchObject({
      transitionType: "init",
      reason: "status-state-initialized",
      confidence: 0.1,
    });
    expect(result.persistenceSucceeded).toBe(true);
    expect(store.stateRow?.current_status).toBe("healthy");
    expect(store.transitions).toHaveLength(1);
  });

  it("applies hysteresis across stale escalation and staged recoveries", async () => {
    const { db, store } = makeStatefulDb();

    await reconcileStatusState(db, 100, "healthy", 0.95, []);
    expect((await reconcileStatusState(db, 130, "stale", 0.95, [])).effectiveStatus).toBe("healthy");
    const stale = await reconcileStatusState(db, 160, "stale", 0.95, []);
    expect(stale.effectiveStatus).toBe("stale");
    expect(stale.transition?.reason).toBe("raw-stale-consecutive-threshold");

    const hold = await reconcileStatusState(db, 200, "degraded", 0.95, []);
    expect(hold.effectiveStatus).toBe("stale");
    expect(hold.transition).toBeNull();

    const recoverToDegraded = await reconcileStatusState(db, 400, "degraded", 0.95, []);
    expect(recoverToDegraded.effectiveStatus).toBe("degraded");
    expect(recoverToDegraded.transition?.reason).toBe("raw-degraded-recovery-from-stale");

    await reconcileStatusState(db, 520, "healthy", 0.95, []);
    await reconcileStatusState(db, 640, "healthy", 0.95, []);
    const recoverToHealthy = await reconcileStatusState(db, 760, "healthy", 0.95, []);
    expect(recoverToHealthy.effectiveStatus).toBe("healthy");
    expect(recoverToHealthy.transition?.reason).toBe("raw-healthy-recovery-threshold");

    expect(store.transitions.map((row) => row.transition_type)).toEqual(["init", "degrade", "recover", "recover"]);
  });

  it("holds on a failed read: a proven worsening counts, nothing clears (ADR-42)", async () => {
    const { db, store } = makeStatefulDb();
    const run = async (now: number, raw: StatusHealthValue, held: boolean | "frozen" = true) =>
      (await reconcileStatusState(db, now, raw, 0.9, [], undefined, held)).effectiveStatus;
    await run(50, "stale", "frozen");
    await run(60, "healthy");
    expect(store.stateRow).toBeNull();
    await run(100, "degraded", false);
    for (const now of [200, 300, 400, 500]) expect(await run(now, "healthy")).toBe("degraded");
    expect(store.stateRow).toMatchObject({ last_evaluated_at: 100, consecutive_healthy: 0 });
    await run(600, "stale");
    expect(await run(700, "stale")).toBe("stale");
    expect(await run(800, "healthy", "frozen")).toBe("stale");
    expect(store.stateRow?.last_evaluated_at).toBe(100);
    // Two missing runs restart a streak; one does not.
    await run(900, "degraded", false);
    expect(await run(3100, "degraded", false)).toBe("stale");
    expect(await run(4900, "degraded", false)).toBe("degraded");
  });

  it("rolls back a seeded status write when the transition insert fails", async () => {
    const { db, store } = makeStatefulDb({
      failOnSql: "status_transitions",
      failMessage: "seed transition failed",
    });
    const issues: Array<{ code: string; operation: string; message: string }> = [];

    const result = await reconcileStatusState(db, 100, "healthy", 0.95, [], (issue) => issues.push(issue));

    expect(result.effectiveStatus).toBe("healthy");
    expect(result.persistenceSucceeded).toBe(false);
    expect(result.state).toEqual(buildFallbackStatusState("healthy", 100));
    expect(result.transition).toBeNull();
    expect(store.stateRow).toBeNull();
    expect(store.transitions).toHaveLength(0);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "status_state_persistence_failed",
      operation: "seed_status_state",
    });
  });

  it("rolls back an update when the transition insert fails", async () => {
    const { db, store } = makeStatefulDb({
      failOnSql: "status_transitions",
      failMessage: "update transition failed",
    });
    store.stateRow = {
      scope: "global",
      current_status: "healthy",
      raw_status: "healthy",
      last_evaluated_at: 100,
      last_changed_at: 100,
      consecutive_healthy: 1,
      consecutive_degraded: 1,
      consecutive_stale: 0,
      confidence: 0.95,
      causes_json: "[]",
    };

    const issues: Array<{ code: string; operation: string; message: string }> = [];
    const result = await reconcileStatusState(db, 220, "degraded", 0.95, [], (issue) => issues.push(issue));

    expect(result.effectiveStatus).toBe("healthy");
    expect(result.persistenceSucceeded).toBe(false);
    expect(result.state.currentStatus).toBe("healthy");
    expect(result.transition).toBeNull();
    expect(store.stateRow).toMatchObject({
      current_status: "healthy",
      raw_status: "healthy",
      last_evaluated_at: 100,
      last_changed_at: 100,
    });
    expect(store.transitions).toHaveLength(0);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "status_state_persistence_failed",
      operation: "update_status_state",
    });
  });

  it("retries status-state batches without duplicating transition rows", async () => {
    vi.useFakeTimers();
    const { db, store } = makeStatefulDb({ failBatchAfterApplyOnce: true });

    const pending = reconcileStatusState(db, 100, "healthy", 0.95, []);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.persistenceSucceeded).toBe(true);
    expect(store.stateRow?.current_status).toBe("healthy");
    expect(store.transitions).toHaveLength(1);
    expect(store.transitions[0]?.idempotency_key).toBeTruthy();
  });

  it("returns snapshots with staleness metadata and nulls on DB failure", async () => {
    const { db } = makeStatefulDb();
    await reconcileStatusState(db, 100, "degraded", 0.9, []);

    const snapshot = await getStatusStateSnapshot(db, 2_100);
    expect(snapshot.state?.currentStatus).toBe("degraded");
    expect(snapshot.staleness).toEqual({
      ageSeconds: 2_000,
      maxAgeSec: STATUS_SYSTEM_FRESHNESS_SEC,
      isStale: true,
    });

    const failed = await getStatusStateSnapshot(makeFailingDb(), 2_100);
    expect(failed).toEqual({ state: null, staleness: null });
  });

  it("rejects future status-state clocks but admits the skew boundary", async () => {
    const { db } = makeStatefulDb({ seed: { last_evaluated_at: 1060 } });
    expect((await getStatusStateSnapshot(db, 1000)).staleness).toMatchObject({ ageSeconds: 0, isStale: false });
    const issues: StatusPersistenceIssue[] = [];
    expect(await getStatusStateSnapshot(db, 999, (issue) => issues.push(issue))).toEqual({ state: null, staleness: null });
    expect(issues).toEqual([expect.objectContaining({ code: "status_state_invalid_timestamp" })]);
  });

  it("does not seed status state after a transient read failure", async () => {
    const { db, store } = makeStatefulDb({
      failFirstOnSql: "FROM status_state",
      failMessage: "transient status read failed",
      seed: {
        current_status: "healthy",
        raw_status: "healthy",
        last_evaluated_at: 500,
        last_changed_at: 500,
        consecutive_healthy: 5,
      },
    });
    const issues: Array<{ code: string; operation: string; message: string }> = [];

    const result = await reconcileStatusState(db, 2_000, "degraded", 0.9, [], (issue) => issues.push(issue));

    expect(result).toMatchObject({
      effectiveStatus: "degraded",
      persistenceSucceeded: false,
      transition: null,
    });
    expect(result.state).toEqual(buildFallbackStatusState("degraded", 2_000));
    expect(store.stateRow).toMatchObject({
      current_status: "healthy",
      raw_status: "healthy",
      last_changed_at: 500,
      consecutive_healthy: 5,
    });
    expect(store.transitions).toHaveLength(0);
    expect(issues).toEqual([
      expect.objectContaining({
        code: "status_state_read_failed",
        operation: "load-status-state",
      }),
    ]);
  });

  it("reports persistence diagnostics when status-state tables are unavailable", async () => {
    const issues: Array<{ code: string; operation: string; message: string }> = [];

    const reconcile = await reconcileStatusState(
      makeFailingDb(),
      100,
      "healthy",
      0.9,
      [],
      (issue) => issues.push(issue),
    );
    expect(reconcile.effectiveStatus).toBe("healthy");
    expect(reconcile.persistenceSucceeded).toBe(false);

    const snapshot = await getStatusStateSnapshot(makeFailingDb(), 200, (issue) => issues.push(issue));
    expect(snapshot).toEqual({ state: null, staleness: null });

    const summary = summarizeStatusPersistenceIssues(issues);
    expect(issues.some((issue) => issue.code === "status_state_read_failed")).toBe(true);
    expect(issues.some((issue) => issue.code === "status_state_snapshot_failed")).toBe(true);
    expect(summary?.code).toBe("status_persistence_degraded");
    expect(summary?.message).toBe("Status persistence degraded.");
  });

  it("builds fallback state from the canonical hysteresis policy", () => {
    expect(buildFallbackStatusState("degraded", 500)).toEqual({
      scope: "global",
      currentStatus: "degraded",
      rawStatus: "degraded",
      lastEvaluatedAt: 500,
      lastChangedAt: 500,
      minDwellSec: STATUS_HYSTERESIS.minDwellSec,
      staleMinDwellSec: STATUS_HYSTERESIS.staleMinDwellSec,
      consecutiveRaw: {
        healthy: 0,
        degraded: 1,
        stale: 0,
      },
      thresholds: {
        escalateToDegraded: STATUS_HYSTERESIS.escalateToDegraded,
        escalateToStale: STATUS_HYSTERESIS.escalateToStale,
        recoverToDegraded: STATUS_HYSTERESIS.recoverToDegraded,
        recoverToHealthy: STATUS_HYSTERESIS.recoverToHealthy,
      },
    });
  });

  it("lists recent transitions with bounds and safely parses invalid causes", async () => {
    const { db, sqlite } = makeStatefulDb();
    const insertTransition = sqlite.prepare(
      `INSERT INTO status_transitions
       (id, scope, previous_status, next_status, raw_status, transition_type,
        reason, confidence, causes_json, created_at)
       VALUES (?, 'global', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTransition.run(1, null, "healthy", "healthy", "init", "init", 1, "[]", 100);
    insertTransition.run(2, "healthy", "degraded", "degraded", "degrade", "degrade", 0.8, "not-json", 200);
    insertTransition.run(
      3, "degraded", "healthy", "healthy", "recover", "recover", 0.9,
      '[{"code":"ok","layer":"availability","severity":"info","message":"ok"}]', 300,
    );

    const rows = await listRecentStatusTransitions(db, 999, { from: 150, to: 300 });

    expect(rows).toHaveLength(2);
    expect(rows[0]?.at).toBe(300);
    expect(rows[0]?.causes).toHaveLength(1);
    expect(rows[1]?.at).toBe(200);
    expect(rows[1]?.causes).toEqual([]);
  });

  it("writes probe runs and returns latest probe or unknown fallback", async () => {
    const { db } = makeStatefulDb();

    expect(await getLatestStatusProbe(db)).toEqual({
      timestamp: null,
      status: "unknown",
      sampleCount: 0,
      passCount: 0,
      failCount: 0,
      p95LatencyMs: null,
    });

    await expect(writeStatusProbeRun(db, 100, {
      status: "healthy",
      sampleCount: 10,
      passCount: 10,
      failCount: 0,
      p95LatencyMs: 180,
      details: { route: "/api/health" },
    })).resolves.toBe(true);
    await expect(writeStatusProbeRun(db, 200, {
      status: "degraded",
      sampleCount: 8,
      passCount: 6,
      failCount: 2,
      p95LatencyMs: 450,
      details: {
        planes: {
          internal: {
            status: "healthy",
            sampleCount: 5,
            passCount: 5,
            failCount: 0,
            p95LatencyMs: 120,
            origins: ["https://api.pharos.watch"],
          },
          external: {
            status: "degraded",
            sampleCount: 3,
            passCount: 1,
            failCount: 2,
            p95LatencyMs: 450,
            origins: ["https://api.pharos.watch", "https://site-api.pharos.watch", "https://ops-api.pharos.watch"],
          },
        },
        internalExternalDiscrepancy: {
          hasDivergence: true,
          severityDelta: 1,
          internalStatus: "healthy",
          externalStatus: "degraded",
          reason: "external-worse",
          details: "internal=healthy, external=degraded, delta=1",
        },
      },
    })).resolves.toBe(true);

    expect(await getLatestStatusProbe(db)).toEqual({
      timestamp: 200,
      status: "degraded",
      sampleCount: 8,
      passCount: 6,
      failCount: 2,
      p95LatencyMs: 450,
      internal: {
        status: "healthy",
        sampleCount: 5,
        passCount: 5,
        failCount: 0,
        p95LatencyMs: 120,
        origins: ["https://api.pharos.watch"],
      },
      external: {
        status: "degraded",
        sampleCount: 3,
        passCount: 1,
        failCount: 2,
        p95LatencyMs: 450,
        origins: ["https://api.pharos.watch", "https://site-api.pharos.watch", "https://ops-api.pharos.watch"],
      },
      internalExternalDiscrepancy: {
        hasDivergence: true,
        severityDelta: 1,
        internalStatus: "healthy",
        externalStatus: "degraded",
        reason: "external-worse",
        details: "internal=healthy, external=degraded, delta=1",
      },
    });
  });

  it("retries status probe writes without duplicating probe rows", async () => {
    vi.useFakeTimers();
    const { db, store } = makeStatefulDb({ failRunAfterApplyOnceOnSql: "status_probe_runs" });

    const pending = writeStatusProbeRun(db, 300, {
      status: "healthy",
      sampleCount: 3,
      passCount: 3,
      failCount: 0,
      p95LatencyMs: 90,
      details: { route: "/api/status" },
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe(true);

    expect(store.probes).toHaveLength(1);
    expect(store.probes[0]?.idempotency_key).toBeTruthy();
  });

  it("tracks discrepancy streaks", async () => {
    const { db } = makeStatefulDb();

    const first = await updateDiscrepancyObservation(db, 100, true, true);
    expect(first).toEqual({
      consecutiveDivergent: 1,
      consecutiveProbeFailures: 1,
      persistenceSucceeded: true,
    });

    // A held probe (ADR-42) makes no observation: the streak neither rises nor resets.
    expect((await updateDiscrepancyObservation(db, 200, null, false)).consecutiveDivergent).toBe(1);
    const second = await updateDiscrepancyObservation(db, 400, false, false);
    expect(second).toEqual({
      consecutiveDivergent: 0,
      consecutiveProbeFailures: 0,
      persistenceSucceeded: true,
    });


    expect(await getDiscrepancyStreak(db)).toBe(0);
  });

  it("advances per-path failure streaks across sweeps and resets on a passing probe", async () => {
    const { db, sqlite } = makeStatefulDb();
    const observation = {
      plane: "internal" as const,
      lane: "self-check",
      origin: "https://api.pharos.watch",
      path: "/api/mint-burn-flows",
      failed: true,
    };
    const identity = getProbePathIdentity(observation);

    expect(await updateProbePathFailureStreaks(db, 100, [observation], [identity])).toEqual({
      persistentFailures: [],
      persistenceSucceeded: true,
    });
    const second = await updateProbePathFailureStreaks(db, 2_800, [observation], [identity]);
    expect(second.persistenceSucceeded).toBe(true);
    expect(second.persistentFailures).toEqual([
      expect.objectContaining({
        path: "/api/mint-burn-flows",
        failStreak: 2,
        lastProbedAt: 2_800,
      }),
    ]);
    const stored = sqlite
      .prepare("SELECT probe_path_failure_streaks_json FROM status_discrepancy_state WHERE scope = 'global'")
      .get() as { probe_path_failure_streaks_json: string | null };
    expect(JSON.parse(stored.probe_path_failure_streaks_json!)).toMatchObject({
      version: 1,
      paths: { [identity]: { failStreak: 2, lastProbedAt: 2_800 } },
    });

    expect(await updateProbePathFailureStreaks(db, 5_500, [{ ...observation, failed: false }], [identity])).toEqual({
      persistentFailures: [],
      persistenceSucceeded: true,
    });
  });

  it("keeps the per-path streak column when the divergence counters update", async () => {
    const { db, sqlite } = makeStatefulDb();
    const observation = {
      plane: "external" as const,
      lane: "public-api",
      origin: "https://api.pharos.watch",
      path: "/api/health",
      failed: true,
    };
    const identity = getProbePathIdentity(observation);

    await updateProbePathFailureStreaks(db, 100, [observation], [identity]);
    await updateDiscrepancyObservation(db, 200, false, true);

    const stored = sqlite
      .prepare("SELECT probe_path_failure_streaks_json FROM status_discrepancy_state WHERE scope = 'global'")
      .get() as { probe_path_failure_streaks_json: string | null };
    expect(JSON.parse(stored.probe_path_failure_streaks_json!).paths[identity]).toMatchObject({ failStreak: 1 });
  });

  it("returns unavailable per-path streak evidence instead of zero after a failed read", async () => {
    const { db } = makeStatefulDb({
      failOnSql: "SELECT probe_path_failure_streaks_json",
      failMessage: "streak read failed",
    });
    const observation = {
      plane: "internal" as const,
      lane: "self-check",
      origin: "https://api.pharos.watch",
      path: "/api/mint-burn-flows",
      failed: true,
    };

    expect(await updateProbePathFailureStreaks(db, 100, [observation], [getProbePathIdentity(observation)])).toEqual({
      persistentFailures: null,
      persistenceSucceeded: false,
    });
  });

  it("prunes per-path streaks for identities no longer in the probe registry", async () => {
    const { db, sqlite } = makeStatefulDb();
    const kept = {
      plane: "internal" as const,
      lane: "self-check",
      origin: "https://api.pharos.watch",
      path: "/api/current",
      failed: true,
    };
    const removed = { ...kept, path: "/api/removed" };
    const keptIdentity = getProbePathIdentity(kept);
    const removedIdentity = getProbePathIdentity(removed);

    await updateProbePathFailureStreaks(db, 100, [kept, removed], [keptIdentity, removedIdentity]);
    await updateProbePathFailureStreaks(db, 2_800, [kept], [keptIdentity]);

    const stored = sqlite
      .prepare("SELECT probe_path_failure_streaks_json FROM status_discrepancy_state WHERE scope = 'global'")
      .get() as { probe_path_failure_streaks_json: string | null };
    expect(Object.keys(JSON.parse(stored.probe_path_failure_streaks_json!).paths)).toEqual([keptIdentity]);
  });

  it.each([true, false])("does not mutate durable counters after a failed required read (finding=%s)", async (finding) => {
    const { db, store } = makeStatefulDb({
      failOnSql: "SELECT scope",
      failMessage: "discrepancy read failed",
    });
    const durable = {
      scope: "global",
      consecutive_divergent: 3,
      last_divergent_at: 90,
      consecutive_probe_failures: 4,
      last_probe_failure_at: 70,
      updated_at: 90,
    };
    store.discrepancy = durable;
    const issues = vi.fn();
    const prepare = vi.spyOn(db, "prepare");
    expect(await updateDiscrepancyObservation(db, 100, finding, finding, issues)).toEqual({
      consecutiveDivergent: null, consecutiveProbeFailures: null, persistenceSucceeded: false,
    });
    expect(store.discrepancy).toMatchObject(durable);
    expect(issues).toHaveBeenCalledWith(expect.objectContaining({ code: "status_discrepancy_read_failed" }));
    expect(prepare.mock.calls.some(([sql]) => sql.includes("INSERT INTO status_discrepancy_state"))).toBe(false);
  });

  it("reports an unavailable streak instead of zero after a failed read", async () => {
    const { db } = makeStatefulDb({ failOnSql: "SELECT consecutive_divergent", failMessage: "read failed" });
    expect(await getDiscrepancyStreak(db)).toBeNull();
  });

  it("falls back to durable discrepancy counters when the write fails", async () => {
    const { db, store } = makeStatefulDb({
      failOnSql: "INSERT INTO status_discrepancy_state",
      failMessage: "discrepancy write failed",
    });
    store.discrepancy = {
      scope: "global",
      consecutive_divergent: 4,
      last_divergent_at: 90,
      consecutive_probe_failures: 2,
      last_probe_failure_at: 70,
      updated_at: 90,
    };

    const result = await updateDiscrepancyObservation(db, 100, false, false);

    expect(result).toEqual({
      consecutiveDivergent: 4,
      consecutiveProbeFailures: 2,
      persistenceSucceeded: false,
    });
  });

  it("builds discrepancies for unknown, stale, and divergent probe states", () => {
    expect(
      buildDiscrepancy(
        "stale",
        {
          timestamp: null,
          status: "unknown",
          sampleCount: 0,
          passCount: 0,
          failCount: 0,
          p95LatencyMs: null,
        },
        500,
        2,
      ),
    ).toEqual({
      hasDivergence: false,
      severityDelta: 0,
      statusSeverity: 2,
      probeSeverity: -1,
      details: null,
      probeAgeSeconds: null,
      consecutiveDivergent: 2,
      discrepancyReason: "probe-missing",
    });

    expect(
      buildDiscrepancy(
        "stale",
        {
          timestamp: 1,
          status: "healthy",
          sampleCount: 10,
          passCount: 10,
          failCount: 0,
          p95LatencyMs: 200,
        },
        STATUS_SYSTEM_FRESHNESS_SEC + 200,
        1,
      ).hasDivergence,
    ).toBe(false);

    const divergent = buildDiscrepancy(
      "stale",
      {
        timestamp: 100,
        status: "healthy",
        sampleCount: 10,
        passCount: 10,
        failCount: 0,
        p95LatencyMs: 200,
      },
      200,
      3,
    );
    expect(divergent.hasDivergence).toBe(true);
    expect(divergent.severityDelta).toBe(2);
    expect(divergent.details).toBe("status=stale, probe=healthy, probeAge=100s");
  });

  it("needs escalateToStale stale readings from any state and counts mixed non-healthy ones toward degraded", () => {
    const below = { healthy: 0, degraded: 0, stale: STATUS_HYSTERESIS.escalateToStale - 1 };
    const at = { ...below, stale: STATUS_HYSTERESIS.escalateToStale };
    for (const current of ["healthy", "degraded"] as const) {
      expect(decideNextStatus(current, "stale", below, 500, STATUS_HYSTERESIS).changed).toBe(false);
      expect(decideNextStatus(current, "stale", at, 500, STATUS_HYSTERESIS).next).toBe("stale");
    }
    expect(decideNextStatus("healthy", "stale", { ...below, nonHealthy: 2 }, 500, STATUS_HYSTERESIS).next).toBe("degraded");
  });
});

describe("reconcileStatusState concurrency (regression)", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(fixtures.closeAll);

  it("persists exactly one transition when both callers read the pre-escalation row", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO status_state
      (scope, current_status, raw_status, last_evaluated_at, last_changed_at,
       consecutive_healthy, consecutive_degraded, consecutive_stale, confidence, causes_json, updated_at)
      VALUES ('global', 'healthy', 'degraded', 1000, 1000, 0, 1, 0, 0.9, '[]', 1000)`).run();
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    const gatedDb = {
      ...db,
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (!sql.startsWith("SELECT ")) return statement;
        return {
          ...statement,
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              ...bound,
              async first() {
                const row = await bound.first();
                if (++reads === 2) release();
                await bothRead;
                return row;
              },
            };
          },
        };
      },
    } as D1Database;
    const results = await Promise.all([
      reconcileStatusStateFromStore(gatedDb, 2000, "degraded", 0.8, []),
      reconcileStatusStateFromStore(gatedDb, 2000, "degraded", 0.8, []),
    ]);
    expect(results.every((result) => result.persistenceSucceeded)).toBe(true);
    expect(sqlite.prepare("SELECT current_status, consecutive_degraded FROM status_state").get())
      .toEqual({ current_status: "degraded", consecutive_degraded: 2 });
    expect(sqlite.prepare("SELECT previous_status, next_status, created_at FROM status_transitions").all())
      .toEqual([{ previous_status: "healthy", next_status: "degraded", created_at: 2000 }]);
  });
});

describe("buildDiscrepancy — discrepancyReason", () => {
  it.each([1061, 87400, NaN, Infinity])("rejects invalid probe timestamp %s", (timestamp) => {
    expect(buildDiscrepancyView("healthy", {
      timestamp, status: "degraded", sampleCount: 1, passCount: 0, failCount: 1, p95LatencyMs: 100,
    }, 1000, 0)).toMatchObject({
      hasDivergence: false, probeAgeSeconds: null, discrepancyReason: "probe-invalid-timestamp",
    });
  });

  it("admits the inclusive clock-skew boundary", () => {
    expect(buildDiscrepancyView("healthy", {
      timestamp: 1060, status: "degraded", sampleCount: 1, passCount: 0, failCount: 1, p95LatencyMs: 100,
    }, 1000, 0)).toMatchObject({
      hasDivergence: true, probeAgeSeconds: 0, discrepancyReason: "probe-disagrees",
    });
  });
  it("returns in-sync when severities match and probe is fresh", () => {
    const d = buildDiscrepancyView(
      "healthy",
      { timestamp: 1000, status: "healthy", sampleCount: 50, passCount: 50, failCount: 0, p95LatencyMs: 100 },
      1010,
      0,
    );
    expect(d.discrepancyReason).toBe("in-sync");
  });

  it("returns probe-stale when probe age exceeds STATUS_SYSTEM_FRESHNESS_SEC (1800s)", () => {
    // probe.timestamp = 1000, now = 1000 + 1801 → age = 1801 > 1800
    const d = buildDiscrepancyView(
      "healthy",
      { timestamp: 1000, status: "healthy", sampleCount: 50, passCount: 50, failCount: 0, p95LatencyMs: 100 },
      1000 + 1801,
      0,
    );
    expect(d.discrepancyReason).toBe("probe-stale");
  });
});
