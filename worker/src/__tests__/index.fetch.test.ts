import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import { mockD1, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { createWorkerEnv } from "../test-helpers/__shared/worker-env";
import { makeExecutionContext } from "../test-helpers/__shared/auth";
import { makeApiKeyPrefixLookup, makeApiKeyPrefixLookupError, makeAuthenticatedApiKeyRow, makeRequestAttributionTables } from "../test-helpers/api-key-test-support";
import { API_KEY_AUTH_CACHE_TTL_MS, resetApiKeyStateForTests } from "../lib/api-key-core";
import { resetRequestAttributionStateForTests } from "../lib/request-source-attribution";
import { PHAROS_WEB_ACCEPT_MARKER } from "@shared/lib/request-source-marker";
import { DONOR_KEY_CLAIMS_OPEN } from "@shared/lib/public-api-contract";
import { observeHttpResponse, type HttpResponseObservation } from "@shared/test-utils/http-response-contract";
import { verifyAccessJwt, verifyAccessJwtClaims } from "@shared/lib/cloudflare-access-jwt";
import { handleStatus } from "../api/status";
import type * as StatusModule from "../api/status";
import { handleStablecoins } from "../api/cache-handlers";
import type * as CacheHandlersModule from "../api/cache-handlers";
import { handleScorecardOg } from "../api/og-scorecard";

const API_HOST = "https://api.pharos.watch";
const SITE_HOST = "https://site-api.pharos.watch";
const OPS_HOST = "https://ops-api.pharos.watch";
const UNAUTH_ERROR = "Unauthorized: valid X-API-Key required. Safety grades are free at /api/safety-grades; see https://pharos.watch/api/ for supporter and partner keys.";
const ATTR_DISABLED = { REQUEST_SOURCE_ATTRIBUTION_DISABLED: "true", API_KEY_REQUEST_ATTRIBUTION_DISABLED: "true" } as const;

const { endpointRequiredPlansMock } = vi.hoisted(() => ({ endpointRequiredPlansMock: vi.fn() }));
vi.mock("@shared/lib/api-endpoints", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/lib/api-endpoints")>();
  endpointRequiredPlansMock.mockImplementation(actual.getEndpointRequiredKeyPlans);
  return { ...actual, getEndpointRequiredKeyPlans: endpointRequiredPlansMock };
});
vi.mock("@shared/lib/cloudflare-access-jwt", () => ({ verifyAccessJwt: vi.fn(async () => false), verifyAccessJwtClaims: vi.fn(async () => null) }));
vi.mock("../api/status", async (importOriginal) => { const o = await importOriginal<typeof StatusModule>(); return { ...o, handleStatus: vi.fn(o.handleStatus) }; });
vi.mock("../api/cache-handlers", async (importOriginal) => { const o = await importOriginal<typeof CacheHandlersModule>(); return { ...o, handleStablecoins: vi.fn(o.handleStablecoins) }; });
vi.mock("../api/og-scorecard", () => ({ handleScorecardOg: vi.fn() }));

const VALID_KEY_PEPPER = "test-pepper";
const VALID_KEY_PREFIX = "0123456789abcdef";
const VALID_KEY_SECRET = "abcdefghijklmnopqrstuvwxyzABCDEF";
const VALID_API_KEY = `ph_live_${VALID_KEY_PREFIX}_${VALID_KEY_SECRET}`;

const validApiKeyRow = () => makeAuthenticatedApiKeyRow({
  pepper: VALID_KEY_PEPPER, key_prefix: VALID_KEY_PREFIX, secret: VALID_KEY_SECRET,
  name: "Test", owner_email: null, tier: "standard", traffic_class: "external", rate_limit_per_minute: 120,
  is_active: 1, expires_at: null, created_at: 1, updated_at: 1, last_used_at: null, last_used_route: null,
});

