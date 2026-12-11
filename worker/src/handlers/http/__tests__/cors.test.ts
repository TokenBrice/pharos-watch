import { describe, expect, it } from "vitest";
import { addCorsHeaders, handleCorsPreflight, resolveCorsOrigin } from "../cors";
import { addFreshnessHeaders } from "../../../lib/api-freshness-headers";
import { safetyScoreSnapshotHeaders } from "../../../lib/safety-score-v9/http-response";
import type { V9PublicationHealth } from "@shared/types/report-cards-v9";

const ALLOWED_ORIGINS = "https://pharos.watch,https://ops.pharos.watch";

describe("cors helpers", () => {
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
});
