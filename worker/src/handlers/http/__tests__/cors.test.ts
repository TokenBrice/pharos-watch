import { describe, expect, it } from "vitest";
import { SITE_HSTS } from "@shared/lib/site-csp";
import { addCorsHeaders, handleCorsPreflight, resolveCorsOrigin } from "../cors";
import { addFreshnessHeaders } from "../../../lib/api-freshness-headers";
import { safetyScoreSnapshotHeaders } from "../../../lib/safety-score-v9/http-response";
import type { V9PublicationHealth } from "@shared/types/report-cards-v9";

const ALLOWED_ORIGINS = "https://pharos.watch,https://ops.pharos.watch";

describe("cors helpers", () => {
  it.each(["/api/stablecoins", "/api/badge/usdc-circle.svg", "/api/mcp"])(
    "sends the shared two-year HSTS preload policy on %s and its preflight",
    (path) => {
      const request = new Request(`https://api.pharos.watch${path}`, { method: "OPTIONS" });
      const response = addCorsHeaders(new Response(null), null, path, "api.pharos.watch");
      const preflight = handleCorsPreflight(request, null);
      for (const result of [response, preflight]) {
        expect(result?.headers.get("Strict-Transport-Security")).toBe(SITE_HSTS);
      }
    },
  );

  it.each([
    ["https://ops.pharos.watch", "https://ops.pharos.watch"],
    [null, "https://pharos.watch"],
    ["https://evil.example", null],
  ])("resolves Origin %s to ACAO %s with Vary: Origin", (requestOrigin, expected) => {
    const request = new Request("https://api.pharos.watch/api/stablecoins", requestOrigin ? { headers: { Origin: requestOrigin } } : {});
    const origin = resolveCorsOrigin(request, ALLOWED_ORIGINS);
    expect(origin).toBe(expected);
    const response = addCorsHeaders(new Response("ok"), origin);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(expected);
    expect(response.headers.get("Vary")).toBe("Origin");
  });

  it("exposes exactly the freshness and Safety Score headers real emitters produce", () => {
    const now = 1_800_000_000;
    const emitted = new Set([
      addFreshnessHeaders({}, now, 60, { assessedAt: now }),
      addFreshnessHeaders({}, now - 10_000, 60, { assessedAt: now }),
      addFreshnessHeaders({}, now + 3_600, 60, { assessedAt: now }),
      safetyScoreSnapshotHeaders({ updatedAt: now, publicationHealth: { status: "current" } as V9PublicationHealth }, "g"),
    ].flatMap(Object.keys).filter((name) => /^X-(?:Data|Safety-Score)-/.test(name)));
    const exposedBy = (response: Response) => new Set(response.headers.get("Access-Control-Expose-Headers")!
      .split(", ").filter((name) => /^X-(?:Data|Safety-Score)-/.test(name)));
    expect(exposedBy(addCorsHeaders(new Response("ok"), "https://pharos.watch"))).toEqual(emitted);
    const badge = exposedBy(addCorsHeaders(new Response("ok"), null, "/api/badge/usdt-tether.svg"));
    expect([...badge].filter((name) => !emitted.has(name))).toEqual([]);
  });

  it("returns 403 without ACAO for a disallowed OPTIONS preflight", () => {
    const request = new Request("https://api.pharos.watch/api/stablecoins", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });

    const origin = resolveCorsOrigin(request, ALLOWED_ORIGINS);
    expect(origin).toBeNull();

    const response = handleCorsPreflight(request, origin);
    expect(response).not.toBeNull();
    expect(response?.status).toBe(403);
    expect(response?.headers.get("Strict-Transport-Security")).toBe(SITE_HSTS);
    expect(response?.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response?.headers.get("Vary")).toBe("Origin");
  });

  it("applies wildcard cross-origin resource headers without Vary: Origin on /api/badge/ embeds", () => {
    const preflight = handleCorsPreflight(
      new Request("https://api.pharos.watch/api/badge/usdc-circle.svg", {
        method: "OPTIONS",
        headers: { Origin: "https://external.example" },
      }),
      null,
    );
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight?.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(preflight?.headers.get("Vary")).toBeNull();
    expect(preflight?.headers.get("Content-Security-Policy")).toBe("default-src 'none'; img-src data:; frame-ancestors 'none'");

    const response = addCorsHeaders(
      new Response("<svg/>", { headers: { Vary: "Origin" } }),
      null,
      "/api/badge/usdc-circle.svg",
    );
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(response.headers.get("Vary")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; img-src data:; frame-ancestors 'none'");
  });

  it("allows wildcard CORS on api.pharos.watch/api/mcp only, never ops host or credentials", () => {
    const pre = (host: string) => handleCorsPreflight(new Request(`https://${host}/api/mcp`, { method: "OPTIONS", headers: { Origin: "https://inspector.example" } }), null);
    const a = pre("api.pharos.watch"), o = pre("ops-api.pharos.watch");
    expect([a?.status, a?.headers.get("Access-Control-Allow-Origin"), a?.headers.get("Access-Control-Allow-Credentials"), a?.headers.get("Mcp-Session-Id"), a?.headers.get("Vary")]).toEqual([204, "*", null, null, null]);
    for (const h of ["MCP-Protocol-Version", "Mcp-Session-Id", "Mcp-Method", "Mcp-Name"]) expect(a?.headers.get("Access-Control-Allow-Headers")).toContain(h);
    expect([o?.status, o?.headers.get("Access-Control-Allow-Origin")]).toEqual([403, null]);
    const ar = addCorsHeaders(new Response("{}", { headers: { Vary: "Origin" } }), null, "/api/mcp", "api.pharos.watch");
    const or = addCorsHeaders(new Response("{}"), null, "/api/mcp", "ops-api.pharos.watch");
    expect([ar.headers.get("Access-Control-Allow-Origin"), ar.headers.get("Access-Control-Allow-Credentials"), ar.headers.get("Vary"), or.headers.get("Access-Control-Allow-Origin"), or.headers.get("Vary")]).toEqual(["*", null, null, null, "Origin"]);
  });
});
