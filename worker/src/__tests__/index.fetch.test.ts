import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import { mockD1, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { createWorkerEnv } from "../test-helpers/__shared/worker-env";
import { makeExecutionContext } from "../test-helpers/__shared/auth";
import {
  makeApiKeyPrefixLookup,
  makeApiKeyPrefixLookupError,
  makeAuthenticatedApiKeyRow,
  makeRequestAttributionTables,
} from "../test-helpers/api-key-test-support";
import { API_KEY_AUTH_CACHE_TTL_MS, resetApiKeyStateForTests } from "../lib/api-key-core";
import { resetRequestAttributionStateForTests } from "../lib/request-source-attribution";
import { PHAROS_WEB_ACCEPT_MARKER } from "@shared/lib/request-source-marker";
import { DONOR_KEY_CLAIMS_OPEN } from "@shared/lib/public-api-contract";
import {
  observeHttpResponse,
  type HttpResponseObservation,
} from "@shared/test-utils/http-response-contract";
import { verifyAccessJwt, verifyAccessJwtClaims } from "@shared/lib/cloudflare-access-jwt";
import { handleStatus } from "../api/status";
import type * as StatusModule from "../api/status";
import { handleStablecoins } from "../api/cache-handlers";
import type * as CacheHandlersModule from "../api/cache-handlers";
import { handleScorecardOg } from "../api/og-scorecard";

function validApiKeyRow() {
  return makeAuthenticatedApiKeyRow({
    pepper: VALID_KEY_PEPPER, key_prefix: VALID_KEY_PREFIX, secret: VALID_KEY_SECRET,
    name: "Test", owner_email: null, tier: "standard", traffic_class: "external", rate_limit_per_minute: 120,
    is_active: 1, expires_at: null, created_at: 1, updated_at: 1, last_used_at: null, last_used_route: null,
  });
}

const { endpointRequiredPlansMock } = vi.hoisted(() => ({
  endpointRequiredPlansMock: vi.fn(),
}));

vi.mock("@shared/lib/api-endpoints", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/lib/api-endpoints")>();
  endpointRequiredPlansMock.mockImplementation(actual.getEndpointRequiredKeyPlans);
  return { ...actual, getEndpointRequiredKeyPlans: endpointRequiredPlansMock };
});
vi.mock("@shared/lib/cloudflare-access-jwt", () => ({
  verifyAccessJwt: vi.fn(async () => false),
  verifyAccessJwtClaims: vi.fn(async () => null),
}));
vi.mock("../api/status", async (importOriginal) => {
  const original = await importOriginal<typeof StatusModule>();
  return { ...original, handleStatus: vi.fn(original.handleStatus) };
});
vi.mock("../api/cache-handlers", async (importOriginal) => {
  const original = await importOriginal<typeof CacheHandlersModule>();
  return { ...original, handleStablecoins: vi.fn(original.handleStablecoins) };
});
vi.mock("../api/og-scorecard", () => ({ handleScorecardOg: vi.fn() }));

const VALID_KEY_PEPPER = "test-pepper";
const VALID_KEY_PREFIX = "0123456789abcdef";
const VALID_KEY_SECRET = "abcdefghijklmnopqrstuvwxyzABCDEF";
const VALID_API_KEY = `ph_live_${VALID_KEY_PREFIX}_${VALID_KEY_SECRET}`;

/** Edge-hit fixtures carry the same bounded lifetime as real cached responses. */
function cacheableJson(body: unknown): Response {
  return Response.json(body, { headers: {
    "Cache-Control": "public, max-age=60",
    Date: new Date().toUTCString(),
  } });
}

async function validKeyDbTables(
  extra: MockTableConfig[] = [],
): Promise<MockTableConfig[]> {
  const row = await validApiKeyRow();
  return [
    makeApiKeyPrefixLookup({ prefix: VALID_KEY_PREFIX, row }),
    { match: "INSERT INTO api_key_rate_limit", rows: [], first: { count: 1 } },
    { match: "UPDATE api_keys SET last_used_at", rows: [], runMeta: { changes: 1 } },
    { match: "DELETE FROM api_key_rate_limit", rows: [], runMeta: { changes: 0 } },
    ...makeRequestAttributionTables({ includeApiKey: true }),
    { match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true },
    ...extra,
  ];
}

type TestEnvOverrides = Omit<NonNullable<Parameters<typeof createWorkerEnv>[0]>, "DB"> & {
  DB?: MockD1Database;
};

type TestEnv = Omit<ReturnType<typeof createWorkerEnv>, "DB"> & {
  DB: MockD1Database;
};

