import { ZodError } from "zod";
import * as publicMaterialization from "../report-cards-v9-materialization";
import { recoverSafetyScoreV9PublicMaterialization } from "../safety-score-v9/publication-materialization";
import { persistSafetyScoreV9Publication } from "../safety-score-v9/publication-store";
import { makeWorkerSafetyScoreV9Publication } from "../../test-helpers/report-cards-v9";
import { currentInput } from "./safety-score-v9-publication-store.test-support";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { createLatestSchemaFixtureTracker, type createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY, V9_PUBLIC_REPRESENTATION_VERSION } from "@shared/types/report-cards-v9-materialization";

const leaseMocks = vi.hoisted(() => ({ runCronWithLease: vi.fn() }));
vi.mock("../cron-lease-primitives", () => ({ runCronWithLease: leaseMocks.runCronWithLease }));
vi.mock("../d1-overload-retry", () => ({ runWithOverloadRetry: (run: () => Promise<unknown>) => run() }));

import {
  runV9AfterCoreWithinWindow,
  V9_MEMORY_LANE_LEASE_KEY,
  V9_EXECUTION_WINDOW_POLICY,
  V9_PUBLICATION_HEALTH_CACHE_KEY,
  getV9ExecutionDeadlineMs,
  waitForV9MemoryLaneRelease,
  waitForInFlightV9InputCapture,
  V9_INPUT_CAPTURE_LEASE_JOB,
  V9_INPUT_CAPTURE_SETTLE_COMPILE_RESERVE_MS,
  loadV9PublicationHourAcceptedAtSec,
  type V9ExecutionWindow,
} from "../v9-slot-window";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "../safety-score-v9/publication-health";

interface CoreSlotFixture {
  state: string;
  result_status: string | null;
  worker_version: string | null;
}

type SqliteDb = ReturnType<typeof createLatestSchemaSqlite>["sqlite"];

const OK_CORE: CoreSlotFixture = { state: "finished", result_status: "ok", worker_version: "worker-v2" };
const fixtures = createLatestSchemaFixtureTracker();
const ts = (iso: string) => Date.parse(iso);
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1_000);

function atTime(iso: string, offsetMs = 1_000): number {
  const scheduledTimeMs = ts(iso);
  vi.useFakeTimers();
  vi.setSystemTime(scheduledTimeMs + offsetMs);
  return scheduledTimeMs;
}

function dbWithCoreSlot(row: CoreSlotFixture | null, stablecoinsPublication: { published_at: number } | null = null) {
  const first = vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce(stablecoinsPublication).mockResolvedValue(null);
  const bind = vi.fn(() => ({ first }));
  const prepare = vi.fn((_sql?: string) => ({ bind }));
  return { db: makeNoopD1({ prepare }), prepare, bind, first };
}

function seedSlot(sqlite: SqliteDb, slot: string, startedAt: number, state = "finished", updatedAt = startedAt) {
  sqlite.prepare(`INSERT INTO cron_slot_executions
    (slot_key,slot_started_at,state,result_status,execution_owner,started_at,updated_at,worker_version)
    VALUES (?, ?, ?, 'ok', 'owner', ?, ?, 'worker-v2')`).run(slot, startedAt, state, startedAt, updatedAt);
}

function seedEvalRun(sqlite: SqliteDb, runId: string, slotStartedAt: number, stage: string, updatedAt = slotStartedAt) {
  sqlite.prepare(`INSERT INTO v9_eval_runs
    (run_id,schedule_key,slot_started_at,clock_sec,source_generation,base_input_generation_id,
     registry_fingerprint,evaluation_build_digest,plan_digest,policy_digest,chunk_count,
     stage,state,execution_owner,created_at,updated_at)
    VALUES (?,'v9PublicationOffset',?,?,'src','base','reg','eval','plan','pol',4,?,'active','owner',?,?)`)
    .run(runId, slotStartedAt, slotStartedAt, stage, slotStartedAt, updatedAt);
}

function dbWithFinishedCoreSlot() {
  return dbWithCoreSlot(OK_CORE);
}

function options(
  db: D1Database,
  scheduledTimeMs: number,
  overrides: Partial<{ workerVersion: string | null; deadlineOffsetMs: number; minimumRemainingMs: number }> = {},
) {
  return {
    db,
    scheduledTimeMs,
    slotStartedAt: Math.floor(scheduledTimeMs / 1_000),
    workerVersion: "worker-v2",
    deadlineOffsetMs: 30_000,
    minimumRemainingMs: 10_000,
    lane: "compute-safety-score-v9",
    currentSlotKey: "v9PublicationOffset",
    ...overrides,
  };
}

const okRun = (itemCount = 1) => vi.fn(async () => ({ status: "ok" as const, itemCount }));

function abortableRun(delayMs: number, itemCount: number) {
  return vi.fn(async (signal: AbortSignal) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    });
    return { status: "ok" as const, itemCount };
  });
}

