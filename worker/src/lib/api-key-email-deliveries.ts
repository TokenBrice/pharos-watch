import {
  ApiKeyEmailIssueSpecSchema,
  type ApiKeyEmailDeliveryCreateRequest,
  type ApiKeyEmailDeliveryCreateResponse,
  type ApiKeyEmailDeliveryListResponse,
  type ApiKeyEmailDeliveryRevokeReason,
  type ApiKeyEmailDeliverySummary,
  type ApiKeyEmailIssueSpec,
  type ApiKeyPickupRedeemResponse,
  type ApiKeyPickupSummary,
} from "@pharos/contracts/api-keys";
import { API_KEY_EMAIL_DELIVERY_TTL_SEC, API_KEY_EMAIL_ROTATION_DELIVERY_TTL_SEC } from "@shared/lib/ops-limits";
import { logAdminAction } from "./admin-action-audit";
import { recordApiKeyAuditOrLog, resolveCreateApiKeySpec } from "./api-key-admin";
import {
  buildApiKeyMaterial, buildPublicApiKeyReturningClause,
  clearApiKeyCache, clearApiKeyUsage, getNowSec, maskApiKeyToken, parseValidatedEmail,
  resolveApiKeyMonthlyRequestQuota, resolveApiKeyPlan, selectPublicApiKeyById, type ApiKeyPublicRow,
} from "./api-key-core";
import { jsonResponse } from "./api-response";
import { buildApiKeyPickupEmail, buildApiKeyPickupNoticeEmail, sendTransactionalEmail } from "./email-sender";
import { bytesToHex, sha256Hex } from "./hash";
import { logWorkerEvent } from "./structured-log";

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{16}$/;
const DEFAULT_RECOVERY_DELAYS_MS = [150, 350, 750] as const;
const codeHash = (normalized: string) => sha256Hex(`api-key-email-pickup:v1:${normalized}`);

const DONOR_CLAIM_ABSENT = "NOT EXISTS (SELECT 1 FROM api_key_donor_claims WHERE key_prefix = k.key_prefix)";
const ROTATION_ELIGIBILITY = `k.is_active = 1 AND k.tier = 'standard' AND k.plan IS NOT NULL
  AND (k.expires_at IS NULL OR k.expires_at > ?)
  AND ${DONOR_CLAIM_ABSENT}`;

const GRANT_REDEEMABLE = "redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?";
const GRANT_CLAIMED_BY_REQUEST = `EXISTS (
  SELECT 1 FROM api_key_email_grants WHERE id = ? AND redeemed_at = ? AND redeemed_key_prefix = ? LIMIT 1
)`;

export async function listApiKeyEmailDeliveries(db: D1Database, nowSec = getNowSec()): Promise<ApiKeyEmailDeliveryListResponse> {
  const { results } = await db.prepare(
    `SELECT g.id, g.purpose, g.email_norm AS email, g.key_name AS keyName, g.plan,
      g.api_key_id AS apiKeyId, g.expected_key_prefix AS expectedKeyPrefix, g.created_by AS createdBy,
      g.provider_message_id AS providerMessageId, g.expires_at AS expiresAt, g.redeemed_at AS redeemedAt,
      g.redeemed_key_prefix AS redeemedKeyPrefix, g.revoked_at AS revokedAt, g.revoke_reason AS revokeReason,
      g.created_at AS createdAt,
      CASE
        WHEN g.redeemed_at IS NOT NULL THEN 'redeemed'
        WHEN g.revoke_reason = 'stale' THEN 'stale'
        WHEN g.revoked_at IS NOT NULL THEN 'revoked'
        WHEN g.expires_at <= ? THEN 'expired'
        WHEN g.purpose = 'rotate' AND (k.id IS NULL OR k.key_prefix IS NOT g.expected_key_prefix
          OR lower(trim(k.owner_email)) IS NOT g.email_norm OR NOT (${ROTATION_ELIGIBILITY})) THEN 'stale'
        ELSE 'pending'
      END AS status
    FROM api_key_email_grants g
    LEFT JOIN api_keys k ON k.id = g.api_key_id
    WHERE g.id IN (SELECT id FROM api_key_email_grants ORDER BY created_at DESC, id DESC LIMIT 100)
      OR (g.redeemed_at IS NULL AND g.revoked_at IS NULL AND g.expires_at > ?)
    ORDER BY g.created_at DESC, g.id DESC`,
  ).bind(nowSec, nowSec, nowSec).all<ApiKeyEmailDeliverySummary>();
  return { generatedAt: nowSec, deliveries: results };
}

