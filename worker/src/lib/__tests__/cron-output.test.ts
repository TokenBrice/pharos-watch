import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { CronResult } from "../cron-logger";
import { confirmedCronOutputAt, CONFIRMED_CRON_OUTPUT_AT_SQL } from "../cron-output";
import type { StructuredCronResult } from "../cron-result";
import { getCronQualityReasons } from "@shared/lib/cron-quality-reasons";
import type { CronResultStatus, CronRunStatus } from "@shared/types/status/cron";
import { projectCronResultOutcome, projectChildDisposition, foldScheduledOutcomes } from "../cron-outcomes";
import { CronRunStatusSchema, SchedulerChildDispositionSchema } from "@shared/types/status/cron";
import { settleAfterAbort } from "../cron-abort-settlement";
import { buildResourcePressure, selectLatestResourcePressure } from "../cron-resource-pressure";

const STARTED_AT = 1_790_553_816;
const DURATION_MS = 135_872;
const COMPLETED_AT = STARTED_AT + Math.ceil(DURATION_MS / 1000);
const quietCoverage = {
  configsAttempted: 69,
  configsSucceeded: 69,
  coverageFailures: 0,
  coverageOutcomeCounts: { quiet: 69 },
};
const databases: DatabaseSync[] = [];

function sqlOutputAt(metadata: Record<string, unknown>, status = "ok"): number | null {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const row = db.prepare(`SELECT ${CONFIRMED_CRON_OUTPUT_AT_SQL} AS output_at FROM (
    SELECT ? AS metadata, ? AS status, ? AS started_at, ? AS duration_ms, 0 AS item_count
  )`).get(JSON.stringify(metadata), status, STARTED_AT, DURATION_MS);
  if (!row || (row.output_at !== null && typeof row.output_at !== "number")) {
    throw new Error("Invalid confirmed output query result");
  }
  return row.output_at;
}

function expectNoOutput(metadata: Record<string, unknown>, status: CronResult["status"] = "ok") {
  expect(confirmedCronOutputAt({ status, itemCount: 0 }, metadata, COMPLETED_AT)).toBeNull();
  expect(sqlOutputAt(metadata, status)).toBeNull();
}

describe("legacy quiet scan output evidence", () => {
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  it.each(["ok", "degraded"] as const)("recognizes persisted quiet coverage with %s status and no inserted events", (status) => {
    expect(confirmedCronOutputAt({ status, itemCount: 0 }, quietCoverage, COMPLETED_AT)).toBe(COMPLETED_AT);
    // Legacy SQL evidence conservatively dates the output to the attempt start.
    expect(sqlOutputAt(quietCoverage, status)).toBe(STARTED_AT);
  });

  it.each([
    ["no evidence", {}],
    ["attempt count alone", { configsAttempted: 69 }],
    ["success count alone", { configsSucceeded: 69 }],
    ["outcome alone", { coverageOutcomeCounts: { quiet: 69 } }],
    ["missing attempts", { ...quietCoverage, configsAttempted: undefined }],
    ["missing successes", { ...quietCoverage, configsSucceeded: undefined }],
    ["missing failures", { ...quietCoverage, coverageFailures: undefined }],
    ["missing outcomes", { ...quietCoverage, coverageOutcomeCounts: undefined }],
    ["no scans", { configsAttempted: 0, configsSucceeded: 0, coverageFailures: 0, coverageOutcomeCounts: { quiet: 0 } }],
    ["partial coverage", { ...quietCoverage, configsSucceeded: 68, coverageFailures: 1 }],
    ["inconsistent failures", { ...quietCoverage, coverageFailures: 1 }],
    ["incomplete quiet outcomes", { ...quietCoverage, coverageOutcomeCounts: { quiet: 68 } }],
    ["non-quiet outcomes", { ...quietCoverage, coverageOutcomeCounts: { provider_skipped: 69 } }],
    ["string attempts", { ...quietCoverage, configsAttempted: "69" }],
    ["string successes", { ...quietCoverage, configsSucceeded: "69" }],
    ["boolean failures", { ...quietCoverage, coverageFailures: false }],
    ["string quiet count", { ...quietCoverage, coverageOutcomeCounts: { quiet: "69" } }],
    ["fractional counts", { configsAttempted: 0.5, configsSucceeded: 0.5, coverageFailures: 0, coverageOutcomeCounts: { quiet: 0.5 } }],
    ["negative counts", { configsAttempted: -1, configsSucceeded: -1, coverageFailures: 0, coverageOutcomeCounts: { quiet: -1 } }],
    ["array outcomes", { ...quietCoverage, coverageOutcomeCounts: [69] }],
    ["null outcomes", { ...quietCoverage, coverageOutcomeCounts: null }],
  ] satisfies Array<[string, Record<string, unknown>]>)("rejects %s in both readers", (_name, metadata) => {
    expectNoOutput(metadata);
  });

  it.each([
    { outputPublishedAt: null },
    { outputPublishedAt: 0 },
    { outputPublishedAt: COMPLETED_AT + 2 },
    { casSkipped: true },
    { cacheWriteMode: "blocked-invalid-payload" },
    { cacheWriteSucceeded: false },
    { cacheWriteSkipped: true },
    { lastWriteAdvanced: false },
    { persistence: { skipped: true } },
    { persistence: { skippedReason: "liquidity-cadence-reuse" } },
    { reason: "already_written_today" },
    { reason: "circuit-open" },
  ])("preserves explicit no-output precedence for %j", (override) => {
    expectNoOutput({ ...quietCoverage, ...override });
  });

  it.each(["error", "skipped_locked", "skipped_neutral"] as const)("does not publish on %s", (status) => {
    expectNoOutput(quietCoverage, status);
  });

  it("retains an explicit producing clock instead of replacing it with this attempt", () => {
    const metadata = { ...quietCoverage, outputPublishedAt: STARTED_AT - 120 };
    expect(confirmedCronOutputAt({ status: "ok", itemCount: 0 }, metadata, COMPLETED_AT)).toBe(STARTED_AT - 120);
    expect(sqlOutputAt(metadata)).toBe(STARTED_AT - 120);
  });

  it("does not override an explicit unproductive result", () => {
    expect(confirmedCronOutputAt({ status: "ok", itemCount: 0, productivity: { productive: false } },
      quietCoverage, COMPLETED_AT)).toBeNull();
  });
});

