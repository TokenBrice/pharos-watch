import { afterEach, describe, expect, it, vi } from "vitest";
import { ENDPOINT_DEFINITIONS } from "@shared/lib/api-endpoints";
import { STRICT_CONTRACT_PATHS_LIST } from "@shared/lib/api-endpoints";
import { isMutatingAdminGetAllowed } from "@shared/lib/api-endpoints/validation";
import { route, resolveRoute } from "../../router";
import { ROUTER_STATIC_PATHS } from "../../routes/registry";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { routeContextFactory } from "../../test-helpers/__shared/routes";
import { makeAsset } from "../../test-helpers/__shared/fixtures";

// This suite verifies route registration and method/auth behavior. Handler-level
// D1 contracts are covered by the dedicated endpoint suites, so D1 is incidental
// setup for this broad router sweep.
const db = mockD1([{ match: "", rows: [], allowUnused: true }]);
const pendingWork: Promise<unknown>[] = [];
afterEach(async () => {
  await Promise.all(pendingWork.splice(0));
});
const execCtx = {
  waitUntil: (promise: Promise<unknown>) => { pendingWork.push(promise); },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const makeRouteCtx = routeContextFactory({ db, execCtx });


describe("router contract: strict frontend paths are routable", () => {
  it("retains strict site-only routes in router coverage outside the public smoke lane", () => {
    const endpoints = ENDPOINT_DEFINITIONS.filter(
      (endpoint) => endpoint.strictContract && endpoint.publicApiAccess === "site-only",
    );
    expect(endpoints.length).toBeGreaterThan(0);
    for (const endpoint of endpoints) {
      expect(STRICT_CONTRACT_PATHS_LIST).toContain(endpoint.path);
      // The only dynamic strict site transport uses the canonical asset id.
      // Fail closed if a future parameter family needs its own routing fixture.
      const path = endpoint.path.replace(/:id\b/g, "usdt-tether");
      expect(path, endpoint.key).not.toMatch(/:[a-z]/i);
      const resolved = resolveRoute(new URL(path, "https://site-api.pharos.watch"), "GET");
      expect(resolved, endpoint.key).not.toBeNull();
      expect(resolved?.methodValidation, endpoint.key).toBeNull();
      expect(resolved?.routeMatch.methods, endpoint.key).toContain("GET");
    }
  });

  it.each(["PUT", "DELETE", "PATCH"])("returns Allow POST for %s on a POST-only endpoint", async (method) => {
    const url = new URL("https://api.pharos.watch/api/feedback");
    const response = await route(makeRouteCtx({ url, request: new Request(url, { method }) }));
    expect(response!.status).toBe(405);
    expect(response!.headers.get("Allow")).toBe("POST");
  });


  it("exposes the free dependency graph as a strict GET contract and rejects writes", () => {
    const path = "/api/dependency-graph/v1";
    expect(STRICT_CONTRACT_PATHS_LIST).toContain(path);
    const resolved = resolveRoute(new URL(`https://api.pharos.watch${path}`), "GET");
    expect(resolved?.routeMatch.endpoint).toMatchObject({
      key: "dependency-graph-v1",
      publicApiAccess: "exempt",
      siteDataAccess: "allowed",
      methods: ["GET"],
    });
    expect(resolveRoute(new URL(`https://api.pharos.watch${path}`), "POST")?.methodValidation).toEqual({
      message: "Method not allowed",
      allowedMethods: ["GET"],
    });
  });

  it("exposes generation-bound scenarios as a free uncached GET contract and rejects writes", () => {
    const path = "/api/dependency-scenarios/v1";
    expect(STRICT_CONTRACT_PATHS_LIST).toContain(path);
    const resolved = resolveRoute(new URL(`https://api.pharos.watch${path}`), "GET");
    expect(resolved?.routeMatch.endpoint).toMatchObject({
      key: "dependency-scenarios",
      publicApiAccess: "exempt",
      siteDataAccess: "allowed",
      cacheBypass: true,
      methods: ["GET"],
    });
    expect(resolveRoute(new URL(`https://api.pharos.watch${path}`), "POST")?.methodValidation).toEqual({
      message: "Method not allowed",
      allowedMethods: ["GET"],
    });
  });

  it("returns null for unknown paths", () => {
    const result = route(makeRouteCtx({ url: new URL("https://api.pharos.watch/api/definitely-not-real") }));
    expect(result).toBeNull();
  });

  it("routes public snapshot date and coin URLs through dynamic descriptors", async () => {
    const urls = [
      new URL("https://api.pharos.watch/api/snapshots/2026-05-16.json"),
      new URL("https://api.pharos.watch/api/snapshot/2026-05-16/stablecoin/usdt-tether"),
    ];

    for (const url of urls) {
      const resolved = resolveRoute(url, "GET");
      expect(resolved).not.toBeNull();
      expect(resolved).toMatchObject({
        methodValidation: null,
        routeMatch: {
          dependencies: [],
          methods: ["GET"],
          handle: expect.any(Function),
        },
      });

      const sentinel = vi.fn(async () => new Response(null, { status: 204 }));
      resolved!.routeMatch = { ...resolved!.routeMatch, handle: sentinel };
      const response = await route(makeRouteCtx({
        url,
        request: new Request(url.toString()),
      }), resolved);
      expect(response).not.toBeNull();
      expect(response!.status).toBe(204);
      expect(sentinel).toHaveBeenCalledOnce();
    }
  });

  it("preserves intentional non-JSON dynamic OG responses", async () => {
    const malformedOgPath = "https://api.pharos.watch/api/og/v2/scorecard/%E0%A4%A";
    const response = await route(makeRouteCtx({
      url: new URL(malformedOgPath),
      request: new Request(malformedOgPath),
    }));
    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
    expect(response!.headers.get("Content-Type")).toBe("text/plain");
    await expect(response!.text()).resolves.toBe("Malformed URI");
  });

  it.each(["usdt-tether", "%75sdt-tether", "usdt%2dtether", "%2575sdt-tether", "usdt%2Ftether"])("admits only canonical dynamic ids: %s", async (id) => {
    const coinDb = mockD1([{ match: "FROM cache", rows: [{ key: "stablecoins", updated_at: Math.floor(Date.now() / 1000),
      value: JSON.stringify({ peggedAssets: [makeAsset({ id: "usdt-tether" })] }) }] }]);
    const url = new URL(`https://api.pharos.watch/api/stablecoin-summary/${id}`);
    const response = await route(makeRouteCtx({ db: coinDb, url, request: new Request(url) }));
    expect(response?.status).toBe(id === "usdt-tether" ? 200 : 404);
    if (id === "usdt-tether") expect(await response!.json()).toMatchObject({ id });
    else expect(coinDb.getHistory()).toHaveLength(0);
  });

  it("rejects non-GET/HEAD methods on dynamic OG routes before entering the renderer", async () => {
    const malformedOgPath = "https://api.pharos.watch/api/og/v2/scorecard/%E0%A4%A";
    const response = await route(makeRouteCtx({
      url: new URL(malformedOgPath),
      request: new Request(malformedOgPath, { method: "POST" }),
    }));

    expect(response).not.toBeNull();
    expect(response!.status).toBe(405);
    expect(response!.headers.get("Allow")).toBe("GET, HEAD");
    expect(response!.headers.get("Content-Type")).toContain("application/json");
    await expect(response!.json()).resolves.toEqual({ error: "Method not allowed" });
  });

  it("keeps router static paths registered in endpoint definitions", () => {
    const registeredPaths = new Set(ENDPOINT_DEFINITIONS.map((endpoint) => endpoint.path));

    for (const path of ROUTER_STATIC_PATHS) {
      expect(
        registeredPaths.has(path),
        `expected ${path} to be present in ENDPOINT_DEFINITIONS`,
      ).toBe(true);
    }
  });

  it("keeps endpoint registry and router behavior aligned", async () => {
    for (const endpoint of ENDPOINT_DEFINITIONS) {
      if (endpoint.path.includes(":") && !endpoint.probePath) {
        continue;
      }

      const path = endpoint.probePath ?? endpoint.path;
      for (const method of endpoint.methods) {
        const request = new Request(`https://api.pharos.watch${path}`, {
          method,
          headers: method === "POST" ? { "X-Pharos-Admin": "1" } : undefined,
        });
        const url = new URL(`https://api.pharos.watch${path}`);
        const resolved = resolveRoute(url, method);
        expect(resolved, `expected route for ${method} ${path}`).not.toBeNull();
        const sentinel = vi.fn(async () => new Response(null, { status: 204 }));
        if (resolved && !endpoint.adminRequired) {
          resolved.routeMatch = { ...resolved.routeMatch, handle: sentinel };
        }

        const response = await route(makeRouteCtx({
          url,
          request,
        }), resolved);
        expect(response, `expected route for ${method} ${path}`).not.toBeNull();

        if (
          method === "GET"
          && endpoint.mutatingAdmin
          && !isMutatingAdminGetAllowed(new URL(`https://api.pharos.watch${path}`))
        ) {
          expect(response!.status).toBe(405);
        } else if (endpoint.adminRequired) {
          expect(response!.status).toBe(401);
        } else {
          expect(response!.status).toBe(204);
          expect(sentinel).toHaveBeenCalledOnce();
        }
      }
    }
  });

  it("enforces mutating admin GET restrictions with path-specific preview exceptions", async () => {
    for (const endpoint of ENDPOINT_DEFINITIONS.filter((item) => item.mutatingAdmin)) {
      const path = endpoint.path;
      const getResult = await route(makeRouteCtx({
        url: new URL(`https://api.pharos.watch${path}`),
        request: new Request(`https://api.pharos.watch${path}`, { method: "GET" }),
      }));
      expect(getResult, `expected GET route resolution for ${path}`).not.toBeNull();

      if (path === "/api/backfill-dews") {
        expect(getResult!.status).not.toBe(405);
        const repairPreview = await route(makeRouteCtx({
          url: new URL("https://api.pharos.watch/api/backfill-dews?repair=refresh-current&dry-run=true"),
          request: new Request("https://api.pharos.watch/api/backfill-dews?repair=refresh-current&dry-run=true", { method: "GET" }),
        }));
        expect(repairPreview).not.toBeNull();
        expect(repairPreview!.status).not.toBe(405);

        const forbiddenRepairGet = await route(makeRouteCtx({
          url: new URL("https://api.pharos.watch/api/backfill-dews?repair=refresh-current"),
          request: new Request("https://api.pharos.watch/api/backfill-dews?repair=refresh-current", { method: "GET" }),
        }));
        expect(forbiddenRepairGet).not.toBeNull();
        expect(forbiddenRepairGet!.status).toBe(405);
      } else {
        expect(getResult!.status).toBe(405);
      }

      if (endpoint.methods.includes("POST")) {
        const postResult = await route(makeRouteCtx({
          url: new URL(`https://api.pharos.watch${path}`),
          request: new Request(`https://api.pharos.watch${path}`, { method: "POST" }),
        }));
        expect(postResult).not.toBeNull();
        expect(postResult!.status).not.toBe(405);
      }
    }
  });

  it("keeps the dynamic API key admin routes aligned with shared method/auth rules", async () => {
    const postPath = "https://api.pharos.watch/api/api-keys/7/rotate";
    const postResult = await route(makeRouteCtx({
      url: new URL(postPath),
      request: new Request(postPath, { method: "POST", headers: { "X-Pharos-Admin": "1" } }),
    }));
    expect(postResult).not.toBeNull();
    expect(postResult!.status).toBe(401);

    const getResult = await route(makeRouteCtx({
      url: new URL(postPath),
      request: new Request(postPath, { method: "GET" }),
    }));
    expect(getResult).not.toBeNull();
    expect(getResult!.status).toBe(405);
  });

  it("returns a router-level JSON 500 when an unwrapped route handler throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.resetModules();
    vi.doMock("../../routes/registry", () => ({
      getRouteMatch: () => ({
        dependencies: [],
        methods: ["GET"],
        handle: async () => {
          throw new Error("boom");
        },
      }),
    }));

    try {
      const { route: routeWithMock } = await import("../../router");
      const response = await routeWithMock(makeRouteCtx({
        url: new URL("https://api.pharos.watch/api/health"),
      }));
      expect(response).not.toBeNull();
      expect(response!.status).toBe(500);
      expect(response!.headers.get("Content-Type")).toBe("application/json");
      await expect(response!.json()).resolves.toEqual({ error: "Internal Server Error" });
      const [payload] = consoleError.mock.calls[consoleError.mock.calls.length - 1] ?? [];
      expect(JSON.parse(String(payload))).toMatchObject({
        scope: "http",
        level: "error",
        event: "route_handler_error",
        route: "/api/health",
        errorName: "Error",
        errorMessage: "boom",
      });
    } finally {
      vi.doUnmock("../../routes/registry");
      vi.resetModules();
      consoleError.mockRestore();
    }
  });
});
