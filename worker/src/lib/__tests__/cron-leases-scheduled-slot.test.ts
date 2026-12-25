import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { runCronDurationWatchdog } from "../../cron/cron-duration-watchdog";
import {
  runScheduledSlotWithFence,
  sweepStaleScheduledSlotExecutions,
} from "../scheduled-slot-fence";
import {
  closeOpenLeaseDatabases,
  makeLeaseDb,
  makeLeaseRow,
  makeProgressRow,
  makeRunningSlot,
  setSlotUpdatedAt,
} from "./cron-leases.test-support";

type SlotJobCounts = { jobsErrored: number; jobsDegraded: number; jobsSkipped: number };
type LeaseDb = ReturnType<typeof makeLeaseDb>;

const ZERO_COUNTS: SlotJobCounts = { jobsErrored: 0, jobsDegraded: 0, jobsSkipped: 0 };
const nowSec = () => Math.floor(Date.now() / 1000);
const parseMeta = (raw: string | null | undefined) => (raw ? JSON.parse(raw) : null);
const slotMeta = (db: LeaseDb, key: string, startedAt: number) => parseMeta(db.getSlot(key, startedAt)?.metadata);
const runMeta = (db: LeaseDb, job: string) => JSON.parse(db.getRuns().find((r) => r.job === job)?.metadata ?? "{}");
const staleYieldSlot = (startedAt: number, now: number, extra: Parameters<typeof makeRunningSlot>[4] = {}) =>
  makeRunningSlot("hourlyYieldSync", startedAt, "slot-owner-a", now - 1800, extra);
const sweepAt = (db: Parameters<typeof sweepStaleScheduledSlotExecutions>[0], now: number) =>
  sweepStaleScheduledSlotExecutions(db, { nowSec: now });

function yieldSlotDb(
  now: number,
  slotStartedAt: number,
  opts: {
    slotExtra?: Parameters<typeof makeRunningSlot>[4];
    lease?: [owner: string, until: number, hb: number];
    progress?: [owner: string | null, stage: string, hb?: number, startOffset?: number];
    hooks?: Omit<NonNullable<Parameters<typeof makeLeaseDb>[0]>, "slots" | "leases" | "progress">;
  } = {},
) {
  const [leaseOwner, leaseUntil, leaseHb] = opts.lease ?? [];
  const [progOwner, stage, progHb = now - 1800, startOffset = 20] = opts.progress ?? [];
  return makeLeaseDb({
    ...opts.hooks,
    slots: [staleYieldSlot(slotStartedAt, now, opts.slotExtra)],
    ...(opts.lease ? { leases: [makeLeaseRow("sync-yield-data", leaseOwner!, leaseUntil!, leaseHb!)] } : {}),
    ...(opts.progress ? { progress: [makeProgressRow("sync-yield-data", progOwner ?? null, slotStartedAt, slotStartedAt + startOffset, progHb, stage!)] } : {}),
  });
}

function deferredSlotWork() {
  let finish: ((value: SlotJobCounts) => void) | undefined;
  const fn = vi.fn(() => new Promise<SlotJobCounts>((resolve) => { finish = resolve; }));
  return { fn, finish: (counts: SlotJobCounts = ZERO_COUNTS) => finish?.(counts) };
}

function abortableSlotWork() {
  let abortReason: unknown;
  const fn = vi.fn((signal: AbortSignal) => new Promise<SlotJobCounts>((resolve) => {
    signal.addEventListener("abort", () => {
      abortReason = signal.reason;
      resolve(ZERO_COUNTS);
    }, { once: true });
  }));
  return { fn, getAbortReason: () => abortReason };
}

function setupTakeoverFault(
  now: number,
  slotStartedAt: number,
  opts: { preCommit?: boolean; onPostCommit?: (db: LeaseDb) => void; runOptions?: Partial<Parameters<typeof runScheduledSlotWithFence>[3]> },
) {
  const db = makeLeaseDb({ slots: [makeRunningSlot("halfHourlyOffset", slotStartedAt, "old-owner", now - 1800)] });
  let injected = false;
  const faultDb = createSqliteD1(db.sqlite, {
    onRun(sql) {
      if (opts.preCommit && !injected && sql.includes("SET execution_owner = ?")) {
        injected = true;
        throw new Error("Network connection lost");
      }
    },
    rowsWritten(sql, changes) {
      if (!opts.preCommit && !injected && changes === 1 && sql.includes("SET execution_owner = ?")) {
        injected = true;
        opts.onPostCommit?.(db);
        throw new Error("Network connection lost");
      }
      return changes;
    },
  });
  const work = vi.fn(async () => undefined);
  const run = runScheduledSlotWithFence(faultDb, "halfHourlyOffset", work, {
    slotStartedAt, owner: "claimant", ...opts.runOptions,
  });
  return { db, work, run, wasInjected: () => injected };
}

