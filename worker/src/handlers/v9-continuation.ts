import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "@shared/data/safety-score-v9/evaluation-build-manifest-v1";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { getScheduledTaskDescriptor } from "@shared/lib/scheduled-runner-registry";
import { summarizeHoldReasons } from "../lib/safety-score-v9/publication-lifecycle-helpers";
import { resolveWorkerCommitSha } from "../lib/safety-score-v9/capture-control";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "@shared/types/safety-score-cache-keys";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";
import type { admitV9Continuation } from "./v9-continuation-admission";
import type { HeavyEnv } from "../lib/env";
import { executeAtomicBatch } from "../lib/db";
import type { CronProductivity } from "../lib/cron-run-contract";
import { prepareProducerOutcomeStatements } from "../lib/producer-history";
import {
  assertSlotDeadline,
  createSlotDeadline,
} from "../lib/cron-timeouts";
import { createLeaseOwner, runCronWithLease, type CronLeaseBlocker } from "../lib/cron-lease-primitives";
import { createContinuationConsumer } from "../lib/queue-continuation-consumer";
import { logWorkerEventArgs } from "../lib/structured-log";
import { V9_MEMORY_LANE_LEASE_KEY } from "../lib/v9-slot-window";
import { sendV9Continuation } from "../lib/v9-continuation-send";
import {
  claimV9Continuation,
  finishV9Continuation,
  heartbeatV9Continuation,
  type V9EvalQueueFence,
} from "../lib/safety-score-v9/chunked-eval-store";
import {
  currentV9PolicyDigestForClock,
  executeClaimedV9EvalStage,
  type RunChunkedV9StageOptions,
  type V9ChunkedStageStepResult,
} from "../lib/safety-score-v9/chunked-eval-pipeline";

export interface HandleV9ContinuationOptions {
  /** Test-only hook for deterministic evaluation-error quarantine tests. */
  onBeforeEvaluateAsset?: RunChunkedV9StageOptions["onBeforeEvaluateAsset"];
}

