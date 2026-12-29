import { WEEK_SECONDS } from "@shared/lib/time-constants";
import type { ApiKeySummary } from "@pharos/contracts/api-keys";
import {
  createApiKey,
  deactivateApiKey,
  listApiKeys,
  rotateApiKey,
  updateApiKey,
} from "../lib/api-key-admin";
import { jsonResponse } from "../lib/api-response";
import { parseOptionalRequestJsonObject } from "../lib/api-json-body";
import type { AdminRouteContext } from "../lib/route-wrappers";

interface ApiKeysRouteContext extends AdminRouteContext {
  apiKeyHashPepper?: string;
}

interface ApiKeyByIdRouteContext extends ApiKeysRouteContext {
  apiKeyId: number;
}

/**
 * Cloudflare Access-verified operator email, trusted only because these
 * handlers run behind the admin gate that verified the Access JWT upstream
 * (same trust model as the `actor` column in `logAdminAction`).
 */
function adminOperatorEmail(request: Request): string {
  return request.headers.get("Cf-Access-Authenticated-User-Email")?.trim() || "internal";
}

const AUDIT_ANOMALY_ACTIONS = ["rotated", "deactivated"] as const;

function isApiKeyExpiringSoon(key: ApiKeySummary, nowSeconds: number): boolean {
  return key.isActive
    && key.expiresAt != null
    && key.expiresAt > nowSeconds
    && key.expiresAt - nowSeconds <= WEEK_SECONDS;
}

export async function handleCredentialLifecycleSummaryRoute({ db }: ApiKeysRouteContext): Promise<Response> {
  const inventory = await listApiKeys(db);
  const nowSeconds = inventory.generatedAt;

  let active = 0;
  let expiringSoon = 0;
  let expired = 0;
  let nonExpiring = 0;

  for (const key of inventory.keys) {
    if (key.isActive) active += 1;
    if (isApiKeyExpiringSoon(key, nowSeconds)) expiringSoon += 1;
    if (key.expiresAt != null && key.expiresAt <= nowSeconds) expired += 1;
    if (key.expiresAt == null) nonExpiring += 1;
  }

  const anomalyResult = await db.prepare(
    `SELECT COUNT(*) AS count
     FROM api_key_audit_log
     WHERE action IN (?, ?)
       AND created_at >= ?`,
  )
    .bind(...AUDIT_ANOMALY_ACTIONS, nowSeconds - WEEK_SECONDS)
    .first<{ count: number | null }>();

  return jsonResponse({
    generatedAt: nowSeconds,
    totalKeys: inventory.keys.length,
    active,
    expiringSoon,
    expired,
    nonExpiring,
    auditAnomalies7d: anomalyResult?.count ?? null,
  }, { noStore: true });
}

export async function handleApiKeysRoute({ db, request, apiKeyHashPepper }: ApiKeysRouteContext): Promise<Response> {
  if (request.method === "POST") {
    const body = await parseOptionalRequestJsonObject(request);
    if (body instanceof Response) {
      return body;
    }
    const created = await createApiKey(db, apiKeyHashPepper, body, undefined, adminOperatorEmail(request));
    if (created instanceof Response) {
      return created;
    }
    return jsonResponse(created, { status: 201, noStore: true });
  }

  const response = await listApiKeys(db);
  return jsonResponse(response, { noStore: true });
}

export async function handleApiKeyUpdateRoute({ db, request, apiKeyId }: ApiKeyByIdRouteContext): Promise<Response> {
  const body = await parseOptionalRequestJsonObject(request);
  if (body instanceof Response) {
    return body;
  }
  const updated = await updateApiKey(db, apiKeyId, body, undefined, adminOperatorEmail(request));
  if (updated instanceof Response) {
    return updated;
  }
  return jsonResponse(updated, { noStore: true });
}

export async function handleApiKeyDeactivateRoute({ db, request, apiKeyId }: ApiKeyByIdRouteContext): Promise<Response> {
  const result = await deactivateApiKey(db, apiKeyId, undefined, adminOperatorEmail(request));
  if (result instanceof Response) {
    return result;
  }
  return jsonResponse(result, { noStore: true });
}

export async function handleApiKeyRotateRoute({ db, request, apiKeyId, apiKeyHashPepper }: ApiKeyByIdRouteContext): Promise<Response> {
  const result = await rotateApiKey(db, apiKeyHashPepper, apiKeyId, undefined, adminOperatorEmail(request));
  if (result instanceof Response) {
    return result;
  }
  return jsonResponse(result, { noStore: true });
}
