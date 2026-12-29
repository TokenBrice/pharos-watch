import { timingSafeCompare } from "../../lib/auth";
import {
  logTelegramInvalidSecretAttempt,
  logTelegramMissingSecretAttempt,
} from "../common/log";

export type TelegramWebhookSecretAuthResult = "missing" | "valid" | "invalid";

export async function validateTelegramWebhookSecret(
  request: Request,
  webhookSecret?: string,
  previousWebhookSecret?: string,
): Promise<TelegramWebhookSecretAuthResult> {
  const providedSecret =
    request.headers.get("X-Telegram-Bot-Api-Secret-Token")?.trim() ?? "";
  if (!providedSecret) {
    logTelegramMissingSecretAttempt({
      hasCurrentSecret: Boolean(webhookSecret?.trim()),
      hasPreviousSecret: Boolean(previousWebhookSecret?.trim()),
    });
    return "missing";
  }

  const expectedSecrets = [
    webhookSecret?.trim(),
    previousWebhookSecret?.trim(),
  ].filter((secret): secret is string => Boolean(secret));
  const uniqueSecrets = Array.from(new Set(expectedSecrets));

  for (const secret of uniqueSecrets) {
    if (await timingSafeCompare(providedSecret, secret)) {
      return "valid";
    }
  }

  logTelegramInvalidSecretAttempt({
    hasCurrentSecret: Boolean(webhookSecret?.trim()),
    hasPreviousSecret: Boolean(previousWebhookSecret?.trim()),
    presentedLength: providedSecret.length,
  });
  return "invalid";
}