function makeEnv(overrides: TestEnvOverrides = {}): TestEnv {
  const db = overrides.DB ?? mockD1();
  const env = createWorkerEnv({
    SITE_API_SHARED_SECRET: "site-secret",
    API_KEY_HASH_PEPPER: VALID_KEY_PEPPER,
    ...overrides,
    DB: db,
  });
  return { ...env, DB: db };
}

describe("worker.fetch", () => {
  const cacheMatch = vi.fn();
  const cachePut = vi.fn<Cache["put"]>(async () => undefined);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    vi.useRealTimers();
    resetApiKeyStateForTests();
    resetRequestAttributionStateForTests();
    vi.restoreAllMocks();
    endpointRequiredPlansMock.mockReturnValue(null);
    vi.spyOn(Math, "random").mockReturnValue(0);
    cacheMatch.mockReset();
    cachePut.mockReset();
    vi.mocked(verifyAccessJwt).mockResolvedValue(false);
    vi.mocked(verifyAccessJwtClaims).mockResolvedValue(null);
    vi.stubGlobal("caches", {
      default: {
        match: cacheMatch,
        put: cachePut,
      },
    });
  });

  async function performStablecoinsFetch(
    method = "GET",
    database?: MockD1Database,
    overrides: TestEnvOverrides = {},
  ): Promise<{ response: Response; env: TestEnv }> {
    const { ctx, waits } = makeExecutionContext();
    const env = makeEnv({
      ...overrides,
      DB: database ?? mockD1(await validKeyDbTables()),
    });
    const response = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        method,
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env as never,
      ctx,
    );
    await Promise.all(waits);
    return { response, env };
  }

  async function fetchStablecoinsWithApiKey(method = "GET", database?: MockD1Database): Promise<Response> {
    return (await performStablecoinsFetch(method, database)).response;
  }

  const workerResponseContractCases: Array<{
    name: string;
    run: () => Promise<Response>;
    expected: HttpResponseObservation;
  }> = [
    {
      name: "fresh cacheable read",
      run: async () => {
        cacheMatch.mockResolvedValueOnce(cacheableJson({ z: "last", a: "first" }));
        return fetchStablecoinsWithApiKey();
      },
      expected: {
        status: 200,
        headers: { "access-control-allow-origin": "https://pharos.watch", "cache-control": "public, max-age=60", "content-type": "application/json" },
        bodyKind: "json",
        canonicalBody: { a: "first", z: "last" },
      },
    },
    {
      name: "degraded no-store response",
      run: async () => {
        // No-store responses are rejected on cache reads as well as writes.
        // Exercise the origin-handler lane, not an impossible reusable cache hit.
        vi.mocked(handleStablecoins).mockResolvedValueOnce(
          new Response(JSON.stringify({ degraded: true }), {
            headers: {
              "Cache-Control": "no-store",
              "Content-Type": "application/json",
              Warning: '110 - "Response is stale"',
              ETag: 'W/"degraded-generation"',
              "Last-Modified": "Sun, 18 Oct 2026 00:00:00 GMT",
            },
          }),
        );
        const response = await fetchStablecoinsWithApiKey();
        expect(response.headers.has("ETag")).toBe(false);
        expect(response.headers.has("Last-Modified")).toBe(false);
        expect(cachePut).not.toHaveBeenCalled();
        return response;
      },
      expected: {
        status: 200,
        headers: {
          "access-control-allow-origin": "https://pharos.watch",
          "cache-control": "no-store",
          "content-type": "application/json",
          warning: '110 - "Response is stale"',
        },
        bodyKind: "json",
        canonicalBody: { degraded: true },
      },
    },
    {
      name: "malformed dynamic path validation",
      run: () =>
        worker.fetch(
          new Request("https://api.pharos.watch/api/og/v2/scorecard/%E0%A4%A"),
          makeEnv(),
          makeExecutionContext().ctx,
        ),
      expected: {
        status: 400,
        headers: { "access-control-allow-origin": "https://pharos.watch", "content-type": "text/plain" },
        bodyKind: "text",
        canonicalBody: "Malformed URI",
      },
    },
    {
      name: "missing API key authentication",
      run: () =>
        worker.fetch(
          new Request("https://api.pharos.watch/api/stablecoins"),
          makeEnv(),
          makeExecutionContext().ctx,
        ),
      expected: {
        status: 401,
        headers: { "access-control-allow-origin": "https://pharos.watch", "cache-control": "no-store", "content-type": "application/json" },
        bodyKind: "json",
        canonicalBody: {
          error: "Unauthorized: valid X-API-Key required. Safety grades are free at /api/safety-grades; see https://pharos.watch/api/ for supporter and partner keys.",
        },
      },
    },
    {
      name: "malformed API key authentication",
      run: () =>
        worker.fetch(
          new Request("https://api.pharos.watch/api/peg-summary", {
            headers: { "X-API-Key": "not-a-valid-key-format" },
          }),
          makeEnv(),
          makeExecutionContext().ctx,
        ),
      expected: {
        status: 401,
        headers: { "access-control-allow-origin": "https://pharos.watch", "cache-control": "no-store", "content-type": "application/json" },
        bodyKind: "json",
        canonicalBody: {
          error: "Unauthorized: valid X-API-Key required. Safety grades are free at /api/safety-grades; see https://pharos.watch/api/ for supporter and partner keys.",
        },
      },
    },
    {
      name: "read-only method enforcement",
      run: () => fetchStablecoinsWithApiKey("POST"),
      expected: {
        status: 405,
        headers: {
          "access-control-allow-origin": "https://pharos.watch",
          allow: "GET",
          "content-type": "application/json",
        },
        bodyKind: "json",
        canonicalBody: { error: "Method not allowed" },
      },
    },
    {
      name: "API key dependency outage",
      run: () =>
        fetchStablecoinsWithApiKey(
          "GET",
          mockD1(
            [
              makeApiKeyPrefixLookupError(
                VALID_KEY_PREFIX,
                new Error("api key lookup unavailable"),
              ),
              ...makeRequestAttributionTables(),
            ],
          ),
        ),
      expected: {
        status: 503,
        headers: {
          "access-control-allow-origin": "https://pharos.watch",
          "cache-control": "no-store",
          "content-type": "application/json",
          "retry-after": "60",
        },
        bodyKind: "json",
        canonicalBody: { error: "Public API temporarily unavailable" },
      },
    },
  ];

  it.each(workerResponseContractCases)(
    "keeps the response contract for $name",
    async ({ run, expected }) => {
      const observed = await observeHttpResponse(await run(), [
        "Access-Control-Allow-Origin",
        "Allow",
        "Cache-Control",
        "Content-Type",
        "Retry-After",
        "Warning",
      ]);

      expect(observed).toEqual(expected);
    },
    15_000,
  );

  it("returns 204 for CORS preflight", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", { method: "OPTIONS" }),
      env,
      ctx,
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://pharos.watch");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("X-API-Key");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("X-Pharos-Admin");
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("echoes an allowed operator origin from the CORS allowlist", async () => {
    const env = makeEnv({
      CORS_ORIGIN: "https://pharos.watch,https://ops.pharos.watch",
    });
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        method: "OPTIONS",
        headers: { Origin: "https://ops.pharos.watch" },
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://ops.pharos.watch");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("hides mutating admin endpoints on the public API host", async () => {
    const env = makeEnv({ DB: mockD1(await validKeyDbTables()) });
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/remediate-blacklist-amount-gaps", {
        method: "GET",
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(404);
    expect(res.headers.get("Allow")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://pharos.watch");
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("serves authenticated edge-cache hits without rewriting the cache and accounts for the key", async () => {
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true }));
    const { response, env } = await performStablecoinsFetch();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cached: true });
    expect(response.headers.get("X-RateLimit-Limit")).toBe("120");
    expect(cacheMatch).toHaveBeenCalledTimes(1);
    expect(cachePut).not.toHaveBeenCalled();
    const history = env.DB.getHistory();
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_key_request_stats") && entry.binds[0] === 7)).toBe(true);
    expect(history.some((entry) => entry.sql.includes("public_api_rate_limit"))).toBe(false);
  });

  it("treats a legacy cached response without Date as an ordinary origin miss, not a 500 or renewed cache hit", async () => {
    const legacy = cacheableJson({ source: "legacy-cache" });
    legacy.headers.delete("Date");
    cacheMatch.mockResolvedValueOnce(legacy);
    vi.mocked(handleStablecoins).mockClear();
    vi.mocked(handleStablecoins).mockResolvedValueOnce(cacheableJson({ source: "origin" }));
    const { response } = await performStablecoinsFetch();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: "origin" });
    expect(handleStablecoins).toHaveBeenCalledOnce();
    expect(cachePut).toHaveBeenCalledOnce();
  });

  it("skips edge cache for cache-bypass endpoints", async () => {
    vi.mocked(verifyAccessJwtClaims).mockResolvedValueOnce({ email: "operator@pharos.watch", commonName: null, sub: null });
    vi.mocked(handleStatus).mockResolvedValueOnce(Response.json({ status: "healthy", source: "handler" }));
    const env = makeEnv({
      CF_ACCESS_OPS_API_AUD: "ops-aud",
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    });
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://ops-api.pharos.watch/api/status", {
        method: "GET",
        headers: { "Cf-Access-Jwt-Assertion": "verified-operator-token" },
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "healthy", source: "handler" });
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("records keyed /api/* traffic under the public-api lane with the key's consumer class", async () => {
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true }));

    const env = makeEnv({ DB: mockD1(await validKeyDbTables()) });
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        method: "GET",
        headers: {
          "X-API-Key": VALID_API_KEY,
          Origin: "https://pharos.watch",
          Accept: `application/json, ${PHAROS_WEB_ACCEPT_MARKER}`,
          "Sec-Fetch-Site": "same-site",
        },
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(200);
    const history = env.DB.getHistory();
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_request_source_samples")
      && entry.binds.slice(1).join("|") === "stablecoins|/api/stablecoins|public-api|external|keyed|64|1")).toBe(true);
    expect(history.some((entry) => entry.sql.includes("api_request_consumer_stats"))).toBe(false);
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_key_request_stats")
      && entry.binds[0] === 7)).toBe(true);
  });

  it.each([true, false])("retains auth, quota and atomic key accounting when source selection rejects (cache hit=%s)", async (cacheHit) => {
    vi.mocked(Math.random).mockReturnValue(1 / 64);
    if (cacheHit) cacheMatch.mockResolvedValueOnce(cacheableJson({ ok: true }));
    else vi.mocked(handleStablecoins).mockResolvedValueOnce(cacheableJson({ ok: true }));
    const { response, env } = await performStablecoinsFetch();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const history = env.DB.getHistory();
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(history.some((entry) => entry.sql.includes("UPDATE api_keys SET last_used_at"))).toBe(true);
    expect(history.filter((entry) => entry.sql.includes("INSERT INTO api_key_request_stats")))
      .toEqual([expect.objectContaining({
        sql: expect.stringContaining("source_v2_request_count = source_v2_request_count + excluded.source_v2_request_count"),
        binds: [7, expect.any(Number), 1, 1],
      })]);
    expect(history.some((entry) => entry.sql.includes("api_request_source_samples") || entry.sql.includes("api_request_consumer_stats"))).toBe(false);
  });

  it("returns a maintenance response before routing or cache lookup", async () => {
    const env = makeEnv({
      MAINTENANCE_MODE: "true",
    });
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", { method: "GET" }),
      env,
      ctx,
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("300");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://pharos.watch");
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("writes cache on cacheable GET misses", async () => {
    const now = Math.floor(Date.now() / 1000);
    const env = makeEnv({
      DB: mockD1(await validKeyDbTables([
        {
          match: "cache",
          rows: [{ key: "stablecoins", value: JSON.stringify({ peggedAssets: [] }), updated_at: now }],
          first: { key: "stablecoins", value: JSON.stringify({ peggedAssets: [] }), updated_at: now },
        },
      ])),
    });
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        method: "GET",
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(200);
    expect(cacheMatch).toHaveBeenCalledTimes(1);
    expect(cachePut).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("rejects site-api requests without the shared site-proxy secret", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://site-api.pharos.watch/api/stablecoins", { method: "GET" }),
      env,
      ctx,
    );

    expect(res.status).toBe(401);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("records authenticated site-api requests as site worker-lane load", async () => {
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true }));
    const env = makeEnv({
      DB: mockD1([
        ...makeRequestAttributionTables(),
      ]),
    });
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://site-api.pharos.watch/api/stablecoins", {
        method: "GET",
        headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" },
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(200);
    const history = env.DB.getHistory();
    expect(history.some((entry) => entry.sql.includes("INSERT INTO api_request_source_samples")
      && entry.binds.slice(1).join("|") === "stablecoins|/api/stablecoins|site-api|site|not-applicable|64|1")).toBe(true);
  });

  it("denies site-api admin paths even when the site-proxy secret is valid", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://site-api.pharos.watch/api/api-keys?limit=1", {
        method: "GET",
        headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" },
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(404);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("rejects an invalid API key with 401 on any /api/* route", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        method: "GET",
        headers: { "X-API-Key": "invalid-key" },
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(401);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("hides admin endpoints on the public API host before API-key auth", async () => {
    const env = makeEnv({
      DB: mockD1(await validKeyDbTables()),
    });
    const { ctx } = makeExecutionContext();

    const listRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/api-keys", { method: "GET" }),
      env,
      ctx,
    );
    const deactivateRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/api-keys/7/deactivate", {
        method: "POST",
      }),
      env,
      ctx,
    );
    const rotateRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/api-keys/7/rotate", {
        method: "POST",
      }),
      env,
      ctx,
    );

    expect(listRes.status).toBe(404);
    expect(deactivateRes.status).toBe(404);
    expect(rotateRes.status).toBe(404);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("hides malformed admin-like public paths without probing API-key auth", async () => {
    const env = makeEnv({
      DB: mockD1(await validKeyDbTables()),
    });
    const { ctx } = makeExecutionContext();

    const badApiKeyIdRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/api-keys/0/rotate", {
        method: "POST",
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      ctx,
    );

    expect(badApiKeyIdRes.status).toBe(404);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("does not let a valid public API key reach admin routes on the public host", async () => {
    const env = makeEnv({
      DB: mockD1(await validKeyDbTables()),
    });
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/status", {
        method: "GET",
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      ctx,
    );

    expect(res.status).toBe(404);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("preserves ops-api admin auth failures for requests without Access", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://ops-api.pharos.watch/api/status", { method: "GET" }),
      env,
      ctx,
    );

    expect(res.status).toBe(401);
  }, 15_000);

  it("rejects unauthenticated public-status-history and telegram-pulse with 401", async () => {
    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const historyRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/public-status-history", { method: "GET" }),
      env,
      ctx,
    );
    const pulseRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/telegram-pulse", { method: "GET" }),
      env,
      ctx,
    );

    expect(historyRes.status).toBe(401);
    expect(pulseRes.status).toBe(401);
  });

  it("allows public-status-history and telegram-pulse on the site-api lane with the shared secret", async () => {
    cacheMatch
      .mockResolvedValueOnce(cacheableJson({ currentStatus: "healthy", transitions: [] }))
      .mockResolvedValueOnce(cacheableJson({
        activeWatchers: 10,
        coinSubscriptions: 20,
        pendingDeliveries: 0,
        updatedAt: 1771856400,
        updatedEverySeconds: 300,
        topCoins: [],
        watcherHistory: [],
      }),
      );

    const env = makeEnv();
    const { ctx } = makeExecutionContext();

    const historyRes = await worker.fetch(
      new Request("https://site-api.pharos.watch/api/public-status-history", {
        method: "GET",
        headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" },
      }),
      env,
      ctx,
    );
    const pulseRes = await worker.fetch(
      new Request("https://site-api.pharos.watch/api/telegram-pulse", {
        method: "GET",
        headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" },
      }),
      env,
      ctx,
    );

    expect(historyRes.status).toBe(200);
    expect(await historyRes.json()).toEqual({ currentStatus: "healthy", transitions: [] });
    expect(pulseRes.status).toBe(200);
    expect(await pulseRes.json()).toEqual({
      activeWatchers: 10,
      coinSubscriptions: 20,
      pendingDeliveries: 0,
      updatedAt: 1771856400,
      updatedEverySeconds: 300,
      topCoins: [],
      watcherHistory: [],
    });
  });


  type ApiKeyDependencyFailureCase = {
    name: string;
    dependency: "auth" | "rate-limit";
    keyCache: "cold" | "warm";
    failure: MockTableConfig;
    expectedStatus: number;
    expectedBody?: Record<string, unknown>;
    failureReached: boolean;
    reachesEdgeCache: boolean;
    reachesRoute: boolean;
  };

  const apiKeyDependencyFailureCases: ApiKeyDependencyFailureCase[] = [
    {
      name: "returns 503 when API key lookup storage fails",
      dependency: "auth",
      keyCache: "cold",
      failure: makeApiKeyPrefixLookupError(
        VALID_KEY_PREFIX,
        new Error("api key lookup unavailable"),
      ),
      expectedStatus: 503,
      failureReached: true,
      reachesEdgeCache: false,
      reachesRoute: false,
    },
    {
      name: "serves hot protected edge-cache reads from the verified-key cache without D1 auth or limiter writes",
      dependency: "auth",
      keyCache: "warm",
      failure: makeApiKeyPrefixLookupError(
        VALID_KEY_PREFIX,
        new Error("api key lookup unavailable"),
      ),
      expectedStatus: 200,
      expectedBody: { cached: true, warm: 2 },
      failureReached: false,
      reachesEdgeCache: true,
      reachesRoute: false,
    },
    {
      name: "serves protected cacheable reads when API key rate-limit storage fails",
      dependency: "rate-limit",
      keyCache: "cold",
      failure: {
        match: "INSERT INTO api_key_rate_limit",
        rows: [],
        throwError: new Error("api key limiter unavailable"),
      },
      expectedStatus: 200,
      expectedBody: { cached: true },
      failureReached: true,
      reachesEdgeCache: true,
      reachesRoute: false,
    },
  ];

  async function makeApiKeyDependencyDb(
    testCase: ApiKeyDependencyFailureCase,
  ): Promise<MockD1Database> {
    const tables: MockTableConfig[] = [];
    if (testCase.dependency === "rate-limit") {
      tables.push(
        makeApiKeyPrefixLookup({
          prefix: VALID_KEY_PREFIX,
          row: await validApiKeyRow(),
        }),
        testCase.failure,
        { match: "UPDATE api_keys SET last_used_at", rows: [], runMeta: { changes: 1 } },
      );
    } else {
      tables.push(testCase.failure);
    }

    tables.push(...makeRequestAttributionTables({ includeApiKey: testCase.dependency === "rate-limit" }));
    tables.push({ match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true });
    return mockD1(tables);
  }

  it.each(apiKeyDependencyFailureCases)(
    "keeps API-key dependency effects for $name",
    async (testCase) => {
      if (testCase.keyCache === "warm") {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));
        const attributionDisabled = {
          REQUEST_SOURCE_ATTRIBUTION_DISABLED: "true",
          API_KEY_REQUEST_ATTRIBUTION_DISABLED: "true",
        } as const;
        cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true, warm: 1 }));

        const warmDb = mockD1(await validKeyDbTables());
        const warm = await performStablecoinsFetch("GET", warmDb, attributionDisabled);
        expect(warm.response.status).toBe(200);
        await expect(warm.response.json()).resolves.toEqual({ cached: true, warm: 1 });
        vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS - 1);
      }

      if (testCase.reachesEdgeCache) {
        cacheMatch.mockResolvedValueOnce(cacheableJson(testCase.expectedBody));
      }

      const cacheMatchCallsBefore = cacheMatch.mock.calls.length;
      const cachePutCallsBefore = cachePut.mock.calls.length;
      const db = await makeApiKeyDependencyDb(testCase);
      const requestOverrides: TestEnvOverrides = testCase.keyCache === "warm"
        ? {
            REQUEST_SOURCE_ATTRIBUTION_DISABLED: "true",
            API_KEY_REQUEST_ATTRIBUTION_DISABLED: "true",
          }
        : {};
      const { response, env } = await performStablecoinsFetch("GET", db, requestOverrides);

      expect(response.status).toBe(testCase.expectedStatus);
      if (testCase.expectedBody) {
        await expect(response.json()).resolves.toEqual(testCase.expectedBody);
      }
      expect(cacheMatch.mock.calls.length - cacheMatchCallsBefore).toBe(testCase.reachesEdgeCache ? 1 : 0);
      expect(cachePut.mock.calls.length - cachePutCallsBefore).toBe(testCase.reachesRoute ? 1 : 0);
      if (testCase.keyCache === "warm") {
        expect(env.DB.getHistory()).toHaveLength(0);
      }
      expect(
        env.DB.getHistory().filter((entry) => entry.sql.includes(testCase.failure.match)),
      ).toHaveLength(testCase.failureReached ? 1 : 0);
    },
    15_000,
  );

  it.each([false, true])("handles warm-key edge misses with expired=%s", async (expired) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00Z"));
    const overrides = {
      REQUEST_SOURCE_ATTRIBUTION_DISABLED: "true",
      API_KEY_REQUEST_ATTRIBUTION_DISABLED: "true",
    } as const;
    cacheMatch.mockResolvedValueOnce(cacheableJson({ warm: true }));
    const warm = await performStablecoinsFetch("GET", undefined, overrides);
    expect(warm.response.status).toBe(200);
    await expect(warm.response.json()).resolves.toEqual({ warm: true });
    vi.advanceTimersByTime(expired ? API_KEY_AUTH_CACHE_TTL_MS : API_KEY_AUTH_CACHE_TTL_MS - 1);
    cacheMatch.mockClear();
    cacheMatch.mockResolvedValue(undefined);
    const db = expired
      ? mockD1([makeApiKeyPrefixLookupError(VALID_KEY_PREFIX, new Error("auth unavailable"))])
      : mockD1(await validKeyDbTables([{
          match: "cache",
          rows: [],
          first: { key: "stablecoins", value: JSON.stringify({ peggedAssets: [] }), updated_at: Math.floor(Date.now() / 1000) },
        }]));
    const { response } = await performStablecoinsFetch("GET", db, overrides);
    expect(response.status).toBe(expired ? 503 : 200);
    if (expired) {
      await expect(response.json()).resolves.toEqual({ error: "Public API temporarily unavailable" });
      expect(cacheMatch).not.toHaveBeenCalled();
      expect(cachePut).not.toHaveBeenCalled();
    } else {
      await expect(response.json()).resolves.toMatchObject({ peggedAssets: [] });
      expect(cacheMatch).toHaveBeenCalledTimes(1);
      expect(cachePut).toHaveBeenCalledTimes(1);
    }
  });

  it("rate-limits repeated cacheable reads with the isolate-local fallback when limiter storage fails", async () => {
    cacheMatch
      .mockResolvedValueOnce(cacheableJson({ cached: true, hit: 1 }))
      .mockResolvedValueOnce(cacheableJson({ cached: true, hit: 2 }));

    const row = await makeAuthenticatedApiKeyRow({
      pepper: VALID_KEY_PEPPER,
      key_prefix: VALID_KEY_PREFIX,
      secret: VALID_KEY_SECRET,
      rate_limit_per_minute: 1,
    });
    const env = makeEnv({
      DB: mockD1([
        makeApiKeyPrefixLookup({ prefix: VALID_KEY_PREFIX, row }),
        {
          match: "INSERT INTO api_key_rate_limit",
          rows: [],
          throwError: new Error("api key limiter unavailable"),
        },
        {
          match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?",
          rows: [],
          runMeta: { changes: 1 },
        },
        ...makeRequestAttributionTables({ includeApiKey: true }),
        { match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true },
      ]),
    });
    const { ctx: firstCtx, waits: firstWaits } = makeExecutionContext();
    const firstRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      firstCtx,
    );
    await Promise.all(firstWaits);

    expect(firstRes.status).toBe(200);
    await expect(firstRes.json()).resolves.toEqual({ cached: true, hit: 1 });

    const { ctx: secondCtx, waits: secondWaits } = makeExecutionContext();
    const secondRes = await worker.fetch(
      new Request("https://api.pharos.watch/api/stablecoins", {
        headers: { "X-API-Key": VALID_API_KEY },
      }),
      env,
      secondCtx,
    );
    await Promise.all(secondWaits);

    expect(secondRes.status).toBe(429);
    expect(secondRes.headers.get("X-RateLimit-Limit")).toBe("1");
    expect(secondRes.headers.get("Cache-Control")).toBe("no-store");
    await expect(secondRes.json()).resolves.toEqual({ error: "Rate limit exceeded" });
    // Only the admitted first request burns monthly quota; the throttled retry does not.
    expect(env.DB.getHistory().filter((entry) =>
      entry.sql.includes("INSERT INTO api_key_request_stats") || entry.sql.includes("INSERT INTO api_key_monthly_usage")))
      .toHaveLength(2);
  });

  it("does not require a key on exempt public routes (health)", async () => {
    const env = makeEnv();
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/health"),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).not.toBe(401);
  });

  it.each([
    ["GET", "stablecoin/usdc-usd-coin", 301],
    ["HEAD", "stablecoin/usdc-usd-coin", 301],
    ["HEAD", "v2/dossier/not-a-coin", 302],
    ["HEAD", "unknown", 404],
  ])("serves keyless %s /api/og/%s with %i", async (method, suffix, status) => {
    const env = makeEnv();
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request(`https://api.pharos.watch/api/og/${suffix}`, { method }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(status);
    expect(res.body).toBeNull();
    expect(res.headers.get("Location")).toBe(status === 404 ? null :
      "https://pharos.watch/og/v2/image-5e2cce2c03a2b73b30d7389d55ebdee8d285e9f7819767f5778f42c51cff7e25.png");
  });

  it("keeps OG GET bytes after a cold HEAD and reuses the GET entry on warm HEAD", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    const env = makeEnv({ OG_IMAGE_RATE_LIMIT: { limit } });
    const { ctx } = makeExecutionContext();
    const url = "https://api.pharos.watch/api/og/v2/dossier/usdc-circle";
    const read = (method: string, etag?: string) => worker.fetch(new Request(`${url}?ignored=1`, {
      method, headers: { "CF-Connecting-IP": "192.0.2.7", ...(etag && { "If-None-Match": etag }) },
    }), env, ctx);
    const render = vi.mocked(handleScorecardOg).mockImplementation(async () => new Response("PNG", {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=60" },
    }));
    render.mockClear();
    const cold = await read("HEAD");
    expect([cold.status, cold.headers.get("Content-Type"), cold.body]).toEqual([200, "image/png", null]);
    expect(cachePut).not.toHaveBeenCalled();
    const get = await read("GET");
    expect(await get.text()).toBe("PNG");
    expect(cachePut).toHaveBeenCalledOnce();
    const cached = cachePut.mock.calls[0][1];
    cacheMatch.mockResolvedValueOnce(cached.clone()).mockResolvedValueOnce(cached);
    const etag = get.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    const warm = await read("HEAD", etag);
    expect([warm.status, warm.body, warm.headers.get("ETag")]).toEqual([304, null, etag]);
    const replay = await read("GET");
    expect([replay.status, replay.headers.get("Content-Type"), await replay.text()]).toEqual([200, "image/png", "PNG"]);
    expect(render).toHaveBeenCalledTimes(2);
    expect(cacheMatch.mock.calls.map(([key]) => [key.method, key.url])).toEqual(Array(4).fill(["GET", url]));
    expect(cachePut).toHaveBeenCalledOnce();

    limit.mockResolvedValueOnce({ success: false });
    const throttled = await read("HEAD");
    expect([throttled.status, throttled.body, throttled.headers.get("Retry-After")]).toEqual([429, null, "60"]);
    expect(cacheMatch).toHaveBeenCalledTimes(4);
  });

  it("does not require a key on exempt feedback submissions", async () => {
    const env = makeEnv();
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/feedback", {
        method: "POST",
        body: "not-json",
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Invalid JSON body" });
  });

  it("falls through from warm fast-path auth on a paid endpoint without serving cached bodies or burning monthly usage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));
    // Warm a standard key with plan=NULL and commercial rate limit (120/min) in isolate cache.
    cacheMatch.mockResolvedValueOnce(cacheableJson({ warm: true }));
    const warm = await performStablecoinsFetch("GET");
    expect(warm.response.status).toBe(200);
    vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS - 1);

    cacheMatch.mockReset();
    cacheMatch.mockResolvedValue(cacheableJson({ secretPaidData: true }));
    endpointRequiredPlansMock.mockReturnValue(["commercial", "institutional"]);

    const deniedDb = mockD1(await validKeyDbTables());
    const { response: denied } = await performStablecoinsFetch("GET", deniedDb);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("Cache-Control")).toBe("no-store");
    expect(denied.headers.get("X-RateLimit-Limit")).toBe("120");
    await expect(denied.json()).resolves.toEqual({
      error: "This endpoint requires a commercial or institutional API key",
      reason: "plan_upgrade_required",
      requiredPlans: ["commercial", "institutional"],
      upgradeUrl: "https://pharos.watch/api/#partner-access",
    });
    // Fast path fell through before readEdgeCache(), so the cached body was never touched.
    expect(cacheMatch).not.toHaveBeenCalled();
    const deniedSql = deniedDb.getHistory().map((entry) => entry.sql);
    expect(deniedSql.some((sql) => sql.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(deniedSql.some((sql) => sql.includes("INSERT INTO api_key_request_stats"))).toBe(false);
    expect(deniedSql.some((sql) => sql.includes("INSERT INTO api_key_monthly_usage"))).toBe(false);

    // Spamming a rejected paid endpoint still trips the per-minute limiter (429 before 403).
    const throttledDb = mockD1(
      (await validKeyDbTables()).map((table) =>
        table.match === "INSERT INTO api_key_rate_limit" ? { ...table, first: { count: 121 } } : table,
      ),
    );
    const { response: throttled } = await performStablecoinsFetch("GET", throttledDb);
    expect(throttled.status).toBe(429);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("hydrates the public pickup limiter without requiring an API key", async () => {
    const { ctx, waits } = makeExecutionContext();
    const response = await worker.fetch(new Request("https://api.pharos.watch/api/key-pickup/redeem", {
      method: "POST", body: JSON.stringify({ code: "malformed" }),
    }), makeEnv(), ctx);
    await Promise.all(waits);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ reason: "pickup_invalid" });
  });

  it("does not require a key on supporter key claims", async () => {
    const env = makeEnv();
    const { ctx, waits } = makeExecutionContext();

    const res = await worker.fetch(
      new Request("https://api.pharos.watch/api/donor-key-claims", {
        method: "POST",
        body: "not-json",
      }),
      env,
      ctx,
    );
    await Promise.all(waits);

    // The public-API key gate never runs (no 401). While claims are paused the
    // handler answers 403 before the limiter and the body.
    expect(res.status).not.toBe(401);
    if (DONOR_KEY_CLAIMS_OPEN) {
      expect(res.status).toBe(400);
    } else {
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("claims are paused") });
    }
  });

});
