import { describe, expect, it, vi, onTestFinished } from "vitest";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { createMockD1Preset } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { loadCronHealth } from "../cron-health";

const NOW = 1_775_890_000;
const EMPTY_SLOTS = { runningSlots: 0, staleCandidateSlots: 0, oldestRunningAgeSec: null, oldestStaleAgeSec: null };

function openSqliteFixture(opts?: Parameters<typeof createLatestSchemaSqlite>[0]) {
  const fixture = createLatestSchemaSqlite(opts);
  onTestFinished(() => fixture.sqlite.close());
  return fixture;
}

const mockD1 = createMockD1Preset([
  { match: "FROM worker_producer_heads", rows: [] },
  { match: "WITH finished_slots", rows: [] },
  { match: "SELECT MAX(output_at)", rows: [] },
  { match: "FROM cron_leases", rows: [] },
  { match: "FROM cron_run_progress", rows: [] },
  { match: "FROM cache", rows: [] },
  { match: "WHERE state = 'running'", rows: [] },
  { match: "AS started_slots", rows: [{ started_slots: 0, late_slots: 0, max_lag_sec: null }] },
]);

interface SeedRun {
  job: string;
  status: "ok" | "error" | "degraded" | "skipped_neutral";
  ageSec: number;
  itemCount?: number;
  metadata?: Record<string, unknown>;
}

function makeCronRow({ job, status, ageSec, itemCount = 1, metadata }: SeedRun): Record<string, unknown> {
  return {
    job,
    started_at: NOW - ageSec,
    duration_ms: 100,
    status,
    error: status === "error" ? "test-error" : null,
    item_count: itemCount,
    metadata: metadata ? JSON.stringify(metadata) : null,
    schedule_key: null,
    degraded_reason: null,
  };
}

function seedWithOverrides(overrides: SeedRun[] = []): Record<string, unknown>[] {
  const base: Map<string, Record<string, unknown>[]> = new Map();
  for (const job of Object.keys(CRON_INTERVALS)) {
    base.set(job, [makeCronRow({ job, status: "ok", ageSec: 30 })]);
  }
  const clearedForOverride = new Set<string>();
  for (const override of overrides) {
    if (!clearedForOverride.has(override.job)) {
      base.set(override.job, []);
      clearedForOverride.add(override.job);
    }
    base.get(override.job)!.push(makeCronRow(override));
  }
  return [...base.values()]
    .flat()
    .sort((a, b) => (b.started_at as number) - (a.started_at as number));
}

// Present in every per-job history subquery, whether or not a batch needs a UNION.
const CRON_HISTORY_MATCH = "FROM cron_runs\n          WHERE job = ?\n            AND NOT (";

function makeDb(rows: Record<string, unknown>[], extra: Parameters<typeof mockD1>[0] = []) {
  return mockD1([...extra, { match: CRON_HISTORY_MATCH, rows }]);
}

function loadHealth(
  rows: Record<string, unknown>[],
  extra: Parameters<typeof mockD1>[0] = [],
  opts?: Parameters<typeof loadCronHealth>[2],
) {
  return loadCronHealth(makeDb(rows, extra), NOW, opts);
}

function insertSlotExecution(
  sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"],
  state: string,
  jobs: unknown[],
) {
  sqlite.prepare(`INSERT INTO cron_slot_executions
    (slot_key, slot_started_at, state, result_status, execution_owner, started_at, finished_at, updated_at, metadata)
    VALUES ('quarterHourly', ?, ?, 'ok', 'fixture', ?, ?, ?, ?)`)
    .run(NOW - 600, state, NOW - 600, NOW - 100, NOW - 100, JSON.stringify({ jobs }));
}

describe("loadCronHealth optional reads", () => {
  it.each([
    ["ok", 55 * 60, true, false, false],
    ["ok", 61 * 60, false, false, false],
    ["degraded", 55 * 60, true, true, false],
    ["error", 55 * 60, false, false, true],
  ] as const)("inherits the required attribution run through consecutive reference deferrals (%s, %ss)", async (status, ageSec, healthy, degraded, error) => {
    const job = "sync-v9-supply-attribution";
    const metadata = { reason: "supply-attribution-input-stale-for-reference" };
    const snapshot = await loadHealth(seedWithOverrides([
      ...[60, 16 * 60, 31 * 60].map((skipAge) => ({ job, status: "skipped_neutral" as const, ageSec: skipAge, metadata })),
      { job, status, ageSec, metadata: status === "degraded" ? { outputPublishedAt: NOW - ageSec } : undefined },
    ]));
    expect(snapshot.crons[job].healthy).toBe(healthy);
    expect(snapshot.crons[job].bootstrap).toBeUndefined();
    expect(snapshot.cronFindingJobs.degraded.includes(job)).toBe(degraded);
    expect(snapshot.cronFindingJobs.watchErrors.includes(job)).toBe(error);
  });

  it("does not let repeated attribution deferrals bootstrap without any required run", async () => {
    const job = "sync-v9-supply-attribution";
    const rows = seedWithOverrides([
      { job, status: "skipped_neutral", ageSec: 60 },
      { job, status: "skipped_neutral", ageSec: 16 * 60 },
    ]);
    const snapshot = await loadHealth(rows);
    expect(snapshot.crons[job].healthy).toBe(false);
    expect(snapshot.crons[job].bootstrap).toBeUndefined();
  });

  it.each([
    ["FROM cron_leases", "cron_leases_unavailable", "cron_leases"],
    ["FROM cron_run_progress", "cron_run_progress_unavailable", "cron_run_progress"],
    ["FROM cache", "cron_slot_events_unavailable", "cache"],
    ["WHERE state = 'running'", "cron_slot_running_unavailable", "cron_slot_executions"],
    [null, null, null],
  ])("isolates failed optional evidence and preserves log identity (%s)", async (match, event, source) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const snapshot = await loadHealth(
        seedWithOverrides(),
        match ? [{ match, rows: [], throwError: new Error("optional-read-failed") }] : [],
      );
      expect([
        snapshot.cronLeaseQueryFailed, snapshot.cronProgressQueryFailed,
        snapshot.scheduledSlotEventMarkerQueryFailed, snapshot.scheduledSlots.queryFailed,
      ]).toEqual([
        source === "cron_leases", source === "cron_run_progress", source === "cache", source === "cron_slot_executions",
      ]);
      expect(snapshot.cronHistoryQueryFailed).toBe(false);
      expect(snapshot.scheduledSlots.runningSlots).toBe(0);
      expect(snapshot.crons["sync-stablecoins"].inFlight).toBeNull();
      const logs = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string; source: string });
      expect(logs.map((log) => ({ event: log.event, source: log.source }))).toEqual(event ? [{ event, source }] : []);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("loadCronHealth scheduled delivery lag", () => {
  it("counts slots that started in the trailing hour more than five minutes after their planned dispatch", async () => {
    const { db, sqlite } = openSqliteFixture();
    const insert = sqlite.prepare(`INSERT INTO cron_slot_executions
      (slot_key, slot_started_at, state, execution_owner, started_at, updated_at) VALUES (?, ?, 'finished', 'owner', ?, ?)`);
    for (const [key, startOffset, startedOffset] of [
      ["quarterHourly", 3_000, 2_700],
      ["hourlyYieldSync", 2_400, 2_099],
      ["statusSelfCheckOffset", 6_000, 1_800],
      ["fiveMinuteTelegramAlerts", 7_000, 4_000],
      // :00/:30 slots dispatched at :05/:35 by design: late only beyond +300s planned offset + 300s grace.
      ["halfHourlyMeasuredExecution", 1_800, 1_300],
      ["halfHourlyMeasuredExecutionSupplemental", 900, 299],
    ] as const) {
      insert.run(key, NOW - startOffset, NOW - startedOffset, NOW);
    }
    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.scheduledDeliveryLag).toEqual({ startedSlots: 5, lateSlots: 3, maxLagSec: 4_200, queryFailed: false });
  });

  it("keeps an unreadable lag window unknown instead of zero", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const snapshot = await loadHealth(
        seedWithOverrides(),
        [{ match: "AS started_slots", rows: [], throwError: new Error("lag-read-failed") }],
      );
      expect(snapshot.scheduledDeliveryLag).toEqual({ startedSlots: null, lateSlots: null, maxLagSec: null, queryFailed: true });
      expect(snapshot.scheduledSlots.queryFailed).toBe(false);
    } finally { warn.mockRestore(); }
  });
});