const cacheableJson = (body: unknown): Response =>
  Response.json(body, { headers: { "Cache-Control": "public, max-age=60", Date: new Date().toUTCString() } });

async function validKeyDbTables(extra: MockTableConfig[] = []): Promise<MockTableConfig[]> {
  return [
    makeApiKeyPrefixLookup({ prefix: VALID_KEY_PREFIX, row: await validApiKeyRow() }),
    { match: "INSERT INTO api_key_rate_limit", rows: [], first: { count: 1 } },
    { match: "UPDATE api_keys SET last_used_at", rows: [], runMeta: { changes: 1 } },
    { match: "DELETE FROM api_key_rate_limit", rows: [], runMeta: { changes: 0 } },
    ...makeRequestAttributionTables({ includeApiKey: true }),
    { match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true },
    ...extra,
  ];
}

type TestEnvOverrides = Omit<NonNullable<Parameters<typeof createWorkerEnv>[0]>, "DB"> & { DB?: MockD1Database };
type TestEnv = Omit<ReturnType<typeof createWorkerEnv>, "DB"> & { DB: MockD1Database };

function makeEnv(overrides: TestEnvOverrides = {}): TestEnv {
  const db = overrides.DB ?? mockD1();
  const env = createWorkerEnv({ SITE_API_SHARED_SECRET: "site-secret", API_KEY_HASH_PEPPER: VALID_KEY_PEPPER, ...overrides, DB: db });
  return { ...env, DB: db };
}

async function callWorker(url: string, init?: RequestInit, env: TestEnv = makeEnv()) {
  const { ctx, waits } = makeExecutionContext();
  const response = await worker.fetch(new Request(url, init), env as never, ctx);
  await Promise.all(waits);
  return { response, env };
}

