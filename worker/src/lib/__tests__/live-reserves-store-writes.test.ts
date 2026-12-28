import { describe, expect, it, vi } from "vitest";
import {
  finalizeReserveSuccess,
  mockReserveD1 as mockD1,
  reserveSyncAttemptInput as attemptInput,
  reserveSyncStateInput,
} from "./live-reserves-store.test-support";
import {
  beginReserveSyncAttempt,
  didReserveSyncSuccessBecomeAuthoritative,
  finalizeReserveSyncAttempt,
  getReserveSyncState,
  pruneLiveReserveHistory,
} from "../live-reserves/store";
import { hasConsistentSnapshotState } from "../live-reserves/store-snapshot-state";
import { buildReserveAttemptAuthoritativeReadbackStatement } from "../live-reserves/store-statements";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { createLatestSchemaSqlite as openSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { createD1CostTracker } from "../d1-cost";
import { beginLiveReserveCheckpoint, loadLiveReserveCheckpoint } from "../reserve-checkpoint";
import { matchFirst, matchRows, mockD1 as mockSharedD1 } from "@shared/test-utils/mock-d1";
import { D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "../collections";
import {
  beginReserveSyncAttempt as beginStoreWriteAttempt,
  cleanupStaleLiveReserveArtifacts,
  didReserveSyncAttemptBecomeAuthoritative,
  finalizeReserveSyncAttempt as finalizeStoreWriteAttempt,
  pruneLiveReserveHistory as pruneStoredReserveHistory,
} from "../live-reserves/store-write";

describe("live-reserves-store", () => {
  const refuseWindow = () => { throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window."); };

  it("requires a pending attempt and records repeated finalization exactly once", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    const attemptId = "attempt-idempotent-history";
    await expect(finalizeReserveSuccess(db, attemptId)).resolves.toEqual({ finalized: false });
    expect(sqlite.prepare("SELECT * FROM reserve_composition").all()).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM reserve_composition_history").all()).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM reserve_sync_attempt_history").all()).toEqual([]);
    await beginReserveSyncAttempt(db, attemptInput(attemptId));
    for (let pass = 0; pass < 2; pass++) {
      await expect(finalizeReserveSuccess(db, attemptId)).resolves.toEqual({ finalized: true });
      expect(sqlite.prepare("SELECT attempt_id, fetched_at FROM reserve_composition").all())
        .toEqual([{ attempt_id: attemptId, fetched_at: 1_000 }]);
      expect(sqlite.prepare("SELECT last_status, last_success_attempt_id, pending_attempt_id FROM reserve_sync_state").all())
        .toEqual([{ last_status: "ok", last_success_attempt_id: attemptId, pending_attempt_id: null }]);
      expect(sqlite.prepare("SELECT attempt_id FROM reserve_composition_history").all()).toEqual([{ attempt_id: attemptId }]);
      expect(sqlite.prepare("SELECT attempt_id FROM reserve_sync_attempt_history").all()).toEqual([{ attempt_id: attemptId }]);
    }
  });

  it("persists configuration identity and excludes diagnostics from change detection", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    const config = ACTIVE_STABLECOINS.find((coin) => coin.id === "iusd-infinifi")!.liveReservesConfig!;
    const fingerprint = computeLiveReserveConfigFingerprint(config);
    for (const [index, durationMs] of [10, 999].entries()) {
      const attemptId = `diag-${index}`;
      await beginReserveSyncAttempt(db, attemptInput(attemptId));
      expect(sqlite.prepare("SELECT config_fingerprint FROM reserve_sync_state").get())
        .toEqual({ config_fingerprint: fingerprint });
      await finalizeReserveSuccess(db, attemptId, {
        composition: { fetchedAt: 1000 + index, metadata: { diag: { durationMs } } },
        syncState: { lastSuccessAt: 1000 + index },
      });
    }
    expect(sqlite.prepare("SELECT config_fingerprint FROM reserve_composition").get())
      .toEqual({ config_fingerprint: fingerprint });
    expect(sqlite.prepare("SELECT slices, metadata FROM reserve_composition_history").get())
      .toEqual(sqlite.prepare("SELECT slices, '{}' AS metadata FROM reserve_composition").get());
    expect(sqlite.prepare("SELECT COUNT(DISTINCT payload_sha256) AS count FROM reserve_composition_history").get())
      .toEqual({ count: 1 });
    await beginReserveSyncAttempt(db, attemptInput("large"));
    await finalizeReserveSuccess(db, "large", {
      composition: { fetchedAt: 1002, metadata: { details: { label: "x".repeat(4096) } } },
      syncState: { lastSuccessAt: 1002 },
    });
    expect(sqlite.prepare("SELECT json_extract(metadata, '$.payloadOmitted') AS reason FROM reserve_composition_history WHERE attempt_id = 'large'").get())
      .toEqual({ reason: "size-limit" });
    await beginReserveSyncAttempt(db, attemptInput("failure"));
    await finalizeReserveSyncAttempt(db, reserveSyncStateInput("failure", { lastStatus: "error" }));
    expect(sqlite.prepare("SELECT config_fingerprint FROM reserve_sync_state").get())
      .toEqual({ config_fingerprint: fingerprint });
    expect(sqlite.prepare("SELECT status FROM reserve_sync_attempt_history WHERE attempt_id = 'failure'").get())
      .toEqual({ status: "error" });
  });

  it("rejects stale checkpoint owners and expired starts without stealing the pending fence", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    const checkpoint = {
      scheduleKey: "fourHourlyReserveSync", slotStartedAt: 1000, job: "sync-live-reserves",
      attemptNo: 1, executionGeneration: 2, invocationId: "owner",
    };
    sqlite.exec(`INSERT INTO worker_scheduled_checkpoints (
        schedule_key, slot_started_at, job, attempt_no, execution_generation, invocation_id,
        queue_hash, state, next_item_key, current_domain_attempt_id, items_done, items_total,
        child_dispositions_json, created_at, updated_at
      ) VALUES ('fourHourlyReserveSync',1000,'sync-live-reserves',1,2,'owner',
        'queue','running','iusd-infinifi','owned',0,1,'{}',1000,1000)`);
    await beginReserveSyncAttempt(db, { ...attemptInput("owned"), checkpoint });
    for (const denied of [
      { ...checkpoint, executionGeneration: 1 },
      { ...checkpoint, invocationId: "stale-owner" },
      checkpoint,
    ]) {
      await expect(beginReserveSyncAttempt(db, {
        ...attemptInput("intruder"), checkpoint: denied,
      })).rejects.toThrow("ownership");
    }
    await expect(beginReserveSyncAttempt(db, {
      ...attemptInput("expired"), deadlineMs: Date.now() - 1000,
    })).rejects.toThrow("deadline");
    expect(sqlite.prepare("SELECT pending_attempt_id FROM reserve_sync_state").get())
      .toEqual({ pending_attempt_id: "owned" });
  });

  it("keeps short retries for a standalone reserve start even with time left", async () => {
    vi.useFakeTimers();
    try {
      const db = makeNoopD1(), now = Date.now();
      const prepare = vi.spyOn(db, "prepare").mockImplementation(refuseWindow);
      const failed = expect(beginReserveSyncAttempt(db, {
        ...attemptInput("standalone"), deadlineMs: now + 30_000,
      })).rejects.toThrow("overloaded");
      await vi.runAllTimersAsync();
      await failed;
      expect(prepare).toHaveBeenCalledTimes(4);
      expect(Date.now() - now).toBeLessThan(10_000);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });

  it("uses two binding calls per scheduled success while checkpointing before pending state", async () => {
    const { sqlite, db } = openSqlite();
    try {
      const checkpoint = await beginLiveReserveCheckpoint(db, {
        slotStartedAt: 1000, invocationId: "owner",
      });
      const cost = createD1CostTracker(db);
      await beginReserveSyncAttempt(cost.db, {
        ...attemptInput("batched"), checkpoint,
        checkpointProgress: { itemsDone: 0, itemsTotal: 1 },
        deadlineMs: Date.now() + 30_000,
      });
      expect(cost.snapshot()).toMatchObject({ bindingCalls: 1, batchCalls: 1, queries: 2 });
      expect(await loadLiveReserveCheckpoint(db, checkpoint)).toMatchObject({
        currentDomainAttemptId: "batched", currentItemKey: "iusd-infinifi", itemsDone: 0,
      });
      expect(sqlite.prepare("SELECT pending_attempt_id FROM reserve_sync_state").get())
        .toEqual({ pending_attempt_id: "batched" });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_composition").get()).toEqual({ count: 0 });
      await expect(finalizeReserveSuccess(cost.db, "batched")).resolves.toEqual({ finalized: true });
      expect(cost.snapshot()).toMatchObject({ bindingCalls: 2, batchCalls: 2, queries: 6 });
      expect(sqlite.prepare("SELECT fetched_at, attempt_id FROM reserve_composition").get())
        .toEqual({ fetched_at: 1000, attempt_id: "batched" });
    } finally { sqlite.close(); }
  });

  it("rolls back checkpoint and begin together, and rejects stale generation/owner and expired batches", async () => {
    const { sqlite, db } = openSqlite();
    try {
      const checkpoint = await beginLiveReserveCheckpoint(db, {
        slotStartedAt: 1000, invocationId: "owner",
      });
      const start = { ...attemptInput("batched"), checkpoint,
        checkpointProgress: { itemsDone: 0, itemsTotal: 1 }, deadlineMs: Date.now() + 30_000 };
      sqlite.exec(`CREATE TRIGGER reject_begin BEFORE INSERT ON reserve_sync_state
        BEGIN SELECT RAISE(ABORT, 'begin unavailable'); END`);
      await expect(beginReserveSyncAttempt(db, start)).rejects.toThrow("begin unavailable");
      expect(await loadLiveReserveCheckpoint(db, checkpoint)).toMatchObject({ currentDomainAttemptId: null });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_sync_state").get()).toEqual({ count: 0 });
      sqlite.exec("DROP TRIGGER reject_begin");
      for (const denied of [
        { ...checkpoint, invocationId: "late-owner" },
        { ...checkpoint, executionGeneration: checkpoint.executionGeneration + 1 },
      ]) {
        await expect(beginReserveSyncAttempt(db, { ...start, checkpoint: denied })).rejects.toThrow();
      }
      await expect(beginReserveSyncAttempt(db, { ...start, deadlineMs: Date.now() - 1 })).rejects.toThrow("deadline");
      expect(await loadLiveReserveCheckpoint(db, checkpoint)).toMatchObject({ currentDomainAttemptId: null });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_sync_state").get()).toEqual({ count: 0 });
    } finally { sqlite.close(); }
  });

  it("never exposes untracked pending state when the domain begin is a no-op after checkpoint CAS", async () => {
    const { sqlite, db } = openSqlite();
    try {
      const checkpoint = await beginLiveReserveCheckpoint(db, { slotStartedAt: 1000, invocationId: "owner" });
      sqlite.exec(`CREATE TRIGGER ignore_begin BEFORE INSERT ON reserve_sync_state
        BEGIN SELECT RAISE(IGNORE); END`);
      await expect(beginReserveSyncAttempt(db, {
        ...attemptInput("not-started"), checkpoint,
        checkpointProgress: { itemsDone: 0, itemsTotal: 1 },
      })).rejects.toThrow("Reserve attempt start lost checkpoint ownership or deadline");
      // As with the old crash between checkpoint and begin, the only possible
      // partial state is a harmless frontier reference, never an orphan pending.
      expect(await loadLiveReserveCheckpoint(db, checkpoint)).toMatchObject({ currentDomainAttemptId: "not-started" });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_sync_state").get()).toEqual({ count: 0 });
    } finally { sqlite.close(); }
  });

  it("keeps an ambiguously acknowledged begin exactly linked for crash recovery, without publishing success", async () => {
    const { sqlite, db } = openSqlite();
    try {
      const checkpoint = await beginLiveReserveCheckpoint(db, {
        slotStartedAt: 1000, invocationId: "owner",
      });
      const batch = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
        await batch(statements);
        throw new Error("ack lost after commit");
      });
      await expect(beginReserveSyncAttempt(db, {
        ...attemptInput("ambiguous"), checkpoint,
        checkpointProgress: { itemsDone: 0, itemsTotal: 1 },
      })).rejects.toThrow("ack lost after commit");
      expect(await loadLiveReserveCheckpoint(db, checkpoint)).toMatchObject({ currentDomainAttemptId: "ambiguous" });
      expect(sqlite.prepare("SELECT pending_attempt_id, last_success_at FROM reserve_sync_state").get())
        .toEqual({ pending_attempt_id: "ambiguous", last_success_at: null });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_composition").get()).toEqual({ count: 0 });
    } finally { vi.restoreAllMocks(); sqlite.close(); }
  });

  it.each([
    ["waits", 30_000, null, null, 2],
    ["cannot fit", 10_999, null, "10 second window", 4],
    ["expires", 11_000, null, "deadline expired", 1],
    ["aborts", 30_000, "abort", "lease lost", 1],
    ["is displaced", 30_000, "displace", "ownership", 2],
  ] as const)("D1 window refusal of a scheduled begin: %s", async (_name, budgetMs, event, error, calls) => {
    const { sqlite, db } = openSqlite();
    const checkpoint = await beginLiveReserveCheckpoint(db, { slotStartedAt: 1000, invocationId: "owner" });
    vi.useFakeTimers();
    try {
      vi.spyOn(Math, "random").mockReturnValue(1);
      const batch = db.batch.bind(db), opensAt = Date.now() + 10_000, job = new AbortController();
      const spy = vi.spyOn(db, "batch").mockImplementation(async (statements) => {
        if (Date.now() < opensAt) refuseWindow();
        return batch(statements);
      });
      const outcome = beginReserveSyncAttempt(db, {
        ...attemptInput("windowed"), checkpoint,
        checkpointProgress: { itemsDone: 0, itemsTotal: 1 }, deadlineMs: Date.now() + budgetMs,
      }, job.signal).then(() => null, String);
      await vi.advanceTimersByTimeAsync(5_000);
      if (event === "abort") job.abort(new Error("lease lost"));
      if (event === "displace") sqlite.exec("UPDATE worker_scheduled_checkpoints SET execution_generation = 9");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await outcome).toEqual(error && expect.stringContaining(error));
      expect(spy).toHaveBeenCalledTimes(calls);
      expect(sqlite.prepare("SELECT pending_attempt_id id, last_attempted_at at FROM reserve_sync_state").all())
        .toEqual(error ? [] : [{ id: "windowed", at: 1_000 }]);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); sqlite.close(); }
  });

  it("paginates large prunes into multiple capped DELETE statements", async () => {
    // Each DELETE call returns `batchSize` until the table drains, then a final
    // partial batch signals completion. Total 650 composition rows + 230 attempt rows.
    const compositionCounts = [100, 100, 100, 100, 100, 100, 50];
    const attemptCounts = [100, 100, 30];
    let compositionIdx = 0;
    let attemptIdx = 0;
    const history: Array<{ sql: string; binds: unknown[] }> = [];

    const db = makeNoopD1({
      prepare: (sql: string) => ({
        sql,
        bind: (...binds: unknown[]) => ({
          run: async () => {
            history.push({ sql, binds });
            if (sql.includes("reserve_composition_history")) {
              const changes = compositionCounts[compositionIdx++] ?? 0;
              return { success: true, meta: { changes } };
            }
            if (sql.includes("reserve_sync_attempt_history")) {
              const changes = attemptCounts[attemptIdx++] ?? 0;
              return { success: true, meta: { changes } };
            }
            return { success: true, meta: { changes: 0 } };
          },
        }),
      }),
    });

    const result = await pruneLiveReserveHistory(db, 10_000, {
      retentionSec: 1_000,
      batchSize: 100,
      maxBatches: 10,
    });
    expect(result.compositionHistoryDeleted).toBe(650);
    expect(result.attemptHistoryDeleted).toBe(230);
    expect(result.truncated).toBe(false);
    expect(history.length).toBe(compositionCounts.length + attemptCounts.length);
    for (const entry of history) {
      expect(entry.binds[entry.binds.length - 1]).toBe(100);
    }
  });

  it("stops at the configured batch budget and reports truncation", async () => {
    const db = makeNoopD1({
      prepare: (sql: string) => ({
        bind: () => ({
          run: async () => ({
            success: true,
            meta: { changes: sql.includes("reserve_") ? 100 : 0 },
          }),
        }),
      }),
    });

    const result = await pruneLiveReserveHistory(db, 10_000, {
      retentionSec: 1_000,
      batchSize: 100,
      maxBatches: 2,
    });

    expect(result).toMatchObject({
      compositionHistoryDeleted: 200,
      attemptHistoryDeleted: 200,
      truncated: true,
    });
  });
});

