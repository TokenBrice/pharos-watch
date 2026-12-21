import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  __resetCronFailureCountsForTests,
  logCronEvent,
  logCronRun,
  recordCronFailure,
  CronTerminalAccountingError,
  type CronResult,
} from "../cron-logger";
import { DEFAULT_CRON_METADATA_BUDGET_BYTES } from "../cron-metadata-persistence";
import {
  CRON_PROGRESS_LONG_RUN_AFTER_MS,
  CRON_PROGRESS_LONG_RUN_COALESCE_MS,
  PROGRESS_TELEMETRY_SKIP_JOBS,
} from "../cron-timeouts";
import { resolveScheduledSlotPolicy } from "../scheduled-slot-policy";
import { CRON_IN_FLIGHT_STALE_FLOOR_SEC } from "../status/cron-health";
import { CRON_SCHEDULE_DEFINITIONS } from "@shared/lib/cron-jobs";
import { makeCaptureDb, type DbCall } from "./cron-progress.test-support";
import { reportDigestCircuitOpen, reportDigestMissingApiKey } from "../../cron/digest/platform";
import { createScheduledRuntimeContext } from "../../handlers/scheduled/context";
import { CRON_ABANDONED_JOB_GRACE_MS, CronJobAbandonedError } from "../cron-lease-primitives";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { buildResourcePressure } from "../cron-resource-pressure";

const PROGRESS_SKIP_TEST_JOBS = [...Object.keys(PROGRESS_TELEMETRY_SKIP_JOBS), "prune-future", "future-watchdog"];

describe("cron progress cleanup", () => {
  const fixtures = createLatestSchemaFixtureTracker();

  afterEach(() => {
    fixtures.closeAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clears the owner that reached D1 when a later owner update is coalesced", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-17T12:00:00Z"));
    const { sqlite, db } = fixtures.open();

    await logCronRun(db, "test-job", async (_signal, reportProgress) => {
      await reportProgress({ stage: "syncing", leaseOwner: "owner-a", itemsDone: 1 });
      await reportProgress({ stage: "syncing", leaseOwner: "owner-b", itemsDone: 2 });

      expect(sqlite.prepare("SELECT lease_owner FROM cron_run_progress").all()).toEqual([
        { lease_owner: "owner-a" },
      ]);
      return { itemCount: 2 };
    });

    expect(sqlite.prepare("SELECT * FROM cron_run_progress").all()).toEqual([]);
  });

  it("enforces the job byte budget on persisted terminals without copying diagnostics into history", async () => {
    const { sqlite, db } = fixtures.open();
    await logCronRun(db, "test-budget", async () => ({
      status: "degraded", itemCount: 0,
      metadata: JSON.stringify({ reason: "source-incomplete", outputPublishedAt: null,
        quality: { reasons: ["source-incomplete"] }, mxLedgerV: 1, mxLedger0: "ledger",
        providerDiagnostics: Array.from({ length: 5_000 }, () => ({ payload: "x".repeat(50) })) }),
    }), { producer: { scheduleKey: "quarterHourly", producerPath: "quarterHourly",
      producerKind: "scheduled-job", invocationId: "budget-test" } });
    const run = sqlite.prepare("SELECT metadata FROM cron_runs WHERE job = 'test-budget'").get() as { metadata: string };
    expect(new TextEncoder().encode(run.metadata).length).toBeLessThanOrEqual(DEFAULT_CRON_METADATA_BUDGET_BYTES);
    expect(JSON.parse(run.metadata)).toMatchObject({ reason: "source-incomplete", outputPublishedAt: null,
      quality: { reasons: ["source-incomplete"] }, providerDiagnostics: { count: 5_000 } });
    const history = sqlite.prepare("SELECT metadata_json FROM worker_producer_history WHERE job = 'test-budget'").get() as { metadata_json: string };
    expect(JSON.parse(history.metadata_json)).toEqual({ mxLedgerV: 1, mxLedger0: "ledger" });
  });

  it.each(["ok", "degraded", "error"] as const)("persists a %s terminal when consumer evidence exceeds its metadata budget", async (status) => {
    const { sqlite, db } = fixtures.open();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stale = Array.from({ length: 1_000 }, () => ({ generationId: "generation-a" }));
    await logCronRun(db, "test-over-budget", async () => ({
      status, itemCount: 0,
      metadata: JSON.stringify({ reason: "source-incomplete", outputPublishedAt: null, stale }),
    }));
    const runs = sqlite.prepare("SELECT status, metadata FROM cron_runs WHERE job = 'test-over-budget'").all() as Array<{
      status: string; metadata: string;
    }>;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe(status);
    expect(JSON.parse(runs[0].metadata)).toMatchObject({
      reason: "source-incomplete", outputPublishedAt: null, stale,
      persistenceCompaction: { overBudget: true, budgetBytes: DEFAULT_CRON_METADATA_BUDGET_BYTES },
    });
    expect(new TextEncoder().encode(runs[0].metadata).length).toBeGreaterThan(DEFAULT_CRON_METADATA_BUDGET_BYTES);
  });

  it("redacts signed URLs from thrown and resolved cron errors before persistence", async () => {
    const { sqlite, db } = fixtures.open();
    const signedUrl = "https://provider.example/data?token=super-secret";

    await expect(logCronRun(db, "thrown-error", async () => {
      throw new Error(`request failed for ${signedUrl}`);
    })).rejects.toThrow(signedUrl);

    await logCronRun(db, "resolved-error", async () => ({
      status: "error",
      error: `upstream rejected ${signedUrl}`,
    }));

    expect(
      sqlite.prepare("SELECT job, status, item_count, error FROM cron_runs ORDER BY job").all(),
    ).toEqual([
      { job: "resolved-error", status: "error", item_count: null, error: "upstream rejected [url]" },
      { job: "thrown-error", status: "error", item_count: null, error: "request failed for [url]" },
    ]);
  });
});

