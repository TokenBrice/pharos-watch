import { describe, expect, it } from "vitest";
import { DYNAMIC_ENDPOINT_DESCRIPTORS } from "@shared/lib/api-endpoints/dynamic";
import { ENDPOINT_DEFINITIONS } from "@shared/lib/api-endpoints/definitions";
import { isMutatingAdminGetAllowed } from "@shared/lib/api-endpoints/validation";
import { route } from "../../router";
import { getRouteMatch } from "../../routes/registry";
import { runAdminRoute } from "../../lib/route-wrappers";
import { routeContextFactory } from "../../test-helpers/__shared/routes";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";

mockFetch([], { requireMatch: true });

const db = mockD1([
  {
    match: "INSERT INTO admin_action_audit",
    rows: [],
  },
]);
const execCtx = {
  waitUntil: (_promise: Promise<unknown>) => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const makeRouteCtx = routeContextFactory({ db, execCtx });

/** Synthetic placeholders that satisfy each dynamic admin pattern's parameter constraints. */
const DYNAMIC_ADMIN_PROBE_PATHS: Record<string, string> = {
  "api-key-update": "/api/api-keys/7/update",
  "api-key-deactivate": "/api/api-keys/7/deactivate",
  "api-key-rotate": "/api/api-keys/7/rotate",
};

interface AdminProbeCase {
  label: string;
  path: string;
  method: "GET" | "POST";
}

function buildStaticAdminCases(): AdminProbeCase[] {
  const cases: AdminProbeCase[] = [];
  for (const endpoint of ENDPOINT_DEFINITIONS) {
    if (!endpoint.adminRequired) continue;
    const path = endpoint.probePath ?? endpoint.path;
    for (const method of endpoint.methods) {
      if (method !== "GET" && method !== "POST") continue;
      // Skip method-restricted mutating-admin GETs — those would 405 (method validation),
      // not the auth check we're trying to assert.
      if (
        method === "GET"
        && endpoint.mutatingAdmin
        && !isMutatingAdminGetAllowed(new URL(`https://api.pharos.watch${path}`))
      ) {
        continue;
      }
      cases.push({ label: `${method} ${endpoint.path}`, path, method });
    }
  }
  return cases;
}

function buildDynamicAdminCases(): AdminProbeCase[] {
  const cases: AdminProbeCase[] = [];
  for (const descriptor of DYNAMIC_ENDPOINT_DESCRIPTORS) {
    if (!descriptor.adminRequired) continue;
    const probePath = DYNAMIC_ADMIN_PROBE_PATHS[descriptor.key];
    if (!probePath) {
      throw new Error(`admin-auth-contract: missing probe path for dynamic admin descriptor "${descriptor.key}"`);
    }
    for (const method of descriptor.methods) {
      if (method !== "GET" && method !== "POST") continue;
      cases.push({ label: `${method} ${probePath} (dynamic:${descriptor.key})`, path: probePath, method });
    }
  }
  return cases;
}

const ADMIN_CASES: AdminProbeCase[] = [...buildStaticAdminCases(), ...buildDynamicAdminCases()];

describe("admin auth contract: every admin route fails closed without an admin signal", () => {
  it("enumerates at least one case per admin endpoint", () => {
    const staticAdminPaths = new Set(
      ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.adminRequired).map((endpoint) => endpoint.path),
    );
    const dynamicAdminKeys = new Set(
      DYNAMIC_ENDPOINT_DESCRIPTORS.filter((descriptor) => descriptor.adminRequired).map((descriptor) => descriptor.key),
    );
    expect(staticAdminPaths.size + dynamicAdminKeys.size).toBeGreaterThan(0);
    expect(ADMIN_CASES.length).toBeGreaterThanOrEqual(staticAdminPaths.size + dynamicAdminKeys.size);
  });

  it.each(ADMIN_CASES)(
    "returns the exact auth failure contract for $label without any admin credential",
    async ({ path, method }) => {
      const url = new URL(`https://api.pharos.watch${path}`);
      // No X-Pharos-Admin header, no Cf-Access-Jwt-Assertion header, no trustedAdmin.
      const makeCtx = () => makeRouteCtx({ url, request: new Request(url.toString(), { method }) });
      const response = await route(makeCtx());
      expect(response, `expected the router to match ${method} ${path}`).not.toBeNull();
      // The router backstop answers first; the handler wrapper must still fail closed on its own.
      const direct = await getRouteMatch(url.pathname)!.handle(makeCtx());
      const expectedStatus = method === "POST" ? 403 : 401;
      const expectedError = method === "POST"
        ? "Missing required X-Pharos-Admin header; refusing mutation."
        : "Unauthorized";
      for (const [res, status, error] of [[response!, 401, "Unauthorized"], [direct, expectedStatus, expectedError]] as const) {
        expect(res.status, `unexpected auth-failure status for ${method} ${path}`).toBe(status);
        expect(res.headers.get("Content-Type")).toBe("application/json");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        await expect(res.json()).resolves.toEqual({ error });
      }
    },
    15_000,
  );

  it.each([["cross-site", 403], ["same-site", 403], ["none", 200], ["same-origin", 200]] as const)(
    "answers a trusted admin request with Sec-Fetch-Site %s by %i",
    async (site, status) => {
      const request = new Request("https://ops-api.pharos.watch/api/status", { headers: { "Sec-Fetch-Site": site } });
      const response = await runAdminRoute({ endpoint: "status", request, trustedAdmin: true }, async () => new Response("ok"));
      expect([response.status, response.headers.get("Cache-Control")]).toEqual([status, "no-store"]);
    },
  );
});
