import { makeExecutionContext } from "../../test-helpers/__shared/worker-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireCronLease, CRON_ABANDONED_JOB_GRACE_MS, CronJobAbandonedError, CronLeaseLostError,
  CronLeaseStateObserverError, CronTimeoutError, releaseCronLease, renewCronLease, runCronWithLease,
} from "../cron-lease-primitives";
import { SCHEDULED_SLOT_JOB_BUDGET_MS } from "../cron-timeouts";
import { boundedWindowWait, d1RetryDisposition, runWithOverloadRetry } from "../d1-overload-retry";
import { runVerifiedCas } from "../fenced-atomic-publish";
import { createScheduledRuntimeContext } from "../../handlers/scheduled/context";
import { closeOpenLeaseDatabases, makeLeaseDb, makeRenewalDb } from "./cron-leases.test-support";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); closeOpenLeaseDatabases(); });

const JOB = "sync-stablecoins";
const reacquire = (db: D1Database) => acquireCronLease(db, JOB, "owner-next", 120);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const catchErr = (p: Promise<unknown>) => p.catch((e) => e);
const nowSec = () => Math.floor(Date.now() / 1000);
const muteErr = () => vi.spyOn(console, "error").mockImplementation(() => {});
const zeroRand = () => vi.spyOn(Math, "random").mockReturnValue(0);
const makeRunDb = (onSql: (sql: string) => Promise<{ success: true; meta: { changes: number } }>) =>
  ({ prepare: (sql: string) => ({ bind: () => ({ run: () => onSql(sql) }) }) }) as unknown as D1Database;
const OK_RUN = { success: true as const, meta: { changes: 1 } };

