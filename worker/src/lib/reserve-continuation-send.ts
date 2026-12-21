import type { ReserveContinuationMessage } from "@shared/types/reserve-continuation";
import type { ScheduledEnv } from "./env";
import { loadLiveReserveCheckpoint } from "./reserve-checkpoint";
import { sendQueueContinuationHandoff } from "./queue-continuation-consumer";
import type { SlotDeadline } from "./cron-timeouts";
import { logWorkerEvent } from "./structured-log";

/** Called only after the executing event and all job/child leases settle. */
export async function sendReserveContinuation(
  env: ScheduledEnv, message: ReserveContinuationMessage | undefined, deadline: SlotDeadline,
): Promise<void> {
  if (!message || env.WORKER_RESERVE_QUEUE_MODE !== "on" || !env.RESERVE_CONTINUATION_QUEUE) return;
  await sendQueueContinuationHandoff({
    message, deadline, queue: env.RESERVE_CONTINUATION_QUEUE,
    validate: async () => {
      const current = await loadLiveReserveCheckpoint(env.DB, message);
      if (!current || current.state !== "ready" || current.invocationId !== message.sourceInvocationId
        || current.executionGeneration !== message.executionGeneration || current.nextItemKey !== message.nextItemKey
        || current.itemsDone !== message.itemsDone || current.queueHash !== message.queueHash) return "stale" as const;
      if (message.phase === "tail") {
        // Tail-only graph loading preserves the adapter invocation's normal lazy boundary.
        const { loadAcceptedReserveGeneration } = await import("./accepted-reserve-generation");
        const seal = await loadAcceptedReserveGeneration(env.DB);
        if (seal.root.slotStartedAt !== message.slotStartedAt || seal.root.queueHash !== message.queueHash) return "unsealed" as const;
      }
      return null;
    },
    metrics: {
      phase: message.phase, sourceInvocationId: message.sourceInvocationId,
    },
    failureMessage: "[reserve-queue] Wakeup send failed; cron fallback remains eligible",
    account: (metrics) => env.DB.batch([
      env.DB.prepare(`UPDATE cron_runs SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
        '$.reserveQueueHandoff', json(?)) WHERE invocation_id = ? AND job IN ('sync-live-reserves', 'reserve-recovery')`)
        .bind(metrics, message.sourceInvocationId),
      env.DB.prepare(`UPDATE reserve_continuation_executions SET metadata = json_set(COALESCE(metadata, '{}'),
        '$.handoff', json(?)) WHERE invocation_id = ? AND state = 'finished'`)
        .bind(metrics, message.sourceInvocationId),
    ]),
  });
}

/** Best-effort final D1 work after the cohort tail's event accounting and handoff. */
export async function refreshReserveReliabilityAfterTail(env: ScheduledEnv, deadline: SlotDeadline): Promise<void> {
  try {
    const { refreshReserveSyncReliabilityRollup } = await import("./live-reserves/store-history-read");
    await refreshReserveSyncReliabilityRollup(env.DB, deadline.platformDeadlineMs);
  } catch (error) {
    logWorkerEvent({ scope: "handler", level: "warn", event: "reserve_sync_reliability_rollup_refresh",
      message: "Reserve tail reliability refresh failed", error, metadata: { reason: "event-tail-refresh-failed" } });
  }
}
