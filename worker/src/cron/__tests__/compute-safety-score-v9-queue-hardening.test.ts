import { deflateRawSync } from "node:zlib";
import { sha256Hex } from "@shared/lib/sha256";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";

const coverageFloor = vi.hoisted(() => ({ minRateableAssets: 3 }));
vi.mock("@shared/types/safety-score-v9-coverage", () => ({
  get V9_MINIMUM_RATEABLE_ASSETS() { return coverageFloor.minRateableAssets; },
}));

import { computeSafetyScoreV9 } from "../compute-safety-score-v9";
import { createNativeSafetyScoreV9CohortInput, FULL_REGISTRY_CLOCK_SEC } from "../../lib/__tests__/fixtures/safety-score-v9-full-registry-input";
import { handleV9Continuation, leaseLockedRetryDelaySec } from "../../handlers/v9-continuation";
import type { HeavyEnv } from "../../lib/env";
import { V9_MEMORY_LANE_LEASE_KEY } from "../../lib/v9-slot-window";
import { runChunkedV9EvalStep } from "../../lib/safety-score-v9/chunked-eval-pipeline";
import {
  finishV9Continuation, loadV9EvalRun, markV9EvalRunCompletedAndPrune, readV9EvalChunk,
  stopV9EvalRunAndPrune, V9_EVAL_CHUNK_MAX_JSON_BYTES,
} from "../../lib/safety-score-v9/chunked-eval-store";
import {
  countRows, deliverV9Continuation, insertSyntheticV9Exec, insertSyntheticV9Run, makePublishableV9Input,
  prepareV9SeedPayload, seedPreparedV9Db, V9_QUEUE_TEST_WORKER_META, V9_QUEUE_TEST_WORKER_VERSION,
} from "../../test-helpers/v9-queue-harness";

const COHORT_IDS = ["usdc-circle", "usds-sky", "susds-sky", "buidl-blackrock"] as const;
const COHORT_INPUT = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, FULL_REGISTRY_CLOCK_SEC + 16 * 60));
let cachedSeed: ReturnType<typeof prepareV9SeedPayload> | null = null;
const seedDb = (db: D1Database) => (cachedSeed ??= prepareV9SeedPayload(COHORT_INPUT)).then((p) => seedPreparedV9Db(db, p));

async function seedRun(db: D1Database, maxChunkAssets = 2) {
  let first: V9ContinuationMessage | undefined;
  await computeSafetyScoreV9(db, undefined, undefined, {
    queueMode: "on", deferPublicMaterialization: true, maxChunkAssets, slotStartedAt: Math.floor(Date.now() / 1_000),
    sourceInvocationId: "test:seed", workerMetadata: V9_QUEUE_TEST_WORKER_META, onContinuation: (m) => { first = m; },
  });
  return first!;
}

function injectLostAck(db: D1Database, minStatements: number) {
  const batch = db.batch.bind(db);
  let fired = false;
  db.batch = (async (statements: D1PreparedStatement[]) => {
    if (!fired && statements.length >= minStatements) {
      fired = true;
      await batch(statements);
      throw new Error("Network connection lost");
    }
    return batch(statements);
  }) as D1Database["batch"];
  return () => fired;
}

const fixtures = createLatestSchemaFixtureTracker();
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(COHORT_INPUT.updatedAt * 1_000); });
afterEach(() => { fixtures.closeAll(); coverageFloor.minRateableAssets = 3; vi.restoreAllMocks(); });

