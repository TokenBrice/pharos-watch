import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferredPromise } from "./deferred.test-support";
import { makeSqliteD1, mockRepairD1, type SqliteD1 } from "./repair-tasks.test-support";
import {
  DDR_REPAIR_RUNNER_BACKOFF_SEC_V1,
  DDR_REPAIR_RUNNER_BATCH_LIMIT_V1,
  loadDdrRepairDebtDetails,
  runWorkerRepairTaskRunner,
  syncDdrRepairDebtTasks,
} from "../repair-tasks";
import { runCronSentinelSources } from "../../cron/cron-sentinel-result";
import { DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1 } from "../depeg-resolver-incident-store";

const NOW = 1_775_900_000;
const INCIDENT_KEY = "ddr2:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KIND = "ddr-repair-required-event";
const TASK_42 = `repair:${KIND}:42`;
const READ_TASK_OUTCOME = "SELECT state, locked_by, locked_until, next_attempt_at, last_error, closed_at FROM worker_repair_tasks WHERE task_id = ?";
const READ_REPAIRED_INCIDENT = "SELECT current_event_id, current_started_at FROM depeg_resolver_incidents WHERE incident_key = ?";
const runRepairs = (db: D1Database, nowSec = NOW) => runWorkerRepairTaskRunner(db, { nowSec });
const countOf = (db: SqliteD1, sql: string, ...args: (string | number)[]) =>
  db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${sql}`).get(...args);

function seedNaturalPredecessorFixture(
  db: SqliteD1,
  options: { includeRevision?: boolean; priorAuth?: boolean; priorFlapMemberCount?: number } = {},
): void {
  const { includeRevision = true, priorAuth = false, priorFlapMemberCount = 0 } = options;
  const flapMembers = Array.from({ length: priorFlapMemberCount }, (_, index) => {
    const eventId = 200 + index;
    const startedAt = NOW - 6900 + index * 180;
    return `
      INSERT INTO depeg_events
        (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps,
         started_at, ended_at, start_price, peak_price, recovery_price, peg_reference, source)
      VALUES (${eventId}, 'cngn-compliant-naira', 'cNGN', 'peggedNGN', 'below', -150,
              ${startedAt}, ${startedAt + 90}, 0.985, 0.985, 0.986, 1, 'live');
      INSERT INTO depeg_resolver_incident_event_links
        (incident_key, event_id, relation, repair_authorization_id, linked_at, note)
      VALUES ('${INCIDENT_KEY}', ${eventId}, 'observed', NULL, ${startedAt + 90}, 'flap member');`;
  }).join("\n");
  const priorAuthSql = priorAuth ? `
    INSERT INTO depeg_resolver_event_repair_authorizations
      (id, event_id, incident_key, operation, columns_json, required_revision_id, required_erratum_id,
       reason, created_at, expires_at, created_by)
    VALUES
      (1, 41, '${INCIDENT_KEY}', 'incident_link', '["event_id","incident_key","relation"]', NULL, NULL,
       'prior link authorization', ${NOW - 1100}, 4102444800, 'fixture'),
      (2, 41, '${INCIDENT_KEY}', 'incident_current_update', '["current_event_id","current_started_at"]', NULL, NULL,
       'prior pointer authorization', ${NOW - 1100}, 4102444800, 'fixture');
    INSERT INTO depeg_resolver_event_repair_authorization_consumptions
      (authorization_id, event_id, incident_key, operation, consumed_at, consumer)
    VALUES
      (1, 41, '${INCIDENT_KEY}', 'incident_link', ${NOW - 1100}, 'fixture'),
      (2, 41, '${INCIDENT_KEY}', 'incident_current_update', ${NOW - 1100}, 'fixture');` : "";
  const linkAuth = priorAuth ? "1" : "NULL";
  const linkNote = priorAuth ? "prior safe repair" : "natural adoption";
  db.sqlite.exec(`
    INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps,
       started_at, ended_at, start_price, peak_price, recovery_price, peg_reference, source)
    VALUES
      (40, 'cngn-compliant-naira', 'cNGN', 'peggedNGN', 'below', -150, ${NOW - 7200}, ${NOW - 7100}, 0.985, 0.985, 0.986, 1, 'live'),
      (41, 'cngn-compliant-naira', 'cNGN', 'peggedNGN', 'below', -150, ${NOW - 1800}, ${NOW - 1200}, 0.985, 0.985, 0.986, 1, 'live'),
      (42, 'cngn-compliant-naira', 'cNGN', 'peggedNGN', 'below', -150, ${NOW - 600}, NULL, 0.985, 0.985, NULL, 1, 'live');
    INSERT INTO depeg_resolver_incident_event_links
      (incident_key, event_id, relation, repair_authorization_id, linked_at, note)
    VALUES
      ('${INCIDENT_KEY}', 40, 'observed', NULL, ${NOW - 7000}, 'initial'),
      ('${INCIDENT_KEY}', 41, 'repair_replacement', ${linkAuth}, ${NOW - 1100}, '${linkNote}');
    ${flapMembers}
    INSERT INTO depeg_resolver_incidents
      (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id,
       first_started_at, current_started_at, first_observed_peak_bucket_bps, incident_state,
       superseded_by_incident_key, source_fingerprint, created_at, updated_at)
    VALUES
      ('${INCIDENT_KEY}', 'cngn-compliant-naira', 'NGN', 'below', 40, 41,
       ${NOW - 7200}, ${NOW - 1800}, 150, 'active', NULL, '${"a".repeat(64)}', ${NOW - 7000}, ${NOW - 1100});
    ${priorAuthSql}
    ${includeRevision ? `
      INSERT INTO depeg_resolver_incident_revisions
        (incident_key, previous_event_id, current_event_id, reason, repair_authorization_id, erratum_id, created_at, created_by)
      VALUES ('${INCIDENT_KEY}', 40, 41, '${linkNote}', ${priorAuth ? "2" : "NULL"}, NULL, ${NOW - 1100}, 'fixture');` : ""}
    INSERT INTO worker_repair_tasks
      (task_id, kind, subject_id, priority, state, attempt_count, payload_json, created_at, updated_at)
    VALUES ('${TASK_42}', '${KIND}', '42', 50, 'open', 0,
            '{"eventId":42,"reason":"explicit repair required"}', ${NOW - 600}, ${NOW - 600});
  `);
}

function seedTasks(
  db: SqliteD1,
  rows: Array<{
    taskId?: string;
    subjectId: string;
    priority?: number;
    state: string;
    attemptCount?: number;
    nextAttemptAt?: number | null;
    lockedBy?: string | null;
    lockedUntil?: number | null;
    payload?: string;
    createdAt?: number;
    updatedAt?: number;
  }>,
) {
  const stmt = db.sqlite.prepare(
    `INSERT INTO worker_repair_tasks
      (task_id, kind, subject_id, priority, state, attempt_count, next_attempt_at, locked_by, locked_until,
       payload_json, created_at, updated_at)
     VALUES (?, '${KIND}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.taskId ?? `repair:${KIND}:${r.subjectId}`,
      r.subjectId, r.priority ?? 50, r.state, r.attemptCount ?? 0,
      r.nextAttemptAt ?? null, r.lockedBy ?? null, r.lockedUntil ?? null,
      r.payload ?? `{"eventId":${r.subjectId}}`, r.createdAt ?? NOW - 100, r.updatedAt ?? r.createdAt ?? NOW - 100,
    );
  }
}