describe("degraded reason projection", () => {
  const fixtures = createLatestSchemaFixtureTracker();

  afterEach(() => {
    fixtures.closeAll();
    vi.restoreAllMocks();
  });

  // LV01's operator aggregate: every non-ok row must resolve to a reason.
  const NON_OK_REASONS = `SELECT job, status,
       COALESCE(degraded_reason, error, json_extract(metadata, '$.reason'), '(no-reason)') AS reason
     FROM cron_runs WHERE status <> 'ok' ORDER BY job`;

  it("projects a producer reason, a nested fallback and a terminal throw into degraded_reason", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sqlite, db } = fixtures.open();

    await logCronRun(db, "named-reason", async () => ({
      status: "degraded",
      metadata: JSON.stringify({ reason: "snapshot_write_failed" }),
    }));
    await logCronRun(db, "yield-style", async () => ({
      status: "degraded",
      metadata: JSON.stringify({ reason: "yield-publication-not-applied" }),
    }));
    await logCronRun(db, "silent-degrade", async () => ({ status: "degraded" }));
    await logCronRun(db, "neutral-skip", async () => ({ status: "skipped_neutral" }));
    await expect(logCronRun(db, "thrown", async () => {
      throw new TypeError("boom");
    })).rejects.toThrow("boom");

    expect(sqlite.prepare(NON_OK_REASONS).all()).toEqual([
      { job: "named-reason", status: "degraded", reason: "snapshot_write_failed" },
      { job: "neutral-skip", status: "skipped_neutral", reason: "skipped_neutral" },
      { job: "silent-degrade", status: "degraded", reason: "unspecified-degraded" },
      { job: "thrown", status: "error", reason: "TypeError" },
      { job: "yield-style", status: "degraded", reason: "yield-publication-not-applied" },
    ]);
    expect(console.warn).toHaveBeenCalledWith("[cron:silent-degrade] degraded result carries no metadata.reason");
  });

  it.each(["daily digest", "weekly recap"] as const)("persists reasoned %s generation terminals without publication", async (edition) => {
    const { sqlite, db } = fixtures.open();
    await logCronRun(db, "circuit", () => reportDigestCircuitOpen(undefined, edition));
    await logCronRun(db, "missing-key", () => reportDigestMissingApiKey(undefined, edition));
    expect(sqlite.prepare(`SELECT job, status, item_count, degraded_reason,
      json_extract(metadata, '$.outputPublishedAt') AS outputPublishedAt
      FROM cron_runs ORDER BY job`).all()).toEqual([
      { job: "circuit", status: "degraded", item_count: 0, degraded_reason: "anthropic-circuit-open", outputPublishedAt: null },
      { job: "missing-key", status: "skipped_neutral", item_count: 0, degraded_reason: "missing-api-key", outputPublishedAt: null },
    ]);
  });

  it("leaves an ok run with quality metadata unreasoned", async () => {
    const { sqlite, db } = fixtures.open();

    await logCronRun(db, "restored-only", async () => ({
      itemCount: 3,
      metadata: JSON.stringify({ quality: { degraded: true, reasons: ["yield-supplemental:family-degraded:pendle"] } }),
    }));

    expect(sqlite.prepare("SELECT status, degraded_reason, json_extract(metadata, '$.outputPublishedAt') AS outputPublishedAt FROM cron_runs").all()).toEqual([
      { status: "ok", degraded_reason: null, outputPublishedAt: expect.any(Number) },
    ]);
    expect(sqlite.prepare(NON_OK_REASONS).all()).toEqual([]);
  });
});

