import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildContentSecurityPolicy, htmlDigest } from "@shared/lib/site-csp";
import { resetCspInventoryCacheForTests } from "../lib/csp-inject";
import { onRequest as onDigestRequest } from "../digest/[[path]]";
import { LATEST_DAILY_DIGEST } from "@/lib/digest-registry";
import { onRequest, prefersMarkdown } from "../_middleware";

beforeEach(resetCspInventoryCacheForTests);

const manifest = "/__pharos_csp.json";
async function approved(html: string, offsets = [html.indexOf("<script") + 7]) {
  return { [manifest]: JSON.stringify({ [await htmlDigest(html)]: offsets }) };
}

function makeAssetsFetch(files: Record<string, string>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const body = files[path];
    if (body === undefined) {
      return new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/html" },
      });
    }
    const type = path.endsWith(".md") ? "text/markdown" : "text/html";
    return new Response(body, { status: 200, headers: { "Content-Type": type } });
  });
}

function ctx(request: Request, assetsFiles: Record<string, string>) {
  const env = { ASSETS: { fetch: makeAssetsFetch(assetsFiles) } };
  const next = vi.fn(async () => {
    const asPath = new URL(request.url).pathname;
    const body = assetsFiles[asPath] ?? assetsFiles[`${asPath}index.html`];
    if (!body) return new Response("Not Found", { status: 404 });
    const type = asPath.endsWith(".md") ? "text/markdown" : "text/html";
    return new Response(body, { status: 200, headers: { "Content-Type": type } });
  });
  return { request, env, next };
}

function scriptSrc(csp: string | null): string {
  return csp
    ?.split(";")
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith("script-src ")) ?? "";
}

function imgSrc(csp: string | null): string {
  return csp
    ?.split(";")
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith("img-src ")) ?? "";
}

describe("alias host redirect", () => {
  it.each([
    ["https://stablecoin-dashboard.pages.dev/depeg/x?a=1", 301, "https://pharos.watch/depeg/x?a=1"],
    ["https://stablecoin-dashboard.pages.dev/_not-found", 301, "https://pharos.watch/_not-found"],
    ["https://stablecoin-dashboard.pages.dev//example.com/?a=1", 301, "https://pharos.watch//example.com/?a=1"],
    ["https://stablecoin-dashboard.pages.dev/\\example.com/?a=1", 301, "https://pharos.watch//example.com/?a=1"],
    ["https://stablecoin-dashboard.pages.dev/__pharos_release.json", 200, null],
    ["https://abc123.stablecoin-dashboard.pages.dev/depeg/x", 200, null],
  ])("%s", async (url, status, location) => {
    const res = await onRequest(ctx(new Request(url), { "/depeg/x": "ok", "/__pharos_release.json": "{}" }));
    expect(res.status).toBe(status);
    expect(res.headers.get("Location")).toBe(location);
  });
});

describe("operator host gating", () => {
  it.each([
    ["/admin/pipeline/", null], ["/admin-api/", null], ["/api/admin/status", null], ["/status/", null], ["/__pharos_release.json", null],
    ["/stablecoins/?sort=mcap", "https://pharos.watch/stablecoins/?sort=mcap"], ["/", "https://pharos.watch/"], ["/administrator/", "https://pharos.watch/administrator/"],
  ])("serves operator paths and sends %s elsewhere only on the ops host", async (path, location) => {
    for (const method of ["GET", "HEAD"]) {
      for (const origin of ["https://ops.pharos.watch", "https://pharos.watch"]) {
        const url = new URL(path, origin);
        const res = await onRequest(ctx(new Request(url, { method }), { [url.pathname]: "<html><script>1</script></html>" }));
        const redirected = origin.includes("ops.") && location;
        expect([res.status, res.headers.get("Location")]).toEqual(redirected ? [302, location] : [200, null]);
        if (redirected) continue;
        const csp = res.headers.get("Content-Security-Policy") ?? "";
        expect(scriptSrc(csp)).toContain("https://challenges.cloudflare.com");
        expect(csp.includes("google")).toBe(!origin.includes("ops."));
      }
    }
  });
});

