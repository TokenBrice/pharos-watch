import { V9_CONTINUATION_QUEUE_NAME, V9ContinuationMessageSchema } from "@shared/types/v9-continuation";
import type { HeavyEnv } from "../lib/env";
import { getContinuationDelivery } from "../lib/queue-continuation-consumer";
import { logWorkerEventArgs } from "../lib/structured-log";

/** Reject foreign, malformed and disabled deliveries before loading the R2 catalog or evaluator. */
export function admitV9Continuation(batch: MessageBatch<unknown>, env: HeavyEnv) {
  const delivery = getContinuationDelivery(batch, V9_CONTINUATION_QUEUE_NAME, "v9-queue");
  if (!delivery) return;
  const parsed = V9ContinuationMessageSchema.safeParse(delivery.body);
  if (!parsed.success) {
    logWorkerEventArgs("handler", "warn", "[v9-queue] Acked invalid continuation payload", {
      deliveryId: delivery.id,
      reason: "invalid-continuation-payload",
    });
    delivery.ack();
    return;
  }
  if (env.WORKER_V9_QUEUE_MODE !== "on") {
    logWorkerEventArgs("handler", "info", "[v9-queue] Acked continuation while WORKER_V9_QUEUE_MODE is off", {
      deliveryId: delivery.id,
      runId: parsed.data.runId,
      stage: parsed.data.stage,
      reason: "v9-queue-mode-off",
    });
    delivery.ack();
    return;
  }

  return { delivery, message: parsed.data };
}
