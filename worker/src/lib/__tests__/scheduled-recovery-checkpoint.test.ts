import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import {
  advanceLiveReserveCheckpoint,
  beginLiveReserveCheckpoint,
  claimNextLiveReserveCheckpointRecovery,
  continueLiveReserveCheckpoint,
  finishLiveReserveCheckpoint,
  loadLiveReserveCheckpoint as loadCheckpoint,
  prepareEligibleLiveReserveCheckpointRecoveries,
  prepareLiveReserveCheckpointRecoveryForSlot as prepareRecovery,
  retireSupersededLiveReserveCheckpoints,
  releaseUnstartedLiveReserveRecoveryClaim,
  setLiveReserveCheckpointChildDisposition as setChildDisposition,
  setLiveReserveCheckpointCohortGrading,
} from "../reserve-checkpoint";
import {
  buildLiveReserveCheckpointItemStartedStatement,
  ScheduledCheckpointOwnershipLostError,
} from "../scheduled-checkpoint-primitives";
import { SYNC_ORDERED_CONFIGURED_COINS } from "../live-reserves/sync-queue-roster";
import { LIVE_RESERVE_QUEUE_HASH } from "../../cron/sync-live-reserves-shared";

const markItemStarted = (
  db: D1Database,
  identity: Parameters<typeof buildLiveReserveCheckpointItemStartedStatement>[1],
  input: Parameters<typeof buildLiveReserveCheckpointItemStartedStatement>[2],
) => buildLiveReserveCheckpointItemStartedStatement(db, identity, input).run();

const claimFixtureRecovery = (db: D1Database, owner: string, nowSec: number, leaseSec = 900) =>
  claimNextLiveReserveCheckpointRecovery(db, { owner, leaseSec, nowSec });

const CHILD_JOBS = [
  "sync-live-reserves",
  "sync-redemption-backstops",
  "cron-sentinel",
  "sync-kinesis-supply",
] as const;

const countOf = (sqlite: DatabaseSync, sql: string) =>
  sqlite.prepare(`SELECT COUNT(*) AS count FROM ${sql}`).get();

function seedFinishedSlot(
  sqlite: DatabaseSync, slotStartedAt: number, owner: string, status: string | null, finishedAt: number,
) {
  sqlite.prepare(`INSERT INTO cron_slot_executions
    (slot_key, slot_started_at, state, result_status, execution_owner, execution_generation, started_at, finished_at, updated_at)
    VALUES ('fourHourlyReserveSync', ?, 'finished', ?, ?, 1, ?, ?, ?)`)
    .run(slotStartedAt, status, owner, slotStartedAt, finishedAt, finishedAt);
}

