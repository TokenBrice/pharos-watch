import { afterEach, expect, it, vi } from "vitest";
import { ApiKeyEmailDeliveryCreateResponseSchema, ApiKeyPickupRedeemResponseSchema } from "@pharos/contracts/api-keys";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import {
  API_KEY_DEFAULT_EXPIRY_SEC, API_KEY_EMAIL_DELIVERY_TTL_SEC, API_KEY_EMAIL_ROTATION_DELIVERY_TTL_SEC,
} from "@shared/lib/ops-limits";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createApiKey, deactivateApiKey, updateApiKey } from "../../lib/api-key-admin";
import { redeemApiKeyEmailDelivery } from "../../lib/api-key-email-deliveries";
import { makeJsonRequest } from "../../test-helpers/__shared/auth";
import { handleApiKeyEmailDeliveriesRoute, handleApiKeyEmailDeliveryRevokeRoute } from "../api-key-email-deliveries";
import { handleApiKeyPickupRedeem } from "../api-key-pickup";

const fixtures = createLatestSchemaFixtureTracker();
const issue: {
  purpose: string; name: string; plan: string; ownerEmail: string;
  monthlyRequestQuota?: number; expiresAt?: number;
} = { purpose: "issue", name: "Partner", plan: "commercial", ownerEmail: " Admin@Example.com " };
const pepper = "test-pepper";
const invalid = { error: "Invalid or expired pickup code.", reason: "pickup_invalid" };

afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
});

function setup() {
  const { db, sqlite } = fixtures.open();
  const now = 1_796_169_600;
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  const send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder) => ({ messageId: "test-message" }));
  const waits: Promise<unknown>[] = [];
  const execCtx = { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) } as unknown as ExecutionContext;
  const context = { db, trustedAdmin: true, emailSender: { send }, emailDeliveryDisabled: false, apiKeyHashPepper: pepper, execCtx };
  const admin = (body: Record<string, unknown> = issue, intent = "delivery", overrides: Partial<typeof context> = {}) =>
    handleApiKeyEmailDeliveriesRoute({
      ...context,
      ...overrides,
      request: makeJsonRequest(API_PATHS.apiKeyEmailDeliveries(), body, { adminKey: "yes", headers: { "Idempotency-Key": intent } }),
    });
  const rotate = (apiKeyId: number, extra: Record<string, unknown> = {}) => handleApiKeyEmailDeliveriesRoute({
    ...context,
    request: makeJsonRequest(API_PATHS.apiKeyEmailDeliveries(), { purpose: "rotate", apiKeyId, ...extra }, { adminKey: "yes" }),
  });
  const code = () => {
    const message = send.mock.lastCall?.[0];
    return (message && "text" in message ? message.text?.match(/^Pickup code: (.+)$/m)?.[1] : undefined) ?? "";
  };
  const redeem = (input = code(), at = now, overrides: Partial<typeof context> = {}) => handleApiKeyPickupRedeem({
    ...context, ...overrides, keyPickupRateLimit: { limit: async () => ({ success: true }) },
    request: makeJsonRequest(API_PATHS.keyPickupRedeem(), { code: input }),
  }, at);
  const key = async () => {
    const result = await createApiKey(db, pepper, issue, now);
    if (result instanceof Response) throw new Error("Fixture key creation failed");
    return result.key;
  };
  return { db, sqlite, context, admin, rotate, send, redeem, key, code, now, waits };
}

it("keeps the newer pickup when same-second sends complete in reverse", async () => {
  const { admin, send, redeem } = setup();
  send.mockImplementationOnce(async () => {
    expect((await admin(issue, "second")).status).toBe(201);
    return { messageId: "first" };
  });
  expect((await admin()).status).toBe(201);
  expect((await redeem()).ok).toBe(true);
});

