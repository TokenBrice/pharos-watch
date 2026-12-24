import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../index";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createWorkerEnv } from "../../test-helpers/__shared/worker-env";
import {
  makeApiRequest,
  makeExecutionContext,
  readJsonResponse,
  stubCryptoForAuth,
} from "../../test-helpers/__shared/auth";
import { makeApiKeyRow } from "../../test-helpers/__shared/fixtures";
import {
  handleApiKeyRotate,
  handleApiKeyUpdate,
  handleApiKeys,
  handleCredentialLifecycleSummary,
} from "./api-keys.test-helpers";
import {
  makeApiKeyMutationTables,
  makeApiKeyPrefixLookup,
  makeAuthenticatedApiKeyRow,
  makeRequestAttributionTables,
} from "../../test-helpers/api-key-test-support";
import { resetApiKeyStateForTests } from "../../lib/api-key-core";
import { resetRequestAttributionStateForTests } from "../../lib/request-source-attribution";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import {
  handleApiKeyDeactivateRoute,
  handleApiKeyRotateRoute,
  handleApiKeysRoute,
  handleApiKeyUpdateRoute,
} from "../api-keys";

const fixtures = createLatestSchemaFixtureTracker();
beforeEach(stubCryptoForAuth);
afterEach(() => {
  fixtures.closeAll();
  vi.unstubAllGlobals();
});

function makeEnv(db: D1Database) {
  return createWorkerEnv({
    DB: db,
    API_KEY_HASH_PEPPER: "pepper",
    SITE_API_SHARED_SECRET: "site-secret",
  });
}

