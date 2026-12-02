import { ApiKeyPickupRedeemRequestSchema, type ApiKeyPickupFailureReason } from "@pharos/contracts/api-keys";
import { clientAddressLimiterSubject } from "@shared/lib/client-ip-hash";
import { API_KEY_EMAIL_DELIVERY_OPEN } from "@shared/lib/public-api-contract";
import { getNowSec, requireApiKeyPepper } from "../lib/api-key-core";
import { redeemApiKeyEmailDelivery } from "../lib/api-key-email-deliveries";
import { parseRequestJsonWithSchema } from "../lib/api-json-body";
import { jsonResponse } from "../lib/api-response";
import { logWorkerEvent } from "../lib/structured-log";
import type { RouteContextFor } from "../routes/shared";

const UNAVAILABLE = "Key pickup is temporarily unavailable. Try again in a moment.";
const OUTCOME_UNKNOWN =
  "Key pickup could not be confirmed. Try submitting the code once more; if it reports invalid or expired, contact Pharos for a replacement key.";
const INVALID = "Invalid or expired pickup code.";

function logOutcome(outcome: string, status: number): void {
  logWorkerEvent({
    scope: "api",
    level: status < 400 ? "info" : "warn",
    event: "api_key_pickup_outcome",
    route: "key-pickup-redeem",
    status,
    message: outcome,
  });
}

function pickupError(status: number, error: string, reason: ApiKeyPickupFailureReason): Response {
  logOutcome(reason, status);
  return jsonResponse({ error, reason }, {
    status,
    noStore: true,
    ...(status === 429 ? { retryAfterSec: 60 } : {}),
  });
}

export async function handleApiKeyPickupRedeem(
  { db, request, execCtx, apiKeyHashPepper, keyPickupRateLimit, emailSender, emailDeliveryDisabled }: Pick<
    RouteContextFor<["apiKeyHashPepper", "keyPickupRateLimit", "emailSender"]>,
    "db" | "request" | "execCtx" | "apiKeyHashPepper" | "keyPickupRateLimit" | "emailSender" | "emailDeliveryDisabled"
  >,
  nowSec?: number,
): Promise<Response> {
  if (!API_KEY_EMAIL_DELIVERY_OPEN || emailDeliveryDisabled) return pickupError(403, "Email delivery is paused.", "delivery_paused");
  if (!keyPickupRateLimit) return pickupError(503, UNAVAILABLE, "rate_limiter_missing");

  try {
    const key = clientAddressLimiterSubject(request.headers.get("CF-Connecting-IP")) ?? "unknown";
    if (!(await keyPickupRateLimit.limit({ key })).success) {
      return pickupError(429, "Too many pickup attempts. Try again in 60 seconds.", "rate_limited");
    }
  } catch {
    return pickupError(503, UNAVAILABLE, "rate_limit_unavailable");
  }

  const body = await parseRequestJsonWithSchema(request, ApiKeyPickupRedeemRequestSchema, { maxBytes: 1024 });
  if (body instanceof Response) return pickupError(body.status, "Invalid pickup request.", "body_invalid");

  const pepper = requireApiKeyPepper(apiKeyHashPepper);
  if (pepper instanceof Response) return pickupError(503, UNAVAILABLE, "pickup_unavailable");
  const effectiveNowSec = nowSec ?? getNowSec();
  const result = await redeemApiKeyEmailDelivery(db, pepper, body.code, effectiveNowSec, {
    emailSender, waitUntil: (promise) => execCtx.waitUntil(promise),
  }).catch((error) => {
    logWorkerEvent({
      scope: "api",
      level: "error",
      event: "api_key_pickup_unexpected_error",
      route: "key-pickup-redeem",
      message: "Unexpected error during API key pickup redemption",
      error,
    });
    return "pickup_unavailable" as const;
  });
  if (result === "pickup_invalid") return pickupError(400, INVALID, result);
  if (result === "pickup_unavailable") return pickupError(503, UNAVAILABLE, result);
  if (result === "pickup_outcome_unknown") return pickupError(503, OUTCOME_UNKNOWN, result);

  const status = result.status === "issued" ? 201 : 200;
  logOutcome(result.status, status);
  return jsonResponse(result, { status, noStore: true });
}
