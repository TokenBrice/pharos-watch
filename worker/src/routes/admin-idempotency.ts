import type {
  DynamicAdminEndpointMatch,
  EndpointDefinitionByKey,
  EndpointKey,
} from "@shared/lib/api-endpoints/definitions";
import type { IdempotentActionOptions } from "../lib/idempotency";
import { parseJsonObject } from "../lib/json-parse";

function redactOneTimeTokenForReplay(responseBody: string, responseStatus: number): string {
  if (responseStatus < 200 || responseStatus >= 300) {
    return JSON.stringify({
      error: "API key lifecycle action failed",
      httpStatus: responseStatus,
      sensitiveResponseRedacted: true,
    });
  }
  try {
    const parsed = parseJsonObject<{ key?: unknown }>(responseBody);
    if (!parsed?.key || typeof parsed.key !== "object") {
      return JSON.stringify({
        tokenUnavailableOnReplay: true,
        recovery: "The response identity was unavailable. Inspect API-key inventory before rotating the affected key.",
      });
    }
    const key = parsed.key as Record<string, unknown>;
    const safeKey = Object.fromEntries(
      [
        "id",
        "keyPrefix",
        "maskedToken",
        "name",
        "ownerEmail",
        "tier",
        "plan",
        "trafficClass",
        "rateLimitPerMinute",
        "monthlyRequestQuota",
        "isActive",
        "expiresAt",
        "createdAt",
        "updatedAt",
        "lastUsedAt",
        "lastUsedRoute",
      ].filter((field) => Object.prototype.hasOwnProperty.call(key, field)).map((field) => [field, key[field]]),
    );
    return JSON.stringify({
      key: safeKey,
      tokenUnavailableOnReplay: true,
      recovery: "The one-time plaintext token is not persisted. Rotate the identified API key to issue a new token.",
    });
  } catch {
    return JSON.stringify({
      tokenUnavailableOnReplay: true,
      recovery: "The one-time plaintext token is not persisted. Inspect API-key inventory before rotating the affected key.",
    });
  }
}

const SENSITIVE_TOKEN_REPLAY = { sensitiveReplayBody: redactOneTimeTokenForReplay } as const;

interface AdminAction {
  action: string;
  options?: IdempotentActionOptions;
}

type MixedAdminKey = Extract<
  EndpointDefinitionByKey<EndpointKey>,
  { adminRequired: true; methods: readonly ["GET", "POST"] }
>["key"];

// These paths serve both GET and POST. Preserve the existing D1 action names
// and never claim a key for inventory reads or a DEWS preview.
const POST_ACTIONS: Partial<Record<EndpointKey, AdminAction>> = {
  "backfill-dews": { action: "backfill-dews" },
  "api-keys": { action: "api-key-create", options: SENSITIVE_TOKEN_REPLAY },
  "api-key-email-deliveries": {
    action: "api-key-email-delivery-create",
    options: {
      isExecutionOutcomeUnknown: (response) => response.headers.get("X-Execution-Certainty")?.trim().toLowerCase() === "unknown",
    },
  },
} satisfies Record<MixedAdminKey, AdminAction>;

export function staticAdminAction(key: EndpointKey, mutatingAdmin: boolean, request: Request): AdminAction | undefined {
  const post = POST_ACTIONS[key];
  if (post) return request.method === "POST" ? post : undefined;
  return mutatingAdmin ? { action: key } : undefined;
}

export function dynamicAdminAction(key: DynamicAdminEndpointMatch["key"]): AdminAction {
  return { action: key, options: key === "api-key-rotate" ? SENSITIVE_TOKEN_REPLAY : undefined };
}
