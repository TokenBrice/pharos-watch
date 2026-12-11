import { SAFETY_SCORE_V9_CACHE_KEYS } from "@shared/types/safety-score-cache-keys";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY } from "@shared/types/report-cards-v9-materialization";
import { loadV9EvalRun } from "../../lib/safety-score-v9/chunked-eval-store";
import { vi } from "vitest";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";
import { computeSafetyScoreV9 } from "../compute-safety-score-v9";
import { createNativeSafetyScoreV9CohortInput, FULL_REGISTRY_CLOCK_SEC } from "../../lib/__tests__/fixtures/safety-score-v9-full-registry-input";
import {
  deliverV9Continuation, makePublishableV9Input, prepareV9SeedPayload, seedPreparedV9Db, V9_QUEUE_TEST_WORKER_META,
} from "../../test-helpers/v9-queue-harness";

export const COHORT_IDS = ["usdc-circle", "usds-sky", "susds-sky", "buidl-blackrock"] as const;
export const COHORT_INPUT = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, FULL_REGISTRY_CLOCK_SEC + 16 * 60));
let cachedSeed: ReturnType<typeof prepareV9SeedPayload> | null = null;
export const seedDb = (db: D1Database) => (cachedSeed ??= prepareV9SeedPayload(COHORT_INPUT)).then((p) => seedPreparedV9Db(db, p));

export async function seedRun(db: D1Database, maxChunkAssets = 2, sourceInvocationId = "test:seed", deferPublicMaterialization = true) {
  let first: V9ContinuationMessage | undefined;
  const res = await computeSafetyScoreV9(db, undefined, undefined, {
    queueMode: "on", deferPublicMaterialization, maxChunkAssets, slotStartedAt: Math.floor(Date.now() / 1_000),
    sourceInvocationId, workerMetadata: V9_QUEUE_TEST_WORKER_META, onContinuation: (m) => { first = m; },
  });
  return { res, first: first! };
}

export function atAge(seconds: number) {
  vi.spyOn(Date, "now").mockReturnValue((COHORT_INPUT.updatedAt + seconds) * 1_000);
}

export async function advanceToCommit(db: D1Database, message: V9ContinuationMessage) {
  while (message.stage === "eval") {
    const delivery = await deliverV9Continuation(db, message);
    if (!delivery.sent[0]) throw new Error("Eval did not produce a continuation");
    message = delivery.sent[0]!;
  }
  if (message.stage !== "commit") throw new Error("Missing Commit handoff");
  return message;
}

export async function readyCommit(db: D1Database) {
  atAge(3_960);
  await seedDb(db);
  return advanceToCommit(db, (await seedRun(db, 4)).first);
}

export async function prepareFresh(db: D1Database) {
  const input = makePublishableV9Input(createNativeSafetyScoreV9CohortInput(COHORT_IDS, COHORT_INPUT.clockSec + 5_400));
  await seedPreparedV9Db(db, await prepareV9SeedPayload(input));
  atAge(5_760);
  return input;
}

export async function secondChance(db: D1Database, publicationGenerationId: string | null = null) {
  let next: V9ContinuationMessage | undefined;
  const result = await computeSafetyScoreV9(db, undefined, undefined, {
    queueMode: "on", isSecondChance: true, workerMetadata: V9_QUEUE_TEST_WORKER_META,
    executionWindow: { deadlineMs: Date.now() + 180_000, minimumRemainingMs: 25_000, slotStartedAtSec: Date.now() / 1000,
      secondChance: { kind: "compute", publicationGenerationId } },
    onContinuation: (m) => { next = m; },
  });
  return { result, next };
}

export function injectCommitFault(db: D1Database, runId: string, fault: "takeover" | "lost-ack" | "post-commit") {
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

export async function readCommitEvidence(db: D1Database, runId: string) {
  const [chunkMat, runRow, cronRow, headRow, surfaceRow] = await Promise.all([
    db.prepare("SELECT value FROM cache WHERE key = ?").bind(V9_PUBLIC_MATERIALIZATION_CACHE_KEY).first<{ value: string }>(),
    loadV9EvalRun(db, runId),
    db.prepare("SELECT status, productive, publication_count, item_count, metadata FROM cron_runs WHERE idempotency_key = ?").bind(`v9-queue-commit:${runId}`).first<{ status: string; productive: number; publication_count: number; item_count: number; metadata: string }>(),
    db.prepare("SELECT last_outcome, last_productive_item_count, last_publication_at FROM worker_producer_heads WHERE job = 'compute-safety-score-v9'").first(),
    db.prepare("SELECT generation_id, published_at, state FROM surface_publication_generations WHERE surface = 'safety-score-v9'").first(),
  ]);
  return { chunkMat, runRow, cronRow, headRow, surfaceRow };
}