afterEach(() => {
  vi.useRealTimers();
  fixtures.closeAll();
});

describe("runV9AfterCoreWithinWindow", () => {
  beforeEach(() => {
    leaseMocks.runCronWithLease.mockReset().mockImplementation(async (
      _db: D1Database,
      _job: string,
      run: (input: { signal: AbortSignal }) => Promise<unknown>,
      leaseOptions?: { abortSignal?: AbortSignal },
    ) => ({
      status: "ok",
      result: await run({ signal: leaseOptions?.abortSignal ?? new AbortController().signal }),
    }));
  });

  it("runs after the matching quarter-hour core slot completed on the current Worker", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z", 2_000);
    const fixture = dbWithFinishedCoreSlot();
    const run = vi.fn(async (signal: AbortSignal, _window: V9ExecutionWindow) => ({
      status: signal.aborted ? ("error" as const) : ("ok" as const),
      itemCount: 1,
    }));

    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs), run);

    expect(result.status).toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      slotStartedAtSec: scheduledTimeMs / 1_000,
      deadlineMs: scheduledTimeMs + 30_000,
      minimumRemainingMs: 10_000,
    });
    expect(fixture.bind).toHaveBeenCalledWith(sec("2026-07-26T12:00:00Z"));
    expect(leaseMocks.runCronWithLease).toHaveBeenCalledWith(
      fixture.db,
      V9_MEMORY_LANE_LEASE_KEY,
      expect.any(Function),
      expect.objectContaining({ ttlSec: 60, heartbeatSec: 15 }),
    );
  });

  describe("publication priority over supply attribution", () => {
    const attributionOptions = (db: D1Database, scheduledTimeMs: number) => ({
      ...options(db, scheduledTimeMs, V9_EXECUTION_WINDOW_POLICY.supplyAttribution),
      lane: "sync-v9-supply-attribution",
      currentSlotKey: "v9SupplyAttributionOffset",
      yieldToV9Publication: true,
    });

    function dbWithPublicationSlot(publication: { state: string } | null) {
      const first = vi.fn().mockResolvedValueOnce(publication).mockResolvedValueOnce(OK_CORE).mockResolvedValue(null);
      const bind = vi.fn(() => ({ first }));
      return { db: makeNoopD1({ prepare: vi.fn(() => ({ bind })) }), bind };
    }

    it.each([null, { state: "running" }])("yields to a late :22 publication that has not finished (%o)", async (publication) => {
      const scheduledTimeMs = atTime("2026-10-23T09:23:00Z");
      const fixture = dbWithPublicationSlot(publication);
      const run = okRun();
      const result = await runV9AfterCoreWithinWindow(attributionOptions(fixture.db, scheduledTimeMs), run);
      expect(result).toMatchObject({ status: "skipped_neutral", productivity: { reason: "v9-publication-priority" } });
      expect(JSON.parse(result.metadata!)).toMatchObject({
        publicationSlotStartedAt: sec("2026-10-23T09:22:00Z"),
        publicationSlotState: publication?.state ?? null,
        publicationDeadlineMs: ts("2026-10-23T09:25:00Z"),
      });
      expect(fixture.bind).toHaveBeenCalledWith(sec("2026-10-23T09:22:00Z"));
      expect(leaseMocks.runCronWithLease).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it("lets the late publisher claim the lane at the same instant", async () => {
      const publicationScheduledMs = ts("2026-10-23T09:22:00Z");
      atTime("2026-10-23T09:23:01Z", 0);
      const attribution = dbWithPublicationSlot(null);
      const publisher = dbWithCoreSlot(OK_CORE);
      let held = false;
      leaseMocks.runCronWithLease.mockImplementation(async (
        _db: D1Database, _job: string, run: (input: { signal: AbortSignal }) => Promise<unknown>,
      ) => {
        if (held) return { status: "skipped_locked" };
        held = true;
        try {
          return { status: "ok", result: await run({ signal: new AbortController().signal }) };
        } finally {
          held = false;
        }
      });
      const attributionRun = okRun();
      const publisherRun = okRun();
      const [attributionResult, publisherResult] = await Promise.all([
        runV9AfterCoreWithinWindow(attributionOptions(attribution.db, ts("2026-10-23T09:23:00Z")), attributionRun),
        runV9AfterCoreWithinWindow(options(publisher.db, publicationScheduledMs, V9_EXECUTION_WINDOW_POLICY.publication), publisherRun),
      ]);
      expect(attributionResult.productivity?.reason).toBe("v9-publication-priority");
      expect(publisherResult.status).toBe("ok");
      expect(publisherRun).toHaveBeenCalledOnce();
      expect(attributionRun).not.toHaveBeenCalled();
    });

    it("runs once this window's publication slot has finished", async () => {
      const scheduledTimeMs = atTime("2026-10-23T09:23:00Z");
      const fixture = dbWithPublicationSlot({ state: "finished" });
      const run = okRun();
      const result = await runV9AfterCoreWithinWindow(attributionOptions(fixture.db, scheduledTimeMs), run);
      expect(result.status).toBe("ok");
      expect(run).toHaveBeenCalledOnce();
    });

    it.each([
      ["at :23 while a finished :22 seed slot still has an active Queue eval run, then proceeds once completed",
        "2026-10-23T09:23:00Z", "2026-10-23T09:15:00Z", "2026-10-23T09:22:00Z", "2026-10-23T09:22:00Z", "run-1", "evaluating", true],
      ["at :53 while a finished :52 resume slot still has an active :22-seeded Queue run",
        "2026-10-23T09:53:00Z", "2026-10-23T09:45:00Z", "2026-10-23T09:22:00Z", "2026-10-23T09:52:00Z", "run-resumed", "committing", false],
    ] as const)("yields %s", async (_label, scheduledIso, coreIso, seedIso, pubSlotIso, runId, stage, verifyAfterComplete) => {
      const scheduledTimeMs = atTime(scheduledIso);
      const { db, sqlite } = fixtures.open();
      seedSlot(sqlite, "quarterHourly", sec(coreIso));
      seedSlot(sqlite, "v9PublicationOffset", sec(pubSlotIso));
      seedEvalRun(sqlite, runId, sec(seedIso), stage, sec(pubSlotIso));
      const run = okRun();
      const yielded = await runV9AfterCoreWithinWindow(attributionOptions(db, scheduledTimeMs), run);
      expect(yielded).toMatchObject({ status: "skipped_neutral", productivity: { reason: "v9-publication-priority" } });
      expect(JSON.parse(yielded.metadata!)).toMatchObject({ publicationSlotState: `queue:${stage}` });
      expect(run).not.toHaveBeenCalled();
      if (verifyAfterComplete) {
        sqlite.prepare("UPDATE v9_eval_runs SET stage = 'completed', state = 'completed', finished_at = ? WHERE run_id = ?")
          .run(sec(pubSlotIso) + 30, runId);
        const allowed = await runV9AfterCoreWithinWindow(attributionOptions(db, scheduledTimeMs), run);
        expect(allowed.status).toBe("ok");
        expect(run).toHaveBeenCalledOnce();
      }
    });

    it("runs after the publication window closed or when no publication shares the core window", async () => {
      for (const [scheduled, now] of [
        ["2026-10-23T09:23:00Z", "2026-10-23T09:25:00Z"],
        ["2026-10-23T09:38:00Z", "2026-10-23T09:38:01Z"],
        ["2026-10-23T09:53:00Z", "2026-10-23T09:55:00Z"],
      ] as const) {
        atTime(now, 0);
        const fixture = dbWithCoreSlot(OK_CORE);
        const result = await runV9AfterCoreWithinWindow(attributionOptions(fixture.db, ts(scheduled)), okRun());
        expect(result.status).toBe("ok");
        expect(fixture.bind).not.toHaveBeenCalledWith(sec("2026-10-23T09:52:00Z"));
        expect(fixture.bind).not.toHaveBeenCalledWith(sec("2026-10-23T09:22:00Z"));
      }
    });

    it("yields at :53 to the :52 second chance only while its hour has no accepted publication", async () => {
      const scheduledTimeMs = atTime("2026-10-23T09:53:00Z");
      const first = vi.fn().mockResolvedValueOnce({ accepted_at: sec("2026-10-23T08:46:00Z") }).mockResolvedValueOnce(null).mockResolvedValue(null);
      const db = makeNoopD1({ prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })) });
      const run = okRun();

      const result = await runV9AfterCoreWithinWindow(attributionOptions(db, scheduledTimeMs), run);
      expect(result).toMatchObject({ status: "skipped_neutral", productivity: { reason: "v9-publication-priority" } });
      expect(JSON.parse(result.metadata!)).toMatchObject({
        publicationSlotStartedAt: sec("2026-10-23T09:52:00Z"),
        publicationDeadlineMs: ts("2026-10-23T09:55:00Z"),
      });
      expect(run).not.toHaveBeenCalled();

      const accepted = vi.fn().mockResolvedValueOnce({ accepted_at: sec("2026-10-23T09:16:30Z") }).mockResolvedValueOnce(OK_CORE).mockResolvedValue(null);
      const acceptedBind = vi.fn(() => ({ first: accepted }));
      const acceptedResult = await runV9AfterCoreWithinWindow(
        attributionOptions(makeNoopD1({ prepare: vi.fn(() => ({ bind: acceptedBind })) }), scheduledTimeMs), run,
      );
      expect(acceptedResult.status).toBe("ok");
      expect(acceptedBind).not.toHaveBeenCalledWith(sec("2026-10-23T09:52:00Z"));
    });

    it("fails closed without suppressing publication when the slot ledger is unreadable", async () => {
      const scheduledTimeMs = atTime("2026-10-23T09:23:00Z");
      const first = vi.fn().mockRejectedValueOnce(new Error("D1 unavailable"));
      const db = makeNoopD1({ prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })) });
      const result = await runV9AfterCoreWithinWindow(attributionOptions(db, scheduledTimeMs), vi.fn());
      expect(result).toMatchObject({ status: "degraded", productivity: { reason: "v9-publication-priority-unknown" } });
      expect(leaseMocks.runCronWithLease).not.toHaveBeenCalled();
    });
  });

  describe(":52 second chance", () => {
    const secondChanceMs = ts("2026-10-23T16:52:00Z");
    const secondChanceOptions = (db: D1Database) => ({
      ...options(db, secondChanceMs, V9_EXECUTION_WINDOW_POLICY.publication),
      v9PublicationSecondChance: true,
    });

    function dbWithHealth(health: { accepted_at: number | null } | null | Error) {
      const first = vi.fn();
      if (health instanceof Error) first.mockRejectedValueOnce(health);
      else first.mockResolvedValueOnce(health);
      first.mockResolvedValueOnce(OK_CORE).mockResolvedValue(null);
      const bind = vi.fn(() => ({ first }));
      return { db: makeNoopD1({ prepare: vi.fn(() => ({ bind })) }), bind };
    }

    it("reads the publication-health cache identity", () => {
      expect(V9_PUBLICATION_HEALTH_CACHE_KEY).toBe(SAFETY_SCORE_V9_CACHE_KEYS.publicationHealth);
    });

    it("skips neutrally once the hour's :22 publication was accepted", async () => {
      atTime("2026-10-23T16:52:00Z");
      const acceptedAtSec = sec("2026-10-23T16:16:40Z");
      const fixture = dbWithHealth({ accepted_at: acceptedAtSec });
      const run = okRun();
      const result = await runV9AfterCoreWithinWindow(secondChanceOptions(fixture.db), run);
      expect(result).toMatchObject({
        status: "skipped_neutral",
        productivity: { productive: false, reason: "v9-publication-hourly-already-accepted" },
      });
      expect(JSON.parse(result.metadata!)).toMatchObject({ acceptedAtSec });
      expect(fixture.bind).toHaveBeenCalledWith(V9_PUBLICATION_HEALTH_CACHE_KEY);
      expect(leaseMocks.runCronWithLease).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it.each([
      ["missed or failed", { accepted_at: sec("2026-10-23T14:19:00Z") }],
      ["held with no acceptance yet", { accepted_at: null }],
      ["never recorded", null],
    ] as const)("publishes when the :22 slot was %s", async (_label, health) => {
      atTime("2026-10-23T16:52:00Z");
      const fixture = dbWithHealth(health);
      const run = okRun();
      const result = await runV9AfterCoreWithinWindow(secondChanceOptions(fixture.db), run);
      expect(result.status).toBe("ok");
      expect(run).toHaveBeenCalledOnce();
      expect(fixture.bind).toHaveBeenCalledWith(sec("2026-10-23T16:45:00Z"));
    });

    it("counts acceptance independently of public selection", async () => {
      const { sqlite, db } = fixtures.open();
      const acceptedAtSec = sec("2026-10-23T16:16:40Z");
      const insert = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
      insert.run(SAFETY_SCORE_V9_CACHE_KEYS.publication, JSON.stringify({ identity: { publicationGenerationId: "accepted" }, payloadSha256: "sha" }), acceptedAtSec);
      insert.run(V9_PUBLICATION_HEALTH_CACHE_KEY, JSON.stringify({ acceptedAtSec, acceptedPublicationGenerationId: "accepted" }), acceptedAtSec);
      expect(await loadV9PublicationHourAcceptedAtSec(db, secondChanceMs / 1000)).toBe(acceptedAtSec);
      for (const marker of [
        { publicationGenerationId: "older", projectionVersion: V9_PUBLIC_REPRESENTATION_VERSION, payloadSha256: "sha" },
        { publicationGenerationId: "accepted", projectionVersion: V9_PUBLIC_REPRESENTATION_VERSION - 1, payloadSha256: "sha" },
        { publicationGenerationId: "accepted", projectionVersion: V9_PUBLIC_REPRESENTATION_VERSION, payloadSha256: "other" },
        { publicationGenerationId: "accepted", projectionVersion: V9_PUBLIC_REPRESENTATION_VERSION, payloadSha256: "sha" },
      ]) {
        insert.run(V9_PUBLIC_MATERIALIZATION_CACHE_KEY, JSON.stringify(marker), acceptedAtSec);
        expect(await loadV9PublicationHourAcceptedAtSec(db, secondChanceMs / 1000)).toBe(acceptedAtSec);
      }
    });

    it.each(["ok", "degraded"] as const)("runs only recovery under the memory lease when accepted (result=%s)", async (status) => {
      atTime("2026-10-23T16:52:00Z");
      const fixture = dbWithHealth({ accepted_at: secondChanceMs / 1000 - 30 * 60 });
      fixture.bind().first.mockReset().mockResolvedValueOnce({ accepted_at: secondChanceMs / 1000 - 30 * 60 })
        .mockResolvedValueOnce({ pending: 1, failed: 1 }).mockResolvedValue(null);
      const run = vi.fn();
      const recover = vi.fn(async () => ({ status, itemCount: status === "ok" ? 1 : 0 }));
      const result = await runV9AfterCoreWithinWindow({
        ...secondChanceOptions(fixture.db), onV9PublicationAlreadyAccepted: recover,
      }, run);
      expect(result.status).toBe(status);
      expect(leaseMocks.runCronWithLease).toHaveBeenCalledOnce();
      expect(recover).toHaveBeenCalledWith(expect.any(AbortSignal), expect.objectContaining({
        deadlineMs: secondChanceMs + 180_000, slotStartedAtSec: secondChanceMs / 1000,
      }));
      expect(run).not.toHaveBeenCalled();
    });

    it.each(["staging", "decode"])("recovers held older G once, then computes after deterministic %s failure", async (failureStage) => {
      const { sqlite, db } = fixtures.open();
      const publication = makeWorkerSafetyScoreV9Publication({ publishedAtSec: secondChanceMs / 1000 - 7200 });
      vi.useFakeTimers({ toFake: ["Date"] });
      const error = new ZodError([{ code: "custom", path: ["cards", 0], message: "Invalid public projection" }]);
      try {
        await persistSafetyScoreV9Publication(db, { ...currentInput(publication), deferPublicMaterialization: true });
        if (failureStage === "decode") sqlite.prepare("UPDATE cache SET value = json_set(value, '$.payloadSha256', ?) WHERE key = ?")
          .run("0".repeat(64), SAFETY_SCORE_V9_CACHE_KEYS.publication);
        const materialize = vi.spyOn(publicMaterialization, "materializeV9AcceptedPublication").mockRejectedValue(error);
        const run = okRun(0);
        const recover = vi.fn((signal: AbortSignal, window: V9ExecutionWindow) =>
          recoverSafetyScoreV9PublicMaterialization(db, signal, window.deadlineMs));
        for (let hour = 0; hour < 3; hour++) {
          const scheduledTimeMs = secondChanceMs + hour * 3600_000;
          seedSlot(sqlite, "quarterHourly", Math.floor(scheduledTimeMs / 900_000) * 900);
          vi.setSystemTime(scheduledTimeMs + 1000);
          const result = await runV9AfterCoreWithinWindow({
            ...secondChanceOptions(db), scheduledTimeMs, slotStartedAt: scheduledTimeMs / 1000, onV9PublicationAlreadyAccepted: recover,
          }, run);
          expect(result.status).toBe(hour === 0 ? "degraded" : "ok");
        }
        expect(recover).toHaveBeenCalledOnce();
        expect(materialize).toHaveBeenCalledTimes(failureStage === "staging" ? 1 : 0);
        expect(run).toHaveBeenCalledTimes(2);
        const failed = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_CACHE_KEYS.publicMaterializationFailure);
        expect(JSON.parse(failed!.value as string)).toMatchObject({
          publicationGenerationId: publication.publicationGenerationId, reason: "v9-public-materialization-retry-failed",
        });
        sqlite.prepare("UPDATE cache SET value = json_set(value, '$.identity.publicationGenerationId', ?) WHERE key = ?")
          .run("report-cards:v9:next", SAFETY_SCORE_V9_CACHE_KEYS.publication);
        const nextHourMs = secondChanceMs + 3 * 3600_000;
        vi.setSystemTime(nextHourMs + 1000);
        await runV9AfterCoreWithinWindow({
          ...secondChanceOptions(db), scheduledTimeMs: nextHourMs, slotStartedAt: nextHourMs / 1000, onV9PublicationAlreadyAccepted: recover,
        }, run);
        expect(recover).toHaveBeenCalledTimes(2);
        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("degrades without publishing when acceptance evidence is unreadable", async () => {
      atTime("2026-10-23T16:52:00Z");
      const fixture = dbWithHealth(new Error("D1 unavailable"));
      const run = vi.fn();
      const result = await runV9AfterCoreWithinWindow(secondChanceOptions(fixture.db), run);
      expect(result).toMatchObject({ status: "degraded", productivity: { reason: "v9-publication-second-chance-unknown" } });
      expect(leaseMocks.runCronWithLease).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });
  });

  it("retains the :25 publication boundary and lease tail ahead of :28 DDR", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:22:00Z");
    const fixture = dbWithFinishedCoreSlot();
    const run = vi.fn(async (_signal: AbortSignal, _window: V9ExecutionWindow) => ({ status: "ok" as const }));
    await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, V9_EXECUTION_WINDOW_POLICY.publication), run);
    expect(V9_EXECUTION_WINDOW_POLICY.publication).toEqual({ deadlineOffsetMs: 180_000, minimumRemainingMs: 25_000 });
    expect(V9_EXECUTION_WINDOW_POLICY.supplyAttribution.minimumRemainingMs).toBe(60_000);
    expect(run.mock.calls[0]![1].deadlineMs).toBe(ts("2026-07-26T12:25:00Z"));
    const leaseOptions = leaseMocks.runCronWithLease.mock.calls[0]![3];
    expect(leaseOptions).toMatchObject({ ttlSec: 210, heartbeatSec: 15 });
    const finalHeartbeatMs = ts("2026-07-26T12:23:45Z");
    const ddrStartsAtMs = ts("2026-07-26T12:28:00Z");
    expect(finalHeartbeatMs + leaseOptions.ttlSec * 1_000).toBeLessThan(ddrStartsAtMs);
    expect(finalHeartbeatMs + (leaseOptions.ttlSec + 60) * 1_000).toBeGreaterThan(ddrStartsAtMs);
    expect(getV9ExecutionDeadlineMs(scheduledTimeMs, 240_000)).toBe(ts("2026-07-26T12:26:00Z"));
    expect(getV9ExecutionDeadlineMs(ts("2026-07-26T12:29:00Z"), 240_000)).toBe(ts("2026-07-26T12:30:00Z"));
  });

  it("skips a late publication neutrally when floor plus settlement reserve cannot fit", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:22:00Z", 160_000);
    const fixture = dbWithFinishedCoreSlot();
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, V9_EXECUTION_WINDOW_POLICY.publication), run);
    expect(result).toMatchObject({ status: "skipped_neutral" });
    expect(JSON.parse(result.metadata!)).toMatchObject({
      reason: "v9-slot-window-too-short", remainingMs: 20_000, minimumRemainingMs: 25_000,
    });
    expect(leaseMocks.runCronWithLease).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("allows a compiler run longer than the former 60-second window", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:22:00Z");
    const fixture = dbWithFinishedCoreSlot();
    const run = abortableRun(70_000, 337);
    const pending = runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, { deadlineOffsetMs: 3 * 60_000 }), run);
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(pending).resolves.toMatchObject({ status: "ok", itemCount: 337 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("clamps a longer requested window to the next quarter boundary", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z");
    const fixture = dbWithFinishedCoreSlot();
    const pending = runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, { deadlineOffsetMs: 3 * 60_000 }), abortableRun(70_000, 1));
    const rejected = expect(pending).rejects.toMatchObject({
      name: "TimeoutError",
      message: "compute-safety-score-v9 exceeded its pre-quarter execution window",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(leaseMocks.runCronWithLease).toHaveBeenCalledWith(
      fixture.db,
      V9_MEMORY_LANE_LEASE_KEY,
      expect.any(Function),
      expect.objectContaining({ ttlSec: 90, heartbeatSec: 15 }),
    );
  });

  it.each([
    ["after a degraded same-version core slot with a current stablecoin publication",
      { state: "finished", result_status: "degraded", worker_version: "worker-v2" }, 335, true],
    ["from publication evidence when the parent core slot is not terminal",
      { state: "running", result_status: null, worker_version: "worker-v2" }, 337, false],
  ] as const)("admits V9 %s", async (_label, coreRow, itemCount, verifyBind) => {
    const scheduledTimeMs = atTime("2026-07-26T12:23:00Z");
    const fixture = dbWithCoreSlot(coreRow, { published_at: sec("2026-07-26T12:15:30Z") });
    const run = okRun(itemCount);
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs), run);
    expect(result).toMatchObject({ status: "ok", itemCount });
    expect(run).toHaveBeenCalledTimes(1);
    if (verifyBind) {
      const start = sec("2026-07-26T12:15:00Z"), end = sec("2026-07-26T12:30:00Z");
      expect(fixture.bind).toHaveBeenNthCalledWith(2, start, end, start, end);
    }
  });

  it.each([
    ["after a degraded core slot without a matching stablecoin publication",
      { state: "finished", result_status: "degraded", worker_version: "worker-v2" },
      { coreResultStatus: "degraded", degradedCorePublicationMatched: false }, false],
    ["neutrally when the core slot never reached a terminal state",
      { state: "running", result_status: null, worker_version: "worker-v2" }, null, true],
  ] as const)("skips V9 %s", async (_label, coreRow, expectedMeta, verifyBind) => {
    const scheduledTimeMs = atTime("2026-07-26T12:23:00Z");
    const fixture = dbWithCoreSlot(coreRow);
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs), run);
    expect(result.status).toBe("skipped_neutral");
    expect(result.productivity?.reason).toBe("v9-core-slot-not-ready");
    if (expectedMeta) expect(JSON.parse(result.metadata ?? "{}")).toMatchObject(expectedMeta);
    if (verifyBind) expect(fixture.bind).toHaveBeenCalledWith(sec("2026-07-26T12:15:00Z"));
    expect(run).not.toHaveBeenCalled();
  });

  it("proves absent-core Heavy admission is neutral before the producer callback", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:08:00Z");
    const fixture = dbWithCoreSlot(null);
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow({
      ...options(fixture.db, scheduledTimeMs, { deadlineOffsetMs: 180_000, minimumRemainingMs: 60_000 }),
      lane: "sync-v9-supply-attribution",
      currentSlotKey: "v9SupplyAttributionOffset",
    }, run);
    expect(result).toMatchObject({
      status: "skipped_neutral", itemCount: 0,
      productivity: { productive: false, reason: "v9-core-slot-not-ready" },
    });
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      reason: "v9-core-slot-not-ready", coreState: null, coreResultStatus: null,
      coreWorkerVersion: null, expectedWorkerVersion: "worker-v2",
      coreStablecoinsPublicationMatched: false, degradedCorePublicationMatched: false,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["worker-v1", "public-script-version"])("admits heavy V9 from current publication evidence despite core UUID %s", async (coreVersion) => {
    const scheduledTimeMs = atTime("2026-07-26T12:23:00Z");
    const fixture = dbWithCoreSlot(
      { state: "finished", result_status: "ok", worker_version: coreVersion },
      { published_at: sec("2026-07-26T12:15:30Z") },
    );
    const run = okRun(337);
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, { workerVersion: "heavy-script-version" }), run);
    expect(result).toMatchObject({ status: "ok", itemCount: 337 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    "twoHourlyDexDiscovery",
    "halfHourlyChartsOffset",
    "halfHourlyMintBurnExtended",
  ])("does not treat the active unrelated %s lane as a V9 blocker", async (unrelatedSlotKey) => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z");
    const { db, sqlite } = fixtures.open();
    const core = sec("2026-07-26T12:00:00Z");
    seedSlot(sqlite, "quarterHourly", core);
    seedSlot(sqlite, unrelatedSlotKey, core, "running", scheduledTimeMs / 1000);
    const run = okRun();
    const result = await runV9AfterCoreWithinWindow(options(db, scheduledTimeMs), run);
    expect(result).toMatchObject({ status: "ok", itemCount: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("blocks a prior active invocation of the same V9 schedule lane", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z");
    const fixture = dbWithFinishedCoreSlot();
    fixture.first.mockReset().mockResolvedValueOnce(OK_CORE).mockResolvedValueOnce(null).mockResolvedValueOnce({
      slot_key: "v9PublicationOffset",
      slot_started_at: sec("2026-07-26T11:59:00Z"),
      state: "running",
      updated_at: sec("2026-07-26T12:13:30Z"),
    });
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs), run);
    expect(result.status).toBe("skipped_neutral");
    expect(result.productivity?.reason).toBe("v9-competing-slot-active");
    expect(fixture.bind).toHaveBeenLastCalledWith("v9PublicationOffset", Math.floor(scheduledTimeMs / 1_000), sec("2026-07-26T12:00:00Z") - 6 * 60);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { lane: "compute-safety-score-v9", currentSlotKey: "v9PublicationOffset", minute: "22" },
    { lane: "sync-v9-supply-attribution", currentSlotKey: "v9SupplyAttributionOffset", minute: "23" },
  ])("skips $lane immediately without waiting when publication holds the memory lane", async ({ lane, currentSlotKey, minute }) => {
    const scheduledTimeMs = atTime(`2026-10-16T12:${minute}:00Z`);
    const fixture = dbWithFinishedCoreSlot();
    leaseMocks.runCronWithLease.mockResolvedValueOnce({ status: "skipped_locked" });
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow({
      ...options(fixture.db, scheduledTimeMs, { deadlineOffsetMs: 180_000, minimumRemainingMs: 60_000 }),
      lane, currentSlotKey,
    }, run);
    expect(result.status).toBe("skipped_neutral");
    expect(result.productivity?.reason).toBe("v9-memory-lane-active");
    expect(leaseMocks.runCronWithLease).toHaveBeenCalledTimes(1);
    expect(leaseMocks.runCronWithLease.mock.calls[0]?.[3]).not.toHaveProperty("acquisitionWait");
    expect(Date.now()).toBe(scheduledTimeMs + 1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("fails loudly when a completed memory-lane lease has no result", async () => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z");
    const fixture = dbWithFinishedCoreSlot();
    leaseMocks.runCronWithLease.mockResolvedValueOnce({ status: "ok" });
    await expect(runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs), vi.fn()))
      .rejects.toThrow("compute-safety-score-v9 lease completed without a result");
  });

  it.each([
    ["skips delayed delivery before reading D1 when the pre-quarter window is too short",
      25_000, {}, "skipped_neutral", "v9-slot-window-too-short"],
    ["fails closed before reading D1 when current Worker version metadata is unavailable",
      1_000, { workerVersion: null }, "degraded", "v9-worker-version-unavailable"],
  ] as const)("%s", async (_label, offsetMs, override, status, reason) => {
    const scheduledTimeMs = atTime("2026-07-26T12:14:00Z", offsetMs);
    const fixture = dbWithFinishedCoreSlot();
    const run = vi.fn();
    const result = await runV9AfterCoreWithinWindow(options(fixture.db, scheduledTimeMs, override), run);
    expect(result.status).toBe(status);
    expect(result.productivity?.reason).toBe(reason);
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("waitForV9MemoryLaneRelease", () => {
  it("waits without loading scheduled work until the V9 lane is released", async () => {
    atTime("2026-07-26T12:09:00Z", 0);
    const first = vi.fn().mockResolvedValueOnce({ lease_until: sec("2026-07-26T12:10:00Z") }).mockResolvedValueOnce(null);
    const bind = vi.fn(() => ({ first }));
    const pending = waitForV9MemoryLaneRelease(makeNoopD1({ prepare: vi.fn(() => ({ bind })) }));
    await vi.advanceTimersByTimeAsync(999);
    expect(first).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(first).toHaveBeenCalledTimes(2);
    expect(bind).toHaveBeenCalledWith(V9_MEMORY_LANE_LEASE_KEY, sec("2026-07-26T12:09:00Z"));
  });
});

describe("waitForInFlightV9InputCapture", () => {
  const captureLeaseDb = (...rows: Array<{ lease_until: number } | null | Error>) => {
    const first = vi.fn();
    for (const row of rows) {
      if (row instanceof Error) first.mockRejectedValueOnce(row);
      else first.mockResolvedValueOnce(row);
    }
    first.mockResolvedValue(rows.at(-1) instanceof Error ? null : rows.at(-1));
    const bind = vi.fn(() => ({ first }));
    return { db: makeNoopD1({ prepare: vi.fn(() => ({ bind })) }), first, bind };
  };
  const lease = { lease_until: sec("2026-12-08T14:05:00Z") };

  it("reads the committed input at once when no capture holds the prepare lease", async () => {
    const scheduledTimeMs = atTime("2026-12-08T13:52:00Z", 20_000);
    const { db, bind } = captureLeaseDb(null);
    await expect(waitForInFlightV9InputCapture(db, scheduledTimeMs + 180_000)).resolves.toEqual({ status: "idle", waitedMs: 0 });
    expect(bind).toHaveBeenCalledWith(V9_INPUT_CAPTURE_LEASE_JOB, sec("2026-12-08T13:52:20Z"));
  });

  it("waits for a :46 capture that commits 27 s into the :52 slot before reading input", async () => {
    const scheduledTimeMs = atTime("2026-12-08T13:52:00Z", 20_000);
    const { db, first } = captureLeaseDb(...Array.from({ length: 14 }, () => lease), null);
    const pending = waitForInFlightV9InputCapture(db, scheduledTimeMs + 180_000);
    await vi.advanceTimersByTimeAsync(28_000);
    await expect(pending).resolves.toEqual({ status: "settled", waitedMs: 28_000 });
    expect(first).toHaveBeenCalledTimes(15);
  });

  it("stops waiting at the compile reserve and proceeds on the committed input", async () => {
    const scheduledTimeMs = atTime("2026-12-08T13:52:00Z", 20_000);
    const deadlineMs = scheduledTimeMs + 180_000;
    const { db } = captureLeaseDb(lease);
    const pending = waitForInFlightV9InputCapture(db, deadlineMs);
    await vi.advanceTimersByTimeAsync(60_000);
    // 13:52:20 + 40 s = deadline (13:55:00) minus the 2-minute compile reserve.
    await expect(pending).resolves.toEqual({
      status: "still-active", waitedMs: deadlineMs - V9_INPUT_CAPTURE_SETTLE_COMPILE_RESERVE_MS - (scheduledTimeMs + 20_000),
    });
  });

  it("never fails the publisher on an unreadable lease, and honours cancellation", async () => {
    const scheduledTimeMs = atTime("2026-12-08T13:52:00Z", 20_000);
    const { db } = captureLeaseDb(lease, Object.assign(new Error("D1_ERROR"), { name: "D1Error" }));
    const pending = waitForInFlightV9InputCapture(db, scheduledTimeMs + 180_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({ status: "unknown", waitedMs: 2_000, code: "D1Error" });
    const controller = new AbortController();
    const aborted = waitForInFlightV9InputCapture(captureLeaseDb(lease).db, scheduledTimeMs + 180_000, controller.signal);
    const rejection = expect(aborted).rejects.toBeDefined();
    controller.abort(new DOMException("cancelled", "AbortError"));
    await vi.advanceTimersByTimeAsync(2_000);
    await rejection;
  });
});
