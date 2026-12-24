import { markPreExecutionRetryable } from "./idempotency";
import type {
  ApiKeyCreateResponse,
  ApiKeyListResponse,
  ApiKeyMutationResponse,
  ApiKeyPlan,
  ApiKeyRotateResponse,
  ApiKeyTier,
} from "@pharos/contracts/api-keys";
import {
  API_KEY_DEFAULT_EXPIRY_SEC,
  API_KEY_DEFAULT_RATE_LIMIT_PER_MINUTE,
  API_KEY_TRAFFIC_CLASS_DEFAULT,
  buildApiKeyMaterial,
  buildPublicApiKeyReturningClause,
  buildPublicApiKeySelectQuery,
  clearApiKeyCache,
  clearApiKeyUsage,
  getNowSec,
  mapRowToSummary,
  normalizeCreateInput,
  normalizeUpdateInput,
  recordApiKeyAudit,
  requireApiKeyPepper,
  selectApiKeyById,
  selectPublicApiKeyById,
  type ApiKeyAuditActor,
  type ApiKeyDb,
  type ApiKeyPublicRow,
} from "./api-key-core";
import { errorResponse } from "./api-response";
import { logWorkerEvent } from "./structured-log";
import type { MinimalD1RunResult, MinimalD1Statement } from "./minimal-d1";

function apiKeyPostWriteReadbackFailure(action: "create" | "update" | "deactivate" | "rotate"): Response {
  const recovery =
    action === "rotate"
      ? "Inspect the key prefix in inventory. If it changed, the prior token is revoked and the replacement token is unavailable; start a new rotation intent to issue another token."
      : "Inspect API-key inventory before starting a new intent; the requested write may already have completed.";
  return new Response(
    JSON.stringify({
      error: "api_key_post_write_readback_failed",
      message: `API key ${action} may have completed, but the authoritative readback failed.`,
      recovery,
    }),
    {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "X-Execution-Certainty": "unknown",
      },
    },
  );
}

type ApiKeyBatchDb = ApiKeyDb & { batch(statements: MinimalD1Statement[]): Promise<MinimalD1RunResult[]> };

