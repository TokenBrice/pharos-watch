import { makeExecutionContext } from "../../test-helpers/__shared/worker-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireCronLease,
  CRON_ABANDONED_JOB_GRACE_MS,
  CronJobAbandonedError,
  CronLeaseLostError,
  CronLeaseStateObserverError,
  CronTimeoutError,
  releaseCronLease,
  renewCronLease,
  runCronWithLease,
} from "../cron-lease-primitives";
import { SCHEDULED_SLOT_JOB_BUDGET_MS } from "../cron-timeouts";
import { boundedWindowWait, d1RetryDisposition, runWithOverloadRetry } from "../d1-overload-retry";
import { runVerifiedCas } from "../fenced-atomic-publish";
import { createScheduledRuntimeContext } from "../../handlers/scheduled/context";
import {
  closeOpenLeaseDatabases,
  makeLeaseDb,
  makeRenewalDb,
} from "./cron-leases.test-support";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOpenLeaseDatabases();
});

const JOB = "sync-stablecoins";
const reacquire = (db: D1Database) => acquireCronLease(db, JOB, "owner-next", 120);

function setLeaseClock() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-03T10:00:00Z"));
}

function seededLeaseDb(expiresInSec: number, heartbeatAgeSec = 0) {
  const now = Math.floor(Date.now() / 1000);
  return makeLeaseDb({ leases: [{ job: JOB, lease_owner: "owner-a", lease_until: now + expiresInSec, heartbeat_at: now - heartbeatAgeSec, updated_at: now - heartbeatAgeSec }] });
}

describe("cron lease primitives", () => {
  beforeEach(setLeaseClock);
  it("acquires lease when previous lease is expired", async () => { expect(await acquireCronLease(seededLeaseDb(-1, 60), JOB, "owner-b", 120)).toBe(true); });
  it("renews lease for current owner and rejects others", async () => {
    const db = seededLeaseDb(10);
    expect([await renewCronLease(db, JOB, "owner-a", 120), await renewCronLease(db, JOB, "owner-b", 120)]).toEqual([true, false]);
  });
  it("release is owner-scoped", async () => {
    const db = seededLeaseDb(120);
    await releaseCronLease(db, JOB, "owner-b");
    expect(await reacquire(db)).toBe(false);
    await releaseCronLease(db, JOB, "owner-a");
    expect(await reacquire(db)).toBe(true);
  });
});