describe("cron progress telemetry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces same-stage updates within ten seconds but always writes a stage change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-03T10:00:00Z"));
    const calls: DbCall[] = [];
    const db = makeCaptureDb(calls);

    await logCronRun(db, "sync-stablecoins", async (_signal, reportProgress) => {
      await reportProgress({ stage: "scan", itemsDone: 1 });
      vi.advanceTimersByTime(3_000);
      await reportProgress({ stage: "scan", itemsDone: 2 });
      await reportProgress({ stage: "publish", itemsDone: 2 });
      return { itemCount: 2 };
    });

    const progressCalls = calls.filter(({ sql }) => sql.includes("INSERT INTO cron_run_progress"));
    expect(progressCalls).toHaveLength(2);
    expect(progressCalls.map(({ args }) => args[4])).toEqual(["scan", "publish"]);
  });

  it("coalesces same-stage updates for thirty seconds once a run passes its first minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-03T10:00:00Z"));
    const calls: DbCall[] = [];
    const db = makeCaptureDb(calls);

    await logCronRun(db, "sync-stablecoins", async (_signal, reportProgress) => {
      await reportProgress({ stage: "scan", itemsDone: 1 });
      vi.advanceTimersByTime(CRON_PROGRESS_LONG_RUN_AFTER_MS);
      await reportProgress({ stage: "scan", itemsDone: 2 });
      vi.advanceTimersByTime(CRON_PROGRESS_LONG_RUN_COALESCE_MS - 1);
      await reportProgress({ stage: "scan", itemsDone: 3 });
      vi.advanceTimersByTime(1);
      await reportProgress({ stage: "scan", itemsDone: 4 });
      await reportProgress({ stage: "publish", itemsDone: 4 });
      return { itemCount: 4 };
    });

    const progressCalls = calls.filter(({ sql }) => sql.includes("INSERT INTO cron_run_progress"));
    expect(progressCalls.map(({ args }) => [args[4], args[5]])).toEqual([
      ["scan", 1], ["scan", 2], ["scan", 4], ["publish", 4],
    ]);
  });

  it("keeps liveness and stale-slot thresholds at least 5x the long-run coalesce interval", () => {
    const coalesceSec = CRON_PROGRESS_LONG_RUN_COALESCE_MS / 1000;
    // Status marks leased progress stale only after this floor: keep >= 5x margin.
    expect(CRON_IN_FLIGHT_STALE_FLOOR_SEC).toBeGreaterThanOrEqual(5 * coalesceSec);
    for (const slotKey of Object.keys(CRON_SCHEDULE_DEFINITIONS)) {
      const policy = resolveScheduledSlotPolicy(slotKey);
      expect(policy.childSilenceSec).toBeGreaterThanOrEqual(5 * coalesceSec);
      expect(policy.slotSilenceSec).toBeGreaterThanOrEqual(5 * coalesceSec);
    }
  });

  it.each(PROGRESS_SKIP_TEST_JOBS)(
    "does not write progress rows for short-job telemetry skip %s",
    async (job) => {
      const calls: DbCall[] = [];
      const db = makeCaptureDb(calls);

      await logCronRun(db, job, async (_signal, reportProgress) => {
        await reportProgress({ stage: "started" });
        return { itemCount: 1 };
      });

      expect(calls.filter(({ sql }) => sql.includes("INSERT INTO cron_run_progress"))).toHaveLength(0);
    },
  );
});

