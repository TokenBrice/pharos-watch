import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { CONDITIONALLY_ADMITTED_SCHEDULED_TASKS } from "@shared/lib/scheduled-runner-registry";
import { logCronRun, cronEventCacheKey } from "../cron-logger";
import { recordProducerOutcome } from "../producer-history";
import { runScheduledSlotWithFence, sweepStaleScheduledSlotExecutions } from "../scheduled-slot-fence";
import { buildResourcePressure } from "../cron-resource-pressure";
import { createDeferredPromise } from "./deferred.test-support";
import {
  markScheduledChildStarted,
  writeScheduledChildTerminal,
  type ScheduledChildIdentity,
} from "../scheduled-child-terminal";

const NEW_WORKER_VERSION = "12345678-1234-1234-1234-123456789abc";
const NOW_SEC = 1_772_004_000;
const fixtures = createLatestSchemaFixtureTracker();
const createMigratedDb = fixtures.open;

function insertSlot(
  sqlite: DatabaseSync,
  slotKey: string,
  slotStartedAt: number,
  opts: {
    owner?: string;
    startedAt?: number;
    updatedAt?: number;
    invocationId?: string;
    workerVersion?: string | null;
    childMarkerVersion?: number;
  } = {},
) {
  sqlite.prepare(
    `INSERT INTO cron_slot_executions (
       slot_key, slot_started_at, state, result_status, execution_owner, execution_generation,
       invocation_id, worker_version, started_at, finished_at, updated_at, metadata, child_marker_version
     ) VALUES (?, ?, 'running', NULL, ?, 1, ?, ?, ?, NULL, ?, NULL, ?)`,
  ).run(
    slotKey,
    slotStartedAt,
    opts.owner ?? "slot-owner",
    opts.invocationId ?? "old-invocation",
    opts.workerVersion === undefined ? "worker-version" : opts.workerVersion,
    opts.startedAt ?? slotStartedAt,
    opts.updatedAt ?? slotStartedAt,
    opts.childMarkerVersion ?? 0,
  );
}