it("issues once through a fenced D1 batch with a plain-text email and caps pickup expiry at key expiry", async () => {
  const { db, sqlite, admin, send, code, redeem, now, waits } = setup();
  const request = { ...issue, monthlyRequestQuota: 987_654 };
  const delivery = await admin(request);
  expect(delivery.status).toBe(201);
  const body = await delivery.text();
  expect(code().split("-")).toEqual(Array.from({ length: 4 }, () => expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{4}$/)));
  expect(body).not.toContain(code());
  expect(await (await admin(request)).text()).toBe(body);
  expect(send).toHaveBeenCalledTimes(1);
  const audits = sqlite.prepare("SELECT action, details_json FROM admin_action_audit").all();
  expect(audits).toEqual([{ action: "api-key-email-delivery-create", details_json: JSON.stringify({
    deliveryId: JSON.parse(body).delivery.id, purpose: "issue", apiKeyId: null, keyName: "Partner", plan: "commercial", recipientDomain: "example.com",
  }) }]);
  const message = send.mock.lastCall?.[0];
  expect(message).toMatchObject({
    to: "Admin@example.com", from: { name: "Pharos API", email: "keys@mail.pharos.watch" },
    text: expect.stringContaining("https://pharos.watch/api/key-pickup/\nPickup code: "),
  });
  expect(message).not.toHaveProperty("html");
  expect(message).not.toHaveProperty("replyTo");
  const readKeys = () => sqlite.prepare("SELECT expires_at FROM api_keys").all();
  expect(readKeys()).toEqual([]);

  const batch = db.batch.bind(db);
  let release = () => {};
  const bothReady = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  vi.spyOn(db, "batch").mockImplementation(async (statements) => {
    if (++attempts === 2) release();
    await bothReady;
    return batch(statements);
  });
  const pickupCode = code();
  const results = await Promise.all([redeem(pickupCode.toLowerCase().replaceAll("-", " ")), redeem()]);
  const winner = results.find((response) => response.status === 201);
  const issued = ApiKeyPickupRedeemResponseSchema.parse(await winner?.json());
  expect(issued).toMatchObject({
    status: "issued", token: expect.stringMatching(/^ph_live_/), key: { monthlyRequestQuota: 987_654 },
  });
  await Promise.all(waits);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.lastCall?.[0]).toMatchObject({
    to: "admin@example.com", subject: "Your Pharos API key was picked up",
    text: expect.stringContaining(`Key: Partner\nMasked key: ${issued.key.maskedToken}\nPicked up: ${new Date(now * 1000).toISOString()}`),
  });
  for (const secret of [issued.token, pickupCode]) expect(JSON.stringify(send.mock.lastCall)).not.toContain(secret);
  expect(winner?.headers.get("Cache-Control")).toBe("no-store");
  await expect(results.find((response) => response.status === 400)?.json()).resolves.toEqual(invalid);
  expect(readKeys()).toEqual([{ expires_at: now + API_KEY_DEFAULT_EXPIRY_SEC }]);
  expect(sqlite.prepare("SELECT actor FROM api_key_audit_log").get()).toEqual({ actor: "email-pickup" });

  const shortExpiry = now + 3_600;
  const capped = await admin({ ...issue, name: "Short", expiresAt: shortExpiry }, "short-exp");
  expect(ApiKeyEmailDeliveryCreateResponseSchema.parse(await capped.json()).delivery.expiresAt).toBe(shortExpiry);
});

it("rotates at pickup, recovers committed batches across transient readback/audit errors, and reports unknown outcome", async () => {
  const { db, sqlite, key, rotate, code, redeem, now } = setup();
  const previous = await key();
  expect((await rotate(previous.id)).status).toBe(201);
  const readPrefix = () => sqlite.prepare("SELECT key_prefix FROM api_keys WHERE id = ?").get(previous.id);
  expect(readPrefix()).toEqual({ key_prefix: previous.keyPrefix });

  // Uncommitted batch failure proves non-commit and keeps the code redeemable.
  const batch = db.batch.bind(db);
  vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("transient before commit"));
  expect(await redeemApiKeyEmailDelivery(db, pepper, code(), now, { recoveryDelaysMs: [0] })).toBe("pickup_unavailable");

  // Committed batch with lost reply + transient recovery read error + audit insert failure still returns the token.
  sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON api_key_audit_log BEGIN SELECT RAISE(ABORT, 'audit down'); END");
  const prepare = db.prepare.bind(db);
  let failedRecoveryReads = 0;
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("LEFT JOIN api_keys") && failedRecoveryReads++ === 0) {
      return { bind: () => ({ first: () => Promise.reject(new Error("readback blip")) }) } as unknown as D1PreparedStatement;
    }
    return prepare(sql);
  });
  vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
    await batch(statements);
    throw new Error("lost reply");
  });
  const recovered = await redeemApiKeyEmailDelivery(db, pepper, code(), now, { recoveryDelaysMs: [0] });
  expect(typeof recovered).toBe("object");
  const { token, key: rotated } = ApiKeyPickupRedeemResponseSchema.parse(recovered);
  expect(token).toContain(`ph_live_${rotated.keyPrefix}_`);
  expect(rotated.keyPrefix).not.toBe(previous.keyPrefix);
  expect(readPrefix()).toEqual({ key_prefix: rotated.keyPrefix });
  await expect((await redeem()).json()).resolves.toEqual(invalid);

  // Exhausted recovery reads after a batch failure surface pickup_outcome_unknown.
  vi.restoreAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout);
  expect((await rotate(previous.id)).status).toBe(201);
  vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
    await batch(statements);
    throw new Error("lost reply");
  });
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("LEFT JOIN api_keys")) {
      return { bind: () => ({ first: () => Promise.reject(new Error("readback down")) }) } as unknown as D1PreparedStatement;
    }
    return prepare(sql);
  });
  const unknown = await redeem();
  expect(unknown.status).toBe(503);
  await expect(unknown.json()).resolves.toMatchObject({ reason: "pickup_outcome_unknown" });
});

