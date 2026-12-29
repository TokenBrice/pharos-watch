import { DatabaseSync } from "node:sqlite";
import { createReportCardEvidenceJournalV1 } from "@shared/lib/report-card-evidence-journal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "@shared/types/safety-score-cache-keys";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY } from "@shared/types/report-cards-v9-materialization";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";

const coverageFloor = vi.hoisted(() => ({ minRateableAssets: 3 }));
vi.mock("@shared/types/safety-score-v9-coverage", () => ({
  get V9_MINIMUM_RATEABLE_ASSETS() { return coverageFloor.minRateableAssets; },
}));

import { computeSafetyScoreV9 } from "../compute-safety-score-v9";
import { createNativeSafetyScoreV9CohortInput, FULL_REGISTRY_CLOCK_SEC } from "../../lib/__tests__/fixtures/safety-score-v9-full-registry-input";
import { resumeActiveChunkedV9Evaluation, runChunkedV9CommitStep, runChunkedV9EvalStep, seedChunkedV9Evaluation } from "../../lib/safety-score-v9/chunked-eval-pipeline";
import { partitionV9DependencyChunks } from "../../lib/safety-score-v9/chunked-eval-plan";
import {
  cleanupAbandonedV9EvalRunsOnOffMode, encodeV9EvalChunkParts, loadV9EvalRun,
  markV9EvalRunCompletedAndPrune, readV9EvalChunk, sweepStaleV9EvalRuns,
  V9_EVAL_CHUNK_MAX_ROW_BYTES, writeV9EvalChunk,
} from "../../lib/safety-score-v9/chunked-eval-store";
import { ALERT_SAFETY_V9_SOURCE_CACHE_KEY } from "../../lib/alert-safety-source-cache";
import { compileSafetyScoreV9AssetSlice, compileSafetyScoreV9FactSetFromExtensionSource } from "../../lib/safety-score-v9/fact-set";
import { createV9FactSetAssetValidator } from "@shared/lib/safety-score-v9/compile";
import { createSafetyScoreV9BaselineExtensionSource } from "../../lib/safety-score-v9/extension";
import { withNormalizedV9JournalProjections } from "../../lib/safety-score-v9/native-input";
import { recoverSafetyScoreV9PublicMaterialization } from "../../lib/safety-score-v9/publication-materialization";
import * as materialization from "../../lib/report-cards-v9-materialization";
import { loadSafetyScoreV9FailedPublicationAttempt } from "../../lib/safety-score-v9/publication-attempts";
import { loadSafetyScoreV9PublicationHealth } from "../../lib/safety-score-v9/publication-health";
import {
  loadSafetyScoreV9Publication,
  loadSafetyScoreV9PublicationIdentityEnvelope,
} from "../../lib/safety-score-v9/publication-store";
import {
  parseSafetyScoreV9PublicationProvenance,
  SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY,
} from "../../lib/safety-score-v9/publication-provenance";
import { projectSafetyScoreV9PublicationToPublicSnapshot } from "../../lib/report-cards-v9-projection";
import * as supplyAttrGen from "../../lib/safety-score-v9/supply-attribution-generation";
import * as captureArchive from "../../lib/safety-score-v9/capture-archive";
import { V9_CONTINUATION_CONNECTION_BUDGET } from "@shared/lib/v9-continuation-budget";
import {
  countRows, deliverV9Continuation as deliver, insertSyntheticV9Exec, insertSyntheticV9Run, makePublishableV9Input,
  prepareV9SeedPayload, seedPreparedV9Db, V9_QUEUE_TEST_WORKER_META, V9_QUEUE_TEST_WORKER_VERSION,
} from "../../test-helpers/v9-queue-harness";

const COHORT_IDS = ["usdc-circle", "usds-sky", "susds-sky", "buidl-blackrock"] as const;
const COHORT_INPUT = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, FULL_REGISTRY_CLOCK_SEC + 16 * 60));
const FRESH_COHORT_INPUT = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, COHORT_INPUT.clockSec + 5_400));
let cachedSeed: ReturnType<typeof prepareV9SeedPayload> | null = null;
let cachedFreshSeed: ReturnType<typeof prepareV9SeedPayload> | null = null;
const seedDb = (db: D1Database) => (cachedSeed ??= prepareV9SeedPayload(COHORT_INPUT)).then((p) => seedPreparedV9Db(db, p));

// Immutable serialized SQLite checkpoints built lazily once per suite. Each
// test deserializes its own independent :memory: DatabaseSync copy, preserving
// zero cross-test state mutation while avoiding repeated Seed + Eval passes.
interface SqliteCheckpoint<TMeta = undefined> {
  readonly bytes: Uint8Array;
  readonly meta: TMeta;
}

const openCheckpointDbs = new Set<DatabaseSync>();
function cloneCheckpoint<TMeta>(checkpoint: SqliteCheckpoint<TMeta>) {
  const sqlite = new DatabaseSync(":memory:");
  openCheckpointDbs.add(sqlite);
  try {
    sqlite.deserialize(checkpoint.bytes);
    return { sqlite, db: createSqliteD1(sqlite), meta: structuredClone(checkpoint.meta) };
  } catch (error) {
    sqlite.close();
    openCheckpointDbs.delete(sqlite);
    throw error;
  }
}

let seededCheckpointPromise: Promise<SqliteCheckpoint> | null = null;
function getSeededCheckpoint(): Promise<SqliteCheckpoint> {
  return (seededCheckpointPromise ??= (async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      await seedDb(db);
      return { bytes: sqlite.serialize(), meta: undefined };
    } finally {
      sqlite.close();
    }
  })());
}

async function openSeededFixture() {
  const { db, sqlite } = cloneCheckpoint(await getSeededCheckpoint());
  return { db, sqlite };
}

let postSeed3960CheckpointPromise: Promise<SqliteCheckpoint<V9ContinuationMessage>> | null = null;
function getPostSeed3960Checkpoint(): Promise<SqliteCheckpoint<V9ContinuationMessage>> {
  return (postSeed3960CheckpointPromise ??= (async () => {
    const { db, sqlite } = cloneCheckpoint(await getSeededCheckpoint());
    openCheckpointDbs.delete(sqlite);
    const spy = vi.spyOn(Date, "now").mockReturnValue((COHORT_INPUT.updatedAt + 3_960) * 1_000);
    try {
      const { first } = await seedRun(db, 4);
      return { bytes: sqlite.serialize(), meta: structuredClone(first) };
    } finally {
      spy.mockRestore();
      sqlite.close();
    }
  })());
}