describe("api key handlers", () => {
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    resetApiKeyStateForTests();
    resetRequestAttributionStateForTests();
    vi.restoreAllMocks();
    vi.stubGlobal("caches", {
      default: {
        match: vi.fn(),
        put: vi.fn(async () => undefined),
      },
    });
  });

  it("lists keys including expired rows and exposes expiresAt", async () => {
    const db = mockD1(
      [
        {
          match: "ORDER BY created_at DESC, id DESC",
          rows: [
            makeApiKeyRow({
              id: 9,
              key_prefix: "0011223344556677",
              name: "Expired",
              expires_at: 900,
              created_at: 100,
              updated_at: 100,
            }),
          ],
        },
      ],
    );

    const response = await handleApiKeys(
      db,
      true,
      makeApiRequest("/api/api-keys", { adminKey: "secret-key" }),
      "pepper",
    );
    const body = (await readJsonResponse(response, 200)) as { keys: Array<{ expiresAt: number | null }> };

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]?.expiresAt).toBe(900);
  });

  it("returns counts-only credential lifecycle summary", async () => {
    const nowSec = 10_000;
    const db = mockD1(
      [
        {
          match: "ORDER BY created_at DESC, id DESC",
          rows: [
            makeApiKeyRow({ id: 1, is_active: 1, expires_at: nowSec + 90 * 86_400 }),
            makeApiKeyRow({ id: 2, is_active: 1, expires_at: nowSec + 2 * 86_400 }),
            makeApiKeyRow({ id: 3, is_active: 1, expires_at: nowSec - 86_400 }),
            makeApiKeyRow({ id: 4, is_active: 0, expires_at: null }),
          ],
        },
        {
          match: "SELECT COUNT(*) AS count",
          matchBinds: ["rotated", "deactivated", nowSec - 7 * 86_400],
          rows: [{ count: 2 }],
          first: { count: 2 },
        },
      ],
    );

    vi.useFakeTimers();
    vi.setSystemTime(new Date(nowSec * 1000));

    const response = await handleCredentialLifecycleSummary(db, true);
    const body = (await readJsonResponse(response, 200)) as Record<string, unknown>;

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toEqual({
      generatedAt: nowSec,
      totalKeys: 4,
      active: 3,
      expiringSoon: 1,
      expired: 1,
      nonExpiring: 1,
      auditAnomalies7d: 2,
    });
    expect(JSON.stringify(body)).not.toContain("ownerEmail");
    expect(JSON.stringify(body)).not.toContain("maskedToken");

    vi.useRealTimers();
  });

  it("creates keys with the default 90-day expiry when expiresAt is omitted", async () => {
    const nowSec = 2_000;
    const { sqlite, db } = fixtures.open();

    vi.useFakeTimers();
    vi.setSystemTime(new Date(nowSec * 1000));

    const response = await handleApiKeys(
      db,
      true,
      makeApiRequest("/api/api-keys", {
        method: "POST",
        adminKey: "secret-key",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Default" }),
      }),
      "pepper",
    );
    const body = (await readJsonResponse(response, 201)) as { key: { expiresAt: number | null; plan: string | null } };

    expect(body.key.expiresAt).toBe(nowSec + 90 * 24 * 60 * 60);
    expect(body.key.plan).toBe("free_partner");
    expect(sqlite.prepare("SELECT expires_at, plan FROM api_keys").get()).toEqual({
      expires_at: nowSec + 90 * 24 * 60 * 60,
      plan: "free_partner",
    });
    vi.useRealTimers();
  });

  it("updates expiresAt through the admin handler", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec(`INSERT INTO api_keys
      (id, key_prefix, secret_hash, name, created_at, updated_at, expires_at)
      VALUES (7, '0011223344556677', 'hash', 'Ops', 1000, 1000, 3000)`);

    const response = await handleApiKeyUpdate(
      db,
      7,
      true,
      makeApiRequest("/api/api-keys/7/update", {
        method: "POST",
        adminKey: "secret-key",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expiresAt: 5_000 }),
      }),
    );
    const body = (await readJsonResponse(response, 200)) as { key: { expiresAt: number | null } };

    expect(body.key.expiresAt).toBe(5_000);
    expect(sqlite.prepare("SELECT expires_at FROM api_keys WHERE id = 7").get()).toEqual({ expires_at: 5_000 });
  });

  it("rejects partially numeric rate-limit updates", async () => {
    const db = mockD1(
      [
        {
          match: "key_prefix,\n       secret_hash,\n       name",
          matchBinds: [7],
          first: makeApiKeyRow({
            owner_email: "ops@pharos.watch",
          }),
          rows: [],
        },
      ],
    );

    const response = await handleApiKeyUpdate(
      db,
      7,
      true,
      makeApiRequest("/api/api-keys/7/update", {
        method: "POST",
        adminKey: "secret-key",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rateLimitPerMinute: "120abc" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "rateLimitPerMinute must be an integer between 1 and 10000",
    });
  });

  it("preserves the current expiry and plan when rotating a key", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec(`INSERT INTO api_keys
      (id, key_prefix, secret_hash, name, tier, plan, created_at, updated_at, expires_at)
      VALUES (7, '0011223344556677', 'hash', 'Ops', 'standard', 'commercial', 1000, 1000, 5000)`);

    const response = await handleApiKeyRotate(
      db,
      7,
      true,
      makeApiRequest("/api/api-keys/7/rotate", {
        method: "POST",
        adminKey: "secret-key",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expiresAt: 1 }),
      }),
      "pepper",
    );
    const body = (await readJsonResponse(response, 200)) as { key: { expiresAt: number | null; plan: string | null } };

    expect(body.key.expiresAt).toBe(5_000);
    expect(body.key.plan).toBe("commercial");
    expect(sqlite.prepare("SELECT expires_at, plan FROM api_keys WHERE id = 7").get()).toEqual({
      expires_at: 5_000,
      plan: "commercial",
    });
  });

  it("reports rotation readback failure as unknown without exposing a replacement token", async () => {
    const db = mockD1(
      [
        ...makeApiKeyMutationTables({
          existingRow: { owner_email: "ops@pharos.watch" },
          postMutationRow: null,
        }),
      ],
    );

    const response = await handleApiKeyRotate(
      db,
      7,
      true,
      makeApiRequest("/api/api-keys/7/rotate", {
        method: "POST",
        adminKey: "secret-key",
      }),
      "pepper",
    );
    const body = (await readJsonResponse(response, 503)) as Record<string, unknown>;

    expect(response.headers.get("X-Execution-Certainty")).toBe("unknown");
    expect(body).toMatchObject({
      error: "api_key_post_write_readback_failed",
      recovery: expect.stringMatching(/prior token is revoked/i),
    });
    expect(body).not.toHaveProperty("token");
  });

  it("rejects expired keys in the real public fetch gate", async () => {
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const db = mockD1(
      [
        makeApiKeyPrefixLookup({
          prefix: "0123456789abcdef",
          row: await makeAuthenticatedApiKeyRow({
            pepper: "pepper",
            secret,
            name: "Expired",
            expires_at: 1,
          }),
        }),
        ...makeRequestAttributionTables(),
      ],
    );
    const { ctx, waits } = makeExecutionContext();

    const response = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        headers: { "X-API-Key": "ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF" },
      }),
      makeEnv(db),
      ctx,
    );

    const body = (await readJsonResponse(response, 401)) as { error: string };
    expect(body.error).toMatch(/Unauthorized/);
    await Promise.all(waits);
  });
});