function insertLease(sqlite: DatabaseSync, job: string, owner: string, leaseUntil: number, heartbeatAt: number) {
  sqlite.prepare(
    "INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(job, owner, leaseUntil, heartbeatAt, heartbeatAt);
}

function insertProgress(
  sqlite: DatabaseSync,
  job: string,
  startedAt: number,
  updatedAt: number,
  stage: string,
  leaseOwner: string | null,
  slotStartedAt: number,
  opts: { itemsDone?: number | null; itemsTotal?: number | null; message?: string | null; metadata?: string | null } = {},
) {
  sqlite.prepare(
    `INSERT INTO cron_run_progress (
       job, started_at, updated_at, stage, items_done, items_total, message, lease_owner, metadata, slot_started_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    job, startedAt, updatedAt, stage, opts.itemsDone ?? null, opts.itemsTotal ?? null,
    opts.message ?? null, leaseOwner, opts.metadata ?? null, slotStartedAt,
  );
}

function insertDexOkRun(sqlite: DatabaseSync, startedAt: number, idempotencyKey: string, invocationId: string, itemCount: number) {
  sqlite.prepare(
    `INSERT INTO cron_runs (
       job, started_at, duration_ms, status, item_count, slot_started_at,
       idempotency_key, schedule_key, producer_path, producer_kind,
       invocation_id, worker_version, productive, publication_count
     ) VALUES ('sync-dex-liquidity-stage', ?, 1000, 'ok', ?, ?, ?, 'halfHourlyOffset',
               'halfHourlyOffset', 'scheduled-job', ?, 'worker-version', 1, 0)`,
  ).run(startedAt, itemCount, startedAt, idempotencyKey, invocationId);
}

function recordDexOkOutcome(db: D1Database, slotStartedAt: number, idempotencyKey: string, invocationId: string, itemCount: number) {
  return recordProducerOutcome(db, {
    scheduleKey: "halfHourlyOffset", job: "sync-dex-liquidity-stage",
    producerPath: "halfHourlyOffset", producerKind: "scheduled-job",
    invocationId, workerVersion: "worker-version", slotStartedAt,
    idempotencyKey, invokedAt: slotStartedAt, completedAt: slotStartedAt + 1,
    outcome: "ok", itemCount, productivity: { productive: true },
  });
}

function makeDewsIdentity(slotStartedAt: number, sourceSlotOffset: number, owner: string): ScheduledChildIdentity {
  return {
    scheduleKey: "dewsPsiOffset", slotStartedAt: slotStartedAt + sourceSlotOffset,
    job: "project-tape", producerPath: "dewsPsiOffset", producerKind: "scheduled-job",
    invocationId: "original-producer", attemptNo: 1, workerVersion: "worker-old",
    executionFence: {
      scheduleKey: "dewsPsiOffset", slotStartedAt, invocationId: "original-execution",
      owner, generation: 1, workerRole: "public",
    },
  };
}

async function seedCompletedPeers(db: D1Database, identity: ScheduledChildIdentity, slotStartedAt: number, startedAt: number) {
  for (const job of ["compute-dews", "stability-index"]) {
    const completedIdentity = { ...identity, job, slotStartedAt };
    await markScheduledChildStarted(db, completedIdentity, startedAt);
    expect((await writeScheduledChildTerminal(db, {
      identity: completedIdentity, source: "real", token: `completed:${job}`,
      startedAt, completedAt: startedAt + 1, durationMs: 1_000,
      status: "ok", degradedReason: null, disposition: "completed", producerOutcome: "ok",
      productivity: { productive: true },
    })).accepted).toBe(true);
  }
}

async function expectSweepIdempotent(
  db: D1Database,
  sqlite: DatabaseSync,
  slotKey: string,
  nowSec: number,
  attemptOrder: string,
  runOrder: string,
  extraMatch: Record<string, unknown> = {},
) {
  const attemptsBefore = sqlite.prepare(`SELECT * FROM scheduled_child_attempts ORDER BY ${attemptOrder}`).all();
  const runsBefore = sqlite.prepare(`SELECT * FROM cron_runs ORDER BY ${runOrder}`).all();
  await expect(sweepStaleScheduledSlotExecutions(db, { nowSec, slotKey })).resolves.toMatchObject({
    candidateSlots: 0, slotsReconciled: 0, syntheticCronRuns: 0, ...extraMatch,
  });
  expect(sqlite.prepare(`SELECT * FROM scheduled_child_attempts ORDER BY ${attemptOrder}`).all()).toEqual(attemptsBefore);
  expect(sqlite.prepare(`SELECT * FROM cron_runs ORDER BY ${runOrder}`).all()).toEqual(runsBefore);
}

const sweepMeasured = (db: D1Database, nowSec = NOW_SEC) =>
  sweepStaleScheduledSlotExecutions(db, { nowSec, slotKey: "halfHourlyMeasuredExecution" });

function seedStaleSlotWithDeadChild(
  sqlite: DatabaseSync,
  nowSec: number,
  options: {
    activatedAt: number | null;
    progressStartedOffset?: number;
    progressUpdatedOffset?: number;
    slotUpdatedOffset?: number;
    slotWorkerVersion?: string | null;
    progressWorkerVersion?: string;
  },
): number {
  const slotStartedAt = nowSec - 3_600;
  const progressStartedAt = slotStartedAt + (options.progressStartedOffset ?? 0);
  const progressUpdatedAt = slotStartedAt + (options.progressUpdatedOffset ?? 0);
  const slotUpdatedAt = slotStartedAt + (options.slotUpdatedOffset ?? options.progressUpdatedOffset ?? 0);
  insertSlot(sqlite, "halfHourlyMeasuredExecution", slotStartedAt, {
    updatedAt: slotUpdatedAt,
    workerVersion: options.slotWorkerVersion === undefined ? "worker-old" : options.slotWorkerVersion,
  });
  insertLease(sqlite, "sync-cl-exit-depth", "child-owner", nowSec - 60, nowSec - 1_800);
  insertProgress(sqlite, "sync-cl-exit-depth", progressStartedAt, progressUpdatedAt, "lease-acquired", "child-owner", slotStartedAt, {
    itemsDone: 0, message: "Lease acquired",
    metadata: options.progressWorkerVersion == null ? null : JSON.stringify({ workerVersion: options.progressWorkerVersion }),
  });
  const activation = options.activatedAt;
  if (activation != null) {
    sqlite.prepare("INSERT INTO cache (key,value,updated_at) VALUES ('worker-active-version:public',?,?)")
      .run(JSON.stringify({ worker: "public", scriptName: "stablecoin-api", workerVersion: NEW_WORKER_VERSION, activatedAt: activation }), activation);
  }
  return slotStartedAt;
}

describe("scheduled slot reconciliation against the current D1 schema", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    fixtures.closeAll();
  });

  it("keeps a live slot owned when an older heartbeat commits after its replacement", async () => {
    vi.useFakeTimers();
    const { sqlite, db } = createMigratedDb();
    const base = 1_800_000_000;
    vi.setSystemTime(base * 1000);
    const { promise: oldGate, resolve: releaseOld } = createDeferredPromise();
    const { promise: entered, resolve: enter } = createDeferredPromise();
    const { promise: work, resolve: finish } = createDeferredPromise();
    const heartbeatWrites: Promise<unknown>[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.trim().startsWith("UPDATE cron_slot_executions") && sql.includes("SET updated_at =")) {
        const bind = statement.bind.bind(statement);
        vi.spyOn(statement, "bind").mockImplementation((...values) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          vi.spyOn(bound, "run").mockImplementation(() => {
            const first = heartbeatWrites.length === 0;
            const write = (async () => { if (first) await oldGate; return run(); })();
            heartbeatWrites.push(write);
            return write;
          });
          return bound;
        });
      }
      return statement;
    });
    const running = runScheduledSlotWithFence(db, "depegResolverOffset", async () => {
      enter();
      await work;
    }, { slotStartedAt: base, owner: "original", invocationId: "original" });
    await entered;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(heartbeatWrites).toHaveLength(1);
    vi.setSystemTime((base + 360) * 1000);
    await vi.advanceTimersByTimeAsync(60_000);
    await heartbeatWrites[1];
    expect(sqlite.prepare("SELECT updated_at FROM cron_slot_executions").get()?.updated_at).toBe(base + 420);
    releaseOld();
    await heartbeatWrites[0];
    expect(sqlite.prepare("SELECT updated_at FROM cron_slot_executions").get()?.updated_at).toBe(base + 420);

    await expect(sweepStaleScheduledSlotExecutions(db, { slotKey: "depegResolverOffset", nowSec: base + 420 }))
      .resolves.toMatchObject({ slotsReconciled: 0 });
    finish();
    await expect(running).resolves.toMatchObject({ status: "ok" });
    expect(sqlite.prepare("SELECT state, execution_owner, execution_generation FROM cron_slot_executions").get())
      .toMatchObject({ state: "finished", execution_owner: "original", execution_generation: 1 });
  });

  it.each([
    { progressCleared: false, sourceSlotOffset: 0 },
    { progressCleared: true, sourceSlotOffset: 0 },
    { progressCleared: false, sourceSlotOffset: -1_800 },
    { progressCleared: true, sourceSlotOffset: -1_800 },
  ])("retries a claimed stale slot across generations (progress cleared: $progressCleared, source offset: $sourceSlotOffset)", async ({
    progressCleared, sourceSlotOffset,
  }) => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = NOW_SEC - 3_600;
    const childStartedAt = slotStartedAt + 10;
    const identity = makeDewsIdentity(slotStartedAt, sourceSlotOffset, "owner-a");
    insertSlot(sqlite, "dewsPsiOffset", slotStartedAt, {
      owner: "owner-a", invocationId: "original-execution", workerVersion: "worker-old", updatedAt: childStartedAt, childMarkerVersion: 1,
    });
    const attemptKey = await markScheduledChildStarted(db, identity, childStartedAt, "dead-child");
    insertProgress(sqlite, "project-tape", childStartedAt, childStartedAt + 30, "running", "dead-child", identity.slotStartedAt);
    insertLease(sqlite, "project-tape", "dead-child", NOW_SEC - 60, childStartedAt + 30);

    await seedCompletedPeers(db, identity, slotStartedAt, slotStartedAt + 1);
    const completedAttempts = sqlite.prepare("SELECT * FROM scheduled_child_attempts WHERE terminal_token IS NOT NULL ORDER BY job").all();
    const completedRuns = sqlite.prepare("SELECT * FROM cron_runs ORDER BY job").all();

    sqlite.prepare(
      `UPDATE cron_slot_executions SET state = 'reconciling', execution_owner = 'stale-slot:x',
        execution_generation = 2, updated_at = ? WHERE slot_key = 'dewsPsiOffset' AND slot_started_at = ?`,
    ).run(NOW_SEC - 600, slotStartedAt);
    if (progressCleared) sqlite.prepare("DELETE FROM cron_run_progress WHERE job = 'project-tape'").run();
    const retryOwner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(retryOwner);

    await expect(sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "dewsPsiOffset" })).resolves.toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 1,
      notStartedCronRuns: 0, progressRowsCleared: progressCleared ? 0 : 1, leasesCleared: 1,
    });
    const terminal = sqlite.prepare(
      `SELECT terminal_token, terminal_source, execution_owner, execution_generation,
              execution_invocation_id FROM scheduled_child_attempts WHERE attempt_key = ?`,
    ).get(attemptKey);
    expect(terminal).toEqual({
      terminal_token: expect.any(String), terminal_source: "synthetic",
      execution_owner: "owner-a", execution_generation: 1, execution_invocation_id: "original-execution",
    });
    const run = sqlite.prepare(
      `SELECT idempotency_key, schedule_key, slot_started_at, job, producer_path, producer_kind,
              invocation_id, worker_version, started_at, status, metadata
       FROM cron_runs WHERE idempotency_key = ?`,
    ).get(attemptKey) as Record<string, unknown> & { metadata: string };
    expect(run).toMatchObject({
      idempotency_key: attemptKey, schedule_key: identity.scheduleKey,
      slot_started_at: identity.slotStartedAt, job: identity.job, producer_path: identity.producerPath,
      producer_kind: identity.producerKind, invocation_id: identity.invocationId,
      worker_version: "worker-old", started_at: childStartedAt, status: "error",
    });
    expect(JSON.parse(run.metadata)).toMatchObject({
      schedulerAttemptKey: attemptKey, schedulerTerminalToken: terminal?.terminal_token,
      schedulerTerminalSource: "synthetic", slotWorkerVersion: "worker-old",
    });
    expect(sqlite.prepare(
      `SELECT state, result_status, execution_owner, execution_generation, worker_version, started_at
       FROM cron_slot_executions WHERE slot_key = 'dewsPsiOffset' AND slot_started_at = ?`,
    ).get(slotStartedAt)).toEqual({
      state: "finished", result_status: "error", execution_owner: retryOwner,
      execution_generation: 3, worker_version: "worker-old", started_at: slotStartedAt,
    });
    expect(sqlite.prepare("SELECT * FROM scheduled_child_attempts WHERE terminal_source = 'real' ORDER BY job").all()).toEqual(completedAttempts);
    expect(sqlite.prepare("SELECT * FROM cron_runs WHERE job <> 'project-tape' ORDER BY job").all()).toEqual(completedRuns);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM scheduled_child_attempts").get()).toEqual({ count: 3 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    await expectSweepIdempotent(db, sqlite, "dewsPsiOffset", NOW_SEC + 600, "job", "job");
  });

  it.each([
    { leaseState: "expired", sourceSlotOffset: 0 },
    { leaseState: "missing", sourceSlotOffset: 0 },
    { leaseState: "unowned", sourceSlotOffset: 0 },
    { leaseState: "expired", sourceSlotOffset: -1_800 },
    { leaseState: "missing", sourceSlotOffset: -1_800 },
    { leaseState: "unowned", sourceSlotOffset: -1_800 },
  ] as const)("reconciles distinct attempts sharing progress (lease: $leaseState, source offset: $sourceSlotOffset)", async ({
    leaseState, sourceSlotOffset,
  }) => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = 1_000;
    const childStartedAt = 1_001;
    const nowSec = 5_000;
    const leaseOwner = leaseState === "unowned" ? null : "dead-child";
    const identity = makeDewsIdentity(slotStartedAt, sourceSlotOffset, "original-owner");
    insertSlot(sqlite, "dewsPsiOffset", slotStartedAt, {
      owner: "original-owner", invocationId: "original-execution", workerVersion: "worker-old", updatedAt: childStartedAt, childMarkerVersion: 1,
    });
    const attemptKeys = [
      await markScheduledChildStarted(db, identity, childStartedAt, leaseOwner),
      await markScheduledChildStarted(db, { ...identity, attemptNo: 2 }, childStartedAt, leaseOwner),
    ];
    expect(new Set(attemptKeys).size).toBe(2);
    insertProgress(sqlite, "project-tape", childStartedAt, childStartedAt + 30, "running", leaseOwner, identity.slotStartedAt, {
      itemsDone: 3, itemsTotal: 10, metadata: JSON.stringify({ synced: 3 }),
    });
    if (leaseState === "expired") insertLease(sqlite, "project-tape", "dead-child", nowSec - 60, childStartedAt + 30);
    await seedCompletedPeers(db, identity, slotStartedAt, childStartedAt);

    const prepareSpy = vi.spyOn(db, "prepare");
    const summary = await sweepStaleScheduledSlotExecutions(db, { nowSec, slotKey: "dewsPsiOffset" });
    expect(summary).toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 2,
      notStartedCronRuns: 0, progressRowsCleared: 1, leasesCleared: leaseState === "expired" ? 1 : 0,
    });
    expect(prepareSpy.mock.calls.filter(([sql]) => /^\s*DELETE FROM cron_run_progress\b/.test(sql))).toHaveLength(1);
    expect(prepareSpy.mock.calls.filter(([sql]) => /^\s*DELETE FROM cron_leases\b/.test(sql)))
      .toHaveLength(leaseState === "expired" ? 1 : 0);
    expect(summary.abandonedSlots[0].abandonedJobs).toEqual(Array.from({ length: 2 }, () => ({
      job: identity.job, progressStage: "running", progressUpdatedAt: childStartedAt + 30,
      progressSnapshot: { schemaVersion: 1, itemsDone: 3, itemsTotal: 10, metadataStatus: "parsed", synced: 3 },
      leaseOwner, leaseUntil: leaseState === "expired" ? nowSec - 60 : null,
    })));
    for (const attemptKey of attemptKeys) {
      const attempt = sqlite.prepare("SELECT terminal_token, terminal_source FROM scheduled_child_attempts WHERE attempt_key = ?").get(attemptKey);
      expect(attempt).toEqual({ terminal_token: expect.any(String), terminal_source: "synthetic" });
      const run = sqlite.prepare(
        "SELECT idempotency_key, started_at, status, metadata FROM cron_runs WHERE idempotency_key = ?",
      ).get(attemptKey) as { idempotency_key: string; started_at: number; status: string; metadata: string };
      expect(run).toMatchObject({ idempotency_key: attemptKey, started_at: childStartedAt, status: "error" });
      expect(JSON.parse(run.metadata)).toMatchObject({
        schedulerAttemptKey: attemptKey, schedulerTerminalToken: attempt?.terminal_token,
        schedulerTerminalSource: "synthetic", progressStage: "running",
        progressSnapshot: { itemsDone: 3, itemsTotal: 10, synced: 3 },
      });
    }
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT state FROM cron_slot_executions WHERE slot_key = 'dewsPsiOffset' AND slot_started_at = ?").get(slotStartedAt))
      .toEqual({ state: "finished" });
    await expectSweepIdempotent(db, sqlite, "dewsPsiOffset", nowSec + 600, "attempt_key", "idempotency_key", {
      progressRowsCleared: 0, leasesCleared: 0,
    });
  });

  it("leaves existing producer history intact when a stale slot already has a terminal cron run", async () => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = NOW_SEC - 3_600;
    insertSlot(sqlite, "halfHourlyOffset", slotStartedAt, { owner: "original-owner", invocationId: "shared-invocation" });
    insertProgress(sqlite, "sync-dex-liquidity-stage", slotStartedAt, slotStartedAt + 1, "completed", "released-owner", slotStartedAt);
    insertDexOkRun(sqlite, slotStartedAt, "original-run", "shared-invocation", 1);
    await recordDexOkOutcome(db, slotStartedAt, "original-run", "shared-invocation", 1);

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "halfHourlyOffset" })).toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 0,
      notStartedCronRuns: 0, progressRowsCleared: 1, leasesCleared: 0,
    });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT idempotency_key, outcome, productive FROM worker_producer_history").all()).toEqual([
      { idempotency_key: "original-run", outcome: "ok", productive: 1 },
    ]);
    expect(sqlite.prepare(
      "SELECT state, result_status FROM cron_slot_executions WHERE slot_key = ? AND slot_started_at = ?",
    ).get("halfHourlyOffset", slotStartedAt)).toEqual({ state: "finished", result_status: "error" });
    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC + 60, slotKey: "halfHourlyOffset" }))
      .toMatchObject({ candidateSlots: 0, slotsReconciled: 0 });
  });

  it("retains pre-protocol terminal evidence without reauthoring history from legacy non-start claims", async () => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = NOW_SEC - 3_600;
    const idempotencyKey = ["scheduled-slot-not-started", "halfHourlyOffset", slotStartedAt, "sync-dex-liquidity-stage"].join(":");
    insertSlot(sqlite, "halfHourlyOffset", slotStartedAt, { owner: "original-owner", invocationId: "shared-invocation" });
    sqlite.prepare(
      `INSERT INTO cron_runs (
         job, started_at, duration_ms, status, error, item_count, metadata,
         slot_started_at, idempotency_key, schedule_key, producer_path,
         producer_kind, invocation_id, worker_version, productive,
         publication_count, calendar_period
       ) VALUES (?, ?, ?, 'error', ?, 0, ?, ?, ?, ?, ?, 'scheduled-job', ?, ?, 0, 0, NULL)`,
    ).run(
      "sync-dex-liquidity-stage", NOW_SEC, 0, "scheduled slot heartbeat stale; child job never started",
      JSON.stringify({ reason: "stale-slot-not-started" }), slotStartedAt, idempotencyKey,
      "halfHourlyOffset", "halfHourlyOffset", "shared-invocation", "worker-version",
    );

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "halfHourlyOffset" }))
      .toMatchObject({ slotsReconciled: 1, syntheticCronRuns: 0, notStartedCronRuns: 0 });
    expect(sqlite.prepare("SELECT idempotency_key, outcome, productive FROM worker_producer_history").all()).toEqual([]);
    expect(sqlite.prepare("SELECT last_invocation_id, last_outcome FROM worker_producer_heads").all()).toEqual([]);
  });

  it("persists a producer cron exception through the partial idempotency index", async () => {
    const { sqlite, db } = createMigratedDb();
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(logCronRun(db, "cron-slot-sweeper", async () => { throw new Error("sweep failed"); }, {
      slotStartedAt: 1_772_000_000,
      producer: {
        scheduleKey: "statusSelfCheckOffset", producerPath: "statusSelfCheckOffset", producerKind: "scheduled-job",
        invocationId: "failed-invocation", workerVersion: "worker-version", slotStartedAt: 1_772_000_000,
      },
    })).rejects.toThrow("sweep failed");

    expect(sqlite.prepare("SELECT job, status, error FROM cron_runs").all())
      .toEqual([{ job: "cron-slot-sweeper", status: "error", error: "sweep failed" }]);
    expect(sqlite.prepare("SELECT job, outcome, error FROM worker_producer_history").all())
      .toEqual([{ job: "cron-slot-sweeper", outcome: "error", error: "sweep failed" }]);
  });

  it("orders synthetic no-progress evidence at the original slot time without replacing a newer success", async () => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = NOW_SEC - 3_600;
    const slotInvokedAt = slotStartedAt + 7;
    const slotUpdatedAt = slotStartedAt + 120;
    const newerStartedAt = slotStartedAt + 1_800;
    insertSlot(sqlite, "halfHourlyOffset", slotStartedAt, {
      owner: "old-owner", startedAt: slotInvokedAt, updatedAt: slotUpdatedAt, invocationId: "old-invocation",
    });
    insertDexOkRun(sqlite, newerStartedAt, "newer-ok", "newer-invocation", 10);
    await recordDexOkOutcome(db, newerStartedAt, "newer-ok", "newer-invocation", 10);

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "halfHourlyOffset" }))
      .toMatchObject({ syntheticCronRuns: 1, notStartedCronRuns: 0 });
    expect(sqlite.prepare(
      "SELECT started_at, status FROM cron_runs WHERE job = 'sync-dex-liquidity-stage' ORDER BY started_at DESC",
    ).all()).toEqual([{ started_at: newerStartedAt, status: "ok" }, { started_at: slotInvokedAt, status: "error" }]);
    const historyRow = sqlite.prepare(
      "SELECT invoked_at, completed_at, outcome, metadata_json FROM worker_producer_history WHERE invocation_id = 'old-invocation'",
    ).get() as { invoked_at: number; completed_at: number; outcome: string; metadata_json: string };
    expect(historyRow).toMatchObject({ invoked_at: slotInvokedAt, completed_at: slotUpdatedAt, outcome: "abandoned" });
    expect(JSON.parse(String(historyRow.metadata_json))).toMatchObject({
      acceptedAttemptNo: 0, acceptedExecutionGeneration: 0,
      acceptedExecutionSlotStartedAt: slotStartedAt, acceptedTerminalKey: expect.any(String),
    });
    expect(sqlite.prepare(
      `SELECT json_extract(r.metadata, '$.reconciledAt') AS reconciled_at
         FROM worker_producer_history h JOIN cron_runs r
           ON r.idempotency_key = json_extract(h.metadata_json, '$.acceptedTerminalKey')
        WHERE h.invocation_id = 'old-invocation'`,
    ).get()).toEqual({ reconciled_at: NOW_SEC });
    expect(sqlite.prepare(
      "SELECT last_invocation_id, last_outcome, last_invoked_at FROM worker_producer_heads WHERE job = 'sync-dex-liquidity-stage'",
    ).get()).toEqual({ last_invocation_id: "newer-invocation", last_outcome: "ok", last_invoked_at: newerStartedAt });
  });

  it("does not invent daily-digest failures for idle polls but reconciles durable started progress", async () => {
    const { sqlite, db } = createMigratedDb();
    const idleSlotStartedAt = NOW_SEC - 3_600;
    insertSlot(sqlite, "digestTriggerPoll", idleSlotStartedAt, {
      owner: "idle-owner", updatedAt: idleSlotStartedAt + 30, invocationId: "idle-invocation",
    });

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "digestTriggerPoll" }))
      .toMatchObject({ syntheticCronRuns: 0, notStartedCronRuns: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE job = 'daily-digest'").get()).toEqual({ count: 0 });

    const startedSlotStartedAt = NOW_SEC - 1_800;
    const progressStartedAt = startedSlotStartedAt + 5;
    const progressUpdatedAt = startedSlotStartedAt + 100;
    insertSlot(sqlite, "digestTriggerPoll", startedSlotStartedAt, {
      owner: "started-owner", updatedAt: progressUpdatedAt, invocationId: "started-invocation",
    });
    insertLease(sqlite, "daily-digest", "digest-lease", NOW_SEC - 200, progressUpdatedAt);
    insertProgress(sqlite, "daily-digest", progressStartedAt, progressUpdatedAt, "generation", "digest-lease", startedSlotStartedAt, {
      itemsDone: 0, itemsTotal: 1, message: "Generating",
    });

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: NOW_SEC, slotKey: "digestTriggerPoll" }))
      .toMatchObject({ syntheticCronRuns: 1, notStartedCronRuns: 0 });
    expect(sqlite.prepare("SELECT started_at, status FROM cron_runs WHERE job = 'daily-digest'").get())
      .toEqual({ started_at: progressStartedAt, status: "error" });
    expect(sqlite.prepare("SELECT invoked_at, completed_at, outcome FROM worker_producer_history WHERE job = 'daily-digest'").get())
      .toEqual({ invoked_at: progressStartedAt, completed_at: progressUpdatedAt, outcome: "abandoned" });
  });

  it.each(CONDITIONALLY_ADMITTED_SCHEDULED_TASKS.flatMap((task) =>
    [false, true].map((started) => ({ ...task, started })),
  ))("requires admission evidence for $scheduleKey/$job (started=$started)", async ({ scheduleKey, job, started }) => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = Math.floor(Date.UTC(2026, 9, 14) / 1_000);
    const nowSec = slotStartedAt + 3_600;
    insertSlot(sqlite, scheduleKey, slotStartedAt, {
      owner: "stale-owner", invocationId: "stale-invocation", updatedAt: slotStartedAt + 30, childMarkerVersion: 1,
    });
    if (started) {
      await markScheduledChildStarted(db, {
        scheduleKey, slotStartedAt, job, producerPath: scheduleKey, producerKind: "scheduled-job",
        invocationId: "stale-invocation", attemptNo: 1, workerVersion: "worker-version",
        executionFence: {
          scheduleKey, slotStartedAt, invocationId: "stale-invocation",
          owner: "stale-owner", generation: 1, workerRole: "public",
        },
      }, slotStartedAt + 10);
    }

    expect((await sweepStaleScheduledSlotExecutions(db, { nowSec, slotKey: scheduleKey })).slotsReconciled).toBe(1);
    const rows = sqlite.prepare("SELECT status, metadata FROM cron_runs WHERE job = ?").all(job);
    expect(rows).toHaveLength(started ? 1 : 0);
    if (started) {
      expect(rows[0].status).toBe("error");
      expect(JSON.parse(String(rows[0].metadata)).childDisposition).toBe("abandoned");
    }
  });

  it("does not invent a weekly-recap failure for a non-Monday 08:10 slot", async () => {
    const { sqlite, db } = createMigratedDb();
    // 2026-09-22 08:10Z is a Tuesday: weekly-recap was never due in this slot.
    const slotStartedAt = Math.floor(Date.UTC(2026, 8, 22, 8, 10) / 1_000);
    insertSlot(sqlite, "daily0810Utc", slotStartedAt, {
      owner: "stale-owner", invocationId: "stale-invocation", updatedAt: slotStartedAt + 30,
    });

    expect(await sweepStaleScheduledSlotExecutions(db, { nowSec: slotStartedAt + 3_600, slotKey: "daily0810Utc" }))
      .toMatchObject({ slotsReconciled: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE job = 'weekly-recap'").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT status, error, degraded_reason FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get()).toEqual({
      status: "error",
      error: "scheduled slot abandoned; child execution unknown [stale-slot-reconciled]",
      degraded_reason: "stale-slot-reconciled",
    });
  });

  it.each([
    ["zero-duration child dies inside the old deploy activation window", 0, 0, 0, -60],
    ["mid-run child dies 30 seconds after a deploy activation", 8, 9, 9, -21],
  ] as const)("records version drift as forensic evidence but keeps the %s abandoned", async (
    _shape, progressStartedOffset, progressUpdatedOffset, slotUpdatedOffset, activationOffset,
  ) => {
    const { sqlite, db } = createMigratedDb();
    const slotStartedAt = NOW_SEC - 3_600;
    seedStaleSlotWithDeadChild(sqlite, NOW_SEC, {
      activatedAt: slotStartedAt + activationOffset, progressStartedOffset, progressUpdatedOffset, slotUpdatedOffset,
    });

    expect(await sweepMeasured(db)).toMatchObject({ slotsReconciled: 1, syntheticCronRuns: 1 });
    const run = sqlite.prepare(
      "SELECT status, error, duration_ms, metadata FROM cron_runs WHERE job = 'sync-cl-exit-depth'",
    ).get() as { status: string; error: string | null; duration_ms: number; metadata: string };
    expect(run.status).toBe("error");
    expect(run.error).toBe("scheduled slot heartbeat stale; child job progress abandoned [stale-slot-reconciled]");
    expect(run.duration_ms).toBe((progressUpdatedOffset - progressStartedOffset) * 1_000);
    const metadata = JSON.parse(run.metadata);
    expect(metadata).toMatchObject({
      failureCategory: "platform-abandoned", childDisposition: "abandoned",
      slotWorkerVersion: "worker-old", reconciledByWorkerVersion: NEW_WORKER_VERSION,
    });
    expect(metadata).not.toHaveProperty("interruptedByWorkerVersionChange");
    expect(sqlite.prepare(
      "SELECT outcome FROM worker_producer_history WHERE job = 'sync-cl-exit-depth' AND slot_started_at = ?",
    ).get(slotStartedAt)).toEqual({ outcome: "abandoned" });
  });

  it.each([
    ["falls back to the dying invocation's progress metadata version", "worker-old", "worker-old"],
    ["records null when no version evidence survives", undefined, null],
  ] as const)("with a NULL slot worker_version, %s", async (_name, progressWorkerVersion, expectedSlotWorkerVersion) => {
    const { sqlite, db } = createMigratedDb();
    seedStaleSlotWithDeadChild(sqlite, NOW_SEC, {
      activatedAt: NOW_SEC - 3_600 + 9 - 30,
      progressStartedOffset: 8, progressUpdatedOffset: 9, slotUpdatedOffset: 9,
      slotWorkerVersion: null, progressWorkerVersion,
    });

    await sweepMeasured(db);

    const runRow = sqlite.prepare("SELECT status, metadata FROM cron_runs WHERE job = 'sync-cl-exit-depth'")
      .get() as { status: string; metadata: string };
    expect(runRow.status).toBe("error");
    expect(JSON.parse(runRow.metadata)).toMatchObject({ slotWorkerVersion: expectedSlotWorkerVersion });
  });

  it.each(["missing", "wrong-script", "late", "verified"] as const)(
    "resolves a public slot owner independently of the heavy caller: %s marker",
    async (evidence) => {
      const { sqlite, db } = createMigratedDb();
      const slotStartedAt = seedStaleSlotWithDeadChild(sqlite, NOW_SEC, { activatedAt: null });
      const activation = evidence === "late" ? NOW_SEC + 1 : slotStartedAt - 60;
      if (evidence !== "missing") {
        sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
          "worker-active-version:public",
          JSON.stringify({
            worker: "public",
            scriptName: evidence === "wrong-script" ? "stablecoin-heavy" : "stablecoin-api",
            workerVersion: NEW_WORKER_VERSION,
            activatedAt: activation,
          }),
          activation,
        );
      }
      await sweepMeasured(db);
      const row = sqlite.prepare("SELECT status, metadata FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get()!;
      expect(row.status).toBe("error");
      expect(JSON.parse(String(row.metadata)).reconciledByWorkerVersion)
        .toBe(evidence === "verified" ? NEW_WORKER_VERSION : null);
    },
  );
});

describe("bounded abandonment progress evidence", () => {
  afterEach(() => fixtures.closeAll());

  it("preserves last resource observation and adds only reconciliation platform evidence", async () => {
    const { sqlite, db } = createMigratedDb();
    seedStaleSlotWithDeadChild(sqlite, NOW_SEC, { activatedAt: null });
    const pressure = buildResourcePressure({ phase: "decode", observedAt: NOW_SEC - 1200, intakeBytes: 100, cacheBytes: 800 });
    sqlite.prepare("UPDATE cron_run_progress SET metadata = ?").run(JSON.stringify({ resourcePressure: pressure }));
    await sweepMeasured(db);
    const row = sqlite.prepare("SELECT metadata FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get() as { metadata: string };
    const metadata = JSON.parse(row.metadata);
    expect(metadata.progressSnapshot.resourcePressure).toEqual(pressure);
    expect(metadata.resourcePressure).toEqual({
      ...pressure, platformOutcome: "platform-abandoned", platformOutcomeSource: "slot-reconciliation",
    });
    expect(metadata.resourcePressure.heapUsedBytes).toBeNull();
  });

  it.each([
    { name: "valid", metadata: JSON.stringify({ currentCoinId: "usdnr-nerona", currentAdapter: "m0-wrapper-underlying",
      currentBreakerKey: "live-reserves:usdnr-nerona", synced: 260, failed: 1,
      providerError: "SECRET RESPONSE", endpoint: "https://secret.example/key",
      adapterTelemetryProgress: { attemptCount: 261, ioCallCount: 300, elapsedTotalMs: 1234, overflow: false,
        providerError: "SECRET RESPONSE", groupCount: -1 } }), status: "parsed" },
    { name: "malformed", metadata: "{SECRET RESPONSE", status: "malformed" },
    { name: "oversized", metadata: JSON.stringify({ currentCoinId: "usdnr-nerona", body: "SECRET RESPONSE".repeat(6000) }), status: "oversized" },
    { name: "invalid fields", metadata: JSON.stringify({ currentCoinId: "https://secret.example/key", synced: -1,
      currentAdapter: "a".repeat(161), adapterTelemetryProgress: ["SECRET RESPONSE"] }), status: "parsed" },
  ])("retains only bounded evidence for $name metadata and remains idempotent", async ({ metadata, status, name }) => {
    const { sqlite, db } = createMigratedDb();
    seedStaleSlotWithDeadChild(sqlite, NOW_SEC, { activatedAt: null });
    sqlite.prepare("UPDATE cron_run_progress SET items_done = 261, items_total = 278, metadata = ?").run(metadata);
    await sweepMeasured(db);
    const readMetadata = () => JSON.parse((sqlite.prepare("SELECT metadata FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get() as { metadata: string }).metadata);
    const first = readMetadata();
    expect(first.progressSnapshot).toMatchObject({ schemaVersion: 1, itemsDone: 261, itemsTotal: 278, metadataStatus: status });
    if (name === "valid") {
      expect(first.progressSnapshot).toMatchObject({ currentCoinId: "usdnr-nerona", currentAdapter: "m0-wrapper-underlying",
        synced: 260, failed: 1, adapterTelemetryProgress: { attemptCount: 261, ioCallCount: 300, elapsedTotalMs: 1234, overflow: false } });
      expect(first.progressSnapshot.adapterTelemetryProgress).not.toHaveProperty("groupCount");
    } else {
      expect(first.progressSnapshot).not.toHaveProperty("currentCoinId");
    }
    expect(JSON.stringify(first)).not.toContain("SECRET");
    expect(JSON.stringify(first)).not.toContain("secret.example");
    expect(JSON.stringify(first.progressSnapshot).length).toBeLessThan(2000);
    const event = JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(cronEventCacheKey("halfHourlyMeasuredExecution", "scheduled-slot-abandoned")) as { value: string }).value);
    expect(event.metadata.abandonedProgress[0]).toEqual({ job: "sync-cl-exit-depth", ...first.progressSnapshot });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    await sweepMeasured(db);
    expect(readMetadata()).toEqual(first);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get()).toEqual({ count: 1 });
  });

  it("does not snapshot or clear a child whose matching lease is still heartbeating", async () => {
    const { sqlite, db } = createMigratedDb();
    seedStaleSlotWithDeadChild(sqlite, NOW_SEC, { activatedAt: null });
    sqlite.prepare("UPDATE cron_leases SET heartbeat_at = ?, lease_until = ?, updated_at = ?").run(NOW_SEC, NOW_SEC + 600, NOW_SEC);
    sqlite.prepare("UPDATE cron_run_progress SET metadata = ?").run(JSON.stringify({ currentCoinId: "usdnr-nerona" }));
    sqlite.prepare("UPDATE cron_slot_executions SET started_at=?").run(NOW_SEC - 600);
    await sweepMeasured(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE job = 'sync-cl-exit-depth'").get()).toEqual({ count: 0 });
  });
});
