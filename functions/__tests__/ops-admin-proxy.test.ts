import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_OPS_ADMIN_REQUEST_BODY_BYTES, onRequest } from "../api/admin/[[path]].ts";
import { resolveOpsApiOrigin, validatePagesOpsProxyEnv, type OpsAdminProxyEnv } from "../lib/ops-env";
import { makePagesProxyContext } from "./helpers/pages-context";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { mockUpstream } from "./helpers/mock-upstream";

const { verifyAccessJwtUserIdentity } = vi.hoisted(() => ({ verifyAccessJwtUserIdentity: vi.fn() }));
vi.mock("@shared/lib/cloudflare-access-jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/lib/cloudflare-access-jwt")>()),
  verifyAccessJwtUserIdentity,
}));

const OPS = "https://ops.pharos.watch", API = "https://ops-api.pharos.watch";
const BASE_ENV: OpsAdminProxyEnv = {
  OPS_UI_ORIGIN: OPS, OPS_API_ORIGIN: API, CF_ACCESS_TEAM_DOMAIN: "pharos-watch",
  CF_ACCESS_OPS_UI_AUD: "ui-aud", OPS_API_SERVICE_TOKEN_ID: "id", OPS_API_SERVICE_TOKEN_SECRET: "secret",
};
const opsApi = mockUpstream(API);
const adminContext = (request: Request, env: OpsAdminProxyEnv = BASE_ENV) => makePagesProxyContext({ request, env, mountPath: "/api/admin" });
const authed = (url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("Cf-Access-Jwt-Assertion")) headers.set("Cf-Access-Jwt-Assertion", "valid-ui-jwt");
  return new Request(url, { ...init, headers });
};
const sendAuthed = (path: string, init?: RequestInit, env: OpsAdminProxyEnv = BASE_ENV) => onRequest(adminContext(authed(`${OPS}/api/admin/${path}`, init), env));
const sendRaw = (url: string, init?: RequestInit, env: OpsAdminProxyEnv = BASE_ENV) => onRequest(adminContext(new Request(url, init), env));
const noFetch = () => mockFetch([], { requireMatch: true });
const streamedPost = (chunks: string[], headers: Record<string, string> = {}): Request => {
  const enc = new TextEncoder();
  return authed(`${OPS}/api/admin/remediate-blacklist-amount-gaps`, {
    method: "POST", headers: { Origin: OPS, ...headers }, duplex: "half",
    body: new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(enc.encode(chunk)); c.close(); } }),
  } as RequestInit & { duplex: "half" });
};