describe("live-reserves-store", () => {

  it("fences late attempts by fetched timestamp and stored attempt identity", async () => {
    using sqlite = openSqlite().sqlite;
    const db = createSqliteD1(sqlite);
    const readComposition = () =>
      sqlite
        .prepare("SELECT fetched_at, attempt_id FROM reserve_composition WHERE stablecoin_id = ?")
        .get("iusd-infinifi");
    const finalize = async (attemptId: string, fetchedAt: number) => {
      await beginReserveSyncAttempt(db, attemptInput(attemptId));
      return finalizeReserveSuccess(db, attemptId, {
        composition: { fetchedAt },
        syncState: { lastSuccessAt: fetchedAt, lastSuccessAttemptId: attemptId },
      });
    };

    await expect(finalize("attempt-authoritative", 1_000)).resolves.toEqual({ finalized: true });
    for (const [attemptId, fetchedAt] of [["attempt-older", 900], ["attempt-equal", 1_000]] as const) {
      await expect(finalize(attemptId, fetchedAt)).resolves.toEqual({ finalized: false });
      expect(readComposition()).toEqual({ fetched_at: 1_000, attempt_id: "attempt-authoritative" });
    }
    await expect(finalize("attempt-newer", 1_100)).resolves.toEqual({ finalized: true });
    expect(readComposition()).toEqual({ fetched_at: 1_100, attempt_id: "attempt-newer" });
    sqlite.prepare("UPDATE reserve_composition SET attempt_id = NULL WHERE stablecoin_id = ?").run("iusd-infinifi");
    await expect(finalize("attempt-equal-legacy", 1_100)).resolves.toEqual({ finalized: true });
    expect(readComposition()).toEqual({ fetched_at: 1_100, attempt_id: "attempt-equal-legacy" });
  });


  it("accepts an ambiguous committed failure write only after readback", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    await beginReserveSyncAttempt(db, attemptInput("attempt-ambiguous-failure"));
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      await batch(statements);
      throw new Error("Network connection lost");
    });

    await expect(finalizeReserveSyncAttempt(
      db,
      reserveSyncStateInput("attempt-ambiguous-failure", {
        lastStatus: "error",
        lastError: "provider failed",
      }),
    )).resolves.toEqual({ finalized: true });

    expect(sqlite.prepare(
      "SELECT status, COUNT(*) AS n FROM reserve_sync_attempt_history WHERE attempt_id = ?",
    ).all("attempt-ambiguous-failure")).toEqual([{ status: "error", n: 1 }]);
    expect(sqlite.prepare(
      "SELECT pending_attempt_id, last_status FROM reserve_sync_state WHERE stablecoin_id = ?",
    ).get("iusd-infinifi")).toEqual({ pending_attempt_id: null, last_status: "error" });
  });

  it("publishes neither canonical row past the deadline and both rows inside it", async () => {
    const { createSqliteD1 } = await import("@shared/test-utils/sqlite-d1");

    const expiredSqlite = openSqlite().sqlite;
    try {
      const expiredDb = createSqliteD1(expiredSqlite);
      const expiredAttemptId = "attempt-expired";
      await beginReserveSyncAttempt(expiredDb, attemptInput(expiredAttemptId));

      const expiredResult = await finalizeReserveSuccess(expiredDb, expiredAttemptId, {
        finalizeDeadlineMs: Date.now() - 60_000,
      });

      expect(expiredResult).toEqual({ finalized: false });
      expect(
        expiredSqlite.prepare("SELECT attempt_id FROM reserve_composition WHERE stablecoin_id = ?")
          .get("iusd-infinifi"),
      ).toBeUndefined();
      expect(
        expiredSqlite.prepare(
          `SELECT last_success_at, last_success_attempt_id, last_attempt_id, pending_attempt_id
             FROM reserve_sync_state
            WHERE stablecoin_id = ?`,
        ).get("iusd-infinifi"),
      ).toEqual({
        last_success_at: null,
        last_success_attempt_id: null,
        last_attempt_id: expiredAttemptId,
        pending_attempt_id: expiredAttemptId,
      });
    } finally {
      expiredSqlite.close();
    }

    const timelySqlite = openSqlite().sqlite;
    try {
      const timelyDb = createSqliteD1(timelySqlite);
      const timelyAttemptId = "attempt-timely";
      await beginReserveSyncAttempt(timelyDb, attemptInput(timelyAttemptId));

      const timelyResult = await finalizeReserveSuccess(timelyDb, timelyAttemptId, {
        finalizeDeadlineMs: Date.now() + 60_000,
      });

      expect(timelyResult).toEqual({ finalized: true });
      expect(
        timelySqlite.prepare(
          `SELECT c.fetched_at, c.attempt_id,
                  s.last_success_at, s.last_success_attempt_id,
                  s.last_attempt_id, s.pending_attempt_id
             FROM reserve_composition c
             JOIN reserve_sync_state s ON s.stablecoin_id = c.stablecoin_id
            WHERE c.stablecoin_id = ?`,
        ).get("iusd-infinifi"),
      ).toEqual({
        fetched_at: 1_000,
        attempt_id: timelyAttemptId,
        last_success_at: 1_000,
        last_success_attempt_id: timelyAttemptId,
        last_attempt_id: timelyAttemptId,
        pending_attempt_id: null,
      });
    } finally {
      timelySqlite.close();
    }
  });

  it("keeps composition and its success linkage consistent when the deadline is crossed mid-batch", async () => {
    const { sqlite, db } = openSqlite();
    let sqlNowMs = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => sqlNowMs);
    sqlite.function("julianday", (_when: unknown) => sqlNowMs / 86_400_000 + 2_440_587.5);
    sqlite.function("advance_reserve_clock", () => {
      sqlNowMs += 60_000;
      return 0;
    });
    try {
      await beginReserveSyncAttempt(db, attemptInput("attempt-before"));
      await expect(finalizeReserveSuccess(db, "attempt-before", {
        composition: { fetchedAt: 1_000 },
        syncState: { lastAttemptedAt: 1_000, lastSuccessAt: 1_000, lastSuccessAttemptId: "attempt-before" },
        finalizeDeadlineMs: sqlNowMs + 30_000,
      })).resolves.toEqual({ finalized: true });

      await beginReserveSyncAttempt(db, attemptInput("attempt-late"));
      const late = {
        composition: { fetchedAt: 2_000 },
        syncState: { lastAttemptedAt: 2_000, lastSuccessAt: 2_000 },
      };
      vi.spyOn(db, "batch").mockImplementationOnce(async () => {
        sqlNowMs += 60_000;
        throw Error("D1 DB is overloaded");
      });
      expect(await finalizeReserveSuccess(db, "attempt-late", {
        ...late, finalizeDeadlineMs: sqlNowMs + 30_000,
      })).toEqual({ finalized: false });
      // The write costs enough wall-clock time to cross the finalize deadline
      // while the success batch is in flight.
      sqlite.exec(`CREATE TRIGGER advance_reserve_clock
        AFTER UPDATE ON reserve_composition
        BEGIN
          SELECT advance_reserve_clock();
        END`);

      const result = await finalizeReserveSuccess(db, "attempt-late", {
        ...late, finalizeDeadlineMs: sqlNowMs + 30_000,
      });
      sqlite.exec("DROP TRIGGER advance_reserve_clock");

      const composition = sqlite
        .prepare("SELECT fetched_at, attempt_id FROM reserve_composition WHERE stablecoin_id = ?")
        .get("iusd-infinifi") as { fetched_at: number; attempt_id: string | null };
      const syncState = await getReserveSyncState(db, "iusd-infinifi");
      // Both success statements share one clock decision: composition can never
      // commit while its success linkage is gated off.
      expect(composition.attempt_id).toBe(syncState?.lastSuccessAttemptId ?? null);
      expect(composition.fetched_at).toBe(syncState?.lastSuccessAt ?? null);
      expect(hasConsistentSnapshotState(syncState, {
        fetchedAt: composition.fetched_at,
        attemptId: composition.attempt_id,
      })).toBe(true);
      if (!result.finalized) {
        expect(composition).toMatchObject({ fetched_at: 1_000, attempt_id: "attempt-before" });
      }
    } finally {
      vi.restoreAllMocks();
      sqlite.close();
    }
  });

  it("treats an ambiguous success finalization batch error as finalized when authoritative readback matches the attempt", async () => {
    const db = mockD1([
      matchRows("UPDATE reserve_sync_state", [], { throwError: new Error("D1_ERROR: exceeded maximum duration") }),
      matchFirst("JOIN reserve_sync_state", { finalized: 1 }),
    ]);
    const attemptId = "attempt-readback-error";

    const result = await finalizeReserveSuccess(db, attemptId);

    expect(result.finalized).toBe(true);
  });

  it("rolls authority and both histories back when either history insert fails", async () => {
    for (const table of ["reserve_composition_history", "reserve_sync_attempt_history"]) {
      const { sqlite: handle, db } = openSqlite();
      using sqlite = handle;
      await beginReserveSyncAttempt(db, attemptInput("history-failure"));
      sqlite.exec(`CREATE TRIGGER reject_history BEFORE INSERT ON ${table}
          BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
      await expect(finalizeReserveSuccess(db, "history-failure")).rejects.toThrow("history unavailable");
      expect(sqlite.prepare("SELECT * FROM reserve_composition").all()).toEqual([]);
      expect(sqlite.prepare("SELECT * FROM reserve_composition_history").all()).toEqual([]);
      expect(sqlite.prepare("SELECT * FROM reserve_sync_attempt_history").all()).toEqual([]);
      expect(sqlite.prepare("SELECT pending_attempt_id, last_success_at FROM reserve_sync_state").get())
        .toEqual({ pending_attempt_id: "history-failure", last_success_at: null });
    }
  });

  it("requires the complete authority invariant for ambiguous-write readback", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    await beginReserveSyncAttempt(db, attemptInput("authoritative"));
    await finalizeReserveSuccess(db, "authoritative");
    const readback = () => didReserveSyncSuccessBecomeAuthoritative(db, "iusd-infinifi", 1000, "authoritative");
    expect(await readback()).toBe(true);
    expect(await buildReserveAttemptAuthoritativeReadbackStatement(db, "iusd-infinifi", "authoritative").first<{ finalized: number }>())
      .toEqual({ finalized: 1 });
    expect(await buildReserveAttemptAuthoritativeReadbackStatement(db, "iusd-infinifi", "other").first())
      .toBeNull();
    for (const mutation of [
      "UPDATE reserve_sync_state SET last_success_at = 999",
      "UPDATE reserve_sync_state SET last_attempt_id = 'other'",
      "UPDATE reserve_sync_state SET last_success_attempt_id = 'other'",
      "UPDATE reserve_sync_state SET pending_attempt_id = 'other'",
      "UPDATE reserve_composition SET attempt_id = 'other'",
      "UPDATE reserve_composition SET fetched_at = 999",
    ]) {
      sqlite.exec("SAVEPOINT inconsistent");
      sqlite.exec(mutation);
      expect(await readback()).toBe(false);
      sqlite.exec("ROLLBACK TO inconsistent; RELEASE inconsistent");
    }
  });

  it("preserves history rows referenced by the current attempt closure past the age cutoff", async () => {
    using sqlite = openSqlite().sqlite;
    sqlite.exec(`
        INSERT INTO reserve_composition (stablecoin_id, slices, fetched_at, source, attempt_id)
          VALUES ('usdo-openeden', '[]', 1000, 'adapter', 'attempt-old-current');
        INSERT INTO reserve_sync_state
          (stablecoin_id, adapter_key, breaker_key, last_status, last_attempt_id, pending_attempt_id)
          VALUES ('usdo-openeden', 'adapter', 'adapter', 'ok', 'attempt-old-current', NULL);
        INSERT INTO reserve_composition_history
          (stablecoin_id, fetched_at, adapter_key, slices, attempt_id)
          VALUES
            ('usdo-openeden', 1000, 'adapter', '[]', 'attempt-old-current'),
            ('usdo-openeden', 900, 'adapter', '[]', 'attempt-old-unreferenced');
        INSERT INTO reserve_sync_attempt_history
          (stablecoin_id, attempted_at, adapter_key, breaker_key, status, attempt_id)
          VALUES
            ('usdo-openeden', 1000, 'adapter', 'adapter', 'ok', 'attempt-old-current'),
            ('usdo-openeden', 900, 'adapter', 'adapter', 'ok', 'attempt-old-unreferenced'),
            ('usdo-openeden', 9500, 'adapter', 'adapter', 'ok', 'attempt-recent');
      `);

    const db = createSqliteD1(sqlite);
    const prepare = vi.spyOn(db, "prepare");
    const result = await pruneLiveReserveHistory(db, 10_000, {
      retentionSec: 1_000,
    });

    expect(result.compositionHistoryDeleted).toBe(1);
    expect(result.attemptHistoryDeleted).toBe(1);
    const sql = prepare.mock.calls.find(([sql]) => sql.startsWith("DELETE FROM reserve_sync_attempt_history"))![0];
    expect(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.match(/\?/g)!.length).fill(9000))
      .map((row) => row.detail).join("\n")).toContain("idx_reserve_sync_attempt_history_time (attempted_at<?)");
    const compositionLeft = sqlite
      .prepare("SELECT attempt_id FROM reserve_composition_history ORDER BY attempt_id")
      .all() as Array<{ attempt_id: string }>;
    expect(compositionLeft.map((row) => row.attempt_id)).toEqual(["attempt-old-current"]);
    const attemptsLeft = sqlite
      .prepare("SELECT attempt_id FROM reserve_sync_attempt_history ORDER BY attempt_id")
      .all() as Array<{ attempt_id: string }>;
    expect(attemptsLeft.map((row) => row.attempt_id)).toEqual(["attempt-old-current", "attempt-recent"]);
  });
});

describe("cleanupStaleLiveReserveArtifacts", () => {
  const deletes = ["reserve_sync_state", "reserve_composition", "cache WHERE key"]
    .map((table) => ({ match: `DELETE FROM ${table}`, rows: [], runMeta: { changes: 1 } }));
  it("chunks deletes below the bind limit", async () => {
    const staleIds = Array.from({ length: D1_SAFE_IN_CLAUSE_BIND_LIMIT + 11 }, (_, index) => `stale-${index}`);
    const staleBreakerKeys = staleIds.map((id) => `circuit:live-reserves:${id}`);
    const db = mockSharedD1([
      matchRows("SELECT stablecoin_id FROM reserve_sync_state", staleIds.map((stablecoin_id) => ({ stablecoin_id }))),
      matchRows("SELECT stablecoin_id FROM reserve_composition", staleIds.map((stablecoin_id) => ({ stablecoin_id }))),
      matchRows("SELECT key FROM cache WHERE key >= 'circuit:live-reserves:'", staleBreakerKeys.map((key) => ({ key }))),
      ...deletes,
    ]);

    const result = await cleanupStaleLiveReserveArtifacts(db, [], new Set());

    expect(result).toEqual({
      syncStateDeleted: 2,
      compositionDeleted: 2,
      breakerCacheDeleted: 2,
    });

    const deleteRows = db.getHistory().filter((entry) => entry.sql.includes("DELETE FROM"));
    expect(deleteRows).toHaveLength(6);
    expect(Math.max(...deleteRows.map((entry) => entry.binds.length))).toBeLessThanOrEqual(
      D1_SAFE_IN_CLAUSE_BIND_LIMIT,
    );
  });

  it("deletes only stale identities", async () => {
    const db = mockSharedD1([
      { match: "SELECT stablecoin_id FROM reserve_sync_state", rows: [{ stablecoin_id: "active" }, { stablecoin_id: "stale" }] },
      { match: "SELECT stablecoin_id FROM reserve_composition", rows: [{ stablecoin_id: "active" }, { stablecoin_id: "stale" }] },
      matchRows("SELECT key FROM cache WHERE key >=", [
        { key: "circuit:live-reserves:active" }, { key: "circuit:live-reserves:stale" },
      ]),
      ...deletes,
    ]);

    expect(await cleanupStaleLiveReserveArtifacts(db, ["active"], new Set(["live-reserves:active"])))
      .toEqual({ syncStateDeleted: 1, compositionDeleted: 1, breakerCacheDeleted: 1 });
    expect(db.getHistory().filter(({ sql }) => sql.includes("DELETE FROM")).map(({ binds }) => binds))
      .toEqual([["stale"], ["stale"], ["circuit:live-reserves:stale"]]);
  });
});

describe("pruneLiveReserveHistory limits", () => {
  it.each(["deadline", "batch-budget"] as const)(
    "resumes history after %s exhaustion",
    async (limit) => {
      const { sqlite: handle, db } = openSqlite();
      using sqlite = handle;
      sqlite.exec(`
          INSERT INTO reserve_composition_history
            (stablecoin_id, fetched_at, adapter_key, slices, attempt_id)
            VALUES ('usdo-openeden', 1000, 'adapter', '[]', 'old-1'),
                   ('usdo-openeden', 1001, 'adapter', '[]', 'old-2');
          INSERT INTO reserve_sync_attempt_history
            (stablecoin_id, attempted_at, adapter_key, breaker_key, status, attempt_id)
            VALUES ('usdo-openeden', 1000, 'adapter', 'adapter', 'ok', 'old-1'),
                   ('usdo-openeden', 1001, 'adapter', 'adapter', 'ok', 'old-2');
        `);
      const deleted = limit === "deadline" ? 0 : 1;
      expect(await pruneStoredReserveHistory(db, 10_000, {
        retentionSec: 1_000, batchSize: 1, maxBatches: 1,
        ...(limit === "deadline" ? { deadlineMs: Date.now() - 1 } : {}),
      })).toEqual({
        cutoff: 9_000, compositionHistoryDeleted: deleted,
        attemptHistoryDeleted: deleted, truncated: true,
      });
      const tables = ["reserve_composition_history", "reserve_sync_attempt_history"];
      for (const table of tables) {
        expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 2 - deleted });
      }

      expect(await pruneStoredReserveHistory(db, 10_000, {
        retentionSec: 1_000, batchSize: 1, maxBatches: 3,
      })).toEqual({
        cutoff: 9_000, compositionHistoryDeleted: 2 - deleted,
        attemptHistoryDeleted: 2 - deleted, truncated: false,
      });
      for (const table of tables) {
        expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
    },
  );
});

describe("reserve attempt authoritative readback", () => {
  it.each([false, true])("preserves failed writes when readback fails: %s", async (unreadable) => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    await beginStoreWriteAttempt(db, attemptInput("pending"));
    const error = new Error("write failed");
    vi.spyOn(db, "batch").mockRejectedValueOnce(error);
    const prepare = db.prepare.bind(db);
    if (unreadable) vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("SELECT 1 AS finalized")) throw new Error("readback failed");
      return prepare(sql);
    });
    await expect(finalizeStoreWriteAttempt(db, reserveSyncStateInput("pending", { lastStatus: "error" })))
      .rejects.toBe(error);
    expect(sqlite.prepare("SELECT pending_attempt_id, last_status FROM reserve_sync_state").get())
      .toEqual({ pending_attempt_id: "pending", last_status: "skipped" });
    expect(sqlite.prepare("SELECT * FROM reserve_sync_attempt_history").all()).toEqual([]);
  });

  it("requires matching published snapshot authority", async () => {
    const { sqlite: handle, db } = openSqlite();
    using sqlite = handle;
    await beginStoreWriteAttempt(db, attemptInput("failed-attempt"));
    expect(await didReserveSyncAttemptBecomeAuthoritative(db, "iusd-infinifi", "failed-attempt")).toBe(false);

    expect(await finalizeStoreWriteAttempt(db, reserveSyncStateInput("failed-attempt", {
      lastStatus: "error", lastError: "adapter unavailable",
    }))).toEqual({ finalized: true });
    expect(await didReserveSyncAttemptBecomeAuthoritative(db, "iusd-infinifi", "failed-attempt")).toBe(false);
    expect(sqlite.prepare("SELECT pending_attempt_id, last_status FROM reserve_sync_state").get())
      .toEqual({ pending_attempt_id: null, last_status: "error" });

    await beginStoreWriteAttempt(db, attemptInput("successful-attempt"));
    expect(await finalizeReserveSuccess(db, "successful-attempt")).toEqual({ finalized: true });
    expect(await didReserveSyncAttemptBecomeAuthoritative(db, "iusd-infinifi", "successful-attempt")).toBe(true);
    expect(await didReserveSyncAttemptBecomeAuthoritative(db, "iusd-infinifi", "failed-attempt")).toBe(false);
    expect(await didReserveSyncAttemptBecomeAuthoritative(db, "usdo-openeden", "successful-attempt")).toBe(false);
  });
});
