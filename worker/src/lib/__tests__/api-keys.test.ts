import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { hmacSha256Hex } from "../../test-helpers/__shared/auth";
import { makeApiKeyRow } from "../../test-helpers/__shared/fixtures";
import {
  makeApiKeyPrefixLookup,
  makeApiKeyPrefixLookupError,
  makeAuthenticatedApiKeyRow,
  makePreviousPepperTables,
} from "../../test-helpers/api-key-test-support";
import { createApiKey, updateApiKey } from "../api-key-admin";
import {
  API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
  API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC,
  DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
} from "@shared/lib/ops-limits";
import { authenticateApiKey, authenticateApiKeyFromFreshCache, parseApiKeyToken } from "../api-key-auth";
import {
  API_KEY_AUTH_CACHE_MAX_ENTRIES,
  API_KEY_AUTH_CACHE_TTL_MS,
  API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES,
  API_KEY_MONTHLY_USAGE_MEMO_TTL_SEC,
  API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES,
  getApiKeyRuntimeSnapshotForTests,
  seedApiKeyRuntimeStateForTests,
  isApiKeyRateLimitDependencyCircuitOpen,
  recordApiKeyRateLimitDependencyFailure,
  recordApiKeyRateLimitDependencySuccess,
  getCachedApiKeyByPrefix,
  lookupApiKeyByPrefix,
  normalizeCreateInput,
  normalizeUpdateInput,
  resolveApiKeyMonthlyRequestQuota,
  resolveApiKeyPlan,
  resetApiKeyStateForTests,
} from "../api-key-core";
import {
  checkApiKeyMonthlyRequestQuota,
  checkApiKeyRateLimit,
  checkCachedApiKeyMonthlyRequestQuota,
  checkIsolateLocalApiKeyRateLimit,
  recordApiKeyUsage,
  resolveIsolateFallbackApiKeyRateLimit,
} from "../api-key-rate-limit";