it("supersedes only after send succeeds, releases pre-send reservations, and returns uniform pickup errors", async () => {
  const { sqlite, context, admin, send, code, redeem, now } = setup();
  // Missing emailSender releases the idempotency reservation so a retry with the same key succeeds.
  expect((await admin(issue, "retry-pre", { emailSender: undefined })).status).toBe(503);
  expect((await admin(issue, "retry-pre", { emailDeliveryDisabled: true })).status).toBe(403);
  expect((await admin(issue, "retry-pre")).status).toBe(201);
  const firstCode = code();

  // A failed re-send must NOT supersede the earlier valid grant.
  send.mockRejectedValueOnce(Object.assign(new Error("temp"), { code: "E_INTERNAL_SERVER_ERROR" }));
  expect((await admin(issue, "failed-resend")).status).toBe(502);

  // A succeeding re-send supersedes the earlier grant.
  const { delivery } = ApiKeyEmailDeliveryCreateResponseSchema.parse(await (await admin(issue, "new-intent")).json());
  for (const [input, at] of [[firstCode, now], ["malformed", now], ["0".repeat(16), now], [code(), now + API_KEY_EMAIL_DELIVERY_TTL_SEC + 1]] as const) {
    const response = await redeem(input, at);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual(invalid);
  }
  const revoked = await handleApiKeyEmailDeliveryRevokeRoute({
    ...context, request: makeJsonRequest(API_PATHS.apiKeyEmailDeliveryRevoke(), { deliveryId: delivery.id }, { adminKey: "yes" }),
  });
  expect(revoked.status).toBe(200);
  expect(sqlite.prepare("SELECT target FROM admin_action_audit WHERE action = 'api-key-email-delivery-revoke'").all())
    .toEqual([{ target: delivery.id }]);
  await expect((await redeem()).json()).resolves.toEqual(invalid);

  // The runtime pause also closes pickup; a failed post-send supersession still returns 201 with a warning.
  expect((await admin(issue, "older")).status).toBe(201);
  await expect((await redeem(code(), now, { emailDeliveryDisabled: true })).json()).resolves.toMatchObject({ reason: "delivery_paused" });
  sqlite.exec(`CREATE TRIGGER fail_supersede BEFORE UPDATE ON api_key_email_grants
    WHEN NEW.revoke_reason = 'superseded' BEGIN SELECT RAISE(ABORT, 'supersede failed'); END`);
  await expect((await admin(issue, "warned")).json()).resolves.toMatchObject({ delivery: {}, warning: "supersession_failed" });
});

it.each([
  ["E_RECIPIENT_SUPPRESSED", false, 422, "email_suppressed"],
  ["E_SENDER_NOT_VERIFIED", false, 422, "email_delivery_rejected"],
  ["E_INTERNAL_SERVER_ERROR", false, 502, "email_send_failed"],
  ["E_INTERNAL_SERVER_ERROR", true, 503, undefined],
] as const)("handles send error %s with failed-revoke=%s", async (providerCode, revokeFails, status, reason) => {
  const { sqlite, admin, send, redeem } = setup();
  if (revokeFails) sqlite.exec(`CREATE TRIGGER fail_revoke BEFORE UPDATE ON api_key_email_grants
    WHEN NEW.revoke_reason = 'send_failed' BEGIN SELECT RAISE(ABORT, 'revoke failed'); END`);
  send.mockRejectedValueOnce(Object.assign(new Error("private provider message"), { code: providerCode }));
  const result = await admin();
  expect(result.status).toBe(status);
  expect(result.headers.get("X-Execution-Certainty")).toBe(revokeFails ? "unknown" : status === 502 ? "confirmed" : null);
  const body = await result.text();
  expect(body).not.toContain("private provider message");
  expect(JSON.parse(body)).toMatchObject(reason ? { reason } : { error: "execution_unknown" });
  expect((await admin()).status).toBe(status);
  expect(send).toHaveBeenCalledTimes(1);
  expect(sqlite.prepare("SELECT revoke_reason FROM api_key_email_grants").get())
    .toEqual({ revoke_reason: revokeFails ? null : "send_failed" });
  if (!revokeFails) expect((await redeem()).status).toBe(400);
});

