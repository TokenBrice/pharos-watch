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

const htmlResponse = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html", ...headers } });

function makeAssetsFetch(files: Record<string, string>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const body = files[path];
    if (body === undefined) return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/html" } });
    const type = path.endsWith(".md") ? "text/markdown" : "text/html";
    return new Response(body, { status: 200, headers: { "Content-Type": type } });
  });
}

const PHAROS = "https://pharos.watch";
const ALIAS = "https://stablecoin-dashboard.pages.dev";
const req = (path: string, init?: RequestInit, origin = PHAROS) => new Request(`${origin}${path}`, init);

function ctx(request: Request, assetsFiles: Record<string, string>, next?: () => Promise<Response>) {
  const env = { ASSETS: { fetch: makeAssetsFetch(assetsFiles) } };
  const fallback = next ?? vi.fn(async () => {
    const asPath = new URL(request.url).pathname;
    const body = assetsFiles[asPath] ?? assetsFiles[`${asPath}index.html`];
    if (!body) return new Response("Not Found", { status: 404 });
    const type = asPath.endsWith(".md") ? "text/markdown" : "text/html";
    return new Response(body, { status: 200, headers: { "Content-Type": type } });
  });
  return { request, env, next: fallback };
}

function directive(csp: string | null, name: "script-src" | "img-src"): string {
  return csp?.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
}
const scriptSrc = (csp: string | null) => directive(csp, "script-src");
const imgSrc = (csp: string | null) => directive(csp, "img-src");

describe("alias host redirect", () => {
  it.each(["/%E0%A4%A", "/%ZZ", "/%61dmin/", "/__pharos_%63sp.json", "/__pharos_csp%2ejson", "/_next/%252e%252e/admin", "/_site-data%2f../admin", "/%2561dmin", "/%5cadmin", "/%00admin"])("rejects malformed or non-canonical encoded path %s with 404 no-store", async (path) => {
    const res = await onRequest(ctx(new Request(`${PHAROS}${path}`), {}));
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([404, "no-store"]);
  });
  it("allows canonical percent-encoded dynamic asset segments", async () => {
    const res = await onRequest(ctx(req("/_next/static/chunks/app/stablecoin/%5Bid%5D/page.js"), {}, async () => new Response("ok")));
    expect(res.status).toBe(200);
  });
  it.each([
    [`${ALIAS}/depeg/x?a=1`, 301, `${PHAROS}/depeg/x?a=1`],
    [`${ALIAS}/_not-found`, 301, `${PHAROS}/_not-found`],
    [`${ALIAS}//example.com/?a=1`, 301, `${PHAROS}//example.com/?a=1`],
    [`${ALIAS}/\\example.com/?a=1`, 301, `${PHAROS}//example.com/?a=1`],
    [`${ALIAS}/__pharos_release.json`, 200, null],
    ["https://abc123.stablecoin-dashboard.pages.dev/depeg/x", 200, null],
  ])("%s", async (url, status, location) => {
    const res = await onRequest(ctx(new Request(url), { "/depeg/x": "ok", "/__pharos_release.json": "{}" }));
    expect([res.status, res.headers.get("Location")]).toEqual([status, location]);
  });
});