describe("ops admin proxy", () => {
  beforeEach(() => {
    verifyAccessJwtUserIdentity.mockReset();
    verifyAccessJwtUserIdentity.mockResolvedValue({ email: "operator@pharos.watch", subject: "operator-subject" });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("rejects requests from non-ops hosts", async () => {
    const res = await sendRaw("https://pharos.watch/api/admin/status");
    expect([res.status, res.headers.get("X-Robots-Tag")]).toEqual([404, "noindex, nofollow"]);
  });

  it("rejects non-allowlisted admin paths", async () => {
    expect((await sendRaw(`${OPS}/api/admin/not-real`)).status).toBe(404);
  });

  it("returns 401 before proxying when the UI JWT is missing", async () => {
    const fetchSpy = noFetch(), res = await sendRaw(`${OPS}/api/admin/status`);
    expect([res.status, res.headers.get("X-Robots-Tag"), await res.json()]).toEqual([401, "noindex, nofollow", { error: "Unauthorized" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 401 before proxying when the UI JWT is invalid", async () => {
    const fetchSpy = noFetch();
    verifyAccessJwtUserIdentity.mockResolvedValueOnce(null);
    const res = await sendAuthed("status");
    expect([res.status, await res.json()]).toEqual([401, { error: "Unauthorized" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("accepts a bootstrapped Access session cookie when the assertion header is absent", async () => {
    const fetchSpy = opsApi.json("/api/status", { ok: true }, 200, { "Cache-Control": "public, max-age=300" });
    const res = await sendRaw(`${OPS}/api/admin/status`, { headers: { Cookie: "CF_Authorization=valid-ui-jwt" } });
    expect([
      res.status, res.headers.get("Cache-Control"), res.headers.get("CDN-Cache-Control"),
      res.headers.get("Cloudflare-CDN-Cache-Control"), res.headers.get("X-Content-Type-Options"), res.headers.get("X-Robots-Tag"),
    ]).toEqual([200, "private, no-store", "no-store", "no-store", "nosniff", "noindex, nofollow"]);
    expect(verifyAccessJwtUserIdentity).toHaveBeenCalledWith({ token: "valid-ui-jwt", aud: "ui-aud", teamDomain: "pharos-watch", expectedType: "app" });
    expect(fetchSpy.getHistory()).toHaveLength(1);
    expect(fetchSpy.getHistory()[0]).toMatchObject({ url: `${API}/api/status`, method: "GET" });
  });

  it("accepts the Cloudflare Access token header when the assertion header is absent", async () => {
    verifyAccessJwtUserIdentity.mockResolvedValueOnce({ email: "operator@pharos.watch", subject: "operator-subject" });
    const fetchSpy = opsApi.json("/api/status", { ok: true });
    const res = await sendRaw(`${OPS}/api/admin/status`, { headers: { "cf-access-token": "valid-access-token" } });
    expect(res.status).toBe(200);
    expect(verifyAccessJwtUserIdentity).toHaveBeenCalledWith({ token: "valid-access-token", aud: "ui-aud", teamDomain: "pharos-watch", expectedType: "app" });
    expect(fetchSpy.getHistory()).toHaveLength(1);
  });

  it("forwards only the verified JWT actor and ignores a browser-supplied actor header", async () => {
    verifyAccessJwtUserIdentity.mockResolvedValueOnce({ email: "verified@pharos.watch", subject: "verified-subject" });
    const fetchSpy = opsApi.json("/api/status", { ok: true });
    const res = await sendAuthed("status", { headers: { "Cf-Access-Authenticated-User-Email": "spoofed@evil.example" } });
    expect([res.status, fetchSpy.getHistory()[0]?.headers["cf-access-authenticated-user-email"]]).toEqual([200, "verified@pharos.watch"]);
  });

  it("enforces endpoint method rules before proxying upstream", async () => {
    const fetchSpy = noFetch(), res = await sendRaw(`${OPS}/api/admin/remediate-blacklist-amount-gaps`, { method: "GET" });
    expect([res.status, res.headers.get("X-Robots-Tag"), res.headers.get("Allow")]).toEqual([405, "noindex, nofollow", expect.stringContaining("POST")]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 403 before proxying mutating requests without a same-origin Origin header", async () => {
    const fetchSpy = noFetch(), res = await sendAuthed("api-keys/42/update", { method: "POST" });
    expect([res.status, await res.json()]).toEqual([403, { error: "Forbidden" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 403 before proxying mutating requests with a foreign Origin header", async () => {
    const fetchSpy = noFetch(), res = await sendAuthed("api-keys/42/update", { method: "POST", headers: { Origin: "https://evil.example" } });
    expect([res.status, await res.json()]).toEqual([403, { error: "Forbidden" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["cross-site", "same-site"])("returns 403 before proxying GET requests with Sec-Fetch-Site: %s", async (secFetchSite) => {
    const fetchSpy = noFetch(), res = await sendAuthed("backfill-dews", { headers: { "Sec-Fetch-Site": secFetchSite } });
    expect([res.status, await res.json(), res.headers.get("Cache-Control"), res.headers.get("X-Robots-Tag")]).toEqual([403, { error: "Forbidden" }, "private, no-store", "noindex, nofollow"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["same-origin", "none"])("proxies GET requests with Sec-Fetch-Site: %s", async (secFetchSite) => {
    const fetchSpy = opsApi.json("/api/status", { ok: true });
    expect((await sendAuthed("status", { headers: { "Sec-Fetch-Site": secFetchSite } })).status).toBe(200);
    expect(fetchSpy.getHistory()).toHaveLength(1);
  });

  it.each(["file:///x", "data:text/plain,ops", "ftp://ops.pharos.watch", "https://["])(
    "returns 403 without proxying an invalid Origin header: %s",
    async (origin) => {
      const fetchSpy = noFetch(), res = await sendAuthed("api-keys/42/update", { method: "POST", headers: { Origin: origin } });
      expect([res.status, await res.json(), res.headers.get("Cache-Control"), res.headers.get("X-Robots-Tag")]).toEqual([403, { error: "Forbidden" }, "private, no-store", "noindex, nofollow"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("allowlists shared dynamic admin routes", async () => {
    const fetchSpy = opsApi.json("/api/api-keys/42/update", { ok: true });
    expect((await sendAuthed("api-keys/42/update", { method: "POST", headers: { Origin: OPS } })).status).toBe(200);
    expect(fetchSpy.getHistory()[0]).toMatchObject({ url: `${API}/api/api-keys/42/update`, method: "POST" });
  });

  it("rejects declared oversized request bodies before proxying", async () => {
    const fetchSpy = noFetch(), res = await onRequest(adminContext(streamedPost(["{}"], { "Content-Length": String(MAX_OPS_ADMIN_REQUEST_BODY_BYTES + 1) })));
    expect([res.status, await res.json()]).toEqual([413, { error: "Request body too large" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps allowed request bodies streaming to the upstream", async () => {
    const fetchSpy = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBeInstanceOf(ReadableStream);
      expect(await new Response(init?.body).text()).toBe('{"dryRun":true}');
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchSpy);
    expect((await onRequest(adminContext(streamedPost(['{"dry', 'Run":true}'])))).status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("aborts streamed request bodies that cross the cap", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchSpy = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => { await new Response(init?.body).arrayBuffer(); return Response.json({ impossible: true }); });
    vi.stubGlobal("fetch", fetchSpy);
    const res = await onRequest(adminContext(streamedPost(["x".repeat(MAX_OPS_ADMIN_REQUEST_BODY_BYTES), "x"])));
    expect([res.status, await res.json()]).toEqual([413, { error: "Request body too large" }]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("proxies a nested admin list route with its query string", async () => {
    const fetchSpy = opsApi.json("/api/api-keys/audit-log?limit=1", { entries: [] });
    expect((await sendAuthed("api-keys/audit-log?limit=1")).status).toBe(200);
    expect(fetchSpy.getHistory()[0]).toMatchObject({ url: `${API}/api/api-keys/audit-log?limit=1`, method: "GET" });
  });

  it("proxies dynamic admin mutations with admin and execution metadata headers", async () => {
    const fetchSpy = opsApi.json("/api/api-keys/7/rotate", { ok: true }, 200, { "Idempotency-Key": "idem-123", "X-Execution-Certainty": "unknown", "X-Idempotent-Replay": "true" });
    const res = await sendAuthed("api-keys/7/rotate", { method: "POST", headers: { Origin: OPS, "Idempotency-Key": "idem-123", "X-Pharos-Admin": "1" } });
    expect([res.status, res.headers.get("Idempotency-Key"), res.headers.get("X-Execution-Certainty"), res.headers.get("X-Idempotent-Replay")]).toEqual([200, "idem-123", "unknown", "true"]);
    expect(fetchSpy.getHistory()[0]).toMatchObject({ url: `${API}/api/api-keys/7/rotate`, method: "POST" });
    expect([fetchSpy.getHistory()[0]?.headers["idempotency-key"], fetchSpy.getHistory()[0]?.headers["x-pharos-admin"]]).toEqual(["idem-123", "1"]);
  });

  it("proxies dynamic admin mutations and leaves missing admin headers to the Worker", async () => {
    const fetchSpy = opsApi.json("/api/api-keys/7/deactivate", { error: "Forbidden" }, 403);
    expect((await sendAuthed("api-keys/7/deactivate", { method: "POST", headers: { Origin: OPS } })).status).toBe(403);
    expect(fetchSpy.getHistory()[0]).toMatchObject({ url: `${API}/api/api-keys/7/deactivate`, method: "POST" });
    expect(fetchSpy.getHistory()[0]?.headers["x-pharos-admin"]).toBeUndefined();
  });

  it("returns 500 when the service-token pair is incomplete", async () => {
    const res = await sendAuthed("status", undefined, { ...BASE_ENV, OPS_API_SERVICE_TOKEN_SECRET: undefined });
    expect([res.status, await res.json()]).toEqual([500, { error: "Ops API proxy is not configured" }]);
  });

  it("does not send service credentials to a non-canonical configured origin", async () => {
    const fetchSpy = noFetch(), res = await sendAuthed("status", undefined, { ...BASE_ENV, OPS_API_ORIGIN: "https://attacker.example" });
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([500, "private, no-store"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 500 when UI Access validation bindings are missing", async () => {
    const fetchSpy = noFetch(), res = await sendAuthed("status", undefined, { ...BASE_ENV, CF_ACCESS_OPS_UI_AUD: undefined });
    expect([res.status, await res.json()]).toEqual([500, { error: "Ops UI Access validation is not configured" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("translates Cloudflare Access redirects to 502", async () => {
    opsApi.response("/api/status", new Response(null, { status: 302, headers: { Location: "https://pharos.cloudflareaccess.com/cdn-cgi/access/login" } }));
    const res = await sendAuthed("status");
    expect([res.status, await res.json()]).toEqual([502, { error: "Operator API upstream auth failed" }]);
  });

  it("does not treat spoofed Cloudflare Access substrings as auth redirects", async () => {
    opsApi.response("/api/status", new Response(null, { status: 302, headers: { Location: "https://example.com/login?next=pharos.cloudflareaccess.com" } }));
    const res = await sendAuthed("status");
    expect([res.status, res.headers.get("Location")]).toEqual([302, null]);
  });

  it("preserves malformed upstream redirect locations", async () => {
    opsApi.response("/api/status", new Response(null, { status: 302, headers: { Location: "not a valid URL with pharos.cloudflareaccess.com" } }));
    const res = await sendAuthed("status");
    expect([res.status, res.headers.get("Location")]).toEqual([302, null]);
  });

  it("preserves upstream Retry-After headers on degraded admin responses", async () => {
    opsApi.json("/api/status", { error: "temporarily unavailable" }, 503, { "Retry-After": "60" });
    const res = await sendAuthed("status");
    expect([res.status, res.headers.get("Retry-After"), res.headers.get("X-Robots-Tag"), await res.json()]).toEqual([503, "60", "noindex, nofollow", { error: "temporarily unavailable" }]);
  });

  it("returns 502 when the upstream fetch itself fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    opsApi.error("/api/status", new Error("network down"));
    const res = await sendAuthed("status");
    expect([res.status, await res.json()]).toEqual([502, { error: "Operator API upstream fetch failed" }]);
    expect(warnSpy).toHaveBeenCalledWith("[ops-proxy] upstream fetch failed (Error): network down");
  });

  it.each([["status", 20_000], ["status-history?limit=10", 20_000], ["request-source-stats", 10_000]])("times out %s at exactly %i ms", async (path, budget) => {
    vi.useFakeTimers();
    opsApi.stall(`/api/${path}`);
    let settled = false;
    const promise = sendAuthed(path).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const res = await promise;
    expect([res.status, await res.json()]).toEqual([504, { error: "Operator API upstream timed out" }]);
  });

  it("keeps the timeout active while the upstream response body is read", async () => {
    vi.useFakeTimers();
    opsApi.response("/api/status", new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"partial":')); } }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const promise = sendAuthed("status");
    await vi.advanceTimersByTimeAsync(20_000);
    const res = await promise;
    expect([res.status, await res.json()]).toEqual([504, { error: "Operator API upstream timed out" }]);
  });
});

describe("ops env contract", () => {
  it("rejects non-canonical credential-bearing ops origins", () => {
    for (const origin of ["http://ops-api.pharos.watch", "ftp://ops-api.pharos.watch", "https://attacker.example", "https://ops-api.pharos.watch/path", "data:text/plain,opaque"]) {
      expect(resolveOpsApiOrigin({ OPS_API_ORIGIN: origin })).toBeNull();
    }
    expect(validatePagesOpsProxyEnv({ OPS_API_ORIGIN: "https://attacker.example" })).toContainEqual({
      code: "ops-api-origin-invalid", message: "OPS_API_ORIGIN must be the canonical HTTPS origin https://ops-api.pharos.watch.",
    });
  });
});
