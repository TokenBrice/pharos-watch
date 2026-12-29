import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetReleaseSaltCacheForTests } from "../lib/document-security";
import { onRequest } from "../_middleware";
import { onRequest as serveAdmin } from "../admin/[[path]].ts";
import { onRequest as serveAdminApi } from "../admin-api/[[path]].ts";

beforeEach(resetReleaseSaltCacheForTests);

const SURFACES = [
  { label: "admin", path: "/admin/", onRequest: serveAdmin },
  { label: "admin-api", path: "/admin-api/", onRequest: serveAdminApi },
] as const;

describe("ops asset host gates", () => {
  for (const surface of SURFACES) {
    it(`${surface.label} returns 404 outside the configured ops host`, async () => {
      const response = await surface.onRequest({
        request: new Request(`https://pharos.watch${surface.path}`),
        env: {
          ASSETS: { fetch: vi.fn() as typeof fetch },
          OPS_UI_ORIGIN: "https://ops.pharos.watch",
        },
      });

      expect(response.status).toBe(404);
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it(`${surface.label} serves assets only on the configured ops host`, async () => {
      const assetsFetch = vi.fn(async () => new Response("ok", { status: 200 }));
      const response = await surface.onRequest({
        request: new Request(`https://ops.pharos.watch${surface.path}`),
        env: {
          ASSETS: { fetch: assetsFetch as typeof fetch },
          OPS_UI_ORIGIN: "https://ops.pharos.watch",
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(await response.text()).toBe("ok");
      expect(assetsFetch).toHaveBeenCalledTimes(1);
    });

    it.each(["GET", "POST"])(`${surface.label} applies static ops CSP and no-store on %s without touching the body`, async (method) => {
      const html = '<html><body><script src="/_next/static/inline/abc.js"></script></body></html>';
      const request = new Request(`https://ops.pharos.watch${surface.path}`, { method });
      const headers = { "Content-Type": "text/html", "Content-Length": String(html.length) };
      const assetsFetch = vi.fn(async () => new Response(html, { headers }));
      const env = { ASSETS: { fetch: assetsFetch as typeof fetch } };
      const response = await onRequest({ request, env, next: () => surface.onRequest({ request, env }) });
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).not.toContain("google");
      expect(csp).not.toContain("nonce-");
      expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com/turnstile/v0/api.js;");
      expect(csp).toContain("frame-src https://challenges.cloudflare.com;");
      expect(assetsFetch).toHaveBeenCalledTimes(1);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(await response.text()).toBe(html);
    });
  }
});
