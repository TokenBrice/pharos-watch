import { retainUntilDeadline, settleAfterAbort } from "./cron-abort-settlement";
import { SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS, type SlotDeadline } from "./cron-timeouts";
import { logWorkerEventArgs } from "./structured-log";

export function getContinuationDelivery(batch: MessageBatch<unknown>, queueName: string, label: string) {
  if (batch.queue === queueName && batch.messages.length === 1) return batch.messages[0];
  batch.ackAll();
  logWorkerEventArgs("handler", "warn", `[${label}] Rejected foreign queue or unbounded batch`);
  return null;
}

export function createContinuationConsumer(label: string, deadline: SlotDeadline) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`${label}-deadline`)), deadline.remainingMs());
  const drainDeadlineMs = deadline.platformDeadlineMs + SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS;
  let workDrained = true;
  let workSettled = false;
  return {
    signal: controller.signal,
    get workDrained() { return workDrained; },
    async runWork<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
      workDrained = false;
      const outcome = await settleAfterAbort(start, signal, { observer: true, platformDeadlineMs: drainDeadlineMs });
      workSettled = true;
      workDrained = outcome.status !== "aborted" || outcome.settled;
      if (outcome.status !== "fulfilled") throw outcome.status === "rejected" ? outcome.error : outcome.reason;
      return outcome.value;
    },
    async withHeartbeat(renew: () => Promise<boolean>, run: () => Promise<void>) {
      const attempts = new Set<Promise<void>>();
      let failures = 0;
      workSettled = false;
      const heartbeat = setInterval(() => {
        const attempt = renew().then((owned) => {
          failures = 0;
          if (!owned && !workSettled) controller.abort(new Error(`${label}-ownership-lost`));
        }).catch((error: unknown) => {
          if (++failures >= 2 && !workSettled) controller.abort(error);
        }).finally(() => attempts.delete(attempt));
        attempts.add(attempt);
      }, 30_000);
      try {
        await run();
      } finally {
        workSettled = true;
        clearInterval(heartbeat);
        await Promise.allSettled(attempts);
      }
    },
    async settleDelivery(
      work: Promise<void>, delivery: Message<unknown>, ctx: ExecutionContext,
      onFulfilled: () => Promise<void> | void, failureMessage: string,
    ) {
      try {
        const outcome = await settleAfterAbort(() => work, controller.signal, { platformDeadlineMs: deadline.platformDeadlineMs });
        if (outcome.status === "fulfilled") {
          await onFulfilled();
        } else {
          delivery.retry({ delaySeconds: 60 });
          ctx.waitUntil(retainUntilDeadline(work.catch((error: unknown) => {
            logWorkerEventArgs("handler", "warn", failureMessage, error);
          }), drainDeadlineMs));
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** A wakeup is best effort. Recheck durable authority and time before sending. */
export async function sendQueueContinuationHandoff<T, Reason extends string>(options: {
  queue: Queue<T>;
  message: T;
  deadline: SlotDeadline;
  validate: () => Promise<Reason | null>;
  metrics: Record<string, unknown>;
  failureMessage: string;
  account: (metrics: string) => Promise<unknown>;
}): Promise<Reason | "deadline" | "failed" | "sent"> {
  const startedAt = Date.now();
  const drainDeadlineMs = options.deadline.platformDeadlineMs + SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS;
  const remaining = Math.min(5_000, drainDeadlineMs - startedAt);
  if (remaining <= 0) return "deadline";
  const sendDeadlineMs = startedAt + remaining;
  const outcome = await settleAfterAbort(async () => {
    const reason = await options.validate();
    if (reason !== null) return reason;
    if (Date.now() >= sendDeadlineMs) return "deadline" as const;
    await options.queue.send(options.message, { contentType: "json", delaySeconds: 0 });
    return "sent" as const;
  }, AbortSignal.timeout(remaining), { platformDeadlineMs: sendDeadlineMs });
  const sendStatus = outcome.status === "fulfilled" ? outcome.value : "failed";
  const metrics = { ...options.metrics, sendStatus, sendDurationMs: Date.now() - startedAt };
  if (outcome.status !== "fulfilled") logWorkerEventArgs("handler", "warn", options.failureMessage, metrics);
  const accountingMs = drainDeadlineMs - Date.now();
  if (accountingMs > 0) {
    await settleAfterAbort(() => options.account(JSON.stringify(metrics)),
      AbortSignal.timeout(Math.min(5_000, accountingMs)), { platformDeadlineMs: drainDeadlineMs });
  }
  return sendStatus;
}
