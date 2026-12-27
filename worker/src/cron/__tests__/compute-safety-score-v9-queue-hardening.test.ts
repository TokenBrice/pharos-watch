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
import { runChunkedV9EvalStep } from "../../lib/safety-score-v9/chunked-eval-pipeline";
import {
  finishV9Continuation, loadV9EvalRun, markV9EvalRunCompletedAndPrune, readV9EvalChunk,
  stopV9EvalRunAndPrune, V9_EVAL_CHUNK_MAX_JSON_BYTES,
} from "../../lib/safety-score-v9/chunked-eval-store";
import {
  deliverV9Continuation, insertSyntheticV9Exec, insertSyntheticV9Run, makePublishableV9Input,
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