describe("loadCronHealth — availabilityImpactingConsecutiveCronErrors", () => {
  it.each([
    { status: "ok", ageSec: 30, condition: "next-slot-lookahead", healthy: true },
    { status: "ok", ageSec: 30, condition: "heavy-slot-running", healthy: true },
    { status: "ok", ageSec: 30, condition: "producer-slot-live", healthy: true },
    { status: "ok", ageSec: 601, condition: "producer-slot-live", healthy: false },
    { status: "ok", ageSec: 601, condition: "next-slot-lookahead", healthy: false },
    { status: "skipped_neutral", ageSec: 30, condition: "current-slot-unfinished", healthy: false },
    { status: "error", ageSec: 30, condition: null, healthy: false },
  ] as const)("keeps reserve poll availability separate from output ($status, $condition, $ageSec)", async ({ status, ageSec, condition, healthy }) => {
    const job = "reserve-recovery";
    const metadata = { outputPublishedAt: null, producerPriority: { condition } };
    const snapshot = await loadHealth(seedWithOverrides([{ job, status, ageSec, itemCount: 0, metadata }]));
    expect(snapshot.crons[job].healthy).toBe(healthy);
    expect(snapshot.cronFindingJobs.availabilityImpactingUnhealthy.includes(job)).toBe(!healthy);
  });

  it("does not renew recovery availability for Oct-13 no-claim neutral polls", async () => {
    const job = "reserve-recovery";
    const poll = { job, itemCount: 0, metadata: { outputPublishedAt: null, reason: "producer-slot-priority",
      producerPriority: { condition: "current-slot-unfinished", slotStartedAt: 1791907860 } } };
    const snapshot = await loadHealth(seedWithOverrides([
      { ...poll, status: "skipped_neutral", ageSec: 30 },
      { ...poll, status: "ok", ageSec: 2 * CRON_INTERVALS[job] + 1 },
    ]));
    expect(snapshot.crons[job].healthy).toBe(false);
    expect(snapshot.cronFindingJobs.availabilityImpactingUnhealthy).toContain(job);
  });

  it.each([
    { older: "error", latest: "error", proven: false, expected: 1 },
    { older: "error", latest: "ok", proven: false, expected: 0 },
    { older: "error", latest: "error", proven: true, expected: 0 },
  ])("retains required-attempt streak behind neutral display eviction ($older/$latest, proven=$proven)", async ({ older, latest, proven, expected }) => {
    const { db, sqlite } = openSqliteFixture();
    const insert = sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES (?, ?, 100, ?, ?)");
    insert.run("sync-stablecoins", NOW - 300, older, null);
    insert.run("sync-stablecoins", NOW - 200, latest, null);
    if (proven) insert.run("sync-stablecoins", NOW - 150, "skipped_neutral", JSON.stringify({ reason: "same_day_snapshot_exists" }));
    for (let i = 0; i < 12; i++) insert.run("sync-stablecoins", NOW - 100 + i, "skipped_neutral", JSON.stringify({ reason: "cadence_bucket_completed" }));
    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.availabilityImpactingConsecutiveCronErrors).toBe(expected);
    expect(snapshot.crons["sync-stablecoins"].runs.filter((run) => run.status !== "skipped_neutral")).toHaveLength(2);
  });

  function seedStablecoinFailures(
    sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"],
    opts: { freshOkOutput?: boolean; lockedCount: number },
  ) {
    const insert = sqlite.prepare(
      "INSERT INTO cron_runs (job, started_at, duration_ms, status, error, item_count, metadata, degraded_reason) VALUES (?, ?, 100, ?, ?, ?, ?, ?)",
    );
    const job = "sync-stablecoins";
    if (opts.freshOkOutput) insert.run(job, NOW - 1_800, "ok", null, 1, null, null);
    for (const age of [1_200, 600]) {
      insert.run(job, NOW - age, "error", "provider request failed", 0, JSON.stringify({ reason: "source-failure" }), "source-failure");
    }
    for (let i = 0; i < opts.lockedCount; i++) {
      insert.run(job, opts.lockedCount === 1 ? NOW - 60 : NOW - 400 + i, "skipped_locked", null, 0, JSON.stringify({ reason: "lease-locked" }), "lease-locked");
    }
  }

  it.each([
    { freshOkOutput: false, healthy: false },
    { freshOkOutput: true, healthy: true },
  ])("keeps fresh errors countable behind a lease-locked skip (fresh ok output: $freshOkOutput)", async ({ freshOkOutput, healthy }) => {
    const { db, sqlite } = openSqliteFixture();
    seedStablecoinFailures(sqlite, { freshOkOutput, lockedCount: 1 });
    const snapshot = await loadCronHealth(db, NOW);
    const job = "sync-stablecoins";
    expect(snapshot.cronErrorCount).toBe(1);
    expect(snapshot.availabilityImpactingCronErrors).toBe(1);
    expect(snapshot.availabilityImpactingConsecutiveCronErrors).toBe(1);
    expect(snapshot.cronFindingJobs.availabilityImpactingErrors).toContain(job);
    expect(snapshot.cronFindingJobs.availabilityImpactingConsecutiveErrors).toContain(job);
    expect(snapshot.crons[job].runs.map((run) => run.status)).toEqual(["skipped_locked", "error", "error", ...(freshOkOutput ? ["ok"] : [])]);
    expect(snapshot.crons[job].healthy).toBe(healthy);
  });

  it("recovers executed errors behind a locked-skip display window", async () => {
    const { db, sqlite } = openSqliteFixture();
    seedStablecoinFailures(sqlite, { lockedCount: 12 });
    const snapshot = await loadCronHealth(db, NOW);
    const runs = snapshot.crons["sync-stablecoins"].runs;
    expect(runs.filter((run) => run.status === "skipped_locked")).toHaveLength(10);
    expect(runs.filter((run) => run.status === "error")).toHaveLength(2);
    expect(snapshot.cronErrorCount).toBe(1);
    expect(snapshot.availabilityImpactingConsecutiveCronErrors).toBe(1);
  });

  it("excludes retired Workflow history from current health", async () => {
    const job = "compute-safety-score-v9-workflow";
    const rows = seedWithOverrides([
      { job, status: "error", ageSec: 30 },
      { job, status: "degraded", ageSec: 60 },
      { job, status: "ok", ageSec: 30 * 60 * 3 },
    ]);
    const db = makeDb(rows);
    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.crons).not.toHaveProperty(job);
    expect(snapshot.watchUnhealthyCrons).toBe(0);
    expect(snapshot.cronErrorCount).toBe(0);
    expect(snapshot.degradedCronRuns).toBe(0);
    expect(db.getHistory().some((entry) => entry.binds.includes(job))).toBe(false);
  });

  it("projects reasons for all retained rows and ignores ok quality-only findings", async () => {
    const rows = seedWithOverrides([
      { job: "status-self-check", status: "ok", ageSec: 30 },
      { job: "status-self-check", status: "degraded", ageSec: 900 },
    ]);
    const runs = rows.filter((row) => row.job === "status-self-check");
    runs[0].metadata = JSON.stringify({ quality: { reason: "probe-finding" }, reason: "legacy" });
    runs[0].degraded_reason = " observation-reason ";
    runs[1].degraded_reason = "required-stage-failed";
    const snapshot = await loadHealth(rows);
    expect(snapshot.degradedCronRuns).toBe(0);
    expect(snapshot.crons["status-self-check"].runs[0]?.degradedReason).toBe("observation-reason");
    expect(snapshot.crons["status-self-check"].runs[1].degradedReason).toBe("required-stage-failed");
    expect(snapshot.crons["sync-stablecoins"].runs[0]?.degradedReason).toBeUndefined();
  });

  it.each([
    ["returns 0 when a critical cron has only one error run followed by ok", ["error", "ok"], [30, 900], ["sync-stablecoins"], 1, 0],
    ["returns 1 when exactly one critical cron has 2 consecutive errors", ["error", "error", "ok"], [30, 900, 1800], ["sync-stablecoins"], 1, 1],
    ["ignores neutral skips when checking critical error streaks", ["skipped_neutral", "error", "error"], [30, 900, 1800], ["sync-stablecoins"], 1, 1],
    ["returns 2 when two critical crons each have 2 consecutive errors", ["error", "error"], [30, 900], ["sync-stablecoins", "sync-fx-rates"], 2, 2],
    ["ignores watch-tier error streaks", ["error", "error"], [30, 1800], ["sync-dex-liquidity"], null, 0],
    ["resets the streak when the previous run was not an error", ["error", "ok", "error"], [30, 900, 1800], ["sync-stablecoins"], null, 0],
  ] as const)("%s", async (_name, statuses, ages, jobs, errors, streaks) => {
    const rows = seedWithOverrides(jobs.flatMap(job => statuses.map((status, index) => ({ job, status, ageSec: ages[index] }))));
    const snapshot = await loadHealth(rows);
    if (errors != null) expect(snapshot.availabilityImpactingCronErrors).toBe(errors);
    expect(snapshot.availabilityImpactingConsecutiveCronErrors).toBe(streaks);
  });

  it.each([
    { label: "healthy after a fresh required ok run", job: "weekly-recap", skipAge: 30, reqStatus: "ok", reqAge: 86_400, reason: null, healthy: true, watchUnhealthy: 0, degraded: 0, errors: 0 },
    { label: "does not mask a fresh failed required weekly run", job: "weekly-recap", skipAge: 30, reqStatus: "error", reqAge: 86_400, reason: null, healthy: false, watchUnhealthy: 1, degraded: 0, errors: 1 },
    { label: "does not let a generic same-day skip mask a failed run", job: "snapshot-public-dataset", skipAge: 300, reqStatus: "error", reqAge: 20_000, reason: "before_daily_slot", healthy: false, watchUnhealthy: null, degraded: null, errors: 1 },
    { label: "does not let a supplemental marker-only skip prove recovery", job: "sync-yield-supplemental", skipAge: 300, reqStatus: "error", reqAge: 3_600, reason: "supplemental-catch-up-marker-not-due", healthy: false, watchUnhealthy: null, degraded: null, errors: 1 },
    { label: "keeps counting an inherited degraded run behind a proven same-day skip", job: "snapshot-public-dataset", skipAge: 300, reqStatus: "degraded", reqAge: 20_000, reason: "same_day_snapshot_exists", healthy: true, watchUnhealthy: null, degraded: 1, errors: 0 },
  ] as const)("neutral skip masking ($label)", async ({ job, skipAge, reqStatus, reqAge, reason, healthy, watchUnhealthy, degraded, errors }) => {
    const snapshot = await loadHealth(seedWithOverrides([
      { job, status: "skipped_neutral", ageSec: skipAge, metadata: reason ? { reason } : undefined },
      { job, status: reqStatus, ageSec: reqAge },
    ]));
    expect(snapshot.crons[job]?.healthy).toBe(healthy);
    if (watchUnhealthy != null) expect(snapshot.watchUnhealthyCrons).toBe(watchUnhealthy);
    if (degraded != null) expect(snapshot.degradedCronRuns).toBe(degraded);
    expect(snapshot.cronErrorCount).toBe(errors);
  });

  it.each([
    { job: "snapshot-public-dataset", reason: "same_day_snapshot_exists" },
    { job: "snapshot-psi", reason: "same_day_snapshot_exists" },
    { job: "sync-yield-supplemental", reason: "supplemental-catch-up-not-due" },
  ])("recovers $job availability from a proven artifact skip after a transient precheck error", async ({ job, reason }) => {
    const snapshot = await loadHealth(seedWithOverrides([
      { job, status: "skipped_neutral", ageSec: 300, metadata: { reason, snapshotDate: "2026-09-23" } },
      { job, status: "error", ageSec: 20_000 },
      { job, status: "ok", ageSec: 30_000 },
    ]));
    expect(snapshot.crons[job]?.healthy).toBe(true);
    expect(snapshot.unhealthyCrons).toBe(0);
    expect(snapshot.cronErrorCount).toBe(0);
    expect(snapshot.degradedCronRuns).toBe(0);
  });

  it.each(["snapshot-psi", "snapshot-public-dataset"])(
    "recovers %s from a parent admission readback without child or lease rows",
    async (job) => {
      const { sqlite, db } = openSqliteFixture();
      const outputAt = NOW - 30_000;
      const insert = sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES (?, ?, 100, ?, ?, ?)");
      insert.run(job, outputAt, "ok", 1, JSON.stringify({ outputPublishedAt: outputAt }));
      insert.run(job, NOW - 20_000, "error", 0, JSON.stringify({ reason: "precheck-read-failed" }));
      insertSlotExecution(sqlite, "finished", [{
        job, outcome: "skipped", status: "skipped_neutral", neutral: true, reason: "same_day_snapshot_exists", observedAt: NOW - 300,
      }]);

      const snapshot = await loadCronHealth(db, NOW);
      expect(snapshot.crons[job].healthy).toBe(true);
      expect(snapshot.cronErrorCount).toBe(0);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE job = ?").get(job)).toEqual({ count: 2 });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM scheduled_child_attempts").get()).toEqual({ count: 0 });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_leases").get()).toEqual({ count: 0 });
      expect(sqlite.prepare("SELECT json_extract(metadata, '$.outputPublishedAt') AS output_at FROM cron_runs WHERE job = ? AND status = 'ok'").get(job)).toEqual({ output_at: outputAt });
    },
  );

  it.each([
    { reason: "same_day_snapshot_exists", errorAge: 100, observationAge: 300, state: "finished" },
    { reason: "before_daily_slot", errorAge: 20_000, observationAge: 300, state: "finished" },
    { reason: "same_day_snapshot_exists", errorAge: 20_000, observationAge: -1, state: "finished" },
    { reason: "same_day_snapshot_exists", errorAge: 20_000, observationAge: 300, state: "running" },
  ])("rejects non-authoritative parent readback ($reason/$state/$observationAge/$errorAge)", async ({
    reason, errorAge, observationAge, state,
  }) => {
    const { sqlite, db } = openSqliteFixture();
    const job = "snapshot-psi";
    sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES (?, ?, 100, 'error', ?)")
      .run(job, NOW - errorAge, JSON.stringify({ reason: "precheck-read-failed" }));
    insertSlotExecution(sqlite, state, [
      "malformed-job-entry",
      { job, outcome: "skipped", status: "skipped_neutral", neutral: true, reason, observedAt: NOW - observationAge },
    ]);
    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.crons[job].healthy).toBe(false);
    expect(snapshot.cronErrorCount).toBe(1);
  });

  it("keeps snapshot telemetry unknown when parent admission evidence cannot be read", async () => {
    const snapshot = await loadHealth(
      seedWithOverrides(),
      [{ match: "WITH finished_slots", rows: [], throwError: new Error("parent evidence unavailable") }],
    );
    expect(snapshot.crons["snapshot-psi"].healthy).toBeNull();
    expect(snapshot.crons["snapshot-psi"].telemetryUnknown).toBe(true);
  });

  it.each([
    { order: "readback newer than the error", provenAgeSec: 26_000, errorAgeSec: 49_000, healthy: true },
    { order: "error newer than the readback", provenAgeSec: 49_000, errorAgeSec: 26_000, healthy: false },
  ])("resolves an inherited error against a proven skip beyond ten generic skips: $order", async ({ provenAgeSec, errorAgeSec, healthy }) => {
    const { sqlite, db } = openSqliteFixture();
    const insert = sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count,metadata) VALUES ('snapshot-psi',?,0,?,0,?)");
    insert.run(NOW - errorAgeSec, "error", JSON.stringify({ reason: "stale-slot-reconciled", childDisposition: "not_started" }));
    insert.run(NOW - provenAgeSec, "skipped_neutral", JSON.stringify({ reason: "same_day_snapshot_exists" }));
    for (let index = 0; index < 12; index++) {
      insert.run(NOW - 300 - index * 900, "skipped_neutral", JSON.stringify({ reason: "before_daily_slot" }));
    }
    const snapshot = await loadCronHealth(db, NOW);
    const cron = snapshot.crons["snapshot-psi"];
    expect(cron.healthy).toBe(healthy);
    expect(snapshot.cronErrorCount).toBe(healthy ? 0 : 1);
    expect(cron.runs.slice(10).map((run) => [run.status, run.metadata?.reason])).toEqual(healthy
      ? [["skipped_neutral", "same_day_snapshot_exists"], ["error", "stale-slot-reconciled"]]
      : [["error", "stale-slot-reconciled"]]);
  });

  it.each([
    { status: "ok", ageSec: 12 * 3600, healthy: true },
    { status: "error", ageSec: 12 * 3600, healthy: false },
    { status: "ok", ageSec: 3 * 86400, healthy: false },
  ])("retains latest required evidence beyond ten neutral skips: %s", async ({ status, ageSec, healthy }) => {
    const { sqlite, db } = openSqliteFixture();
    const insert = sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count) VALUES ('fetch-tbill-rate',?,100,?,1)");
    insert.run(NOW - ageSec, status);
    for (let hour = 0; hour < 11; hour++) insert.run(NOW - 30 - hour * 3600, "skipped_neutral");
    const snapshot = await loadCronHealth(db, NOW);
    const cron = snapshot.crons["fetch-tbill-rate"];
    expect(cron.healthy).toBe(healthy);
    expect(cron.runs[0]?.status).toBe("skipped_neutral");
    expect(cron.runs).toHaveLength(11);
    expect(cron.runs.slice(0, 10).every((run) => run.status === "skipped_neutral")).toBe(true);
    expect(cron.runs[10]?.status).toBe(status);
  });

  it("keeps distinct same-second attempts in row order across the display boundary", async () => {
    const { db, sqlite } = openSqliteFixture();
    const job = "sync-stablecoins";
    const insert = sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status) VALUES (?,?,0,?)");
    for (const status of ["ok", "error", ...Array(9).fill("skipped_neutral")]) insert.run(job, NOW, status);
    const { crons } = await loadCronHealth(db, NOW, { jobs: [job] });
    expect(crons[job].runs.slice(9).map(run => run.status)).toEqual(["error", "ok"]);
  });

  it("serves inherited required runs so degradedCronRuns stays attributable to visible evidence", async () => {
    const hiddenDegraded = (job: string, ageSec: number): SeedRun[] => [
      { job, status: "degraded", ageSec },
      ...Array.from({ length: 10 }, (_, index) => ({ job, status: "skipped_neutral" as const, ageSec: 300 + index * 300 })),
    ];
    const rows = seedWithOverrides([
      ...hiddenDegraded("snapshot-psi", 20_000),
      ...hiddenDegraded("snapshot-public-dataset", 20_500),
      { job: "cron-sentinel", status: "degraded", ageSec: 30 },
    ]);
    const snapshot = await loadHealth(rows);
    expect(snapshot.degradedCronRuns).toBe(3);
    for (const job of ["snapshot-psi", "snapshot-public-dataset"]) {
      expect(snapshot.crons[job].runs[0]?.status).toBe("skipped_neutral");
      expect(snapshot.crons[job].runs).toHaveLength(11);
      expect(snapshot.crons[job].runs[10]?.status).toBe("degraded");
    }
    const visibleDegraded = Object.values(snapshot.crons).filter((cron) => {
      if (cron.telemetryUnknown || cron.runs[0] == null) return false;
      if (cron.runs[0].status === "degraded") return true;
      if (cron.runs[0].status !== "skipped_neutral") return false;
      return cron.runs.find((run) => run.status !== "skipped_neutral")?.status === "degraded";
    });
    expect(visibleDegraded).toHaveLength(3);
    expect(snapshot.degradedCronRuns).toBe(visibleDegraded.length);
  });

  function makeDigestInserter(sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"]) {
    const stmt = sqlite.prepare(
      "INSERT INTO cron_runs (job, started_at, duration_ms, status, error, item_count, metadata, schedule_key) VALUES ('daily-digest', ?, 100, ?, ?, 1, ?, ?)",
    );
    return (ageSec: number, status: string, error: string | null, metadata: Record<string, unknown>, scheduleKey: string | null) =>
      stmt.run(NOW - ageSec, status, error, JSON.stringify(metadata), scheduleKey);
  }

  it("filters legacy idle-poll failures before the history limit without hiding a real forced run", async () => {
    const { sqlite, db } = openSqliteFixture();
    const insertRun = makeDigestInserter(sqlite);
    for (let offset = 1; offset <= 11; offset++) {
      insertRun(offset, "error", "scheduled slot abandoned before child job started",
        { reason: "stale-slot-reconciled", childDisposition: "not_started", slotKey: "digestTriggerPoll" }, "digestTriggerPoll");
    }
    insertRun(20, "degraded", null, { forced: true, requestId: "request-a" }, "digestTriggerPoll");
    insertRun(19, "error", "scheduled slot abandoned while daily-digest was running",
      { reason: "stale-slot-reconciled", failureCategory: "platform-abandoned", progressStage: "generation" }, "digestTriggerPoll");
    insertRun(30, "ok", null, { edition: "daily" }, "daily0805Utc");

    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.crons["daily-digest"]?.runs[0]?.status).toBe("error");
    expect(snapshot.crons["daily-digest"]?.runs.map((run) => run.status)).toEqual(["error", "degraded", "ok"]);
    expect(snapshot.crons["daily-digest"]?.healthy).toBe(false);
  });

  it("preserves legacy daily-digest failures without a schedule key", async () => {
    const { sqlite, db } = openSqliteFixture();
    const insertRun = makeDigestInserter(sqlite);
    insertRun(10, "error", "scheduled slot abandoned before child job started",
      { reason: "stale-slot-reconciled", childDisposition: "not_started" }, null);
    insertRun(30, "ok", null, { edition: "daily" }, "daily0805Utc");

    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.crons["daily-digest"]?.runs[0]?.status).toBe("error");
    expect(snapshot.crons["daily-digest"]?.runs.map((run) => run.status)).toEqual(["error", "ok"]);
    expect(snapshot.crons["daily-digest"]?.healthy).toBe(false);
  });
});