describe("worker.fetch", () => {
  const cacheMatch = vi.fn();
  const cachePut = vi.fn<Cache["put"]>(async () => undefined);

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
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
    vi.stubGlobal("caches", { default: { match: cacheMatch, put: cachePut } });
  });

  async function performStablecoinsFetch(method = "GET", database?: MockD1Database, overrides: TestEnvOverrides = {}) {
    return callWorker(`${API_HOST}/api/stablecoins`, { method, headers: { "X-API-Key": VALID_API_KEY } }, makeEnv({ ...overrides, DB: database ?? mockD1(await validKeyDbTables()) }));
  }
  const fetchStablecoinsWithApiKey = async (method = "GET", database?: MockD1Database) => (await performStablecoinsFetch(method, database)).response;

  const CORS = "https://pharos.watch";
  const workerResponseContractCases: Array<{ name: string; run: () => Promise<Response>; expected: HttpResponseObservation }> = [
    {
      name: "fresh cacheable read",
      run: async () => { cacheMatch.mockResolvedValueOnce(cacheableJson({ z: "last", a: "first" })); return fetchStablecoinsWithApiKey(); },
      expected: { status: 200, headers: { "access-control-allow-origin": CORS, "cache-control": "public, max-age=60", "content-type": "application/json" }, bodyKind: "json", canonicalBody: { a: "first", z: "last" } },
    },
    {
      name: "degraded no-store response",
      run: async () => {
        vi.mocked(handleStablecoins).mockResolvedValueOnce(new Response(JSON.stringify({ degraded: true }), {
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json", Warning: '110 - "Response is stale"', ETag: 'W/"degraded-generation"', "Last-Modified": "Sun, 18 Oct 2026 00:00:00 GMT" },
        }));
        const res = await fetchStablecoinsWithApiKey();
        expect(res.headers.has("ETag")).toBe(false);
        expect(res.headers.has("Last-Modified")).toBe(false);
        expect(cachePut).not.toHaveBeenCalled();
        return res;
      },
      expected: { status: 200, headers: { "access-control-allow-origin": CORS, "cache-control": "no-store", "content-type": "application/json", warning: '110 - "Response is stale"' }, bodyKind: "json", canonicalBody: { degraded: true } },
    },
    {
      name: "malformed dynamic path validation",
      run: async () => (await callWorker(`${API_HOST}/api/og/v2/scorecard/%E0%A4%A`)).response,
      expected: { status: 400, headers: { "access-control-allow-origin": CORS, "content-type": "text/plain" }, bodyKind: "text", canonicalBody: "Malformed URI" },
    },
    {
      name: "missing API key authentication",
      run: async () => (await callWorker(`${API_HOST}/api/stablecoins`)).response,
      expected: { status: 401, headers: { "access-control-allow-origin": CORS, "cache-control": "no-store", "content-type": "application/json" }, bodyKind: "json", canonicalBody: { error: UNAUTH_ERROR } },
    },
    {
      name: "malformed API key authentication",
      run: async () => (await callWorker(`${API_HOST}/api/peg-summary`, { headers: { "X-API-Key": "not-a-valid-key-format" } })).response,
      expected: { status: 401, headers: { "access-control-allow-origin": CORS, "cache-control": "no-store", "content-type": "application/json" }, bodyKind: "json", canonicalBody: { error: UNAUTH_ERROR } },
    },
    {
      name: "read-only method enforcement",
      run: () => fetchStablecoinsWithApiKey("POST"),
      expected: { status: 405, headers: { "access-control-allow-origin": CORS, allow: "GET", "content-type": "application/json" }, bodyKind: "json", canonicalBody: { error: "Method not allowed" } },
    },
    {
      name: "API key dependency outage",
      run: () => fetchStablecoinsWithApiKey("GET", mockD1([makeApiKeyPrefixLookupError(VALID_KEY_PREFIX, new Error("api key lookup unavailable")), ...makeRequestAttributionTables()])),
      expected: { status: 503, headers: { "access-control-allow-origin": CORS, "cache-control": "no-store", "content-type": "application/json", "retry-after": "60" }, bodyKind: "json", canonicalBody: { error: "Public API temporarily unavailable" } },
    },
  ];

  it.each(workerResponseContractCases)("keeps the response contract for $name", async ({ run, expected }) => {
    expect(await observeHttpResponse(await run(), ["Access-Control-Allow-Origin", "Allow", "Cache-Control", "Content-Type", "Retry-After", "Warning"])).toEqual(expected);
  }, 15_000);

  it("returns 204 for CORS preflight", async () => {
    const { response: res } = await callWorker(`${API_HOST}/api/stablecoins`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(CORS);
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("X-API-Key");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("X-Pharos-Admin");
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("echoes an allowed operator origin from the CORS allowlist", async () => {
    const { response: res } = await callWorker(`${API_HOST}/api/stablecoins`, { method: "OPTIONS", headers: { Origin: "https://ops.pharos.watch" } }, makeEnv({ CORS_ORIGIN: "https://pharos.watch,https://ops.pharos.watch" }));
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://ops.pharos.watch");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("hides mutating admin endpoints on the public API host", async () => {
    const { response: res, env } = await callWorker(`${API_HOST}/api/remediate-blacklist-amount-gaps`, { method: "GET", headers: { "X-API-Key": VALID_API_KEY } }, makeEnv({ DB: mockD1(await validKeyDbTables()) }));
    expect(res.status).toBe(404);
    expect(res.headers.get("Allow")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(CORS);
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
    expect(history.some((e) => e.sql.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(history.some((e) => e.sql.includes("INSERT INTO api_key_request_stats") && e.binds[0] === 7)).toBe(true);
    expect(history.some((e) => e.sql.includes("public_api_rate_limit"))).toBe(false);
  });

  it("treats a legacy cached response without Date as an ordinary origin miss, not a 500 or renewed cache hit", async () => {
    const legacy = cacheableJson({ source: "legacy-cache" });
    legacy.headers.delete("Date");
    cacheMatch.mockResolvedValueOnce(legacy);
    vi.mocked(handleStablecoins).mockClear().mockResolvedValueOnce(cacheableJson({ source: "origin" }));
    const { response } = await performStablecoinsFetch();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: "origin" });
    expect(handleStablecoins).toHaveBeenCalledOnce();
    expect(cachePut).toHaveBeenCalledOnce();
  });

  it("skips edge cache for cache-bypass endpoints", async () => {
    vi.mocked(verifyAccessJwtClaims).mockResolvedValueOnce({ email: "operator@pharos.watch", commonName: null, sub: null });
    vi.mocked(handleStatus).mockResolvedValueOnce(Response.json({ status: "healthy", source: "handler" }));
    const { response: res } = await callWorker(
      `${OPS_HOST}/api/status`,
      { method: "GET", headers: { "Cf-Access-Jwt-Assertion": "verified-operator-token" } },
      makeEnv({ CF_ACCESS_OPS_API_AUD: "ops-aud", CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "healthy", source: "handler" });
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("records keyed /api/* traffic under the public-api lane with the key's consumer class", async () => {
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true }));
    const { response: res, env } = await callWorker(`${API_HOST}/api/stablecoins`, {
      method: "GET",
      headers: { "X-API-Key": VALID_API_KEY, Origin: CORS, Accept: `application/json, ${PHAROS_WEB_ACCEPT_MARKER}`, "Sec-Fetch-Site": "same-site" },
    }, makeEnv({ DB: mockD1(await validKeyDbTables()) }));
    expect(res.status).toBe(200);
    const history = env.DB.getHistory();
    expect(history.some((e) => e.sql.includes("INSERT INTO api_request_source_samples") && e.binds.slice(1).join("|") === "stablecoins|/api/stablecoins|public-api|external|keyed|64|1")).toBe(true);
    expect(history.some((e) => e.sql.includes("api_request_consumer_stats"))).toBe(false);
    expect(history.some((e) => e.sql.includes("INSERT INTO api_key_request_stats") && e.binds[0] === 7)).toBe(true);
  });

  it.each([true, false])("retains auth, quota and atomic key accounting when source selection rejects (cache hit=%s)", async (cacheHit) => {
    vi.mocked(Math.random).mockReturnValue(1 / 64);
    if (cacheHit) cacheMatch.mockResolvedValueOnce(cacheableJson({ ok: true }));
    else vi.mocked(handleStablecoins).mockResolvedValueOnce(cacheableJson({ ok: true }));
    const { response, env } = await performStablecoinsFetch();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const history = env.DB.getHistory();
    expect(history.some((e) => e.sql.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(history.some((e) => e.sql.includes("UPDATE api_keys SET last_used_at"))).toBe(true);
    expect(history.filter((e) => e.sql.includes("INSERT INTO api_key_request_stats"))).toEqual([expect.objectContaining({
      sql: expect.stringContaining("source_v2_request_count = source_v2_request_count + excluded.source_v2_request_count"),
      binds: [7, expect.any(Number), 1, 1],
    })]);
    expect(history.some((e) => e.sql.includes("api_request_source_samples") || e.sql.includes("api_request_consumer_stats"))).toBe(false);
  });

  it("returns a maintenance response before routing or cache lookup", async () => {
    const { response: res } = await callWorker(`${API_HOST}/api/stablecoins`, { method: "GET" }, makeEnv({ MAINTENANCE_MODE: "true" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("300");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(CORS);
    expect(cacheMatch).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("writes cache on cacheable GET misses", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cacheRow = { key: "stablecoins", value: JSON.stringify({ peggedAssets: [] }), updated_at: now };
    const { response: res } = await performStablecoinsFetch("GET", mockD1(await validKeyDbTables([{ match: "cache", rows: [cacheRow], first: cacheRow }])));
    expect(res.status).toBe(200);
    expect(cacheMatch).toHaveBeenCalledTimes(1);
    expect(cachePut).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("rejects site-api requests without the shared site-proxy secret", async () => {
    const { response: res } = await callWorker(`${SITE_HOST}/api/stablecoins`, { method: "GET" });
    expect(res.status).toBe(401);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("records authenticated site-api requests as site worker-lane load", async () => {
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true }));
    const { response: res, env } = await callWorker(`${SITE_HOST}/api/stablecoins`, { method: "GET", headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" } }, makeEnv({ DB: mockD1([...makeRequestAttributionTables()]) }));
    expect(res.status).toBe(200);
    expect(env.DB.getHistory().some((e) => e.sql.includes("INSERT INTO api_request_source_samples") && e.binds.slice(1).join("|") === "stablecoins|/api/stablecoins|site-api|site|not-applicable|64|1")).toBe(true);
  });

  it("denies site-api admin paths even when the site-proxy secret is valid", async () => {
    const { response: res } = await callWorker(`${SITE_HOST}/api/api-keys?limit=1`, { method: "GET", headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" } });
    expect(res.status).toBe(404);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("rejects an invalid API key with 401 on any /api/* route", async () => {
    const { response: res } = await callWorker(`${API_HOST}/api/stablecoins`, { method: "GET", headers: { "X-API-Key": "invalid-key" } });
    expect(res.status).toBe(401);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("hides admin endpoints on the public API host before API-key auth", async () => {
    const env = makeEnv({ DB: mockD1(await validKeyDbTables()) });
    const statuses = await Promise.all([
      callWorker(`${API_HOST}/api/api-keys`, { method: "GET" }, env),
      callWorker(`${API_HOST}/api/api-keys/7/deactivate`, { method: "POST" }, env),
      callWorker(`${API_HOST}/api/api-keys/7/rotate`, { method: "POST" }, env),
    ]);
    expect(statuses.map((r) => r.response.status)).toEqual([404, 404, 404]);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("hides malformed admin-like public paths without probing API-key auth", async () => {
    const { response: res, env } = await callWorker(`${API_HOST}/api/api-keys/0/rotate`, { method: "POST", headers: { "X-API-Key": VALID_API_KEY } }, makeEnv({ DB: mockD1(await validKeyDbTables()) }));
    expect(res.status).toBe(404);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("does not let a valid public API key reach admin routes on the public host", async () => {
    const { response: res, env } = await callWorker(`${API_HOST}/api/status`, { method: "GET", headers: { "X-API-Key": VALID_API_KEY } }, makeEnv({ DB: mockD1(await validKeyDbTables()) }));
    expect(res.status).toBe(404);
    expect(env.DB.getHistory()).toEqual([]);
  });

  it("preserves ops-api admin auth failures for requests without Access", async () => {
    expect((await callWorker(`${OPS_HOST}/api/status`, { method: "GET" })).response.status).toBe(401);
  }, 15_000);

  it("rejects unauthenticated public-status-history and telegram-pulse with 401", async () => {
    expect((await callWorker(`${API_HOST}/api/public-status-history`, { method: "GET" })).response.status).toBe(401);
    expect((await callWorker(`${API_HOST}/api/telegram-pulse`, { method: "GET" })).response.status).toBe(401);
  });

  it("allows public-status-history and telegram-pulse on the site-api lane with the shared secret", async () => {
    const pulseBody = { activeWatchers: 10, coinSubscriptions: 20, pendingDeliveries: 0, updatedAt: 1771856400, updatedEverySeconds: 300, topCoins: [], watcherHistory: [] };
    cacheMatch.mockResolvedValueOnce(cacheableJson({ currentStatus: "healthy", transitions: [] })).mockResolvedValueOnce(cacheableJson(pulseBody));
    const init = { method: "GET", headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" } };
    const { response: historyRes } = await callWorker(`${SITE_HOST}/api/public-status-history`, init);
    const { response: pulseRes } = await callWorker(`${SITE_HOST}/api/telegram-pulse`, init);
    expect(historyRes.status).toBe(200);
    expect(await historyRes.json()).toEqual({ currentStatus: "healthy", transitions: [] });
    expect(pulseRes.status).toBe(200);
    expect(await pulseRes.json()).toEqual(pulseBody);
  });

  type ApiKeyDependencyFailureCase = {
    name: string; dependency: "auth" | "rate-limit"; keyCache: "cold" | "warm"; failure: MockTableConfig;
    expectedStatus: number; expectedBody?: Record<string, unknown>; failureReached: boolean; reachesEdgeCache: boolean; reachesRoute: boolean;
  };

  const apiKeyDependencyFailureCases: ApiKeyDependencyFailureCase[] = [
    { name: "returns 503 when API key lookup storage fails", dependency: "auth", keyCache: "cold", failure: makeApiKeyPrefixLookupError(VALID_KEY_PREFIX, new Error("api key lookup unavailable")), expectedStatus: 503, failureReached: true, reachesEdgeCache: false, reachesRoute: false },
    { name: "serves hot protected edge-cache reads from the verified-key cache without D1 auth or limiter writes", dependency: "auth", keyCache: "warm", failure: makeApiKeyPrefixLookupError(VALID_KEY_PREFIX, new Error("api key lookup unavailable")), expectedStatus: 200, expectedBody: { cached: true, warm: 2 }, failureReached: false, reachesEdgeCache: true, reachesRoute: false },
    { name: "serves protected cacheable reads when API key rate-limit storage fails", dependency: "rate-limit", keyCache: "cold", failure: { match: "INSERT INTO api_key_rate_limit", rows: [], throwError: new Error("api key limiter unavailable") }, expectedStatus: 200, expectedBody: { cached: true }, failureReached: true, reachesEdgeCache: true, reachesRoute: false },
  ];

  async function makeApiKeyDependencyDb(tc: ApiKeyDependencyFailureCase): Promise<MockD1Database> {
    const tables: MockTableConfig[] = tc.dependency === "rate-limit"
      ? [makeApiKeyPrefixLookup({ prefix: VALID_KEY_PREFIX, row: await validApiKeyRow() }), tc.failure, { match: "UPDATE api_keys SET last_used_at", rows: [], runMeta: { changes: 1 } }]
      : [tc.failure];
    tables.push(...makeRequestAttributionTables({ includeApiKey: tc.dependency === "rate-limit" }));
    tables.push({ match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true });
    return mockD1(tables);
  }

  it.each(apiKeyDependencyFailureCases)("keeps API-key dependency effects for $name", async (tc) => {
    if (tc.keyCache === "warm") {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));
      cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true, warm: 1 }));
      const warm = await performStablecoinsFetch("GET", mockD1(await validKeyDbTables()), ATTR_DISABLED);
      expect(warm.response.status).toBe(200);
      await expect(warm.response.json()).resolves.toEqual({ cached: true, warm: 1 });
      vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS - 1);
    }
    if (tc.reachesEdgeCache) cacheMatch.mockResolvedValueOnce(cacheableJson(tc.expectedBody));
    const [matchesBefore, putsBefore] = [cacheMatch.mock.calls.length, cachePut.mock.calls.length];
    const { response, env } = await performStablecoinsFetch("GET", await makeApiKeyDependencyDb(tc), tc.keyCache === "warm" ? ATTR_DISABLED : {});
    expect(response.status).toBe(tc.expectedStatus);
    if (tc.expectedBody) await expect(response.json()).resolves.toEqual(tc.expectedBody);
    expect(cacheMatch.mock.calls.length - matchesBefore).toBe(tc.reachesEdgeCache ? 1 : 0);
    expect(cachePut.mock.calls.length - putsBefore).toBe(tc.reachesRoute ? 1 : 0);
    if (tc.keyCache === "warm") expect(env.DB.getHistory()).toHaveLength(0);
    expect(env.DB.getHistory().filter((e) => e.sql.includes(tc.failure.match))).toHaveLength(tc.failureReached ? 1 : 0);
  }, 15_000);

  it.each([false, true])("handles warm-key edge misses with expired=%s", async (expired) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T10:00:00Z"));
    cacheMatch.mockResolvedValueOnce(cacheableJson({ warm: true }));
    const warm = await performStablecoinsFetch("GET", undefined, ATTR_DISABLED);
    expect(warm.response.status).toBe(200);
    await expect(warm.response.json()).resolves.toEqual({ warm: true });
    vi.advanceTimersByTime(expired ? API_KEY_AUTH_CACHE_TTL_MS : API_KEY_AUTH_CACHE_TTL_MS - 1);
    cacheMatch.mockClear().mockResolvedValue(undefined);
    const db = expired
      ? mockD1([makeApiKeyPrefixLookupError(VALID_KEY_PREFIX, new Error("auth unavailable"))])
      : mockD1(await validKeyDbTables([{ match: "cache", rows: [], first: { key: "stablecoins", value: JSON.stringify({ peggedAssets: [] }), updated_at: Math.floor(Date.now() / 1000) } }]));
    const { response } = await performStablecoinsFetch("GET", db, ATTR_DISABLED);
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
    cacheMatch.mockResolvedValueOnce(cacheableJson({ cached: true, hit: 1 })).mockResolvedValueOnce(cacheableJson({ cached: true, hit: 2 }));
    const row = await makeAuthenticatedApiKeyRow({ pepper: VALID_KEY_PEPPER, key_prefix: VALID_KEY_PREFIX, secret: VALID_KEY_SECRET, rate_limit_per_minute: 1 });
    const env = makeEnv({
      DB: mockD1([
        makeApiKeyPrefixLookup({ prefix: VALID_KEY_PREFIX, row }),
        { match: "INSERT INTO api_key_rate_limit", rows: [], throwError: new Error("api key limiter unavailable") },
        { match: "UPDATE api_keys SET last_used_at = ?, last_used_route = ? WHERE id = ?", rows: [], runMeta: { changes: 1 } },
        ...makeRequestAttributionTables({ includeApiKey: true }),
        { match: "INSERT INTO api_key_monthly_usage", rows: [], runMeta: { changes: 1 }, allowUnused: true },
      ]),
    });
    const init = { headers: { "X-API-Key": VALID_API_KEY } };
    const { response: firstRes } = await callWorker(`${API_HOST}/api/stablecoins`, init, env);
    expect(firstRes.status).toBe(200);
    await expect(firstRes.json()).resolves.toEqual({ cached: true, hit: 1 });
    const { response: secondRes } = await callWorker(`${API_HOST}/api/stablecoins`, init, env);
    expect(secondRes.status).toBe(429);
    expect(secondRes.headers.get("X-RateLimit-Limit")).toBe("1");
    expect(secondRes.headers.get("Cache-Control")).toBe("no-store");
    await expect(secondRes.json()).resolves.toEqual({ error: "Rate limit exceeded" });
    expect(env.DB.getHistory().filter((e) => e.sql.includes("INSERT INTO api_key_request_stats") || e.sql.includes("INSERT INTO api_key_monthly_usage"))).toHaveLength(2);
  });

  it("does not require a key on exempt public routes (health)", async () => {
    expect((await callWorker(`${API_HOST}/api/health`)).response.status).not.toBe(401);
  });

  it.each([
    ["GET", "stablecoin/usdc-usd-coin", 301],
    ["HEAD", "stablecoin/usdc-usd-coin", 301],
    ["HEAD", "v2/dossier/not-a-coin", 302],
    ["HEAD", "unknown", 404],
  ])("serves keyless %s /api/og/%s with %i", async (method, suffix, status) => {
    const { response: res } = await callWorker(`${API_HOST}/api/og/${suffix}`, { method });
    expect(res.status).toBe(status);
    expect(res.body).toBeNull();
    expect(res.headers.get("Location")).toBe(status === 404 ? null : "https://pharos.watch/og/v2/image-5e2cce2c03a2b73b30d7389d55ebdee8d285e9f7819767f5778f42c51cff7e25.png");
  });

  it("keeps OG GET bytes after a cold HEAD and reuses the GET entry on warm HEAD", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    const env = makeEnv({ OG_IMAGE_RATE_LIMIT: { limit } });
    const { ctx } = makeExecutionContext();
    const url = `${API_HOST}/api/og/v2/dossier/usdc-circle`;
    const read = (method: string, etag?: string) => worker.fetch(new Request(`${url}?ignored=1`, {
      method, headers: { "CF-Connecting-IP": "192.0.2.7", ...(etag && { "If-None-Match": etag }) },
    }), env, ctx);
    const render = vi.mocked(handleScorecardOg).mockImplementation(async () => new Response("PNG", {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=60" },
    })).mockClear();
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
    const { response: res } = await callWorker(`${API_HOST}/api/feedback`, { method: "POST", body: "not-json" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Invalid JSON body" });
  });

  it("falls through from warm fast-path auth on a paid endpoint without serving cached bodies or burning monthly usage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-11T10:00:00.000Z"));
    cacheMatch.mockResolvedValueOnce(cacheableJson({ warm: true }));
    expect((await performStablecoinsFetch("GET")).response.status).toBe(200);
    vi.advanceTimersByTime(API_KEY_AUTH_CACHE_TTL_MS - 1);

    cacheMatch.mockReset().mockResolvedValue(cacheableJson({ secretPaidData: true }));
    endpointRequiredPlansMock.mockReturnValue(["commercial", "institutional"]);

    const deniedDb = mockD1(await validKeyDbTables());
    const { response: denied } = await performStablecoinsFetch("GET", deniedDb);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("Cache-Control")).toBe("no-store");
    expect(denied.headers.get("X-RateLimit-Limit")).toBe("120");
    await expect(denied.json()).resolves.toEqual({
      error: "This endpoint requires a commercial or institutional API key",
      reason: "plan_upgrade_required", requiredPlans: ["commercial", "institutional"], upgradeUrl: "https://pharos.watch/api/#partner-access",
    });
    expect(cacheMatch).not.toHaveBeenCalled();
    const deniedSql = deniedDb.getHistory().map((e) => e.sql);
    expect(deniedSql.some((s) => s.includes("INSERT INTO api_key_rate_limit"))).toBe(true);
    expect(deniedSql.some((s) => s.includes("INSERT INTO api_key_request_stats"))).toBe(false);
    expect(deniedSql.some((s) => s.includes("INSERT INTO api_key_monthly_usage"))).toBe(false);

    const throttledDb = mockD1((await validKeyDbTables()).map((t) => (t.match === "INSERT INTO api_key_rate_limit" ? { ...t, first: { count: 121 } } : t)));
    expect((await performStablecoinsFetch("GET", throttledDb)).response.status).toBe(429);
    expect(cacheMatch).not.toHaveBeenCalled();
  });

  it("hydrates the public pickup limiter without requiring an API key", async () => {
    const { response } = await callWorker(`${API_HOST}/api/key-pickup/redeem`, { method: "POST", body: JSON.stringify({ code: "malformed" }) });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ reason: "pickup_invalid" });
  });

  it("does not require a key on supporter key claims", async () => {
    const { response: res } = await callWorker(`${API_HOST}/api/donor-key-claims`, { method: "POST", body: "not-json" });
    expect(res.status).not.toBe(401);
    if (DONOR_KEY_CLAIMS_OPEN) expect(res.status).toBe(400);
    else {
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("claims are paused") });
    }
  });
});
