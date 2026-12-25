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

const HANDOFF_VALIDATION_LIMIT_MS = 20_000;
/** Kept back from validation: two send attempts are shortened to fit, and the metrics write follows. */
const HANDOFF_SEND_RESERVE_MS = 7_000;
const HANDOFF_ACCOUNTING_RESERVE_MS = 1_500;
const HANDOFF_SEND_ATTEMPT_MS = 5_000;
const HANDOFF_SEND_RETRY_DELAY_MS = 250;
/** A second attempt shorter than this is not worth its possible duplicate. */
const HANDOFF_MIN_RETRY_MS = 1_000;
const HANDOFF_MAX_SEND_ATTEMPTS = 2;

/**
 * A wakeup is best effort. Recheck durable authority and time before sending. Validation has its own budget,
 * so a slow check cannot consume the send. A send that timed out may still arrive: both claims reject the
 * duplicate, because each requires the exact frontier the message names.
 */
export async function sendQueueContinuationHandoff<T, Reason extends string>(options: {
  queue: Queue<T>;
  message: T;
  deadline: SlotDeadline;
  validate: () => Promise<Reason | null>;
  metrics: Record<string, unknown>;
  failureMessage: string;
  account: (metrics: string) => Promise<unknown>;
}): Promise<Reason | "deadline" | "failed" | "sent" | "validate-timeout"> {
  const startedAt = Date.now();
  const drainDeadlineMs = options.deadline.platformDeadlineMs + SCHEDULED_SLOT_CONTROLLED_ERROR_RESERVE_MS;
  const remaining = drainDeadlineMs - startedAt;
  if (remaining <= 0) return "deadline";
  // Close to the drain deadline the reserve does not fit, so validation and send share what is left.
  const validationMs = Math.min(HANDOFF_VALIDATION_LIMIT_MS, Math.max(remaining - HANDOFF_SEND_RESERVE_MS, Math.floor(remaining / 2)));
  const validation = await settleAfterAbort(options.validate, AbortSignal.timeout(validationMs), {
    platformDeadlineMs: startedAt + validationMs,
  });
  const validationDurationMs = Date.now() - startedAt;
  const sendDeadlineMs = drainDeadlineMs - Math.min(HANDOFF_ACCOUNTING_RESERVE_MS, Math.floor(remaining / 4));
  let sendAttempts = 0;
  const send = async (): Promise<"sent" | "deadline" | "failed"> => {
    while (sendAttempts < HANDOFF_MAX_SEND_ATTEMPTS) {
      if (sendAttempts > 0) {
        if (sendDeadlineMs - Date.now() < HANDOFF_SEND_RETRY_DELAY_MS + HANDOFF_MIN_RETRY_MS) break;
        await new Promise((resolve) => setTimeout(resolve, HANDOFF_SEND_RETRY_DELAY_MS));
      }
      const attemptMs = Math.min(HANDOFF_SEND_ATTEMPT_MS, sendDeadlineMs - Date.now());
      if (attemptMs <= 0) break;
      sendAttempts += 1;
      const attempt = await settleAfterAbort(
        () => options.queue.send(options.message, { contentType: "json", delaySeconds: 0 }),
        AbortSignal.timeout(attemptMs), { platformDeadlineMs: Date.now() + attemptMs },
      );
      if (attempt.status === "fulfilled") return "sent";
    }
    return sendAttempts === 0 ? "deadline" : "failed";
  };
  const sendStatus = validation.status === "aborted" ? "validate-timeout" as const
    : validation.status === "rejected" ? "failed" as const
      : validation.value ?? await send();
  const metrics = {
    ...options.metrics, sendStatus, validationDurationMs, sendAttempts,
    sendDurationMs: Date.now() - startedAt - validationDurationMs,
  };
  if (sendStatus === "failed" || sendStatus === "validate-timeout") {
    logWorkerEventArgs("handler", "warn", options.failureMessage, metrics);
  }
  const accountingMs = drainDeadlineMs - Date.now();
  if (accountingMs > 0) {
    await settleAfterAbort(() => options.account(JSON.stringify(metrics)),
      AbortSignal.timeout(Math.min(5_000, accountingMs)), { platformDeadlineMs: drainDeadlineMs });
  }
  return sendStatus;
}
