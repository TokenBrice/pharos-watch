import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { ENDPOINT_DEFINITIONS } from "@shared/lib/api-endpoints/definitions";
import { STATIC_ENDPOINT_ROUTE_DEFINITIONS } from "@shared/lib/api-endpoints/selectors";
import type { FullRouteContext, StaticRouteDefinition } from "../shared";
import { runAdminJob } from "../../lib/admin-job";

const handlers = vi.hoisted(() => ({
  dews: vi.fn(async () => Response.json({ ok: true })),
  remediate: vi.fn(async () => Response.json({ ok: true })),
}));
const moduleLoads = vi.hoisted(() => ({
  dews: vi.fn(),
  remediate: vi.fn(),
  status: vi.fn(),
  apiKeys: vi.fn(),
}));

vi.mock("../../api/status", () => {
  moduleLoads.status();
  return {};
});
vi.mock("../../api/api-keys", () => {
  moduleLoads.apiKeys();
  return {};
});
vi.mock("../../api/backfill-dews", () => {
  moduleLoads.dews();
  return {
    handleBackfillDEWS: ({ request, url }: { request?: Request; url: URL }) =>
      runAdminJob({ request, url, parseBody: true }, () => handlers.dews()),
  };
});
vi.mock("../../api/remediate-blacklist-amount-gaps", () => {
  moduleLoads.remediate();
  return {
    handleRemediateBlacklistAmountGapsTrusted: handlers.remediate,
  };
});

import { route as dispatch } from "../../router";
import { handleMaintenanceMode } from "../../handlers/http/gates";
import { createWorkerEnv } from "../../test-helpers/__shared/worker-env";
import { ADMIN_STATIC_ROUTES } from "../admin-routes";
import { getRouteMatch, ROUTER_STATIC_PATHS } from "../registry";
import { defineLazyStaticRoute } from "../shared";

const execCtx = {
  waitUntil: (_promise: Promise<unknown>) => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const unusedDb = {} as D1Database;

function findRoute(key: string): StaticRouteDefinition {
  const route = ADMIN_STATIC_ROUTES.find((candidate) => candidate.endpoint.key === key);
  if (!route) throw new Error(`Missing route ${key}`);
  return route;
}

function makeContext(
  route: StaticRouteDefinition,
  options: {
    db?: D1Database;
    method?: "GET" | "POST";
    trustedAdmin?: boolean;
    adminHeader?: boolean;
    idempotencyKey?: string;
    body?: string;
  } = {},
): FullRouteContext {
  const method = options.method ?? "POST";
  const headers = new Headers();
  if (method === "POST" && options.adminHeader !== false) headers.set("X-Pharos-Admin", "1");
  if (options.idempotencyKey) headers.set("Idempotency-Key", options.idempotencyKey);
  if (options.body != null) headers.set("Content-Type", "application/json");
  const url = new URL(`https://ops-api.pharos.watch${route.endpoint.path}`);
  return {
    db: options.db ?? unusedDb,
    execCtx,
    request: new Request(url, { method, headers, body: options.body }),
    trustedAdmin: options.trustedAdmin ?? false,
    url,
  };
}

async function expectNoStoreJson(response: Response, status: number, body: unknown): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/json");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual(body);
}