function expectSingleRepair(result: { metadata?: string }, outcome: {
  autoRepairCount: number; closed: number; deferred: number; failed: number;
}) {
  expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ claimed: 1, ...outcome });
}

describe("repair tasks", () => {
  const openDbs: SqliteD1[] = [];
  const openDb = () => {
    const db = makeSqliteD1();
    openDbs.push(db);
    return db;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of openDbs.splice(0)) db.close();
  });

  it("surfaces a missing mandatory repair-task table from the runner", async () => {
    const db = mockRepairD1([
      { match: "COUNT(*) AS due_count", rows: [], throwError: new Error("D1_ERROR: no such table: worker_repair_tasks") },
    ]);
    await expect(runRepairs(db)).rejects.toThrow("D1_ERROR: no such table: worker_repair_tasks");
  });

  it("syncs current DDR repair tasks and closes stale DDR tasks", async () => {
    const db = openDb();
    await syncDdrRepairDebtTasks(db, [{ eventId: 41, reason: "obsolete" }], NOW - 100);
    const result = await syncDdrRepairDebtTasks(db, [
      { eventId: 42, reason: "incident-conflict" },
      { eventId: 43, reason: "incident-conflict" },
      { eventId: 42, reason: "updated-conflict" },
    ], NOW);

    expect(result).toEqual({ upserted: 3, closed: 1 });
    expect(db.sqlite.prepare("SELECT subject_id, state, payload_json, closed_at FROM worker_repair_tasks ORDER BY subject_id").all()).toEqual([
      { subject_id: "41", state: "closed", payload_json: '{"eventId":41,"reason":"obsolete"}', closed_at: NOW },
      { subject_id: "42", state: "open", payload_json: '{"eventId":42,"reason":"updated-conflict"}', closed_at: null },
      { subject_id: "43", state: "open", payload_json: '{"eventId":43,"reason":"incident-conflict"}', closed_at: null },
    ]);
  });

  it.each([0, 96, 97, 101])(
    "reconciles %i active subjects within D1's bind limit without closing active debt",
    async (eventCount) => {
      const db = openDb();
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        const bind = statement.bind.bind(statement);
        vi.spyOn(statement, "bind").mockImplementation((...values) => {
          if (values.length > 100) throw new Error("D1_ERROR: too many SQL variables");
          return bind(...values);
        });
        return statement;
      });
      await syncDdrRepairDebtTasks(db, [{ eventId: 999, reason: "obsolete" }], NOW - 100);
      const events = Array.from({ length: eventCount }, (_, index) => ({ eventId: index + 1, reason: "still-quarantined" }));

      await expect(syncDdrRepairDebtTasks(db, events, NOW)).resolves.toEqual({ upserted: eventCount, closed: 1 });
      expect(db.sqlite.prepare("SELECT subject_id FROM worker_repair_tasks WHERE state = 'open' ORDER BY CAST(subject_id AS INTEGER)").all())
        .toEqual(events.map((event) => ({ subject_id: String(event.eventId) })));
      expect(db.sqlite.prepare("SELECT state, closed_at, updated_at FROM worker_repair_tasks WHERE subject_id = '999'").get())
        .toEqual({ state: "closed", closed_at: NOW, updated_at: NOW });
    },
  );

  it("rejects failed reconciliation even after current debt was upserted", async () => {
    const db = openDb();
    await syncDdrRepairDebtTasks(db, [{ eventId: 999, reason: "obsolete" }], NOW - 100);
    db.sqlite.exec(`CREATE TEMP TRIGGER reject_repair_closure BEFORE UPDATE ON worker_repair_tasks
      WHEN NEW.state = 'closed' BEGIN SELECT RAISE(ABORT, 'closure failed'); END;`);

    await expect(syncDdrRepairDebtTasks(db, [{ eventId: 42, reason: "still-quarantined" }], NOW)).rejects.toThrow("closure failed");
    expect(db.sqlite.prepare("SELECT subject_id, state FROM worker_repair_tasks ORDER BY CAST(subject_id AS INTEGER)").all())
      .toEqual([{ subject_id: "42", state: "open" }, { subject_id: "999", state: "open" }]);
  });

  it("preserves claimed tasks and failed backoff while reconciling obsolete repair debt", async () => {
    const db = openDb();
    seedTasks(db, [
      { subjectId: "1", state: "claimed", attemptCount: 1, lockedBy: "runner", lockedUntil: NOW + 900 },
      { subjectId: "2", state: "failed", attemptCount: 1, nextAttemptAt: NOW + 900 },
      { subjectId: "3", state: "failed", attemptCount: 1, nextAttemptAt: NOW - 1 },
      { subjectId: "4", state: "open" },
      { subjectId: "5", state: "failed", attemptCount: 1, nextAttemptAt: NOW + 900 },
      { subjectId: "6", state: "closed", attemptCount: 1 },
      { subjectId: "7", state: "deferred", attemptCount: 1 },
    ]);

    expect(await syncDdrRepairDebtTasks(db, [
      { eventId: 5, reason: "still-ambiguous" },
      { eventId: 6, reason: "reopened" },
    ], NOW)).toEqual({ upserted: 2, closed: 3 });
    expect(db.sqlite.prepare("SELECT subject_id, state, next_attempt_at FROM worker_repair_tasks ORDER BY subject_id").all()).toEqual([
      { subject_id: "1", state: "claimed", next_attempt_at: null },
      { subject_id: "2", state: "failed", next_attempt_at: NOW + 900 },
      { subject_id: "3", state: "closed", next_attempt_at: NOW - 1 },
      { subject_id: "4", state: "closed", next_attempt_at: null },
      { subject_id: "5", state: "failed", next_attempt_at: NOW + 900 },
      { subject_id: "6", state: "open", next_attempt_at: null },
      { subject_id: "7", state: "closed", next_attempt_at: null },
    ]);
  });

  it("returns an empty DDR detail projection when no active task rows exist", async () => {
    const db = openDb();
    const empty = { checkedAt: null, count: 0, events: [], eventsTruncated: false };
    await expect(loadDdrRepairDebtDetails(db)).resolves.toEqual(empty);
    await syncDdrRepairDebtTasks(db, [1, 2].map((eventId) => ({ eventId, reason: "ignored" })), 1);
    db.sqlite.exec("UPDATE worker_repair_tasks SET state = 'closed' WHERE subject_id = '1'; UPDATE worker_repair_tasks SET kind = 'other' WHERE subject_id = '2'");
    await expect(loadDdrRepairDebtDetails(db)).resolves.toEqual(empty);
  });

  it("bounds the detail page while aggregating every active task", async () => {
    const db = openDb();
    seedTasks(db, [
      ...Array.from({ length: 30 }, (_, i) => {
        const id = 30 - i;
        return { taskId: `task:${id}`, subjectId: String(id), state: "open", payload: JSON.stringify({ reason: `reason-${id}` }), updatedAt: NOW - 30 + id };
      }),
      { taskId: "closed", subjectId: "0", state: "closed", payload: '{"reason":"closed"}', createdAt: NOW, updatedAt: NOW + 100 },
    ]);
    await expect(loadDdrRepairDebtDetails(db)).resolves.toEqual({
      checkedAt: NOW, count: 30,
      events: Array.from({ length: 25 }, (_, index) => ({ eventId: index + 1, reason: `reason-${index + 1}` })),
      eventsTruncated: true,
    });
  });

  it("omits malformed details without hiding active debt", async () => {
    const db = openDb();
    seedTasks(db, [
      { taskId: "valid", subjectId: "3", state: "open", payload: '{"reason":"valid"}', createdAt: NOW },
      { taskId: "json", subjectId: "1", state: "failed", payload: "{", createdAt: NOW },
      { taskId: "fraction", subjectId: "2.5", state: "deferred", payload: '{"reason":"invalid"}', createdAt: NOW },
    ]);
    await expect(loadDdrRepairDebtDetails(db)).resolves.toEqual({
      checkedAt: NOW, count: 3, events: [{ eventId: 3, reason: "valid" }], eventsTruncated: true,
    });
  });

  it("reports an empty execution run without claiming rows", async () => {
    const db = mockRepairD1([
      { match: "COUNT(*) AS due_count", rows: [], first: { due_count: 2 } },
      { match: "COUNT(*) AS stale_claim_count", rows: [], first: { stale_claim_count: 1 } },
    ]);

    const result = await runRepairs(db);
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      mode: "execute", enabled: true, dueCount: 2, staleClaimCount: 1, claimed: 0, autoRepairCount: 0,
    });
    expect(db.getHistory().find((entry) => entry.sql.includes("COUNT(*) AS due_count"))?.binds).toEqual([NOW]);
    expect(db.getHistory().some((entry) => entry.sql.includes("SET state = 'claimed'"))).toBe(false);
  });

  it("gates claims behind the kill switch while keeping backlog counts observable", async () => {
    const db = openDb();
    await syncDdrRepairDebtTasks(db, [1, 2, 3].map((eventId) => ({ eventId, reason: "repair" })), 1);
    db.sqlite.exec("UPDATE worker_repair_tasks SET state = 'claimed', locked_by = 'old', locked_until = 1 WHERE subject_id = '3'");
    const rows = () => db.sqlite.prepare("SELECT * FROM worker_repair_tasks ORDER BY task_id").all();
    const before = rows();
    const result = await runWorkerRepairTaskRunner(db, { nowSec: NOW, enabled: false });
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      mode: "disabled", enabled: false, skipped: "kill-switch",
      dueCount: 2, staleClaimCount: 1, claimed: 0, autoRepairCount: 0,
    });
    expect(rows()).toEqual(before);
  });

  it("claims due deferred, failed, and stale rows through SQLite lease transitions", async () => {
    const db = openDb();
    seedTasks(db, [
      { subjectId: "1", state: "deferred", attemptCount: 1, nextAttemptAt: NOW - 1, createdAt: NOW - 300 },
      { subjectId: "2", state: "failed", attemptCount: 2, nextAttemptAt: NOW - 1, createdAt: NOW - 200 },
      { subjectId: "3", state: "claimed", attemptCount: 3, lockedBy: "old-owner", lockedUntil: NOW - 1, createdAt: NOW - 100 },
    ]);

    const result = await runRepairs(db);
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      dueCount: 2, staleClaimCount: 1, claimed: 3, deferred: 3, failed: 0,
    });
    expect(db.sqlite.prepare(
      "SELECT subject_id, state, attempt_count, next_attempt_at, locked_by, locked_until, last_error FROM worker_repair_tasks ORDER BY subject_id",
    ).all()).toEqual([1, 2, 3].map((id) => ({
      subject_id: String(id), state: "deferred", attempt_count: id + 1,
      next_attempt_at: NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1, locked_by: null, locked_until: null, last_error: "safe-class-not-proven",
    })));
  });

  it("rotates deferred debt fairly so a newer safe repair is not starved by the oldest five", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);
    seedTasks(db, [
      ...[1, 2, 3, 4, 5].map((id) => ({ taskId: `blocked:${id}`, subjectId: String(id), state: "open", createdAt: NOW - 1000 + id })),
      { taskId: "protected", subjectId: "98", state: "claimed", lockedBy: "other-owner", lockedUntil: NOW + 2 * 86400, createdAt: NOW - 2000 },
      { taskId: "not-due", subjectId: "99", state: "open", nextAttemptAt: NOW + 2 * 86400, createdAt: NOW - 2000 },
    ]);

    expect(JSON.parse((await runRepairs(db)).metadata ?? "{}")).toMatchObject({
      claimed: 5, deferred: 5, closed: 0, batchLimit: DDR_REPAIR_RUNNER_BATCH_LIMIT_V1,
    });
    expect(db.sqlite.prepare("SELECT attempt_count FROM worker_repair_tasks WHERE subject_id = '42'").get()).toMatchObject({ attempt_count: 0 });

    expect(JSON.parse((await runRepairs(db, NOW + 86400)).metadata ?? "{}")).toMatchObject({
      claimed: 5, closed: 1, deferred: 4, autoRepairCount: 1, batchLimit: DDR_REPAIR_RUNNER_BATCH_LIMIT_V1,
    });
    expect(db.sqlite.prepare("SELECT state, attempt_count FROM worker_repair_tasks WHERE subject_id = '42'").get())
      .toMatchObject({ state: "closed", attempt_count: 1 });
    expect(db.sqlite.prepare("SELECT current_event_id FROM depeg_resolver_incidents").get()).toMatchObject({ current_event_id: 42 });

    expect(JSON.parse((await runRepairs(db, NOW + 86401)).metadata ?? "{}")).toMatchObject({ claimed: 1, deferred: 1, closed: 0 });
    expect(db.sqlite.prepare("SELECT state, attempt_count FROM worker_repair_tasks WHERE task_id LIKE 'blocked:%'").all())
      .toEqual(Array.from({ length: 5 }, () => ({ state: "deferred", attempt_count: 2 })));
    expect(db.sqlite.prepare("SELECT task_id, state, attempt_count FROM worker_repair_tasks WHERE task_id IN ('protected', 'not-due') ORDER BY task_id").all())
      .toEqual([{ task_id: "not-due", state: "open", attempt_count: 0 }, { task_id: "protected", state: "claimed", attempt_count: 0 }]);
  });

  it("fences a paused batch and finalizer after another runner takes over", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);
    const batch = db.batch.bind(db);
    const firstReady = createDeferredPromise(), releaseFirst = createDeferredPromise();
    const secondReady = createDeferredPromise(), releaseSecond = createDeferredPromise();
    vi.spyOn(db, "batch")
      .mockImplementationOnce(async (statements) => { firstReady.resolve(); await releaseFirst.promise; return batch(statements); })
      .mockImplementationOnce(async (statements) => { secondReady.resolve(); await releaseSecond.promise; return batch(statements); });
    const first = runRepairs(db);
    await firstReady.promise;
    const replacement = runRepairs(db, NOW + 901);
    await secondReady.promise;
    const claim = db.sqlite.prepare(READ_TASK_OUTCOME).get(TASK_42);
    releaseFirst.resolve();
    await first;
    expect(db.sqlite.prepare(READ_TASK_OUTCOME).get(TASK_42)).toEqual(claim);
    expect(countOf(db, "depeg_resolver_event_repair_authorizations WHERE event_id = 42")).toEqual({ count: 0 });
    releaseSecond.resolve();
    expectSingleRepair(await replacement, { autoRepairCount: 1, closed: 1, deferred: 0, failed: 0 });
  });

  it("selects only the five highest-priority due tasks", async () => {
    const db = openDb();
    seedTasks(db, [1, 2, 3, 4, 5, 6].map((id) => ({
      taskId: `task:${id}`, subjectId: String(id), priority: 7 - id, state: "open", createdAt: NOW - id,
    })));
    expect(JSON.parse((await runRepairs(db)).metadata ?? "{}")).toMatchObject({
      claimed: 5, deferred: 5, failed: 0, autoRepairCount: 0, batchLimit: DDR_REPAIR_RUNNER_BATCH_LIMIT_V1,
    });
    expect(db.sqlite.prepare("SELECT subject_id FROM worker_repair_tasks WHERE state = 'deferred' ORDER BY priority").all())
      .toEqual(["6", "5", "4", "3", "2"].map((subject_id) => ({ subject_id })));
    expect(db.sqlite.prepare("SELECT state, attempt_count, updated_at, next_attempt_at FROM worker_repair_tasks WHERE task_id = 'task:1'").get())
      .toEqual({ state: "open", attempt_count: 0, updated_at: NOW - 1, next_attempt_at: null });
  });

  it.each(["candidate-read", "execution-write"] as const)(
    "publishes %s repair exceptions as degraded sentinel evidence with fenced backoff",
    async (failurePoint) => {
      const db = openDb();
      seedNaturalPredecessorFixture(db);
      seedTasks(db, [{ taskId: "unsafe", subjectId: "999", state: "open", createdAt: NOW }]);
      if (failurePoint === "candidate-read") {
        const prepare = db.prepare.bind(db);
        let failed = false;
        vi.spyOn(db, "prepare").mockImplementation((sql) => {
          if (!failed && sql.includes("FROM depeg_events target")) {
            failed = true;
            throw new Error("D1 busy");
          }
          return prepare(sql);
        });
      } else {
        vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("D1 write unavailable"));
      }

      const daily = await runCronSentinelSources(db, "daily", [{ source: "repair-debt", run: () => runRepairs(db) }], NOW);
      expect(daily.status).toBe("degraded");
      expect(JSON.parse(daily.metadata!).sources["repair-debt"]).toMatchObject({
        status: "degraded",
        metadata: { reason: "repair-execution-failed", claimed: 2, failed: 1, deferred: 1, autoRepairCount: 0 },
      });
      expect(db.sqlite.prepare("SELECT state, attempt_count, next_attempt_at, locked_by, locked_until, last_error FROM worker_repair_tasks WHERE subject_id = '42'").get()).toEqual({
        state: "failed", attempt_count: 1, next_attempt_at: NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1,
        locked_by: null, locked_until: null, last_error: "repair-execution-failed",
      });
      expect(db.sqlite.prepare("SELECT state, last_error FROM worker_repair_tasks WHERE task_id = 'unsafe'").get())
        .toEqual({ state: "deferred", last_error: "safe-class-not-proven" });
      const status = await runCronSentinelSources(db, "status", [{ source: "freshness", run: async () => ({ status: "ok" }) }], NOW + 1);
      expect(status.status).toBe("degraded");
      expect(JSON.parse(status.metadata!).sources["repair-debt"]).toMatchObject({
        status: "degraded", observedAt: NOW, metadata: { reason: "repair-execution-failed" },
      });
      const retry = await runRepairs(db, NOW + 1);
      expect(retry.status).toBe("ok");
      expect(JSON.parse(retry.metadata!)).toMatchObject({ claimed: 0, failed: 0 });
    },
  );

  it("repairs a safe fixture task atomically against the append-only DDR tables", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db, { priorAuth: true });

    const result = await runRepairs(db);
    expectSingleRepair(result, { autoRepairCount: 1, closed: 1, deferred: 0, failed: 0 });
    expect(db.sqlite.prepare(READ_REPAIRED_INCIDENT).get(INCIDENT_KEY)).toEqual({ current_event_id: 42, current_started_at: NOW - 600 });
    expect(db.sqlite.prepare("SELECT state, locked_by, locked_until, next_attempt_at FROM worker_repair_tasks WHERE task_id = ?").get(TASK_42))
      .toEqual({ state: "closed", locked_by: null, locked_until: null, next_attempt_at: null });
    expect(countOf(db, "depeg_resolver_incident_event_links WHERE event_id = 42 AND repair_authorization_id IS NOT NULL")).toEqual({ count: 1 });
    expect(countOf(db, "depeg_resolver_incident_revisions WHERE current_event_id = 42 AND repair_authorization_id IS NOT NULL")).toEqual({ count: 1 });
    expect(countOf(db, "depeg_resolver_event_repair_authorization_consumptions WHERE event_id = 42")).toEqual({ count: 2 });
  });

  it("preserves a pending lock audit and defers an otherwise safe repair", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);
    db.sqlite.exec(`INSERT INTO depeg_resolver_lock_opportunity_audit
      (incident_key, event_id, run_at, eligible_at, health_status, action, created_at)
      VALUES ('${INCIDENT_KEY}', 41, ${NOW}, ${NOW}, 'healthy', 'pending', ${NOW})`);
    await runRepairs(db);
    expect(db.sqlite.prepare("SELECT state, last_error FROM worker_repair_tasks WHERE subject_id = '42'").get())
      .toEqual({ state: "deferred", last_error: "safe-class-not-proven" });
    expect(db.sqlite.prepare("SELECT current_event_id FROM depeg_resolver_incidents").all()).toEqual([{ current_event_id: 41 }]);
    expect(db.sqlite.prepare("SELECT event_id, action FROM depeg_resolver_lock_opportunity_audit").all())
      .toEqual([{ event_id: 41, action: "pending" }]);
  });

  it("repairs a natural-predecessor chain end to end", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);

    const result = await runRepairs(db);
    expectSingleRepair(result, { autoRepairCount: 1, closed: 1, deferred: 0, failed: 0 });
    expect(db.sqlite.prepare(READ_REPAIRED_INCIDENT).get(INCIDENT_KEY)).toEqual({ current_event_id: 42, current_started_at: NOW - 600 });
    expect(countOf(db, "depeg_resolver_event_repair_authorizations WHERE event_id = 42")).toEqual({ count: 2 });
    expect(countOf(db, "depeg_resolver_event_repair_authorization_consumptions WHERE event_id = 42")).toEqual({ count: 2 });
  });

  it.each([
    [
      "defers a rejected repair guard with the normal retryable deferral state",
      `CREATE TRIGGER mutate_repair_guard_fixture AFTER UPDATE OF current_event_id ON depeg_resolver_incidents
       WHEN NEW.current_event_id = 42 BEGIN
         UPDATE depeg_resolver_incidents SET current_started_at = NEW.current_started_at + 1 WHERE incident_key = NEW.incident_key;
       END;`,
      { autoRepairCount: 0, closed: 0, deferred: 1, failed: 0 },
      "deferred",
      "safe-class-not-proven",
    ],
    [
      "marks a task failed when a guarded repair statement reports zero changes",
      `CREATE TRIGGER ignore_repair_pointer_update_fixture BEFORE UPDATE OF current_event_id ON depeg_resolver_incidents
       WHEN NEW.current_event_id = 42 BEGIN SELECT RAISE(IGNORE); END;`,
      { autoRepairCount: 0, closed: 0, deferred: 0, failed: 1 },
      "failed",
      "repair-execution-failed",
    ],
  ] as const)("%s", async (_label, triggerSql, outcome, state, lastError) => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);
    db.sqlite.exec(triggerSql);

    expectSingleRepair(await runRepairs(db), outcome);
    expect(db.sqlite.prepare(READ_TASK_OUTCOME).get(TASK_42)).toEqual({
      state, locked_by: null, locked_until: null,
      next_attempt_at: NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1, last_error: lastError, closed_at: null,
    });
  });

  it("rolls back authorization and consumption rows when the atomic repair batch fails", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db);
    db.sqlite.exec(`CREATE TRIGGER fail_repair_target_link BEFORE INSERT ON depeg_resolver_incident_event_links
      WHEN NEW.event_id = 42 BEGIN SELECT RAISE(ABORT, 'injected repair batch failure'); END;`);

    expectSingleRepair(await runRepairs(db), { autoRepairCount: 0, closed: 0, deferred: 0, failed: 1 });
    expect(countOf(db, "depeg_resolver_event_repair_authorizations WHERE event_id = 42")).toEqual({ count: 0 });
    expect(countOf(db, "depeg_resolver_event_repair_authorization_consumptions WHERE event_id = 42")).toEqual({ count: 0 });
    expect(countOf(db, "depeg_resolver_incident_event_links WHERE event_id = 42")).toEqual({ count: 0 });
    expect(countOf(db, "depeg_resolver_incident_revisions WHERE current_event_id = 42")).toEqual({ count: 0 });
    expect(db.sqlite.prepare("SELECT current_event_id FROM depeg_resolver_incidents WHERE incident_key = ?").get(INCIDENT_KEY))
      .toEqual({ current_event_id: 41 });
    expect(db.sqlite.prepare("SELECT state, next_attempt_at FROM worker_repair_tasks WHERE task_id = ?").get(TASK_42))
      .toEqual({ state: "failed", next_attempt_at: NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1 });
  });

  it("defers a natural predecessor with ambiguous revision lineage", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db, { includeRevision: false });

    expectSingleRepair(await runRepairs(db), { autoRepairCount: 0, closed: 0, deferred: 1, failed: 0 });
    expect(countOf(db, "depeg_resolver_event_repair_authorizations WHERE event_id = 42")).toEqual({ count: 0 });
    expect(db.sqlite.prepare("SELECT current_event_id FROM depeg_resolver_incidents WHERE incident_key = ?").get(INCIDENT_KEY))
      .toEqual({ current_event_id: 41 });
    expect(db.sqlite.prepare("SELECT state, next_attempt_at FROM worker_repair_tasks WHERE task_id = ?").get(TASK_42))
      .toEqual({ state: "deferred", next_attempt_at: NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1 });
  });

  function readFlapCapState(db: SqliteD1) {
    return {
      currentEventId: (db.sqlite.prepare("SELECT current_event_id FROM depeg_resolver_incidents WHERE incident_key = ?").get(INCIDENT_KEY) as { current_event_id: number } | undefined)?.current_event_id ?? null,
      targetLinkRelation: (db.sqlite.prepare("SELECT relation FROM depeg_resolver_incident_event_links WHERE incident_key = ? AND event_id = 42").get(INCIDENT_KEY) as { relation: string } | undefined)?.relation ?? null,
      linkCount: (countOf(db, "depeg_resolver_incident_event_links WHERE incident_key = ?", INCIDENT_KEY) as { count: number }).count,
      taskState: (db.sqlite.prepare("SELECT state FROM worker_repair_tasks WHERE task_id = ?").get(TASK_42) as { state: string } | undefined)?.state ?? null,
      taskLastError: (db.sqlite.prepare("SELECT last_error FROM worker_repair_tasks WHERE task_id = ?").get(TASK_42) as { last_error: string | null } | undefined)?.last_error ?? null,
    };
  }

  it("adopts the final legal flap link and closes the task instead of half-committing the repair", async () => {
    const db = openDb();
    seedNaturalPredecessorFixture(db, { priorFlapMemberCount: DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1 - 3 });
    const result = await runRepairs(db);
    const afterFirstRun = readFlapCapState(db);
    await runRepairs(db, NOW + DDR_REPAIR_RUNNER_BACKOFF_SEC_V1 + 1);

    const expected = {
      currentEventId: 42, targetLinkRelation: "repair_replacement", linkCount: 30,
      taskState: "closed", taskLastError: null,
    };
    expect({ afterFirstRun, afterBackoffRetry: readFlapCapState(db) }).toEqual({ afterFirstRun: expected, afterBackoffRetry: expected });
    expectSingleRepair(result, { autoRepairCount: 1, closed: 1, deferred: 0, failed: 0 });
  });
});