// Rotate grants are re-checked only at redemption, so without this a
// reactivated key or a restored owner email would revive an emailed code.
function revokePendingRotateGrants(db: ApiKeyDb, id: number, nowSec: number): MinimalD1Statement {
  return db.prepare(`UPDATE api_key_email_grants SET revoked_at = ?, revoke_reason = 'stale'
    WHERE api_key_id = ? AND purpose = 'rotate' AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
    .bind(nowSec, id, nowSec);
}

export async function listApiKeys(db: ApiKeyDb, nowSec = getNowSec()): Promise<ApiKeyListResponse> {
  const rows = await db
    .prepare(
      `${buildPublicApiKeySelectQuery()}
     ORDER BY created_at DESC, id DESC`,
    )
    .all<ApiKeyPublicRow>();

  return {
    generatedAt: nowSec,
    keys: (rows.results ?? []).map(mapRowToSummary),
  };
}

export async function createApiKey(
  db: ApiKeyDb,
  pepper: string | undefined,
  body: Record<string, unknown>,
  nowSec = getNowSec(),
  operator?: string,
): Promise<ApiKeyCreateResponse | Response> {
  const effectivePepper = requireApiKeyPepper(pepper);
  if (effectivePepper instanceof Response) {
    return markPreExecutionRetryable(effectivePepper);
  }

  const spec = resolveCreateApiKeySpec(body, nowSec);
  if (spec instanceof Response) return spec;

  return createTrustedApiKey(db, effectivePepper, spec, nowSec, {
    actor: "admin",
    action: "created",
    detail: { name: spec.name, tier: spec.tier, plan: spec.plan, ...(operator ? { operator } : {}) },
  });
}

export function resolveCreateApiKeySpec(
  body: Record<string, unknown>,
  nowSec: number,
): TrustedApiKeyCreateInput | Response {
  const parsed = normalizeCreateInput(body);
  if (parsed instanceof Response) return parsed;

  const expiresAt = parsed.expiresAt === undefined ? nowSec + API_KEY_DEFAULT_EXPIRY_SEC : parsed.expiresAt;
  if (expiresAt != null && expiresAt <= nowSec) {
    return errorResponse(400, "expiresAt must be in the future when creating an API key");
  }
  const tier = parsed.tier ?? "standard";
  return {
    name: parsed.name,
    ownerEmail: parsed.ownerEmail ?? null,
    tier,
    plan: tier === "standard" ? (parsed.plan === undefined ? "free_partner" : parsed.plan) : null,
    rateLimitPerMinute: parsed.rateLimitPerMinute ?? API_KEY_DEFAULT_RATE_LIMIT_PER_MINUTE,
    monthlyRequestQuota: parsed.monthlyRequestQuota ?? null,
    expiresAt,
  };
}

export interface TrustedApiKeyCreateInput {
  name: string;
  ownerEmail: string | null;
  tier: ApiKeyTier;
  plan: ApiKeyPlan | null;
  rateLimitPerMinute: number;
  monthlyRequestQuota: number | null;
  expiresAt: number | null;
  isActive?: boolean;
}

export interface TrustedApiKeyAuditInput {
  actor: ApiKeyAuditActor;
  action: "created";
  detail?: Record<string, unknown>;
}

/**
 * The credential row is the commit point: a failed audit insert must not turn a
 * committed create/rotate into an unknown outcome and strand the one-time token.
 */
export async function recordApiKeyAuditOrLog(
  db: ApiKeyDb,
  apiKeyId: number,
  action: Parameters<typeof recordApiKeyAudit>[2],
  detail: Record<string, unknown> | undefined,
  nowSec: number,
  actor: ApiKeyAuditActor = "admin",
): Promise<void> {
  try {
    await recordApiKeyAudit(db, apiKeyId, action, detail, nowSec, actor);
  } catch (error) {
    logWorkerEvent({
      scope: "api",
      level: "error",
      event: "api_key_audit_write_failed",
      route: action,
      message: "API key credential write committed but its audit row was not persisted",
      error,
    });
  }
}

/**
 * Prepared `INSERT ... RETURNING` for one issued key, not yet executed, so the
 * donor claim can put it in a `db.batch()` alongside its claim row. Generic over
 * the statement type: a real `D1Database` yields a batchable `D1PreparedStatement`.
 */
export function buildTrustedApiKeyInsertStatement<TStatement extends MinimalD1Statement>(
  db: { prepare(query: string): TStatement },
  material: { keyPrefix: string; secretHash: string },
  input: TrustedApiKeyCreateInput,
  nowSec: number,
): TStatement {
  return db
    .prepare(
      `INSERT INTO api_keys (
       key_prefix,
       secret_hash,
       name,
       owner_email,
       tier,
       plan,
       traffic_class,
       rate_limit_per_minute,
       monthly_request_quota,
       is_active,
       expires_at,
       created_at,
       updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ${buildPublicApiKeyReturningClause()}`,
    )
    .bind(
      material.keyPrefix,
      material.secretHash,
      input.name,
      input.ownerEmail,
      input.tier,
      input.plan,
      // Attribution label only; the real request lane is derived per request in
      // handlers/http/gates.ts, so issuance always writes the external default.
      API_KEY_TRAFFIC_CLASS_DEFAULT,
      input.rateLimitPerMinute,
      input.monthlyRequestQuota,
      input.isActive === false ? 0 : 1,
      input.expiresAt,
      nowSec,
      nowSec,
      // `bind` is declared to return the minimal shape; the runtime object is
      // whatever `prepare` produced.
    ) as TStatement;
}

async function createTrustedApiKey(
  db: ApiKeyDb,
  pepper: string,
  input: TrustedApiKeyCreateInput,
  nowSec = getNowSec(),
  audit: TrustedApiKeyAuditInput | null = null,
): Promise<ApiKeyCreateResponse | Response> {
  const material = await buildApiKeyMaterial(pepper);
  const createdRow = await buildTrustedApiKeyInsertStatement(db, material, input, nowSec).first<ApiKeyPublicRow>();

  if (!createdRow) {
    return apiKeyPostWriteReadbackFailure("create");
  }

  clearApiKeyCache(material.keyPrefix);
  if (audit) {
    await recordApiKeyAuditOrLog(db, createdRow.id, audit.action, audit.detail, nowSec, audit.actor);
  }
  return {
    key: mapRowToSummary(createdRow),
    token: material.token,
  };
}

export async function updateApiKey(
  db: ApiKeyBatchDb,
  id: number,
  body: Record<string, unknown>,
  nowSec = getNowSec(),
  operator?: string,
): Promise<ApiKeyMutationResponse | Response> {
  const existing = await selectApiKeyById(db, id);
  if (!existing) {
    return errorResponse(404, "API key not found");
  }

  const parsed = normalizeUpdateInput(body);
  if (parsed instanceof Response) {
    return parsed;
  }

  const effectiveTier = parsed.tier ?? existing.tier;
  if (parsed.plan != null && effectiveTier !== "standard") {
    return errorResponse(400, "plan can only be set for standard tier API keys");
  }

  const assignments: string[] = [];
  const bindings: unknown[] = [];
  if (parsed.name !== undefined) {
    assignments.push("name = ?");
    bindings.push(parsed.name);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "ownerEmail")) {
    assignments.push("owner_email = ?");
    bindings.push(parsed.ownerEmail ?? null);
  }
  if (parsed.tier !== undefined) {
    assignments.push("tier = ?");
    bindings.push(parsed.tier);
  }
  const shouldClearPlanForTier = parsed.tier !== undefined && parsed.tier !== "standard";
  if (Object.prototype.hasOwnProperty.call(parsed, "plan") || shouldClearPlanForTier) {
    assignments.push("plan = ?");
    bindings.push(shouldClearPlanForTier ? null : (parsed.plan ?? null));
  }
  if (parsed.rateLimitPerMinute !== undefined) {
    assignments.push("rate_limit_per_minute = ?");
    bindings.push(parsed.rateLimitPerMinute);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "monthlyRequestQuota")) {
    assignments.push("monthly_request_quota = ?");
    bindings.push(parsed.monthlyRequestQuota ?? null);
  }
  if (parsed.isActive !== undefined) {
    assignments.push("is_active = ?");
    bindings.push(parsed.isActive ? 1 : 0);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "expiresAt")) {
    assignments.push("expires_at = ?");
    bindings.push(parsed.expiresAt ?? null);
  }
  assignments.push("updated_at = ?");
  bindings.push(nowSec);

  // Only the requested columns move, and the prefix predicate fences a
  // concurrent rotation: a read-modify-write here would silently revive a
  // credential another request had just deactivated.
  const keyUpdate = db
    .prepare(`UPDATE api_keys SET ${assignments.join(", ")} WHERE id = ? AND key_prefix = ?`)
    .bind(...bindings, id, existing.key_prefix);
  const ownerEmailChanged = Object.prototype.hasOwnProperty.call(parsed, "ownerEmail")
    && (parsed.ownerEmail ?? null) !== (existing.owner_email?.trim().toLowerCase() || null);
  const [result] = parsed.isActive === false || ownerEmailChanged
    ? await db.batch([keyUpdate, revokePendingRotateGrants(db, id, nowSec)])
    : [await keyUpdate.run()];
  if ((result?.meta?.changes ?? 0) === 0) {
    return errorResponse(409, "API key changed concurrently; re-read it before updating");
  }

  clearApiKeyCache(existing.key_prefix);
  clearApiKeyUsage(id);
  // A deactivation through the update path is the same lifecycle event as the
  // dedicated deactivate route, so it gets the "deactivated" action, not
  // "updated"; updates may still shorten the expiry.
  const action = parsed.isActive === false ? "deactivated" : "updated";
  const auditDetail: Record<string, unknown> = {
    ...parsed,
    ...(shouldClearPlanForTier && existing.plan != null && !Object.prototype.hasOwnProperty.call(parsed, "plan")
      ? { plan: null }
      : {}),
    ...(operator ? { operator } : {}),
  };
  await recordApiKeyAuditOrLog(db, id, action, auditDetail, nowSec);
  const updated = await selectPublicApiKeyById(db, id);
  if (!updated) {
    return apiKeyPostWriteReadbackFailure(action === "deactivated" ? "deactivate" : "update");
  }

  return { key: mapRowToSummary(updated) };
}

export async function deactivateApiKey(
  db: ApiKeyBatchDb,
  id: number,
  nowSec = getNowSec(),
  operator?: string,
): Promise<ApiKeyMutationResponse | Response> {
  const existing = await selectApiKeyById(db, id);
  if (!existing) {
    return errorResponse(404, "API key not found");
  }

  await db.batch([
    db.prepare("UPDATE api_keys SET is_active = 0, updated_at = ? WHERE id = ?").bind(nowSec, id),
    revokePendingRotateGrants(db, id, nowSec),
  ]);

  clearApiKeyCache(existing.key_prefix);
  clearApiKeyUsage(id);
  await recordApiKeyAuditOrLog(db, id, "deactivated", operator ? { operator } : undefined, nowSec);
  const updated = await selectPublicApiKeyById(db, id);
  if (!updated) {
    return apiKeyPostWriteReadbackFailure("deactivate");
  }

  return { key: mapRowToSummary(updated) };
}

export async function rotateApiKey(
  db: ApiKeyBatchDb,
  pepper: string | undefined,
  id: number,
  nowSec = getNowSec(),
  operator?: string,
): Promise<ApiKeyRotateResponse | Response> {
  const effectivePepper = requireApiKeyPepper(pepper);
  if (effectivePepper instanceof Response) {
    return markPreExecutionRetryable(effectivePepper);
  }

  const existing = await selectApiKeyById(db, id);
  if (!existing) {
    return errorResponse(404, "API key not found");
  }

  const material = await buildApiKeyMaterial(effectivePepper);
  const keyUpdate = db
    .prepare(
      `UPDATE api_keys
     SET
       key_prefix = ?,
       secret_hash = ?,
       last_used_at = NULL,
       last_used_route = NULL,
       updated_at = ?
     WHERE id = ? AND key_prefix = ?`,
    )
    .bind(material.keyPrefix, material.secretHash, nowSec, id, existing.key_prefix);
  // Both writes are fenced on the prefix this request observed, so concurrent
  // rotations cannot both mint a token and the donor mapping moves with the
  // credential that actually rotated. Either both writes commit or neither does.
  const claimUpdate = db
    .prepare("UPDATE api_key_donor_claims SET key_prefix = ? WHERE key_prefix = ?")
    .bind(material.keyPrefix, existing.key_prefix);
  const [, keyResult] = await db.batch([claimUpdate, keyUpdate]);
  if ((keyResult?.meta?.changes ?? 0) === 0) {
    return errorResponse(409, "API key changed concurrently; re-read it before rotating");
  }

  clearApiKeyCache(existing.key_prefix);
  clearApiKeyCache(material.keyPrefix);
  clearApiKeyUsage(id);
  await recordApiKeyAuditOrLog(db, id, "rotated", operator ? { operator } : undefined, nowSec);
  const updated = await selectPublicApiKeyById(db, id);
  if (!updated) {
    return apiKeyPostWriteReadbackFailure("rotate");
  }

  return {
    key: mapRowToSummary(updated),
    token: material.token,
  };
}