describe("cron result boundaries", () => {
  it("requires a string reason for every non-ok factory input", () => {
    expectTypeOf<{ status: "degraded"; metadata: { rows: number } }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "error" }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "skipped_neutral"; metadata: { reason?: string } }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "skipped_locked"; metadata: Record<string, never> }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "degraded"; metadata: { reason: null } }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "degraded" | "error" | "skipped_neutral" | "skipped_locked"; metadata: { reason: string } }>().toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "ok" }>().toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "ok"; metadata: { rows: number } }>().toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "skipped_duplicate"; metadata: { reason: string } }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<{ status: "skipped_running"; metadata: { reason: string } }>().not.toExtend<StructuredCronResult>();
    expectTypeOf<CronResultStatus>().toEqualTypeOf<Exclude<CronRunStatus, "skipped_duplicate" | "skipped_running">>();
  });

  it("reads current quality findings without reviving expired sentinel diagnostics", () => {
    expect(getCronQualityReasons({
      quality: { sources: { growth: { reason: "row-count-threshold" } } },
      sources: { expired: { metadata: { quality: { reason: "expired-warning" } } } },
    })).toEqual(["growth:row-count-threshold"]);
    expect(getCronQualityReasons({ quality: { reasons: ["", "coverage-gap", "coverage-gap", 2] } }))
      .toEqual(["coverage-gap"]);
    expect(getCronQualityReasons({ quality: { degraded: false, reasons: [], advisoryReasons: ["advisory"] } }))
      .toEqual([]);
  });
});

describe("canonical scheduler outcomes", () => {
  it.each(CronRunStatusSchema.exclude(["skipped_duplicate", "skipped_running"]).options)("projects %s exhaustively", (status) => {
    expect(projectCronResultOutcome(status)).toEqual(status === "skipped_locked"
      ? { outcome: "skipped", neutral: false } : status === "skipped_neutral"
        ? { outcome: "skipped", neutral: true } : { outcome: status, neutral: false });
  });
  it.each(SchedulerChildDispositionSchema.options)("projects %s without new producer vocabulary", (disposition) => {
    expect(projectChildDisposition(disposition)).toEqual(disposition === "completed"
      ? { status: "ok", producerOutcome: "ok" } : disposition === "interrupted-by-deploy"
        ? { status: "skipped_neutral", producerOutcome: "skipped_neutral" }
        : { status: "error", producerOutcome: disposition === "not_started" ? "not_started" : "abandoned" });
  });
  it("folds errors above degradation and nonneutral skips without counting neutral skips", () => {
    expect(foldScheduledOutcomes([])).toBe("ok");
    expect(foldScheduledOutcomes([projectCronResultOutcome("skipped_neutral"), projectCronResultOutcome("ok")])).toBe("ok");
    expect(foldScheduledOutcomes([projectCronResultOutcome("skipped_locked")])).toBe("degraded");
    expect(foldScheduledOutcomes([projectCronResultOutcome("degraded"), projectCronResultOutcome("ok")])).toBe("degraded");
    expect(foldScheduledOutcomes([projectCronResultOutcome("degraded"), projectCronResultOutcome("error")])).toBe("error");
  });
});