describe("prefersMarkdown", () => {
  it.each([
    ["text/markdown", true],
    ["text/x-markdown; Q = 0.8, text/html; q=0.4", true],
    ["text/html,text/markdown;q=0.5", false],
    ["*/*;q=1, text/markdown;q=0.2", false],
    ["text/*;q=0.8, text/markdown;q=0.4", false],
    ["text/markdown;q=0.8,text/html;q=0.2,*/*;q=1", true],
    ["text/markdown;q=0.8,text/*;q=0.2,*/*;q=1", true],
    ["text/html; charset=utf-8;q=0.2,text/html;q=1,text/markdown;q=0.8", true],
    ["text/html; charset=latin1;q=0.2,text/html;q=1,text/markdown;q=0.8", false],
    ["text/markdown;q=0", false],
    ["text/markdown;q=0,text/*;q=1", false],
    ["text/html;q=0,text/*;q=1", true],
    ["text/markdown; variant=GFM;q=0.8,text/html;q=0.5", true],
    ["text/markdown; variant=GFM;q=0,text/markdown;q=1", false],
    ["text/html;q=0,text/markdown;q=0", false],
    ["*/*", false],
    ["text/markdown;q=not-a-number", true],
  ])("parses %s", (accept, expected) => {
    expect(prefersMarkdown(accept)).toBe(expected);
  });
});

it.each(["/404", "/404/", "/_not-found", "/_not-found/"])("serves %s as a nonce-protected 404", async (path) => {
  for (const method of ["GET", "HEAD"]) {
    const request = new Request(`https://pharos.watch${path}`, { method, headers: { "If-None-Match": "*" } });
    const next = vi.fn(async (assetRequest?: Request | string) => {
      if (!(assetRequest instanceof Request)) throw new Error("Expected an error document request");
      expect(new URL(assetRequest.url).pathname).toBe("/404");
      expect(assetRequest.headers.has("If-None-Match")).toBe(false);
      return new Response("<script>1</script>", {
        headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=600", ETag: '"error"' },
      });
    });
    const env = { ASSETS: { fetch: makeAssetsFetch(await approved("<script>1</script>")) } };
    const response = await onRequest({ request, env, next });
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const nonce = scriptSrc(response.headers.get("Content-Security-Policy")).match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(await response.text()).toBe(method === "HEAD" ? "" : `<script nonce="${nonce}">1</script>`);
  }
});