function expectStaleReconciled(db: LeaseDb, now: number) {
  expect(db.sqlite.prepare("SELECT degraded_reason FROM cron_runs ORDER BY id").all()).toEqual([
    { degraded_reason: "stale-slot-reconciled" },
    { degraded_reason: "stale-slot-reconciled" },
  ]);
  for (const run of db.getRuns()) {
    expect(JSON.parse(run.metadata ?? "{}")).toMatchObject({ reason: "stale-slot-reconciled", reconciledAt: now });
  }
}

describe("runScheduledSlotWithFence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-03T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    closeOpenLeaseDatabases();
  });

  it("preserves both the primary failure and a terminal slot-write failure", async () => {
    const db = makeLeaseDb({ failSlotFinishRuns: 1 });
    const primaryError = new Error("slot work failed");
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const run = runScheduledSlotWithFence(db, "quarterHourly", async () => { throw primaryError; }, {
      slotStartedAt: nowSec(), owner: "slot-owner",
    });

    await expect(run).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors[0] === primaryError &&
        error.errors[1] instanceof Error &&
        error.errors[1].message === "slot terminal write failed",
    );
  });

  it("skips a slot that already finished", async () => {
    const db = makeLeaseDb({
      slots: [{
        slot_key: "quarterHourly", slot_started_at: 1_772_495_700, state: "finished", result_status: "ok",
        execution_owner: "owner-a", started_at: 1_772_495_700, finished_at: 1_772_495_760, updated_at: 1_772_495_760, metadata: null,
      }],
    });
    const fn = vi.fn(async () => undefined);

    const result = await runScheduledSlotWithFence(db, "quarterHourly", fn, { slotStartedAt: 1_772_495_700, owner: "owner-b" });
    expect(result.status).toBe("skipped_duplicate");
    expect(fn).not.toHaveBeenCalled();
  });

  it("skips a slot that is still marked running", async () => {
    const now = nowSec();
    const db = makeLeaseDb({ slots: [makeRunningSlot("halfHourlyOffset", now - 60, "owner-a", now - 10)] });
    const result = await runScheduledSlotWithFence(db, "halfHourlyOffset", async () => undefined, { slotStartedAt: now - 60, owner: "owner-b" });
    expect(result.status).toBe("skipped_running");
  });

  it("takes over a stale running row for the requested slot", async () => {
    const now = nowSec();
    const slotStartedAt = now - 3600;
    const db = makeLeaseDb({ slots: [makeRunningSlot("halfHourlyOffset", slotStartedAt, "owner-a", now - 1800)] });
    const fn = vi.fn(async () => ZERO_COUNTS);

    const result = await runScheduledSlotWithFence(db, "halfHourlyOffset", fn, { slotStartedAt, owner: "owner-b" });

    expect(result.status).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    const slot = db.getSlot("halfHourlyOffset", slotStartedAt);
    expect(slot?.execution_owner).toBe("owner-b");
    expect(slot?.result_status).toBe("ok");
    expect(parseMeta(slot?.metadata)).toMatchObject({
      ...ZERO_COUNTS,
      staleSlotTakeover: {
        previousOwner: "owner-a", previousStartedAt: slotStartedAt, previousUpdatedAt: now - 1800,
        reconciliation: { syntheticCronRuns: 1, notStartedCronRuns: 0, progressRowsCleared: 0, leasesCleared: 0 },
      },
    });
  });

  it("keeps a reconciled abandonment visible when the takeover marker fails", async () => {
    const key = "twoHourlyDexDiscovery";
    const slotStartedAt = nowSec() - 3600;
    const db = makeLeaseDb({ slots: [makeRunningSlot(key, slotStartedAt, "old", slotStartedAt)] });
    db.sqlite.exec(`UPDATE cron_slot_executions SET child_marker_version = 1;
      CREATE TEMP TRIGGER fail_stamp BEFORE UPDATE OF child_marker_version ON cron_slot_executions
      BEGIN SELECT RAISE(ABORT, 'stamp failed'); END`);
    const work = vi.fn(async () => ZERO_COUNTS);
    await expect(runScheduledSlotWithFence(db, key, work, { slotStartedAt })).rejects.toThrow("stamp failed");
    expect(work).not.toHaveBeenCalled();
    expect(db.getRuns()).toHaveLength(1);
    expect(runMeta(db, "sync-dex-discovery").childDisposition).toBe("not_started");
    const { metadata } = await runCronDurationWatchdog(db);
    expect(parseMeta(metadata).slotStats).toContainEqual(expect.objectContaining({
      scheduleKey: key, errorSlots: 1, abandonedSlots: 1, notStartedSlots: 1,
    }));
  });

  it.each(["pre-commit", "post-commit", "post-commit heartbeat"] as const)(
    "runs and finishes a stale takeover once after %s response loss",
    async (failure) => {
      const now = nowSec();
      const slotStartedAt = now - 3600;
      const { db, work, run, wasInjected } = setupTakeoverFault(now, slotStartedAt, {
        preCommit: failure === "pre-commit",
        onPostCommit: failure === "post-commit heartbeat" ? (d) => setSlotUpdatedAt(d.sqlite, "halfHourlyOffset", slotStartedAt, now + 1) : undefined,
        runOptions: { invocationId: "claim-invocation" },
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(await run).toMatchObject({ status: "ok" });
      expect(wasInjected()).toBe(true);
      expect(work).toHaveBeenCalledTimes(1);
      expect(db.getSlot("halfHourlyOffset", slotStartedAt)).toMatchObject({
        state: "finished", result_status: "ok", execution_owner: "claimant",
        execution_generation: 2, invocation_id: "claim-invocation",
      });
      expect(db.getRuns()).toHaveLength(1);
    },
  );

  it.each([
    "execution_owner = 'new-owner', execution_generation = 3",
    "execution_generation = 3",
    "invocation_id = 'foreign-invocation'",
    "state = 'finished'",
    "slot_key = 'foreign-slot'",
    "slot_started_at = slot_started_at + 1",
  ])("refuses ambiguous takeover readback after %s", async (mutation) => {
    const now = nowSec();
    const { db, work, run, wasInjected } = setupTakeoverFault(now, now - 3600, {
      onPostCommit: (d) => { d.sqlite.prepare(`UPDATE cron_slot_executions SET ${mutation}`).run(); },
      runOptions: { invocationId: "claim-invocation" },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(await run).toMatchObject({ status: "skipped_running" });
    expect(wasInjected()).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(db.getRuns()).toEqual([]);
    expect(db.sqlite.prepare("SELECT result_status FROM cron_slot_executions").get()).toEqual({ result_status: null });
  });

  it("does not admit an ambiguously committed takeover after the inherited deadline expires", async () => {
    const now = nowSec();
    const { db, work, run, wasInjected } = setupTakeoverFault(now, now - 3600, {
      runOptions: { deadlineMs: Date.now() + 50 },
    });
    const rejected = expect(run).rejects.toThrow("exceeded controlled deadline");
    await vi.advanceTimersByTimeAsync(200);
    await rejected;
    expect(wasInjected()).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(db.getRuns()).toEqual([]);
  });

  it.each([false, true])("keeps its own finish after a lost acknowledgement (new owner: %s)", async (superseded) => {
    const db = makeLeaseDb();
    let lost = false;
    const faultDb = createSqliteD1(db.sqlite, {
      rowsWritten(sql, changes) {
        if (!lost && changes === 1 && sql.includes("result_status = ?")) {
          lost = true;
          if (superseded) db.sqlite.exec("UPDATE cron_slot_executions SET execution_owner = 'thief'");
          throw new Error("Network connection lost");
        }
        return changes;
      },
    });
    const run = runScheduledSlotWithFence(faultDb, "quarterHourly", async () => ZERO_COUNTS, {
      slotStartedAt: nowSec(), owner: "claimant",
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await run).toEqual(superseded ? expect.any(AggregateError) : expect.objectContaining({ resultStatus: "ok" }));
  });

  it.each([
    { caller: "unidentified", workerRole: undefined, reconciledByWorkerVersion: null },
    { caller: "same-role public", workerRole: "public", reconciledByWorkerVersion: null },
    { caller: "cross-role heavy", workerRole: "heavy", reconciledByWorkerVersion: null },
  ] as const)("reconciles child evidence after winning same-slot stale takeover ($caller caller)", async ({
    workerRole, reconciledByWorkerVersion,
  }) => {
    const now = nowSec();
    const slotStartedAt = now - 3600;
    const db = yieldSlotDb(now, slotStartedAt, {
      slotExtra: { worker_version: "worker-v1" },
      lease: ["yield-owner-a", now - 60, now - 1800],
      progress: ["yield-owner-a", "publication"],
    });
    const fn = vi.fn(async () => ZERO_COUNTS);

    const result = await runScheduledSlotWithFence(db, "hourlyYieldSync", fn, {
      slotStartedAt, owner: "slot-owner-b", workerVersion: "worker-v2", workerRole,
    });

    expect(result.status).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(db.getRuns()).toEqual([
      expect.objectContaining({ job: "observe-rpc-provider-parity", status: "error", slot_started_at: slotStartedAt }),
      expect.objectContaining({
        job: "sync-yield-data", status: "error", slot_started_at: slotStartedAt, started_at: slotStartedAt + 20,
        duration_ms: 1_780_000, error: "scheduled slot heartbeat stale; child job progress abandoned [stale-slot-reconciled]",
      }),
    ]);
    expectStaleReconciled(db, now);
    expect(runMeta(db, "sync-yield-data")).toMatchObject({ slotWorkerVersion: "worker-v1", reconciledByWorkerVersion });
    expect(db.getProgress("sync-yield-data")).toBeUndefined();
    expect(db.getLease("sync-yield-data")).toBeUndefined();
    const slot = db.getSlot("hourlyYieldSync", slotStartedAt);
    expect(slot?.execution_owner).toBe("slot-owner-b");
    expect(slot?.result_status).toBe("ok");
    expect(parseMeta(slot?.metadata)).toMatchObject({
      ...ZERO_COUNTS,
      staleSlotTakeover: {
        previousOwner: "slot-owner-a", previousStartedAt: slotStartedAt, previousUpdatedAt: now - 1800,
        reconciliation: {
          syntheticCronRuns: 2, progressRowsCleared: 1, leasesCleared: 1, notStartedCronRuns: 0,
          abandonedJobs: [{ job: "sync-yield-data", progressStage: "publication", leaseOwner: "yield-owner-a", leaseUntil: now - 60 }],
        },
      },
    });
    expect(db.getCache("cron:event:hourlyyieldsync:scheduled-slot-abandoned")).toBeDefined();
  });

  it("does not reconcile stale child evidence when a same-slot takeover loses the heartbeat race", async () => {
    const now = nowSec();
    const slotStartedAt = now - 3600;
    const db = yieldSlotDb(now, slotStartedAt, {
      lease: ["yield-owner-a", now - 60, now - 1800],
      progress: ["yield-owner-a", "publication"],
      hooks: { beforeSlotTakeover: (sqlite) => setSlotUpdatedAt(sqlite, "hourlyYieldSync", slotStartedAt, now) },
    });
    const fn = vi.fn(async () => ZERO_COUNTS);

    const result = await runScheduledSlotWithFence(db, "hourlyYieldSync", fn, { slotStartedAt, owner: "slot-owner-b" });

    expect(result.status).toBe("skipped_running");
    expect(fn).not.toHaveBeenCalled();
    expect(db.getRuns()).toEqual([]);
    expect(db.getProgress("sync-yield-data")).toBeDefined();
    expect(db.getLease("sync-yield-data")).toBeDefined();
    expect(db.getCache("cron:event:hourlyyieldsync:scheduled-slot-abandoned")).toBeUndefined();
    const slot = db.getSlot("hourlyYieldSync", slotStartedAt);
    expect(slot?.execution_owner).toBe("slot-owner-a");
    expect(slot?.updated_at).toBe(now);
  });

  it("does not reconcile a stale sweep candidate that heartbeats before the reconciliation claim", async () => {
    const now = nowSec();
    const slotStartedAt = now - 3600;
    const db = yieldSlotDb(now, slotStartedAt, {
      slotExtra: { execution_generation: 1 },
      lease: ["yield-owner-a", now - 60, now - 1800],
      progress: ["yield-owner-a", "publication"],
      hooks: { beforeSlotReconciliationClaim: (sqlite) => setSlotUpdatedAt(sqlite, "hourlyYieldSync", slotStartedAt, now) },
    });

    const summary = await sweepAt(db, now);

    expect(summary).toMatchObject({ candidateSlots: 1, slotsReconciled: 0 });
    expect(db.getRuns()).toEqual([]);
    expect(db.getProgress("sync-yield-data")).toBeDefined();
    expect(db.getLease("sync-yield-data")).toBeDefined();
    expect(db.getSlot("hourlyYieldSync", slotStartedAt)).toMatchObject({
      state: "running", execution_owner: "slot-owner-a", execution_generation: 1, updated_at: now,
    });
  });

  it.each([
    ["takes over a long slot with a heartbeat 360 seconds old", 360, "ok", 1],
    ["keeps a slot with a heartbeat 299 seconds old exclusive", 299, "skipped_running", 0],
  ] as const)("%s", async (_label, heartbeatAgeSec, expectedStatus, expectedCalls) => {
    const now = nowSec();
    const slotStartedAt = now - 360;
    const db = makeLeaseDb({ slots: [makeRunningSlot("fourHourlyReserveSync", slotStartedAt, "owner-a", now - heartbeatAgeSec)] });
    const fn = vi.fn(async () => undefined);

    const result = await runScheduledSlotWithFence(db, "fourHourlyReserveSync", fn, { slotStartedAt, owner: "owner-b" });
    expect(result.status).toBe(expectedStatus);
    expect(fn).toHaveBeenCalledTimes(expectedCalls);
  });

  it("expires a provably dead slot past the invocation wall clock even with a fresh heartbeat row", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 1_000;
    const db = makeLeaseDb({ slots: [makeRunningSlot("hourlyYieldSync", staleSlotStartedAt, "owner-a", now - 30)] });

    expect(await sweepAt(db, now)).toMatchObject({ candidateSlots: 1, slotsReconciled: 1 });
    expect(db.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject({ state: "finished", result_status: "error" });
  });

  it("claims a new slot without sweeping unrelated previous executions on the admission path", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = makeLeaseDb({ slots: [makeRunningSlot("halfHourlyOffset", staleSlotStartedAt, "owner-a", now - 1800)] });
    const fn = vi.fn(async () => undefined);

    const result = await runScheduledSlotWithFence(db, "halfHourlyOffset", fn, { slotStartedAt: now, owner: "owner-b" });

    expect(result.status).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(db.getSlot("halfHourlyOffset", staleSlotStartedAt)?.state).toBe("running");
    expect((await sweepAt(db, now)).slotsReconciled).toBe(1);
    expect(db.getSlot("halfHourlyOffset", staleSlotStartedAt)?.result_status).toBe("error");
  });

  it("reconciles stale slot progress into a synthetic child cron run and clears expired ownership", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = yieldSlotDb(now, staleSlotStartedAt, {
      lease: ["yield-owner-a", now - 60, now - 1800],
      progress: ["yield-owner-a", "evaluation"],
    });

    const summary = await sweepAt(db, now);

    expect(summary).toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 2, progressRowsCleared: 1, leasesCleared: 1,
    });
    expect(summary.abandonedSlots).toEqual([
      expect.objectContaining({
        slotKey: "hourlyYieldSync", slotStartedAt: staleSlotStartedAt,
        abandonedJobs: [expect.objectContaining({ job: "sync-yield-data", progressStage: "evaluation", leaseOwner: "yield-owner-a" })],
      }),
    ]);
    expect(db.getRuns()).toEqual([
      expect.objectContaining({
        job: "observe-rpc-provider-parity", status: "error", slot_started_at: staleSlotStartedAt,
        started_at: staleSlotStartedAt, duration_ms: 0,
        error: "scheduled slot abandoned; child execution unknown [stale-slot-reconciled]",
      }),
      expect.objectContaining({
        job: "sync-yield-data", status: "error", slot_started_at: staleSlotStartedAt, started_at: staleSlotStartedAt + 20,
        error: "scheduled slot heartbeat stale; child job progress abandoned [stale-slot-reconciled]",
        duration_ms: 1_780_000,
      }),
    ]);
    expectStaleReconciled(db, now);
    expect(runMeta(db, "sync-yield-data")).toMatchObject({
      failureCategory: "platform-abandoned", activeDurationMs: 1_780_000, reconciliationDelayMs: 1_800_000,
    });
    expect(db.getProgress("sync-yield-data")).toBeUndefined();
    expect(db.getLease("sync-yield-data")).toBeUndefined();
    const staleSlot = db.getSlot("hourlyYieldSync", staleSlotStartedAt);
    expect(staleSlot?.result_status).toBe("error");
    expect(parseMeta(staleSlot?.metadata)).toMatchObject({
      error: "scheduled slot heartbeat stale; marked expired by later invocation",
      staleSlotReconciliation: {
        syntheticCronRuns: 2, progressRowsCleared: 1, leasesCleared: 1, notStartedCronRuns: 0,
        abandonedJobs: [{ job: "sync-yield-data", progressStage: "evaluation", leaseOwner: "yield-owner-a", leaseUntil: now - 60 }],
      },
    });
    const eventMarker = db.getCache("cron:event:hourlyyieldsync:scheduled-slot-abandoned");
    expect(eventMarker).toBeDefined();
    expect(parseMeta(eventMarker?.value)).toMatchObject({
      event: "cron_event", job: "hourlyYieldSync", eventType: "scheduled-slot-abandoned", severity: "error",
      metadata: {
        slotKey: "hourlyYieldSync", slotOwner: "slot-owner-a",
        staleSlotReconciliation: {
          abandonedJobs: [{ job: "sync-yield-data", progressStage: "evaluation", leaseOwner: "yield-owner-a" }],
        },
      },
    });
  });

  it("reclaims a stale reconciliation claim after the claiming process crashes", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = yieldSlotDb(now, staleSlotStartedAt, {
      slotExtra: { execution_generation: 1 },
      hooks: { failSlotProgressReads: 1 },
    });

    await expect(sweepAt(db, now)).rejects.toThrow("simulated reconciliation crash");
    expect(db.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject({
      state: "reconciling", execution_generation: 2, updated_at: now,
    });
    expect(await sweepAt(db, now + 359)).toMatchObject({ candidateSlots: 0, slotsReconciled: 0 });
    expect(await sweepAt(db, now + 1201)).toMatchObject({ candidateSlots: 1, slotsReconciled: 1 });
    expect(db.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject({
      state: "finished", result_status: "error", execution_generation: 3, finished_at: now + 1201,
    });
  });

  it("synthesizes an error cron run for a stale slot whose job never wrote progress", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = yieldSlotDb(now, staleSlotStartedAt);

    expect(await sweepAt(db, now)).toMatchObject({
      slotsReconciled: 1, syntheticCronRuns: 2, notStartedCronRuns: 0, progressRowsCleared: 0, leasesCleared: 0,
    });
    expect(db.getRuns().map((run) => run.job)).toEqual(["sync-yield-data", "observe-rpc-provider-parity"]);
    expect(db.getRuns()).toEqual([
      expect.objectContaining({ job: "sync-yield-data", status: "error", slot_started_at: staleSlotStartedAt }),
      expect.objectContaining({ job: "observe-rpc-provider-parity", status: "error", slot_started_at: staleSlotStartedAt }),
    ]);
    expect(slotMeta(db, "hourlyYieldSync", staleSlotStartedAt)).toMatchObject({
      staleSlotReconciliation: { notStartedCronRuns: 0, abandonedJobs: [] },
    });
  });

  it("records an ownerless started child terminal before clearing its progress", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = yieldSlotDb(now, staleSlotStartedAt, { progress: [null, "started", now - 1790, 5] });

    expect(await sweepAt(db, now)).toMatchObject({
      slotsReconciled: 1, syntheticCronRuns: 2, notStartedCronRuns: 0, progressRowsCleared: 1, leasesCleared: 0,
    });
    expect(db.getProgress("sync-yield-data")).toBeUndefined();
    expect(db.getRuns().map((run) => run.job)).toEqual(["observe-rpc-provider-parity", "sync-yield-data"]);
    expect(slotMeta(db, "hourlyYieldSync", staleSlotStartedAt)).toMatchObject({
      staleSlotReconciliation: {
        progressRowsCleared: 1,
        abandonedJobs: [{ job: "sync-yield-data", progressStage: "started", leaseOwner: null, leaseUntil: null }],
      },
    });
  });

  // Regression guard: `finishStaleScheduledSlotExecution`'s survivor check is scoped to the slot's own child jobs.
  it("does not reconcile child progress from a different schedule with a colliding slot timestamp", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = makeLeaseDb({
      slots: [makeRunningSlot("quarterHourly", staleSlotStartedAt, "slot-owner-a", now - 1800)],
      leases: [makeLeaseRow("daily-digest", "digest-owner-a", now - 60, now - 1800)],
      progress: [makeProgressRow("daily-digest", "digest-owner-a", staleSlotStartedAt, staleSlotStartedAt + 20, now - 1800, "digest-trigger-poll")],
    });

    const summary = await sweepAt(db, now);

    expect(summary).toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 4,
      notStartedCronRuns: 0, progressRowsCleared: 0, leasesCleared: 0,
    });
    expect(summary.abandonedSlots).toEqual([
      expect.objectContaining({ slotKey: "quarterHourly", slotStartedAt: staleSlotStartedAt, abandonedJobs: [] }),
    ]);
    expect(db.getRuns()).toHaveLength(4);
    expect(db.getRuns().every((run) => run.slot_started_at === staleSlotStartedAt)).toBe(true);
    expect(db.getProgress("daily-digest")).toBeDefined();
    expect(db.getLease("daily-digest")).toBeDefined();
    expect(db.getSlot("quarterHourly", staleSlotStartedAt)?.result_status).toBe("error");
  });

  it("reconciles orphaned owner progress without deleting newer leases and remains fence-safe and idempotent", async () => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const missingLeaseDb = yieldSlotDb(now, staleSlotStartedAt, { progress: ["yield-owner-a", "publication"] });

    expect(await sweepAt(missingLeaseDb, now)).toMatchObject({
      candidateSlots: 1, slotsReconciled: 1, syntheticCronRuns: 2,
      notStartedCronRuns: 0, progressRowsCleared: 1, leasesCleared: 0,
    });
    expect(missingLeaseDb.getProgress("sync-yield-data")).toBeUndefined();
    expect(missingLeaseDb.getRuns().map((run) => run.job)).toEqual(["observe-rpc-provider-parity", "sync-yield-data"]);
    expect(missingLeaseDb.getRuns()).toEqual([
      expect.objectContaining({ job: "observe-rpc-provider-parity", status: "error", slot_started_at: staleSlotStartedAt }),
      expect.objectContaining({ job: "sync-yield-data", status: "error", slot_started_at: staleSlotStartedAt }),
    ]);
    expect(runMeta(missingLeaseDb, "sync-yield-data")).toMatchObject({ leaseOwner: "yield-owner-a", leaseUntil: null });
    expect(missingLeaseDb.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject({ state: "finished", result_status: "error" });
    await expect(sweepAt(missingLeaseDb, now + 60)).resolves.toMatchObject({
      candidateSlots: 0, slotsReconciled: 0, syntheticCronRuns: 0,
    });
    expect(missingLeaseDb.getRuns()).toHaveLength(2);

    const newerLeaseDb = yieldSlotDb(now, staleSlotStartedAt, {
      lease: ["yield-owner-new", now + 300, now - 60],
      progress: ["yield-owner-old", "publication"],
    });
    expect(await sweepAt(newerLeaseDb, now)).toMatchObject({
      slotsReconciled: 1, syntheticCronRuns: 2, notStartedCronRuns: 0, progressRowsCleared: 1, leasesCleared: 0,
    });
    expect(newerLeaseDb.getProgress("sync-yield-data")).toBeUndefined();
    expect(newerLeaseDb.getLease("sync-yield-data")).toMatchObject({ lease_owner: "yield-owner-new", lease_until: now + 300 });
    expect(runMeta(newerLeaseDb, "sync-yield-data")).toMatchObject({ leaseOwner: "yield-owner-old", leaseUntil: null });

    const fenceLostDb = yieldSlotDb(now, staleSlotStartedAt, {
      progress: ["yield-owner-a", "publication"],
      hooks: {
        beforeOrphanedProgressDelete: (sqlite) => {
          sqlite.prepare(
            `UPDATE cron_slot_executions
                SET execution_owner = 'racing-owner', execution_generation = execution_generation + 1
              WHERE slot_key = 'hourlyYieldSync' AND slot_started_at = ?`,
          ).run(staleSlotStartedAt);
        },
      },
    });
    await expect(sweepAt(fenceLostDb, now)).rejects.toThrow("scheduled slot ownership lost");
    expect(fenceLostDb.getProgress("sync-yield-data")).toBeDefined();
    expect(fenceLostDb.getRuns().map((run) => run.job)).not.toContain("sync-yield-data");
    expect(fenceLostDb.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject({
      state: "reconciling", execution_owner: "racing-owner", execution_generation: 3,
    });
  });

  it.each([
    ["does not synthesize a stale child cron run while the matching child lease is still active", 60, 0, { state: "running", execution_owner: "slot-owner-a" }],
    ["reconciles past a child lease whose heartbeat went silent even while the lease TTL is unexpired", 400, 1, { state: "finished", result_status: "error" }],
  ] as const)("%s", async (_label, heartbeatAgeSec, slotsReconciled, expectedSlot) => {
    const now = nowSec();
    const staleSlotStartedAt = now - 3600;
    const db = yieldSlotDb(now, staleSlotStartedAt, {
      lease: ["yield-owner-a", now + 300, now - heartbeatAgeSec],
      progress: ["yield-owner-a", "evaluation", now - heartbeatAgeSec],
    });

    expect(await sweepAt(db, now)).toMatchObject({ candidateSlots: 1, slotsReconciled });
    if (slotsReconciled === 0) {
      expect(db.getRuns()).toEqual([]);
      expect(db.getProgress("sync-yield-data")).toBeDefined();
      expect(db.getLease("sync-yield-data")).toBeDefined();
    }
    expect(db.getSlot("hourlyYieldSync", staleSlotStartedAt)).toMatchObject(expectedSlot);
  });

  it("stores child job summaries and degraded slot status", async () => {
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const summary = {
      jobsRun: 1, jobsSkipped: 1, jobsDegraded: 1, jobsErrored: 0, budgetOnlyJobs: 0,
      jobs: [
        { job: "ok-job", outcome: "ok" },
        { job: "skipped-job", outcome: "skipped", reason: "lease-locked" },
        { job: "degraded-job", outcome: "degraded", status: "degraded" },
      ],
    };

    const result = await runScheduledSlotWithFence(db, "daily0800Utc", async () => summary, { slotStartedAt, owner: "owner-summary" });
    expect(result.status).toBe("ok");
    expect(result.resultStatus).toBe("degraded");
    expect(result.metadata).toMatchObject(summary);
    const slot = db.getSlot("daily0800Utc", slotStartedAt);
    expect(slot?.result_status).toBe("degraded");
    expect(parseMeta(slot?.metadata)).toMatchObject(summary);
  });

  it("uses a 60-second default scheduled-slot heartbeat cadence", async () => {
    const warnSpy = vi.spyOn(console, "warn");
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const { fn, finish } = deferredSlotWork();
    const runPromise = runScheduledSlotWithFence(db, "daily0800Utc", fn, { slotStartedAt, owner: "owner-default-heartbeat" });

    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    expect(db.getSlot("daily0800Utc", slotStartedAt)?.updated_at).toBe(slotStartedAt);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(db.getSlot("daily0800Utc", slotStartedAt)?.updated_at).toBe(slotStartedAt);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(db.getSlot("daily0800Utc", slotStartedAt)?.updated_at).toBe(slotStartedAt + 60);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(db.getSlot("daily0800Utc", slotStartedAt)?.updated_at).toBe(slotStartedAt + 120);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("heartbeat still in flight"));

    finish();
    await runPromise;
  });

  it("aborts the slot signal at the configured controlled deadline", async () => {
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const { fn, getAbortReason } = abortableSlotWork();
    const runPromise = runScheduledSlotWithFence(db, "daily0800Utc", fn, {
      slotStartedAt, owner: "owner-deadline", deadlineMs: Date.now() + 1_000,
    });

    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    const rejected = expect(runPromise).rejects.toThrow("exceeded controlled deadline");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(getAbortReason()).toBeInstanceOf(Error);
    expect(String(getAbortReason())).toContain("exceeded controlled deadline");
  });

  it("leaves uncooperative work reconcilable after draining the controlled deadline", async () => {
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const fn = vi.fn(() => new Promise<SlotJobCounts>(() => {}));
    const runPromise = runScheduledSlotWithFence(db, "daily0800Utc", fn, {
      slotStartedAt, owner: "owner-deadline-race", deadlineMs: Date.now() + 1_000,
    });

    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    const expectation = expect(runPromise).rejects.toThrow("exceeded controlled deadline");
    await vi.advanceTimersByTimeAsync(2_250);
    await expectation;
    expect(db.getSlot("daily0800Utc", slotStartedAt)).toMatchObject({ state: "running", result_status: null, finished_at: null });
  });

  it("records slot heartbeat failures in final slot metadata", async () => {
    const slotStartedAt = nowSec();
    const db = makeLeaseDb({ failSlotHeartbeatRuns: 1 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn, finish } = deferredSlotWork();
    const runPromise = runScheduledSlotWithFence(db, "daily0800Utc", fn, {
      slotStartedAt, owner: "owner-heartbeat-failure", heartbeatSec: 15,
    });

    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`[cron-slot] Failed to heartbeat slot daily0800Utc@${slotStartedAt}:`)),
    );

    finish();
    const result = await runPromise;
    expect(result.metadata).toMatchObject({ ...ZERO_COUNTS, slotHeartbeatFailures: 1 });
    expect(slotMeta(db, "daily0800Utc", slotStartedAt)).toMatchObject({ slotHeartbeatFailures: 1 });
  });

  it("starts a replacement heartbeat when a heartbeat write is queued behind D1", async () => {
    // 2026-09-23 depegResolverOffset incident: a heartbeat stalled beyond one period must not suppress the next attempt.
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let heartbeatBinds = 0;
    let releaseStalledHeartbeat: (() => void) | undefined;
    const originalPrepare = db.prepare.bind(db);
    const queuedHeartbeatDb = {
      ...db,
      prepare: (sql: string) => {
        const statement = originalPrepare(sql);
        return {
          bind: (...args: unknown[]) => {
            const bound = statement.bind(...args);
            const isHeartbeat = sql.includes("UPDATE cron_slot_executions") && sql.includes("SET updated_at = MAX(updated_at, ?)");
            if (!isHeartbeat || heartbeatBinds++ > 0) return bound;
            return {
              run: () => new Promise<D1Result>((resolve) => {
                releaseStalledHeartbeat = () => resolve(bound.run() as unknown as D1Result);
              }),
            };
          },
        };
      },
    } as unknown as D1Database;
    const { fn, finish } = deferredSlotWork();

    const runPromise = runScheduledSlotWithFence(queuedHeartbeatDb, "daily0800Utc", fn, {
      slotStartedAt, owner: "owner-stalled-heartbeat", heartbeatSec: 15,
    });
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeatBinds).toBe(1);
    expect(releaseStalledHeartbeat).toBeInstanceOf(Function);

    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(heartbeatBinds).toBe(2));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[cron-slot] Slot daily0800Utc@${slotStartedAt} heartbeat still in flight after 15s`),
    );
    expect(db.getSlot("daily0800Utc", slotStartedAt)?.updated_at).toBe(slotStartedAt + 30);

    releaseStalledHeartbeat?.();
    finish();
    await expect(runPromise).resolves.toMatchObject({ status: "ok" });
    expect(db.getSlot("daily0800Utc", slotStartedAt)).toMatchObject({ state: "finished", result_status: "ok" });
  });

  it("aborts work and rejects a late finalizer after heartbeat ownership is lost", async () => {
    const slotStartedAt = nowSec();
    const db = makeLeaseDb();
    const { fn, getAbortReason } = abortableSlotWork();
    const runPromise = runScheduledSlotWithFence(db, "daily0800Utc", fn, {
      slotStartedAt, owner: "owner-original", heartbeatSec: 15,
    });
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    expect(db.getSlot("daily0800Utc", slotStartedAt)).toBeDefined();
    db.sqlite.prepare(
      `UPDATE cron_slot_executions SET execution_owner = ?, execution_generation = ?
        WHERE slot_key = ? AND slot_started_at = ?`,
    ).run("owner-takeover", 2, "daily0800Utc", slotStartedAt);

    const expectation = expect(runPromise).rejects.toThrow("scheduled slot ownership lost");
    await vi.advanceTimersByTimeAsync(15_000);
    await expectation;
    expect(getAbortReason()).toBeInstanceOf(Error);
    expect(db.getSlot("daily0800Utc", slotStartedAt)).toMatchObject({
      state: "running", execution_owner: "owner-takeover", execution_generation: 2, result_status: null,
    });
  });
});
