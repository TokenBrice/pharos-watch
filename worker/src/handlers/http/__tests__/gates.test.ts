import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { verifyAccessJwt, apiKeyMocks, endpointRequiredPlansMock } = vi.hoisted(() => ({
  verifyAccessJwt: vi.fn(),
  endpointRequiredPlansMock: vi.fn(),
  apiKeyMocks: {
    authenticateApiKey: vi.fn(), authenticateApiKeyFromFreshCache: vi.fn(), checkApiKeyRateLimit: vi.fn(),
    checkApiKeyMonthlyRequestQuota: vi.fn(), checkCachedApiKeyMonthlyRequestQuota: vi.fn(),
    checkIsolateLocalApiKeyRateLimit: vi.fn(), isApiKeyRateLimitDependencyCircuitOpen: vi.fn(),
    recordApiKeyRateLimitDependencyFailure: vi.fn(), recordApiKeyRateLimitDependencySuccess: vi.fn(),
    recordApiKeyUsage: vi.fn(), resolveIsolateFallbackApiKeyRateLimit: vi.fn(), getCachedApiKeyByPrefix: vi.fn(),
  },
}));

vi.mock("@shared/lib/api-endpoints/validation", async (o) => {
  const actual = await o<typeof import("@shared/lib/api-endpoints/validation")>();
  endpointRequiredPlansMock.mockImplementation(actual.getEndpointRequiredKeyPlans);
  return { ...actual, getEndpointRequiredKeyPlans: endpointRequiredPlansMock };
});
vi.mock("@shared/lib/cloudflare-access-jwt", async (o) => ({ ...await o<typeof import("@shared/lib/cloudflare-access-jwt")>(), verifyAccessJwt }));
vi.mock("../../../lib/api-key-auth", async (o) => ({
  ...await o<typeof import("../../../lib/api-key-auth")>(),
  authenticateApiKey: apiKeyMocks.authenticateApiKey, authenticateApiKeyFromFreshCache: apiKeyMocks.authenticateApiKeyFromFreshCache,
}));
vi.mock("../../../lib/api-key-core", async (o) => ({
  ...await o<typeof import("../../../lib/api-key-core")>(),
  getCachedApiKeyByPrefix: apiKeyMocks.getCachedApiKeyByPrefix,
  isApiKeyRateLimitDependencyCircuitOpen: apiKeyMocks.isApiKeyRateLimitDependencyCircuitOpen,
  recordApiKeyRateLimitDependencyFailure: apiKeyMocks.recordApiKeyRateLimitDependencyFailure,
  recordApiKeyRateLimitDependencySuccess: apiKeyMocks.recordApiKeyRateLimitDependencySuccess,
}));
vi.mock("../../../lib/api-key-rate-limit", () => ({
  checkApiKeyRateLimit: apiKeyMocks.checkApiKeyRateLimit,
  checkApiKeyMonthlyRequestQuota: apiKeyMocks.checkApiKeyMonthlyRequestQuota,
  checkCachedApiKeyMonthlyRequestQuota: apiKeyMocks.checkCachedApiKeyMonthlyRequestQuota,
  checkIsolateLocalApiKeyRateLimit: apiKeyMocks.checkIsolateLocalApiKeyRateLimit,
  recordApiKeyUsage: apiKeyMocks.recordApiKeyUsage,
  resolveIsolateFallbackApiKeyRateLimit: apiKeyMocks.resolveIsolateFallbackApiKeyRateLimit,
}));

import { checkCachedPublicApiReadFastRateLimit, evaluateAccessGate, evaluateCachedPublicApiReadFastGate, handleMaintenanceMode } from "../gates";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { jsonResponse } from "../../../lib/api-response";
import { makeApiKeyPrefixLookup, makeAuthenticatedApiKeyRow } from "../../../test-helpers/api-key-test-support";
import { clearApiKeyCache, lookupApiKeyByPrefix, resetApiKeyStateForTests } from "../../../lib/api-key-core";
import { createWorkerEnv } from "../../../test-helpers/__shared/worker-env";
import { mintSiteSessionToken, readSiteSessionCookie, SITE_SESSION_COOKIE_NAME, SITE_SESSION_HEADER } from "@shared/lib/site-session-token";
import { onRequest as issueSession, resetSiteSessionRateLimitStateForTests } from "../../../../../functions/_site-data/session";
import { onRequest as proxySiteData } from "../../../../../functions/_site-data/[[path]]";
import { siteSessionCookie } from "../../../../../scripts/lib/site-session";
import { hashClientIp } from "@shared/lib/client-ip-hash";
import { recomputeVerifiedSelectorSnapshot } from "../../../../../functions/lib/selector-canonical-snapshot";

async function useRealApiKeyAuth() {
  apiKeyMocks.authenticateApiKey.mockImplementation((await vi.importActual<typeof import("../../../lib/api-key-auth")>("../../../lib/api-key-auth")).authenticateApiKey);
  apiKeyMocks.getCachedApiKeyByPrefix.mockImplementation((await vi.importActual<typeof import("../../../lib/api-key-core")>("../../../lib/api-key-core")).getCachedApiKeyByPrefix);
}

const validKey = { id: 7, keyPrefix: "pharos_test", name: "Test key", tier: "standard", plan: null, trafficClass: "external", rateLimitPerMinute: 60 };
const parseWarnEvents = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
const makeEnv = () => createWorkerEnv({ SITE_API_SHARED_SECRET: "site-secret", SITE_SESSION_SIGNING_KEY: "session-key", CF_ACCESS_OPS_API_AUD: "ops-aud", CF_ACCESS_TEAM_DOMAIN: "pharos-watch" });
const validApiKeyRequest = (method = "GET") => new Request("https://api.pharos.watch/api/stablecoins", { method, headers: { "X-API-Key": "pharos_test_valid" } });
const evaluateWithApiKeyDb = (req: Request) => evaluateAccessGate(req, new URL(req.url), { ...makeEnv(), DB: {} as D1Database, API_KEY_HASH_PEPPER: "pepper" } as never);
const gate = (req: Request, env = makeEnv()) => evaluateAccessGate(req, new URL(req.url), env);
const keyedRequest = (apiKey: string) => new Request("https://api.pharos.watch/api/stablecoins", { headers: { "X-API-Key": apiKey } });