let postEvalCommit3960CheckpointPromise: Promise<SqliteCheckpoint<V9ContinuationMessage>> | null = null;
function getPostEvalCommit3960Checkpoint(): Promise<SqliteCheckpoint<V9ContinuationMessage>> {
  return (postEvalCommit3960CheckpointPromise ??= (async () => {
    const { db, sqlite, meta: first } = cloneCheckpoint(await getPostSeed3960Checkpoint());
    openCheckpointDbs.delete(sqlite);
    const spy = vi.spyOn(Date, "now").mockReturnValue((COHORT_INPUT.updatedAt + 3_960) * 1_000);
    try {
      const commit = await advanceToCommit(db, first);
      return { bytes: sqlite.serialize(), meta: structuredClone(commit) };
    } finally {
      spy.mockRestore();
      sqlite.close();
    }
  })());
}

let postEvalCommit0CheckpointPromise: Promise<SqliteCheckpoint<V9ContinuationMessage>> | null = null;
function getPostEvalCommit0Checkpoint(): Promise<SqliteCheckpoint<V9ContinuationMessage>> {
  return (postEvalCommit0CheckpointPromise ??= (async () => {
    const { db, sqlite } = cloneCheckpoint(await getSeededCheckpoint());
    openCheckpointDbs.delete(sqlite);
    const spy = vi.spyOn(Date, "now").mockReturnValue(COHORT_INPUT.updatedAt * 1_000);
    try {
      const commit = await advanceToCommit(db, (await seedRun(db, COHORT_IDS.length, "test:post-eval-0")).first);
      return { bytes: sqlite.serialize(), meta: structuredClone(commit) };
    } finally {
      spy.mockRestore();
      sqlite.close();
    }
  })());
}

async function openPostSeedAt3960() {
  const { db, sqlite, meta: first } = cloneCheckpoint(await getPostSeed3960Checkpoint());
  atAge(3_960);
  return { db, sqlite, first };
}

async function openReadyCommit() {
  const { db, sqlite, meta: commit } = cloneCheckpoint(await getPostEvalCommit3960Checkpoint());
  atAge(3_960);
  return { db, sqlite, commit };
}

async function openReadyCommitAt0() {
  const { db, sqlite, meta: commit } = cloneCheckpoint(await getPostEvalCommit0Checkpoint());
  atAge(0);
  return { db, sqlite, commit };
}

async function seedRun(db: D1Database, maxChunkAssets = 2, sourceInvocationId = "test:seed", deferPublicMaterialization = true) {
  let first: V9ContinuationMessage | undefined;
  const res = await computeSafetyScoreV9(db, undefined, undefined, {
    queueMode: "on", deferPublicMaterialization, maxChunkAssets, slotStartedAt: Math.floor(Date.now() / 1_000),
    sourceInvocationId, workerMetadata: V9_QUEUE_TEST_WORKER_META, onContinuation: (m) => { first = m; },
  });
  return { res, first: first! };
}

function atAge(seconds: number) {
  vi.spyOn(Date, "now").mockReturnValue((COHORT_INPUT.updatedAt + seconds) * 1_000);
}

async function advanceToCommit(db: D1Database, message: V9ContinuationMessage) {
  while (message.stage === "eval") {
    const delivery = await deliver(db, message);
    if (!delivery.sent[0]) throw new Error("Eval did not produce a continuation");
    message = delivery.sent[0]!;
  }
  if (message.stage !== "commit") throw new Error("Missing Commit handoff");
  return message;
}

async function prepareFresh(db: D1Database) {
  await seedPreparedV9Db(db, await (cachedFreshSeed ??= prepareV9SeedPayload(FRESH_COHORT_INPUT)));
  atAge(5_760);
  return FRESH_COHORT_INPUT;
}

async function secondChance(db: D1Database, publicationGenerationId: string | null = null) {
  let next: V9ContinuationMessage | undefined;
  const result = await computeSafetyScoreV9(db, undefined, undefined, {
    queueMode: "on", isSecondChance: true, workerMetadata: V9_QUEUE_TEST_WORKER_META,
    executionWindow: { deadlineMs: Date.now() + 180_000, minimumRemainingMs: 25_000, slotStartedAtSec: Date.now() / 1000,
      secondChance: { kind: "compute", publicationGenerationId } },
    onContinuation: (m) => { next = m; },
  });
  return { result, next };
}

function injectCommitFault(db: D1Database, runId: string, fault: "takeover" | "lost-ack" | "post-commit") {
  const batch = db.batch.bind(db);
  let fired = false;
  db.batch = (async (statements: D1PreparedStatement[]) => {
    if (!fired && fault === "post-commit" && statements.length >= 3 &&
        await db.prepare("SELECT 1 FROM cache WHERE key = ?").bind(SAFETY_SCORE_V9_CACHE_KEYS.publication).first()) {
      fired = true;
      throw new Error("sim-crash-before-transition");
    }
    if (!fired && fault !== "post-commit" && statements.length >= 8) {
      fired = true;
      if (fault === "takeover") {
        await db.prepare("UPDATE v9_eval_runs SET execution_owner = 'other', execution_generation = execution_generation + 1 WHERE run_id = ?").bind(runId).run();
      } else {
        await batch(statements);
        throw new Error("commit acknowledgement lost");
      }
    }
    return batch(statements);
  }) as D1Database["batch"];
  return () => fired;
}

async function readCommitEvidence(db: D1Database, runId: string) {
  const [chunkMat, runRow, cronRow, headRow, surfaceRow] = await Promise.all([
    db.prepare("SELECT value FROM cache WHERE key = ?").bind(V9_PUBLIC_MATERIALIZATION_CACHE_KEY).first<{ value: string }>(),
    loadV9EvalRun(db, runId),
    db.prepare("SELECT status, productive, publication_count, item_count, metadata FROM cron_runs WHERE idempotency_key = ?").bind(`v9-queue-commit:${runId}`).first<{ status: string; productive: number; publication_count: number; item_count: number; metadata: string }>(),
    db.prepare("SELECT last_outcome, last_productive_item_count, last_publication_at FROM worker_producer_heads WHERE job = 'compute-safety-score-v9'").first(),
    db.prepare("SELECT generation_id, published_at, state FROM surface_publication_generations WHERE surface = 'safety-score-v9'").first(),
  ]);
  return { chunkMat, runRow, cronRow, headRow, surfaceRow };
}

const seedFence = { executionGeneration: 1, expectedQuarantineEpoch: 0 };
const fixtures = createLatestSchemaFixtureTracker();
beforeEach(() => { atAge(0); });
afterEach(() => {
  fixtures.closeAll();
  for (const sqlite of openCheckpointDbs) {
    if (sqlite.isOpen) sqlite.close();
    openCheckpointDbs.delete(sqlite);
  }
  coverageFloor.minRateableAssets = 3;
  vi.restoreAllMocks();
});