describe("Safety Score V9 queue lost-ack readbacks", () => {
  it("still hands off an Eval advance whose acknowledgement was lost, and a losing batch writes nothing", async () => {
    const { db, sqlite } = fixtures.open();
    await seedDb(db);
    const first = await seedRun(db);
    const stale = (await loadV9EvalRun(db, first.runId))!;
    const fired = injectLostAck(db, 5);
    const { sent } = await deliverV9Continuation(db, first);
    expect([fired(), sent[0]?.chunkIndex]).toEqual([true, 1]);
    const chunks = () => sqlite.prepare("SELECT * FROM v9_eval_chunks ORDER BY 1, 2, 3, 4").all();
    const prior = chunks();
    // Same generation and epoch, so only the shared stage/index precondition can reject the stale replay.
    sqlite.prepare("UPDATE v9_eval_runs SET execution_generation = ?").run(stale.execution_generation);
    await expect(runChunkedV9EvalStep(db, stale, "stale", {
      workerVersion: V9_QUEUE_TEST_WORKER_VERSION, deadlineMs: Date.now() + 60_000,
    })).rejects.toThrow(/lost ownership/);
    expect(chunks()).toEqual(prior);
  });

  it("confirms a stop, a completion and a finish whose acknowledgements were lost", async () => {
    const { db, sqlite } = fixtures.open();
    await seedDb(db);
    const first = await seedRun(db);
    const generation = first.executionGeneration, nowSec = COHORT_INPUT.clockSec;
    let fired = injectLostAck(db, 2);
    expect([await stopV9EvalRunAndPrune(db, first.runId, "stop", nowSec, undefined,
      { expectedGeneration: generation, expectedQuarantineEpoch: 0 }), fired()]).toEqual([true, true]);
    sqlite.exec("UPDATE v9_eval_runs SET state = 'active'");
    fired = injectLostAck(db, 2);
    expect([await markV9EvalRunCompletedAndPrune(db, { runId: first.runId, expectedGeneration: generation,
      publicationGenerationId: null, payloadSha256: null, nowSec }), fired()]).toEqual([true, true]);

    await insertSyntheticV9Exec(db, first, "lost", "running", null, 1_000);
    let writes = 0;
    const faulty = createSqliteD1(sqlite, { rowsWritten: () => { writes++; throw new Error("Network connection lost"); } });
    expect(await finishV9Continuation(faulty, { ...first, deliveryId: "lost", owner: "prev-owner" } as never, "ok", null, {})).toBe(true);
    expect(writes).toBe(1);
  });
});

describe("Safety Score V9 Queue lease-locked redelivery", () => {
  it.each([
    ["no blocker row", null, 60],
    ["no blocker evidence", undefined, 60],
    ["no expiry", {}, 60],
    ["an unreadable expiry", { leaseUntil: Number.NaN }, 60],
    ["an expiry long past", { leaseUntil: 1 }, 60],
    ["an expiry this second", { leaseUntil: 1_000_000 }, 60],
    ["the last floored expiry", { leaseUntil: 1_000_059 }, 60],
    ["the first expiry above the floor", { leaseUntil: 1_000_060 }, 61],
    ["a full 210 s lease", { leaseUntil: 1_000_210 }, 211],
    ["a fractional expiry", { leaseUntil: 1_000_100.5 }, 102],
    ["the last unclamped expiry", { leaseUntil: 1_086_399 }, 86_400],
    ["a lease renewed far ahead", { leaseUntil: 9_000_000 }, 86_400],
  ])("bounds the retry delay for %s", (_kind, blockedBy, expected) => {
    expect(leaseLockedRetryDelaySec(blockedBy as { leaseUntil: number } | null | undefined, 1_000_000)).toBe(expected);
  });

  it("outlasts a dead consumer's lease, then runs the delivery once and acks its stale copy", async () => {
    const { db, sqlite } = fixtures.open();
    await seedDb(db);
    const first = await seedRun(db);
    const nowSec = Math.floor(Date.now() / 1000);
    const lockLane = (leaseUntil: number) => sqlite.prepare(`INSERT OR REPLACE INTO cron_leases
      (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES (?, 'dead-consumer', ?, ?, ?)`)
      .run(V9_MEMORY_LANE_LEASE_KEY, leaseUntil, nowSec, nowSec);
    const lockedDelivery = async (id: string, attempts: number) => {
      const ack = vi.fn(), retry = vi.fn();
      await handleV9Continuation({ delivery: { id, attempts, ack, retry } as unknown as Message<unknown>, message: first },
        { DB: db } as unknown as HeavyEnv, { waitUntil: vi.fn() } as unknown as ExecutionContext, Date.now());
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledOnce();
      return (retry.mock.calls[0]![0] as { delaySeconds: number }).delaySeconds;
    };
    const executions = () => countRows(db, "SELECT COUNT(*) AS c FROM v9_eval_queue_executions");
    const at = (seconds: number) => vi.spyOn(Date, "now").mockReturnValue((nowSec + seconds) * 1000);

    lockLane(nowSec + 210);
    const before = await loadV9EvalRun(db, first.runId);
    const delay = await lockedDelivery("locked", 1);
    expect(delay).toBe(211);
    // Acquisition is strict, so the expiry second itself is still locked and falls back to the floor.
    at(delay - 1);
    expect(await lockedDelivery("locked", 2)).toBe(60);
    expect([await executions(), await loadV9EvalRun(db, first.runId)]).toEqual([0, before]);

    at(delay);
    const redelivered = await deliverV9Continuation(db, first, { deliveryId: "locked", attempts: 2 });
    expect(redelivered).toMatchObject({ acked: true, retried: false, sent: [{ stage: "eval", chunkIndex: 1 }] });
    expect(await executions()).toBe(1);

    // A stale copy also waits behind the lock, but stays fenced once the lane is free.
    lockLane(nowSec + delay + 90);
    expect(await lockedDelivery("stale", 1)).toBe(91);
    at(delay + 91);
    expect(await deliverV9Continuation(db, first, { deliveryId: "stale", attempts: 2 }))
      .toEqual({ acked: true, retried: false, sent: [] });
    expect(await executions()).toBe(1);
  });
});