describe("loadCronHealth — watch-tier bootstrap guard", () => {
  function seedWithClearedJobs(clearedJobs: string[]): Record<string, unknown>[] {
    return seedWithOverrides().filter(row => !clearedJobs.includes(row.job as string));
  }

  it("does not bootstrap a producer after cron history retention or a failed head read", async () => {
    const { sqlite, db } = openSqliteFixture();
    const job = "yield-coverage-audit";
    sqlite.prepare(`INSERT INTO worker_producer_heads
      (job,schedule_key,producer_path,producer_kind,last_invocation_id,last_invoked_at,last_completed_at,last_outcome,updated_at,last_productive_invocation_id)
      VALUES (?, 'monthlyYieldAudit', 's', 'scheduled-job', 'i', ?, ?, 'ok', ?, 'i')`).run(job, NOW, NOW + 5, NOW);
    sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(job, JSON.stringify({ reportedAt: NOW }), NOW);
    const health = async (days: number) => (await loadCronHealth(db, NOW + days * 86400, { jobs: [job] })).crons[job];
    expect(await health(8)).toMatchObject({ healthy: true, confirmedOutputAt: NOW });
    expect((await health(61)).healthy).toBe(false);
    sqlite.exec("UPDATE worker_producer_heads SET last_outcome='error'");
    expect((await health(8)).healthy).toBe(false);
    const failed = await loadHealth([], [{ match: "FROM worker_producer_heads", rows: [], throwError: Error() }], { jobs: [job] });
    expect(failed.crons[job]).toMatchObject({ healthy: null, telemetryUnknownReason: "cron-producer-history-unavailable" });
  });

  it("does not count a never-ran watch-tier cron as unhealthy", async () => {
    const snapshot = await loadHealth(seedWithClearedJobs(["yield-coverage-audit"]));
    expect(snapshot.watchUnhealthyCrons).toBe(0);
    expect(snapshot.availabilityImpactingUnhealthyCrons).toBe(0);
    expect(snapshot.crons["yield-coverage-audit"]?.bootstrap).toBe(true);
    expect(snapshot.crons["yield-coverage-audit"]?.healthy).toBe(true);
    expect(snapshot.crons["yield-coverage-audit"]?.runs).toEqual([]);
  });

  it("still counts a critical-tier cron with no runs as unhealthy", async () => {
    const snapshot = await loadHealth(seedWithClearedJobs(["sync-stablecoins"]));
    expect(snapshot.availabilityImpactingUnhealthyCrons).toBeGreaterThanOrEqual(1);
    expect(snapshot.crons["sync-stablecoins"]?.healthy).toBe(false);
    expect(snapshot.crons["sync-stablecoins"]?.bootstrap).toBeUndefined();
  });

  it.each([
    { label: "keeps a watch-tier cron in bootstrap through neutral-only admission history", ages: [30], bootstrap: true, healthy: true, watchUnhealthy: 0 },
    { label: "ends watch-tier bootstrap after repeated neutral-only admissions", ages: [30, 900], bootstrap: undefined, healthy: false, watchUnhealthy: 1 },
  ])("$label", async ({ ages, bootstrap, healthy, watchUnhealthy }) => {
    const job = "compute-safety-score-v9";
    const rows = seedWithClearedJobs([job]);
    for (const ageSec of ages) rows.push(makeCronRow({ job, status: "skipped_neutral", ageSec }));
    const snapshot = await loadHealth(rows);
    expect(snapshot.crons[job]?.bootstrap).toBe(bootstrap);
    expect(snapshot.crons[job]?.healthy).toBe(healthy);
    expect(snapshot.watchUnhealthyCrons).toBe(watchUnhealthy);
  });

  it("does not set bootstrap for a watch-tier cron that has required history", async () => {
    const rows = seedWithClearedJobs(["sync-dex-liquidity"]);
    rows.push(makeCronRow({ job: "sync-dex-liquidity", status: "error", ageSec: 30 }));
    const snapshot = await loadHealth(rows);
    expect(snapshot.crons["sync-dex-liquidity"]?.bootstrap).toBeUndefined();
  });
});

