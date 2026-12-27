import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeExecutionContext } from "../../../test-helpers/__shared/auth";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { buildFreshnessMeta } from "../../../lib/api-freshness";
import { handleHomepageHistory } from "../../../api/homepage";

const homepageOwners = vi.hoisted(() => ({ charts: vi.fn(), supply: vi.fn() }));
vi.mock("../../../api/cache-handlers", () => ({ handleStablecoinCharts: homepageOwners.charts, handleStablecoins: vi.fn() }));
vi.mock("../../../api/supply-history", () => ({ handleSupplyHistory: homepageOwners.supply }));

const mocks = vi.hoisted(() => ({
  resolveRoute: vi.fn(), route: vi.fn(), createRequestSourceRecorder: vi.fn(), recordRequestSource: vi.fn(),
  addCorsHeaders: vi.fn((r: Response) => r), handleCorsPreflight: vi.fn(), resolveCorsOrigin: vi.fn(),
  buildRouteContext: vi.fn(), createEdgeCacheContext: vi.fn(), readEdgeCache: vi.fn(), writeEdgeCache: vi.fn(),
  isApiKeyRequestAttributionDisabled: vi.fn(() => false), isRequestSourceAttributionDisabled: vi.fn(() => false),
  checkCachedPublicApiReadFastRateLimit: vi.fn(), evaluateAccessGate: vi.fn(), evaluateCachedPublicApiReadFastGate: vi.fn(),
  handleMaintenanceMode: vi.fn(), isMcpPlanDeniedResponse: vi.fn(() => false), notFoundResponse: vi.fn(),
  warnWorkerEnvIssuesOnce: vi.fn(), evaluateTelegramIngressAbuseGate: vi.fn(), recordTelegramIngressHandlerResponse: vi.fn(),
}));

vi.mock("../../../router", () => ({ resolveRoute: mocks.resolveRoute, route: mocks.route }));
vi.mock("../request-source", () => ({
  createRequestSourceRecorder: mocks.createRequestSourceRecorder,
  isApiKeyRequestAttributionDisabled: mocks.isApiKeyRequestAttributionDisabled,
  isRequestSourceAttributionDisabled: mocks.isRequestSourceAttributionDisabled,
}));
vi.mock("../cors", () => ({ addCorsHeaders: mocks.addCorsHeaders, handleCorsPreflight: mocks.handleCorsPreflight, resolveCorsOrigin: mocks.resolveCorsOrigin }));
vi.mock("../context", () => ({ buildRouteContext: mocks.buildRouteContext }));
vi.mock("../edge-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../edge-cache")>(),
  createEdgeCacheContext: mocks.createEdgeCacheContext, readEdgeCache: mocks.readEdgeCache, writeEdgeCache: mocks.writeEdgeCache,
}));
vi.mock("../gates", () => ({
  checkCachedPublicApiReadFastRateLimit: mocks.checkCachedPublicApiReadFastRateLimit,
  evaluateAccessGate: mocks.evaluateAccessGate, evaluateCachedPublicApiReadFastGate: mocks.evaluateCachedPublicApiReadFastGate,
  handleMaintenanceMode: mocks.handleMaintenanceMode, isMcpPlanDeniedResponse: mocks.isMcpPlanDeniedResponse,
  notFoundResponse: mocks.notFoundResponse, warnWorkerEnvIssuesOnce: mocks.warnWorkerEnvIssuesOnce,
}));
vi.mock("../../../telegram/webhook/telegram-ingress-abuse", () => ({
  evaluateTelegramIngressAbuseGate: mocks.evaluateTelegramIngressAbuseGate,
  recordTelegramIngressHandlerResponse: mocks.recordTelegramIngressHandlerResponse,
}));

import { handleHttpRequestImpl } from "../request-dispatch";
import { createWorkerEnv } from "../../../test-helpers/__shared/worker-env";

const API_URL = "https://api.pharos.watch/api/stablecoins";
const makeEnv = (o: Parameters<typeof createWorkerEnv>[0] = {}) => createWorkerEnv(o);
const makeCtx = () => makeExecutionContext().ctx as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
const dispatch = (req: Request | string, init?: RequestInit) =>
  handleHttpRequestImpl(typeof req === "string" ? new Request(req, init) : req, makeEnv(), makeCtx());
