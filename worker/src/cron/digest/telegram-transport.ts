import { skippedDigestDelivery, type DigestChannelOutcome } from "./platform";
import type { TelegramCreds } from "../../telegram/delivery/telegram";
import { throwIfAborted } from "../../lib/abort";
import { shouldAttemptFetch } from "../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { recordCronFailure } from "../../lib/cron-logger";

export function telegramOutboxDisposition(state: string) {
  if (state === "sent") return "delivered";
  if (state === "pending" || state === "sending") return "retryable";
  return "terminal-unsent";
}

export function mapTelegramDigestPermittedDelivery(
  delivery: {
    outcome: "sent" | "pending" | "execution_unknown" | "failed_permanent" | "skipped";
    state: string;
    errorClass: string | null;
  },
  labels: { success: string; alreadySent: string },
): DigestChannelOutcome {
  if (delivery.outcome === "sent") return { kind: "sent", label: labels.success, disposition: "delivered" };
  if (delivery.outcome === "pending") return { kind: "queued", reason: "pending", disposition: "retryable" };
  if (delivery.outcome === "skipped") {
    const disposition = telegramOutboxDisposition(delivery.state);
    if (disposition === "delivered") return skippedDigestDelivery("already-sent", labels.alreadySent);
    return { kind: "queued", reason: delivery.state, disposition };
  }
  return {
    kind: "failed",
    reason: `Telegram digest ${delivery.outcome}: ${delivery.errorClass ?? "unknown"}`,
    disposition: "terminal-unsent",
  };
}

/**
 * Digests share the generic Telegram API circuit with the alert dispatcher
 * and can open it on token rejection. While open the edition stays queued in the
 * outbox instead of crossing the send boundary.
 */
export async function runTelegramDigestDeliveryWithPermit(params: {
  db: D1Database;
  creds: TelegramCreds | null;
  owner: string;
  editionKey: string;
  signal?: AbortSignal;
  deliver: (creds: TelegramCreds) => Promise<DigestChannelOutcome>;
}): Promise<DigestChannelOutcome> {
  if (!params.creds) return skippedDigestDelivery("no-creds");

  throwIfAborted(params.signal);
  let allowed: boolean;
  try {
    allowed = await shouldAttemptFetch(params.db, CIRCUIT_SOURCE.TELEGRAM_API);
  } catch (error) {
    recordCronFailure(params.owner, error, {
      metadata: { stage: "telegram-transport-permit", editionKey: params.editionKey, fatal: false },
    });
    return { kind: "queued", reason: "transport-control-unavailable", disposition: "retryable" };
  }
  if (!allowed) return { kind: "queued", reason: "transport-circuit-open", disposition: "retryable" };

  try {
    throwIfAborted(params.signal);
    return await params.deliver(params.creds);
  } catch (error) {
    recordCronFailure(params.owner, error, {
      metadata: { stage: "channel-delivery", channel: "Telegram", editionKey: params.editionKey, fatal: false },
    });
    return { kind: "failed", reason: String(error).slice(0, 100), disposition: "retryable" };
  }
}