describe("loadCronHealth — progress timestamp admission", () => {
  const job = "sync-stablecoins";
  const liveLease = { match: "FROM cron_leases", rows: [{ job, lease_owner: "owner", lease_until: NOW + 300 }] };

  it.each([
    ["future heartbeat", NOW - 30, NOW + 61, "future-timestamp"],
    ["future start", NOW + 61, NOW - 5, "future-timestamp"],
    ["nonfinite heartbeat", NOW - 30, Infinity, "invalid-timestamp"],
    ["malformed heartbeat", NOW - 30, "recent", "invalid-timestamp"],
    ["malformed start", "recent", NOW - 5, "invalid-timestamp"],
    ["nonfinite start", NaN, NOW - 5, "invalid-timestamp"],
    ["missing heartbeat", NOW - 30, null, "missing-timestamp"],
    ["missing start", null, NOW - 5, "missing-timestamp"],
  ])("keeps %s diagnostic without manufacturing availability or hiding a terminal error", async (_label, startedAt, updatedAt, reason) => {
    for (const priorStatus of [null, "error"] as const) {
      const rows = seedWithOverrides().filter((row) => row.job !== job);
      if (priorStatus) rows.push(makeCronRow({ job, status: priorStatus, ageSec: 60 }));
      const snapshot = await loadHealth(rows, [
        liveLease,
        { match: "FROM cron_run_progress", rows: [{ job, started_at: startedAt, updated_at: updatedAt, stage: "recovery", lease_owner: "owner" }] },
      ]);
      expect(snapshot.crons[job].healthy).toBe(false);
      expect(snapshot.crons[job].inFlight).toBeNull();
      expect(snapshot.crons[job].inFlightUnavailable).toMatchObject({ timestampReason: reason, stale: true, stage: "recovery" });
      expect(snapshot.availabilityImpactingCronErrors).toBe(priorStatus ? 1 : 0);
    }
  });

  it("admits the inclusive future-skew allowance for live recovery", async () => {
    const snapshot = await loadHealth(seedWithOverrides([{ job, status: "error", ageSec: 60 }]), [
      liveLease,
      { match: "FROM cron_run_progress", rows: [{ job, started_at: NOW + 60, updated_at: NOW + 60, lease_owner: "owner" }] },
    ]);
    expect(snapshot.crons[job].healthy).toBe(true);
    expect(snapshot.crons[job].inFlight?.stale).toBe(false);
    expect(snapshot.crons[job].inFlightUnavailable).toBeUndefined();
    expect(snapshot.availabilityImpactingCronErrors).toBe(0);
  });

  it.each([
    ["error", NOW + 120, true, false],
    ["ok", NOW, false, true],
  ] as const)("keeps %s terminal evidence independent of the actual heartbeat read clock", async (status, readNow, live, unavailable) => {
    const snapshot = await loadHealth(seedWithOverrides([{ job, status, ageSec: 60 }]), [
      liveLease,
      { match: "FROM cron_run_progress", rows: [{ job, started_at: NOW + 120, updated_at: NOW + 120, lease_owner: "owner" }] },
    ], { readNow });
    expect(snapshot.crons[job].healthy).toBe(true);
    expect(snapshot.crons[job].inFlight != null).toBe(live);
    expect(snapshot.crons[job].inFlightUnavailable != null).toBe(unavailable);
  });
});