async function recordQueueCommitCronEvidence(
  db: D1Database,
  input: {
    fence: V9EvalQueueFence;
    message: V9ContinuationMessage;
    stepResult: Extract<
      V9ChunkedStageStepResult,
      { status: "published-pending-materialize" | "published-materialized" | "held" }
    >;
    deliveryAttempt: number;
    eventEntryMs: number;
    workerVersion: string | null;
  },
): Promise<void> {
  const descriptor = getScheduledTaskDescriptor("v9PublicationOffset", "compute-safety-score-v9");
  const commitIdempotencyKey = `v9-queue-commit:${input.fence.runId}`;
  const nowMs = Date.now();
  const startedAt = Math.floor(input.eventEntryMs / 1_000);
  const completedAt = Math.floor(nowMs / 1_000);
  const durationMs = Math.max(0, nowMs - input.eventEntryMs);
  const step = input.stepResult;
  const isPublished = step.status !== "held";
  const cronStatus = isPublished ? "ok" : "degraded";
  const degradedReason = isPublished ? null : "v9-publication-held";
  const itemCount = step.status === "held" ? 0 : step.activeAssets;
  const productivity: CronProductivity =
    step.status === "held"
      ? {
          productive: false,
          reason: "v9-publication-held",
        }
      : {
          productive: true,
          reason:
            step.outcome === "partial"
              ? "v9-publication-published-partial"
              : "v9-publication-published",
          publications: [
            {
              surface: "safety-score-v9",
              generationId: step.publicationGenerationId,
              publishedAt: step.publishedAtSec,
              candidateRows: step.activeAssets,
              publishedRows: step.activeAssets,
              expectedRows: step.activeAssets,
              artifactCacheKey: SAFETY_SCORE_V9_CACHE_KEYS.publication,
              validationSummary: {
                outcome: step.outcome,
                quarantinedAssetCount: step.quarantineCount,
                affectedAssetCount: step.affectedAssetCount,
              },
            },
          ],
        };
  const metadataJson = JSON.stringify({
    mode: "queue-commit",
    runId: input.fence.runId,
    stage: "commit",
    outcome: step.status,
    ...step.diagnostics,
    deliveryId: input.fence.deliveryId,
    deliveryAttempt: input.deliveryAttempt,
    outputPublishedAt: step.status === "held" ? null : step.publishedAtSec,
    ...(step.status === "held"
      ? {
          reason: "v9-publication-held",
          attemptedPublicationGenerationId: step.attemptedPublicationGenerationId,
          holdReasonCodes: summarizeHoldReasons(step.reasons),
        }
      : {
          publicationGenerationId: step.publicationGenerationId,
          payloadSha256: step.payloadSha256,
          publicationOutcome: step.outcome,
          quarantinedAssetCount: step.quarantineCount,
          affectedAssetCount: step.affectedAssetCount,
        }),
  });

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO cron_runs (
          job, started_at, duration_ms, status, item_count, metadata, slot_started_at, error, idempotency_key,
          schedule_key, producer_path, producer_kind, invocation_id, worker_version,
          productive, publication_count, calendar_period, degraded_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT DO NOTHING`,
      )
      .bind(
        descriptor.job,
        startedAt,
        durationMs,
        cronStatus,
        itemCount,
        metadataJson,
        input.message.slotStartedAt,
        commitIdempotencyKey,
        descriptor.scheduleKey,
        descriptor.producerPath,
        descriptor.producerKind,
        commitIdempotencyKey,
        input.workerVersion,
        isPublished ? 1 : 0,
        isPublished ? 1 : 0,
        degradedReason,
      ),
    ...prepareProducerOutcomeStatements(db, {
      scheduleKey: descriptor.scheduleKey,
      job: descriptor.job,
      producerPath: descriptor.producerPath,
      producerKind: descriptor.producerKind,
      invocationId: commitIdempotencyKey,
      workerVersion: input.workerVersion,
      slotStartedAt: input.message.slotStartedAt,
      calendarPeriod: null,
      idempotencyKey: commitIdempotencyKey,
      invokedAt: startedAt,
      completedAt,
      outcome: cronStatus,
      itemCount,
      metadata: metadataJson,
      error: null,
      productivity,
    }),
  ];
  await executeAtomicBatch(db, statements);
}

/**
 * Redeliver just after the observed blocker expires: acquisition needs `lease_until < now`, so three fixed
 * 60 s retries dead-letter behind a consumer that died holding the 210 s lease. An unknown or already expired
 * blocker waits the 60 s floor; the ceiling is one day.
 */
export function leaseLockedRetryDelaySec(
  blockedBy: Pick<CronLeaseBlocker, "leaseUntil"> | null | undefined,
  nowSec: number,
): number {
  const leaseUntil = blockedBy?.leaseUntil;
  if (leaseUntil == null || !Number.isFinite(leaseUntil)) return 60;
  return Math.min(86_400, Math.max(60, Math.ceil(leaseUntil - nowSec + 1)));
}

/**
 * Heavy Worker bounded Queue consumer for ADR-26 chunked Safety Score V9
 * evaluation (`pharos-v9-continuation`). At most one chunk/commit/materialize
 * stage per Queue event under the shared `worker-memory-lane:safety-score-v9`
 * lease and `v9_eval_queue_executions` idempotency fence.
 */
export async function handleV9Continuation(
  { delivery, message }: NonNullable<ReturnType<typeof admitV9Continuation>>,
  env: HeavyEnv,
  ctx: ExecutionContext,
  eventEntryMs: number,
  options: HandleV9ContinuationOptions = {},
): Promise<void> {
  const deadline = createSlotDeadline(eventEntryMs);
  const workerVersion = env.CF_VERSION_METADATA?.id ?? null;
  const evaluatorCommitSha = resolveWorkerCommitSha(env.CF_VERSION_METADATA);
  const consumer = createContinuationConsumer("v9-queue", deadline);
  const owner = createLeaseOwner("v9-queue");
  const leaseOwner = owner;

  let fence: V9EvalQueueFence | null = null;
  let stepResult: V9ChunkedStageStepResult | undefined;
  let pending: V9ContinuationMessage | undefined;
  let leaseLockedDelaySec: number | null = null;

  const lifecycle = async () => {
    try {
      const leased = await runCronWithLease(
        env.DB,
        V9_MEMORY_LANE_LEASE_KEY,
        async ({ signal }) => {
          assertSlotDeadline(deadline, signal);
          const claimed = await claimV9Continuation(env.DB, message, {
            deliveryId: delivery.id,
            deliveryAttempt: delivery.attempts,
            owner,
            leaseOwner,
            workerVersion,
            deadline,
            currentEvaluationBuildDigest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
            currentRegistryFingerprint: computeReportCardsRegistryFingerprint(),
            currentPolicyDigestForClock: currentV9PolicyDigestForClock,
          });
          assertSlotDeadline(deadline, signal);
          if (claimed.status !== "claimed") {
            if (claimed.status === "build-drift") {
              logWorkerEventArgs("handler", "warn", "[v9-queue] Aborted run on evaluator build drift", {
                runId: claimed.runId,
                reason: claimed.reason,
              });
            } else {
              logWorkerEventArgs("handler", "info", "[v9-queue] Acked stale continuation delivery", {
                deliveryId: delivery.id,
                runId: message.runId,
                stage: message.stage,
                chunkIndex: message.chunkIndex,
                reason: claimed.reason,
              });
            }
            return;
          }
          fence = claimed.fence;
          const activeFence = claimed.fence;
          await consumer.withHeartbeat(() => heartbeatV9Continuation(env.DB, activeFence), async () => {
            assertSlotDeadline(deadline, signal);
            stepResult = await consumer.runWork(
              () =>
                executeClaimedV9EvalStage(env.DB, claimed.run, owner, {
                  captureArchiveBucket: env.SAFETY_CAPTURE_ARCHIVE,
                  captureArchiveContext: ctx,
                  workerVersion,
                  ...(evaluatorCommitSha === undefined ? {} : { evaluatorCommitSha }),
                  deadlineMs: deadline.platformDeadlineMs,
                  signal,
                  onBeforeEvaluateAsset: options.onBeforeEvaluateAsset,
                }),
              signal,
            );
            pending = stepResult.nextMessage ?? undefined;
          });
        },
        {
          owner: leaseOwner,
          abortSignal: consumer.signal,
          deadline,
          ttlSec: 210,
          heartbeatSec: 15,
        },
      );

      if (leased.status === "skipped_locked") {
        leaseLockedDelaySec = leaseLockedRetryDelaySec(leased.blockedBy, Math.floor(Date.now() / 1000));
        return;
      }
      // Global memory-lane lease release precedes terminal execution accounting and next send.
      if (leased.status !== "ok" || !fence) return;

      const status =
        stepResult?.status === "held" || stepResult?.status === "aborted" ? "degraded" : "ok";
      const failureReason = stepResult?.status === "aborted" ? stepResult.reason : null;
      const finished = await finishV9Continuation(env.DB, fence, status, failureReason, {
        stage: stepResult?.stage ?? message.stage,
        outcome: stepResult?.status ?? "noop",
        ...(failureReason ? { reason: failureReason } : {}),
        deliveryAttempt: delivery.attempts,
        eventEntryMs,
      }, deadline);
      if (!finished) {
        throw new Error("v9-queue-terminal-superseded");
      }
      if (
        stepResult?.stage === "commit" &&
        (stepResult.status === "published-pending-materialize" ||
          stepResult.status === "published-materialized" ||
          stepResult.status === "held")
      ) {
        try {
          await recordQueueCommitCronEvidence(env.DB, {
            fence,
            message,
            stepResult,
            deliveryAttempt: delivery.attempts,
            eventEntryMs,
            workerVersion,
          });
        } catch (accountingError) {
          logWorkerEventArgs(
            "handler",
            "warn",
            "[v9-queue] Failed to record commit productivity evidence in cron_runs/producer_heads",
            accountingError,
          );
        }
      }
      if (pending) {
        await sendV9Continuation(env, pending, deadline);
      }
    } catch (error) {
      if (fence && consumer.workDrained) {
        await finishV9Continuation(
          env.DB,
          fence,
          "error",
          error instanceof Error ? error.message : String(error),
          {
            reason: "v9-queue-consumer-failed",
            stage: message.stage,
            deliveryAttempt: delivery.attempts,
          },
          deadline,
        ).catch(() => undefined);
      }
      throw error;
    }
  };

  await consumer.settleDelivery(lifecycle(), delivery, ctx, () => {
    if (leaseLockedDelaySec !== null) delivery.retry({ delaySeconds: leaseLockedDelaySec });
    else delivery.ack();
  }, "[v9-queue] Consumer failed; :52 resume remains recovery authority");
}