function completeCohort(sqlite: DatabaseSync, slotStartedAt: number, completedAt: number) {
  sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET state = 'completed', completed_at = ?,
    next_item_key = NULL, items_done = items_total WHERE slot_started_at = ?`).run(completedAt, slotStartedAt);
}

function seedPendingAttempt(
  sqlite: DatabaseSync,
  attemptId: string,
  opts: { coinId?: string; adapter?: string; breaker?: string; attemptedAt?: number | null } = {},
) {
  const { coinId = "coin-a", adapter = "m0", breaker = "live-reserves:m0", attemptedAt = null } = opts;
  sqlite.prepare(`INSERT INTO reserve_sync_state
    (stablecoin_id, adapter_key, breaker_key, last_attempted_at, last_status, last_attempt_id, pending_attempt_id)
    VALUES (?, ?, ?, ?, 'skipped', ?, ?)`).run(coinId, adapter, breaker, attemptedAt, attemptId, attemptId);
}

function createHarness() {
  const fixture = createLatestSchemaSqlite();
  seedFinishedSlot(fixture.sqlite, 660, "prior-producer", null, 700);
  return fixture;
}

async function seedCheckpointFrontier(
  db: D1Database,
  input: {
    slotStartedAt: number;
    invocationId: string;
    workerVersion?: string | null;
    queueHash?: string;
    nextItemKey?: string | null;
    itemsTotal?: number;
    nowSec?: number;
  },
) {
  const checkpoint = await beginLiveReserveCheckpoint(db, {
    slotStartedAt: input.slotStartedAt,
    invocationId: input.invocationId,
    workerVersion: input.workerVersion,
    nowSec: input.nowSec,
  });
  const queueHash = input.queueHash ?? checkpoint.queueHash;
  const nextItemKey = input.nextItemKey === undefined ? checkpoint.nextItemKey : input.nextItemKey;
  const itemsTotal = input.itemsTotal ?? checkpoint.itemsTotal;
  await db.prepare(
    `UPDATE worker_scheduled_checkpoints SET queue_hash = ?, next_item_key = ?, items_total = ?
      WHERE schedule_key = ? AND slot_started_at = ? AND job = ? AND attempt_no = ?`,
  ).bind(queueHash, nextItemKey, itemsTotal, checkpoint.scheduleKey, checkpoint.slotStartedAt, checkpoint.job, checkpoint.attemptNo).run();
  return { ...checkpoint, queueHash, nextItemKey, itemsTotal };
}

const seedFrontier = (
  db: D1Database,
  slotStartedAt: number,
  nowSec: number,
  patch: Partial<Parameters<typeof seedCheckpointFrontier>[1]> = {},
) =>
  seedCheckpointFrontier(db, {
    slotStartedAt, invocationId: "slot-owner-1", queueHash: LIVE_RESERVE_QUEUE_HASH,
    nextItemKey: "coin-a", itemsTotal: 276, nowSec, ...patch,
  });

function makeRecoveryClaimFaultDb(
  sqlite: DatabaseSync,
  opts: { preCommit?: boolean; onPostCommit?: () => void },
) {
  let injected = false;
  const match = "SET state = 'recovering', invocation_id";
  const faultDb = createSqliteD1(sqlite, {
    onRun(sql) {
      if (opts.preCommit && !injected && sql.includes(match)) {
        injected = true;
        throw new Error("Network connection lost");
      }
    },
    rowsWritten(sql, changes) {
      if (!opts.preCommit && !injected && changes === 1 && sql.includes(match)) {
        injected = true;
        opts.onPostCommit?.();
        throw new Error("Network connection lost");
      }
      return changes;
    },
  });
  return { faultDb, wasInjected: () => injected };
}

async function supersedeStartedItem(db: D1Database, sqlite: DatabaseSync, domainAttemptId: string | null, pendingAttemptId: string) {
  const old = await seedCheckpointFrontier(db, { slotStartedAt: 1000, invocationId: "old", queueHash: "obsolete", nowSec: 1000 });
  await markItemStarted(db, old, {
    itemKey: "coin-a", domainAttemptId, itemsDone: 0, itemsTotal: old.itemsTotal, nowSec: 1000,
  });
  seedPendingAttempt(sqlite, pendingAttemptId);
  await seedCheckpointFrontier(db, { slotStartedAt: 2000, invocationId: "superseder", nowSec: 2000 });
  completeCohort(sqlite, 2000, 2100);
}

async function expectRetired(db: D1Database, nowSec: number, retired: number) {
  expect(await retireSupersededLiveReserveCheckpoints(db, nowSec)).toBe(retired);
}

describe("scheduled recovery checkpoint", () => {
  const openDatabases: DatabaseSync[] = [];

  afterEach(() => {
    for (const sqlite of openDatabases.splice(0)) sqlite.close();
    vi.useRealTimers();
  });

  function harness() {
    const value = createHarness();
    openDatabases.push(value.sqlite);
    return value;
  }

  it("retains cohort grading through handoff, unstarted release and crash recovery", async () => {
    const { db } = harness();
    const owner = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "producer", itemsTotal: 3, nowSec: 1_700,
    });
    await advanceLiveReserveCheckpoint(db, owner, { nextItemKey: "coin-1", itemsDone: 1, nowSec: 1_701 });
    const grading = {
      itemsDone: 1, complete: true, synced: 0, failed: 1, persistenceFailed: 0, circuitSkipped: 0, attemptedCoins: 1,
    };
    await setLiveReserveCheckpointCohortGrading(db, owner, grading);
    await setLiveReserveCheckpointCohortGrading(db, owner, grading);
    const loaded = await loadCheckpoint(db, owner);
    expect(loaded?.cohortGrading).toEqual(grading);
    expect(loaded?.childDispositions).not.toHaveProperty("_reserveSyncGrading");
    await continueLiveReserveCheckpoint(db, owner);
    const claim = await claimFixtureRecovery(db, "continuation", 1_710);
    if (claim.disposition !== "claimed") throw new Error("expected continuation");
    expect(claim.checkpoint.cohortGrading).toEqual(grading);
    expect(await releaseUnstartedLiveReserveRecoveryClaim(db, claim.checkpoint)).toEqual({ disposition: "released" });
    const next = await claimFixtureRecovery(db, "recovery", 1_711);
    if (next.disposition !== "claimed") throw new Error("expected recovery");
    await expect(setLiveReserveCheckpointCohortGrading(db, owner, grading))
      .rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
    await expect(setLiveReserveCheckpointCohortGrading(db, next.checkpoint, { ...grading, itemsDone: 2 }))
      .rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
    await prepareRecovery(db, { slotStartedAt: 1_700, nowSec: 2_700 });
    expect((await loadCheckpoint(db, { ...owner, attemptNo: 2 }))?.cohortGrading).toEqual(grading);
  });

  it("hands a producer and two continuations through one frontier and persists the cohort completion clock", async () => {
    const { sqlite, db } = harness();
    let owner = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "producer", nextItemKey: "coin-0", itemsTotal: 3, nowSec: 1_700,
    });
    for (let index = 0; index < 3; index++) {
      const oldOwner = owner;
      await setChildDisposition(db, owner, "sync-live-reserves", "running", 1_701 + index);
      await markItemStarted(db, owner, {
        itemKey: `coin-${index}`, domainAttemptId: `domain-${index}`, itemsDone: index, itemsTotal: 3, nowSec: 1_701 + index,
      });
      await advanceLiveReserveCheckpoint(db, owner, {
        nextItemKey: index === 2 ? null : `coin-${index + 1}`, itemsDone: index + 1, nowSec: 1_702 + index,
      });
      await setChildDisposition(db, owner, "sync-live-reserves",
        index === 2 ? "completed" : "continuation_pending", 1_702 + index);
      if (index === 2) break;
      await continueLiveReserveCheckpoint(db, owner);
      const claim = await claimFixtureRecovery(db, `continuation-${index + 1}`, 1_710 + index);
      if (claim.disposition !== "claimed") throw new Error("expected normal continuation claim");
      owner = claim.checkpoint;
      expect(owner).toMatchObject({
        attemptNo: 1, nextItemKey: `coin-${index + 1}`, itemsDone: index + 1,
        childDispositions: { "sync-live-reserves": "continuation_pending" },
      });
      await expect(advanceLiveReserveCheckpoint(db, oldOwner, { nextItemKey: "wrong-head", itemsDone: 0 }))
        .rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
      await expect(continueLiveReserveCheckpoint(db, oldOwner)).rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
    }
    for (const job of CHILD_JOBS) {
      await setChildDisposition(db, owner, job, "completed", 1_749);
    }
    await finishLiveReserveCheckpoint(db, owner, { state: "completed", nowSec: 1_750 });
    expect(await loadCheckpoint(db, owner)).toMatchObject({
      state: "completed", completedAt: 1_750, slotStartedAt: 1_700, nextItemKey: null, itemsDone: 3,
    });
    expect(countOf(sqlite, "worker_scheduled_checkpoints")).toEqual({ count: 1 });
  });

  it("refuses normal handoff while an item or a child is still running", async () => {
    const { db } = harness();
    const owner = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "producer", nextItemKey: "coin", itemsTotal: 1,
    });
    await markItemStarted(db, owner, {
      itemKey: "coin", domainAttemptId: "pending", itemsDone: 0, itemsTotal: 1,
    });
    await expect(continueLiveReserveCheckpoint(db, owner)).rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
    await advanceLiveReserveCheckpoint(db, owner, { nextItemKey: null, itemsDone: 1 });
    await setChildDisposition(db, owner, "sync-live-reserves", "running");
    await expect(continueLiveReserveCheckpoint(db, owner)).rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
    const reason = "reserve-seal-overload:seal-batch";
    await setChildDisposition(db, owner, owner.job, "failed");
    await continueLiveReserveCheckpoint(db, owner, reason);
    expect(await loadCheckpoint(db, owner)).toMatchObject({
      state: "ready", error: reason, itemsDone: 1, nextItemKey: null,
      childDispositions: { "sync-live-reserves": "continuation_pending" },
    });
  });

  it.each(["pre-commit", "post-commit"] as const)("acknowledges its exact recovery claim after %s response loss", async (failure) => {
    const { sqlite, db } = harness();
    const checkpoint = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "original-producer", nextItemKey: "coin-suffix", nowSec: 1_700,
    });
    await continueLiveReserveCheckpoint(db, checkpoint);
    const { faultDb, wasInjected } = makeRecoveryClaimFaultDb(sqlite, { preCommit: failure === "pre-commit" });
    vi.useFakeTimers();
    const pending = claimFixtureRecovery(faultDb, "recovery-owner", 1_711);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ disposition: "claimed", checkpoint: {
      scheduleKey: "fourHourlyReserveSync", slotStartedAt: 1_700, job: "sync-live-reserves",
      attemptNo: 1, executionGeneration: 1, state: "recovering", invocationId: "recovery-owner",
      recoveryOwner: "recovery-owner", recoveryLeaseUntil: 2_611, nextItemKey: "coin-suffix",
    } });
    expect(wasInjected()).toBe(true);
    const claimed = await loadCheckpoint(db, checkpoint);
    expect(claimed).toMatchObject({ invocationId: "recovery-owner", recoveryOwner: "recovery-owner" });
    expect(await claimFixtureRecovery(db, "foreign-owner", 1_712)).toEqual({ disposition: "none" });
    expect(await loadCheckpoint(db, checkpoint)).toEqual(claimed);
  });

  it.each([
    "schedule_key = 'foreign-schedule'",
    "slot_started_at = slot_started_at + 1",
    "job = 'foreign-job'",
    "attempt_no = attempt_no + 1",
    "execution_generation = execution_generation + 1",
    "state = 'ready'",
    "invocation_id = 'original-producer'",
    "recovery_owner = 'foreign-owner'",
    "recovery_lease_until = recovery_lease_until + 1",
  ])("refuses ambiguous recovery readback after %s", async (mutation) => {
    const { sqlite, db } = harness();
    const checkpoint = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "original-producer", nowSec: 1_700,
    });
    await continueLiveReserveCheckpoint(db, checkpoint);
    let replaced: unknown;
    const { faultDb, wasInjected } = makeRecoveryClaimFaultDb(sqlite, {
      onPostCommit() {
        sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET ${mutation}`).run();
        replaced = sqlite.prepare("SELECT * FROM worker_scheduled_checkpoints").all();
      },
    });
    vi.useFakeTimers();
    const pending = claimFixtureRecovery(faultDb, "recovery-owner", 1_711);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual({ disposition: "none" });
    expect(wasInjected()).toBe(true);
    expect(sqlite.prepare("SELECT * FROM worker_scheduled_checkpoints").all()).toEqual(replaced);
  });

  async function claimUnstartedRecovery(db: D1Database) {
    const checkpoint = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_700, invocationId: "original-owner", nextItemKey: "coin-suffix", itemsTotal: 10, nowSec: 1_701,
    });
    await markItemStarted(db, checkpoint, {
      itemKey: "coin-suffix", domainAttemptId: "abandoned-domain-attempt", itemsDone: 4, itemsTotal: 10, nowSec: 1_702,
    });
    await setChildDisposition(db, checkpoint, "sync-kinesis-supply", "completed", 1_703);
    await prepareRecovery(db, { slotStartedAt: 1_700, nowSec: 1_710 });
    const claim = await claimFixtureRecovery(db, "recovery-owner", 1_711);
    if (claim.disposition !== "claimed") throw new Error("expected recovery claim");
    return claim.checkpoint;
  }

  it("releases an untouched claim with its old domain fence and immediately reclaims the same suffix", async () => {
    const { sqlite, db } = harness();
    const claimed = await claimUnstartedRecovery(db);
    expect(claimed.currentItemKey).toBeNull();
    expect(claimed.currentDomainAttemptId).toBe("abandoned-domain-attempt");
    expect(await releaseUnstartedLiveReserveRecoveryClaim(db, claimed)).toEqual({ disposition: "released" });
    expect(await loadCheckpoint(db, claimed)).toEqual({
      ...claimed, state: "ready", recoveryOwner: null, recoveryLeaseUntil: null, updatedAt: expect.any(Number),
    });
    const nextClaim = await claimFixtureRecovery(db, "next-poll-owner", 1_712);
    expect(nextClaim).toMatchObject({ disposition: "claimed", checkpoint: {
      attemptNo: claimed.attemptNo, executionGeneration: claimed.executionGeneration,
      sourceAttemptNo: claimed.sourceAttemptNo, nextItemKey: "coin-suffix", itemsDone: 4,
      currentItemKey: null, currentDomainAttemptId: "abandoned-domain-attempt",
      childDispositions: { "sync-kinesis-supply": "completed" },
      invocationId: "next-poll-owner", recoveryOwner: "next-poll-owner",
    } });
    expect(await releaseUnstartedLiveReserveRecoveryClaim(db, claimed)).toEqual({ disposition: "not-owned" });
    expect(await loadCheckpoint(db, claimed)).toEqual(nextClaim.disposition === "claimed" ? nextClaim.checkpoint : null);
    expect(countOf(sqlite, "worker_scheduled_checkpoints")).toEqual({ count: 2 });
  });

  it.each([
    ["replacement invocation", "invocation_id = 'replacement'", "not-owned"],
    ["replacement owner", "recovery_owner = 'replacement'", "not-owned"],
    ["replacement generation", "execution_generation = execution_generation + 1", "not-owned"],
    ["different schedule", "schedule_key = 'different-slot'", "not-owned"],
    ["different slot", "slot_started_at = 1701", "not-owned"],
    ["different job", "job = 'different-job'", "not-owned"],
    ["different attempt", "attempt_no = attempt_no + 1", "not-owned"],
    ["started item", "current_item_key = 'coin-suffix'", "already-started"],
    ["running child", "child_dispositions_json = json_set(child_dispositions_json, '$.\"sync-live-reserves\"', 'running')", "already-started"],
    ["completed child", "child_dispositions_json = json_set(child_dispositions_json, '$.\"sync-live-reserves\"', 'completed')", "already-started"],
    ["reset inherited child", "child_dispositions_json = json_set(child_dispositions_json, '$.\"sync-kinesis-supply\"', 'not_started')", "not-owned"],
    ["advanced progress", "items_done = items_done + 1", "not-owned"],
    ["changed total", "items_total = items_total + 1", "not-owned"],
    ["changed suffix", "next_item_key = 'different-coin'", "not-owned"],
    ["changed domain fence", "current_domain_attempt_id = 'new-domain-attempt'", "not-owned"],
    ["changed queue", "queue_hash = 'replacement-queue'", "not-owned"],
    ["changed source attempt", "source_attempt_no = source_attempt_no + 1", "not-owned"],
    ["renewed lease", "recovery_lease_until = recovery_lease_until + 1", "not-owned"],
    ["changed timestamp", "updated_at = updated_at + 1", "not-owned"],
    ["terminal timestamp", "completed_at = 1712", "not-owned"],
    ["completed row", "state = 'completed'", "not-owned"],
    ["failed row", "state = 'failed'", "not-owned"],
    ["abandoned row", "state = 'platform_abandoned'", "not-owned"],
  ])("refuses to release a %s without mutating its persisted checkpoint", async (_case, mutation, disposition) => {
    const { sqlite, db } = harness();
    const claimed = await claimUnstartedRecovery(db);
    sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET ${mutation} WHERE attempt_no = 2`).run();
    const before = sqlite.prepare("SELECT * FROM worker_scheduled_checkpoints ORDER BY attempt_no").all();
    expect(await releaseUnstartedLiveReserveRecoveryClaim(db, claimed)).toEqual({ disposition });
    expect(sqlite.prepare("SELECT * FROM worker_scheduled_checkpoints ORDER BY attempt_no").all()).toEqual(before);
  });

  it("does not release progress changed at the release CAS boundary", async () => {
    const { sqlite, db } = harness();
    const claimed = await claimUnstartedRecovery(db);
    const racingDb = createSqliteD1(sqlite, { onRun: (sql) => {
      if (sql.includes("SET state = 'ready'")) sqlite.prepare(
        "UPDATE worker_scheduled_checkpoints SET items_done = 5 WHERE attempt_no = 2",
      ).run();
    } });
    expect(await releaseUnstartedLiveReserveRecoveryClaim(racingDb, claimed)).toEqual({ disposition: "not-owned" });
    expect(await loadCheckpoint(db, claimed)).toEqual({ ...claimed, itemsDone: 5 });
  });

  it("refuses a snapshot of an already-started replay", async () => {
    const { db } = harness();
    const claimed = await claimUnstartedRecovery(db);
    await setChildDisposition(db, claimed, "sync-live-reserves", "running", 1_712);
    const started = await loadCheckpoint(db, claimed);
    if (!started) throw new Error("expected started checkpoint");
    expect(await releaseUnstartedLiveReserveRecoveryClaim(db, started)).toEqual({ disposition: "already-started" });
    expect(await loadCheckpoint(db, claimed)).toEqual(started);
  });

  it("retires incompatible debt only after full-cohort supersession and expired leases, fencing exact pending attempts", async () => {
    const { sqlite, db } = harness();
    const old = await seedCheckpointFrontier(db, {
      slotStartedAt: 1000, invocationId: "old", queueHash: "obsolete", nowSec: 1000,
    });
    await markItemStarted(db, old, {
      itemKey: "coin-a", domainAttemptId: "old-attempt", itemsDone: 0, itemsTotal: old.itemsTotal, nowSec: 1000,
    });
    seedPendingAttempt(sqlite, "old-attempt");
    await expectRetired(db, 3000, 0);
    await seedCheckpointFrontier(db, { slotStartedAt: 2000, invocationId: "new", nowSec: 2000 });
    sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET state = 'completed', completed_at = 2100,
      next_item_key = NULL WHERE slot_started_at = 2000`).run();
    seedFinishedSlot(sqlite, 2000, "new", "ok", 2100);
    await expectRetired(db, 3000, 0);
    sqlite.prepare("UPDATE worker_scheduled_checkpoints SET items_done = items_total WHERE slot_started_at = 2000").run();
    sqlite.prepare(`INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
      VALUES ('sync-live-reserves', 'active', 3100, 3000, 3000)`).run();
    await expectRetired(db, 3000, 0);
    sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET state = 'recovering', recovery_owner = 'claimant',
      recovery_lease_until = 3300 WHERE slot_started_at = 1000`).run();
    await expectRetired(db, 3200, 0);
    expect(sqlite.prepare("SELECT pending_attempt_id FROM reserve_sync_state").get()).toEqual({ pending_attempt_id: "old-attempt" });
    await expectRetired(db, 3400, 1);
    await expectRetired(db, 3400, 0);
    expect(sqlite.prepare("SELECT pending_attempt_id, last_status FROM reserve_sync_state").get()).toEqual({
      pending_attempt_id: null, last_status: "error",
    });
    expect(sqlite.prepare("SELECT attempt_id FROM reserve_sync_attempt_history").all()).toEqual([{ attempt_id: "old-attempt" }]);
    const supersededBy = {
      scheduleKey: "fourHourlyReserveSync", slotStartedAt: 2000, job: "sync-live-reserves",
      attemptNo: 1, executionGeneration: 1, invocationId: "new", queueHash: LIVE_RESERVE_QUEUE_HASH,
    };
    const retired = sqlite.prepare("SELECT superseded_by_json FROM worker_scheduled_checkpoints WHERE slot_started_at = 1000").get()!;
    expect(JSON.parse(retired.superseded_by_json as string)).toEqual(supersededBy);
    const attempt = sqlite.prepare("SELECT metadata FROM reserve_sync_attempt_history").get()!;
    expect(JSON.parse(attempt.metadata as string)).toMatchObject({ supersededBy });
    expect((await markItemStarted(db, old, {
      itemKey: "coin-a", domainAttemptId: "late", itemsDone: 0, itemsTotal: old.itemsTotal,
    })).meta.changes).toBe(0);
    expect(sqlite.prepare("SELECT lease_owner FROM cron_leases").get()).toEqual({ lease_owner: "active" });
  });

  it("retires drifted running, ready, and abandoned debt after a full cohort completes in a degraded slot", async () => {
    const { sqlite, db } = harness();
    for (const [index, state] of ["running", "ready", "platform_abandoned"].entries()) {
      const slotStartedAt = 1000 + index;
      await seedCheckpointFrontier(db, { slotStartedAt, invocationId: `old-${state}`, queueHash: "obsolete", nowSec: slotStartedAt });
      sqlite.prepare("UPDATE worker_scheduled_checkpoints SET state = ? WHERE slot_started_at = ?").run(state, slotStartedAt);
    }
    await seedCheckpointFrontier(db, { slotStartedAt: 2000, invocationId: "new", nowSec: 2000 });
    completeCohort(sqlite, 2000, 2100);
    sqlite.prepare(`INSERT INTO cron_slot_executions
      (slot_key, slot_started_at, state, result_status, execution_owner, execution_generation, started_at, updated_at)
      VALUES ('fourHourlyReserveSync', 2000, 'running', NULL, 'new', 1, 2000, 2100)`).run();
    await expectRetired(db, 3000, 0);
    sqlite.prepare(`UPDATE cron_slot_executions SET state = 'finished', result_status = 'degraded',
      finished_at = 2100 WHERE slot_started_at = 2000`).run();
    await expectRetired(db, 3000, 3);
    expect(sqlite.prepare("SELECT state, error FROM worker_scheduled_checkpoints WHERE queue_hash = 'obsolete' ORDER BY slot_started_at").all()).toEqual(
      Array.from({ length: 3 }, () => ({ state: "failed", error: "checkpoint-superseded-by-newer-full-cohort" })),
    );
    const preparation = await prepareEligibleLiveReserveCheckpointRecoveries(db, { staleAfterSec: 120, nowSec: 3000, limit: 1 });
    expect(preparation.inspection).toMatchObject({
      incompatibleCheckpointCount: 0, eligibleCheckpointCount: 0, readyCheckpointCount: 0,
    });
    await expectRetired(db, 3000, 0);
  });

  it("retires five active incompatible frontiers before more than 25 older abandoned rows and records the deterministic superseder", async () => {
    const { sqlite, db } = harness();
    for (let index = 0; index < 35; index++) {
      const slotStartedAt = index < 30 ? 1000 + index : 2000 + index;
      await seedCheckpointFrontier(db, { slotStartedAt, invocationId: `old-${index}`, queueHash: "obsolete", nowSec: slotStartedAt });
      sqlite.prepare("UPDATE worker_scheduled_checkpoints SET state = ? WHERE slot_started_at = ?")
        .run(index < 30 ? "platform_abandoned" : index % 2 ? "ready" : "recovering", slotStartedAt);
    }
    for (const slotStartedAt of [3000, 4000]) {
      await seedCheckpointFrontier(db, { slotStartedAt, invocationId: `new-${slotStartedAt}`, nowSec: slotStartedAt });
      completeCohort(sqlite, slotStartedAt, slotStartedAt + 100);
      seedFinishedSlot(sqlite, slotStartedAt, "producer", "degraded", slotStartedAt + 100);
    }
    sqlite.prepare(`INSERT INTO worker_scheduled_checkpoints
      (schedule_key, slot_started_at, job, attempt_no, execution_generation, invocation_id, queue_hash,
       state, items_done, items_total, created_at, updated_at, completed_at)
      SELECT schedule_key, slot_started_at, job, 3, 3, 'newest-attempt', queue_hash,
        'completed', items_done, items_total, created_at, updated_at, completed_at
      FROM worker_scheduled_checkpoints WHERE slot_started_at = 4000`).run();
    await expectRetired(db, 5000, 25);
    const active = sqlite.prepare("SELECT state, superseded_by_json FROM worker_scheduled_checkpoints WHERE queue_hash = 'obsolete' AND slot_started_at >= 2000").all();
    expect(active).toHaveLength(5);
    for (const row of active) {
      expect(row.state).toBe("failed");
      expect(JSON.parse(row.superseded_by_json as string)).toEqual({
        scheduleKey: "fourHourlyReserveSync", slotStartedAt: 4000, job: "sync-live-reserves",
        attemptNo: 3, executionGeneration: 3, invocationId: "newest-attempt", queueHash: LIVE_RESERVE_QUEUE_HASH,
      });
    }
    await expectRetired(db, 5000, 10);
    await expectRetired(db, 5000, 0);
  });

  it("does not supersede against a changed identity between selection and the atomic retirement batch", async () => {
    const { sqlite, db } = harness();
    await supersedeStartedItem(db, sqlite, "pending", "pending");
    seedFinishedSlot(sqlite, 2000, "producer", null, 2100);
    const racingDb = createSqliteD1(sqlite, { onRun: (sql) => {
      if (sql.includes("superseded_by_json = ?")) sqlite.prepare(
        "UPDATE worker_scheduled_checkpoints SET invocation_id = 'replacement' WHERE slot_started_at = 2000",
      ).run();
    } });
    expect(await retireSupersededLiveReserveCheckpoints(racingDb, 3000)).toBe(0);
    expect(sqlite.prepare("SELECT state, superseded_by_json FROM worker_scheduled_checkpoints WHERE slot_started_at = 1000").get())
      .toEqual({ state: "running", superseded_by_json: null });
    expect(sqlite.prepare("SELECT pending_attempt_id FROM reserve_sync_state").get()).toEqual({ pending_attempt_id: "pending" });
    expect(countOf(sqlite, "reserve_sync_attempt_history")).toEqual({ count: 0 });
  });

  it.each(["operator-without-slot", "wrong-hash", "incomplete", "active-heartbeat", "different-pending-attempt"])(
    "preserves supersession and domain authority at the %s boundary", async (boundary) => {
      const { sqlite, db } = harness();
      await supersedeStartedItem(db, sqlite, "old-attempt", "new-attempt");
      if (boundary !== "operator-without-slot") seedFinishedSlot(sqlite, 2000, "producer", null, 2100);
      if (boundary === "wrong-hash") sqlite.prepare("UPDATE worker_scheduled_checkpoints SET queue_hash = 'other-obsolete' WHERE slot_started_at = 2000").run();
      if (boundary === "incomplete") sqlite.prepare("UPDATE worker_scheduled_checkpoints SET items_done = items_total - 1 WHERE slot_started_at = 2000").run();
      if (boundary === "active-heartbeat") sqlite.prepare(`INSERT INTO cron_slot_executions
        (slot_key, slot_started_at, state, execution_owner, execution_generation, started_at, updated_at)
        VALUES ('fourHourlyReserveSync', 1000, 'running', 'still-live', 1, 1000, 3000)`).run();
      expect(await retireSupersededLiveReserveCheckpoints(db, 3000)).toBe(boundary === "different-pending-attempt" ? 1 : 0);
      expect(sqlite.prepare("SELECT pending_attempt_id FROM reserve_sync_state").get()).toEqual({ pending_attempt_id: "new-attempt" });
      expect(countOf(sqlite, "reserve_sync_attempt_history")).toEqual({ count: 0 });
    },
  );

  it("fences an abandoned attempt, clears only its pending domain attempt, and creates attempt two", async () => {
    const { sqlite, db } = harness();
    const checkpoint = await seedFrontier(db, 1_000, 1_001, { workerVersion: "version-a" });
    await markItemStarted(db, checkpoint, {
      itemKey: "coin-b", domainAttemptId: "domain-attempt-1", itemsDone: 147, itemsTotal: 276, nowSec: 1_010,
    });
    seedPendingAttempt(sqlite, "domain-attempt-1", { coinId: "coin-b", adapter: "mento", breaker: "live-reserves:mento", attemptedAt: 1_011 });
    seedPendingAttempt(sqlite, "domain-attempt-2", { coinId: "coin-c", adapter: "other", breaker: "live-reserves:other", attemptedAt: 1_012 });

    expect(await prepareRecovery(db, { slotStartedAt: 1_000, nowSec: 1_100 })).toEqual({
      abandonedAttemptNo: 1, recoveryAttemptNo: 2, currentItemKey: "coin-b", currentDomainAttemptId: "domain-attempt-1",
    });
    expect(sqlite.prepare("SELECT state FROM worker_scheduled_checkpoints WHERE attempt_no = 1").get())
      .toEqual({ state: "platform_abandoned" });
    const readyDispositions = Object.fromEntries(CHILD_JOBS.map((job) => [job, job === "sync-live-reserves" ? "continuation_pending" : "not_started"]));
    expect(await loadCheckpoint(db, { slotStartedAt: 1_000, attemptNo: 2 })).toMatchObject({
      state: "ready", executionGeneration: 2, nextItemKey: "coin-b",
      currentDomainAttemptId: "domain-attempt-1", itemsDone: 147, childDispositions: readyDispositions,
    });
    const sharedRow = {
      schedule_key: "fourHourlyReserveSync", slot_started_at: 1_000, job: "sync-live-reserves",
      worker_version: "version-a", queue_hash: LIVE_RESERVE_QUEUE_HASH, next_item_key: "coin-b",
      current_domain_attempt_id: "domain-attempt-1", items_done: 147, items_total: 276,
      recovery_owner: null, recovery_lease_until: null, updated_at: 1_100, superseded_by_json: null,
    };
    expect(sqlite.prepare("SELECT * FROM worker_scheduled_checkpoints WHERE slot_started_at = 1000 ORDER BY attempt_no").all()).toEqual([
      {
        ...sharedRow, attempt_no: 1, execution_generation: 1, invocation_id: "slot-owner-1", state: "platform_abandoned",
        current_item_key: "coin-b",
        child_dispositions_json: JSON.stringify(Object.fromEntries(CHILD_JOBS.map((job) => [job, "platform_abandoned"]))),
        source_attempt_no: null, error: "scheduled invocation ended before terminal checkpoint", created_at: 1_001, completed_at: 1_100,
      },
      {
        ...sharedRow, attempt_no: 2, execution_generation: 2,
        invocation_id: "recovery-pending:fourHourlyReserveSync:1000:sync-live-reserves:2", state: "ready",
        current_item_key: null, child_dispositions_json: JSON.stringify(readyDispositions),
        source_attempt_no: 1, error: null, created_at: 1_100, completed_at: null,
      },
    ]);
    expect(sqlite.prepare("SELECT pending_attempt_id, last_error FROM reserve_sync_state WHERE stablecoin_id = 'coin-b'").get())
      .toMatchObject({ pending_attempt_id: null, last_error: expect.stringContaining("scheduled invocation ended") });
    expect(sqlite.prepare("SELECT pending_attempt_id, last_error FROM reserve_sync_state WHERE stablecoin_id = 'coin-c'").get())
      .toEqual({ pending_attempt_id: "domain-attempt-2", last_error: null });
    expect(sqlite.prepare("SELECT status, attempt_id FROM reserve_sync_attempt_history").get())
      .toEqual({ status: "error", attempt_id: "domain-attempt-1" });
    await expect(claimFixtureRecovery(db, "recovery-owner-after-isolate-restart", 1_101, 60))
      .resolves.toMatchObject({ disposition: "claimed", checkpoint: { attemptNo: 2, state: "recovering" } });
    expect(countOf(sqlite, "reserve_sync_attempt_history WHERE attempt_id = 'domain-attempt-1'")).toEqual({ count: 1 });
    await expect(advanceLiveReserveCheckpoint(db, checkpoint, { nextItemKey: "coin-c", itemsDone: 148 }))
      .rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
  });

  it("rolls back checkpoint, reserve-attempt, and ready-attempt writes when atomic preparation faults", async () => {
    const { sqlite, db } = harness();
    const checkpoint = await seedCheckpointFrontier(db, {
      slotStartedAt: 1_200, invocationId: "slot-owner-fault", nextItemKey: "coin-fault", itemsTotal: 10, nowSec: 1_201,
    });
    await markItemStarted(db, checkpoint, {
      itemKey: "coin-fault", domainAttemptId: "domain-attempt-fault", itemsDone: 4, itemsTotal: 10, nowSec: 1_210,
    });
    seedPendingAttempt(sqlite, "domain-attempt-fault", { coinId: "coin-fault", adapter: "adapter", breaker: "breaker", attemptedAt: 1210 });
    const faultDb = createSqliteD1(sqlite, {
      onRun(sql) { if (sql.includes("UPDATE reserve_sync_state")) throw new Error("injected reserve abandonment fault"); },
    });

    await expect(prepareRecovery(faultDb, { slotStartedAt: 1_200, nowSec: 1_300 }))
      .rejects.toThrow("injected reserve abandonment fault");

    expect(sqlite.prepare(
      "SELECT state, current_item_key, current_domain_attempt_id, updated_at, completed_at FROM worker_scheduled_checkpoints WHERE slot_started_at = 1200 AND attempt_no = 1",
    ).get()).toEqual({
      state: "running", current_item_key: "coin-fault", current_domain_attempt_id: "domain-attempt-fault",
      updated_at: 1_210, completed_at: null,
    });
    expect(countOf(sqlite, "worker_scheduled_checkpoints WHERE slot_started_at = 1200")).toEqual({ count: 1 });
    expect(sqlite.prepare("SELECT pending_attempt_id, last_error FROM reserve_sync_state WHERE stablecoin_id = 'coin-fault'").get())
      .toEqual({ pending_attempt_id: "domain-attempt-fault", last_error: null });
    expect(countOf(sqlite, "reserve_sync_attempt_history WHERE stablecoin_id = 'coin-fault'")).toEqual({ count: 0 });
  });

  it("preserves completed children, marks only unfinished children abandoned, and ignores duplicate sweeps", async () => {
    const { sqlite, db } = harness();
    const checkpoint = await seedFrontier(db, 1_500, 1_501);
    await advanceLiveReserveCheckpoint(db, checkpoint, { nextItemKey: null, itemsDone: 276, nowSec: 1_509 });
    await setChildDisposition(db, checkpoint, "sync-live-reserves", "completed", 1_510);
    const insertRun = sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata, slot_started_at) VALUES (?, ?, 0, ?, ?, 1500)");
    insertRun.run("sync-live-reserves", 1_505, "ok", JSON.stringify({ childDisposition: "completed" }));
    insertRun.run("sync-redemption-backstops", 1_506, "degraded", JSON.stringify({ skippedReason: "upstream-blocked:sync-live-reserves", childDisposition: "not_started" }));

    await expect(prepareRecovery(db, { slotStartedAt: checkpoint.slotStartedAt, nowSec: 1_600 }))
      .resolves.toMatchObject({ abandonedAttemptNo: 1, recoveryAttemptNo: 2 });

    expect((await loadCheckpoint(db, { slotStartedAt: checkpoint.slotStartedAt, attemptNo: 1 }))?.childDispositions).toEqual({
      "sync-live-reserves": "completed", "sync-redemption-backstops": "platform_abandoned",
      "sync-kinesis-supply": "platform_abandoned", "cron-sentinel": "platform_abandoned",
    });
    expect((await loadCheckpoint(db, { slotStartedAt: checkpoint.slotStartedAt, attemptNo: 2 }))?.childDispositions).toEqual({
      "sync-live-reserves": "completed", "sync-redemption-backstops": "not_started",
      "sync-kinesis-supply": "not_started", "cron-sentinel": "not_started",
    });
    await expect(prepareRecovery(db, { slotStartedAt: checkpoint.slotStartedAt, nowSec: 1_601 })).resolves.toBeNull();
    expect(countOf(sqlite, "worker_scheduled_checkpoints")).toEqual({ count: 2 });
  });

  it("preserves completed independent children when the reserve frontier is unfinished", async () => {
    const { db } = harness();
    const checkpoint = await seedFrontier(db, 1_600, 1_601, { nextItemKey: "coin-b" });
    await setChildDisposition(db, checkpoint, "sync-kinesis-supply", "completed", 1_602);
    await prepareRecovery(db, { slotStartedAt: checkpoint.slotStartedAt, nowSec: 1_610 });

    expect((await loadCheckpoint(db, { slotStartedAt: checkpoint.slotStartedAt, attemptNo: 2 }))?.childDispositions).toEqual({
      "sync-live-reserves": "not_started", "sync-redemption-backstops": "not_started",
      "sync-kinesis-supply": "completed", "cron-sentinel": "not_started",
    });
  });

  it("allows only one recovery owner to win the ready-checkpoint CAS", async () => {
    const { db } = harness();
    const first = await seedFrontier(db, 1_700, 1_701);
    await prepareRecovery(db, { slotStartedAt: first.slotStartedAt, nowSec: 1_710 });

    const claims = await Promise.all([
      claimFixtureRecovery(db, "recovery-owner-a", 1_711, 60),
      claimFixtureRecovery(db, "recovery-owner-b", 1_711, 60),
    ]);
    expect(claims.filter((claim) => claim.disposition === "claimed")).toHaveLength(1);
    expect(claims.find((claim) => claim.disposition === "claimed")).toMatchObject({ checkpoint: { state: "recovering" } });
  });

  it("prepares and claims the exact suffix after a budget-truncated degraded slot", async () => {
    const { sqlite, db } = harness();
    const checkpoint = await seedFrontier(db, 1_800, 1_801, { itemsTotal: 100 });
    await advanceLiveReserveCheckpoint(db, checkpoint, { nextItemKey: "coin-z", itemsDone: 99, nowSec: 1_805 });
    await setChildDisposition(db, checkpoint, "sync-live-reserves", "completed", 1_806);
    seedFinishedSlot(sqlite, 1800, "slot-owner-1", "degraded", 1810);
    sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata, slot_started_at) VALUES (?, ?, 0, 'degraded', ?, ?)")
      .run("sync-live-reserves", 1_805, JSON.stringify({ runBudgetTruncated: true, deferredCoins: 1 }), 1_800);

    const prepared = await prepareEligibleLiveReserveCheckpointRecoveries(db, { staleAfterSec: 120, nowSec: 1_820 });
    expect(prepared.prepared).toEqual([expect.objectContaining({ abandonedAttemptNo: 1, recoveryAttemptNo: 2 })]);
    expect(await claimFixtureRecovery(db, "recovery-owner-2", 1_821, 60)).toMatchObject({
      disposition: "claimed",
      checkpoint: {
        attemptNo: 2, state: "recovering", nextItemKey: "coin-z", itemsDone: 99,
        childDispositions: expect.objectContaining({ "sync-live-reserves": "continuation_pending" }),
      },
    });
  });

  it("does not let a late duplicate producer invocation adopt an existing checkpoint", async () => {
    const { db } = harness();
    await seedFrontier(db, 1_650, 1_651, { invocationId: "original-owner" });
    await expect(beginLiveReserveCheckpoint(db, { slotStartedAt: 1_650, invocationId: "late-owner", nowSec: 1_700 }))
      .rejects.toBeInstanceOf(ScheduledCheckpointOwnershipLostError);
  });

  it.each([0, SYNC_ORDERED_CONFIGURED_COINS.length - 1])("quarantines only the second interruption at frontier %i", async (itemsDone) => {
    const { sqlite, db } = harness();
    const slotStartedAt = 2_000;
    const owner = await beginLiveReserveCheckpoint(db, { slotStartedAt, invocationId: "producer", nowSec: slotStartedAt });
    const coinId = SYNC_ORDERED_CONFIGURED_COINS[itemsDone]!.id;
    const progress = { itemKey: coinId, itemsDone, itemsTotal: owner.itemsTotal };
    seedPendingAttempt(sqlite, "first", { coinId });
    sqlite.prepare("INSERT INTO reserve_composition (stablecoin_id, slices, fetched_at, source, attempt_id) VALUES (?, '[]', 999, 'm0', 'good')").run(coinId);
    sqlite.exec("UPDATE reserve_sync_state SET last_success_at = 999, last_success_attempt_id = 'good'");
    await markItemStarted(db, owner, { ...progress, domainAttemptId: "first", nowSec: 2_001 });
    await prepareRecovery(db, { slotStartedAt, nowSec: 2_100 });
    const retry = await claimFixtureRecovery(db, "retry", 2_101, 60);
    if (retry.disposition !== "claimed") throw new Error("expected retry");
    expect(retry.checkpoint).toMatchObject({ nextItemKey: coinId, itemsDone });
    await markItemStarted(db, retry.checkpoint, { ...progress, domainAttemptId: "second", nowSec: 2_102 });
    sqlite.exec("UPDATE reserve_sync_state SET pending_attempt_id = 'second', last_attempt_id = 'second'");
    expect(await claimFixtureRecovery(db, "resume", 2_200)).toMatchObject({
      disposition: "claimed", checkpoint: {
        nextItemKey: SYNC_ORDERED_CONFIGURED_COINS[itemsDone + 1]?.id ?? null, itemsDone: itemsDone + 1,
        currentItemKey: null, currentDomainAttemptId: null, cohortGrading: { failed: 1, attemptedCoins: 1 },
      },
    });
    expect(sqlite.prepare("SELECT * FROM reserve_sync_state").get()).toMatchObject({
      last_status: "error", pending_attempt_id: null, last_success_at: 999, last_success_attempt_id: "good",
    });
    expect(sqlite.prepare("SELECT fetched_at, attempt_id FROM reserve_composition").get()).toEqual({ fetched_at: 999, attempt_id: "good" });
    expect(sqlite.prepare("SELECT json_extract(metadata, '$.reason') AS reason FROM reserve_sync_attempt_history WHERE attempt_id = 'second'").get())
      .toEqual({ reason: "platform-abandoned-quarantine" });
  });

  it("requeues an expired recovery under the next attempt number", async () => {
    const { sqlite, db } = harness();
    const first = await seedFrontier(db, 2_000, 2_001);
    await prepareRecovery(db, { slotStartedAt: first.slotStartedAt, nowSec: 2_100 });
    const second = await claimFixtureRecovery(db, "recovery-owner-2", 2_101, 60);
    expect(second).toMatchObject({ disposition: "claimed", checkpoint: { attemptNo: 2, state: "recovering" } });
    if (second.disposition !== "claimed") throw new Error("expected recovery claim");
    await markItemStarted(db, second.checkpoint, {
      itemKey: "coin-c", domainAttemptId: "domain-attempt-3", itemsDone: 200, itemsTotal: 276,
      recoveryLeaseUntil: 2_160, nowSec: 2_102,
    });
    seedPendingAttempt(sqlite, "domain-attempt-3", { coinId: "coin-c", adapter: "adapter", breaker: "breaker", attemptedAt: 2102 });

    expect(await claimFixtureRecovery(db, "recovery-owner-3", 2_200, 60)).toMatchObject({
      disposition: "claimed",
      checkpoint: {
        attemptNo: 3, executionGeneration: 3, sourceAttemptNo: 2, state: "recovering",
        nextItemKey: "coin-c", currentDomainAttemptId: "domain-attempt-3",
      },
    });
    expect(sqlite.prepare("SELECT state FROM worker_scheduled_checkpoints WHERE attempt_no = 2").get())
      .toEqual({ state: "platform_abandoned" });
    expect(sqlite.prepare("SELECT pending_attempt_id, last_error FROM reserve_sync_state WHERE stablecoin_id = 'coin-c'").get())
      .toMatchObject({ pending_attempt_id: null, last_error: expect.stringContaining("scheduled invocation ended") });
    expect(countOf(sqlite, "reserve_sync_attempt_history WHERE attempt_id = 'domain-attempt-3'")).toEqual({ count: 1 });
  });

  it("prepares a terminal abandoned slot only after its exact child lease expires", async () => {
    const { sqlite, db } = harness();
    await seedFrontier(db, 4_000, 4_001);
    seedFinishedSlot(sqlite, 4000, "slot-owner-1", "error", 4010);
    sqlite.prepare(
      "INSERT INTO cron_run_progress (job, started_at, updated_at, stage, lease_owner, slot_started_at) VALUES ('sync-live-reserves', 4000, 4010, 'syncing', 'child-owner', 4000)",
    ).run();
    sqlite.prepare(
      "INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES ('sync-live-reserves', 'child-owner', 4200, 4010, 4010)",
    ).run();

    expect((await prepareEligibleLiveReserveCheckpointRecoveries(db, { staleAfterSec: 120, nowSec: 4_100 })).prepared).toEqual([]);
    expect((await prepareEligibleLiveReserveCheckpointRecoveries(db, { staleAfterSec: 120, nowSec: 4_201 })).prepared)
      .toEqual([expect.objectContaining({ abandonedAttemptNo: 1, recoveryAttemptNo: 2 })]);
  });

  async function seedIncompatibleBatch(
    db: D1Database,
    baseSlot: number,
    currentSlot: number,
    onSeeded: (slotStartedAt: number, owner: string, index: number | null) => Promise<void> | void,
  ) {
    for (let index = 0; index < 6; index++) {
      const slotStartedAt = baseSlot + index;
      const owner = `old-owner-${index}`;
      await seedFrontier(db, slotStartedAt, slotStartedAt + 1, {
        invocationId: owner, queueHash: "queue-old", nextItemKey: "coin-old", itemsTotal: 100,
      });
      await onSeeded(slotStartedAt, owner, index);
    }
    await seedFrontier(db, currentSlot, currentSlot + 1, {
      invocationId: "current-owner", nextItemKey: "coin-current", itemsTotal: 100,
    });
    await onSeeded(currentSlot, "current-owner", null);
  }

  it("selects a compatible recovery before the limit despite older incompatible checkpoints", async () => {
    const { sqlite, db } = harness();
    await seedIncompatibleBatch(db, 5_000, 6_000, (slot, owner, index) => {
      seedFinishedSlot(sqlite, slot, owner, "error", index === null ? 6_010 : 5_100 + index);
    });

    const prepared = await prepareEligibleLiveReserveCheckpointRecoveries(db, { staleAfterSec: 120, nowSec: 6_200, limit: 1 });
    expect(prepared.inspection).toMatchObject({
      incompatibleCheckpointCount: 6, eligibleCheckpointCount: 1,
      candidates: [expect.objectContaining({ slotStartedAt: 6_000, queueHash: LIVE_RESERVE_QUEUE_HASH })],
    });
    expect(prepared.prepared).toEqual([expect.objectContaining({ abandonedAttemptNo: 1, recoveryAttemptNo: 2 })]);
    expect(countOf(sqlite, "worker_scheduled_checkpoints WHERE queue_hash = 'queue-old' AND state = 'running'")).toEqual({ count: 6 });
  });

  it("filters incompatible ready checkpoints before the bounded claim window", async () => {
    const { db } = harness();
    await seedIncompatibleBatch(db, 7_000, 8_000, async (slot, _owner, index) => {
      await prepareRecovery(db, { slotStartedAt: slot, nowSec: index === null ? 8_100 : 7_100 + index });
    });

    expect(await claimFixtureRecovery(db, "recovery-owner", 8_101, 60)).toMatchObject({
      disposition: "claimed",
      checkpoint: { slotStartedAt: 8_000, attemptNo: 2, queueHash: LIVE_RESERVE_QUEUE_HASH, state: "recovering" },
    });
  });
});