function setLeaseClock() { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-03-03T10:00:00Z")); }

function seededLeaseDb(expSec: number, hbAgeSec = 0) {
  const now = nowSec();
  return makeLeaseDb({ leases: [{ job: JOB, lease_owner: "owner-a", lease_until: now + expSec, heartbeat_at: now - hbAgeSec, updated_at: now - hbAgeSec }] });
}

describe("cron lease primitives", () => {
  beforeEach(setLeaseClock);
  it("acquires expired lease", async () => { expect(await acquireCronLease(seededLeaseDb(-1, 60), JOB, "owner-b", 120)).toBe(true); });
  it("renews for owner only", async () => {
    const db = seededLeaseDb(10);
    expect([await renewCronLease(db, JOB, "owner-a", 120), await renewCronLease(db, JOB, "owner-b", 120)]).toEqual([true, false]);
  });
  it("releases for owner only", async () => {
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
  ])("classifies %s as %s / %s", (msg, ord, ver) => {
    const err = new Error(`D1_ERROR: ${msg}`);
    expect([d1RetryDisposition(err), d1RetryDisposition(err, { allowDocumentedResetErrors: true })]).toEqual([ord, ver]);
  });

  it.each([
    ["clean win", [true], [], true, 1],
    ["clean loss", [false], [], false, 1],
    ["lost ack", [null], [true], true, 1],
    ["unlanded commit", [null, true], [false], true, 2],
    ["late commit", [null, false], [false, true], true, 2],
    ["other owner advanced", [null, false], [false], null, 2],
    ["unreadable primary", [null], [null], null, 1],
  ] as const)("verifies before replay: %s", async (_c, writes, reads, verdict, attempts) => {
    vi.useFakeTimers();
    const lost = new Error("Replica disconnected from primary");
    const next = (xs: readonly (boolean | null)[]) => {
      let i = 0;
      return vi.fn(async () => { const v = xs[Math.min(i++, xs.length - 1)]; if (v == null) throw lost; return v; });
    };
    const write = next(writes), run = catchErr(runVerifiedCas(write, next(reads)));
    await tick(2_000);
    expect(await run).toBe(verdict ?? lost);
    expect(write).toHaveBeenCalledTimes(attempts);
  });

  it.each([[11_000, true], [10_999, false]])("waits window only within limit (%i: %s)", async (left, waited) => {
    vi.useFakeTimers();
    const waits: boolean[] = [];
    const write = vi.fn(async () => { if (!waits.length) throw new Error("resources consumed within a 10 second window"); });
    const run = runWithOverloadRetry(write, 3, undefined, {
      ...boundedWindowWait(undefined, Date.now() + left, Date.now() + 60_000),
      onRetryWait: (_d, i) => { waits.push(i.waitedOutWindow); },
    });
    await tick(11_000);
    await run;
    expect(waits).toEqual([waited]);
  });

  it("aborts retry backoff immediately", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const fn = vi.fn(async () => { throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."); });
    const p = runWithOverloadRetry(fn, 3, ac.signal);
    await Promise.resolve();
    await Promise.resolve();
    ac.abort(new Error("retry aborted"));
    await expect(p).rejects.toThrow("retry aborted");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("runCronWithLease", () => {
  beforeEach(setLeaseClock);

  type Opts = NonNullable<Parameters<typeof runCronWithLease>[3]>;
  type State = Parameters<NonNullable<Opts["onLeaseState"]>>[0];
  const run = (db: D1Database, job: Parameters<typeof runCronWithLease>[2], opts: Opts = {}) =>
    runCronWithLease(db, JOB, job, { owner: "owner-z", ttlSec: 120, heartbeatSec: 1, ...opts });
  async function abortRun(db: D1Database, job: Parameters<typeof run>[1], reason: unknown = "timeout") {
    const ac = new AbortController(), settled = catchErr(run(db, job, { abortSignal: ac.signal }));
    await tick(0);
    ac.abort(reason);
    await tick(CRON_ABANDONED_JOB_GRACE_MS + 1);
    return settled;
  }
  const neverSettles = async () => new Promise(() => {});
  const finishAfter = (ms: number) => async () => new Promise((r) => setTimeout(() => r("done"), ms));
  const rejectAfterAbort = (ms?: number) => async ({ signal }: { signal: AbortSignal }) =>
    new Promise((_, rej) => {
      const stop = () => ms === undefined ? rej(signal.reason) : setTimeout(() => rej(signal.reason), ms);
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    });
  const failOn = (event: string, seen: string[] = []) => (s: State) => {
    seen.push(s.event);
    if (s.event === event) throw new Error("observer failed");
  };

  it("skips locked lease", async () => {
    const r = await run(seededLeaseDb(600), async () => ({ itemCount: 1 }));
    expect([r.status, r.result]).toEqual(["skipped_locked", undefined]);
  });
  it("runs job and releases lease", async () => {
    const db = makeLeaseDb();
    expect(await run(db, async ({ leaseOwner }) => ({ leaseOwner }))).toMatchObject({ status: "ok", result: { leaseOwner: "owner-z" } });
    expect(await reacquire(db)).toBe(true);
  });
  it("emits acquired and renewed lease states", async () => {
    const updates: unknown[] = [], now = nowSec();
    const p = run(makeLeaseDb(), finishAfter(1500), { onLeaseState: ({ event, leaseUntil, heartbeatAt, leaseOwner }) => { updates.push([event, leaseUntil, heartbeatAt, leaseOwner]); } });
    await tick(1500);
    expect(await p).toMatchObject({ status: "ok", result: "done" });
    expect(updates).toEqual([["acquired", now + 120, now, "owner-z"], ["renewed", now + 121, now + 1, "owner-z"]]);
  });
  it.each(["acquired", "renewed"])("isolates %s observer errors", async (event) => {
    const db = makeLeaseDb(), errSpy = muteErr();
    const p = run(db, finishAfter(1500), { maxRenewFailures: 1, onLeaseState: failOn(event) });
    await tick(1500);
    expect(await p).toMatchObject({ status: "ok", result: "done", renewFailures: 0, leaseRenewFailuresTotal: 0, leaseRenewSuccesses: 1 });
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`[cron-lease] Lease state observer failed for sync-stablecoins (${event}):`));
    expect(await reacquire(db)).toBe(true);
  });
  it.each([["acquired", 0, ["acquired"]], ["renewed", 1, ["acquired", "renewed"]]] as const)(
    "stops and releases on required %s observer failure", async (event, calls, expected) => {
      const db = makeLeaseDb(), seen: string[] = [], job = vi.fn(rejectAfterAbort());
      muteErr();
      const s = catchErr(run(db, job, { leaseStateObserverMode: "required", onLeaseState: failOn(event, seen) }));
      await tick(3_100);
      expect(await s).toBeInstanceOf(CronLeaseStateObserverError);
      expect([job.mock.calls.length, seen, await reacquire(db)]).toEqual([calls, expected, true]);
    });

  it("resets renew failures after a good heartbeat", async () => {
    const fail = new Error("permanent D1 renewal error"), settled = vi.fn((e: unknown) => e);
    const p = run(makeRenewalDb([fail, 1, fail, fail]).db, rejectAfterAbort(), { maxRenewFailures: 2 }).catch(settled);
    await tick(3200);
    expect(settled).not.toHaveBeenCalled();
    await tick(1000);
    expect(await p).toBeInstanceOf(CronLeaseLostError);
  });

  it("retries transient D1 overloads before failing heartbeat", async () => {
    const { db, observations } = makeRenewalDb([new Error("D1 DB is overloaded"), 1]);
    zeroRand();
    const p = run(db, finishAfter(1500), { maxRenewFailures: 1 });
    await tick(1500);
    expect(await p).toMatchObject({ status: "ok", result: "done", renewFailures: 0, leaseRenewAttempts: 1, leaseRenewSuccesses: 1, leaseRenewFailuresTotal: 0 });
    expect(observations.renewals).toBe(2);
  });

  it.each([undefined, 10])("aborts on ownership loss and releases in grace (%s ms)", async (ms) => {
    const { db, observations } = makeRenewalDb([0]);
    const s = catchErr(run(db, rejectAfterAbort(ms), { maxRenewFailures: 3 }));
    await tick(1_010);
    expect(await s).toBeInstanceOf(CronLeaseLostError);
    expect(observations).toMatchObject({ renewals: 1, releases: 1 });
  });

  it("stops heartbeats and keeps lease on outer abort", async () => {
    const { db, observations } = makeRenewalDb([]);
    expect(await abortRun(db, neverSettles, new Error("stop now"))).toBeInstanceOf(CronJobAbandonedError);
    const { renewals } = observations;
    await tick(3000);
    expect(observations).toMatchObject({ renewals, releases: 0 });
  });

  it("marks timed-out job abandoned and holds lease until TTL", async () => {
    const db = makeLeaseDb(), abandoned = await abortRun(db, neverSettles);
    expect(abandoned).toBeInstanceOf(CronJobAbandonedError);
    expect(abandoned).toMatchObject({ metadata: { stopReason: "timeout" } });
    expect(await reacquire(db)).toBe(false);
    vi.setSystemTime(new Date(Date.now() + 121_000));
    expect(await reacquire(db)).toBe(true);
  });

  it("marks abandoned job lease_lost when renewals fail", async () => {
    const s = catchErr(run(makeRenewalDb([0]).db, neverSettles, { maxRenewFailures: 2 }));
    await tick(2000 + CRON_ABANDONED_JOB_GRACE_MS + 1);
    expect(await s).toBeInstanceOf(CronJobAbandonedError);
    expect(await s).toMatchObject({ metadata: { stopReason: "lease_lost" } });
  });

  it.each([0, 10])("releases lease when aborted job rejects in grace (%s ms)", async (ms) => {
    const db = makeLeaseDb();
    expect(await abortRun(db, rejectAfterAbort(ms), new Error("stop now"))).toMatchObject({ message: "stop now" });
    expect(await reacquire(db)).toBe(true);
  });

  it("rejects with CronTimeoutError if timed-out job fulfills in grace", async () => {
    expect(await abortRun(makeLeaseDb(), finishAfter(10))).toBeInstanceOf(CronTimeoutError);
  });

  it("aborts cron-sentinel at ownershipBoundaryMs and re-arms on renewal", async () => {
    const work400s = ({ signal }: { signal: AbortSignal }) => new Promise<string>((res, rej) => {
      const t = setTimeout(() => res("done"), 400_000);
      signal.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }, { once: true });
    });
    const failed = vi.fn((e: unknown) => e);
    const failing = makeRenewalDb(Array.from({ length: 4 }, () => new Error("D1 renewal error")));
    const p = runCronWithLease(failing.db, "cron-sentinel", work400s, { owner: "s1", maxRenewFailures: 5 }).catch(failed);
    await tick(294_999);
    expect(failing.observations.renewals).toBe(4);
    expect(failed).not.toHaveBeenCalled();
    await tick(1);
    expect(await p).toBeInstanceOf(CronLeaseLostError);
    expect(vi.getTimerCount()).toBe(0);
    const ok = runCronWithLease(makeRenewalDb([1, 1, 1, 1, 1, 1]).db, "cron-sentinel", work400s, { owner: "s2" });
    await tick(400_000);
    expect(await ok).toMatchObject({ status: "ok", result: "done", leaseRenewSuccesses: 6 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts pending D1 resource-window renewal retry on settlement without post-settlement UPDATE", async () => {
    const { db, observations } = makeRenewalDb([new Error("D1_ERROR: resources consumed within a 10 second window"), 1]);
    zeroRand();
    const p = runCronWithLease(db, "cron-sentinel", finishAfter(60_500), { owner: "s4" });
    await tick(60_500);
    expect(await p).toMatchObject({ status: "ok", result: "done" });
    await tick(20_000);
    expect([observations, vi.getTimerCount()]).toEqual([{ renewals: 1, releases: 1 }, 0]);
  });

  it("skips DELETE after TTL on required acquisition observer failure and bounds release retries", async () => {
    muteErr();
    zeroRand();
    const { db, observations } = makeRenewalDb([]);
    const lateObs = (ms: number) => () => new Promise<void>((_, r) => setTimeout(() => r(new Error("late")), ms));
    const s = catchErr(run(db, async () => "never", { leaseStateObserverMode: "required", onLeaseState: lateObs(121_000) }));
    await tick(121_000);
    expect([await s, observations.releases]).toEqual([expect.any(CronLeaseStateObserverError), 0]);

    let deletes = 0;
    const retryDb = makeRunDb(async (sql) => {
      if (sql.includes("DELETE FROM cron_leases")) { deletes++; throw new Error("D1 DB is overloaded"); }
      return OK_RUN;
    });
    const b = catchErr(run(retryDb, async () => "never", { leaseStateObserverMode: "required", onLeaseState: lateObs(119_950) }));
    await tick(122_000);
    expect([await b, deletes]).toEqual([expect.any(CronLeaseStateObserverError), 1]);
  });

  it("bounds hung renewal cleanup, ignores late resolutions, and skips uncertain release", async () => {
    let resolveRenewal!: (v: typeof OK_RUN) => void, releases = 0;
    const events: string[] = [];
    const db = makeRunDb((sql) => {
      if (sql.includes("UPDATE cron_leases")) return new Promise((r) => { resolveRenewal = r; });
      if (sql.includes("DELETE FROM cron_leases")) releases++;
      return Promise.resolve(OK_RUN);
    });
    const s = catchErr(runCronWithLease(db, "cron-sentinel", rejectAfterAbort(), { owner: "s3", onLeaseState: ({ event }) => { events.push(event); } }));
    await tick(295_000 + CRON_ABANDONED_JOB_GRACE_MS);
    expect(await s).toBeInstanceOf(CronLeaseLostError);
    expect([releases, events]).toEqual([0, ["acquired"]]);
    resolveRenewal(OK_RUN);
    await Promise.resolve();
    await Promise.resolve();
    expect([releases, events, vi.getTimerCount()]).toEqual([0, ["acquired"], 0]);
  });
});

describe("scheduled runtime timeout budgeting", () => {
  beforeEach(setLeaseClock);
  const buildRuntime = (db: D1Database, startedMs: number) => createScheduledRuntimeContext(
    { DB: db } as unknown as Parameters<typeof createScheduledRuntimeContext>[0], makeExecutionContext().ctx,
    { cron: "*/15 * * * *", scheduleKey: "quarterHourly", scheduledTimeMs: null, slotStartedAt: nowSec(), slotBudgetStartedAtMs: startedMs },
  );

  function expectTimeoutRun(db: ReturnType<typeof makeLeaseDb>, slotAt: number, error: unknown, meta: object) {
    expect(db.getLease("snapshot-supply")).toBeUndefined();
    expect(db.getRuns()).toEqual([expect.objectContaining({ job: "snapshot-supply", status: "error", slot_started_at: slotAt, error })]);
    expect(JSON.parse(db.getRuns()[0]?.metadata ?? "{}")).toMatchObject({ reason: "cron-timeout", slotBudgetTruncated: true, ...meta });
  }

  it("truncates late-starting timeout and logs controlled cron error", async () => {
    const db = makeLeaseDb(), rem = 5_000, rt = buildRuntime(db, Date.now() - (SCHEDULED_SLOT_JOB_BUDGET_MS - rem));
    const runJob = vi.fn((sig: AbortSignal): Promise<void> => new Promise((_, r) => sig.addEventListener("abort", () => r(sig.reason), { once: true })));
    const s = catchErr(rt.runLeasedCron("snapshot-supply", runJob));
    await tick(rem);
    expect(await s).toBeInstanceOf(CronTimeoutError);
    expect(runJob).toHaveBeenCalledTimes(1);
    expectTimeoutRun(db, rt.slotStartedAt, 'Cron job "snapshot-supply" timed out after 5s',
      { configuredTimeoutMs: 5 * 60_000, effectiveTimeoutMs: rem, remainingSlotBudgetMs: rem });
  });

  it("logs controlled error without starting job after budget exhaustion", async () => {
    const db = makeLeaseDb(), rt = buildRuntime(db, Date.now() - SCHEDULED_SLOT_JOB_BUDGET_MS - 1);
    const runJob = vi.fn(async () => ({ itemCount: 1 }));
    await expect(rt.runLeasedCron("snapshot-supply", runJob)).rejects.toBeInstanceOf(CronTimeoutError);
    expect(runJob).not.toHaveBeenCalled();
    expectTimeoutRun(db, rt.slotStartedAt, expect.stringContaining("scheduled slot budget was exhausted"),
      { effectiveTimeoutMs: 0, slotBudgetExhausted: true, remainingSlotBudgetMs: 0 });
  });
});