describe("loadCronHealth — stale cron artifact readout", () => {
  const progressRow = (patch: Record<string, unknown>) => ({
    job: "sync-yield-data", started_at: NOW - 3_600, updated_at: NOW - 1_800, stage: "evaluation",
    items_done: null, items_total: null, message: null, lease_owner: null, metadata: null, slot_started_at: NOW - 3_600,
    ...patch,
  });

  it("surfaces expired leases and orphaned progress without treating them as in-flight", async () => {
    const snapshot = await loadHealth(seedWithOverrides(), [
      { match: "FROM cron_leases", rows: [{ job: "sync-yield-data", lease_owner: "yield-owner-a", lease_until: NOW - 60 }] },
      { match: "FROM cron_run_progress", rows: [progressRow({ items_done: 10, items_total: 20, message: "Evaluating", lease_owner: "yield-owner-a" })] },
    ]);
    expect(snapshot.expiredCronLeases).toBe(1);
    expect(snapshot.orphanedCronProgressRows).toBe(1);
    expect(snapshot.staleCronArtifacts).toBe(2);
    expect(snapshot.crons["sync-yield-data"]?.inFlight).toBeNull();
    expect(snapshot.crons["sync-yield-data"]?.staleArtifacts).toEqual([
      expect.objectContaining({ kind: "orphaned-progress", leaseOwner: "yield-owner-a", progressStage: "evaluation", slotStartedAt: NOW - 3_600 }),
      expect.objectContaining({ kind: "expired-lease", leaseOwner: "yield-owner-a", leaseUntil: NOW - 60 }),
    ]);
  });

  it("treats progress without a lease owner as orphaned when lease reads succeed", async () => {
    const snapshot = await loadHealth(seedWithOverrides(), [
      { match: "FROM cron_run_progress", rows: [progressRow({ updated_at: NOW - 120, stage: "started" })] },
    ]);
    expect(snapshot.orphanedCronProgressRows).toBe(1);
    expect(snapshot.staleCronArtifacts).toBe(1);
    expect(snapshot.crons["sync-yield-data"]?.inFlight).toBeNull();
    expect(snapshot.crons["sync-yield-data"]?.staleArtifacts).toEqual([
      expect.objectContaining({ kind: "orphaned-progress", job: "sync-yield-data", progressStage: "started", slotStartedAt: NOW - 3_600 }),
    ]);
  });
});