interface DeliveryContext {
  db: D1Database;
  emailSender: SendEmail;
  operator: string;
  markPreExecution?: (response: Response) => Response;
}

type DeliveryTarget =
  | { purpose: "issue"; deliveryEmail: string; emailNorm: string; spec: ApiKeyEmailIssueSpec }
  | {
    purpose: "rotate";
    deliveryEmail: string;
    emailNorm: string;
    spec: ApiKeyEmailIssueSpec;
    apiKeyId: number;
    keyPrefix: string;
    trafficClass: ApiKeyPublicRow["traffic_class"];
  };

function deliveryError(
  status: number,
  error: string,
  reason: string,
  headers?: Record<string, string>,
): Response {
  return jsonResponse({ error, reason }, { status, noStore: true, ...(headers ? { headers } : {}) });
}

function deliveryOutcomeUnknown(): Response {
  return jsonResponse({
    error: "Email delivery could not be confirmed. Inspect Email deliveries before starting a new intent.",
    reason: "email_delivery_unavailable",
  }, { status: 503, noStore: true, headers: { "X-Execution-Certainty": "unknown" } });
}

export async function createIssueEmailDelivery(
  context: DeliveryContext,
  input: Extract<ApiKeyEmailDeliveryCreateRequest, { purpose: "issue" }>,
  nowSec = getNowSec(),
): Promise<Response> {
  const email = parseValidatedEmail(input.ownerEmail);
  if (!email) return deliveryError(400, "A valid recipient email is required.", "owner_email_invalid");

  const spec = resolveCreateApiKeySpec({ ...input, tier: input.tier ?? "standard" }, nowSec);
  if (spec instanceof Response) return spec;
  if (spec.tier !== "standard" || !input.plan || !spec.plan) {
    return deliveryError(400, "Email delivery requires a standard key with an explicit plan.", "plan_required");
  }
  const { name, plan, rateLimitPerMinute, monthlyRequestQuota, expiresAt } = spec;
  return createDelivery(context, {
    purpose: "issue",
    deliveryEmail: email.delivery,
    emailNorm: email.normalized,
    spec: { name, plan, rateLimitPerMinute, monthlyRequestQuota, expiresAt },
  }, nowSec);
}

export async function createRotateEmailDelivery(
  context: DeliveryContext,
  input: Extract<ApiKeyEmailDeliveryCreateRequest, { purpose: "rotate" }>,
  nowSec = getNowSec(),
): Promise<Response> {
  const key = await selectPublicApiKeyById(context.db, input.apiKeyId);
  if (!key) return deliveryError(404, "API key not found.", "key_not_found");
  if (
    (input.expectedKeyPrefix != null && key.key_prefix !== input.expectedKeyPrefix)
    || (
      input.expectedOwnerEmail !== undefined
      && input.expectedOwnerEmail.trim().toLowerCase() !== (key.owner_email ?? "").trim().toLowerCase()
    )
  ) {
    return deliveryError(
      409,
      "API key changed since it was loaded. Refresh inventory and confirm again.",
      "key_changed",
    );
  }
  if (key.tier !== "standard") return deliveryError(400, "Email delivery requires a standard key.", "tier_invalid");
  if (key.is_active !== 1 || (key.expires_at != null && key.expires_at <= nowSec)) {
    return deliveryError(409, "API key is inactive or expired.", "key_inactive");
  }
  const plan = resolveApiKeyPlan(key);
  if (!plan) return deliveryError(409, "Assign a plan before sending a rotation email.", "plan_required");
  const email = parseValidatedEmail(key.owner_email);
  if (!email) return deliveryError(400, "A valid recipient email is required.", "owner_email_invalid");

  const claim = await context.db.prepare("SELECT 1 FROM api_key_donor_claims WHERE key_prefix = ? LIMIT 1")
    .bind(key.key_prefix).first();
  if (claim) return deliveryError(409, "Email rotation is unavailable for donor-claimed keys.", "donor_claimed_key");

  const spec = {
    name: key.name, plan, rateLimitPerMinute: key.rate_limit_per_minute,
    monthlyRequestQuota: key.monthly_request_quota ?? null, expiresAt: key.expires_at,
  };
  return createDelivery(context, {
    purpose: "rotate",
    deliveryEmail: email.delivery,
    emailNorm: email.normalized,
    spec,
    apiKeyId: input.apiKeyId,
    keyPrefix: key.key_prefix,
    trafficClass: key.traffic_class,
  }, nowSec);
}