const jsonInit = (status: number) => ({ status, headers: { "Content-Type": "application/json" } });
const mockCorsHeaders = () => mocks.addCorsHeaders.mockImplementation((r: Response) => {
  r.headers.set("Access-Control-Allow-Origin", "https://pharos.watch");
  return r;
});
const keyedAccess = (id: number, rateLimitPerMinute: number) => ({
  isAdmin: false, isSiteProxy: false, apiKey: { id, trafficClass: "external", rateLimitPerMinute },
  requestLane: "public-api", response: null,
});

describe("handleHttpRequestImpl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveCorsOrigin.mockReturnValue("https://pharos.watch");
    mocks.handleCorsPreflight.mockReturnValue(null);
    mocks.handleMaintenanceMode.mockReturnValue(null);
    mocks.isMcpPlanDeniedResponse.mockReturnValue(false);
    mocks.evaluateTelegramIngressAbuseGate.mockImplementation(async (request: Request) => ({ request, response: null }));
    mocks.checkCachedPublicApiReadFastRateLimit.mockReturnValue(null);
    mocks.evaluateCachedPublicApiReadFastGate.mockResolvedValue(null);
    mocks.evaluateAccessGate.mockResolvedValue({ isAdmin: false, isSiteProxy: false, apiKey: null, requestLane: "public-api", response: null });
    mocks.createRequestSourceRecorder.mockReturnValue(mocks.recordRequestSource);
    mocks.isApiKeyRequestAttributionDisabled.mockReturnValue(false);
    mocks.isRequestSourceAttributionDisabled.mockReturnValue(false);
    mocks.createEdgeCacheContext.mockReturnValue({ cacheKey: new Request(API_URL), skipCache: false });
    mocks.readEdgeCache.mockResolvedValue(null);
    mocks.resolveRoute.mockReturnValue({ methodValidation: null, routeMatch: { dependencies: ["coingeckoApiKey"], methods: ["GET"], handle: vi.fn() } });
    mocks.buildRouteContext.mockReturnValue({ routeContext: true });
    mocks.route.mockResolvedValue(new Response(JSON.stringify({ ok: true }), jsonInit(200)));
    mocks.notFoundResponse.mockImplementation(() => new Response(JSON.stringify({ error: "Not found" }), jsonInit(404)));
    mocks.addCorsHeaders.mockImplementation((r: Response) => r);
  });

  it.each([false, true])("returns conditional 304 after auth on both cached lanes (fast=%s)", async (fast) => {
    const etag = 'W/"cached-generation"';
    mocks.readEdgeCache.mockResolvedValue(new Response('{"ok":true}', { headers: {
      ETag: etag, "Cache-Control": "public, max-age=60", Date: new Date().toUTCString(), Age: "2", "X-Data-Updated-At": "1792300000",
    } }));
    if (fast) mocks.evaluateCachedPublicApiReadFastGate.mockResolvedValue({ isAdmin: false, isSiteProxy: true, apiKey: null, requestLane: "site-api" });
    mockCorsHeaders();
    const res = await dispatch("https://site-api.pharos.watch/api/stablecoins", { headers: { "If-None-Match": etag } });
    expect([res.status, res.body, res.headers.get("ETag"), res.headers.get("Age"), res.headers.get("Access-Control-Allow-Origin")])
      .toEqual([304, null, etag, "2", "https://pharos.watch"]);
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.route).not.toHaveBeenCalled();
  });

  it("evaluates a handler validator only after queuing the full 200 for cache admission", async () => {
    mocks.route.mockImplementation(async () => new Response('{"ok":true}', { headers: { ETag: 'W/"producer-generation"', "Cache-Control": "public, max-age=60" } }));
    const etag = (await dispatch(API_URL)).headers.get("ETag")!;
    const res = await dispatch(API_URL, { headers: { "If-None-Match": etag } });
    expect([res.status, res.body, mocks.writeEdgeCache.mock.calls[1][1].status, mocks.writeEdgeCache.mock.calls[1][1].headers.get("ETag")])
      .toEqual([304, null, 200, etag]);
  });

  it.each([
    [{ Warning: '199 - "advisory"', "X-Data-Updated-At": "now" }, "public, s-maxage=15, max-age=60, stale-while-revalidate=300"],
    [{ "X-Data-Updated-At": "unknown" }, "no-store"],
  ])("finalizes the producer clock before validators and cache admission %#", async (headers, expected) => {
    mocks.route.mockResolvedValue(new Response("{}", { headers: {
      "Cache-Control": "public, s-maxage=300, max-age=60, stale-while-revalidate=300",
      ...headers, "X-Data-Updated-At": headers["X-Data-Updated-At"].replace("now", String(Math.floor(Date.now() / 1000))),
    } }));
    const res = await dispatch(API_URL);
    expect([mocks.writeEdgeCache.mock.calls[0][1].headers.get("Cache-Control"), res.headers.get("ETag") === null])
      .toEqual([expected, expected === "no-store"]);
  });

  it("does not return 304 when delayed homepage composition crosses a producer deadline", async () => {
    const now = 1_800_000_000, clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      const src = (key: string, maxAge: number) => new Response("[]", { headers: {
        "X-Data-Updated-At": String(now - buildFreshnessMeta(now, maxAge, key).freshBudgetSec + 1),
      } });
      homepageOwners.supply.mockImplementation(async () => src("supply-history", API_FRESHNESS_MAX_AGE_SEC.supplyHistory));
      homepageOwners.charts.mockImplementation(async () => {
        const res = src("stablecoin-charts", API_FRESHNESS_MAX_AGE_SEC.stablecoinCharts);
        clock.mockReturnValue((now + 2) * 1000);
        return res;
      });
      mocks.route.mockImplementation(async () => handleHomepageHistory(makeEnv().DB));
      const res = await dispatch("https://site-api.pharos.watch/api/homepage-history", { headers: { "If-None-Match": "*" } });
      expect([res.status, res.headers.get("Cache-Control"), res.headers.has("ETag")]).toEqual([200, "no-store", false]);
    } finally { clock.mockRestore(); }
  });

  it("short-circuits CORS preflights and wraps maintenance-mode responses", async () => {
    const preflight = new Response(null, { status: 204 });
    mocks.handleCorsPreflight.mockReturnValueOnce(preflight);
    expect(await dispatch(API_URL, { method: "OPTIONS" })).toBe(preflight);
    expect(mocks.warnWorkerEnvIssuesOnce).toHaveBeenCalledOnce();
    expect(mocks.handleMaintenanceMode).not.toHaveBeenCalled();
    expect(mocks.evaluateAccessGate).not.toHaveBeenCalled();
    expect(mocks.createRequestSourceRecorder).not.toHaveBeenCalled();

    const maint = new Response(JSON.stringify({ error: "maintenance" }), jsonInit(503));
    mocks.handleMaintenanceMode.mockReturnValueOnce(maint);
    expect(await dispatch(API_URL)).toBe(maint);
    expect(mocks.addCorsHeaders).toHaveBeenCalledWith(maint, "https://pharos.watch", "/api/stablecoins", "api.pharos.watch");
    expect(mocks.evaluateAccessGate).not.toHaveBeenCalled();
  });

  it("short-circuits Telegram ingress abuse rejections and routes rebuilt bounded Telegram requests", async () => {
    const gateRes = new Response(JSON.stringify({ error: "rate limited" }), jsonInit(429));
    mocks.evaluateTelegramIngressAbuseGate.mockImplementationOnce(async (request: Request) => ({ request, response: gateRes }));
    expect(await dispatch("https://api.pharos.watch/api/telegram-mini-app/session", { method: "POST", body: "{}" })).toBe(gateRes);
    expect(mocks.evaluateAccessGate).not.toHaveBeenCalled();
    expect(mocks.createRequestSourceRecorder).not.toHaveBeenCalled();
    expect(mocks.resolveRoute).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
    expect(mocks.recordTelegramIngressHandlerResponse).not.toHaveBeenCalled();

    const orig = new Request("https://api.pharos.watch/api/telegram-mini-app/mutate", { method: "POST", headers: { "Content-Length": "2" }, body: "{}" });
    const bounded = new Request(orig.url, { method: "POST", body: "{}" });
    const handlerRes = new Response(JSON.stringify({ error: "Unauthorized" }), jsonInit(401));
    mocks.evaluateTelegramIngressAbuseGate.mockResolvedValueOnce({ request: bounded, response: null });
    mocks.route.mockResolvedValueOnce(handlerRes);
    expect(await dispatch(orig)).toBe(handlerRes);
    expect(mocks.evaluateAccessGate).toHaveBeenCalledWith(bounded, new URL(orig.url), expect.anything(), expect.anything());
    expect(mocks.buildRouteContext).toHaveBeenCalledWith(expect.objectContaining({ request: bounded }));
    expect(mocks.recordTelegramIngressHandlerResponse).toHaveBeenCalledWith(bounded, new URL(orig.url), handlerRes);
  });

  it.each([
    ["an unauthenticated 401", 401, null, false],
    ["a throttled key 429", 429, { id: 7, trafficClass: "external", rateLimitPerMinute: 60 }, true],
    ["an unentitled key 403", 403, { id: 7, trafficClass: "external", rateLimitPerMinute: 60 }, true],
  ])("records route attribution and returns the access-gate response on %s", async (_name, status, apiKey, throttled) => {
    const gateRes = new Response(JSON.stringify({ error: "denied" }), { status });
    mocks.evaluateAccessGate.mockResolvedValue({ isAdmin: false, isSiteProxy: false, apiKey, requestLane: "public-api", response: gateRes });
    const res = await dispatch(API_URL);
    if (throttled) expect([res.status, res.headers.get("X-RateLimit-Limit")]).toEqual([status, "60"]);
    else expect(res).toBe(gateRes);
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.createRequestSourceRecorder).toHaveBeenCalledWith(expect.objectContaining({ apiKeyThrottled: throttled }));
    expect(mocks.readEdgeCache).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
  });

  it("handles edge-cache hits, reserved __edge-cache paths, and fast-gate cache miss without double probe", async () => {
    const cached = new Response(JSON.stringify({ cached: true }), jsonInit(200));
    mocks.readEdgeCache.mockResolvedValueOnce(cached);
    expect(await dispatch(API_URL)).toBe(cached);
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.resolveRoute).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();

    mocks.resolveRoute.mockReturnValue(null);
    for (const p of ["/__edge-cache", "/__edge-cache/reserved"]) {
      mocks.readEdgeCache.mockClear();
      expect((await dispatch(`https://api.pharos.watch${p}`)).status).toBe(404);
      expect(mocks.readEdgeCache).not.toHaveBeenCalled();
    }

    vi.clearAllMocks();
    mocks.resolveCorsOrigin.mockReturnValue("https://pharos.watch");
    mocks.handleCorsPreflight.mockReturnValue(null);
    mocks.handleMaintenanceMode.mockReturnValue(null);
    mocks.evaluateTelegramIngressAbuseGate.mockImplementation(async (request: Request) => ({ request, response: null }));
    mocks.evaluateAccessGate.mockResolvedValue({ isAdmin: false, isSiteProxy: false, apiKey: null, requestLane: "public-api", response: null });
    mocks.createRequestSourceRecorder.mockReturnValue(mocks.recordRequestSource);
    mocks.resolveRoute.mockReturnValue({ methodValidation: null, routeMatch: { dependencies: [], methods: ["GET"], handle: vi.fn() } });
    mocks.buildRouteContext.mockReturnValue({ routeContext: true });
    mocks.addCorsHeaders.mockImplementation((r: Response) => r);
    const routed = new Response(JSON.stringify({ ok: true }), jsonInit(200));
    const edgeCtx = { cacheKey: new Request(API_URL), skipCache: false };
    mocks.evaluateCachedPublicApiReadFastGate.mockResolvedValue(keyedAccess(123, 120));
    mocks.readEdgeCache.mockResolvedValue(null);
    mocks.createEdgeCacheContext.mockReturnValue(edgeCtx);
    mocks.route.mockResolvedValue(routed);
    expect(await dispatch(API_URL, { headers: { "X-API-Key": "ph_live_0123456789abcdef_mockSecretValue1234567890" } })).toBe(routed);
    expect(mocks.readEdgeCache).toHaveBeenCalledTimes(1);
    expect(mocks.readEdgeCache).toHaveBeenCalledWith(edgeCtx);
    expect(mocks.evaluateAccessGate).toHaveBeenCalledOnce();
    expect(mocks.route).toHaveBeenCalledOnce();
    expect(mocks.checkCachedPublicApiReadFastRateLimit).not.toHaveBeenCalled();
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
  });

  it.each([false, true])("enforces the fast limiter before serving authenticated cache hits (blocked=%s)", async (blocked) => {
    mocks.evaluateCachedPublicApiReadFastGate.mockResolvedValue(keyedAccess(123, 120));
    const hit = new Response("cached");
    const cancel = vi.spyOn(hit.body!, "cancel").mockRejectedValue(new Error("closed"));
    mocks.readEdgeCache.mockResolvedValue(hit);
    mocks.checkCachedPublicApiReadFastRateLimit.mockReturnValue(blocked ? new Response("limited", { status: 429 }) : null);
    mockCorsHeaders();
    const res = await dispatch(API_URL, { headers: { "X-API-Key": "cached-key" } });
    expect([res.status, await res.text(), res.headers.get("Access-Control-Allow-Origin"), res.headers.get("X-RateLimit-Limit")])
      .toEqual([blocked ? 429 : 200, blocked ? "limited" : "cached", "https://pharos.watch", "120"]);
    expect(cancel).toHaveBeenCalledTimes(Number(blocked));
    expect(mocks.checkCachedPublicApiReadFastRateLimit).toHaveBeenCalledOnce();
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.createRequestSourceRecorder).toHaveBeenCalledWith(expect.objectContaining({ apiKeyId: 123, apiKeyThrottled: blocked }));
    expect(mocks.addCorsHeaders).toHaveBeenCalledOnce();
    expect(mocks.evaluateAccessGate).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
  });

  it("handles 404s, bare host redirects, robots.txt, and retired /api/report-cards 410s", async () => {
    mocks.resolveRoute.mockReturnValue(null);
    expect((await dispatch("https://api.pharos.watch/api/not-real")).status).toBe(404);
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.notFoundResponse).toHaveBeenCalledOnce();
    expect(mocks.route).not.toHaveBeenCalled();

    for (const method of ["GET", "HEAD"] as const) {
      mocks.notFoundResponse.mockClear(); mocks.recordRequestSource.mockClear(); mocks.route.mockClear();
      const redir = await dispatch("https://api.pharos.watch/", { method });
      expect([redir.status, redir.headers.get("Location")]).toEqual([301, "https://pharos.watch/api/"]);
      expect(mocks.notFoundResponse).not.toHaveBeenCalled();
      expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
      expect(mocks.route).not.toHaveBeenCalled();
      const robots = await dispatch("https://api.pharos.watch/robots.txt", { method });
      expect([robots.status, robots.headers.get("Content-Type"), await robots.text()])
        .toEqual([200, "text/plain; charset=utf-8", method === "GET" ? "User-agent: *\nAllow: /api/og/\nAllow: /api/badge/\nDisallow: /\n" : ""]);
    }

    for (const [url, method] of [
      ["https://api.pharos.watch/", "POST"], ["https://site-api.pharos.watch/", "GET"],
      ["https://api.pharos.watch/robots.txt", "POST"], ["https://site-api.pharos.watch/robots.txt", "GET"],
      ["https://pharos.watch/robots.txt", "GET"], ["https://api.pharos.watch/api/report-cards", "POST"],
      ["https://api.pharos.watch/api/report-cards", "HEAD"], ["https://api.pharos.watch/api/report-cards/", "GET"],
      ["https://api.pharos.watch/api/report-cards/old", "GET"], ["https://pharos.watch/api/report-cards", "GET"],
      ["https://site-api.pharos.watch/api/report-cards", "GET"], ["https://ops-api.pharos.watch/api/report-cards", "GET"],
    ] as const) {
      mocks.notFoundResponse.mockClear();
      expect((await dispatch(url, { method })).status).toBe(404);
      expect(mocks.notFoundResponse).toHaveBeenCalledOnce();
    }

    mockCorsHeaders();
    mocks.evaluateAccessGate.mockClear(); mocks.recordRequestSource.mockClear(); mocks.addCorsHeaders.mockClear();
    mocks.notFoundResponse.mockClear(); mocks.route.mockClear(); mocks.writeEdgeCache.mockClear();
    const gone = await dispatch("https://api.pharos.watch/api/report-cards");
    expect([gone.status, gone.headers.get("Cache-Control"), gone.headers.get("Access-Control-Allow-Origin")])
      .toEqual([410, "no-store", "https://pharos.watch"]);
    expect(await gone.json()).toEqual({
      error: "Endpoint retired", reason: "endpoint_retired", replacement: "/api/report-cards/v9",
      documentation: "https://pharos.watch/api/reference/#safety-score-availability",
    });
    expect(mocks.evaluateAccessGate).toHaveBeenCalledOnce();
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.addCorsHeaders).toHaveBeenCalledOnce();
    expect(mocks.notFoundResponse).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
    expect(mocks.writeEdgeCache).not.toHaveBeenCalled();

    for (const status of [401, 429, 503] as const) {
      mocks.resolveRoute.mockClear();
      const gateRes = new Response(JSON.stringify({ error: "denied" }), { status });
      mocks.evaluateAccessGate.mockResolvedValueOnce({ isAdmin: false, isSiteProxy: false, apiKey: null, requestLane: "public-api", response: gateRes });
      expect(await dispatch("https://api.pharos.watch/api/report-cards")).toBe(gateRes);
      expect(mocks.resolveRoute).not.toHaveBeenCalled();
    }
  });

  it("writes edge cache on success, strips forged ops-api email header, and serves warm /api/badge/ cache before gate", async () => {
    const routed = new Response(JSON.stringify({ ok: true }), jsonInit(200));
    const edgeCtx = { cacheKey: new Request(API_URL), skipCache: false };
    const routeCtx = { hydrated: true };
    const resolved = { methodValidation: null, routeMatch: { dependencies: ["coingeckoApiKey"], methods: ["GET"], handle: vi.fn() } };
    const ctx = makeCtx();
    mocks.createEdgeCacheContext.mockReturnValue(edgeCtx);
    mocks.buildRouteContext.mockReturnValue(routeCtx);
    mocks.resolveRoute.mockReturnValue(resolved);
    mocks.route.mockResolvedValue(routed);
    expect(await handleHttpRequestImpl(new Request(API_URL), makeEnv(), ctx)).toBe(routed);
    expect(mocks.route).toHaveBeenCalledWith(routeCtx, resolved);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.writeEdgeCache).toHaveBeenCalledWith(edgeCtx, routed, ctx);
    expect(mocks.addCorsHeaders).toHaveBeenCalledWith(routed, "https://pharos.watch", "/api/stablecoins", "api.pharos.watch");

    mocks.evaluateAccessGate.mockClear();
    await dispatch("https://ops-api.pharos.watch/api/api-keys", { headers: { "Cf-Access-Authenticated-User-Email": "forged@example.com" } });
    const gated = mocks.evaluateAccessGate.mock.calls[0][0] as Request;
    expect(gated.headers.has("Cf-Access-Authenticated-User-Email")).toBe(false);
    expect(mocks.buildRouteContext).toHaveBeenCalledWith(expect.objectContaining({ request: gated }));

    mocks.evaluateAccessGate.mockClear(); mocks.recordRequestSource.mockClear(); mocks.route.mockClear();
    const cachedBadge = new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, s-maxage=300, max-age=60", Date: new Date().toUTCString() } });
    const head = new Response("<svg/>");
    mocks.readEdgeCache.mockResolvedValueOnce(cachedBadge).mockResolvedValueOnce(head);
    expect((await dispatch("https://api.pharos.watch/api/badge/usdc-circle.svg")).status).toBe(200);
    expect(mocks.evaluateAccessGate).not.toHaveBeenCalled();
    expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
    expect(mocks.route).not.toHaveBeenCalled();
    expect(mocks.addCorsHeaders).toHaveBeenCalledWith(cachedBadge, "https://pharos.watch", "/api/badge/usdc-circle.svg", "api.pharos.watch");
    expect((await dispatch("https://api.pharos.watch/api/badge/usdc-circle.svg", { method: "HEAD" })).body).toBeNull();
    expect(head.bodyUsed).toBe(true);
  });

  it.each([[false, true, false], [true, true, true], [false, false, true]])(
    "marks MCP denied=%s billable=%s as throttled=%s and forwards MCP CORS path on early returns",
    async (denied, billable, expected) => {
      const mcp = () => new Request("https://api.pharos.watch/api/mcp", { method: "POST", headers: { "X-API-Key": "free-key" } });
      mocks.evaluateAccessGate.mockResolvedValue({ ...keyedAccess(456, 60), billable });
      mocks.route.mockResolvedValue(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: denied } }), jsonInit(200)));
      mocks.isMcpPlanDeniedResponse.mockReturnValue(denied);
      mocks.recordRequestSource.mockClear();
      expect((await dispatch(mcp())).status).toBe(200);
      expect(mocks.recordRequestSource).toHaveBeenCalledOnce();
      expect(mocks.createRequestSourceRecorder).toHaveBeenCalledWith(expect.objectContaining({ apiKeyId: 456, apiKeyThrottled: expected }));
      expect(mocks.addCorsHeaders).toHaveBeenCalledWith(expect.anything(), "https://pharos.watch", "/api/mcp", "api.pharos.watch");
      for (const status of [503, 401, 429] as const) {
        mocks.addCorsHeaders.mockClear();
        const err = new Response("{}", jsonInit(status));
        if (status === 503) mocks.handleMaintenanceMode.mockReturnValueOnce(err);
        else mocks.evaluateAccessGate.mockResolvedValueOnce({ isAdmin: false, isSiteProxy: false, apiKey: null, requestLane: "public-api", response: err });
        await dispatch(mcp());
        expect(mocks.addCorsHeaders).toHaveBeenCalledWith(err, "https://pharos.watch", "/api/mcp", "api.pharos.watch");
      }
    },
  );
});