describe("shared abort settlement", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  it("does not admit pre-aborted work", async () => {
    const ac = new AbortController(); ac.abort("parent-abort");
    const work = vi.fn();
    expect(await settleAfterAbort(work, ac.signal)).toEqual({ status: "aborted", reason: "parent-abort", settled: true });
    expect(work).not.toHaveBeenCalled();
  });
  it("returns ordinary fulfillment and rejection with listener cleanup", async () => {
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, "addEventListener");
    const remove = vi.spyOn(ac.signal, "removeEventListener");
    expect(await settleAfterAbort(async () => 4, ac.signal)).toEqual({ status: "fulfilled", value: 4 });
    const error = new Error("failed");
    expect(await settleAfterAbort(async () => { throw error; }, ac.signal)).toEqual({ status: "rejected", error });
    expect(remove.mock.calls.map((call) => call[1])).toEqual(add.mock.calls.map((call) => call[1]));
  });
  it.each([999, 1000, 1001])("drains inner grace boundary at %s ms but never accepts post-abort success", async (delay) => {
    vi.useFakeTimers(); const ac = new AbortController();
    const promise = settleAfterAbort(() => new Promise<number>((resolve) => setTimeout(() => resolve(1), delay)), ac.signal);
    await vi.advanceTimersByTimeAsync(0); ac.abort("lost");
    await vi.advanceTimersByTimeAsync(1001);
    expect(await promise).toEqual({ status: "aborted", reason: "lost", settled: delay <= 1000 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("derives the outer 250ms observation margin", async () => {
    vi.useFakeTimers(); const ac = new AbortController();
    const promise = settleAfterAbort(() => new Promise<void>((resolve) => setTimeout(resolve, 1200)), ac.signal, { observer: true });
    await vi.advanceTimersByTimeAsync(0); ac.abort("timeout");
    await vi.advanceTimersByTimeAsync(1200);
    expect(await promise).toEqual({ status: "aborted", reason: "timeout", settled: true });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds uncooperative work observation by the platform deadline and observes late rejection", async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000); const ac = new AbortController();
    let reject!: (error: unknown) => void;
    const promise = settleAfterAbort(() => new Promise<void>((_resolve, fail) => { reject = fail; }), ac.signal,
      { observer: true, platformDeadlineMs: 1100 });
    await vi.advanceTimersByTimeAsync(0); ac.abort("deadline");
    await vi.advanceTimersByTimeAsync(100);
    expect(await promise).toEqual({ status: "aborted", reason: "deadline", settled: false });
    reject(new Error("late rejection")); await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("preserves a rejected drain diagnostic without losing abort reason", async () => {
    const ac = new AbortController(); const error = new Error("drain failed");
    const promise = settleAfterAbort(async () => { ac.abort("observer-failed"); throw error; }, ac.signal);
    expect(await promise).toEqual({ status: "aborted", reason: "observer-failed", settled: true, error });
  });
});

describe("buildResourcePressure", () => {
  it("distinguishes unavailable measurements from measured zero and never claims heap", () => {
    expect(buildResourcePressure({ observedAt: 100 })).toMatchObject({
      intakeBytes: null, cacheBytes: null, rejectedBodies: null,
      bodyCapBytes: null, inputCapBytes: null, catalogMaxAssets: null,
      inputBytes: null, catalogAssets: null, guard: "not-measured",
      heapUsedBytes: null, heapUnavailableReason: "workers-runtime-no-heap-api",
      platformOutcome: null, platformOutcomeSource: null,
    });
    expect(buildResourcePressure({ intakeBytes: 0 })).toMatchObject({ intakeBytes: 0, intakeBasis: "actual-stream", guard: "within-policy" });
  });

  it("orders rejection above bypass above within-policy", () => {
    expect(buildResourcePressure({ intakeBytes: 5, cacheBypassed: true }).guard).toBe("cache-bypassed");
    expect(buildResourcePressure({ rejectedBodies: 1, cacheBypassed: true }).guard).toBe("resource-budget-exceeded");
    expect(buildResourcePressure({ guard: "resource-budget-exceeded", cacheBypassed: true }).guard).toBe("resource-budget-exceeded");
  });

  it("bounds phase text and rejects invalid counts or unsupported platform claims", () => {
    expect(buildResourcePressure({ phase: "x".repeat(100) }).phase).toHaveLength(80);
    expect(() => buildResourcePressure({ intakeBytes: -1 })).toThrow();
    expect(() => buildResourcePressure({ observedAt: Infinity })).toThrow();
    expect(() => buildResourcePressure({ platformOutcome: "platform-abandoned" })).toThrow();
  });
});

describe("selectLatestResourcePressure", () => {
  it.each([-1, 0, 1])("selects valid candidates only when equally recent or newer (%s)", (offset) => {
    const current = buildResourcePressure({ phase: "decode", observedAt: 100 });
    const candidate = buildResourcePressure({ phase: "publish", observedAt: 100 + offset });
    expect(selectLatestResourcePressure(current, candidate)).toEqual(offset < 0 ? current : candidate);
    expect(selectLatestResourcePressure(null, candidate)).toEqual(candidate);
  });

  it("retains current evidence or absence when a candidate fails the schema", () => {
    const current = buildResourcePressure({ observedAt: 100 });
    for (const candidate of [undefined, null, {}, { ...current, observedAt: -1 }]) {
      expect(selectLatestResourcePressure(current, candidate)).toBe(current);
      expect(selectLatestResourcePressure(null, candidate)).toBeNull();
    }
  });
});