function mutationRequest(path: string, idempotencyKey: string, body?: Record<string, unknown>): Request {
  return makeApiRequest(path, {
    method: "POST",
    adminKey: "secret",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("API key lifecycle idempotency", () => {
  afterEach(() => vi.restoreAllMocks());

  it("redacts create and rotate replay storage while replaying ordinary lifecycle mutations", async () => {
    const { sqlite, db } = fixtures.open();

    expect((await handleApiKeysRoute({
      db, trustedAdmin: true, request: mutationRequest("/api/api-keys", "create-intent", { name: "Ops Key", plan: "commercial" }),
    })).status).toBe(500);
    const firstCreate = await handleApiKeysRoute({
      db,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest("/api/api-keys", "create-intent", { name: "Ops Key", plan: "commercial" }),
    });
    const firstCreateBody = (await readJsonResponse(firstCreate, 201)) as {
      key: { id: number; name: string; plan: string | null };
      token: string;
    };
    const createReplay = await handleApiKeysRoute({
      db,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest("/api/api-keys", "create-intent", { name: "Ops Key", plan: "commercial" }),
    });
    const createReplayBody = (await createReplay.json()) as Record<string, unknown>;
    const storedCreate = sqlite
      .prepare("SELECT response_body FROM admin_idempotency_keys WHERE action = 'api-key-create'")
      .get() as { response_body: string };

    expect(firstCreate.headers.get("X-Idempotent-Replay")).toBe("false");
    expect(firstCreateBody.token).toMatch(/^ph_live_/);
    expect(firstCreateBody.key.plan).toBe("commercial");
    expect(createReplay.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(createReplayBody).toMatchObject({
      key: { id: firstCreateBody.key.id, name: "Ops Key", plan: "commercial" },
      tokenUnavailableOnReplay: true,
      recovery: expect.stringMatching(/Rotate the identified API key/i),
    });
    expect(createReplayBody).not.toHaveProperty("token");
    expect(storedCreate.response_body).not.toContain(firstCreateBody.token);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM api_keys").get()).toEqual({ count: 1 });

    const keyId = firstCreateBody.key.id;
    const updatePath = `/api/api-keys/${keyId}/update`;
    const firstUpdate = await handleApiKeyUpdateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      request: mutationRequest(updatePath, "update-intent", { name: "Updated Ops Key" }),
    });
    const replayUpdate = await handleApiKeyUpdateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      request: mutationRequest(updatePath, "update-intent", { name: "Updated Ops Key" }),
    });
    expect(firstUpdate.status).toBe(200);
    expect(replayUpdate.headers.get("X-Idempotent-Replay")).toBe("true");

    const deactivatePath = `/api/api-keys/${keyId}/deactivate`;
    const firstDeactivate = await handleApiKeyDeactivateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      request: mutationRequest(deactivatePath, "deactivate-intent"),
    });
    const replayDeactivate = await handleApiKeyDeactivateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      request: mutationRequest(deactivatePath, "deactivate-intent"),
    });
    expect(firstDeactivate.status).toBe(200);
    expect(replayDeactivate.headers.get("X-Idempotent-Replay")).toBe("true");

    const rotatePath = `/api/api-keys/${keyId}/rotate`;
    expect((await handleApiKeyRotateRoute({
      db, trustedAdmin: true, apiKeyId: keyId, request: mutationRequest(rotatePath, "rotate-intent"),
    })).status).toBe(500);
    const firstRotate = await handleApiKeyRotateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest(rotatePath, "rotate-intent"),
    });
    const firstRotateBody = (await firstRotate.json()) as { key: { id: number }; token: string };
    const replayRotate = await handleApiKeyRotateRoute({
      db,
      apiKeyId: keyId,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest(rotatePath, "rotate-intent"),
    });
    const replayRotateBody = (await replayRotate.json()) as Record<string, unknown>;
    const storedRotate = sqlite
      .prepare("SELECT response_body FROM admin_idempotency_keys WHERE action = 'api-key-rotate'")
      .get() as { response_body: string };

    expect(firstRotateBody.token).toMatch(/^ph_live_/);
    expect(firstRotate.headers.get("X-Idempotent-Replay")).toBe("false");
    expect(replayRotate.headers.get("X-Idempotent-Replay")).toBe("true");
    expect(replayRotateBody).toMatchObject({
      key: { id: keyId, plan: "commercial" },
      tokenUnavailableOnReplay: true,
      recovery: expect.stringMatching(/Rotate the identified API key/i),
    });
    expect(replayRotateBody).not.toHaveProperty("token");
    expect(storedRotate.response_body).not.toContain(firstRotateBody.token);
    expect(
      sqlite.prepare("SELECT action, COUNT(*) AS count FROM api_key_audit_log GROUP BY action ORDER BY action").all(),
    ).toEqual([
      { action: "created", count: 1 },
      { action: "deactivated", count: 1 },
      { action: "rotated", count: 1 },
      { action: "updated", count: 1 },
    ]);
  });

  it("keeps the committed credential and its token when the audit write fails", async () => {
    const { sqlite } = fixtures.open();
    const db = createSqliteD1(sqlite, {
      onRun(sql) {
        if (sql.includes("INSERT INTO api_key_audit_log")) throw new Error("injected audit failure");
      },
    });

    const createResponse = await handleApiKeysRoute({
      db,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest("/api/api-keys", "audit-failure-create", { name: "Ops Key" }),
    });
    const created = (await readJsonResponse(createResponse, 201)) as { key: { id: number; keyPrefix: string }; token: string };
    expect(created.token).toMatch(/^ph_live_/);
    expect(sqlite.prepare("SELECT key_prefix FROM api_keys WHERE id = ?").get(created.key.id))
      .toEqual({ key_prefix: created.key.keyPrefix });

    const rotateResponse = await handleApiKeyRotateRoute({
      db,
      apiKeyId: created.key.id,
      trustedAdmin: true,
      apiKeyHashPepper: "pepper",
      request: mutationRequest(`/api/api-keys/${created.key.id}/rotate`, "audit-failure-rotate"),
    });
    const rotated = (await readJsonResponse(rotateResponse, 200)) as { key: { keyPrefix: string }; token: string };
    expect(rotated.token).toMatch(/^ph_live_/);
    expect(sqlite.prepare("SELECT key_prefix FROM api_keys WHERE id = ?").get(created.key.id))
      .toEqual({ key_prefix: rotated.key.keyPrefix });

    expect(
      sqlite.prepare("SELECT action, response_status FROM admin_idempotency_keys ORDER BY action").all(),
    ).toEqual([
      { action: "api-key-create", response_status: 201 },
      { action: "api-key-rotate", response_status: 200 },
    ]);
  });
});