describe("api key helpers", () => {
  beforeEach(() => {
    resetApiKeyStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses the canonical API key token shape", () => {
    expect(parseApiKeyToken("ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF")).toEqual({
      token: "ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF",
      prefix: "0123456789abcdef",
      secret: "abcdefghijklmnopqrstuvwxyzABCDEF",
    });
    expect(parseApiKeyToken("bad-token")).toBeNull();
  });

  it("authenticates active API keys by prefix + secret hash", async () => {
    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const db = mockD1(
      [
        makeApiKeyPrefixLookup({ prefix: "ffffffffffffffff" }),
        makeApiKeyPrefixLookup({
          prefix: "0123456789abcdef",
          row: await makeAuthenticatedApiKeyRow({
            pepper,
            secret,
            name: "Smoke",
            owner_email: "ops@pharos.watch",
            tier: "ci",
            traffic_class: "site",
            rate_limit_per_minute: 180,
            expires_at: 1_800,
          }),
        }),
      ],
    );

    await expect(authenticateApiKey(db, null, pepper)).resolves.toEqual({ kind: "missing" });
    await expect(
      authenticateApiKey(db, "ph_live_ffffffffffffffff_abcdefghijklmnopqrstuvwxyzABCDEF", pepper),
    ).resolves.toEqual({ kind: "invalid" });
    await expect(
      authenticateApiKey(db, "ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF", pepper, undefined, 1_700),
    ).resolves.toEqual({
      kind: "valid",
      key: {
        id: 7,
        keyPrefix: "0123456789abcdef",
        name: "Smoke",
        ownerEmail: "ops@pharos.watch",
        tier: "ci",
        plan: null,
        trafficClass: "site",
        rateLimitPerMinute: 180,
        monthlyRequestQuota: null,
        isActive: true,
        expiresAt: 1_800,
      },
    });
    const cached = getApiKeyRuntimeSnapshotForTests();
    const row = cached.apiKeyCache.get("0123456789abcdef")!.row;
    row.is_active = 0;
    row.expires_at = 1_600;
    seedApiKeyRuntimeStateForTests(cached);
    await expect(authenticateApiKey(db, "ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF", pepper, undefined, 1_700))
      .resolves.toMatchObject({ kind: "valid" });
  });


  it("creates an API key and returns the raw token once", async () => {
    const db = mockD1(
      [
        {
          match: "INSERT INTO api_keys",
          first: makeApiKeyRow({
            id: 3,
            key_prefix: "fedcba9876543210",
            name: "Digest",
            owner_email: "digest@pharos.watch",
            tier: "standard",
            rate_limit_per_minute: 90,
            expires_at: 111 + 90 * 24 * 60 * 60,
            created_at: 111,
            updated_at: 111,
          }),
          rows: [],
        },
        {
          match: "INSERT INTO api_key_audit_log",
          rows: [],
          runMeta: { changes: 1 },
        },
      ],
    );

    const created = await createApiKey(
      db,
      "pepper",
      {
        name: "Digest",
        ownerEmail: "digest@pharos.watch",
        tier: "standard",
        rateLimitPerMinute: 90,
      },
      111,
    );

    expect(created).not.toBeInstanceOf(Response);
    expect(created).toMatchObject({
      key: {
        id: 3,
        keyPrefix: "fedcba9876543210",
        maskedToken: "ph_live_fedcba9876543210_********",
        name: "Digest",
        ownerEmail: "digest@pharos.watch",
        tier: "standard",
        trafficClass: "external",
        rateLimitPerMinute: 90,
        isActive: true,
        expiresAt: 111 + 90 * 24 * 60 * 60,
      },
    });
    expect(db.getHistory()[0]?.binds[5]).toBe("free_partner");
    expect(db.getHistory()[0]?.binds[8]).toBeNull();
    expect(db.getHistory()[0]?.binds[10]).toBe(111 + 90 * 24 * 60 * 60);
    expect(parseApiKeyToken((created as Exclude<typeof created, Response>).token)).not.toBeNull();
  });


  it("normalizes create input string fields and rejects an unknown tier", async () => {
    expect(
      normalizeCreateInput({
        name: "  Ops token  ",
        ownerEmail: " Ops@Pharos.Watch ",
        tier: "  Self-Serve  ",
        rateLimitPerMinute: "120",
        monthlyRequestQuota: "500000",
        expiresAt: "1800",
      }),
    ).toEqual({
      name: "Ops token",
      ownerEmail: "ops@pharos.watch",
      tier: "self-serve",
      rateLimitPerMinute: 120,
      monthlyRequestQuota: 500_000,
      expiresAt: 1800,
    });

    // trafficClass is no longer an issuance dimension: the lane is derived per
    // request in handlers/http/gates.ts, so an admin body cannot assign it.
    expect(normalizeCreateInput({ name: "Ops token", trafficClass: "site" })).not.toHaveProperty("trafficClass");

    const invalidTier = normalizeCreateInput({
      name: "Ops token",
      tier: "enterprise",
    });
    expect(invalidTier).toBeInstanceOf(Response);
    expect((invalidTier as Response).status).toBe(400);
    await expect((invalidTier as Response).json()).resolves.toEqual({
      error: "tier must be one of: standard, self-serve, donor",
    });
  });

  it.each(["9".repeat(400), Infinity, "Infinity"])("rejects nonfinite expiry %s before database access", async (expiresAt) => {
    const body = { name: "Invalid expiry", expiresAt };
    const normalized = normalizeCreateInput(body);
    expect(normalized).toBeInstanceOf(Response);
    expect((normalized as Response).status).toBe(400);
    const db = mockD1([]);
    const created = await createApiKey(db, "pepper", body, 222);
    expect(created).toBeInstanceOf(Response);
    expect((created as Response).status).toBe(400);
    expect(db.getHistory()).toEqual([]);
  });

  it("preserves explicit null expiry as a non-expiring exception", async () => {
    const db = mockD1(
      [
        {
          match: "INSERT INTO api_keys",
          first: makeApiKeyRow({
            id: 4,
            key_prefix: "0011223344556677",
            name: "Permanent",
            created_at: 222,
            updated_at: 222,
          }),
          rows: [],
        },
        {
          match: "INSERT INTO api_key_audit_log",
          rows: [],
          runMeta: { changes: 1 },
        },
      ],
    );

    const created = await createApiKey(
      db,
      "pepper",
      {
        name: "Permanent",
        expiresAt: null,
      },
      222,
    );

    expect(created).not.toBeInstanceOf(Response);
    expect((created as Exclude<typeof created, Response>).key.expiresAt).toBeNull();
    expect(db.getHistory()[0]?.binds[10]).toBeNull();
  });

  it("updates only the requested columns and preserves explicit null on update", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const original = makeApiKeyRow({ owner_email: "ops@pharos.watch", expires_at: 1_800,
      last_used_at: 900, last_used_route: "/api/stablecoins", pepper_version: 2 });
    sqlite.prepare(`INSERT INTO api_keys (${Object.keys(original).join(",")})
      VALUES (${Object.keys(original).map(() => "?").join(",")})`).run(...Object.values(original) as (string | number | null)[]);
    try {
      const updated = await updateApiKey(db, 7, { expiresAt: null }, 2_000);
      expect(updated).not.toBeInstanceOf(Response);
      expect((updated as Exclude<typeof updated, Response>).key.expiresAt).toBeNull();
      expect(sqlite.prepare("SELECT * FROM api_keys").all()).toEqual([
        { ...original, expires_at: null, updated_at: 2_000 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps a key deactivated when a name-only update races the deactivation", async () => {
    let deactivated = false;
    const { sqlite, db } = createLatestSchemaSqlite({
      onRun(sql) {
        if (!deactivated && sql.startsWith("UPDATE api_keys SET name")) {
          deactivated = true;
          sqlite.exec("UPDATE api_keys SET is_active = 0, updated_at = 2500 WHERE id = 1");
        }
      },
    });
    sqlite.exec(
      `INSERT INTO api_keys (id, key_prefix, secret_hash, name, owner_email, tier, traffic_class,
         rate_limit_per_minute, is_active, expires_at, created_at, updated_at)
       VALUES (1, '0123456789abcdef', 'hash', 'Original', NULL, 'standard', 'external', 60, 1, NULL, 1000, 1000)`,
    );

    const updated = await updateApiKey(db, 1, { name: "Renamed" }, 3_000);

    expect(updated).not.toBeInstanceOf(Response);
    expect(sqlite.prepare("SELECT name, is_active FROM api_keys WHERE id = 1").get()).toEqual({
      name: "Renamed",
      is_active: 0,
    });
    sqlite.close();
  });


  it("returns 429 when the per-key minute bucket is exhausted", async () => {
    const db = mockD1(
      [
        {
          match: "INSERT INTO api_key_rate_limit",
          first: { count: 4 },
          rows: [],
        },
        {
          match: "DELETE FROM api_key_rate_limit",
          rows: [],
          runMeta: { changes: 0 },
        },
      ],
    );

    const response = await checkApiKeyRateLimit(db, 7, 3, 600);
    expect(response?.status).toBe(429);
  });

  it("memoizes only D1-confirmed over-quota buckets, allowing raised limits and new minutes", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) statuses.push((await checkApiKeyRateLimit(db, 7, 10, 600))?.status ?? 200);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    expect(sqlite.prepare("SELECT count FROM api_key_rate_limit WHERE api_key_id = 7 AND bucket_start = 600").get()).toEqual({ count: 11 });
    expect((await checkApiKeyRateLimit(db, 7, 10, 659))?.headers.get("Retry-After")).toBe("1");
    expect(await checkApiKeyRateLimit(db, 7, 12, 659)).toBeNull();
    expect(await checkApiKeyRateLimit(db, 8, 10, 600)).toBeNull();
    expect(await checkApiKeyRateLimit(db, 7, 10, 660)).toBeNull();
    const state = getApiKeyRuntimeSnapshotForTests();
    state.apiKeyOverQuotaById.clear();
    for (let i = 0; i < API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES; i++) state.apiKeyOverQuotaById.set(i, { bucketStart: 600, count: 11 });
    seedApiKeyRuntimeStateForTests(state);
    expect((await checkApiKeyRateLimit(db, 5000, 0, 600))?.status).toBe(429);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyOverQuotaById.size).toBe(API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyOverQuotaById.has(0)).toBe(false);
    sqlite.close();
  });

  it("hands each bucket's rate-limit prune to the request lifetime exactly once", async () => {
    const pruneResolvers: Array<() => void> = [];
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => ({ count: 1 }),
          run: () => {
            if (!sql.includes("DELETE FROM api_key_rate_limit")) {
              return Promise.resolve({ success: true, meta: { changes: 1 } });
            }
            return new Promise<{ success: boolean; meta: { changes: number } }>((resolve) => {
              pruneResolvers.push(() => resolve({ success: true, meta: { changes: 1 } }));
            });
          },
        }),
      }),
    } as unknown as Parameters<typeof checkApiKeyRateLimit>[0];

    const waitUntil = vi.fn();
    const execCtx = { waitUntil, passThroughOnException: () => {} } as unknown as ExecutionContext;

    await checkApiKeyRateLimit(db, 7, 100, 600, execCtx);
    expect(waitUntil).toHaveBeenCalledTimes(1);

    // Same 60s bucket: no second prune is scheduled.
    await checkApiKeyRateLimit(db, 7, 100, 630, execCtx);
    expect(waitUntil).toHaveBeenCalledTimes(1);

    // New bucket: a second, distinct prune promise reaches waitUntil.
    await checkApiKeyRateLimit(db, 7, 100, 660, execCtx);
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(waitUntil.mock.calls[1]?.[0]).not.toBe(waitUntil.mock.calls[0]?.[0]);

    pruneResolvers[0]?.();
    pruneResolvers[1]?.();
    await Promise.all(waitUntil.mock.calls.map((call) => call[0]));
  });

  it("skips the rate-limit prune entirely when no ExecutionContext is supplied", async () => {
    const prepared: string[] = [];
    const db = {
      prepare: (sql: string) => {
        prepared.push(sql);
        return {
          bind: () => ({
            first: async () => ({ count: 1 }),
            run: async () => ({ success: true, meta: { changes: 1 } }),
          }),
        };
      },
    } as unknown as Parameters<typeof checkApiKeyRateLimit>[0];

    await checkApiKeyRateLimit(db, 9, 100, 600);
    expect(prepared.some((sql) => sql.includes("DELETE FROM api_key_rate_limit"))).toBe(false);
  });

  it("throttles last-used writes to avoid per-request metadata churn", async () => {
    const db = mockD1(
      [
        {
          match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?",
          rows: [],
          runMeta: { changes: 1 },
        },
      ],
    );

    const key = {
      id: 12,
      keyPrefix: "0123456789abcdef",
      name: "Ops",
      ownerEmail: null,
      tier: "standard",
      plan: null,
      trafficClass: "external" as const,
      rateLimitPerMinute: 120,
      monthlyRequestQuota: null,
      isActive: true,
      expiresAt: null,
    };

    await recordApiKeyUsage(db, key, "/api/stablecoins", 1_000);
    await recordApiKeyUsage(db, key, "/api/stablecoins", 1_001);
    // Stored routes are the bounded registry identities, never caller-chosen paths.
    await recordApiKeyUsage(db, { ...key, id: 13 }, "/api/stablecoin/usdc-circle", 1_000);
    await recordApiKeyUsage(db, { ...key, id: 14 }, "/api/<b>forged</b>/text", 1_000);

    expect(db.getHistory().filter((entry) => entry.sql.includes("UPDATE api_keys SET last_used_at")).map((entry) => entry.binds[1]))
      .toEqual(["/api/stablecoins", "/api/stablecoin/:id", "/api/*"]);
  });

  it("does not throttle later last-used writes after a failed metadata update", async () => {
    const key = {
      id: 12,
      keyPrefix: "0123456789abcdef",
      name: "Ops",
      ownerEmail: null,
      tier: "standard",
      plan: null,
      trafficClass: "external" as const,
      rateLimitPerMinute: 120,
      monthlyRequestQuota: null,
      isActive: true,
      expiresAt: null,
    };
    const failingDb = mockD1(
      [
        {
          match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?",
          rows: [],
          throwError: new Error("d1 unavailable"),
        },
      ],
    );
    const succeedingDb = mockD1(
      [
        {
          match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?",
          rows: [],
          runMeta: { changes: 1 },
        },
      ],
    );

    await expect(recordApiKeyUsage(failingDb, key, "/api/stablecoins", 1_000)).rejects.toThrow("d1 unavailable");
    await recordApiKeyUsage(succeedingDb, key, "/api/stablecoins", 1_001);

    expect(
      succeedingDb.getHistory().filter((entry) => entry.sql.includes("UPDATE api_keys SET last_used_at")),
    ).toHaveLength(1);
  });

  it("does not cache misses so newly created keys authenticate immediately", async () => {
    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "aabbccddeeff0011";

    const dbMiss = mockD1(
      [makeApiKeyPrefixLookup({ prefix })],
    );

    await expect(authenticateApiKey(dbMiss, `ph_live_${prefix}_${secret}`, pepper)).resolves.toEqual({
      kind: "invalid",
    });

    // Second call immediately after: prefix now exists (simulating key creation)
    const dbHit = mockD1(
      [
        makeApiKeyPrefixLookup({
          prefix,
          row: await makeAuthenticatedApiKeyRow({
            pepper,
            secret,
            id: 99,
            key_prefix: prefix,
            name: "Just Created",
            created_at: 1_000,
            updated_at: 1_000,
          }),
        }),
      ],
    );

    // Must hit DB again (not return cached null)
    await expect(authenticateApiKey(dbHit, `ph_live_${prefix}_${secret}`, pepper)).resolves.toMatchObject({
      kind: "valid",
    });
  });

  it("fails closed when D1 lookup fails instead of authenticating with stale cache", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));

    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "0123456789abcdef";
    const cachedRow = await makeAuthenticatedApiKeyRow({
      pepper,
      secret,
      key_prefix: prefix,
      name: "Cached",
    });
    const dbHit = mockD1(
      [makeApiKeyPrefixLookup({ prefix, row: cachedRow })],
    );
    const dbUnavailable = mockD1(
      [makeApiKeyPrefixLookupError(prefix, new Error("lookup failed"))],
    );

    await expect(authenticateApiKey(dbHit, `ph_live_${prefix}_${secret}`, pepper)).resolves.toMatchObject({
      kind: "valid",
    });

    await expect(authenticateApiKey(dbUnavailable, `ph_live_${prefix}_${secret}`, pepper)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(dbUnavailable.getHistory().filter((entry) => entry.sql.includes("FROM api_keys"))).toHaveLength(1);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyCache.has(prefix)).toBe(false);
  });

  it("fails closed instead of using stale cache for self-serve keys when D1 is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));

    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "1122334455667788";
    const cachedRow = await makeAuthenticatedApiKeyRow({
      pepper,
      secret,
      id: 17,
      key_prefix: prefix,
      name: "Self Serve",
      owner_email: "builder@example.com",
      tier: "self-serve",
      rate_limit_per_minute: 30,
    });
    const dbHit = mockD1(
      [
        makeApiKeyPrefixLookup({ prefix, row: cachedRow }),
        {
          match: "FROM api_key_self_serve_revocations",
          matchBinds: [prefix],
          rows: [],
          first: null,
        },
      ],
    );
    const dbUnavailable = mockD1(
      [makeApiKeyPrefixLookupError(prefix, new Error("lookup failed"))],
    );

    await expect(authenticateApiKey(dbHit, `ph_live_${prefix}_${secret}`, pepper)).resolves.toMatchObject({
      kind: "valid",
    });

    vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS + 1);

    await expect(authenticateApiKey(dbUnavailable, `ph_live_${prefix}_${secret}`, pepper)).resolves.toEqual({
      kind: "unavailable",
    });
  });

  it("never serves donor keys from the isolate fresh cache, even while the row is fresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));

    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const rows = {
      donor: await makeAuthenticatedApiKeyRow({
        pepper,
        secret,
        id: 31,
        key_prefix: "aabbccddeeff0011",
        tier: "donor",
        rate_limit_per_minute: 10,
      }),
      standard: await makeAuthenticatedApiKeyRow({
        pepper,
        secret,
        id: 32,
        key_prefix: "aabbccddeeff0022",
        tier: "standard",
      }),
    };
    for (const row of Object.values(rows)) {
      const dbHit = mockD1(
        [makeApiKeyPrefixLookup({ prefix: row.key_prefix, row })],
      );
      await expect(authenticateApiKey(dbHit, `ph_live_${row.key_prefix}_${secret}`, pepper)).resolves.toMatchObject({ kind: "valid" });
    }

    // Both rows are now cached and fresh; only the standard key may use the cache path.
    await expect(authenticateApiKeyFromFreshCache(`ph_live_${rows.donor.key_prefix}_${secret}`, pepper)).resolves.toEqual({
      kind: "unavailable",
    });
    await expect(authenticateApiKeyFromFreshCache(`ph_live_${rows.standard.key_prefix}_${secret}`, pepper)).resolves.toMatchObject({
      kind: "valid",
    });
  });

  it("fails closed instead of using stale cache for donor keys when D1 is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));

    const pepper = "pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "2233445566778899";
    const cachedRow = await makeAuthenticatedApiKeyRow({
      pepper,
      secret,
      id: 23,
      key_prefix: prefix,
      name: "donor 0xaa7a…7d66",
      owner_email: null,
      tier: "donor",
      rate_limit_per_minute: 10,
      expires_at: null,
    });
    const dbHit = mockD1(
      [makeApiKeyPrefixLookup({ prefix, row: cachedRow })],
    );
    const dbUnavailable = mockD1(
      [makeApiKeyPrefixLookupError(prefix, new Error("lookup failed"))],
    );

    await expect(authenticateApiKey(dbHit, `ph_live_${prefix}_${secret}`, pepper)).resolves.toMatchObject({
      kind: "valid",
    });

    vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS + 1);

    await expect(authenticateApiKey(dbUnavailable, `ph_live_${prefix}_${secret}`, pepper)).resolves.toEqual({
      kind: "unavailable",
    });
  });

  it("authenticates with previous pepper and opportunistically re-hashes", async () => {
    const oldPepper = "old-pepper";
    const newPepper = "new-pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "0123456789abcdef";

    const db = mockD1(
      await makePreviousPepperTables({
        prefix,
        previousPepper: oldPepper,
        secret,
        row: { name: "Legacy" },
      }),
    );

    const result = await authenticateApiKey(db, `ph_live_${prefix}_${secret}`, newPepper, oldPepper, 1_000);

    expect(result).toMatchObject({ kind: "valid" });

    const rehashQuery = db.getHistory().find((entry) => entry.sql.includes("UPDATE api_keys SET secret_hash"));
    expect(rehashQuery).toBeDefined();
    expect(rehashQuery?.binds[0]).toBe(await hmacSha256Hex(newPepper, secret));
  });


  it("treats previous-pepper rehash storage as best-effort after auth succeeds", async () => {
    const oldPepper = "old-pepper";
    const newPepper = "new-pepper";
    const secret = "abcdefghijklmnopqrstuvwxyzABCDEF";
    const prefix = "0123456789abcdef";
    const db = mockD1(
      await makePreviousPepperTables({
        prefix,
        previousPepper: oldPepper,
        secret,
        row: { name: "Legacy" },
        update: { throwError: new Error("rehash failed") },
      }),
    );

    await expect(
      authenticateApiKey(db, `ph_live_${prefix}_${secret}`, newPepper, oldPepper, 1_000),
    ).resolves.toMatchObject({ kind: "valid" });
  });

  it("uses the isolate-local fallback limiter when D1 minute-bucket storage is unavailable", () => {
    expect(checkIsolateLocalApiKeyRateLimit(7, 2, 600)).toBeNull();
    expect(checkIsolateLocalApiKeyRateLimit(7, 2, 601)).toBeNull();
    expect(checkIsolateLocalApiKeyRateLimit(7, 2, 602)?.status).toBe(429);
  });

  it("prunes isolate-local fallback limiter buckets once per minute", () => {
    let state = getApiKeyRuntimeSnapshotForTests();
    state.apiKeyFallbackRateLimitById.set(99, { bucketStart: 540, count: 1 });

    seedApiKeyRuntimeStateForTests(state);
    expect(checkIsolateLocalApiKeyRateLimit(7, 120, 600)).toBeNull();
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyFallbackRateLimitById.has(99)).toBe(false);
    expect(getApiKeyRuntimeSnapshotForTests().lastApiKeyFallbackRateLimitPruneBucket).toBe(600);

    state = getApiKeyRuntimeSnapshotForTests();
    state.apiKeyFallbackRateLimitById.set(100, { bucketStart: 540, count: 1 });
    seedApiKeyRuntimeStateForTests({ apiKeyFallbackRateLimitById: state.apiKeyFallbackRateLimitById });
    expect(checkIsolateLocalApiKeyRateLimit(8, 120, 601)).toBeNull();
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyFallbackRateLimitById.has(100)).toBe(true);

    expect(checkIsolateLocalApiKeyRateLimit(9, 120, 660)).toBeNull();
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyFallbackRateLimitById.has(100)).toBe(false);
    expect(getApiKeyRuntimeSnapshotForTests().lastApiKeyFallbackRateLimitPruneBucket).toBe(660);
  });

  it("opens and resets the API key rate-limit dependency circuit", () => {
    expect(isApiKeyRateLimitDependencyCircuitOpen(1_000)).toBe(false);

    expect(recordApiKeyRateLimitDependencyFailure(1_000)).toMatchObject({
      consecutiveFailures: 1,
      opened: false,
    });
    expect(recordApiKeyRateLimitDependencyFailure(1_001)).toMatchObject({
      consecutiveFailures: 2,
      opened: false,
    });
    const opened = recordApiKeyRateLimitDependencyFailure(1_002);
    expect(opened).toMatchObject({
      consecutiveFailures: 3,
      opened: true,
    });
    expect(opened.openUntilMs).toBe(61_002);
    expect(isApiKeyRateLimitDependencyCircuitOpen(61_001)).toBe(true);
    expect(isApiKeyRateLimitDependencyCircuitOpen(61_002)).toBe(false);

    recordApiKeyRateLimitDependencySuccess();
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyRateLimitDependencyCircuit).toEqual({
      consecutiveFailures: 0,
      openUntilMs: 0,
    });
  });

  it("keeps the dependency fallback limiter at the key's own quota with the minimum floor", () => {
    expect(resolveIsolateFallbackApiKeyRateLimit(120)).toBe(120);
    expect(resolveIsolateFallbackApiKeyRateLimit(0)).toBe(1);
  });

  describe("monthly request quota", () => {
    const quotaKey = { id: 7, trafficClass: "external" as const, tier: "standard", plan: null, rateLimitPerMinute: 60, monthlyRequestQuota: null };
    const siteKey = { ...quotaKey, trafficClass: "site" as const };
    const nowSec = API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC + 3_600;
    const usageTable = (usage: number) => [{ match: "api_key_monthly_usage", rows: [], first: { request_count: usage } }];
    const usageReads = (db: ReturnType<typeof mockD1>) =>
      db.getHistory().filter((entry) => entry.sql.includes("api_key_monthly_usage"));

    it("performs no usage read before the effective date and treats site keys as unlimited", async () => {
      const db = mockD1(usageTable(10_000_000));
      expect(await checkApiKeyMonthlyRequestQuota(db, quotaKey, API_KEY_MONTHLY_QUOTA_EFFECTIVE_SEC - 1)).toBeNull();
      expect(await checkApiKeyMonthlyRequestQuota(db, siteKey, nowSec + 10_000_000)).toBeNull();
      expect(checkCachedApiKeyMonthlyRequestQuota(siteKey, nowSec + 10_000_000)).toBeNull();
      expect(db.getHistory()).toEqual([]);
    });

    it.each([
      ["under the tier quota admits and memoizes the single-row usage read", quotaKey, 499_999, false],
      ["at the tier quota returns the monthly 429", quotaKey, 500_000, true],
    ])("%s", async (_name, key, usage, rejected) => {
      const db = mockD1(usageTable(usage));
      const response = await checkApiKeyMonthlyRequestQuota(db, key, nowSec);
      expect(response?.status ?? 200).toBe(rejected ? 429 : 200);
      if (rejected) {
        await expect(response!.json()).resolves.toEqual({
          error: "Monthly request quota exceeded",
          reason: "monthly_quota_exceeded",
        });
        expect(response!.headers.get("Cache-Control")).toBe("no-store");
        expect(response!.headers.get("Retry-After")).toBe(String(Date.UTC(2027, 1, 1) / 1000 - nowSec));
      } else {
        expect(await checkApiKeyMonthlyRequestQuota(db, key, nowSec + 60)).toBeNull();
        expect(usageReads(db)).toHaveLength(1);
      }
    });

    it.each([
      ["a failed usage read", nowSec, false, [{ match: "api_key_monthly_usage", rows: [], throwError: new Error("d1 down") }]],
      ["disabled per-key attribution", nowSec + 120, true, usageTable(10_000_000)],
    ])("fails open with one warn per minute on %s", async (_name, baseSec, disabled, tables) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const db = mockD1(tables);
      try {
        expect(await checkApiKeyMonthlyRequestQuota(db, quotaKey, baseSec, disabled)).toBeNull();
        expect(await checkApiKeyMonthlyRequestQuota(db, quotaKey, baseSec + 30, disabled)).toBeNull();
        expect(warn).toHaveBeenCalledTimes(1);
        if (!disabled) expect(usageReads(db)).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("skips the usage read while the rate-limit dependency circuit is open", async () => {
      const db = mockD1(usageTable(10_000_000));
      try {
        recordApiKeyRateLimitDependencyFailure(nowSec * 1000);
        recordApiKeyRateLimitDependencyFailure(nowSec * 1000 + 1);
        recordApiKeyRateLimitDependencyFailure(nowSec * 1000 + 2);
        expect(await checkApiKeyMonthlyRequestQuota(db, quotaKey, nowSec)).toBeNull();
        expect(db.getHistory()).toEqual([]);
      } finally {
        recordApiKeyRateLimitDependencySuccess();
      }
    });

    it("fast path honours a fresh over-quota memo only", async () => {
      expect(checkCachedApiKeyMonthlyRequestQuota(quotaKey, nowSec)).toBeNull();
      await checkApiKeyMonthlyRequestQuota(mockD1(usageTable(500_000)), quotaKey, nowSec);
      expect(checkCachedApiKeyMonthlyRequestQuota(quotaKey, nowSec + 60)?.status).toBe(429);
      expect(checkCachedApiKeyMonthlyRequestQuota(quotaKey, nowSec + API_KEY_MONTHLY_USAGE_MEMO_TTL_SEC)).toBeNull();
    });
  });

  it("caps the isolate-local API key auth cache", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const row = await makeAuthenticatedApiKeyRow({
      pepper: "pepper",
      name: "Cached",
    });
    const db = mockD1([
      makeApiKeyPrefixLookup({ prefix: "new-0", row }),
      makeApiKeyPrefixLookup({ prefix: "new-1", row }),
      makeApiKeyPrefixLookup({ prefix: "new-2", row }),
    ]);

    const state = getApiKeyRuntimeSnapshotForTests();
    for (let i = 0; i < API_KEY_AUTH_CACHE_MAX_ENTRIES - 1; i++) {
      state.apiKeyCache.set(`seed-${i}`, { row, freshUntilMs: Date.now() + API_KEY_AUTH_CACHE_TTL_MS });
    }
    seedApiKeyRuntimeStateForTests(state);
    expect(getCachedApiKeyByPrefix("seed-0")?.name).toBe("Cached");
    for (let i = 0; i < 3; i++) await lookupApiKeyByPrefix(db, `new-${i}`);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyCache.size).toBe(API_KEY_AUTH_CACHE_MAX_ENTRIES);
    expect(getCachedApiKeyByPrefix("seed-1")).toBeNull();
    expect(getCachedApiKeyByPrefix("seed-0")?.name).toBe("Cached");
    getApiKeyRuntimeSnapshotForTests().apiKeyCache.clear();
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyCache.size).toBe(API_KEY_AUTH_CACHE_MAX_ENTRIES);
    expect(getCachedApiKeyByPrefix("new-2")?.name).toBe("Cached");
  });

  it("expires cached authentication exactly at its TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const db = mockD1([
      makeApiKeyPrefixLookup({
        prefix: "ttl",
        row: makeApiKeyRow({ name: "TTL key" }),
      }),
    ]);
    await lookupApiKeyByPrefix(db, "ttl");
    vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS - 1);
    expect(getCachedApiKeyByPrefix("ttl")?.name).toBe("TTL key");
    vi.advanceTimersByTime(1);
    expect(getCachedApiKeyByPrefix("ttl")).toBeNull();
  });

  it("caps isolate-local fallback rate-limit buckets", () => {
    const state = getApiKeyRuntimeSnapshotForTests();
    for (let i = 1; i < API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES; i++) {
      state.apiKeyFallbackRateLimitById.set(i, { bucketStart: 600, count: 1 });
    }
    seedApiKeyRuntimeStateForTests(state);
    for (let i = 0; i < 3; i++) {
      expect(checkIsolateLocalApiKeyRateLimit(API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES + i, 1, 600)).toBeNull();
    }
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyFallbackRateLimitById.size).toBe(API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyFallbackRateLimitById.has(1)).toBe(false);
    expect(checkIsolateLocalApiKeyRateLimit(API_KEY_LOCAL_RATE_LIMIT_MAX_ENTRIES + 2, 1, 600)?.status).toBe(429);
  });

  it("caps isolate-local last-used throttling state", async () => {
    const db = mockD1([
      {
        match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?",
        rows: [],
        runMeta: { changes: 1 },
      },
    ]);

    const state = getApiKeyRuntimeSnapshotForTests();
    for (let i = 1; i < API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES; i++) {
      state.apiKeyLastUsageUpdateById.set(i, 1_000);
    }
    seedApiKeyRuntimeStateForTests(state);
    for (let i = API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES; i < API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES + 3; i++) {
      await recordApiKeyUsage(
        db,
        {
          id: i + 1,
          keyPrefix: i.toString(16).padStart(16, "0"),
          name: "Key",
          ownerEmail: null,
          tier: "standard",
          plan: null,
          trafficClass: "external",
          rateLimitPerMinute: 120,
          monthlyRequestQuota: null,
          isActive: true,
          expiresAt: null,
        },
        "/api/stablecoins",
        1_000,
      );
    }

    expect(getApiKeyRuntimeSnapshotForTests().apiKeyLastUsageUpdateById.size).toBe(API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyLastUsageUpdateById.has(1)).toBe(false);
    expect(getApiKeyRuntimeSnapshotForTests().apiKeyLastUsageUpdateById.has(API_KEY_USAGE_UPDATE_CACHE_MAX_ENTRIES + 3)).toBe(true);
  });

  it("records an audit log entry when creating a key", async () => {
    const db = mockD1(
      [
        {
          match: "INSERT INTO api_keys",
          first: makeApiKeyRow({
            id: 5,
            key_prefix: "fedcba9876543210",
            name: "Audited",
            expires_at: 333 + 90 * 24 * 60 * 60,
            created_at: 333,
            updated_at: 333,
          }),
          rows: [],
        },
        {
          match: "INSERT INTO api_key_audit_log",
          rows: [],
          runMeta: { changes: 1 },
        },
      ],
    );

    const created = await createApiKey(db, "pepper", { name: "Audited" }, 333, "operator@pharos.watch");
    expect(created).not.toBeInstanceOf(Response);

    const auditInsert = db.getHistory().find((entry) => entry.sql.includes("api_key_audit_log"));
    expect(auditInsert).toBeDefined();
    expect(auditInsert?.binds[0]).toBe(5);
    expect(auditInsert?.binds[1]).toBe("created");
    expect(JSON.parse(auditInsert?.binds[3] as string)).toMatchObject({ operator: "operator@pharos.watch" });
  });

  it.each([0, -5, 1.5, "abc", 100_000_001])("rejects an invalid monthly request quota %s before database access", async (monthlyRequestQuota) => {
    const normalized = normalizeCreateInput({ name: "Ops token", monthlyRequestQuota });
    expect(normalized).toBeInstanceOf(Response);
    expect((normalized as Response).status).toBe(400);
    const db = mockD1([]);
    const created = await createApiKey(db, "pepper", { name: "Ops token", monthlyRequestQuota }, 222);
    expect(created).toBeInstanceOf(Response);
    expect((created as Response).status).toBe(400);
    expect(db.getHistory()).toEqual([]);
  });

  it.each([111, 110, -1])("rejects creating a key whose expiresAt %s is not in the future", async (expiresAt) => {
    const db = mockD1([]);
    const created = await createApiKey(db, "pepper", { name: "Past", expiresAt }, 111);
    expect(created).toBeInstanceOf(Response);
    expect((created as Response).status).toBe(400);
    expect(db.getHistory()).toEqual([]);
  });

  it.each([
    [{ trafficClass: "external" as const, tier: "standard", plan: null, monthlyRequestQuota: 250_000, rateLimitPerMinute: 60 }, 250_000],
    [{ trafficClass: "external" as const, tier: "donor", plan: null, monthlyRequestQuota: null, rateLimitPerMinute: 10 }, 100_000],
    [{ trafficClass: "external" as const, tier: "standard", plan: "free_partner" as const, monthlyRequestQuota: null, rateLimitPerMinute: 120 }, API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "external" as const, tier: "standard", plan: "commercial" as const, monthlyRequestQuota: null, rateLimitPerMinute: 60 }, API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "external" as const, tier: "standard", plan: "institutional" as const, monthlyRequestQuota: null, rateLimitPerMinute: 600 }, API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "external" as const, tier: "standard", plan: null, monthlyRequestQuota: null, rateLimitPerMinute: 120 }, API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "external" as const, tier: "standard", plan: null, monthlyRequestQuota: null, rateLimitPerMinute: 60 }, API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "external" as const, tier: "self-serve", plan: null, monthlyRequestQuota: null, rateLimitPerMinute: 30 }, API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA],
    [{ trafficClass: "site" as const, tier: "standard", plan: null, monthlyRequestQuota: null, rateLimitPerMinute: 60 }, null],
  ])("resolves the monthly quota for %s", (key, expected) => {
    expect(DONOR_API_KEY_MONTHLY_REQUEST_QUOTA).toBe(100_000);
    expect(resolveApiKeyMonthlyRequestQuota(key)).toBe(expected);
  });

  it.each([
    [{ tier: "standard", plan: "free_partner" }, "free_partner"],
    [{ tier: "standard", plan: "commercial" }, "commercial"],
    [{ tier: "standard", plan: "institutional" }, "institutional"],
    [{ tier: "standard", plan: null }, null],
    [{ tier: "standard", plan: "unknown_plan" }, null],
    [{ tier: "donor", plan: "commercial" }, null],
    [{ tier: "self-serve", plan: "institutional" }, null],
  ])("fails closed in resolveApiKeyPlan for %s", (key, expected) => {
    expect(resolveApiKeyPlan(key)).toBe(expected);
  });

  it("validates plan inputs and auto-clears plan when moving a key off standard tier", async () => {
    expect((normalizeCreateInput({ name: "Bad plan", plan: "enterprise" }) as Response).status).toBe(400);
    expect((normalizeCreateInput({ name: "Donor plan", tier: "donor", plan: "commercial" }) as Response).status).toBe(400);
    expect((normalizeUpdateInput({ plan: "enterprise" }) as Response).status).toBe(400);
    expect((normalizeUpdateInput({ tier: "donor", plan: "commercial" }) as Response).status).toBe(400);

    const { db, sqlite } = createLatestSchemaSqlite();
    sqlite.exec(
      `INSERT INTO api_keys (id, key_prefix, secret_hash, name, tier, plan, created_at, updated_at)
       VALUES (7, '0123456789abcdef', 'hash', 'Ops', 'standard', 'commercial', 1000, 1000),
              (8, 'fedcba9876543210', 'hash', 'Donor', 'donor', NULL, 1000, 1000)`,
    );
    try {
      const rejectedDonor = await updateApiKey(db, 8, { plan: "commercial" }, 2_000);
      expect(rejectedDonor).toBeInstanceOf(Response);
      expect((rejectedDonor as Response).status).toBe(400);

      const movedToDonor = await updateApiKey(db, 7, { tier: "donor" }, 2_000, "operator@pharos.watch");
      expect(movedToDonor).not.toBeInstanceOf(Response);
      expect((movedToDonor as { key: { tier: string; plan: string | null } }).key).toMatchObject({ tier: "donor", plan: null });
      expect(sqlite.prepare("SELECT tier, plan FROM api_keys WHERE id = 7").get()).toEqual({ tier: "donor", plan: null });
    } finally {
      sqlite.close();
    }
  });

  it("records a deactivation through the update path as deactivated with the operator", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    sqlite.exec(
      `INSERT INTO api_keys (id, key_prefix, secret_hash, name, created_at, updated_at)
       VALUES (7, '0123456789abcdef', 'hash', 'Ops', 1000, 1000)`,
    );
    try {
      const updated = await updateApiKey(db, 7, { isActive: false }, 2_000, "operator@pharos.watch");
      expect(updated).not.toBeInstanceOf(Response);
      expect(sqlite.prepare("SELECT action, actor, detail_json FROM api_key_audit_log").get()).toEqual({
        action: "deactivated",
        actor: "admin",
        detail_json: JSON.stringify({ isActive: false, operator: "operator@pharos.watch" }),
      });
    } finally {
      sqlite.close();
    }
  });
});
