import {
  API_KEY_PICKUP_FAILURE_REASONS,
  ApiKeyPickupRedeemResponseSchema,
  type ApiKeyPickupFailureReason,
  type ApiKeyPickupRedeemRequest,
  type ApiKeyPickupRedeemResponse,
} from "@pharos/contracts/api-keys";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { isRecord } from "@shared/lib/type-guards";
import { buildRequestUrl } from "@/lib/api-url";

export class ApiKeyPickupError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: ApiKeyPickupFailureReason | null,
    readonly retryAfterSec: number | null,
  ) {
    super(message);
    this.name = "ApiKeyPickupError";
  }
}

export async function redeemApiKeyPickup(body: ApiKeyPickupRedeemRequest): Promise<ApiKeyPickupRedeemResponse> {
  const response = await fetch(buildRequestUrl(API_PATHS.keyPickupRedeem(), "POST"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
  });
  if (!response.ok) {
    const raw: unknown = await response.json().catch(() => null);
    const payload = isRecord(raw) ? raw : null;
    const reason = API_KEY_PICKUP_FAILURE_REASONS.find((value) => value === payload?.reason) ?? null;
    const message = typeof payload?.error === "string" ? payload.error : `Request failed with status ${response.status}`;
    // The browser may be unable to read this header across origins.
    const retryAfterSec = parseRetryAfterSeconds(response.headers.get("Retry-After")) ?? (response.status === 429 ? 60 : null);
    throw new ApiKeyPickupError(response.status, message, reason, retryAfterSec);
  }

  return ApiKeyPickupRedeemResponseSchema.parse(await response.json());
}