describe("Safety Score V9 Queue diagnostics and replay integrity", () => {
  it.each(["published", "held"])("records %s Commit evidence on the cron run", async (state) => {
    const { db } = fixtures.open();
    await seedDb(db);
    if (state === "held") coverageFloor.minRateableAssets = COHORT_IDS.length + 1;
    const first = await seedRun(db, COHORT_IDS.length);
    const [commit] = (await deliverV9Continuation(db, first)).sent;
    expect(commit?.stage).toBe("commit");
    expect((await deliverV9Continuation(db, commit)).acked).toBe(true);
    const row = await db.prepare("SELECT metadata FROM cron_runs WHERE idempotency_key = ?")
      .bind(`v9-queue-commit:${first.runId}`).first<{ metadata: string }>();
    expect(JSON.parse(row!.metadata)).toMatchObject(state === "held" ? {
      outputPublishedAt: null, coverageFloorVerdicts: expect.stringContaining("minimum-rateable-assets:"),
      captureArchive: { reason: "publication-held" },
    } : {
      outputPublishedAt: COHORT_INPUT.clockSec, coverageFloorVerdicts: expect.stringContaining("active-result-count:pass"),
      laneCertificateWarnings: expect.any(Array), bridgeJoinDiagnostics: expect.objectContaining({ assetCount: expect.any(Number) }),
      captureArchive: { reason: "archive-binding-unavailable" },
    });
  });

  it("rejects a checksum-valid chunk that exceeds the decompressed byte ceiling", async () => {
    const { db, sqlite } = fixtures.open();
    const runId = "oversized", now = COHORT_INPUT.clockSec;
    await insertSyntheticV9Run(db, runId, now, COHORT_INPUT.registryFingerprint);
    const payload = deflateRawSync("0" + " ".repeat(V9_EVAL_CHUNK_MAX_JSON_BYTES)).toString("base64");
    sqlite.prepare(`INSERT INTO v9_eval_chunks
      (run_id, chunk_kind, chunk_index, encoding, payload, payload_bytes, payload_sha256, created_at)
      VALUES (?, 'fact_shard', 0, 'deflate-base64', ?, ?, ?, ?)`).run(runId, payload, payload.length, sha256Hex(payload), now);
    await expect(readV9EvalChunk(db, { runId, chunkKind: "fact_shard", chunkIndex: 0, quarantineEpoch: 0 }))
      .rejects.toThrow(/larger than|byte ceiling/);
  });
});