describe("D1 overload retry classification", () => {
  it.each([
    ["D1 DB is overloaded. Requests queued for too long.", "rejected", "rejected"],
    ["Currently processing a long-running import.", "rejected", "rejected"],
    ["D1 DB storage operation exceeded timeout which caused object to be reset.", "ambiguous", "ambiguous"],
    ["internal error; reference = abc123", "ambiguous", "ambiguous"],
    ["Network connection lost.", "ambiguous", "ambiguous"],
    ["D1 DB reset because its code was updated.", null, "ambiguous"],
    ["Internal error while starting up D1 DB storage caused object to be reset.", null, "ambiguous"],
    ["Internal error in D1 DB storage caused object to be reset.", null, "ambiguous"],
    ["Replica disconnected from primary.", null, "ambiguous"],
    ["Cannot resolve D1 DB due to transient issue on remote node.", null, "ambiguous"],
    ["D1 DB exceeded its memory limit and was reset.", null, null],
    ["D1 DB exceeded its CPU time limit and was reset.", null, null],
    ["no such table: cache", null, null],
  ])("classifies %s as %s, or %s for verified callers", (message, ordinary, verified) => {
    const error = new Error(`D1_ERROR: ${message}`);
    expect([d1RetryDisposition(error), d1RetryDisposition(error, { allowDocumentedResetErrors: true })])
      .toEqual([ordinary, verified]);
  });

  it.each([
    ["a clean win", [true], [], true, 1],
    ["a clean loss", [false], [], false, 1],
    ["a lost acknowledgement", [null], [true], true, 1],
    ["a commit that never landed", [null, true], [false], true, 2],
    ["a commit that landed late", [null, false], [false, true], true, 2],
    ["a row another owner advanced", [null, false], [false], null, 2],
    ["an unreadable primary, never replaying", [null], [null], null, 1],
  ] as const)("verifies before replay after %s", async (_case, writes, reads, verdict, attempts) => {
    vi.useFakeTimers();
    const lost = new Error("Replica disconnected from primary");
    const next = (outcomes: readonly (boolean | null)[]) => {
      let call = 0;
      return vi.fn(async () => {
        const outcome = outcomes[Math.min(call++, outcomes.length - 1)];
        if (outcome == null) throw lost;
        return outcome;
      });
    };
    const write = next(writes);
    const run = runVerifiedCas(write, next(reads)).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await run).toBe(verdict ?? lost);
    expect(write).toHaveBeenCalledTimes(attempts);
  });

  it.each([[11_000, true], [10_999, false]])("waits out a window only inside its limit (%i ms left: %s)", async (left, waited) => {
    vi.useFakeTimers();
    const waits: boolean[] = [];
    const write = vi.fn(async () => {
      if (waits.length === 0) throw new Error("resources consumed within a 10 second window");
    });
    const run = runWithOverloadRetry(write, 3, undefined, {
      ...boundedWindowWait(undefined, Date.now() + left, Date.now() + 60_000),
      onRetryWait: (_delay, info) => { waits.push(info.waitedOutWindow); },
    });
    await vi.advanceTimersByTimeAsync(11_000);
    await run;
    expect(waits).toEqual([waited]);
  });

  it("aborts retry backoff without waiting for the retry timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fn = vi.fn(async () => { throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."); });
    const promise = runWithOverloadRetry(fn, 3, controller.signal);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort(new Error("retry aborted"));
    await expect(promise).rejects.toThrow("retry aborted");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("runCronWithLease", () => {
  beforeEach(setLeaseClock);

  type Options = NonNullable<Parameters<typeof runCronWithLease>[3]>;
  type LeaseState = Parameters<NonNullable<Options["onLeaseState"]>>[0];
  const run = (db: D1Database, job: Parameters<typeof runCronWithLease>[2], options: Options = {}) =>
    runCronWithLease(db, JOB, job, { owner: "owner-z", ttlSec: 120, heartbeatSec: 1, ...options });
  /** Aborts the run at once, waits out the grace window and returns the rejection. */
  async function abortRun(db: D1Database, job: Parameters<typeof run>[1], reason: unknown = "timeout") {
    const ac = new AbortController();
    const settled = run(db, job, { abortSignal: ac.signal }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort(reason);
    await vi.advanceTimersByTimeAsync(CRON_ABANDONED_JOB_GRACE_MS + 1);
    return settled;
  }
  const neverSettles = async () => new Promise(() => {});
  const finishAfter = (ms: number) => async () => new Promise((resolve) => setTimeout(() => resolve("done"), ms));
  const rejectAfterAbort = (ms?: number) => async ({ signal }: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      const stop = () => ms === undefined ? reject(signal.reason) : setTimeout(() => reject(signal.reason), ms);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
  const failOn = (event: string, seen: string[] = []) => (state: LeaseState) => {
    seen.push(state.event);
    if (state.event === event) throw new Error("observer failed");
  };

  it("returns skipped_locked when lease acquisition fails", async () => {
    const result = await run(seededLeaseDb(600), async () => ({ itemCount: 1 }));
    expect([result.status, result.result]).toEqual(["skipped_locked", undefined]);
  });
  it("executes job and releases lease", async () => {
    const db = makeLeaseDb();
    expect(await run(db, async ({ leaseOwner }) => ({ leaseOwner }))).toMatchObject({ status: "ok", result: { leaseOwner: "owner-z" } });
    expect(await reacquire(db)).toBe(true);
  });
  it("emits lease state updates with lease_until from acquisition and renewal writes", async () => {
    const updates: unknown[] = [], now = Math.floor(Date.now() / 1000);
    const pending = run(makeLeaseDb(), finishAfter(1500), { onLeaseState: ({ event, leaseUntil, heartbeatAt, leaseOwner }) => { updates.push([event, leaseUntil, heartbeatAt, leaseOwner]); } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toMatchObject({ status: "ok", result: "done" });
    expect(updates).toEqual([["acquired", now + 120, now, "owner-z"], ["renewed", now + 121, now + 1, "owner-z"]]);
  });
  it.each(["acquired", "renewed"])("isolates %s observer failures from the job, lease health and release", async (event) => {
    const db = makeLeaseDb(), consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = run(db, finishAfter(1500), { maxRenewFailures: 1, onLeaseState: failOn(event) });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toMatchObject({ status: "ok", result: "done", renewFailures: 0, leaseRenewFailuresTotal: 0, leaseRenewSuccesses: 1 });
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(`[cron-lease] Lease state observer failed for sync-stablecoins (${event}):`));
    expect(await reacquire(db)).toBe(true);
  });
  it.each([["acquired", 0, ["acquired"]], ["renewed", 1, ["acquired", "renewed"]]] as const)(
    "stops the job without overlapping heartbeats and releases when a required %s observer fails", async (event, calls, expected) => {
      const db = makeLeaseDb(), seen: string[] = [], job = vi.fn(rejectAfterAbort());
      vi.spyOn(console, "error").mockImplementation(() => {});
      const settled = run(db, job, { leaseStateObserverMode: "required", onLeaseState: failOn(event, seen) }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await settled).toBeInstanceOf(CronLeaseStateObserverError);
      expect([job.mock.calls.length, seen, await reacquire(db)]).toEqual([calls, expected, true]);
    });

  it("resets thrown renew failures after a successful heartbeat", async () => {
    const failure = new Error("permanent D1 renewal error"), settled = vi.fn((error: unknown) => error);
    const pending = run(makeRenewalDb([failure, 1, failure, failure]).db, rejectAfterAbort(), { maxRenewFailures: 2 }).catch(settled);
    await vi.advanceTimersByTimeAsync(3200);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBeInstanceOf(CronLeaseLostError);
  });

  it("retries transient D1 overloads before counting a heartbeat failure", async () => {
    const { db, observations } = makeRenewalDb([new Error("D1 DB is overloaded"), 1]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pending = run(db, finishAfter(1500), { maxRenewFailures: 1 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toMatchObject({ status: "ok", result: "done", renewFailures: 0, leaseRenewAttempts: 1, leaseRenewSuccesses: 1, leaseRenewFailuresTotal: 0 });
    expect(observations.renewals).toBe(2);
  });

  it.each([undefined, 10])("aborts at once on ownership loss and releases when the job settles in grace (%s ms)", async (settleMs) => {
    const { db, observations } = makeRenewalDb([0]);
    const settled = run(db, rejectAfterAbort(settleMs), { maxRenewFailures: 3 }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_010);
    expect(await settled).toBeInstanceOf(CronLeaseLostError);
    expect(observations).toMatchObject({ renewals: 1, releases: 1 });
  });

  it("stops heartbeats and leaves the lease until TTL when the outer abort signal fires", async () => {
    const { db, observations } = makeRenewalDb([]);
    expect(await abortRun(db, neverSettles, new Error("stop now"))).toBeInstanceOf(CronJobAbandonedError);
    const { renewals } = observations;
    await vi.advanceTimersByTimeAsync(3000);
    expect(observations).toMatchObject({ renewals, releases: 0 });
  });

  it("classifies a timed-out job as abandoned and holds its lease until TTL expiry", async () => {
    const db = makeLeaseDb();
    const abandoned = await abortRun(db, neverSettles);
    expect(abandoned).toBeInstanceOf(CronJobAbandonedError);
    expect(abandoned.metadata.stopReason).toBe("timeout");
    expect(await reacquire(db)).toBe(false);
    vi.setSystemTime(new Date(Date.now() + 121_000));
    expect(await reacquire(db)).toBe(true);
  });

  it("classifies an abandoned job with stopReason 'lease_lost' when renewals fail", async () => {
    const settled = run(makeRenewalDb([0]).db, neverSettles, { maxRenewFailures: 2 }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000 + CRON_ABANDONED_JOB_GRACE_MS + 1);
    expect(await settled).toBeInstanceOf(CronJobAbandonedError);
    expect((await settled).metadata.stopReason).toBe("lease_lost");
  });

  it.each([0, 10])("releases the lease when an aborted job rejects %s ms into the grace window", async (settleMs) => {
    const db = makeLeaseDb();
    expect(await abortRun(db, rejectAfterAbort(settleMs), new Error("stop now"))).toMatchObject({ message: "stop now" });
    expect(await reacquire(db)).toBe(true);
  });

  it("rejects with CronTimeoutError when the timeout abort wins but the job then fulfills in grace", async () => {
    // A non-Error abort reason makes the wrapper fall back to its CronTimeoutError.
    expect(await abortRun(makeLeaseDb(), finishAfter(10))).toBeInstanceOf(CronTimeoutError);
  });

  it("aborts cron-sentinel at ownershipBoundaryMs after a failed 280s renewal and re-arms on renewal", async () => {
    const work400s = ({ signal }: { signal: AbortSignal }) => new Promise<string>((resolve, reject) => {
      const done = setTimeout(() => resolve("done"), 400_000);
      signal.addEventListener("abort", () => { clearTimeout(done); reject(signal.reason); }, { once: true });
    });
    const failed = vi.fn((error: unknown) => error);
    const pending = runCronWithLease(makeRenewalDb([new Error("D1 renewal error")]).db, "cron-sentinel", work400s, { owner: "s1" }).catch(failed);
    await vi.advanceTimersByTimeAsync(294_999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeInstanceOf(CronLeaseLostError);
    expect(vi.getTimerCount()).toBe(0);
    const ok = runCronWithLease(makeRenewalDb([1]).db, "cron-sentinel", work400s, { owner: "s2" });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(await ok).toMatchObject({ status: "ok", result: "done", leaseRenewSuccesses: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds hung renewal cleanup, ignores late renewal resolutions, and skips releasing uncertain leases", async () => {
    let resolveRenewal!: (v: { success: true; meta: { changes: number } }) => void;
    let releases = 0;
    const events: string[] = [];
    const db = { prepare: (sql: string) => ({ bind: () => ({ run: () => {
      if (sql.includes("UPDATE cron_leases")) return new Promise((r) => { resolveRenewal = r; });
      if (sql.includes("DELETE FROM cron_leases")) releases++;
      return Promise.resolve({ success: true, meta: { changes: 1 } });
    } }) }) } as unknown as D1Database;
    const settled = runCronWithLease(db, "cron-sentinel", rejectAfterAbort(), {
      owner: "s3", onLeaseState: ({ event }) => { events.push(event); },
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(295_000 + CRON_ABANDONED_JOB_GRACE_MS);
    expect(await settled).toBeInstanceOf(CronLeaseLostError);
    expect([releases, events]).toEqual([0, ["acquired"]]);
    resolveRenewal({ success: true, meta: { changes: 1 } });
    await Promise.resolve();
    await Promise.resolve();
    expect([releases, events, vi.getTimerCount()]).toEqual([0, ["acquired"], 0]);
  });
});

describe("scheduled runtime timeout budgeting", () => {
  beforeEach(setLeaseClock);
  const buildRuntime = (db: D1Database, slotBudgetStartedAtMs: number) => createScheduledRuntimeContext(
    { DB: db } as unknown as Parameters<typeof createScheduledRuntimeContext>[0], makeExecutionContext().ctx,
    { cron: "*/15 * * * *", scheduleKey: "quarterHourly", scheduledTimeMs: null, slotStartedAt: Math.floor(Date.now() / 1000), slotBudgetStartedAtMs },
  );

  /** The one error row, with no lease left behind. */
  function expectTimeoutRun(db: ReturnType<typeof makeLeaseDb>, slotStartedAt: number, error: unknown, metadata: object) {
    expect(db.getLease("snapshot-supply")).toBeUndefined();
    expect(db.getRuns()).toEqual([expect.objectContaining({ job: "snapshot-supply", status: "error", slot_started_at: slotStartedAt, error })]);
    expect(JSON.parse(db.getRuns()[0]?.metadata ?? "{}")).toMatchObject({ reason: "cron-timeout", slotBudgetTruncated: true, ...metadata });
  }

  it("truncates a late-starting job timeout and logs a controlled cron error", async () => {
    const db = makeLeaseDb(), remainingBudgetMs = 5_000;
    const runtime = buildRuntime(db, Date.now() - (SCHEDULED_SLOT_JOB_BUDGET_MS - remainingBudgetMs));
    const runJob = vi.fn((signal: AbortSignal): Promise<void> =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const settled = runtime.runLeasedCron("snapshot-supply", runJob).catch((error) => error);
    await vi.advanceTimersByTimeAsync(remainingBudgetMs);
    expect(await settled).toBeInstanceOf(CronTimeoutError);
    expect(runJob).toHaveBeenCalledTimes(1);
    expectTimeoutRun(db, runtime.slotStartedAt, 'Cron job "snapshot-supply" timed out after 5s',
      { configuredTimeoutMs: 5 * 60_000, effectiveTimeoutMs: remainingBudgetMs, remainingSlotBudgetMs: remainingBudgetMs });
  });

  it("logs a controlled error without starting a job after the slot budget is exhausted", async () => {
    const db = makeLeaseDb(), runtime = buildRuntime(db, Date.now() - SCHEDULED_SLOT_JOB_BUDGET_MS - 1);
    const runJob = vi.fn(async () => ({ itemCount: 1 }));
    await expect(runtime.runLeasedCron("snapshot-supply", runJob)).rejects.toBeInstanceOf(CronTimeoutError);
    expect(runJob).not.toHaveBeenCalled();
    expectTimeoutRun(db, runtime.slotStartedAt, expect.stringContaining("scheduled slot budget was exhausted"),
      { effectiveTimeoutMs: 0, slotBudgetExhausted: true, remainingSlotBudgetMs: 0 });
  });
});