describe("evaluateAccessGate", () => {
  beforeEach(() => {
    resetApiKeyStateForTests();
    endpointRequiredPlansMock.mockReturnValue(null);
    apiKeyMocks.isApiKeyRateLimitDependencyCircuitOpen.mockReturnValue(false);
    apiKeyMocks.recordApiKeyRateLimitDependencyFailure.mockReturnValue({ consecutiveFailures: 1, openUntilMs: 0, opened: false });
    apiKeyMocks.resolveIsolateFallbackApiKeyRateLimit.mockImplementation((l: number) => Math.max(l, 1));
    apiKeyMocks.checkApiKeyMonthlyRequestQuota.mockResolvedValue(null);
    apiKeyMocks.checkCachedApiKeyMonthlyRequestQuota.mockReturnValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetApiKeyStateForTests();
    verifyAccessJwt.mockReset();
    for (const m of Object.values(apiKeyMocks)) m.mockReset();
  });

  describe("site sessions", () => {
    let clock = 1_800_000;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(clock += 120_000);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());
    const requestFor = (token?: string, host = "site-api.pharos.watch", path = "/api/stablecoins") => new Request(`https://${host}${path}`, {
      headers: { "X-Pharos-Site-Proxy-Secret": "site-secret", "X-Pharos-Client-IP": "2001:db8:1:2::abcd", "CF-Connecting-IP": "192.0.2.1", ...(token ? { [SITE_SESSION_HEADER]: token } : {}) },
    });
    const mint = (input: Partial<Parameters<typeof mintSiteSessionToken>[0]> = {}) =>
      mintSiteSessionToken({ key: "session-key", kind: "browser", sid: "test-session", nowSec: Date.now() / 1000, ...input });
    const sessionEnv = (mode: string | undefined) => ({
      ...makeEnv(), SITE_SESSION_ENFORCEMENT: mode,
      SITE_SESSION_RATE_LIMIT: { limit: vi.fn().mockResolvedValue({ success: true }) },
      SITE_SOURCE_RATE_LIMIT: { limit: vi.fn().mockResolvedValue({ success: true }) },
    });

    it("admits real Pages-issued browser and script automation cookies through the proxy in enforce", async () => {
      const env = sessionEnv("enforce");
      const pagesEnv = { SITE_SESSION_SIGNING_KEY: "session-key", TURNSTILE_SECRET_KEY: "turnstile-key", SITE_API_ORIGIN: "https://site-api.pharos.watch", SITE_API_SHARED_SECRET: "site-secret" };
      resetSiteSessionRateLimitStateForTests();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).hostname === "challenges.cloudflare.com") return Response.json({ success: true, hostname: "pharos.watch", action: "site-data" });
        return (await gate(req, env)).response ?? Response.json({ admitted: true });
      }));
      try {
        const issued = await issueSession({ env: pagesEnv, request: new Request("https://pharos.watch/_site-data/session", { method: "POST", headers: { Origin: "https://pharos.watch", "CF-Connecting-IP": "192.0.2.1" }, body: JSON.stringify({ token: "verified-challenge" }) }) });
        expect([issued.status, await issued.text()]).toEqual([204, ""]);
        const browser = readSiteSessionCookie(issued.headers.get("Set-Cookie"));
        expect(browser).toBeTruthy();
        const automation = await siteSessionCookie("https://pharos.watch", { SITE_SESSION_SIGNING_KEY: "session-key" }, Date.now() / 1000);
        for (const token of [browser, automation?.value, null]) {
          const res = await proxySiteData({ env: pagesEnv, params: { path: "stablecoins" }, request: new Request("https://pharos.watch/_site-data/stablecoins", { headers: { Origin: "https://pharos.watch", "CF-Connecting-IP": "192.0.2.1", ...(token ? { Cookie: `${SITE_SESSION_COOKIE_NAME}=${token}` } : {}) } }) });
          expect(res.status).toBe(token ? 200 : 401);
          if (!token) expect(res.headers.get("X-Pharos-Session")).toBe("required");
        }
        await expect(recomputeVerifiedSelectorSnapshot({} as never, new Request("https://pharos.watch/selector-snapshot"), pagesEnv)).rejects.toThrow("Canonical selector source contract failed");
        expect(env.SITE_SESSION_RATE_LIMIT.limit).toHaveBeenCalledOnce();
      } finally { vi.unstubAllGlobals(); resetSiteSessionRateLimitStateForTests(); }
    });

    it.each(["observe", "enforce"])("applies all token outcomes in %s on site and preview paths", async (mode) => {
      const env = sessionEnv(mode);
      for (const [outcome, token] of [
        ["valid", await mint()], ["missing", undefined], ["malformed", "bad.token"],
        ["bad-signature", await mint({ key: "wrong-key" })], ["expired", await mint({ nowSec: 1, ttlSec: 1 })],
        ["not-yet-valid", await mint({ nowSec: Date.now() / 1000 + 61 })],
      ] as const) {
        vi.spyOn(Math, "random").mockReturnValue(0);
        for (const host of ["site-api.pharos.watch", "preview.workers.dev"]) {
          const res = await gate(requestFor(token, host), env);
          expect(res.response?.status ?? 200).toBe(mode === "observe" || outcome === "valid" ? 200 : 401);
          if (res.response) expect([res.response.headers.get("X-Pharos-Session"), res.response.headers.get("Cache-Control")]).toEqual(["required", "no-store"]);
          const ev = outcome === "valid" ? console.info : console.warn;
          expect(JSON.parse(String(vi.mocked(ev).mock.lastCall?.[0]))).toMatchObject({
            event: "site_session_gate", metadata: { mode, outcome, tokenKind: outcome === "valid" ? "browser" : null, pathGroup: "stablecoins", clientNetworkHash: await hashClientIp("2001:db8:1:2::/64", "session-key") },
          });
        }
      }
      expect(env.SITE_SESSION_RATE_LIMIT.limit).toHaveBeenCalledTimes(2);
      expect(apiKeyMocks.authenticateApiKey).not.toHaveBeenCalled();
    });

    it.each(["observe", "enforce"])("accepts automation and previous-key tokens in %s", async (mode) => {
      const env = sessionEnv(mode);
      env.SITE_SESSION_SIGNING_KEY_PREVIOUS = "old-key";
      expect((await gate(requestFor(await mint({ key: "old-key" })), env)).response).toBeNull();
      expect(env.SITE_SESSION_RATE_LIMIT.limit).toHaveBeenCalledWith({ key: "test-session" });
      expect(env.SITE_SOURCE_RATE_LIMIT.limit).toHaveBeenCalledWith({ key: "2001:db8:1:2::/64" });
      env.SITE_SESSION_RATE_LIMIT.limit.mockRejectedValue(new Error("offline"));
      env.SITE_SOURCE_RATE_LIMIT.limit.mockResolvedValue({ success: false });
      expect((await gate(requestFor(await mint({ kind: "automation", key: "old-key" })), env)).response).toBeNull();
      expect(env.SITE_SESSION_RATE_LIMIT.limit).toHaveBeenCalledOnce();
      expect(env.SITE_SOURCE_RATE_LIMIT.limit).toHaveBeenCalledOnce();
    });

    it.each([undefined, "observe", "OBSERVE", " observe ", "unknown", "enforce"])("fails closed for mode %j unless exactly observe, including a missing current key", async (mode) => {
      const env = { ...sessionEnv(mode), SITE_SESSION_SIGNING_KEY: undefined, SITE_SESSION_SIGNING_KEY_PREVIOUS: "old-key" };
      const res = (await gate(requestFor(await mint({ key: "old-key" })), env)).response;
      expect(res?.status ?? 200).toBe(mode === "observe" ? 200 : 503);
      if (res) expect(res.headers.get("Retry-After")).toBe("60");
      expect(env.SITE_SESSION_RATE_LIMIT.limit).not.toHaveBeenCalled();
      expect(JSON.parse(String(vi.mocked(console.warn).mock.lastCall?.[0]))).toMatchObject({ metadata: { mode: mode === "observe" ? "observe" : "enforce", outcome: "key-missing", tokenKind: null } });
    });

    it("checks proxy secret/path/method before sessions and isolates non-site lanes", async () => {
      const env = sessionEnv("enforce");
      for (const [path, method, secret, status] of [["/api/stablecoins", "GET", "wrong", 401], ["/api/feedback", "POST", "site-secret", 404], ["/api/stablecoins", "POST", "site-secret", 405]] as const) {
        expect((await gate(new Request(`https://site-api.pharos.watch${path}`, { method, headers: { "X-Pharos-Site-Proxy-Secret": secret } }), env)).response?.status).toBe(status);
      }
      expect(console.warn).not.toHaveBeenCalled();
      const buildPath = "/api/stablecoin-detail-snapshot-inputs";
      expect((await gate(requestFor(undefined, undefined, buildPath), env)).response?.status).toBe(401);
      expect((await gate(requestFor(await mint({ kind: "automation" }), undefined, buildPath), env)).response).toBeNull();

      env.SAFETY_GRADES_RATE_LIMIT = { limit: vi.fn().mockResolvedValue({ success: false }) };
      for (const kind of ["browser", "automation"] as const) expect((await gate(requestFor(await mint({ kind }), undefined, "/api/dependency-scenarios/v1"), env)).response?.status).toBe(429);
      const noKeyEnv = { ...env, SITE_SESSION_SIGNING_KEY: undefined };
      apiKeyMocks.authenticateApiKey.mockResolvedValue({ kind: "valid", key: validKey });
      for (const path of ["/api/stablecoins", "/api/health"]) expect((await gate(requestFor(undefined, "api.pharos.watch", path), noKeyEnv)).response).toBeNull();
      expect(apiKeyMocks.authenticateApiKey).toHaveBeenCalledOnce();
      verifyAccessJwt.mockResolvedValueOnce(true);
      expect((await gate(new Request("https://ops-api.pharos.watch/api/status", { headers: { "Cf-Access-Jwt-Assertion": "jwt" } }), noKeyEnv)).isAdmin).toBe(true);
      expect(env.SITE_SESSION_RATE_LIMIT.limit).toHaveBeenCalledOnce();
    });

    it.each(["observe", "enforce"])("handles each browser budget failure in %s", async (mode) => {
      for (const binding of ["SITE_SESSION_RATE_LIMIT", "SITE_SOURCE_RATE_LIMIT"] as const) {
        for (const failure of ["exceeded", "throws", "missing"] as const) {
          const env = sessionEnv(mode);
          if (failure === "missing") env[binding] = undefined as never;
          else if (failure === "throws") env[binding].limit.mockRejectedValue(new Error("offline"));
          else env[binding].limit.mockResolvedValue({ success: false });
          const res = (await gate(requestFor(await mint()), env)).response;
          expect(res?.status ?? 200).toBe(mode === "observe" ? 200 : failure === "exceeded" ? 429 : 503);
          if (res) expect(res.headers.get("Retry-After")).toBe("60");
          expect(JSON.parse(String(vi.mocked(console.warn).mock.lastCall?.[0]))).toMatchObject({ metadata: { mode, outcome: failure === "exceeded" ? "budget-exceeded" : "budget-unavailable", tokenKind: "browser" } });
        }
      }
    });

    it("caps all sampled details and summarizes exact outcomes per mode without exposing token or network", async () => {
      const env = sessionEnv("observe"), req = requestFor();
      for (let i = 0; i < 65; i++) await gate(req, env);
      expect(console.warn).toHaveBeenCalledTimes(60);
      vi.mocked(console.info).mockClear();
      const minute = Math.floor(Date.now() / 60_000);
      vi.setSystemTime(Date.now() + 60_000);
      await gate(req, env);
      expect(console.warn).toHaveBeenCalledTimes(61);
      expect(console.info).toHaveBeenCalledOnce();
      expect(JSON.parse(String(vi.mocked(console.info).mock.lastCall?.[0]))).toMatchObject({ event: "site_session_gate_summary", metadata: { minute, outcomes: { observe: { missing: 65 }, enforce: {} } } });
      vi.mocked(console.info).mockClear();
      const token = await mint(), valid = requestFor(token);
      vi.spyOn(Math, "random").mockReturnValue(1 / 16);
      await gate(valid, env);
      expect(console.info).not.toHaveBeenCalled();
      vi.mocked(Math.random).mockReturnValue(0);
      await gate(valid, env);
      expect(console.info).toHaveBeenCalledOnce();
      for (let i = 0; i < 100; i++) await gate(valid, env);
      for (let i = 0; i < 3; i++) await gate(req, sessionEnv("enforce"));
      expect([vi.mocked(console.info).mock.calls.length, vi.mocked(console.warn).mock.calls.length]).toEqual([59, 61]);
      vi.setSystemTime(Date.now() + 60_000);
      await gate(req, env);
      expect(console.info).toHaveBeenCalledTimes(60);
      expect(JSON.parse(String(vi.mocked(console.info).mock.lastCall?.[0]))).toMatchObject({ event: "site_session_gate_summary", metadata: { minute: minute + 1, outcomes: { observe: { missing: 1, valid: 102 }, enforce: { missing: 3 } } } });
      const logs = JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.warn).mock.calls]);
      for (const s of [token, "test-session", "2001:db8", "192.0.2.1", "session-key", "site-secret"]) expect(logs).not.toContain(s);
    });
  });

  it.each(["/api/safety-grades", "/api/dependency-graph/v1", "/api/dependency-scenarios/v1"])("limits anonymous %s before reading data and fails closed", async (path) => {
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: true });
    env.SAFETY_GRADES_RATE_LIMIT = { limit };
    const req = new Request(`https://api.pharos.watch${path}`, { headers: { "CF-Connecting-IP": "192.0.2.1" } });
    expect((await gate(req, env)).response).toBeNull();
    expect(limit).toHaveBeenCalledWith({ key: "192.0.2.1" });
    expect(apiKeyMocks.authenticateApiKey).not.toHaveBeenCalled();
    limit.mockResolvedValueOnce({ success: false });
    const throttled = (await gate(req, env)).response;
    expect([throttled?.status, throttled?.headers.get("Cache-Control")]).toEqual([429, "no-store"]);
    limit.mockRejectedValueOnce(new Error("unavailable"));
    expect((await gate(req, env)).response?.status).toBe(503);
    env.SAFETY_GRADES_RATE_LIMIT = undefined as never;
    expect((await gate(req, env)).response?.status).toBe(503);
  });

  it.each([false, true])("shares IPv6 /64 anonymous buckets (Pages=%s)", async (siteProxy) => {
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: true });
    env.SAFETY_GRADES_RATE_LIMIT = { limit };
    for (const ip of ["2001:db8:1:2::1", "2001:0DB8:1:0002:ffff::abcd"]) {
      const req = new Request(`https://${siteProxy ? "site-api" : "api"}.pharos.watch/api/dependency-scenarios/v1`, {
        headers: { "CF-Connecting-IP": siteProxy ? "192.0.2.1" : ip, ...(siteProxy ? { "X-Pharos-Site-Proxy-Secret": "site-secret", "X-Pharos-Client-IP": ip } : {}) },
      });
      expect((await gate(req, env)).response).toBeNull();
    }
    expect(limit.mock.calls).toEqual([[{ key: "2001:db8:1:2::/64" }], [{ key: "2001:db8:1:2::/64" }]]);
  });

  it("blocks uncached prefixes after invalid attempts until the minute ends", async () => {
    await useRealApiKeyAuth();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(60_000);
    const env = makeEnv(), limit = vi.fn().mockResolvedValueOnce({ success: true }).mockResolvedValue({ success: false });
    env.API_KEY_HASH_PEPPER = "pepper";
    env.API_KEY_LOOKUP_RATE_LIMIT = { limit };
    env.DB = mockD1([makeApiKeyPrefixLookup({ prefix: "0123456789abcdef" }), makeApiKeyPrefixLookup({ prefix: "fedcba9876543210" })]);
    const req = (p: string, ip = "2001:db8:1:2::1") => new Request("https://api.pharos.watch/api/stablecoins", { headers: { "CF-Connecting-IP": ip, "X-API-Key": `ph_live_${p}_abcdefghijklmnopqrstuvwxyzABCDEF` } });
    const first = req("0123456789abcdef"), rotated = req("fedcba9876543210", "2001:0db8:1:0002::ffff");
    expect((await gate(first, env)).response?.status).toBe(401);
    const denied = (await gate(rotated, env)).response;
    expect([denied?.status, denied?.headers.get("Retry-After")]).toEqual([429, "60"]);
    const reads = () => (env.DB as ReturnType<typeof mockD1>).getHistory().length;
    expect([reads(), (await gate(first, env)).response?.status, reads(), apiKeyMocks.authenticateApiKey.mock.calls.length]).toEqual([2, 429, 2, 2]);
    expect(limit.mock.calls).toEqual([[{ key: "2001:db8:1:2::/64" }], [{ key: "2001:db8:1:2::/64" }]]);
    env.DB = mockD1([makeApiKeyPrefixLookup({ row: await makeAuthenticatedApiKeyRow() }), makeApiKeyPrefixLookup({ prefix: "fedcba9876543210" })]);
    await lookupApiKeyByPrefix(env.DB, "0123456789abcdef");
    expect((await gate(first, env)).response).toBeNull();
    expect([(await gate(req("bad"), env)).response?.status, limit.mock.calls.length]).toEqual([401, 2]);
    vi.setSystemTime(120_000);
    limit.mockResolvedValue({ success: true });
    expect([(await gate(rotated, env)).response?.status, limit.mock.calls.length]).toEqual([401, 3]);
  });

  it.each([["standard", "pepper"], ["donor", "old"], ["self-serve", "old"]])("rejects cached wrong secrets without D1 and never charges valid %s keys", async (tier, pepper) => {
    await useRealApiKeyAuth();
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: true });
    env.API_KEY_HASH_PEPPER = "pepper"; env.API_KEY_HASH_PEPPER_PREVIOUS = "old"; env.API_KEY_LOOKUP_RATE_LIMIT = { limit };
    const db = mockD1([makeApiKeyPrefixLookup({ row: await makeAuthenticatedApiKeyRow({ tier, pepper }) }), { match: "api_key_self_serve_revocations", rows: [] }, { match: "UPDATE api_keys", rows: [] }]);
    env.DB = db;
    const req = (s: string) => keyedRequest(`ph_live_0123456789abcdef_${s}`);
    const wrong = req("_".repeat(32)), valid = req("abcdefghijklmnopqrstuvwxyzABCDEF");
    for (let i = 0; i < 10; i++) expect((await gate(wrong, env)).response?.status).toBe(401);
    const reads = () => db.getHistory().filter(({ sql }) => sql.includes("FROM api_keys")).length;
    expect([reads(), limit.mock.calls.length]).toEqual([1, 10]);
    limit.mockResolvedValue({ success: false });
    for (let i = 0; i < 2; i++) { clearApiKeyCache("0123456789abcdef"); expect((await gate(valid, env)).response).toBeNull(); }
    expect([reads(), limit.mock.calls.length]).toEqual([3, 10]);
  });

  it.each(["missing", "throws"])("authenticates when lookup limiter %s", async (mode) => {
    const env = makeEnv(); env.API_KEY_HASH_PEPPER = "pepper";
    env.API_KEY_LOOKUP_RATE_LIMIT = mode === "missing" ? undefined : { limit: vi.fn().mockRejectedValue(new Error("offline")) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiKeyMocks.authenticateApiKey.mockResolvedValue({ kind: "valid", key: validKey });
    const req = keyedRequest("ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF");
    expect((await gate(req, env)).response).toBeNull();
    expect(apiKeyMocks.authenticateApiKey).toHaveBeenCalledOnce();
    apiKeyMocks.authenticateApiKey.mockResolvedValue({ kind: "invalid" });
    expect((await gate(req, env)).response?.status).toBe(401);
    expect(parseWarnEvents(warn)).toContainEqual(expect.objectContaining({ event: "api_key_lookup_rate_limit_unavailable" }));
    warn.mockRestore();
  });

  it.each(["site-api.pharos.watch", "pharos-api.example.workers.dev"])("limits uncached scenarios on %s", async (hostname) => {
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: false });
    env.SAFETY_GRADES_RATE_LIMIT = { limit };
    const req = new Request(`https://${hostname}/api/dependency-scenarios/v1`, { headers: { "X-Pharos-Site-Proxy-Secret": "site-secret", "CF-Connecting-IP": "192.0.2.2" } });
    const denied = await gate(req, env);
    expect([denied.response?.status, denied.response?.headers.get("Retry-After")]).toEqual([429, "60"]);
    expect(limit).toHaveBeenCalledWith({ key: "192.0.2.2" });
    expect(apiKeyMocks.authenticateApiKey).not.toHaveBeenCalled();
    limit.mockResolvedValueOnce({ success: true });
    expect((await gate(req, env)).response).toBeNull();
    limit.mockRejectedValueOnce(new Error("unavailable"));
    expect((await gate(req, env)).response?.status).toBe(503);
    env.SAFETY_GRADES_RATE_LIMIT = undefined as never;
    expect((await gate(req, env)).response?.status).toBe(503);
  });

  it("limits site-data public status history, preserves ops-api Access routing, and serves maintenance mode", async () => {
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: false });
    env.SAFETY_GRADES_RATE_LIMIT = { limit };
    const sReq = new Request("https://site-api.pharos.watch/api/public-status-history?window=7d", { headers: { "X-Pharos-Site-Proxy-Secret": "site-secret", "X-Pharos-Client-IP": "203.0.113.9", "CF-Connecting-IP": "192.0.2.9" } });
    const denied = await gate(sReq, env);
    expect([denied.response?.status, denied.response?.headers.get("Retry-After")]).toEqual([429, "60"]);
    expect(limit).toHaveBeenCalledWith({ key: "203.0.113.9" });
    expect(apiKeyMocks.authenticateApiKey).not.toHaveBeenCalled();

    verifyAccessJwt.mockResolvedValueOnce(true);
    const adm = await gate(new Request("https://ops-api.pharos.watch/api/status", { headers: { "Cf-Access-Jwt-Assertion": "valid-access-jwt" } }));
    expect([adm.response, adm.isAdmin, adm.requestLane]).toEqual([null, true, null]);
    expect(verifyAccessJwt).toHaveBeenCalledWith({ token: "valid-access-jwt", aud: "ops-aud", teamDomain: "pharos-watch", expectedType: "app" });

    const mEnv = createWorkerEnv({ MAINTENANCE_MODE: "true" });
    const blocked = handleMaintenanceMode(new Request("https://api.pharos.watch/api/stablecoins"), mEnv);
    expect([blocked?.status, blocked?.headers.get("Retry-After"), handleMaintenanceMode(new Request("https://api.pharos.watch/api/stablecoins", { method: "OPTIONS" }), mEnv)]).toEqual([503, "300", null]);
    await expect(blocked?.json()).resolves.toMatchObject({ error: "maintenance" });
    for (const [v, on] of [["1", true], [" ON ", true], ["yes", true], ["false", false], ["", false]] as const) {
      expect(handleMaintenanceMode(new Request("https://api.pharos.watch/api/stablecoins"), createWorkerEnv({ MAINTENANCE_MODE: v }))?.status ?? null).toBe(on ? 503 : null);
    }
  });

  it.each([
    ["denies site-api admin paths after a valid site-proxy credential", "site-api.pharos.watch/api/api-keys?limit=1", "GET", true, 404],
    ["keeps site-api path rejection ahead of method rejection", "site-api.pharos.watch/api/feedback", "POST", true, 404],
    ["returns 405 for non-GET requests to allowed site-api paths", "site-api.pharos.watch/api/stablecoins", "POST", true, 405],
    ["no longer admits retired Telegram adoption mutation on site-api", "site-api.pharos.watch/api/telegram-adoption", "POST", true, 404],
    ["rejects site-api requests without the site-proxy credential", "site-api.pharos.watch/api/stablecoins", "GET", false, 401],
    ["grants site-api lane to allowed site-api GETs with secret", "site-api.pharos.watch/api/stablecoins", "GET", true, null],
    ["grants site-api lane to allowed preview GETs with secret", "pharos-watch-preview.workers.dev/api/stablecoins", "GET", true, null],
  ] as const)("%s", async (_t, hp, method, cred, status) => {
    const r = await gate(new Request(`https://${hp}`, { method, headers: cred ? { "X-Pharos-Site-Proxy-Secret": "site-secret" } : undefined }));
    expect([r.response?.status ?? null, r.requestLane, r.isSiteProxy]).toEqual([status, "site-api", status === null]);
    if (status === 405) expect(r.response?.headers.get("Allow")).toBe("GET");
  });

  it("authenticates protected public API requests, enforces monthly quota before minute limiter, and separates 503/401", async () => {
    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key: validKey });
    apiKeyMocks.checkApiKeyRateLimit.mockResolvedValueOnce(null);
    apiKeyMocks.recordApiKeyUsage.mockResolvedValueOnce(undefined);
    const db = {} as D1Database, execCtx = { waitUntil: vi.fn(), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const req = validApiKeyRequest();
    const res = await evaluateAccessGate(req, new URL(req.url), { ...makeEnv(), DB: db, API_KEY_HASH_PEPPER: "pepper" } as never, execCtx);
    expect(res.response).toBeNull();
    expect(res.apiKey).toBe(validKey);
    expect(res.requestLane).toBe("public-api");
    expect(apiKeyMocks.checkApiKeyRateLimit).toHaveBeenCalledWith(db, 7, 60, undefined, execCtx);
    expect(apiKeyMocks.recordApiKeyRateLimitDependencySuccess).toHaveBeenCalled();
    expect(apiKeyMocks.recordApiKeyUsage).toHaveBeenCalledWith(db, validKey, "/api/stablecoins");

    apiKeyMocks.checkApiKeyRateLimit.mockClear(); apiKeyMocks.recordApiKeyUsage.mockClear();
    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key: validKey });
    const qRes = jsonResponse({ error: "Monthly request quota exceeded", reason: "monthly_quota_exceeded" }, { status: 429, retryAfterSec: 900, noStore: true });
    apiKeyMocks.checkApiKeyMonthlyRequestQuota.mockResolvedValueOnce(qRes);
    const qResult = await gate(keyedRequest("ph_live_0123456789abcdef_abcdefghijklmnopqrstuvwxyzABCDEF"), { ...makeEnv(), DB: db, API_KEY_HASH_PEPPER: "pepper" } as never);
    expect(qResult.response).toBe(qRes);
    expect(qResult.apiKey).toBe(validKey);
    expect(apiKeyMocks.checkApiKeyMonthlyRequestQuota).toHaveBeenCalledWith(db, validKey, undefined, false);
    expect(apiKeyMocks.checkApiKeyRateLimit).not.toHaveBeenCalled();
    expect(apiKeyMocks.recordApiKeyUsage).not.toHaveBeenCalled();

    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "unavailable" });
    const unavail = await gate(new Request("https://api.pharos.watch/api/stablecoins"), { ...makeEnv(), DB: db } as never);
    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "invalid" });
    const inv = await gate(keyedRequest("bad"), { ...makeEnv(), DB: db } as never);
    expect([unavail.response?.status, Boolean(unavail.response?.headers.get("Retry-After")), inv.response?.status]).toEqual([503, true, 401]);
  });

  it.each([["storage fails", false], ["circuit is open", true]])("uses isolate-local limiter when public GET rate-limit %s", async (_t, open) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key: validKey });
    if (open) apiKeyMocks.isApiKeyRateLimitDependencyCircuitOpen.mockReturnValueOnce(true);
    else apiKeyMocks.checkApiKeyRateLimit.mockRejectedValueOnce(new Error("d1 unavailable"));
    apiKeyMocks.checkIsolateLocalApiKeyRateLimit.mockReturnValueOnce(null);
    apiKeyMocks.recordApiKeyUsage.mockResolvedValueOnce(undefined);
    expect((await evaluateWithApiKeyDb(validApiKeyRequest())).response).toBeNull();
    expect(apiKeyMocks.checkApiKeyRateLimit).toHaveBeenCalledTimes(open ? 0 : 1);
    if (!open) expect(apiKeyMocks.recordApiKeyRateLimitDependencyFailure).toHaveBeenCalled();
    expect(apiKeyMocks.checkIsolateLocalApiKeyRateLimit).toHaveBeenCalledWith(7, 60);
    expect(parseWarnEvents(warn)).toContainEqual(expect.objectContaining({
      route: "public-api-auth", requestLane: "public-api",
      ...(open ? { event: "api_key_rate_limit_circuit_open_fallback", message: "API key rate-limit dependency circuit open; using isolate-local fallback limiter" }
        : { event: "api_key_rate_limit_dependency_unavailable_fallback", message: "API key rate-limit dependency unavailable; using isolate-local fallback limiter", metadata: expect.objectContaining({ consecutiveFailures: 1, circuitOpened: false }) }),
    }));
    warn.mockRestore();
  });

  it.each([
    ["donor keys while circuit open", "GET", { id: 9, tier: "donor", rateLimitPerMinute: 10 }, true],
    ["self-serve keys while circuit open", "GET", { id: 9, tier: "self-serve", rateLimitPerMinute: 30 }, true],
    ["non-cacheable requests while circuit open", "POST", {}, true],
    ["non-cacheable requests when storage fails", "POST", {}, false],
  ])("fails closed for %s instead of degrading per isolate", async (_t, method, key, open) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key: { ...validKey, ...key } });
    if (open) apiKeyMocks.isApiKeyRateLimitDependencyCircuitOpen.mockReturnValueOnce(true);
    else apiKeyMocks.checkApiKeyRateLimit.mockRejectedValueOnce(new Error("d1 unavailable"));
    const r = await evaluateWithApiKeyDb(validApiKeyRequest(method));
    expect([r.response?.status, r.response?.headers.get("Retry-After")]).toEqual([503, "60"]);
    expect(apiKeyMocks.checkApiKeyRateLimit).toHaveBeenCalledTimes(open ? 0 : 1);
    expect(apiKeyMocks.checkIsolateLocalApiKeyRateLimit).not.toHaveBeenCalled();
    expect(apiKeyMocks.recordApiKeyUsage).not.toHaveBeenCalled();
    if (open) expect(parseWarnEvents(warn)).toContainEqual(expect.objectContaining({ event: "api_key_rate_limit_circuit_open_fail_closed", message: "API key rate-limit dependency circuit open; failing closed", route: "public-api-auth", requestLane: "public-api" }));
    warn.mockRestore();
  });

  it("handles fast cached public read gate, isolate limiter, monthly memo, and open-circuit quota", async () => {
    apiKeyMocks.authenticateApiKeyFromFreshCache.mockResolvedValueOnce({ kind: "valid", key: validKey });
    const req = validApiKeyRequest(), env = { ...makeEnv(), API_KEY_HASH_PEPPER: "pepper" } as never;
    const acc = await evaluateCachedPublicApiReadFastGate(req, new URL(req.url), env);
    const adm = new Request("https://ops-api.pharos.watch/api/stablecoins", { headers: { "X-API-Key": "pharos_test_valid" } });
    expect(acc?.apiKey).toBe(validKey);
    expect(acc?.requestLane).toBe("public-api");
    expect(await evaluateCachedPublicApiReadFastGate(adm, new URL(adm.url), env)).toBeNull();

    const rl = new Response("limited", { status: 429 });
    apiKeyMocks.checkIsolateLocalApiKeyRateLimit.mockReturnValueOnce(rl);
    expect(checkCachedPublicApiReadFastRateLimit(validKey as never)).toBe(rl);
    expect(apiKeyMocks.checkIsolateLocalApiKeyRateLimit).toHaveBeenCalledWith(7, 60);

    apiKeyMocks.checkIsolateLocalApiKeyRateLimit.mockClear();
    const q = new Response("quota exceeded", { status: 429 });
    apiKeyMocks.checkCachedApiKeyMonthlyRequestQuota.mockReturnValueOnce(q);
    expect(checkCachedPublicApiReadFastRateLimit(validKey as never)).toBe(q);
    expect(apiKeyMocks.checkIsolateLocalApiKeyRateLimit).not.toHaveBeenCalled();

    apiKeyMocks.isApiKeyRateLimitDependencyCircuitOpen.mockReturnValueOnce(true);
    apiKeyMocks.checkIsolateLocalApiKeyRateLimit.mockReturnValueOnce(null);
    expect(checkCachedPublicApiReadFastRateLimit({ ...validKey, rateLimitPerMinute: 180 } as never)).toBeNull();
    expect(apiKeyMocks.resolveIsolateFallbackApiKeyRateLimit).toHaveBeenCalledWith(180);
    expect(apiKeyMocks.checkIsolateLocalApiKeyRateLimit).toHaveBeenCalledWith(7, 180);
  });

  it.each(["exceeded", "throws", "missing"])("limits anonymous OG image reads fail-open on %s", async (mode) => {
    const env = makeEnv(), limit = vi.fn().mockResolvedValue({ success: true });
    if (mode === "exceeded") limit.mockResolvedValueOnce({ success: false });
    if (mode === "throws") limit.mockRejectedValueOnce(new Error("unavailable"));
    if (mode !== "missing") env.OG_IMAGE_RATE_LIMIT = { limit };
    const r = await gate(new Request("https://api.pharos.watch/api/og/stablecoin/usdc-usd-coin", { headers: { "CF-Connecting-IP": "192.0.2.7" } }), env);
    expect(mode === "exceeded" ? [r.response?.status, r.response?.headers.get("Cache-Control")] : r.response).toEqual(mode === "exceeded" ? [429, "no-store"] : null);
    if (mode !== "missing") expect(limit).toHaveBeenCalledWith({ key: "192.0.2.7" });
    expect(apiKeyMocks.authenticateApiKey).not.toHaveBeenCalled();
  });

  it("applies OG/badge limiters across hosts, skips site-api/POST, and keys forwarded IPs only behind valid secret", async () => {
    for (const host of ["ops-api.pharos.watch", "x.workers.dev", "other.example"]) {
      const env = makeEnv(); env.OG_IMAGE_RATE_LIMIT = { limit: vi.fn().mockResolvedValue({ success: false }) };
      for (const path of ["og/stablecoin/usdc-usd-coin", "badge/usdc-circle.svg"]) expect((await gate(new Request(`https://${host}/api/${path}`), env)).response?.headers.get("Retry-After")).toBe("60");
    }
    const env = { ...makeEnv(), SITE_API_SHARED_SECRET_PREVIOUS: "old-site-secret" };
    const limit = vi.fn().mockResolvedValue({ success: true });
    env.OG_IMAGE_RATE_LIMIT = { limit };
    for (const req of [
      new Request("https://api.pharos.watch/api/og/stablecoin/usdc-usd-coin", { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.7" } }),
      new Request("https://site-api.pharos.watch/api/og/stablecoin/usdc-usd-coin", { headers: { "X-Pharos-Site-Proxy-Secret": "site-secret" } }),
    ]) await gate(req, env);
    expect(limit).not.toHaveBeenCalled();

    for (const secret of ["site-secret", "old-site-secret", "wrong", undefined]) {
      const req = new Request("https://api.pharos.watch/api/og/scorecard/usdc-circle", { headers: { "CF-Connecting-IP": "192.0.2.7", "X-Pharos-Client-IP": "2001:db8:1:2::abcd", ...(secret ? { "X-Pharos-Site-Proxy-Secret": secret } : {}) } });
      expect((await gate(req, env)).response).toBeNull();
    }
    expect(limit.mock.calls.map(([i]) => i.key)).toEqual(["2001:db8:1:2::/64", "2001:db8:1:2::/64", "192.0.2.7", "192.0.2.7"]);
  });

  describe("plan entitlement gating", () => {
    const PAID = ["commercial", "institutional"] as const;

    it.each([
      ["NULL-plan 120/min", { tier: "standard", plan: null, rateLimitPerMinute: 120, trafficClass: "external" }, 403],
      ["NULL-plan 600/min", { tier: "standard", plan: null, rateLimitPerMinute: 600, trafficClass: "external" }, 403],
      ["free_partner", { tier: "standard", plan: "free_partner", rateLimitPerMinute: 60, trafficClass: "external" }, 403],
      ["donor", { tier: "donor", plan: null, rateLimitPerMinute: 10, trafficClass: "external" }, 403],
      ["self-serve", { tier: "self-serve", plan: null, rateLimitPerMinute: 30, trafficClass: "external" }, 403],
      ["commercial", { tier: "standard", plan: "commercial", rateLimitPerMinute: 120, trafficClass: "external" }, 200],
      ["institutional", { tier: "standard", plan: "institutional", rateLimitPerMinute: 600, trafficClass: "external" }, 200],
      ["first-party site", { tier: "standard", plan: null, rateLimitPerMinute: 60, trafficClass: "site" }, 200],
    ] as const)("evaluates paid endpoint entitlement for %s", async (_l, patch, expected) => {
      endpointRequiredPlansMock.mockReturnValue(PAID);
      const key = { ...validKey, ...patch };
      apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key });
      apiKeyMocks.checkApiKeyRateLimit.mockResolvedValueOnce(null);
      apiKeyMocks.recordApiKeyUsage.mockResolvedValueOnce(undefined);
      const r = await evaluateWithApiKeyDb(keyedRequest("pharos_test_valid"));
      expect(apiKeyMocks.checkApiKeyRateLimit).toHaveBeenCalledOnce();
      expect(r.apiKey).toBe(key);
      if (expected === 403) {
        expect([r.response?.status, r.response?.headers.get("Cache-Control")]).toEqual([403, "no-store"]);
        await expect(r.response?.json()).resolves.toEqual({ error: "This endpoint requires a commercial or institutional API key", reason: "plan_upgrade_required", requiredPlans: ["commercial", "institutional"], upgradeUrl: "https://pharos.watch/api/#partner-access" });
        expect(apiKeyMocks.recordApiKeyUsage).not.toHaveBeenCalled();
      } else {
        expect(r.response).toBeNull();
        expect(apiKeyMocks.recordApiKeyUsage).toHaveBeenCalledOnce();
      }
    });

    it("enforces minute limiter before 403, falls through fast gate when unentitled, and serves badge refusal SVG", async () => {
      endpointRequiredPlansMock.mockReturnValue(PAID);
      const rl429 = new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429 });
      apiKeyMocks.authenticateApiKey.mockResolvedValueOnce({ kind: "valid", key: { ...validKey, plan: "free_partner" } });
      apiKeyMocks.checkApiKeyRateLimit.mockResolvedValueOnce(rl429);
      expect((await evaluateWithApiKeyDb(keyedRequest("pharos_test_valid"))).response).toBe(rl429);
      expect(apiKeyMocks.recordApiKeyUsage).not.toHaveBeenCalled();

      const req = keyedRequest("pharos_test_valid"), env = { ...makeEnv(), API_KEY_HASH_PEPPER: "pepper" } as never;
      for (const plan of [null, "free_partner"] as const) {
        apiKeyMocks.authenticateApiKeyFromFreshCache.mockResolvedValueOnce({ kind: "valid", key: { ...validKey, plan, rateLimitPerMinute: 120 } });
        expect(await evaluateCachedPublicApiReadFastGate(req, new URL(req.url), env)).toBeNull();
      }
      const entitled = { ...validKey, plan: "commercial", rateLimitPerMinute: 120 };
      apiKeyMocks.authenticateApiKeyFromFreshCache.mockResolvedValueOnce({ kind: "valid", key: entitled });
      const fast = await evaluateCachedPublicApiReadFastGate(req, new URL(req.url), env);
      expect(fast?.apiKey).toBe(entitled);
      expect(fast?.response).toBeNull();

      const bEnv = makeEnv(), limit = vi.fn().mockResolvedValue({ success: false });
      bEnv.OG_IMAGE_RATE_LIMIT = { limit };
      const bReq = new Request("https://api.pharos.watch/api/badge/usdc-circle.svg?style=flat", { headers: { "CF-Connecting-IP": "192.0.2.9" } });
      const refused = await gate(bReq, bEnv);
      expect([refused.response?.status, refused.response?.headers.get("Content-Type"), refused.response?.headers.get("Cache-Control"), refused.response?.headers.get("Retry-After"), refused.response?.headers.get("X-Badge-Reason")])
        .toEqual([200, "image/svg+xml; charset=utf-8", "no-store", "60", "rate-limited"]);
      const svg = await refused.response?.text();
      expect(svg).toContain("Unavailable"); expect(svg).toContain("USDC");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      limit.mockRejectedValue(new Error("binding offline"));
      await gate(new Request("https://api.pharos.watch/api/og/stablecoin/usdc-usd-coin"), bEnv);
      for (let i = 0; i < 2; i++) expect((await gate(bReq, bEnv)).response).toBeNull();
      expect(parseWarnEvents(warn).filter((e) => e.route === "public-api-badge")).toHaveLength(1);
    });

    it("rate-limits keyed POST /api/mcp before body peek and exempts only single-object handshakes", async () => {
      const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
      const evalMcp = async (body: string, h: Record<string, string> = {}, rl: Response | null = null, keyValid = true) => {
        apiKeyMocks.authenticateApiKey.mockResolvedValueOnce(keyValid ? { kind: "valid", key: validKey } : { kind: "invalid" });
        if (keyValid) apiKeyMocks.checkApiKeyRateLimit.mockResolvedValueOnce(rl);
        apiKeyMocks.checkApiKeyMonthlyRequestQuota.mockClear(); apiKeyMocks.recordApiKeyUsage.mockClear();
        return evaluateWithApiKeyDb(new Request("https://api.pharos.watch/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": "pharos_test_valid", ...h }, body }));
      };
      for (const m of ["initialize", "ping", "tools/list", "resources/list", "resources/templates/list", "notifications/initialized", "notifications/cancelled"]) {
        const r = await evalMcp(rpc(m));
        expect([r.response, r.billable, apiKeyMocks.checkApiKeyMonthlyRequestQuota.mock.calls.length, apiKeyMocks.recordApiKeyUsage.mock.calls.length]).toEqual([null, false, 0, 0]);
      }
      const rl429 = new Response("{}", { status: 429 });
      expect((await evalMcp(rpc("initialize"), {}, rl429)).response).toBe(rl429);
      expect((await evalMcp(rpc("initialize"), {}, null, false)).response?.status).toBe(401);
      for (const [body, h] of [
        [`[${rpc("initialize")},${rpc("tools/call", { name: "get_safety_grades" })}]`, {}],
        [rpc("initialize", { pad: "x".repeat(17 * 1024) }), {}], ["{bad", {}],
        [rpc("initialize"), { "Mcp-Method": "tools/call" }],
        [rpc("tools/call", { name: "get_safety_grades" }), {}],
        [rpc("resources/read", { uri: "urn:pharos:dataset:safety-grades" }), {}],
      ] as const) {
        const r = await evalMcp(body, h);
        expect([r.response, r.billable, apiKeyMocks.checkApiKeyMonthlyRequestQuota.mock.calls.length, apiKeyMocks.recordApiKeyUsage.mock.calls.length]).toEqual([null, true, 1, 1]);
      }
    });
  });
});
