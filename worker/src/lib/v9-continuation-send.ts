import type { V9ContinuationMessage } from "@shared/types/v9-continuation";
import type { ScheduledEnv } from "./env";
import { loadV9EvalRun } from "./safety-score-v9/chunked-eval-store";
import { sendQueueContinuationHandoff } from "./queue-continuation-consumer";
import type { SlotDeadline } from "./cron-timeouts";

function messageMatchesActiveRun(
  message: V9ContinuationMessage,
  run: Awaited<ReturnType<typeof loadV9EvalRun>>,
): boolean {
  if (!run || run.state !== "active") return false;
  if (
    run.quarantine_epoch !== message.quarantineEpoch ||
    run.execution_generation !== message.executionGeneration ||
    run.evaluation_build_digest !== message.evaluationBuildDigest ||
    run.registry_fingerprint !== message.registryFingerprint ||
    run.policy_digest !== message.policyDigest
  ) {
    return false;
  }
  if (message.stage === "eval") {
    return run.stage === "evaluating" && message.chunkIndex !== null && run.next_chunk_index === message.chunkIndex;
  }
  if (message.stage === "commit") {
    return run.stage === "committing" && message.chunkIndex === null;
  }
  return run.stage === "materializing" && message.chunkIndex === null;
}

/**
 * Post-settlement heavy Queue handoff. Called ONLY after the shared
 * memory-lane lease and slot/execution accounting settle; after Commit it may
 * overlap a capture-archive R2 put handed to `waitUntil()` (2/6 consumer peak
 * in `V9_CONTINUATION_CONNECTION_BUDGET`). A send failure only loses latency;
 * `:52` stage resume remains authority.
 */
export async function sendV9Continuation(
  env: ScheduledEnv,
  message: V9ContinuationMessage | undefined,
  deadline: SlotDeadline,
): Promise<"disabled" | "sent" | "stale" | "deadline" | "failed" | "validate-timeout"> {
  if (!message || env.WORKER_V9_QUEUE_MODE !== "on" || !env.V9_CONTINUATION_QUEUE) {
    return "disabled";
  }
  return sendQueueContinuationHandoff({
    message, deadline, queue: env.V9_CONTINUATION_QUEUE,
    validate: async () => {
      const current = await loadV9EvalRun(env.DB, message.runId);
      if (!messageMatchesActiveRun(message, current)) return "stale" as const;
      return null;
    },
    metrics: {
      runId: message.runId, stage: message.stage, chunkIndex: message.chunkIndex,
      quarantineEpoch: message.quarantineEpoch, executionGeneration: message.executionGeneration,
      sourceInvocationId: message.sourceInvocationId,
    },
    failureMessage: "[v9-queue] Wakeup send failed; :52 resume remains eligible",
    account: (metrics) => env.DB.batch([
      env.DB.prepare(
        `UPDATE cron_runs
            SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.v9QueueHandoff', json(?))
          WHERE invocation_id = ?
            AND job = 'compute-safety-score-v9'`,
      ).bind(metrics, message.sourceInvocationId),
      env.DB.prepare(
        `UPDATE v9_eval_queue_executions
            SET metadata = json_set(COALESCE(metadata, '{}'), '$.handoff', json(?))
          WHERE invocation_id = ?
            AND state = 'finished'`,
      ).bind(metrics, message.sourceInvocationId),
    ]),
  });
}