describe("pages middleware markdown negotiation", () => {
  const files = {
    "/stablecoin/usdt-tether/index.html": "<html>USDT HTML</html>",
    "/stablecoin/usdt-tether/index.md": "# USDT Markdown",
  };

  it("serves the GFM variant when requested", async () => {
    const req = new Request("https://pharos.watch/stablecoin/usdt-tether/", {
      headers: { Accept: "text/markdown; variant=GFM" },
    });
    const res = await onRequest(ctx(req, files));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8; variant=GFM");
    expect(res.headers.get("X-Robots-Tag")).toBeNull();
    expect(res.headers.get("Link")).toBeNull();
    expect(res.headers.get("Vary")).toContain("Accept");
    expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(await res.text()).toBe("# USDT Markdown");
  });

  it("echoes twin robots front matter", async () => {
    const md = '---\nrobots: "noindex, follow"\n---\n';
    const res = await onRequest(ctx(new Request("https://pharos.watch/chains/astar/", { headers: { Accept: "text/markdown" } }), { "/chains/astar/index.md": md }));
    expect([res.headers.get("X-Robots-Tag"), await res.text()]).toEqual(["noindex, follow", md]);
  });

  it("serves markdown headers for HEAD without a body", async () => {
    const req = new Request("https://pharos.watch/stablecoin/usdt-tether/", {
      method: "HEAD",
      headers: { Accept: "text/markdown" },
    });
    const res = await onRequest(ctx(req, files));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/markdown/);
    expect(res.headers.get("Vary")).toContain("Accept");
    expect(await res.text()).toBe("");
  });

  it("falls through to HTML when Accept header is missing", async () => {
    const req = new Request("https://pharos.watch/stablecoin/usdt-tether/");
    const res = await onRequest(ctx(req, files));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
    expect(res.headers.get("Vary")).toContain("Accept");
    expect(scriptSrc(res.headers.get("Content-Security-Policy"))).not.toContain("'unsafe-inline'");
  });

  it("preserves Vary: Accept-Encoding while adding a distinct Accept token", async () => {
    const req = new Request("https://pharos.watch/stablecoin/usdt-tether/");
    const next = vi.fn(async () =>
      new Response("<html>USDT HTML</html>", {
        status: 200,
        headers: { "Content-Type": "text/html", Vary: "Accept-Encoding" },
      }),
    );
    const res = await onRequest({
      request: req,
      env: { ASSETS: { fetch: makeAssetsFetch(files) } },
      next,
    });
    expect(res.headers.get("Vary")).toBe("Accept-Encoding, Accept");
  });

  it("does not rewrite to markdown for unsupported route prefixes", async () => {
    const req = new Request("https://pharos.watch/about/", {
      headers: { Accept: "text/markdown" },
    });
    const res = await onRequest(ctx(req, { "/about/index.html": "<html>About</html>" }));
    expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(res.headers.get("Content-Security-Policy")).not.toContain("nonce-");
    expect(await res.text()).toBe("<html>About</html>");
  });

  it.each([200, 404])("preserves API JSON body, status %i and headers without markdown negotiation", async (status) => {
    const request = new Request("https://pharos.watch/api/stablecoins", {
      headers: { Accept: "text/markdown" },
    });
    const body = '{"sentinel":"api response"}';
    const next = vi.fn(async () => new Response(body, {
      status,
      headers: { "Content-Type": "application/json", "X-Sentinel": "preserved" },
    }));
    const response = await onRequest({ request, env: ctx(request, {}).env, next });
    expect(response.status).toBe(status);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("X-Sentinel")).toBe("preserved");
    expect(await response.text()).toBe(body);
  });

  it.each(["/_site-data/stablecoins", "/_next/static/app.html"])("passes %s HTML through without transformation", async (path) => {
    const request = new Request(`https://pharos.watch${path}`);
    const body = "<html><script>window.sentinel = true;</script></html>";
    const next = vi.fn(async () => new Response(body, {
      status: 202,
      headers: { "Content-Type": "text/html", "Content-Security-Policy": "sentinel-policy" },
    }));
    const response = await onRequest({ request, env: ctx(request, {}).env, next });
    expect(response.status).toBe(202);
    expect(response.headers.get("Content-Security-Policy")).toBe("sentinel-policy");
    expect(await response.text()).toBe(body);
  });

  it("passes through non-negotiable methods before markdown negotiation", async () => {
    const req = new Request("https://pharos.watch/stablecoin/usdt-tether/", {
      method: "POST",
      headers: { Accept: "text/markdown" },
    });
    const next = vi.fn(async () => new Response("POST passthrough", { status: 200 }));

    const response = await onRequest({
      request: req,
      env: { ASSETS: { fetch: makeAssetsFetch(files) } },
      next,
    });

    expect(next).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("POST passthrough");
  });

  it("falls through gracefully when the .md variant is missing", async () => {
    const req = new Request("https://pharos.watch/stablecoin/not-found/", {
      headers: { Accept: "text/markdown" },
    });
    const res = await onRequest(ctx(req, { "/stablecoin/not-found/index.html": "<html>HTML</html>" }));
    expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
  });

  it.each([
    ["/methodology/index.md", "/methodology/"],
    ["/stablecoin/usdt-tether/index.md", "/stablecoin/usdt-tether/"],
    ["/changelog/index.md", "/changelog/"],
    ["/digest/2026-05-12/index.md", "/digest/2026-05-12/"],
    ["/docs/report-cards/index.md", "/docs/report-cards/"],
  ])("marks direct generated markdown asset %s as noindex with canonical link", async (path, canonicalPath) => {
    const req = new Request(`https://preview.stablecoin-dashboard.pages.dev${path}`);
    const res = await onRequest(ctx(req, { [path]: "# Markdown export" }));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/markdown/);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, follow");
    expect(res.headers.get("Link")).toBe(`<https://pharos.watch${canonicalPath}>; rel="canonical"`);
    expect(await res.text()).toBe("# Markdown export");
  });

  it("fails closed on changed HTML or missing, invalid and misaligned inventories", async () => {
    const html = "<script>1</script>";
    const entry = `"${await htmlDigest(html)}":[7]`;
    const oversized = `{${entry},"${await htmlDigest("other")}":[${Array.from({ length: 300_000 }, (_, i) => 10 * (i + 1))}]}`;
    const invalid = ["{", `{ ${entry}}`, `{${entry},${entry}}`, `{${entry},"bad":[]}`, oversized];
    const offsets = [[7, 7], [7, 100], [8]].map((list) => approved(html, list));
    for (const files of [{}, ...invalid.map((body) => ({ [manifest]: body })), ...await Promise.all(offsets), await approved(html + "!")]) {
      resetCspInventoryCacheForTests();
      const res = await onRequest(ctx(new Request("https://pharos.watch/"), { ...files, "/": html }));
      expect(await res.text()).toBe(html);
      expect(res.headers.get("Content-Security-Policy")).not.toContain("nonce-");
    }
  });

  it("nonces approved inline scripts and JSON-LD only", async () => {
    const req = new Request("https://pharos.watch/");
    const html = '<script>1</script><script src="/app.js"></script><script>2</script><script type="application/ld+json">{}</script>';
    const context = ctx(req, { "/": html, ...await approved(html, [7, html.lastIndexOf("<script") + 7]) });
    const res = await onRequest(context);
    const body = await res.text();
    const csp = res.headers.get("Content-Security-Policy") ?? "";

    expect(csp).toContain("script-src 'self' 'nonce-");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("https://www.googletagmanager.com");
    expect(csp).not.toContain("https://static.cloudflareinsights.com");
    expect(imgSrc(csp)).toContain("https://www.googletagmanager.com");
    expect(imgSrc(csp)).toContain("https://*.googletagmanager.com");
    expect(scriptSrc(csp)).not.toContain("'unsafe-inline'");
    expect(res.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(res.headers.get("CDN-Cache-Control")).toBe("no-store");
    const nonce = scriptSrc(csp).match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(body).toBe(`<script nonce="${nonce}">1</script><script src="/app.js"></script><script>2</script><script nonce="${nonce}" type="application/ld+json">{}</script>`);
    const again = ctx(req, { "/": html });
    const fresh = await (await onRequest(again)).text();
    expect(fresh).toContain("nonce=");
    expect(fresh).not.toBe(body);
    expect(again.env.ASSETS.fetch).not.toHaveBeenCalled();
    expect(context.env.ASSETS.fetch).toHaveBeenCalledTimes(1);
    expect((await onRequest(ctx(new Request(new URL(manifest, req.url)), await approved(html)))).status).toBe(404);
  });

  it.each(["gzip, deflate, br", "identity"])(
    "serves decoded HTML with the injected nonce when the client sends Accept-Encoding: %s",
    async (acceptEncoding) => {
      const req = new Request("https://pharos.watch/", {
        headers: { "Accept-Encoding": acceptEncoding },
      });
      const html = "<html><head><script>window.__INLINE__ = true;</script></head></html>";
      const res = await onRequest(ctx(req, { "/index.html": html, ...await approved(html) }));

      expect(res.headers.get("Content-Encoding")).toBeNull();
      expect(res.headers.get("Vary")).toContain("Accept-Encoding");
      expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self' 'nonce-");

      const body = await res.text();
      expect(body).toMatch(/<script nonce="[^"]+">window\.__INLINE__ = true;<\/script>/);
    },
  );

  it("keeps HEAD responses unencoded even when the client accepts gzip", async () => {
    const req = new Request("https://pharos.watch/", {
      method: "HEAD",
      headers: { "Accept-Encoding": "gzip" },
    });
    const res = await onRequest(ctx(req, { "/index.html": "<html><script>1</script></html>" }));

    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self' 'nonce-");
    expect(await res.text()).toBe("");
  });

  it("strips a stale upstream Content-Encoding and serves decoded HTML", async () => {
    const req = new Request("https://pharos.watch/", {
      headers: { "Accept-Encoding": "gzip" },
    });
    const html = "<html><script>1</script></html>";
    const next = async () => new Response(html, { headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" } });
    const res = await onRequest({ ...ctx(req, await approved(html)), next });

    expect(res.headers.get("Content-Encoding")).toBeNull();
    const body = await res.text();
    expect(body).toMatch(/<script nonce="[^"]+">1<\/script>/);
  });

  it("passes an HTML 304 revalidation through without a body or a new nonce", async () => {
    const next = vi.fn(async () => new Response(null, { status: 304, headers: { "Content-Type": "text/html", ETag: '"page"' } }));
    const res = await onRequest({
      request: new Request("https://pharos.watch/share/scorecard/x/", { headers: { "If-None-Match": '"page"' } }),
      env: { ASSETS: { fetch: makeAssetsFetch({}) } },
      next,
    });

    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe('"page"');
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
    expect(await res.text()).toBe("");
  });

  it.each(["GET", "HEAD"])("retains direct Markdown SEO headers on %s 304", async (method) => {
    const next = async () => new Response(null, { status: 304, headers: { ETag: '"md"' } });
    const request = new Request("https://pharos.watch/methodology/index.md", { method, headers: { "If-None-Match": '"md"' } });
    const response = await onRequest({ request, env: {}, next });
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(response.headers.get("ETag")).toBe('"md"');
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, follow");
    expect(response.headers.get("Link")).toBe('<https://pharos.watch/methodology/>; rel="canonical"');
  });

  it("allows Telegram bridge script and framing only on the Mini App route", async () => {
    const req = new Request("https://pharos.watch/pharoswatchbot/app/");
    const next = vi.fn(async () =>
      new Response("<html><script>1</script></html>", {
        status: 200,
        headers: { "Content-Type": "text/html", "X-Frame-Options": "DENY" },
      }),
    );
    const res = await onRequest({
      request: req,
      env: { ASSETS: { fetch: makeAssetsFetch({}) } },
      next,
    });
    const csp = res.headers.get("Content-Security-Policy") ?? "";

    expect(scriptSrc(csp)).toContain("https://telegram.org");
    expect(csp).toContain("frame-ancestors https://telegram.org https://*.telegram.org");
    expect(res.headers.get("X-Frame-Options")).toBeNull();
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("keeps the static fallback CSP free of unsafe inline script execution", () => {
    const directives = buildContentSecurityPolicy("abc123").split(";").map((value) => value.trim());
    const scripts = scriptSrc(directives.join(";"));
    expect(scripts).toContain("'nonce-abc123'");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(directives).toEqual(expect.arrayContaining(["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"]));
  });
});

describe("retired digest documents", () => {
  const dates = { "/digest/retired-dates.json": '["2026-03-01","2026-03-28"]' };
  it.each([
    ["2026-03-28", "GET", "text/html"],
    ["2026-03-01/", "HEAD", "text/markdown"],
    ["2026-03-01/", "GET", "text/markdown"],
  ])("redirects %s on %s with %s", async (path, method, accept) => {
    const ctxForDigest = ctx(new Request(`https://pharos.watch/digest/${path}?ref=telegram`, { method, headers: { Accept: accept } }), dates);
    const response = await onRequest({ ...ctxForDigest, next: async () => onDigestRequest(ctxForDigest) });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`https://pharos.watch/digest/?ref=telegram#date=${path.replace("/", "")}`);
    expect(await response.text()).toBe("");
  });

  it.each([
    ["2026-03-01/index.md", 404], ["2026-03-01/index.txt", 404], ["2026-02-30/", 404],
    ["2026-03-01/extra/", 404], ["", 200], [`${LATEST_DAILY_DIGEST.date}/`, 200],
  ])("leaves %s to asset handling", async (path, status) => {
    const request = new Request(`https://pharos.watch/digest/${path}`);
    const next = vi.fn(async () => new Response(null, { status }));
    expect((await onDigestRequest({ ...ctx(request, dates), next })).status).toBe(status);
    expect(next).toHaveBeenCalledOnce();
  });
});