async function confirmSelection(db: D1Database, message: V9ContinuationMessage) {
  expect(message?.stage).toBe("materialize");
  expect((await deliver(db, message)).acked).toBe(true);
  const generation = (await loadSafetyScoreV9PublicationHealth(db))?.acceptedPublicationGenerationId;
  expect(generation).toBeTruthy();
  expect((await loadV9EvalRun(db, message.runId))?.publication_generation_id).toBe(generation);
  expect(await db.prepare("SELECT json_extract(value, '$.publicationGenerationId') AS generation FROM cache WHERE key = ?")
    .bind(V9_PUBLIC_MATERIALIZATION_CACHE_KEY).first()).toEqual({ generation });
}

const queueOptions = () => ({
  workerVersion: V9_QUEUE_TEST_WORKER_VERSION, deadlineMs: Date.now() + 60_000,
});

describe("Safety Score V9 ADR-26 chunked Queue evaluation", () => {
  it.each(["eval", "commit"])("retries an unreadable DEX generation during %s without losing the capture", async (stage) => {
    const { db, message } = stage === "eval"
      ? await openPostSeedAt3960().then(({ db, first }) => ({ db, message: first }))
      : await openReadyCommit().then(({ db, commit }) => ({ db, message: commit }));
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM dex_liquidity")) throw new Error("Network connection lost");
      return prepare(sql);
    });
    const failed = await deliver(db, message);
    spy.mockRestore();
    expect(failed).toEqual({ acked: false, retried: true, sent: [] });
    const retry = await deliver(db, message, { attempts: 2 });
    expect(retry.acked).toBe(true);
    const next = retry.sent[0]!;
    await confirmSelection(db, stage === "eval" ? (await deliver(db, next)).sent[0]! : next);
  });

  it.each([4_500, 4_501])("rechecks a lagging capture after %i seconds before Queue Commit", async (age) => {
    const { db, sqlite, commit } = await openReadyCommit();
    sqlite.prepare("UPDATE cache SET updated_at = ? WHERE key = 'stablecoins'").run(COHORT_INPUT.updatedAt + 900);
    atAge(age);
    const delivery = await deliver(db, commit);
    expect(delivery.acked).toBe(true);
    if (age === 4_501) {
      expect((await loadV9EvalRun(db, commit.runId))?.failure_reason).toBe("stablecoins-capture-out-of-budget");
      expect(await loadSafetyScoreV9PublicationHealth(db)).toBeNull();
    } else {
      atAge(5_760);
      expect((await deliver(db, commit)).sent).toEqual([]);
      await confirmSelection(db, delivery.sent[0]!);
    }
  });

  it("resumes the latest stablecoins generation beyond the lag allowance, but rejects DEX drift", async () => {
    const { db, sqlite, first } = await openPostSeedAt3960();
    atAge(5_760);
    const { next } = await secondChance(db);
    expect(next).toMatchObject({ runId: first.runId, stage: "commit" });
    sqlite.exec("UPDATE dex_liquidity SET updated_at = updated_at + 1");
    await deliver(db, next!);
    expect(await loadSafetyScoreV9PublicationHealth(db)).toBeNull();
  });

  it("discards a still-fresh Eval when the exact capture changes", async () => {
    const { db, first } = await openPostSeedAt3960();
    const replacement = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, COHORT_INPUT.clockSec + 900));
    await seedPreparedV9Db(db, await prepareV9SeedPayload(replacement));
    const { next } = await secondChance(db);
    expect(await loadV9EvalRun(db, first.runId)).toMatchObject({
      state: "superseded", failure_reason: "base-v9-exact-identity-mismatch",
    });
    expect((await loadV9EvalRun(db, next!.runId))?.base_input_generation_id).toBe(replacement.baseInputGenerationId);
  });

  it("leaves failed :38 materialization for its own generation when :52 elects fresh compute", async () => {
    const { db, commit: ready } = await openReadyCommit();
    const pending = (await deliver(db, ready)).sent[0]!;
    const old = (await loadV9EvalRun(db, pending.runId))!.publication_generation_id;
    atAge(4_920);
    vi.spyOn(materialization, "materializeV9AcceptedPublication").mockRejectedValueOnce(new Error("staging failed"));
    const retry = await recoverSafetyScoreV9PublicMaterialization(db, new AbortController().signal, Date.now() + 60_000,
      { skipPriorFailedGeneration: true });
    expect(retry.status).toBe("degraded");
    await prepareFresh(db);
    const { next } = await secondChance(db, old);
    expect(next?.stage).toBe("eval");
    const commit = await advanceToCommit(db, next!);
    const fresh = (await deliver(db, commit)).sent[0]!;
    expect((await loadV9EvalRun(db, commit.runId))?.publication_generation_id).not.toBe(old);
    expect((await deliver(db, pending)).sent).toEqual([]);
    await confirmSelection(db, fresh);
  });

  it("replaces a lost :22 Commit with the :46 capture at :52", async () => {
    const { db, sqlite, commit: lost } = await openReadyCommit();
    sqlite.prepare("UPDATE cache SET updated_at = ? WHERE key = 'stablecoins'").run(COHORT_INPUT.updatedAt + 3_600);
    const fresh = await prepareFresh(db);
    const { next } = await secondChance(db);
    expect(next?.stage).toBe("eval");
    expect(await loadV9EvalRun(db, lost.runId)).toMatchObject({
      state: "superseded", failure_reason: "stablecoins-capture-out-of-budget",
    });
    expect(await loadSafetyScoreV9PublicationHealth(db)).toBeNull();
    expect((await deliver(db, lost)).sent).toEqual([]);
    const commit = await advanceToCommit(db, next!);
    await confirmSelection(db, (await deliver(db, commit)).sent[0]!);
    expect((await loadV9EvalRun(db, next!.runId))?.base_input_generation_id).toBe(fresh.baseInputGenerationId);
  });

  it.each(["takeover", "lost-ack"] as const)("settles the exact acceptance batch after %s", async (fault) => {
    const { db, sqlite, commit } = await openReadyCommit();
    const snapshot = () => sqlite.prepare("SELECT key, value, updated_at FROM cache ORDER BY key").all();
    const prior = snapshot();
    const fired = injectCommitFault(db, commit.runId, fault);
    const delivery = await deliver(db, commit);
    expect(fired()).toBe(true);
    if (fault === "takeover") {
      expect(snapshot()).toEqual(prior);
      expect((await loadV9EvalRun(db, commit.runId))?.execution_owner).toBe("other");
    } else {
      await confirmSelection(db, delivery.sent[0]!);
    }
  });

  it("rejects pending reserve evidence hashes in monolithic compilation, Seed and Eval", async () => {
    const { db } = fixtures.open();
    const id = "lusd-liquity";
    const input = makePublishableV9Input(createNativeSafetyScoreV9CohortInput([id]));
    const clockSec = input.clockSec;
    const fixedInput = withNormalizedV9JournalProjections({
      ...input, liveReserveMap: {}, liveReserveProvenanceMap: {},
      evidenceJournalById: { [id]: [createReportCardEvidenceJournalV1({
        schemaVersion: 1, lane: "reserve", assetId: id, attemptId: "pending-test", sourceId: "reserve-test",
        sourceOriginClass: "onchain-observation", attemptCode: "reserve.collector.attempted",
        admissionCode: "reserve.admission.rejected-upstream", fallbackCode: "reserve.fallback.unavailable",
        attemptedAtSec: clockSec, completedAtSec: clockSec, sourceTimestampSec: null, sourceBlock: null,
        contentSha256: "0".repeat(64), sidecarMaterializationSha256: null,
      })] },
    });
    const message = "V9 publication evidence cannot retain a pending research hash";
    expect(() => compileSafetyScoreV9FactSetFromExtensionSource(fixedInput, createSafetyScoreV9BaselineExtensionSource(fixedInput))).toThrow(message);
    await expect(seedChunkedV9Evaluation({
      db, fixedInput, transferMaterialityGeneration: null, slotStartedAt: clockSec,
      sourceInvocationId: "test:pending", workerVersion: V9_QUEUE_TEST_WORKER_VERSION, deferPublicMaterialization: true, maxChunkAssets: 4,
    })).rejects.toThrow(message);
    await seedPreparedV9Db(db, await prepareV9SeedPayload(input));
    const { first } = await seedRun(db, 4, "test:eval-pending");
    await writeV9EvalChunk(db, {
      fence: seedFence, runId: first.runId, chunkKind: "run_context", chunkIndex: 1, quarantineEpoch: 0, value: { schemaVersion: 1, fixedInput }, createdAt: clockSec,
    });
    await expect(runChunkedV9EvalStep(db, (await loadV9EvalRun(db, first.runId))!, "test:pending", queueOptions())).rejects.toThrow(message);

    // Eval slice admission rejects extension registry fingerprint mismatch and preserves cohort asset indices.
    const two = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(["usdc-circle", "usdt-tether"]));
    const compiledTwo = compileSafetyScoreV9FactSetFromExtensionSource(two, createSafetyScoreV9BaselineExtensionSource(two));
    const { assets: twoAssets, v9FactSetDigest: _digest, ...twoHeader } = compiledTwo.factSet;
    const mismatchSource = createSafetyScoreV9BaselineExtensionSource(two);
    const mismatchExt = { ...mismatchSource.extension, registryFingerprint: "f".repeat(64) };
    expect(() => [...compileSafetyScoreV9AssetSlice(two, { ...mismatchSource, extension: mismatchExt }, twoHeader, ["usdc-circle"], new Map())])
      .toThrow(/registry fingerprint/i);
    const { validateAsset } = createV9FactSetAssetValidator({ ...twoHeader, sourceFingerprints: { ...twoHeader.sourceFingerprints, dex: { ...twoHeader.sourceFingerprints.dex, generationId: "dex:mismatch" } } });
    expect(() => validateAsset(twoAssets[1]!)).toThrow(/"assets",\s*1/s);
  });

  it("matches monolithic publication across cross-chunk upstreams, cleans N6 rollback, recovers N3 crash, records N4 evidence, and checks SCC partitioning", async () => {
    const [mono, chunk] = await Promise.all([openSeededFixture(), openSeededFixture()]);

    const nowSec = Math.floor(Date.now() / 1_000);
    expect(await cleanupAbandonedV9EvalRunsOnOffMode(mono.db, nowSec, nowSec * 1_000)).toEqual({ abortedRunIds: [], reconciledExecutions: 0 });
    // maxChunkAssets=1 forces cross-chunk upstream_state handoff from usds-sky -> susds-sky.
    const { res: seedRes, first } = await seedRun(chunk.db, 1, "test:seed:cohort");
    expect((JSON.parse(seedRes.metadata!) as { mode: string }).mode).toBe("queue-seed");

    await insertSyntheticV9Run(mono.db, "rollback-run", nowSec, COHORT_INPUT.registryFingerprint, { evalDigest: first.evaluationBuildDigest });
    await writeV9EvalChunk(mono.db, { fence: seedFence, runId: "rollback-run", chunkKind: "fact_shard", chunkIndex: 0, quarantineEpoch: 0, value: { a: 1 }, createdAt: nowSec });
    await insertSyntheticV9Exec(mono.db, { ...first, runId: "rollback-run" }, "expired-exec", "running", null, 1_000);
    expect(await deliver(mono.db, { ...first, runId: "rollback-run" }, { mode: "off" })).toEqual({ acked: true, retried: false, sent: [] });
    const monoRes = await computeSafetyScoreV9(mono.db, undefined, undefined, { queueMode: "off", deferPublicMaterialization: true, workerMetadata: V9_QUEUE_TEST_WORKER_META });
    expect((JSON.parse(monoRes.metadata!) as { publication: { status: string } }).publication.status).toBe("published");
    expect((await loadV9EvalRun(mono.db, "rollback-run"))?.failure_reason).toBe("off-mode-rollback-aborted");
    expect(await countRows(mono.db, "SELECT COUNT(*) AS c FROM v9_eval_chunks WHERE run_id = 'rollback-run'")).toBe(0);
    expect(await mono.db.prepare("SELECT state, result_status, failure_reason FROM v9_eval_queue_executions WHERE delivery_id = 'expired-exec'").first())
      .toEqual({ state: "finished", result_status: "error", failure_reason: "off-mode-rollback-reconciled" });

    let maxBytes = 0;
    let cur: V9ContinuationMessage | undefined = first;
    let evals = 0;
    while (cur && cur.stage === "eval") {
      const r = await chunk.db.prepare("SELECT COALESCE(MAX(LENGTH(CAST(payload AS BLOB))), 0) AS m FROM v9_eval_chunks").first<{ m: number }>();
      maxBytes = Math.max(maxBytes, r?.m ?? 0);
      evals += 1;
      const out = await deliver(chunk.db, cur);
      expect(out.acked).toBe(true);
      cur = out.sent[0];
    }
    expect(evals).toBe(4);
    expect(cur?.stage).toBe("commit");
    expect(maxBytes).toBeGreaterThan(0);
    expect(maxBytes).toBeLessThanOrEqual(V9_EVAL_CHUNK_MAX_ROW_BYTES);

    const crashed = injectCommitFault(chunk.db, first.runId, "post-commit");
    expect(await deliver(chunk.db, cur!, { deliveryId: "commit-1", attempts: 1 })).toEqual({ acked: false, retried: true, sent: [] });
    expect(crashed()).toBe(true);

    await chunk.db.prepare("DELETE FROM cache WHERE key = ?").bind(ALERT_SAFETY_V9_SOURCE_CACHE_KEY).run();
    const recovered = await deliver(chunk.db, cur!, { deliveryId: "commit-1", attempts: 2 });
    expect(recovered.acked).toBe(true);
    const alert = await chunk.db.prepare("SELECT json_extract(value, '$.publicationGenerationId') AS generation FROM cache WHERE key = ?")
      .bind(ALERT_SAFETY_V9_SOURCE_CACHE_KEY).first<{ generation: string }>();
    expect(recovered.sent[0]?.stage).toBe("materialize");
    expect((await deliver(chunk.db, recovered.sent[0]!)).acked).toBe(true);

    const [monoPub, chunkPub, monoRow, { chunkMat, runRow, cronRow, headRow, surfaceRow }] = await Promise.all([
      loadSafetyScoreV9Publication(mono.db), loadSafetyScoreV9Publication(chunk.db),
      mono.db.prepare("SELECT value FROM cache WHERE key = ?").bind(SAFETY_SCORE_V9_CACHE_KEYS.publication).first<{ value: string }>(),
      readCommitEvidence(chunk.db, first.runId),
    ]);
    expect(chunkPub).toEqual(monoPub);
    expect(alert?.generation).toBe(monoPub!.publicationGenerationId);
    expect(JSON.parse(chunkMat!.value)).toMatchObject({ publicationGenerationId: monoPub!.publicationGenerationId, payloadSha256: (JSON.parse(monoRow!.value) as { payloadSha256: string }).payloadSha256 });
    expect(runRow?.state).toBe("completed");
    expect(await countRows(chunk.db, "SELECT COUNT(*) AS c FROM v9_eval_chunks WHERE run_id = ?", first.runId)).toBe(0);
    expect(await countRows(chunk.db, "SELECT COUNT(*) AS c FROM safety_score_publication_attempts WHERE attempt_id = ?", `safety-score-v9-publication:${first.runId}`)).toBe(1);
    expect(await countRows(chunk.db, "SELECT COUNT(*) AS c FROM cron_slot_executions")).toBe(0);
    expect(cronRow).toMatchObject({ status: "ok", productive: 1, publication_count: 1, item_count: COHORT_IDS.length });
    expect((JSON.parse(cronRow!.metadata) as { outputPublishedAt: number }).outputPublishedAt).toBe(COHORT_INPUT.clockSec);
    expect(headRow).toEqual({ last_outcome: "ok", last_productive_item_count: COHORT_IDS.length, last_publication_at: COHORT_INPUT.clockSec });
    expect(surfaceRow).toEqual({ generation_id: monoPub!.publicationGenerationId, published_at: COHORT_INPUT.clockSec, state: "published" });

    expect(partitionV9DependencyChunks(
      { topologicalOrder: ["root-a", "scc-1", "scc-2", "leaf-b"], cyclicComponents: [["scc-1", "scc-2"]], serialPaths: [], basketPaths: [], exitPaths: [], controlPaths: [], oracleNavPaths: [] } as never,
      new Map([["root-a", []], ["scc-1", ["root-a", "scc-2"]], ["scc-2", ["scc-1"]], ["leaf-b", ["scc-1"]]]), 2,
    )).toMatchObject({ chunks: [["root-a"], ["scc-1", "scc-2"], ["leaf-b"]], exportedUpstreamsByChunk: [["root-a"], ["scc-1"], []], requiredPriorChunksByChunk: [[], [0], [1]] });
    expect(() => partitionV9DependencyChunks({ topologicalOrder: ["a", "b"], cyclicComponents: [], serialPaths: [{ assetId: "a", upstreamAssetId: "b" }], basketPaths: [], exitPaths: [], controlPaths: [], oracleNavPaths: [] } as never, new Map(), 1)).toThrow(/topological order/);
    expect(() => partitionV9DependencyChunks({} as never, new Map(), 71)).toThrow(/Invalid V9 maxChunkAssets/);
    expect(() => partitionV9DependencyChunks({ topologicalOrder: [], cyclicComponents: [] } as never, new Map())).toThrow(/at least one asset/);
    await expect(seedChunkedV9Evaluation({ workerVersion: " " } as never)).rejects.toThrow(/non-empty workerVersion/);
    expect(await resumeActiveChunkedV9Evaluation({ db: chunk.db, sourceInvocationId: "test:idle", options: { workerVersion: V9_QUEUE_TEST_WORKER_VERSION, deadlineMs: Date.now() + 60_000 } })).toBeNull();
  }, 45_000);

  it("recovers an inline commit after acceptance when completing the run fails", async () => {
    const { db } = await openSeededFixture();
    const { first } = await seedRun(db, COHORT_IDS.length, "test:inline", false);
    const commit = (await deliver(db, first)).sent[0]!;
    expect(commit.stage).toBe("commit");
    const store = await import("../../lib/safety-score-v9/chunked-eval-store");
    vi.spyOn(store, "markV9EvalRunCompletedAndPrune").mockRejectedValueOnce(new Error("completion unavailable"));
    expect((await deliver(db, commit, { deliveryId: "inline-commit" })).retried).toBe(true);
    const accepted = await loadSafetyScoreV9Publication(db);
    expect(accepted?.cards).toHaveLength(COHORT_IDS.length);
    expect(await deliver(db, commit, { deliveryId: "inline-commit", attempts: 2 }))
      .toEqual({ acked: true, retried: false, sent: [] });
    const run = await loadV9EvalRun(db, first.runId);
    const stored = await db.prepare("SELECT json_extract(value, '$.payloadSha256') AS sha FROM cache WHERE key = ?")
      .bind(SAFETY_SCORE_V9_CACHE_KEYS.publication).first<{ sha: string }>();
    expect(run).toMatchObject({ state: "completed", publication_generation_id: accepted!.publicationGenerationId, payload_sha256: stored!.sha });
  });

  it("budgets a Commit archive put handed to waitUntil beside the next Queue send", async () => {
    const { db, commit } = await openReadyCommitAt0();
    let open = 0, openAtSend = 0, release = () => {};
    const put = () => { open++; return new Promise((done) => { release = () => { open--; done({}); }; }); };
    // Shrink only the local wait so the unresolved put is handed off.
    const archive = captureArchive.archiveSafetyScoreCapture;
    vi.spyOn(captureArchive, "archiveSafetyScoreCapture").mockImplementation((input) => archive({ ...input, deadlineMs: Date.now() + 2_200 }));
    const out = await deliver(db, commit, { captureArchive: { put } as unknown as R2Bucket,
      onSend: () => { openAtSend = open + 1; release(); } });
    expect(out.sent[0]?.stage).toBe("materialize");
    const { maxConnections, archiveHandoffConnections: handoff, postSettlementSendConnections: send } = V9_CONTINUATION_CONNECTION_BUDGET;
    expect([openAtSend, maxConnections]).toEqual([handoff + send, 2]);
  });

  it("handles R8 quarantine escalation, N5 failed/evicted reclaim, held cron_runs, and duplicate/stale rejection", async () => {
    const f = await openSeededFixture();
    const { first } = await seedRun(f.db, 2, "test:seed:q-n5");

    let msg: V9ContinuationMessage | undefined = first;
    let injected = false;
    while (msg && msg.quarantineEpoch === 0) {
      expect(await loadSafetyScoreV9Publication(f.db)).toBeNull();
      const out = await deliver(f.db, msg, {
        deliveryId: `e0-${msg.chunkIndex}`,
        onBeforeEvaluateAsset: (a, _i, ep) => { if (a === "usds-sky" && ep === 0) { injected = true; throw new Error("sim-eval"); } },
      });
      expect(out.acked).toBe(true);
      msg = out.sent[0];
    }
    expect(injected).toBe(true);
    expect(msg?.quarantineEpoch).toBe(1);

    const futureMs = Date.now() + 60_000;
    await insertSyntheticV9Exec(f.db, msg!, "reclaim-err", "finished", "error", futureMs);
    const r0 = await deliver(f.db, msg!, { deliveryId: "reclaim-err", attempts: 2 });
    await insertSyntheticV9Exec(f.db, r0.sent[0]!, "reclaim-evict", "running", null, futureMs);
    const r1 = await deliver(f.db, r0.sent[0]!, { deliveryId: "reclaim-evict", attempts: 2 });
    expect((await deliver(f.db, r1.sent[0]!, { deliveryId: "commit-held" })).acked).toBe(true);

    const [run, attemptRow, heldCron] = await Promise.all([
      loadV9EvalRun(f.db, first.runId),
      f.db.prepare("SELECT value FROM cache WHERE key = ?").bind(SAFETY_SCORE_V9_CACHE_KEYS.publicationAttempt).first<{ value: string }>(),
      f.db.prepare("SELECT status, productive, degraded_reason, metadata FROM cron_runs WHERE idempotency_key = ?").bind(`v9-queue-commit:${first.runId}`).first<{ status: string; productive: number; degraded_reason: string; metadata: string }>(),
    ]);
    expect(run).toMatchObject({ state: "completed", quarantine_epoch: 1 });
    expect((await loadSafetyScoreV9PublicationHealth(f.db))?.status).toBe("held");
    const attempt = JSON.parse(attemptRow!.value) as { quarantines: Array<{ assetId: string }>; affectedAssetIds: string[] };
    expect(attempt.quarantines.map((q) => q.assetId)).toContain("usds-sky");
    expect(attempt.affectedAssetIds).toEqual(expect.arrayContaining(["usds-sky", "susds-sky"]));
    expect(attempt.affectedAssetIds).not.toContain("usdc-circle");
    expect(heldCron).toMatchObject({ status: "degraded", productive: 0, degraded_reason: "v9-publication-held" });
    expect((JSON.parse(heldCron!.metadata) as { outputPublishedAt: number | null }).outputPublishedAt).toBeNull();

    const before = await countRows(f.db, "SELECT COUNT(*) AS c FROM v9_eval_queue_executions");
    expect(await deliver(f.db, first, { deliveryId: "e0-0" })).toEqual({ acked: true, retried: false, sent: [] });
    expect(await deliver(f.db, first, { deliveryId: "stale-new" })).toEqual({ acked: true, retried: false, sent: [] });
    expect(await countRows(f.db, "SELECT COUNT(*) AS c FROM v9_eval_queue_executions")).toBe(before);
  }, 45_000);

  it("enforces B1 drift, N1/N2 fencing and missing-blob abort, N3 baseline-drift, N4 :52 R3 inline commit, Nit 2 guard, chunk integrity, and stale sweep", async () => {
    const f = await openSeededFixture();
    // deferPublicMaterialization=false covers the inline published-materialized commit branch.
    const { first: msg } = await seedRun(f.db, 2, "test:fence", false);

    await expect(writeV9EvalChunk(f.db, {
      runId: msg.runId, chunkKind: "chunk_summary", chunkIndex: 0, quarantineEpoch: 0, value: { ok: 1 }, createdAt: COHORT_INPUT.clockSec,
      fence: { executionGeneration: 99, expectedQuarantineEpoch: 0 },
    })).rejects.toThrow(/lost ownership/);
    expect(await markV9EvalRunCompletedAndPrune(f.db, {
      runId: msg.runId, expectedGeneration: 99, publicationGenerationId: null, payloadSha256: null, nowSec: COHORT_INPUT.clockSec + 5,
    })).toBe(false);
    expect(await countRows(f.db, "SELECT COUNT(*) AS c FROM v9_eval_chunks WHERE run_id = ?", msg.runId)).toBeGreaterThan(0);

    const { result: resEval52, next: nextAfter52 } = await secondChance(f.db);
    expect(resEval52.status).toBe("ok");
    expect(await deliver(f.db, msg, { deliveryId: "late-c0" })).toEqual({ acked: true, retried: false, sent: [] });
    expect((await deliver(f.db, nextAfter52!)).sent[0]?.stage).toBe("commit");
    const { result: resumeCommit } = await secondChance(f.db);
    expect(resumeCommit.status).toBe("ok");
    expect(resumeCommit.productivity?.publications?.[0]?.publishedAt).toBe(COHORT_INPUT.clockSec);
    expect((await loadV9EvalRun(f.db, msg.runId))?.state).toBe("completed");

    const fDrift = await openReadyCommitAt0();
    const driftRun = fDrift.commit;
    await fDrift.db.prepare("UPDATE v9_eval_runs SET accepted_baseline_generation_id = 'stale-pinned-gen' WHERE run_id = ?").bind(driftRun.runId).run();
    const drifted = await computeSafetyScoreV9(fDrift.db, undefined, undefined, {
      queueMode: "on", isSecondChance: true, slotStartedAt: COHORT_INPUT.clockSec + 1_900,
      sourceInvocationId: "test:n3:commit", workerMetadata: V9_QUEUE_TEST_WORKER_META,
    });
    expect(drifted.status).toBe("degraded");
    expect((await loadV9EvalRun(fDrift.db, driftRun.runId))?.failure_reason).toBe("accepted-baseline-drift");
    expect(await loadSafetyScoreV9Publication(fDrift.db)).toBeNull();

    const nowSec = Math.floor(Date.now() / 1_000);
    await insertSyntheticV9Run(f.db, "drift-digest", nowSec, COHORT_INPUT.registryFingerprint, { evalDigest: "f".repeat(64) });
    expect(await deliver(f.db, { ...msg, runId: "drift-digest" })).toEqual({ acked: true, retried: false, sent: [] });
    expect((await loadV9EvalRun(f.db, "drift-digest"))?.failure_reason).toBe("build-drift-aborted");

    await insertSyntheticV9Run(f.db, "drift-worker", nowSec, COHORT_INPUT.registryFingerprint, { evalDigest: msg.evaluationBuildDigest });
    expect(await deliver(f.db, { ...msg, runId: "drift-worker" }, { workerVersion: "worker-other" })).toEqual({ acked: true, retried: false, sent: [] });
    expect((await loadV9EvalRun(f.db, "drift-worker"))?.failure_reason).toBe("worker-version-drift-aborted");

    await insertSyntheticV9Run(f.db, "drift-resume", nowSec + 5, COHORT_INPUT.registryFingerprint, { evalDigest: msg.evaluationBuildDigest });
    expect(await resumeActiveChunkedV9Evaluation({ db: f.db, sourceInvocationId: "r-ver", options: { workerVersion: "worker-other", deadlineMs: Date.now() + 60_000 } })).toBeNull();
    expect((await loadV9EvalRun(f.db, "drift-resume"))?.failure_reason).toBe("worker-version-drift-aborted");

    await insertSyntheticV9Run(f.db, "missing-blob", nowSec, COHORT_INPUT.registryFingerprint, { evalDigest: msg.evaluationBuildDigest });
    expect(await deliver(f.db, { ...msg, runId: "missing-blob" })).toEqual({ acked: true, retried: false, sent: [] });
    expect((await loadV9EvalRun(f.db, "missing-blob"))?.failure_reason).toBe("missing-staging-blob:run_context[0]");
    expect(await deliver(f.db, { invalid: true })).toEqual({ acked: true, retried: false, sent: [] });

    const origApply = supplyAttrGen.applySafetyScoreV9SupplyAttributionGeneration;
    vi.spyOn(supplyAttrGen, "applySafetyScoreV9SupplyAttributionGeneration").mockImplementationOnce((inp, gen, last) => ({
      ...origApply(inp, gen, last), fixedInput: { ...origApply(inp, gen, last).fixedInput, baseInputGenerationId: "mutated-base-id" },
    }));
    await expect(seedRun(fDrift.db, 4, "test:nit2")).rejects.toThrow(/changed the authoritative fixed input/);

    const staleSec = nowSec - 4_000;
    await insertSyntheticV9Run(f.db, "stale-run-1", staleSec, COHORT_INPUT.registryFingerprint, { evalDigest: msg.evaluationBuildDigest });
    const payload = { items: Array.from({ length: 120 }, (_, i) => `item-${i}-${"x".repeat(20)}`) };
    expect(encodeV9EvalChunkParts(payload, 128).length).toBeGreaterThan(1);
    await writeV9EvalChunk(f.db, { fence: seedFence, runId: "stale-run-1", chunkKind: "fact_shard", chunkIndex: 0, quarantineEpoch: 0, value: payload, createdAt: staleSec, maxPartBytes: 128 });
    expect(await readV9EvalChunk<typeof payload>(f.db, { runId: "stale-run-1", chunkKind: "fact_shard", chunkIndex: 0, quarantineEpoch: 0 })).toEqual(payload);
    await f.db.prepare("UPDATE v9_eval_chunks SET payload_sha256 = ? WHERE run_id = 'stale-run-1' AND part_index = 0").bind("0".repeat(64)).run();
    await expect(readV9EvalChunk(f.db, { runId: "stale-run-1", chunkKind: "fact_shard", chunkIndex: 0, quarantineEpoch: 0 })).rejects.toThrow(/integrity check/);
    expect((await sweepStaleV9EvalRuns(f.db, nowSec, nowSec * 1_000)).sweptRunIds).toEqual(["stale-run-1"]);
    expect((await loadV9EvalRun(f.db, "stale-run-1"))?.failure_reason).toBe("stale-run-swept");
    expect(await countRows(f.db, "SELECT COUNT(*) AS c FROM v9_eval_chunks WHERE run_id = 'stale-run-1'")).toBe(0);
  }, 45_000);

  it("persists failed publication attempt on caller and deadline timeouts during queue seed and rejects incomplete staged blobs", async () => {
    const fCaller = await openSeededFixture();
    const ac = new AbortController();
    vi.spyOn(supplyAttrGen, "applySafetyScoreV9SupplyAttributionGeneration").mockImplementationOnce(() => {
      const err = new DOMException("Caller timeout", "TimeoutError");
      ac.abort(err);
      throw err;
    });
    await expect(computeSafetyScoreV9(fCaller.db, ac.signal, undefined, {
      queueMode: "on",
      maxChunkAssets: 4,
      slotStartedAt: Math.floor(Date.now() / 1_000),
      sourceInvocationId: "test:seed-caller-timeout",
      workerMetadata: V9_QUEUE_TEST_WORKER_META,
      executionWindow: { deadlineMs: Date.now() + 5_000, minimumRemainingMs: 1_000, slotStartedAtSec: Math.floor(Date.now() / 1_000) },
    })).rejects.toThrow(/Caller timeout/);
    expect(await loadSafetyScoreV9FailedPublicationAttempt(fCaller.db)).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "v9-enrichment",
        abortCause: { source: "caller", name: "TimeoutError" },
      },
    });

    const fDeadline = await openSeededFixture();
    const baseMs = Date.now();
    const deadlineMs = baseMs + 5_000;
    const callerAc = new AbortController();
    const deadlineAc = new AbortController();
    const origApplyForDeadline = supplyAttrGen.applySafetyScoreV9SupplyAttributionGeneration;
    vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => deadlineAc.signal);
    vi.spyOn(supplyAttrGen, "applySafetyScoreV9SupplyAttributionGeneration").mockImplementationOnce((inp, gen, last) => {
      deadlineAc.abort(new DOMException("Injected seed deadline", "TimeoutError"));
      return origApplyForDeadline(inp, gen, last);
    });
    await expect(computeSafetyScoreV9(fDeadline.db, callerAc.signal, undefined, {
      queueMode: "on",
      maxChunkAssets: 4,
      slotStartedAt: Math.floor(baseMs / 1_000),
      sourceInvocationId: "test:seed-deadline-timeout",
      workerMetadata: V9_QUEUE_TEST_WORKER_META,
      executionWindow: { deadlineMs, minimumRemainingMs: 1_000, slotStartedAtSec: Math.floor(baseMs / 1_000) },
    })).rejects.toThrow(/Injected seed deadline/);
    expect(callerAc.signal.aborted).toBe(false);
    expect(await loadSafetyScoreV9FailedPublicationAttempt(fDeadline.db)).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "v9-enrichment",
        abortCause: { source: "publication-deadline", name: "TimeoutError", message: "Injected seed deadline" },
      },
    });

    const fBad = await openReadyCommit();
    const commitMsg = fBad.commit;
    const run = (await loadV9EvalRun(fBad.db, commitMsg.runId))!;
    const badSummary = {
      chunkIndex: 0,
      documentationCards: [],
      openEvidenceInputs: [],
      assetDigests: [],
      commonModeResults: [],
      internalLenderBackingScores: [],
      internalVerifiedEmptyExitState: [],
      internalExitRoutes: [],
      weakExitState: [],
      dexObservedAtSec: [],
      foreignCauseGaps: [],
      projectionFailures: [],
    };
    const commitFence = { executionGeneration: run.execution_generation, expectedQuarantineEpoch: run.quarantine_epoch };
    await writeV9EvalChunk(fBad.db, {
      runId: run.run_id, chunkKind: "chunk_summary", chunkIndex: 0, quarantineEpoch: run.quarantine_epoch,
      value: badSummary, createdAt: COHORT_INPUT.clockSec, fence: commitFence,
    });
    await expect(runChunkedV9CommitStep(fBad.db, run, "test:bad-summary", queueOptions())).rejects.toThrow(/expected array openEvidenceAssets/);
    await writeV9EvalChunk(fBad.db, {
      runId: run.run_id, chunkKind: "chunk_summary", chunkIndex: 0, quarantineEpoch: run.quarantine_epoch,
      value: { ...badSummary, openEvidenceAssets: [], commonModeResults: "not-an-array" }, createdAt: COHORT_INPUT.clockSec, fence: commitFence,
    });
    await expect(runChunkedV9CommitStep(fBad.db, run, "test:bad-summary-2", queueOptions())).rejects.toThrow(/expected array commonModeResults/);

    const commitCtx = (await readV9EvalChunk<Record<string, unknown>>(fBad.db, {
      runId: run.run_id, chunkKind: "run_context", chunkIndex: 2, quarantineEpoch: run.quarantine_epoch,
    }))!;
    const expiredRoutes = commitCtx.expiredRoutes as Record<string, unknown>;
    await writeV9EvalChunk(fBad.db, {
      runId: run.run_id, chunkKind: "run_context", chunkIndex: 2, quarantineEpoch: run.quarantine_epoch,
      value: { ...commitCtx, expiredRoutes: { ...expiredRoutes, clockSec: undefined } }, createdAt: COHORT_INPUT.clockSec, fence: commitFence,
    });
    await expect(runChunkedV9CommitStep(fBad.db, run, "test:bad-expired-clock", queueOptions())).rejects.toThrow(/expected finite number clockSec/);
    await writeV9EvalChunk(fBad.db, {
      runId: run.run_id, chunkKind: "run_context", chunkIndex: 2, quarantineEpoch: run.quarantine_epoch,
      value: { ...commitCtx, expiredRoutes: { ...expiredRoutes, dexGenerationId: 42 } }, createdAt: COHORT_INPUT.clockSec, fence: commitFence,
    });
    await expect(runChunkedV9CommitStep(fBad.db, run, "test:bad-expired-gen", queueOptions())).rejects.toThrow(/expected string dexGenerationId/);
  }, 45_000);

  it("writes the private evaluatorCommitSha provenance sidecar across monolithic and queue publications while keeping public/D1 wire payloads clean", async () => {
    const [mono, chunk] = await Promise.all([openSeededFixture(), openReadyCommitAt0()]);
    const commitSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const workerTag = `sha-${commitSha}`;

    await computeSafetyScoreV9(mono.db, undefined, undefined, {
      queueMode: "off",
      deferPublicMaterialization: false,
      workerMetadata: { ...V9_QUEUE_TEST_WORKER_META, tag: workerTag },
    });
    const committed = await deliver(chunk.db, chunk.commit, { workerTag });
    expect(committed.acked).toBe(true);
    await confirmSelection(chunk.db, committed.sent[0]!);

    const [monoPub, chunkPub, monoHealth, monoId, chunkId, monoProvRow, chunkProvRow, chunkEnvRow, chunkIndexRow] = await Promise.all([
      loadSafetyScoreV9Publication(mono.db),
      loadSafetyScoreV9Publication(chunk.db),
      loadSafetyScoreV9PublicationHealth(mono.db),
      loadSafetyScoreV9PublicationIdentityEnvelope(mono.db),
      loadSafetyScoreV9PublicationIdentityEnvelope(chunk.db),
      mono.db.prepare("SELECT value, updated_at FROM cache WHERE key = ?")
        .bind(SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY).first<{ value: string; updated_at: number }>(),
      chunk.db.prepare("SELECT value, updated_at FROM cache WHERE key = ?")
        .bind(SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY).first<{ value: string; updated_at: number }>(),
      chunk.db.prepare("SELECT value FROM cache WHERE key = ?")
        .bind(SAFETY_SCORE_V9_CACHE_KEYS.publication).first<{ value: string }>(),
      chunk.db.prepare("SELECT value FROM cache WHERE key = ?")
        .bind(SAFETY_SCORE_V9_CACHE_KEYS.scoreIndex).first<{ value: string }>(),
    ]);
    expect(chunkPub).toEqual(monoPub);
    expect(chunkId).toEqual(monoId);
    const expectedProvenance = {
      schemaVersion: 1,
      publicationGenerationId: monoPub!.publicationGenerationId,
      evaluationBuildDigest: monoPub!.evaluationBuildDigest,
      evaluatorCommitSha: commitSha,
      publishedAtSec: monoPub!.publishedAtSec,
    };
    expect(monoProvRow?.updated_at).toBe(monoPub!.publishedAtSec);
    expect(chunkProvRow).toEqual(monoProvRow);
    expect(parseSafetyScoreV9PublicationProvenance(monoProvRow!.value, { requireCanonical: true })).toEqual(expectedProvenance);

    const projected = projectSafetyScoreV9PublicationToPublicSnapshot(chunkPub!, monoHealth!);
    for (const serialized of [JSON.stringify(chunkPub), chunkEnvRow!.value, chunkIndexRow!.value, JSON.stringify(projected)]) {
      expect(serialized).not.toContain("evaluatorCommitSha");
    }
  }, 45_000);
});