describe("admin route boundary contract", () => {
  it("registers every static path and keeps all admin bindings together", () => {
    expect([...ROUTER_STATIC_PATHS].sort()).toEqual(STATIC_ENDPOINT_ROUTE_DEFINITIONS.map(({ path }) => path).sort());
    expect(ADMIN_STATIC_ROUTES.map(({ endpoint }) => endpoint.key).sort()).toEqual(
      STATIC_ENDPOINT_ROUTE_DEFINITIONS.filter(({ adminRequired }) => adminRequired).map(({ key }) => key).sort(),
    );
  });

  it.each([
    ["an idempotent", "remediate-blacklist-amount-gaps", "remediate"],
    ["a conditional-idempotency", "backfill-dews", "dews"],
  ] as const)("rejects %s route with the exact 401 before importing its endpoint module", async (_routeClass, key, load) => {
    vi.resetModules();
    moduleLoads[load].mockClear();
    const { ADMIN_STATIC_ROUTES } = await import("../admin-routes");
    const route = ADMIN_STATIC_ROUTES.find((candidate) => candidate.endpoint.key === key);
    if (!route) throw new Error(`Missing route ${key}`);

    const response = await route.handler(makeContext(route, { method: "POST" }));

    await expectNoStoreJson(response, 401, { error: "Unauthorized" });
    expect(moduleLoads[load]).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/status", "GET", "status"],
    ["/api/api-keys", "POST", "apiKeys"],
    ["/api/api-keys/7/rotate", "POST", "apiKeys"],
  ] as const)("rejects cross-site requests before loading %s", async (path, method, load) => {
    vi.resetModules();
    moduleLoads[load].mockClear();
    const { getRouteMatch } = await import("../registry");
    const url = new URL(path, "https://ops-api.pharos.watch");
    const request = new Request(url, { method, headers: { "Sec-Fetch-Site": "cross-site", "X-Pharos-Admin": "1" } });
    const response = await getRouteMatch(path)!.handle({ db: unusedDb, execCtx, request, trustedAdmin: true, url });
    await expectNoStoreJson(response, 403, { error: "Cross-site admin request refused; use the ops UI or paste the URL." });
    expect(moduleLoads[load]).not.toHaveBeenCalled();
  });

  it("preserves the exact unauthorized response for conditional-idempotency reads", async () => {
    const route = findRoute("backfill-dews");

    const response = await route.handler(makeContext(route, { method: "GET" }));

    await expectNoStoreJson(response, 401, { error: "Unauthorized" });
  });

  it("rejects a mutation missing the admin header before loading its handler", async () => {
    const route = findRoute("remediate-blacklist-amount-gaps");
    const callsBefore = handlers.remediate.mock.calls.length;

    const response = await route.handler(makeContext(route, { trustedAdmin: true, adminHeader: false }));

    await expectNoStoreJson(response, 403, {
      error: "Missing required X-Pharos-Admin header; refusing mutation.",
    });
    expect(handlers.remediate).toHaveBeenCalledTimes(callsBefore);
  });

  it("owns malformed-body handling and no-store headers for parsed admin jobs", async () => {
    const route = findRoute("backfill-dews");

    const response = await route.handler(makeContext(route, { trustedAdmin: true, body: "{" }));

    await expectNoStoreJson(response, 400, { error: "Invalid JSON body" });
    expect(handlers.dews).not.toHaveBeenCalled();
  });

  it("owns the thrown-error boundary and no-store header", async () => {
    const route = findRoute("remediate-blacklist-amount-gaps");
    handlers.remediate.mockRejectedValueOnce(new Error("sensitive database detail"));

    const db = mockD1([{ match: "INSERT INTO admin_action_audit", rows: [] }]);
    const response = await dispatch(makeContext(route, { trustedAdmin: true, db }))!;

    await expectNoStoreJson(response, 500, { error: "Internal Server Error" });
  });

  it.each(["POST", "DELETE"])("keeps thrown dynamic admin %s failures uncached", async (method) => {
    const url = new URL("https://ops-api.pharos.watch/api/api-keys/7/deactivate");
    const request = new Request(url, { method, headers: { "X-Pharos-Admin": "1" } });
    // Exercise the post-validation boundary without exposing a new DELETE endpoint.
    const response = await dispatch({ url, request, db: unusedDb, execCtx, trustedAdmin: true }, {
      methodValidation: null,
      routeMatch: { dependencies: [], methods: ["POST"], handle: async () => { throw new Error("failed"); } },
    });
    await expectNoStoreJson(response, 500, { error: "Internal Server Error" });
  });

  // ADR-27: every mutatingAdmin endpoint reserves a distinct idempotency action
  // before any other D1 statement; the refusing D1 stops before any handler body.
  it("reserves an idempotency key first on every mutatingAdmin endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const mutating = ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.mutatingAdmin);
    const actions = new Set<unknown>();
    try {
      for (const { key, path } of mutating) {
        const calls: unknown[][] = [];
        const refuse = () => { throw new Error("refused"); };
        const db = { prepare: (sql: string) => ({ bind: (...args: unknown[]) => {
          calls.push([sql.trim(), ...args]);
          return { run: refuse, first: refuse, all: refuse };
        } }) } as unknown as D1Database;
        const url = new URL(`https://ops-api.pharos.watch${path}`);
        const request = new Request(url, { method: "POST", headers: { "X-Pharos-Admin": "1", "Idempotency-Key": key }, body: "{}" });
        await dispatch({ db, execCtx, request, trustedAdmin: true, url, internalProbe: "status-self-check" });
        expect([String(calls[0]?.[0]).split("\n")[0], calls[0]?.[2]], key)
          .toEqual(["INSERT OR IGNORE INTO admin_idempotency_keys", key]);
        actions.add(calls[0]?.[1]);
      }
      expect(actions.size).toBe(mutating.length);
    } finally {
      quiet.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("replays an always-idempotent route once with X-Idempotent-Replay and no-store", async () => {
    const route = findRoute("remediate-blacklist-amount-gaps");
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE admin_idempotency_keys (action TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, response_status INTEGER NOT NULL, response_body TEXT NOT NULL, created_at INTEGER NOT NULL, reservation_owner TEXT, reservation_generation INTEGER NOT NULL DEFAULT 0, execution_started_at INTEGER, PRIMARY KEY (action, idempotency_key))");
      const opts = { db: createSqliteD1(sqlite), trustedAdmin: true, idempotencyKey: "route-replay-contract" } as const;
      const before = handlers.remediate.mock.calls.length;
      const [first, replay] = [await route.handler(makeContext(route, opts)), await route.handler(makeContext(route, opts))];
      expect([first.status, first.headers.get("X-Idempotent-Replay"), first.headers.get("Cache-Control")]).toEqual([200, "false", "no-store"]);
      expect([replay.status, replay.headers.get("X-Idempotent-Replay"), replay.headers.get("Cache-Control")]).toEqual([200, "true", "no-store"]);
      expect(handlers.remediate).toHaveBeenCalledTimes(before + 1);
    } finally { sqlite.close(); }
  });

  it("applies no-store to successful conditional-idempotency reads", async () => {
    const route = findRoute("backfill-dews");

    const response = await route.handler(makeContext(route, { method: "GET", trustedAdmin: true, idempotencyKey: "preview-no-reservation" }));

    await expectNoStoreJson(response, 200, { ok: true });
  });

  it("does not consume an idempotency key when a lazy admin loader rejects, but retains execution_unknown for handler throws", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      sqlite.exec("CREATE TABLE admin_idempotency_keys (action TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, response_status INTEGER NOT NULL, response_body TEXT NOT NULL, created_at INTEGER NOT NULL, reservation_owner TEXT, reservation_generation INTEGER NOT NULL DEFAULT 0, execution_started_at INTEGER, PRIMARY KEY (action, idempotency_key))");
      const db = createSqliteD1(sqlite);
      let failLoad = true;
      let throwInHandler = false;
      const handlerSpy = vi.fn(async () => {
        if (throwInHandler) throw new Error("handler boom");
        return Response.json({ ok: true });
      });
      const lazyRoute = defineLazyStaticRoute("remediate-blacklist-amount-gaps", async () => {
        if (failLoad) throw new Error("chunk load failed");
        return handlerSpy;
      });
      const opts = { db, trustedAdmin: true, idempotencyKey: "lazy-loader-retry-key" } as const;
      const routeMatch = { endpoint: lazyRoute.endpoint, dependencies: [], methods: lazyRoute.endpoint.methods, handle: lazyRoute.handler };

      const failedImport = await dispatch({ ...makeContext(lazyRoute, opts), internalProbe: "status-self-check" }, { methodValidation: null, routeMatch });
      await expectNoStoreJson(failedImport, 500, { error: "Internal Server Error" });
      expect(handlerSpy).not.toHaveBeenCalled();

      failLoad = false;
      const retried = await dispatch({ ...makeContext(lazyRoute, opts), internalProbe: "status-self-check" }, { methodValidation: null, routeMatch });
      expect([retried.status, retried.headers.get("X-Idempotent-Replay"), retried.headers.get("Cache-Control")]).toEqual([200, "false", "no-store"]);
      expect(handlerSpy).toHaveBeenCalledTimes(1);

      // Handler throw after loader succeeds still locks the key as terminal execution_unknown.
      throwInHandler = true;
      const opts2 = { db, trustedAdmin: true, idempotencyKey: "handler-throw-terminal-key" } as const;
      const firstThrow = await dispatch({ ...makeContext(lazyRoute, opts2), internalProbe: "status-self-check" }, { methodValidation: null, routeMatch });
      const secondTry = await dispatch({ ...makeContext(lazyRoute, opts2), internalProbe: "status-self-check" }, { methodValidation: null, routeMatch });
      expect([firstThrow.status, secondTry.status, secondTry.headers.get("X-Idempotent-Replay")]).toEqual([503, 503, "true"]);
    } finally {
      quiet.mockRestore();
      sqlite.close();
    }
  });

  it("logs dynamic admin uncaught errors under a stable routeKey instead of raw path with ID", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const path = "/api/api-keys/7/deactivate";
      const match = getRouteMatch(path)!;
      expect(match.routeKey).toBe("api-key-deactivate");
      const url = new URL(`https://ops-api.pharos.watch${path}`);
      const request = new Request(url, { method: "POST", headers: { "X-Pharos-Admin": "1" } });
      const response = await dispatch({ url, request, db: unusedDb, execCtx, trustedAdmin: true }, {
        methodValidation: null,
        routeMatch: { ...match, handle: async () => { throw new Error("boom"); } },
      });
      await expectNoStoreJson(response, 500, { error: "Internal Server Error" });
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain('"route":"api-key-deactivate"');
      expect(logged).not.toContain('"/api/api-keys/7/deactivate"');
    } finally {
      errSpy.mockRestore();
    }
  });

  it.each(["/api/status", "/api/api-keys/7/rotate"])("sets Cache-Control: no-store on maintenance 503 for %s", (path) => {
    const req = new Request(`https://ops-api.pharos.watch${path}`, { method: "GET" });
    const res = handleMaintenanceMode(req, createWorkerEnv({ MAINTENANCE_MODE: "true" }));
    expect(res?.status).toBe(503);
    expect(res?.headers.get("Cache-Control")).toBe("no-store");
  });
});