async function createDelivery(
  { db, emailSender, operator, markPreExecution }: DeliveryContext,
  target: DeliveryTarget,
  nowSec: number,
): Promise<Response> {
  const { purpose, deliveryEmail, emailNorm, spec } = target;
  const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => CODE_ALPHABET[byte & 31]).join("");
  // A rotate code replaces the live key when redeemed, so it gets the shorter window.
  const defaultExpiresAt = nowSec
    + (purpose === "rotate" ? API_KEY_EMAIL_ROTATION_DELIVERY_TTL_SEC : API_KEY_EMAIL_DELIVERY_TTL_SEC);
  const expiresAt = spec.expiresAt != null ? Math.min(defaultExpiresAt, spec.expiresAt) : defaultExpiresAt;
  const payload = buildApiKeyPickupEmail({
    ...spec, purpose, to: deliveryEmail, code, pickupExpiresAt: expiresAt,
    monthlyRequestQuota: resolveApiKeyMonthlyRequestQuota({
      ...spec, tier: "standard", trafficClass: purpose === "rotate" ? target.trafficClass : "external",
    }),
  });

  const match = purpose === "issue" ? "email_norm = ? AND key_name = ?" : "api_key_id = ?";
  const matchValues = purpose === "issue" ? [emailNorm, spec.name] : [target.apiKeyId];
  const apiKeyId = purpose === "rotate" ? target.apiKeyId : null;
  const expectedKeyPrefix = purpose === "rotate" ? target.keyPrefix : null;
  const hash = await codeHash(code);
  try {
    await db.prepare(`INSERT INTO api_key_email_grants (
      id, purpose, email_norm, key_name, plan, spec_json, api_key_id, expected_key_prefix, code_hash,
      created_by, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      id, purpose, emailNorm, spec.name, spec.plan, purpose === "issue" ? JSON.stringify(spec) : null,
      apiKeyId, expectedKeyPrefix, hash, operator, expiresAt, nowSec,
    ).run();
  } catch {
    // Nothing was sent and no prior grant was revoked; releasing the idempotency
    // reservation lets the operator safely retry with the same intent.
    const response = deliveryError(503, "Email delivery is temporarily unavailable.", "email_delivery_unavailable");
    return markPreExecution ? markPreExecution(response) : response;
  }

  const sent = await sendTransactionalEmail(emailSender, payload);
  if (!sent.ok) {
    const revoked = await revokeGrant(db, id, "send_failed", nowSec).catch(() => false);
    if (!revoked) return deliveryOutcomeUnknown();
    if (sent.reason === "email_send_failed") {
      return deliveryError(
        502,
        "Email could not be sent. The pickup code was revoked.",
        sent.reason,
        { "X-Execution-Certainty": "confirmed" },
      );
    }
    return jsonResponse({
      error: "Cloudflare Email Service rejected the delivery.",
      reason: sent.reason,
      ...("providerCode" in sent ? { providerCode: sent.providerCode } : {}),
    }, { status: 422, noStore: true });
  }

  const providerMessageId = sent.messageId;
  let superseded = true;
  try {
    // Insertion order breaks same-second ties even if the older email finishes last.
    await db.batch([
      db.prepare("UPDATE api_key_email_grants SET provider_message_id = ? WHERE id = ?")
        .bind(providerMessageId, id),
      db.prepare(`UPDATE api_key_email_grants SET revoked_at = ?, revoke_reason = 'superseded'
        WHERE purpose = ? AND ${match} AND rowid < (SELECT rowid FROM api_key_email_grants WHERE id = ?)
          AND ${GRANT_REDEEMABLE}`)
        .bind(nowSec, purpose, ...matchValues, id, nowSec),
    ]);
  } catch (error) {
    // The delivery was accepted; provider metadata and prior-grant supersession are best-effort.
    superseded = false;
    logWorkerEvent({
      scope: "api",
      level: "warn",
      event: "api_key_email_delivery_post_send_update_failed",
      message: "Email delivery was accepted by provider but post-send metadata/supersession update failed",
      error,
    });
  }
  const delivery: ApiKeyEmailDeliverySummary = {
    id, purpose, status: "pending", email: emailNorm, keyName: spec.name, plan: spec.plan, apiKeyId, expectedKeyPrefix,
    createdBy: operator, providerMessageId, createdAt: nowSec, expiresAt,
    redeemedAt: null, redeemedKeyPrefix: null, revokedAt: null, revokeReason: null,
  };
  await logDeliveryAudit(db, "api-key-email-delivery-create", operator, 201, {
    deliveryId: id, purpose, apiKeyId, keyName: spec.name, plan: spec.plan, emailNorm,
  });
  const body: ApiKeyEmailDeliveryCreateResponse = { delivery, ...(superseded ? {} : { warning: "supersession_failed" }) };
  return jsonResponse(body, { status: 201, noStore: true });
}

interface DeliveryAuditRow {
  deliveryId: string;
  purpose: ApiKeyEmailDeliverySummary["purpose"];
  apiKeyId: number | null;
  keyName: string;
  plan: ApiKeyEmailDeliverySummary["plan"];
  emailNorm: string;
}

function logDeliveryAudit(
  db: D1Database,
  action: string,
  actor: string,
  httpStatus: number,
  { emailNorm, ...details }: DeliveryAuditRow,
): Promise<boolean> {
  // Grant rows holding the address are pruned 30 days after expiry; the
  // permanent audit row keeps only the recipient domain.
  const recipientDomain = emailNorm.slice(emailNorm.lastIndexOf("@") + 1);
  return logAdminAction(db, {
    action, target: details.deliveryId, result: "ok", httpStatus, actor, details: { ...details, recipientDomain },
  });
}

function revokeGrant(
  db: D1Database, id: string, reason: ApiKeyEmailDeliveryRevokeReason, nowSec: number,
): Promise<DeliveryAuditRow | null> {
  return db.prepare(`UPDATE api_key_email_grants SET revoked_at = ?, revoke_reason = ?
    WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL
    RETURNING id AS deliveryId, purpose, api_key_id AS apiKeyId, key_name AS keyName, plan, email_norm AS emailNorm`)
    .bind(nowSec, reason, id).first<DeliveryAuditRow>();
}

export async function revokeApiKeyEmailDelivery(
  db: D1Database, deliveryId: string, operator: string, nowSec = getNowSec(),
): Promise<boolean> {
  const revoked = await revokeGrant(db, deliveryId, "operator", nowSec);
  if (revoked) await logDeliveryAudit(db, "api-key-email-delivery-revoke", operator, 200, revoked);
  return revoked != null;
}

interface PickupGrant {
  id: string;
  purpose: ApiKeyEmailDeliverySummary["purpose"];
  email_norm: string;
  key_name: string;
  plan: ApiKeyEmailDeliverySummary["plan"];
  spec_json: string | null;
  api_key_id: number | null;
  expected_key_prefix: string | null;
  created_by: string;
  expires_at: number;
}

interface RecoveryJoinRow {
  redeemed_key_prefix: string | null;
  id: number | null;
  key_prefix: string | null;
  name: string | null;
  owner_email: string | null;
  tier: string | null;
  plan: string | null;
  traffic_class: ApiKeyPublicRow["traffic_class"] | null;
  rate_limit_per_minute: number | null;
  monthly_request_quota: number | null;
  is_active: number | null;
  expires_at: number | null;
  created_at: number | null;
  updated_at: number | null;
  last_used_at: number | null;
  last_used_route: string | null;
}

type RecoveryOutcome =
  | { kind: "committed"; row: ApiKeyPublicRow }
  | { kind: "not_committed" }
  | { kind: "unknown" };

function parseIssueSpec(raw: string | null): ApiKeyEmailIssueSpec | null {
  if (raw == null) return null;
  try {
    const parsed = ApiKeyEmailIssueSpecSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function recoverCommittedRedemption(
  db: D1Database,
  grantId: string,
  expectedKeyPrefix: string,
  delaysMs: readonly number[],
): Promise<RecoveryOutcome> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) {
      const delayMs = delaysMs[attempt - 1];
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const recovery = await db.prepare(
        `SELECT g.redeemed_key_prefix,
          k.id, k.key_prefix, k.name, k.owner_email, k.tier, k.plan, k.traffic_class,
          k.rate_limit_per_minute, k.monthly_request_quota, k.is_active, k.expires_at,
          k.created_at, k.updated_at, k.last_used_at, k.last_used_route
        FROM api_key_email_grants g
        LEFT JOIN api_keys k ON k.key_prefix = g.redeemed_key_prefix
        WHERE g.id = ?
        LIMIT 1`,
      ).bind(grantId).first<RecoveryJoinRow>();

      if (!recovery || recovery.redeemed_key_prefix !== expectedKeyPrefix) {
        return { kind: "not_committed" };
      }
      if (
        recovery.id != null
        && recovery.key_prefix === expectedKeyPrefix
        && recovery.name != null
        && recovery.tier != null
        && recovery.traffic_class != null
        && recovery.rate_limit_per_minute != null
        && recovery.is_active != null
        && recovery.created_at != null
        && recovery.updated_at != null
      ) {
        return {
          kind: "committed",
          row: {
            id: recovery.id,
            key_prefix: recovery.key_prefix,
            name: recovery.name,
            owner_email: recovery.owner_email,
            tier: recovery.tier,
            plan: recovery.plan,
            traffic_class: recovery.traffic_class,
            rate_limit_per_minute: recovery.rate_limit_per_minute,
            monthly_request_quota: recovery.monthly_request_quota,
            is_active: recovery.is_active,
            expires_at: recovery.expires_at,
            created_at: recovery.created_at,
            updated_at: recovery.updated_at,
            last_used_at: recovery.last_used_at,
            last_used_route: recovery.last_used_route,
          },
        };
      }
      logWorkerEvent({
        scope: "api",
        level: "error",
        event: "api_key_pickup_outcome_unknown",
        route: "key-pickup-redeem",
        message: "Grant recorded redeemed prefix without a matching API key row during recovery",
        metadata: { deliveryId: grantId },
      });
      return { kind: "unknown" };
    } catch (error) {
      lastError = error;
    }
  }
  logWorkerEvent({
    scope: "api",
    level: "error",
    event: "api_key_pickup_outcome_unknown",
    route: "key-pickup-redeem",
    message: "Pickup batch failed and recovery readback could not confirm whether the write committed",
    metadata: { deliveryId: grantId },
    error: lastError,
  });
  return { kind: "unknown" };
}

export type RedeemApiKeyEmailDeliveryResult =
  | ApiKeyPickupRedeemResponse
  | "pickup_invalid"
  | "pickup_unavailable"
  | "pickup_outcome_unknown";

export async function redeemApiKeyEmailDelivery(
  db: D1Database,
  pepper: string,
  code: string,
  nowSec: number,
  options: {
    recoveryDelaysMs?: readonly number[];
    emailSender?: SendEmail;
    waitUntil?: (promise: Promise<unknown>) => void;
  } = {},
): Promise<RedeemApiKeyEmailDeliveryResult> {
  const normalized = code.replace(/[\s-]/g, "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
  if (!CODE_PATTERN.test(normalized)) return "pickup_invalid";
  const grant = await db.prepare(
    `SELECT id, purpose, email_norm, key_name, plan, spec_json, api_key_id, expected_key_prefix, created_by, expires_at
     FROM api_key_email_grants WHERE code_hash = ? AND ${GRANT_REDEEMABLE} LIMIT 1`,
  ).bind(await codeHash(normalized), nowSec).first<PickupGrant>();
  if (!grant) return "pickup_invalid";

  const stale = async () => {
    await revokeGrant(db, grant.id, "stale", nowSec).catch(() => false);
    return "pickup_invalid" as const;
  };

  const material = await buildApiKeyMaterial(pepper);
  const claimSql = `UPDATE api_key_email_grants SET redeemed_at = ?, redeemed_key_prefix = ?
    WHERE id = ? AND ${GRANT_REDEEMABLE}`;
  const claimBindings = [nowSec, material.keyPrefix, grant.id, nowSec];
  const writeFenceBindings = [grant.id, nowSec, material.keyPrefix];
  const materialBindings = [material.keyPrefix, material.secretHash];
  let claim: D1PreparedStatement;
  let writeKey: D1PreparedStatement;
  if (grant.purpose === "issue") {
    const spec = parseIssueSpec(grant.spec_json);
    if (!spec || (spec.expiresAt != null && spec.expiresAt <= nowSec)) return stale();
    claim = db.prepare(claimSql).bind(...claimBindings);
    writeKey = db.prepare(
      `INSERT INTO api_keys (key_prefix, secret_hash, name, owner_email, tier, plan, traffic_class,
        rate_limit_per_minute, monthly_request_quota, is_active, expires_at, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'standard', ?, 'external', ?, ?, 1, ?, ?, ?
       WHERE ${GRANT_CLAIMED_BY_REQUEST} ${buildPublicApiKeyReturningClause()}`,
    ).bind(...materialBindings, spec.name, grant.email_norm, spec.plan, spec.rateLimitPerMinute,
      spec.monthlyRequestQuota, spec.expiresAt, nowSec, nowSec, ...writeFenceBindings);
  } else {
    const eligibility = `k.id = ? AND k.key_prefix = ? AND lower(trim(k.owner_email)) = ? AND ${ROTATION_ELIGIBILITY}`;
    const eligibilityBindings = [grant.api_key_id, grant.expected_key_prefix, grant.email_norm, nowSec];
    const candidate = `SELECT 1 FROM api_keys k WHERE ${eligibility} LIMIT 1`;
    if (!await db.prepare(candidate).bind(...eligibilityBindings).first()) return stale();

    claim = db.prepare(`${claimSql} AND EXISTS (${candidate})`).bind(...claimBindings, ...eligibilityBindings);
    writeKey = db.prepare(
      `UPDATE api_keys AS k SET key_prefix = ?, secret_hash = ?, last_used_at = NULL, last_used_route = NULL, updated_at = ?
       WHERE ${eligibility} AND ${GRANT_CLAIMED_BY_REQUEST} ${buildPublicApiKeyReturningClause()}`,
    ).bind(...materialBindings, nowSec, ...eligibilityBindings, ...writeFenceBindings);
  }

  let row: ApiKeyPublicRow;
  try {
    const [claimResult, keyResult] = await db.batch<ApiKeyPublicRow>([claim, writeKey]);
    if (claimResult.meta.changes === 0) return grant.purpose === "rotate" ? stale() : "pickup_invalid";
    if (claimResult.meta.changes !== 1 || keyResult.results.length !== 1) return "pickup_unavailable";
    row = keyResult.results[0];
  } catch {
    // The grant records this request's prefix only when both statements committed.
    const recovery = await recoverCommittedRedemption(
      db,
      grant.id,
      material.keyPrefix,
      options.recoveryDelaysMs ?? DEFAULT_RECOVERY_DELAYS_MS,
    );
    if (recovery.kind === "not_committed") return "pickup_unavailable";
    if (recovery.kind === "unknown") return "pickup_outcome_unknown";
    row = recovery.row;
  }

  clearApiKeyCache(material.keyPrefix);
  if (grant.expected_key_prefix) clearApiKeyCache(grant.expected_key_prefix);
  if (grant.api_key_id != null) clearApiKeyUsage(grant.api_key_id);
  const audit = { deliveryId: grant.id, operator: grant.created_by };
  const issue = grant.purpose === "issue";
  await recordApiKeyAuditOrLog(
    db,
    row.id,
    issue ? "created" : "rotated",
    issue ? { ...audit, name: row.name, tier: row.tier, plan: row.plan } : audit,
    nowSec,
    "email-pickup",
  );

  const plan = resolveApiKeyPlan(row) ?? grant.plan;
  const key: ApiKeyPickupSummary = {
    keyPrefix: row.key_prefix,
    maskedToken: maskApiKeyToken(row.key_prefix),
    name: row.name,
    tier: "standard",
    plan,
    rateLimitPerMinute: row.rate_limit_per_minute,
    monthlyRequestQuota: resolveApiKeyMonthlyRequestQuota({
      trafficClass: row.traffic_class,
      tier: row.tier,
      plan,
      monthlyRequestQuota: row.monthly_request_quota,
      rateLimitPerMinute: row.rate_limit_per_minute,
    }),
    expiresAt: row.expires_at,
  };
  const { emailSender, waitUntil } = options;
  if (emailSender) {
    // Only the request whose batch claimed the grant gets here, so the notice
    // goes out at most once per grant and never alters the redemption result.
    const notice = sendTransactionalEmail(emailSender, buildApiKeyPickupNoticeEmail({
      to: grant.email_norm, name: row.name, maskedToken: key.maskedToken, redeemedAt: nowSec,
    })).then((sent) => {
      if (sent.ok) return;
      logWorkerEvent({
        scope: "api",
        level: "warn",
        event: "api_key_pickup_notice_failed",
        route: "key-pickup-redeem",
        message: sent.reason,
        metadata: { deliveryId: grant.id },
      });
    });
    if (waitUntil) waitUntil(notice);
    else await notice;
  }
  return { status: issue ? "issued" : "rotated", key, token: material.token };
}