describe("loadCronHealth — running scheduled slot telemetry & event markers", () => {
  it("executes full-population scheduled slot counts against SQLite beyond the detail cap", async () => {
    let runningSlotSql = "";
    const { sqlite, db } = openSqliteFixture({
      onAll: (sql) => { if (sql.includes("WHERE state = 'running'")) runningSlotSql = sql; },
    });
    const insert = sqlite.prepare(
      "INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner, started_at, updated_at) VALUES (?, ?, 'running', ?, ?, ?)",
    );
    for (let index = 0; index < 30; index++) {
      const ageSec = index < 27 ? 2_400 - index * 60 : (index - 27) * 60;
      insert.run(`slot-${index}`, NOW - 3_000, `slot-owner-${index}`, NOW - 3_000, NOW - ageSec);
    }

    const snapshot = await loadCronHealth(db, NOW);
    expect(snapshot.scheduledSlots).toEqual({
      runningSlots: 30, staleCandidateSlots: 27, oldestRunningAgeSec: 2_400, oldestStaleAgeSec: 2_400, queryFailed: false,
    });
    expect(runningSlotSql).not.toBe("");
    const details = await db.prepare(runningSlotSql).bind(NOW - 600).all<{ slot_key: string }>();
    expect(details.results).toHaveLength(25);
    expect(details.results.map((row) => row.slot_key)).toEqual(Array.from({ length: 25 }, (_, index) => `slot-${index}`));
  });

  it("surfaces the latest scheduled-slot abandonment marker on child crons", async () => {
    const event = {
      event: "cron_event", job: "hourlyYieldSync", eventType: "scheduled-slot-abandoned", severity: "error",
      message: "Scheduled slot hourlyYieldSync stopped heartbeating and was reconciled as abandoned.",
      metadata: {
        slotKey: "hourlyYieldSync", slotStartedAt: NOW - 3600, slotOwner: "slot-owner-a",
        staleSlotReconciliation: { abandonedJobs: [{ job: "sync-yield-data", progressStage: "evaluation", leaseOwner: "yield-owner-a" }] },
      },
      recordedAt: NOW - 60,
    };
    const snapshot = await loadHealth(seedWithOverrides(), [{
      match: "FROM cache",
      rows: [{ key: "cron:event:hourlyyieldsync:scheduled-slot-abandoned", value: JSON.stringify(event), updated_at: NOW - 60 }],
    }]);
    expect(snapshot.crons["sync-yield-data"]?.latestEvent).toMatchObject({
      eventType: "scheduled-slot-abandoned", severity: "error", metadata: { slotKey: "hourlyYieldSync", slotOwner: "slot-owner-a" },
    });
    expect(snapshot.crons["sync-stablecoins"]?.latestEvent).toBeUndefined();
    expect(snapshot.scheduledSlotEventMarkerQueryFailed).toBe(false);
  });

  it.each([
    { label: "running-slot failures distinctly from event-marker failures", failRunning: true, failEvents: false },
    { label: "event-marker failures distinctly from running-slot failures", failRunning: false, failEvents: true },
    { label: "both scheduled-slot query failure paths when both reads fail", failRunning: true, failEvents: true },
  ])("surfaces $label", async ({ failRunning, failEvents }) => {
    const extra: Parameters<typeof mockD1>[0] = [];
    if (failEvents) extra.push({ match: "FROM cache", rows: [], throwError: new Error("cache unavailable") });
    if (failRunning) extra.push({ match: "WHERE state = 'running'", rows: [], throwError: new Error("cron_slot_executions unavailable") });
    const snapshot = await loadHealth(seedWithOverrides(), extra);
    expect(snapshot.scheduledSlots).toEqual({ ...EMPTY_SLOTS, queryFailed: failRunning });
    expect(snapshot.scheduledSlotEventMarkerQueryFailed).toBe(failEvents);
  });
});