describe("recordCronFailure", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetCronFailureCountsForTests();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("redacts nested credential metadata before writing cron logs", () => {
    recordCronFailure("sync-live-reserves", new Error("provider failed"), {
      metadata: {
        provider: {
          url: "https://example.com/rpc?apiKey=url-secret",
          error: new Error("Authorization=header-secret Bearer bearer-secret"),
        },
        token: "token=metadata-secret",
      },
    });

    const [, payload] = errorSpy.mock.calls[0] as [string, string];
    expect(payload).not.toContain("url-secret");
    expect(payload).not.toContain("header-secret");
    expect(payload).not.toContain("bearer-secret");
    expect(payload).not.toContain("metadata-secret");
    expect(payload).toContain("[redacted]");
  });

  it("persists non-terminal cron events as latest-event cache records", async () => {
    const db = mockD1();

    const record = await logCronEvent(db, {
      job: "sync-fx-rates",
      eventType: "openexchange-rates-fetch-failed",
      severity: "warning",
      message: "Open Exchange Rates realtime fetch failed.",
      metadata: {
        error: "x".repeat(700),
        attempts: [1, 2, 3],
      },
    });

    expect(record).toMatchObject({
      event: "cron_event",
      job: "sync-fx-rates",
      eventType: "openexchange-rates-fetch-failed",
      severity: "warning",
    });
    expect(warnSpy).toHaveBeenCalled();

    const insert = db.getHistory().find((entry) => entry.sql.includes("INSERT INTO cache"));
    expect(insert?.binds[0]).toBe("cron:event:sync-fx-rates:openexchange-rates-fetch-failed");
    const payload = JSON.parse(String(insert?.binds[1]));
    expect(payload.metadata.error.length).toBeLessThanOrEqual(503);
    expect(payload.metadata.attempts).toEqual([1, 2, 3]);
  });

  it("does not throw when durable cron event persistence fails", async () => {
    const db = mockD1([
      { match: "INSERT INTO cache", rows: [], throwError: new Error("D1 unavailable") },
    ]);

    await expect(
      logCronEvent(db, {
        job: "sync-dex-liquidity",
        eventType: "fallback-budget-exhausted",
        message: "Fallback budget exhausted.",
      }),
    ).resolves.toMatchObject({ job: "sync-dex-liquidity" });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist fallback-budget-exhausted"),
    );
  });
});

