import { beforeEach, describe, expect, it, vi } from "vitest";
import { htmlDigest } from "@shared/lib/site-csp";
import { resetCspInventoryCacheForTests } from "../lib/csp-inject";
import { onRequest } from "../_middleware";
import { onRequest as serveAdmin } from "../admin/[[path]].ts";
import { onRequest as serveAdminApi } from "../admin-api/[[path]].ts";

beforeEach(resetCspInventoryCacheForTests);

const SURFACES = [
  { label: "admin", path: "/admin/", marker: "window.__ADMIN__ = true;", onRequest: serveAdmin },
  { label: "admin-api", path: "/admin-api/", marker: "window.__ADMIN_API__ = true;", onRequest: serveAdminApi },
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

    it(`${surface.label} nonce-authorizes inline HTML and strips stale body headers`, async () => {
      const html = `<html><body><script>${surface.marker}</script></body></html>`;
      const request = new Request(`https://ops.pharos.watch${surface.path}`);
      const headers = { "Content-Type": "text/html", "Content-Length": String(html.length), "Content-Encoding": "gzip" };
      const manifest = JSON.stringify({ [await htmlDigest(html)]: [19] });
      const assetsFetch = vi.fn(async (input: Request) => input.url === request.url
        ? new Response(html, { headers }) : new Response(manifest));
      const env = { ASSETS: { fetch: assetsFetch as typeof fetch } };
      const next = () => surface.onRequest({ request, env });
      const response = await onRequest({ request, env, next });
      const scriptSrc = response.headers.get("Content-Security-Policy") ?? "";
      expect(scriptSrc).not.toContain("google");
      expect(assetsFetch).toHaveBeenCalledTimes(2);
      expect(scriptSrc).toContain("script-src 'self' 'nonce-");
      expect(scriptSrc).toContain("https://challenges.cloudflare.com");
      expect(response.headers.get("Content-Security-Policy")).toContain("frame-src https://challenges.cloudflare.com;");
      expect(response.headers.get("Content-Length")).toBeNull();
      expect(response.headers.get("Content-Encoding")).toBeNull();
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      const nonce = scriptSrc.match(/'nonce-([^']+)'/)?.[1];
      expect(nonce).toBeTruthy();
      expect(await response.text()).toContain(`<script nonce="${nonce}">${surface.marker}</script>`);
    });
  }
});