describe("corroboration event visibility and chronology", () => {
  const corroboration = { event: "cron_event", job: "sync-stablecoins", eventType: "price-corroboration",
    severity: "warning", message: "Corroboration response", recordedAt: NOW - 60,
    metadata: { slotStartedAt: NOW - 120, workerVersion: "worker-v1", providerDiagnostics: [{ source: "dexscreener-exact", status: 429 }] } };
  const snapshot = (events: Array<{ key: string; event: unknown }>) =>
    loadHealth(seedWithOverrides(), [{
      match: "FROM cache", rows: events.map(({ key, event }) => ({ key, value: JSON.stringify(event), updated_at: NOW })),
    }]);
  const key = "cron:event:sync-stablecoins:price-corroboration";
  it("exposes bounded diagnostics only on the owning stablecoin job", async () => {
    const result = await snapshot([{ key, event: corroboration }]);
    expect(result.crons["sync-stablecoins"].latestEvent).toEqual(corroboration);
    expect(result.crons["sync-fx-rates"].latestEvent).toBeUndefined();
    expect(result.crons["snapshot-supply"].latestEvent).toBeUndefined();
  });
  it.each([-30, -60])("preserves newer or equally timed critical slot errors (%s)", async (offset) => {
    const abandoned = { ...corroboration, job: "quarterHourly", eventType: "scheduled-slot-abandoned",
      severity: "error", recordedAt: NOW + offset };
    for (const reversed of [false, true]) {
      const events = [{ key, event: corroboration }, { key: "cron:event:quarterhourly:scheduled-slot-abandoned", event: abandoned }];
      const result = await snapshot(reversed ? events.reverse() : events);
      expect(result.crons["sync-stablecoins"].latestEvent).toEqual(abandoned);
      expect(result.crons["sync-fx-rates"].latestEvent).toEqual(abandoned);
    }
  });
  it.each([{ ...corroboration, job: "sync-yield-data" }, { ...corroboration, eventType: "other" }, { broken: true }])("ignores mismatched or malformed event records", async (event) => {
    const result = await snapshot([{ key, event }]);
    expect(result.crons["sync-stablecoins"].latestEvent).toBeUndefined();
  });
});

