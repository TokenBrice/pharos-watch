import { LONG_RUNNING_LEASE_OPTIONS } from "@shared/lib/scheduled-runner-registry";
import { ReserveContinuationMessageSchema } from "@shared/types/reserve-continuation";
import type { ReserveContinuationMessage } from "@shared/types/reserve-continuation";
import type { Env } from "../lib/env";
import { createSlotDeadline, assertSlotDeadline } from "../lib/cron-timeouts";
import { createLeaseOwner, runCronWithLease } from "../lib/cron-lease-primitives";
import { createReserveLeaseOwner, reserveRecoveryLeaseAdmission } from "../lib/reserve-producer-priority";
import { claimReserveContinuation, finishReserveContinuation, heartbeatReserveContinuation } from "../lib/reserve-continuation-fence";
import type { ReserveContinuationClaim } from "../lib/reserve-continuation-fence";
import { createScheduledRuntimeContext } from "./scheduled/context";
import { refreshReserveReliabilityAfterTail, sendReserveContinuation } from "../lib/reserve-continuation-send";
import { createContinuationConsumer, getContinuationDelivery } from "../lib/queue-continuation-consumer";
import type { ScheduledSlotSummary } from "./scheduled/slot-summary";

export const RESERVE_CONTINUATION_QUEUE_NAME = "pharos-reserve-continuation";

/** At most one reserve slice OR exhausted-cohort tail per real Queue event. */
export async function handleReserveContinuationBatch(
  batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext, eventEntryMs: number,
): Promise<void> {
  const deadline = createSlotDeadline(eventEntryMs);
  const delivery = getContinuationDelivery(batch, RESERVE_CONTINUATION_QUEUE_NAME, "reserve-queue");
  if (!delivery) return;
  const parsed = ReserveContinuationMessageSchema.safeParse(delivery.body);
  if (!parsed.success || env.WORKER_RESERVE_QUEUE_MODE !== "on" || env.WORKER_RESERVE_RECOVERY_MODE !== "recover") {
    delivery.ack();
    return;
  }
  const message = parsed.data;
  const consumer = createContinuationConsumer("reserve-queue", deadline);
  const owner = createLeaseOwner("reserve-queue");
  const leaseOwner = createReserveLeaseOwner(owner, "reserve-recovery", "reserve-queue", {
    scheduleKey: message.scheduleKey, slotStartedAt: message.slotStartedAt,
    invocationId: owner, producerKind: "queue-recovery",
  });
  let claim: ReserveContinuationClaim | null = null;
  let pending: ReserveContinuationMessage | undefined;
  let summary: ScheduledSlotSummary | undefined;
  const lifecycle = async () => {
    try {
      const leased = await runCronWithLease(env.DB, "reserve-recovery", async ({ signal }) => {
        assertSlotDeadline(deadline, signal);
        claim = await claimReserveContinuation(env.DB, message, {
          deliveryId: delivery.id, owner, leaseOwner, workerVersion: env.CF_VERSION_METADATA?.id ?? null, deadline,
        });
        assertSlotDeadline(deadline, signal);
        if (!claim) return;
        const { fence, checkpoint, readyToClaimMs } = claim;
        await consumer.withHeartbeat(() => heartbeatReserveContinuation(env.DB, fence), async () => {
          const runtime = createScheduledRuntimeContext(env, ctx, {
            cron: "", scheduleKey: message.scheduleKey, scheduledTimeMs: null,
            slotStartedAt: message.slotStartedAt, deadline, parentSignal: signal, executionFence: fence,
            producerKind: "queue-recovery", recoveryCheckpoint: checkpoint, jobAttemptNo: message.attemptNo,
          });
          runtime.slotSignal = signal;
          runtime.reserveQueueMetadata = { deliveryId: delivery.id, deliveryAttempt: delivery.attempts,
            phase: message.phase, eventEntryMs, readyToClaimMs,
            deliveryLatencyMs: Math.max(0, eventEntryMs - delivery.timestamp.getTime()),
            sourceInvocationId: message.sourceInvocationId, executionGeneration: fence.generation };
          // Lazy graph boundary: rejected/duplicate messages never load the producer or tail.
          const { runFourHourlyReserveSyncSlot } = await import("./scheduled/four-hourly-reserves");
          assertSlotDeadline(deadline, signal);
          summary = await consumer.runWork(() => runFourHourlyReserveSyncSlot(runtime), signal);
          pending = summary.reserveContinuation;
        });
      }, {
        ...LONG_RUNNING_LEASE_OPTIONS, owner: leaseOwner, abortSignal: consumer.signal, deadline,
        admissionPolicy: reserveRecoveryLeaseAdmission,
      });
      // Global lease release precedes event terminal and the next send.
      if (leased.status !== "ok" || !claim) return;
      const status = summary?.jobsErrored ? "error" : summary?.jobsDegraded || summary?.jobsSkipped ? "degraded" : "ok";
      if (!await finishReserveContinuation(env.DB, claim.fence, status, { ...summary,
        deliveryAttempt: delivery.attempts, readyToClaimMs: claim.readyToClaimMs, eventEntryMs }, deadline)) {
        throw new Error("reserve-queue-terminal-superseded");
      }
      // Semantic child failures are durably recorded and retried only by cron.
      if (status !== "error") await sendReserveContinuation(env, pending, deadline);
    } catch (error) {
      if (claim && consumer.workDrained) await finishReserveContinuation(env.DB, claim.fence, "error", {
        reason: "reserve-queue-consumer-failed", deliveryAttempt: delivery.attempts,
      }, deadline);
      throw error;
    }
  };
  await consumer.settleDelivery(lifecycle(), delivery, ctx, async () => {
    delivery.ack();
    if (summary?.reserveTailSettled) await refreshReserveReliabilityAfterTail(env, deadline);
  }, "[reserve-queue] Consumer failed; cron remains recovery authority");
}