describe("operator host gating", () => {
  it.each([
    ["/admin/pipeline/", null], ["/admin-api/", null], ["/api/admin/status", null], ["/status/", null], ["/__pharos_release.json", null],
    ["/stablecoins/?sort=mcap", `${PHAROS}/stablecoins/?sort=mcap`], ["/", `${PHAROS}/`], ["/administrator/", `${PHAROS}/administrator/`],
  ])("serves operator paths and sends %s elsewhere only on the ops host", async (path, location) => {
    for (const method of ["GET", "HEAD"]) {
      for (const origin of ["https://ops.pharos.watch", PHAROS]) {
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
      return new Response("<script>1</script>", { headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=600", ETag: '"error"' } });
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
  const mdRequest = (path = "/stablecoin/usdt-tether/", init: RequestInit = { headers: { Accept: "text/markdown" } }) => req(path, init);

  it("serves GFM, robots front matter, HEAD, HTML fallback, and Vary merging", async () => {
    const gfm = await onRequest(ctx(mdRequest(undefined, { headers: { Accept: "text/markdown; variant=GFM" } }), files));
    expect([gfm.status, gfm.headers.get("Content-Type"), gfm.headers.get("X-Robots-Tag"), gfm.headers.get("Link"), gfm.headers.get("Cloudflare-CDN-Cache-Control"), await gfm.text()])
      .toEqual([200, "text/markdown; charset=utf-8; variant=GFM", null, null, "no-store", "# USDT Markdown"]);
    expect(gfm.headers.get("Vary")).toContain("Accept");

    const md = '---\nrobots: "noindex, follow"\n---\n';
    const robots = await onRequest(ctx(mdRequest("/chains/astar/"), { "/chains/astar/index.md": md }));
    expect([robots.headers.get("X-Robots-Tag"), await robots.text()]).toEqual(["noindex, follow", md]);

    const head = await onRequest(ctx(mdRequest(undefined, { method: "HEAD", headers: { Accept: "text/markdown" } }), files));
    expect([head.status, await head.text()]).toEqual([200, ""]);
    expect(head.headers.get("Content-Type")).toMatch(/text\/markdown/);
    expect(head.headers.get("Vary")).toContain("Accept");

    const html = await onRequest(ctx(mdRequest(undefined, {}), files));
    expect(html.status).toBe(200);
    expect(html.headers.get("Content-Type")).toMatch(/text\/html/);
    expect(html.headers.get("Vary")).toContain("Accept");
    expect(scriptSrc(html.headers.get("Content-Security-Policy"))).not.toContain("'unsafe-inline'");

    const vary = await onRequest(ctx(mdRequest(undefined, {}), files, async () => htmlResponse("<html>USDT HTML</html>", 200, { Vary: "Accept-Encoding" })));
    expect(vary.headers.get("Vary")).toBe("Accept-Encoding, Accept");
  });

  it("does not rewrite unsupported routes, exact twins, API, static, POST, or missing .md", async () => {
    for (const path of ["/liquidity/", "/api/key-pickup/", "/pharoswatchbot/app/", "/freezewatch/", "/depeg/"]) {
      const res = await onRequest(ctx(mdRequest(path), { [`${path}index.html`]: "<html>HTML</html>", [`${path}index.md`]: "# Leak" }));
      expect(res.headers.get("Content-Type"), path).toMatch(/text\/html/);
      expect([res.headers.get("Vary"), await res.text()], path).toEqual(["Accept-Encoding", "<html>HTML</html>"]);
      expect(res.headers.get("Content-Security-Policy"), path).not.toContain("nonce-");
    }

    const about = await onRequest(ctx(mdRequest("/about/"), { "/about/index.md": "# About" }));
    expect([about.status, about.headers.get("Content-Type"), await about.text()]).toEqual([200, "text/markdown; charset=utf-8; variant=GFM", "# About"]);
    const noindexDepeg = '---\nrobots: "noindex, follow"\n---\n# Event';
    const depeg = await onRequest(ctx(mdRequest("/depeg/example-event/"), { "/depeg/example-event/index.md": noindexDepeg }));
    expect([depeg.headers.get("X-Robots-Tag"), await depeg.text()]).toEqual(["noindex, follow", noindexDepeg]);

    for (const status of [200, 404]) {
      const body = '{"sentinel":"api response"}';
      const res = await onRequest(ctx(mdRequest("/api/stablecoins"), {}, async () => new Response(body, { status, headers: { "Content-Type": "application/json", "X-Sentinel": "preserved" } })));
      expect([res.status, res.headers.get("Content-Type"), res.headers.get("X-Sentinel"), await res.text()]).toEqual([status, "application/json", "preserved", body]);
    }

    for (const path of ["/_site-data/stablecoins", "/_next/static/app.html"]) {
      const body = "<html><script>window.sentinel = true;</script></html>";
      const res = await onRequest(ctx(req(path), {}, async () => htmlResponse(body, 202, { "Content-Security-Policy": "sentinel-policy" })));
      expect([res.status, res.headers.get("Content-Security-Policy"), await res.text()]).toEqual([202, "sentinel-policy", body]);
    }

    const postNext = vi.fn(async () => new Response("POST passthrough", { status: 200 }));
    const post = await onRequest(ctx(mdRequest(undefined, { method: "POST", headers: { Accept: "text/markdown" } }), files, postNext));
    expect(postNext).toHaveBeenCalledOnce();
    expect([post.status, await post.text()]).toEqual([200, "POST passthrough"]);

    const missing = await onRequest(ctx(mdRequest("/stablecoin/not-found/"), { "/stablecoin/not-found/index.html": "<html>HTML</html>" }));
    expect(missing.headers.get("Content-Type")).toMatch(/text\/html/);
  });

  it.each([
    ["/methodology/index.md", "/methodology/"],
    ["/stablecoin/usdt-tether/index.md", "/stablecoin/usdt-tether/"],
    ["/changelog/index.md", "/changelog/"],
    ["/digest/2026-05-12/index.md", "/digest/2026-05-12/"],
    ["/docs/report-cards/index.md", "/docs/report-cards/"],
    ["/about/index.md", "/about/"],
    ["/api/reference/index.md", "/api/reference/"],
    ["/depeg/usdc-2023-03-11/index.md", "/depeg/usdc-2023-03-11/"],
  ])("marks direct generated markdown asset %s as noindex with canonical link", async (path, canonicalPath) => {
    const res = await onRequest(ctx(req(path, undefined, "https://preview.stablecoin-dashboard.pages.dev"), { [path]: "# Markdown export" }));
    expect(res.headers.get("Content-Type")).toMatch(/text\/markdown/);
    expect([res.status, res.headers.get("X-Robots-Tag"), res.headers.get("Link"), await res.text()])
      .toEqual([200, "noindex, follow", `<${PHAROS}${canonicalPath}>; rel="canonical"`, "# Markdown export"]);
  });

  it("fails closed on changed HTML or missing, invalid and misaligned inventories", async () => {
    const html = "<script>1</script>";
    const entry = `"${await htmlDigest(html)}":[7]`;
    const oversized = `{${entry},"${await htmlDigest("other")}":[${Array.from({ length: 300_000 }, (_, i) => 10 * (i + 1))}]}`;
    const invalid = ["{", `{ ${entry}}`, `{${entry},${entry}}`, `{${entry},"bad":[]}`, oversized];
    const offsets = [[7, 7], [7, 100], [8]].map((list) => approved(html, list));
    for (const inventories of [{}, ...invalid.map((body) => ({ [manifest]: body })), ...await Promise.all(offsets), await approved(html + "!")]) {
      resetCspInventoryCacheForTests();
      const res = await onRequest(ctx(new Request("https://pharos.watch/"), { ...inventories, "/": html }));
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

  it.each(["gzip, deflate, br", "identity"])("serves decoded HTML with nonce for Accept-Encoding: %s", async (enc) => {
    const html = "<html><head><script>window.__INLINE__ = true;</script></head></html>";
    const res = await onRequest(ctx(req("/", { headers: { "Accept-Encoding": enc } }), { "/index.html": html, ...await approved(html) }));
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("Vary")).toContain("Accept-Encoding");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self' 'nonce-");
    expect(await res.text()).toMatch(/<script nonce="[^"]+">window\.__INLINE__ = true;<\/script>/);
  });

  it("keeps HEAD responses unencoded even when the client accepts gzip", async () => {
    const res = await onRequest(ctx(req("/", { method: "HEAD", headers: { "Accept-Encoding": "gzip" } }), { "/index.html": "<html><script>1</script></html>" }));
    expect([res.headers.get("Content-Encoding"), await res.text()]).toEqual([null, ""]);
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self' 'nonce-");
  });

  it("strips a stale upstream Content-Encoding and serves decoded HTML", async () => {
    const html = "<html><script>1</script></html>";
    const res = await onRequest(ctx(req("/", { headers: { "Accept-Encoding": "gzip" } }), await approved(html), async () => new Response(html, { headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" } })));
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(await res.text()).toMatch(/<script nonce="[^"]+">1<\/script>/);
  });

  it("passes an HTML 304 revalidation through without a body or a new nonce", async () => {
    const res = await onRequest(ctx(req("/share/scorecard/x/", { headers: { "If-None-Match": '"page"' } }), {}, async () => new Response(null, { status: 304, headers: { "Content-Type": "text/html", ETag: '"page"' } })));
    expect([res.status, res.headers.get("ETag"), res.headers.get("Content-Security-Policy"), await res.text()]).toEqual([304, '"page"', null, ""]);
  });

  it.each(["GET", "HEAD"])("retains direct Markdown SEO headers on %s 304", async (method) => {
    const res = await onRequest({ request: req("/methodology/index.md", { method, headers: { "If-None-Match": '"md"' } }), env: {}, next: async () => new Response(null, { status: 304, headers: { ETag: '"md"' } }) });
    expect([res.status, res.body, res.headers.get("ETag"), res.headers.get("X-Robots-Tag"), res.headers.get("Link")]).toEqual([304, null, '"md"', "noindex, follow", `<${PHAROS}/methodology/>; rel="canonical"`]);
  });

  it("allows Telegram bridge script and framing only on the Mini App route", async () => {
    const res = await onRequest(ctx(req("/pharoswatchbot/app/"), {}, async () => htmlResponse("<html><script>1</script></html>", 200, { "X-Frame-Options": "DENY" })));
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(scriptSrc(csp)).toContain("https://telegram.org");
    expect(csp).toContain("frame-ancestors https://telegram.org https://*.telegram.org");
    expect([res.headers.get("X-Frame-Options"), res.headers.get("X-Robots-Tag")]).toEqual([null, "noindex, nofollow"]);
  });

  it("keeps the static fallback CSP free of unsafe inline script execution", () => {
    const directives = buildContentSecurityPolicy("abc123").split(";").map((v) => v.trim());
    const scripts = scriptSrc(directives.join(";"));
    expect(scripts).toContain("'nonce-abc123'");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(directives).toEqual(expect.arrayContaining(["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"]));
  });
});

describe("retired digest documents", () => {
  const dates = { "/digest/retired-dates.json": '["2026-03-01","2026-03-28"]' };
  it.each([["2026-03-28", "GET", "text/html"], ["2026-03-01/", "HEAD", "text/markdown"], ["2026-03-01/", "GET", "text/markdown"]])("redirects %s on %s with %s", async (path, method, accept) => {
    const c = ctx(req(`/digest/${path}?ref=telegram`, { method, headers: { Accept: accept } }), dates);
    const res = await onRequest({ ...c, next: async () => onDigestRequest(c) });
    expect([res.status, res.headers.get("Location"), await res.text()]).toEqual([302, `${PHAROS}/digest/?ref=telegram#date=${path.replace("/", "")}`, ""]);
  });

  it.each([
    ["2026-03-01/index.md", 404], ["2026-03-01/index.txt", 404], ["2026-02-30/", 404],
    ["2026-03-01/extra/", 404], ["", 200], [`${LATEST_DAILY_DIGEST.date}/`, 200],
  ])("leaves %s to asset handling", async (path, status) => {
    const next = vi.fn(async () => new Response(null, { status }));
    expect((await onDigestRequest(ctx(req(`/digest/${path}`), dates, next))).status).toBe(status);
    expect(next).toHaveBeenCalledOnce();
  });
});