describe("loadCronHealth per-job detail scoping", () => {
  it("skips global slot-table scans and narrows slot-event keys for single-job detail reads (6→4 queries)", async () => {
    const queries: Array<{ sql: string; binds: unknown[] }> = [];
    const { db, sqlite } = openSqliteFixture();
    // Seed a live running slot to verify scoped queries report null/unevaluated
    // global counts rather than fabricating runningSlots: 0.
    sqlite.prepare(
      "INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, result_status, execution_owner, started_at, finished_at, updated_at) VALUES (?, ?, 'running', NULL, 'owner', ?, NULL, ?)",
    ).run("sixHourlyBlacklist", NOW - 30, NOW - 30, NOW - 10);
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = originalPrepare(sql);
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...binds: unknown[]) => {
        queries.push({ sql, binds });
        return originalBind(...binds);
      };
      return stmt;
    });

    try {
      const scoped = await loadCronHealth(db, NOW, { jobs: ["sync-blacklist"] });
      expect(Object.keys(scoped.crons)).toEqual(["sync-blacklist"]);
      expect(scoped.scheduledSlots).toEqual({
        runningSlots: null,
        staleCandidateSlots: null,
        oldestRunningAgeSec: null,
        oldestStaleAgeSec: null,
        queryFailed: false,
        evaluated: false,
      });
      expect(scoped.scheduledDeliveryLag).toEqual({
        startedSlots: null,
        lateSlots: null,
        maxLagSec: null,
        queryFailed: false,
      });
      // Skips both cron_slot_executions scans (running slots + delivery lag).
      expect(queries.some((q) => q.sql.includes("FROM cron_slot_executions"))).toBe(false);
      const cacheEventQuery = queries.find((q) => q.sql.includes("FROM cache") && q.sql.includes("WHERE key IN"));
      expect(cacheEventQuery).toBeDefined();
      expect(cacheEventQuery!.binds.length).toBeGreaterThanOrEqual(1);
      expect(cacheEventQuery!.binds.length).toBeLessThanOrEqual(5);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