describe("logCronRun", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => {
    fixtures.closeAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const db = mockD1([
    { match: "cron_runs", rows: [] },
  ]);

  it.each(["default", "scheduled-default", "unproven", "no-write", "error", "committed", "scheduled"])("retains only opted-in committed abort evidence (%s)", async (mode) => {
    const { db, sqlite } = fixtures.open(); const ac = new AbortController(); const stop = new Error("cancelled");
    const fn = async (): Promise<CronResult> => {
      ac.abort(stop);
      return { itemCount: 1, status: mode === "error" ? "error" : "ok",
        abortResultPolicy: mode.endsWith("default") ? undefined : "preserve-committed-publication",
        metadata: JSON.stringify({ cacheWriteSucceeded: mode !== "no-write" }),
        productivity: { productive: true, publications: mode === "unproven" ? [] : [
          { surface: "stablecoins", generationId: "stablecoins:1234", publishedAt: 1234 }] } };
    };
    const runtime = createScheduledRuntimeContext({ DB: db } as Parameters<typeof createScheduledRuntimeContext>[0], {} as ExecutionContext,
      { cron: "0 * * * *", scheduleKey: "quarterHourly", scheduledTimeMs: Date.now(), slotStartedAt: 1234, parentSignal: ac.signal });
    const pending = mode.startsWith("scheduled") ? runtime.runLeasedCron("sync-stablecoins", fn)
      : logCronRun(db, "sync-stablecoins", fn, { abortSignal: ac.signal,
        producer: { scheduleKey: "quarterHourly", producerPath: "quarterHourly", producerKind: "scheduled-job", invocationId: mode } });
    const retained = mode === "committed" || mode === "scheduled";
    if (retained) await expect(pending).resolves.toMatchObject({ status: "degraded", itemCount: 1 });
    else await expect(pending).rejects.toBe(stop);
    expect(sqlite.prepare("SELECT status, productive, publication_count, degraded_reason FROM cron_runs").get()).toMatchObject({
      status: retained ? "degraded" : "error", productive: Number(retained), publication_count: Number(retained),
      degraded_reason: retained ? "aborted-after-publication" : "Error" });
    expect(sqlite.prepare("SELECT last_outcome, last_publication_at FROM worker_producer_heads").get()).toEqual({
      last_outcome: retained ? "degraded" : "error", last_publication_at: retained ? 1234 : null });
    expect(sqlite.prepare("SELECT COUNT(*) AS leases, (SELECT generation_id FROM surface_publication_generations) AS generation FROM cron_leases").get())
      .toEqual({ leases: 0, generation: retained ? "stablecoins:1234" : null });
  });

  it.each([-1, 0, 1])("selects result evidence only when equally recent or newer (%s)", async (offset) => {
    const { sqlite, db } = fixtures.open();
    const progress = buildResourcePressure({ phase: "decode", observedAt: 100, intakeBytes: 4 });
    const terminal = buildResourcePressure({ phase: "publish", observedAt: 100 + offset, intakeBytes: 8 });
    await logCronRun(db, "test-job", async (_signal, report) => {
      await report({ stage: "decode", metadata: { resourcePressure: progress } });
      return { metadata: JSON.stringify({ resourcePressure: terminal }) };
    });
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toEqual(offset < 0 ? progress : terminal);
  });

  it("retains valid progress evidence when later progress or terminal evidence is invalid", async () => {
    const { sqlite, db } = fixtures.open();
    const pressure = buildResourcePressure({ phase: "decode", observedAt: 100, intakeBytes: 4 });
    const invalid = { ...pressure, observedAt: -1 };
    await logCronRun(db, "test-job", async (_signal, report) => {
      await report({ stage: "decode", metadata: { resourcePressure: pressure } });
      await report({ stage: "publish", metadata: { resourcePressure: invalid } });
      return { metadata: JSON.stringify({ resourcePressure: invalid }) };
    });
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toEqual(pressure);
  });

  it("retains coalesced evidence on throw without refreshing its observation clock", async () => {
    const { sqlite, db } = fixtures.open();
    const first = buildResourcePressure({ phase: "intake", observedAt: 100, intakeBytes: 2 });
    const latest = buildResourcePressure({ phase: "decode", observedAt: 101, intakeBytes: 4 });
    await expect(logCronRun(db, "test-job", async (_signal, report) => {
      await report({ stage: "work", metadata: { resourcePressure: first } });
      await report({ stage: "work", metadata: { resourcePressure: latest } });
      throw new Error("decode failed");
    })).rejects.toThrow("decode failed");
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toEqual(latest);
  });

  it("keeps suppressed progress evidence at terminal and compacts durable progress", async () => {
    const { sqlite, db } = fixtures.open();
    const pressure = buildResourcePressure({ phase: "intake", observedAt: 100, intakeBytes: 0 });
    await logCronRun(db, "test-job", async (_signal, report) => {
      await report({ stage: "work", metadata: { resourcePressure: pressure, bulk: "x".repeat(100_000) } });
      const progress = sqlite.prepare("SELECT metadata FROM cron_run_progress").get() as { metadata: string };
      expect(JSON.parse(progress.metadata).resourcePressure).toEqual(pressure);
      expect(progress.metadata.length).toBeLessThan(65_536);
      return {};
    });
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toEqual(pressure);
  });

  it("does not infer heap or platform failure for uninstrumented errors", async () => {
    const { sqlite, db } = fixtures.open();
    await expect(logCronRun(db, "test-job", async () => { throw new Error("memory"); })).rejects.toThrow("memory");
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toMatchObject({
      intakeBytes: null, cacheBytes: null, guard: "not-measured", heapUsedBytes: null, platformOutcome: null,
    });
  });

  it("retains valid resource evidence when this job suppresses progress writes", async () => {
    const { sqlite, db } = fixtures.open();
    const pressure = buildResourcePressure({ phase: "read", observedAt: 100, intakeBytes: 5 });
    await logCronRun(db, "future-watchdog", async (_signal, report) => {
      await report({ stage: "read", metadata: { resourcePressure: pressure } });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
      return {};
    });
    const row = sqlite.prepare("SELECT metadata FROM cron_runs").get() as { metadata: string };
    expect(JSON.parse(row.metadata).resourcePressure).toEqual(pressure);
  });

  it("clears timeout on successful completion (signal not aborted)", async () => {
    vi.useFakeTimers();
    let signalRef: AbortSignal | undefined;
    await logCronRun(db, "test-job", async (signal) => {
      signalRef = signal;
      return { itemCount: 42 };
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + CRON_ABANDONED_JOB_GRACE_MS + 500);
    expect(signalRef!.aborted).toBe(false);
  });

  it("persists the producing generation clock rather than the successful attempt clock", async () => {
    const { sqlite, db } = fixtures.open();
    await logCronRun(db, "test-job", async () => ({
      itemCount: 10,
      productivity: { productive: true, publications: [
        { surface: "stablecoins", generationId: "stablecoins:1234", publishedAt: 1234 },
      ] },
    }));
    expect(sqlite.prepare("SELECT json_extract(metadata, '$.outputPublishedAt') AS published_at FROM cron_runs").get())
      .toEqual({ published_at: 1234 });
  });

  it.each(["skipped_locked", "skipped_neutral"] as const)("cannot count retained rows as publication on %s", async (status) => {
    const { sqlite, db: dbWithCapture } = fixtures.open();
    await logCronRun(dbWithCapture, "test-job", async () => ({
      status,
      itemCount: 100,
      metadata: JSON.stringify({ reason: status }),
    }));
    expect(sqlite.prepare(
      "SELECT status, degraded_reason, json_type(metadata, '$.outputPublishedAt') AS clock_type FROM cron_runs",
    ).get()).toEqual({ status, degraded_reason: status, clock_type: "null" });
  });

  it("writes and clears cron_run_progress when the job reports progress", async () => {
    const { sqlite, db: dbWithProgressCapture } = fixtures.open();

    await logCronRun(dbWithProgressCapture, "test-job", async (_signal, reportProgress) => {
      await reportProgress({
        stage: "scan",
        itemsDone: 1,
        itemsTotal: 3,
        message: "Scanning config 1/3",
      });
      expect(sqlite.prepare("SELECT stage, items_done, items_total FROM cron_run_progress").all())
        .toEqual([{ stage: "scan", items_done: 1, items_total: 3 }]);
      return { itemCount: 1 };
    });

    expect(sqlite.prepare("SELECT * FROM cron_run_progress").all()).toEqual([]);
    expect(sqlite.prepare("SELECT item_count FROM cron_runs").all()).toEqual([{ item_count: 1 }]);
  });

  it("keeps active leased progress across an overlapping invocation", async () => {
    const { sqlite, db: sqliteDb } = createLatestSchemaSqlite();
    const nowSec = Math.floor(Date.now() / 1000);
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    const activeProgress = {
      job: "dispatch-telegram-alerts",
      started_at: nowSec,
      slot_started_at: nowSec - 300,
      updated_at: nowSec - 1,
      stage: "source-loading",
      lease_owner: "active-owner",
    };
    try {
      sqlite
        .prepare(
          `INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(activeProgress.job, activeProgress.lease_owner, nowSec + 300, nowSec, nowSec);
      sqlite
        .prepare(
          `INSERT INTO cron_run_progress
             (job, started_at, slot_started_at, updated_at, stage, lease_owner)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          activeProgress.job,
          activeProgress.started_at,
          activeProgress.slot_started_at,
          activeProgress.updated_at,
          activeProgress.stage,
          activeProgress.lease_owner,
        );

      await logCronRun(
        sqliteDb,
        activeProgress.job,
        async (_signal, reportProgress) => {
          await reportProgress({
            stage: "skipped-locked",
            leaseOwner: "contending-owner",
          });
          return { status: "skipped_locked" };
        },
        { slotStartedAt: activeProgress.slot_started_at },
      );

      expect(
        sqlite
          .prepare(
            `SELECT job, started_at, slot_started_at, updated_at, stage, lease_owner
               FROM cron_run_progress
              WHERE job = ?`,
          )
          .get(activeProgress.job),
      ).toEqual(activeProgress);

      await logCronRun(
        sqliteDb,
        activeProgress.job,
        async (_signal, reportProgress) => {
          await reportProgress({
            stage: "completed",
            leaseOwner: activeProgress.lease_owner,
          });
          return { itemCount: 1 };
        },
        { slotStartedAt: activeProgress.slot_started_at },
      );

      expect(
        sqlite
          .prepare("SELECT job FROM cron_run_progress WHERE job = ?")
          .get(activeProgress.job),
      ).toBeUndefined();
    } finally {
      dateNowSpy.mockRestore();
      sqlite.close();
    }
  });

  it("persists slot_started_at into cron_runs and cron_run_progress when provided", async () => {
    const { sqlite, db: dbWithSlotCapture } = fixtures.open();

    await logCronRun(
      dbWithSlotCapture,
      "test-job",
      async (_signal, reportProgress) => {
        await reportProgress({ stage: "started" });
        expect(sqlite.prepare("SELECT slot_started_at FROM cron_run_progress").all())
          .toEqual([{ slot_started_at: 1_772_495_700 }]);
        return { itemCount: 1 };
      },
      { slotStartedAt: 1_772_495_700 },
    );

    expect(sqlite.prepare("SELECT slot_started_at FROM cron_runs").all())
      .toEqual([{ slot_started_at: 1_772_495_700 }]);
  });

  it.each([[true], [false]])(
    "retains a completed publication when the final scheduled-child owner rewrite fails (awaited report: %s)",
    async (awaitCompletedReport) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let ownerWrites = 0;
      const { sqlite, db } = createLatestSchemaSqlite({
        onRun: (sql) => {
          if (!/UPDATE\s+scheduled_child_attempts\s+SET\s+lease_owner/.test(sql)) return;
          ownerWrites += 1;
          // The lease-acquired report already persisted this owner, so the final
          // rewrite is diagnostic only; its D1 failure must not relabel the run.
          if (ownerWrites === 3) throw new Error("D1_ERROR: disk I/O error");
        },
      });
      const identity = {
        scheduleKey: "halfHourlyChartsOffset", slotStartedAt: 1000, job: "sync-dex-liquidity",
        producerPath: "halfHourlyChartsOffset", producerKind: "scheduled-job" as const, invocationId: "producer",
        attemptNo: 1, workerVersion: "worker",
        executionFence: { scheduleKey: "halfHourlyChartsOffset", slotStartedAt: 1000, invocationId: "execution",
          owner: "owner", generation: 1, workerRole: "public" as const },
      };
      sqlite.prepare(`INSERT INTO cron_slot_executions (slot_key,slot_started_at,state,execution_owner,
        execution_generation,invocation_id,worker_version,started_at,updated_at,child_marker_version)
        VALUES ('halfHourlyChartsOffset',1000,'running','owner',1,'execution','worker',1000,1000,1)`).run();

      const result = await logCronRun(db, identity.job, async (_signal, report) => {
        await report({ stage: "started", leaseOwner: "lease" });
        await report({ stage: "lease-acquired", leaseOwner: "lease" });
        const completed = report({ stage: "completed", leaseOwner: "lease" });
        if (awaitCompletedReport) await completed;
        else void completed.catch(() => undefined);
        return { itemCount: 10, metadata: JSON.stringify({ published: true }) };
      }, { producer: identity, executionFence: identity.executionFence });

      expect(result).toMatchObject({ itemCount: 10 });
      expect(sqlite.prepare(
        "SELECT status, item_count, productive FROM cron_runs WHERE job = ?",
      ).get(identity.job)).toEqual({ status: "ok", item_count: 10, productive: 1 });
      expect(sqlite.prepare(
        "SELECT outcome, productive, item_count FROM worker_producer_history WHERE job = ?",
      ).get(identity.job)).toEqual({ outcome: "ok", productive: 1, item_count: 10 });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    },
  );

  it("logs abandoned metadata when a timed-out job does not settle", async () => {
    vi.useFakeTimers();
    try {
      const { sqlite, db: dbWithCapture } = fixtures.open();

      const hangingJob = logCronRun(dbWithCapture, "test-job", async () => new Promise(() => {}));
      const abandonedExpectation = expect(hangingJob).rejects.toBeInstanceOf(CronJobAbandonedError);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + CRON_ABANDONED_JOB_GRACE_MS + 500);
      await abandonedExpectation;

      const row = sqlite.prepare("SELECT status, error, metadata, degraded_reason FROM cron_runs").get()!;
      expect(row.status).toBe("error");
      expect(row.error).toContain("abandoned");
      expect(row.degraded_reason).toBe("abandoned");
      expect(JSON.parse(String(row.metadata))).toMatchObject({
        reason: "abandoned",
        job: "test-job",
        stopReason: "timeout",
        errorDescriptor: { name: "CronJobAbandonedError", message: expect.stringContaining("abandoned") },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not DELETE from cron_runs on successful completion (prune moved to daily cron)", async () => {
    const { sqlite, db: recordingDb } = fixtures.open();
    sqlite.exec("INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('historical', 1, 1, 'ok')");

    const result = await logCronRun(recordingDb, "test-job", async () => ({ itemCount: 1 }));
    expect(result).toMatchObject({ itemCount: 1 });

    expect(sqlite.prepare("SELECT job FROM cron_runs ORDER BY started_at").all())
      .toEqual([{ job: "historical" }, { job: "test-job" }]);
  });

  it("deduplicates an append-only cron row after an ambiguous committed retry", async () => {
    const committedKeys = new Set<string>();
    const attemptedKeys: string[] = [];
    let firstInsert = true;
    const ambiguousDb = makeNoopD1({
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (!sql.includes("INSERT INTO cron_runs")) {
              return { success: true, meta: { changes: 0 } };
            }
            const idempotencyKey = String(args[8]);
            attemptedKeys.push(idempotencyKey);
            if (!committedKeys.has(idempotencyKey)) committedKeys.add(idempotencyKey);
            if (firstInsert) {
              firstInsert = false;
              throw new Error("D1 DB storage operation exceeded timeout");
            }
            return { success: true, meta: { changes: 0 } };
          },
          first: async () => null,
          all: async () => ({ results: [], success: true, meta: {} }),
        }),
      }),
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
      dump: async () => new ArrayBuffer(0),
    });

    await expect(logCronRun(ambiguousDb, "ambiguous-log", async () => ({ itemCount: 1 })))
      .resolves.toMatchObject({ itemCount: 1 });
    expect(attemptedKeys).toHaveLength(2);
    expect(new Set(attemptedKeys).size).toBe(1);
    expect(committedKeys.size).toBe(1);
  });

  it("does not rewrite a completed producer as failed when terminal cron telemetry stays overloaded", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const overloadedDb = mockD1([
      { match: "INSERT INTO cron_runs", rows: [], throwError: new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.") },
      { match: "cron_run_progress", rows: [] },
      { match: "worker_producer_history", rows: [] },
    ]);
    const result = {
      status: "ok" as const,
      itemCount: 255,
      metadata: JSON.stringify({ stage: "finalized" }),
    };

    try {
      const completion = logCronRun(overloadedDb, "sync-live-reserves", async () => result, {
        producer: {
          scheduleKey: "fourHourlyAt11",
          producerPath: "fourHourlyAt11",
          producerKind: "scheduled-job",
          invocationId: "invocation-1",
        },
      });
      const expectation = expect(completion).rejects.toMatchObject({
        name: "CronTerminalAccountingError", code: "cron-terminal-accounting-failed",
        stage: "cron-run", completedResult: result,
      });
      await vi.runAllTimersAsync();
      await expectation;

      const writes = overloadedDb.getHistory().filter(({ sql }) => sql.includes("INSERT INTO cron_runs"));
      expect(writes.map(({ binds }) => binds[3])).toEqual(["ok", "ok", "ok", "ok"]);
      expect(overloadedDb.getHistory().filter(({ sql }) => sql.includes("INSERT INTO worker_producer_history"))).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not overwrite a committed cron result when producer history telemetry fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const historyFailureDb = mockD1([
      { match: "INSERT INTO cron_runs", rows: [] },
      { match: "cron_run_progress", rows: [] },
      { match: "INSERT INTO worker_producer_history", rows: [], throwError: new Error("producer history unavailable") },
    ]);
    const result = { status: "ok" as const, itemCount: 12 };

    try {
      await expect(
        logCronRun(historyFailureDb, "sync-live-reserves", async () => result, {
          producer: {
            scheduleKey: "fourHourlyAt11",
            producerPath: "fourHourlyAt11",
            producerKind: "scheduled-job",
            invocationId: "invocation-2",
          },
        }),
      ).rejects.toMatchObject({
        name: "CronTerminalAccountingError", stage: "producer-history", completedResult: result,
      });

      const cronRunWrites = historyFailureDb.getHistory().filter(({ sql }) => sql.includes("INSERT INTO cron_runs"));
      expect(cronRunWrites).toHaveLength(1);
      expect(cronRunWrites[0].binds[3]).toBe("ok");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("retains confirmed publication when completed accounting fails", async () => {
    const db = mockD1([{ match: "INSERT INTO cron_runs", rows: [], throwError: new Error("disk unavailable") }]);
    const result = {
      status: "degraded" as const,
      itemCount: 1,
      metadata: JSON.stringify({ reason: "partial-publication", outputPublishedAt: 123 }),
      productivity: { productive: true, reason: "published" },
    };
    const producer = vi.fn(async () => result);
    const error = await logCronRun(db, "test-job", producer).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CronTerminalAccountingError);
    expect(error).toMatchObject({ completedResult: result, outputPublishedAt: 123, productive: true, stage: "cron-run" });
    expect(producer).toHaveBeenCalledTimes(1);
    expect(db.getHistory().filter(({ sql }) => sql.includes("INSERT INTO cron_runs"))).toHaveLength(1);
  });

  it("keeps the original producer diagnostic and persistence cause when error accounting fails", async () => {
    const persistence = new Error("disk unavailable");
    const original = new Error("producer failed");
    const db = mockD1([{ match: "INSERT INTO cron_runs", rows: [], throwError: persistence }]);
    await expect(logCronRun(db, "test-job", async () => { throw original; })).rejects.toMatchObject({
      code: "cron-terminal-accounting-failed", cause: persistence,
      originalError: { message: "producer failed", name: "Error" },
      productive: false, outputPublishedAt: null,
    });
  });

  it("redacts cause diagnostics and gives non-error throws a named terminal reason", async () => {
    const { db, sqlite } = fixtures.open();
    const failure = { message: "failed Bearer credential", cause: { message: "owner@example.com https://provider.test/token" } };
    await expect(logCronRun(db, "test-job", async () => { throw failure; })).rejects.toBe(failure);
    const row = sqlite.prepare("SELECT error, metadata, degraded_reason FROM cron_runs").get()!;
    expect(row.degraded_reason).toBe("non-error-throw");
    expect(row.error).toContain("Bearer [redacted]");
    expect(row.error).toContain("[email] [url]");
    expect(JSON.parse(String(row.metadata))).toMatchObject({
      reason: "non-error-throw",
      errorDescriptor: { name: "NonError", cause: { message: "[email] [url]" } },
    });
  });
});