it("flags a stale rotation and rejects changed preconditions, null plans, and donor-claimed keys", async () => {
  const { sqlite, context, key, rotate, redeem } = setup();
  const { id, keyPrefix } = await key();
  await expect((await rotate(id, { expectedOwnerEmail: "other@example.com", expectedKeyPrefix: keyPrefix })).json())
    .resolves.toMatchObject({ reason: "key_changed" });
  await expect((await rotate(id, { expectedOwnerEmail: "admin@example.com", expectedKeyPrefix: "deadbeefdeadbeef" })).json())
    .resolves.toMatchObject({ reason: "key_changed" });
  expect((await rotate(id, { expectedOwnerEmail: "admin@example.com", expectedKeyPrefix: keyPrefix })).status).toBe(201);
  sqlite.prepare("UPDATE api_keys SET plan = NULL WHERE id = ?").run(id);
  const inventory = await handleApiKeyEmailDeliveriesRoute({
    ...context, request: new Request(`https://ops-api.pharos.watch${API_PATHS.apiKeyEmailDeliveries()}`),
  });
  await expect(inventory.json()).resolves.toMatchObject({ deliveries: [{ status: "stale" }] });
  await expect((await redeem()).json()).resolves.toEqual(invalid);
  await expect((await rotate(id)).json()).resolves.toMatchObject({ reason: "plan_required" });
  sqlite.prepare("UPDATE api_keys SET plan = 'commercial' WHERE id = ?").run(id);
  sqlite.prepare("INSERT INTO api_key_donor_claims (address, key_prefix, claimed_at) VALUES (?, ?, 1)")
    .run(`0x${"a".repeat(40)}`, keyPrefix);
  await expect((await rotate(id)).json()).resolves.toMatchObject({ reason: "donor_claimed_key" });
});

it("rejects control characters in recipient addresses and flattens them in key names", async () => {
  const { admin, send, sqlite } = setup();
  const result = await admin({ ...issue, ownerEmail: "admin@example.com\r\n" });
  expect(result.status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  expect(sqlite.prepare("SELECT id FROM api_key_email_grants").all()).toEqual([]);
  expect((await admin({ ...issue, name: "A\u2028B\u0085C\u0007\r\nD" }, "name")).status).toBe(201);
  expect(send.mock.lastCall?.[0]).toMatchObject({ text: expect.stringContaining("Key: A B C D\n") });
});

it("revokes pending rotation grants on deactivation or owner change, uses the rotation TTL, and lists every redeemable grant", async () => {
  const { db, sqlite, context, key, rotate, redeem, now } = setup();
  const { id } = await key();
  const { delivery } = ApiKeyEmailDeliveryCreateResponseSchema.parse(await (await rotate(id)).json());
  expect(delivery.expiresAt).toBe(now + API_KEY_EMAIL_ROTATION_DELIVERY_TTL_SEC);
  // 100 newer settled grants would have pushed the pending one out of a plain LIMIT 100.
  sqlite.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
    INSERT INTO api_key_email_grants (id, purpose, email_norm, key_name, plan, spec_json, code_hash, created_by,
      expires_at, created_at, revoked_at, revoke_reason)
    SELECT printf('%032x', i), 'issue', 'x@example.com', 'Old', 'commercial', '{}', 'h' || i, 'op', ?, ?, ?, 'operator' FROM n`)
    .run(now + 60, now + 1, now);
  const { deliveries } = (await (await handleApiKeyEmailDeliveriesRoute({
    ...context, request: new Request(`https://ops-api.pharos.watch${API_PATHS.apiKeyEmailDeliveries()}`),
  })).json()) as { deliveries: { id: string }[] };
  expect(deliveries.map((row) => row.id).indexOf(delivery.id)).toBe(100);

  await deactivateApiKey(db, id, now);
  await updateApiKey(db, id, { isActive: true }, now);
  await expect((await redeem()).json()).resolves.toEqual(invalid);
  expect((await rotate(id)).status).toBe(201);
  await updateApiKey(db, id, { ownerEmail: "new@example.com" }, now);
  await updateApiKey(db, id, { ownerEmail: "admin@example.com" }, now);
  await expect((await redeem()).json()).resolves.toEqual(invalid);
  expect(sqlite.prepare("SELECT revoke_reason FROM api_key_email_grants WHERE purpose = 'rotate'").all())
    .toEqual([{ revoke_reason: "stale" }, { revoke_reason: "stale" }]);
});

it("rate limits before reading the body", async () => {
  const { context } = setup();
  const request = makeJsonRequest(API_PATHS.keyPickupRedeem(), { code: "invalid" });
  const result = await handleApiKeyPickupRedeem({ ...context, request, keyPickupRateLimit: { limit: async () => ({ success: false }) } });
  expect(result.status).toBe(429);
  expect(result.headers.get("Retry-After")).toBe("60");
  expect(request.bodyUsed).toBe(false);
});
