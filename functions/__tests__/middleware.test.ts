import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildStaticContentSecurityPolicy } from "@shared/lib/site-csp";
import { resetReleaseSaltCacheForTests } from "../lib/document-security";
import { onRequest as onDigestRequest } from "../digest/[[path]]";
import { LATEST_DAILY_DIGEST } from "@/lib/digest-registry";
import { onRequest, prefersMarkdown } from "../_middleware";

const manifest = "/__pharos_csp.json";
const SALT = "a1b2c3d4e5f607189abc";
const saltManifest = { [manifest]: JSON.stringify({ v: 2, releaseSalt: SALT }) };

beforeEach(resetReleaseSaltCacheForTests);
afterEach(() => vi.unstubAllGlobals());

const htmlResponse = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html", ...headers } });

const assetResponse = (path: string, body: string) =>
  new Response(body, { headers: { "Content-Type": path.endsWith(".md") ? "text/markdown" : "text/html" } });

function makeAssetsFetch(files: Record<string, string>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const body = files[path];
    if (body === undefined) return htmlResponse("Not Found", 404);
    return assetResponse(path, body);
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
    return assetResponse(asPath, body);
  });
  return { request, env, next: fallback };
}

const h = (res: Response, name: string) => res.headers.get(name);
const csp = (res: Response) => h(res, "Content-Security-Policy");
const run = (...args: Parameters<typeof ctx>) => onRequest(ctx(...args));
function directive(csp: string | null, name: "script-src" | "img-src"): string {
  return csp?.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
}
const scriptSrc = (csp: string | null) => directive(csp, "script-src");
const imgSrc = (csp: string | null) => directive(csp, "img-src");

describe("alias host redirect", () => {
  it.each(["/%E0%A4%A", "/%ZZ", "/%61dmin/", "/__pharos_%63sp.json", "/__pharos_csp%2ejson", "/_next/%252e%252e/admin", "/_site-data%2f../admin", "/%2561dmin", "/%5cadmin", "/%00admin", "/admin%2F", "/pharoswatchbot/%61pp/", manifest])("rejects malformed or non-canonical encoded path %s with 404 no-store", async (path) => {
    const res = await run(req(path), {});
    expect([res.status, h(res, "Cache-Control")]).toEqual([404, "no-store"]);
  });
  it("allows canonical percent-encoded dynamic asset segments", async () => {
    const res = await run(req("/_next/static/chunks/app/stablecoin/%5Bid%5D/page.js"), {}, async () => new Response("ok"));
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
    const res = await run(new Request(url), { "/depeg/x": "ok", "/__pharos_release.json": "{}" });
    expect([res.status, h(res, "Location")]).toEqual([status, location]);
  });
});

it.each([
  "eu-mica-stablecoin-compliance-jan-2027", "us-genius-act-stablecoin-framework-jan-2027",
  "yield-bearing-stablecoins-and-nav-token-mechanics", "stablecoin-bridge-and-mint-authority-risk",
])("withdraws %s before cache or asset lookup", async (slug) => {
  for (const method of ["GET", "HEAD"]) {
    const c = ctx(req(`/blog/${slug}${method === "HEAD" ? "/" : ""}`, { method }), saltManifest);
    const res = await onRequest(c);
    expect([res.status, h(res, "Cache-Control"), h(res, "X-Robots-Tag"), await res.text()])
      .toEqual([404, "no-store", "noindex, nofollow", method === "HEAD" ? "" : "Not found"]);
    expect(c.next).not.toHaveBeenCalled();
    expect(c.env.ASSETS.fetch).not.toHaveBeenCalled();
  }
});

describe("operator host gating", () => {
  it.each([
    ["/admin/pipeline/", null], ["/admin-api/", null], ["/api/admin/status", null], ["/status/", null], ["/__pharos_release.json", null],
    ["/stablecoins/?sort=mcap", `${PHAROS}/stablecoins/?sort=mcap`], ["/", `${PHAROS}/`], ["/administrator/", `${PHAROS}/administrator/`],
  ])("serves operator paths and sends %s elsewhere only on the ops host", async (path, location) => {
    for (const method of ["GET", "HEAD"]) {
      for (const origin of ["https://ops.pharos.watch", PHAROS]) {
        const url = new URL(path, origin);
        const res = await run(new Request(url, { method }), { [url.pathname]: "<html><script>1</script></html>" });
        const redirected = origin.includes("ops.") && location;
        expect([res.status, h(res, "Location")]).toEqual(redirected ? [302, location] : [200, null]);
        if (redirected) continue;
        const policy = csp(res) ?? "";
        expect(scriptSrc(policy)).toContain("https://challenges.cloudflare.com");
        expect(policy.includes("google")).toBe(!origin.includes("ops."));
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

it.each(["/404", "/404/", "/_not-found", "/_not-found/"])("serves %s as a static-CSP no-store 404", async (path) => {
  for (const method of ["GET", "HEAD"]) {
    const request = req(path, { method, headers: { "If-None-Match": "*" } });
    const next = vi.fn(async (assetRequest?: Request | string) => {
      if (!(assetRequest instanceof Request)) throw new Error("Expected an error document request");
      expect(new URL(assetRequest.url).pathname).toBe("/404");
      expect(assetRequest.headers.has("If-None-Match")).toBe(false);
      return new Response('<script src="/_next/static/inline/a.js"></script>', { headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=600", ETag: '"error"' } });
    });
    const env = { ASSETS: { fetch: makeAssetsFetch(saltManifest) } };
    const res = await onRequest({ request, env, next });
    expect([res.status, h(res, "Cache-Control"), h(res, "CDN-Cache-Control"), h(res, "ETag")]).toEqual([404, "no-store", "no-store", null]);
    expect(scriptSrc(csp(res))).toBe("script-src 'self' https://www.googletagmanager.com/gtag/js https://challenges.cloudflare.com/turnstile/v0/api.js");
    expect(await res.text()).toBe(method === "HEAD" ? "" : '<script src="/_next/static/inline/a.js"></script>');
  }
});

describe("pages middleware markdown negotiation", () => {
  const files = {
    "/stablecoin/usdt-tether/index.html": "<html>USDT HTML</html>",
    "/stablecoin/usdt-tether/index.md": "# USDT Markdown",
  };
  const mdAccept = { headers: { Accept: "text/markdown" } };
  const mdRequest = (path = "/stablecoin/usdt-tether/", init: RequestInit = mdAccept) => req(path, init);

  it("serves GFM, robots front matter, HEAD, HTML fallback, and Vary merging", async () => {
    const gfm = await run(mdRequest(undefined, { headers: { Accept: "text/markdown; variant=GFM" } }), files);
    expect([gfm.status, h(gfm, "Content-Type"), h(gfm, "X-Robots-Tag"), h(gfm, "Link"), h(gfm, "Cloudflare-CDN-Cache-Control"), await gfm.text()])
      .toEqual([200, "text/markdown; charset=utf-8; variant=GFM", null, null, "no-store", "# USDT Markdown"]);
    expect(h(gfm, "Vary")).toContain("Accept");

    const md = '---\nrobots: "noindex, follow"\n---\n';
    const robots = await run(mdRequest("/chains/astar/"), { "/chains/astar/index.md": md });
    expect([h(robots, "X-Robots-Tag"), await robots.text()]).toEqual(["noindex, follow", md]);

    const head = await run(mdRequest(undefined, { method: "HEAD", ...mdAccept }), files);
    expect([head.status, await head.text()]).toEqual([200, ""]);
    expect(h(head, "Content-Type")).toMatch(/text\/markdown/);
    expect(h(head, "Vary")).toContain("Accept");

    const html = await run(mdRequest(undefined, {}), files);
    expect([html.status, h(html, "Content-Type"), h(html, "Vary")]).toEqual([200, expect.stringMatching(/text\/html/), expect.stringContaining("Accept")]);
    expect(scriptSrc(csp(html))).not.toContain("'unsafe-inline'");

    const vary = await run(mdRequest(undefined, {}), files, async () => htmlResponse("<html>USDT HTML</html>", 200, { Vary: "Accept-Encoding" }));
    expect(h(vary, "Vary")).toBe("Accept-Encoding, Accept");
  });

  it("does not rewrite unsupported routes, exact twins, API, static, POST, or missing .md", async () => {
    for (const path of ["/liquidity/", "/api/key-pickup/", "/pharoswatchbot/app/", "/freezewatch/", "/depeg/"]) {
      const res = await run(mdRequest(path), { [`${path}index.html`]: "<html>HTML</html>", [`${path}index.md`]: "# Leak" });
      expect([h(res, "Content-Type"), h(res, "Vary"), await res.text()], path).toEqual([expect.stringMatching(/text\/html/), "Accept-Encoding", "<html>HTML</html>"]);
      expect(csp(res), path).not.toContain("nonce-");
    }

    const about = await run(mdRequest("/about/"), { "/about/index.md": "# About" });
    expect([about.status, h(about, "Content-Type"), await about.text()]).toEqual([200, "text/markdown; charset=utf-8; variant=GFM", "# About"]);
    const noindexDepeg = '---\nrobots: "noindex, follow"\n---\n# Event';
    const depeg = await run(mdRequest("/depeg/example-event/"), { "/depeg/example-event/index.md": noindexDepeg });
    expect([h(depeg, "X-Robots-Tag"), await depeg.text()]).toEqual(["noindex, follow", noindexDepeg]);

    for (const status of [200, 404]) {
      const body = '{"sentinel":"api response"}';
      const res = await run(mdRequest("/api/stablecoins"), {}, async () => new Response(body, { status, headers: { "Content-Type": "application/json", "X-Sentinel": "preserved" } }));
      expect([res.status, h(res, "Content-Type"), h(res, "X-Sentinel"), await res.text()]).toEqual([status, "application/json", "preserved", body]);
    }

    for (const path of ["/_site-data/stablecoins", "/_next/static/app.html"]) {
      const body = "<html><script>window.sentinel = true;</script></html>";
      const res = await run(req(path), {}, async () => htmlResponse(body, 202, { "Content-Security-Policy": "sentinel-policy" }));
      expect([res.status, csp(res), await res.text()]).toEqual([202, "sentinel-policy", body]);
    }

    const postNext = vi.fn(async () => new Response("POST passthrough", { status: 200 }));
    const post = await run(mdRequest(undefined, { method: "POST", ...mdAccept }), files, postNext);
    expect(postNext).toHaveBeenCalledOnce();
    expect([post.status, await post.text()]).toEqual([200, "POST passthrough"]);

    const missing = await run(mdRequest("/stablecoin/not-found/"), { "/stablecoin/not-found/index.html": "<html>HTML</html>" });
    expect(h(missing, "Content-Type")).toMatch(/text\/html/);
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
    const res = await run(req(path, undefined, "https://preview.stablecoin-dashboard.pages.dev"), { [path]: "# Markdown export" });
    expect(h(res, "Content-Type")).toMatch(/text\/markdown/);
    expect([res.status, h(res, "X-Robots-Tag"), h(res, "Link"), h(res, "CDN-Cache-Control"), h(res, "Cloudflare-CDN-Cache-Control"), await res.text()])
      .toEqual([200, "noindex, follow", `<${PHAROS}${canonicalPath}>; rel="canonical"`, "no-store", "no-store", "# Markdown export"]);
  });

  it("caches public HTML/MD in caches.default by salt/bucket/format, serves variant 304, and isolates ops/errors", async () => {
    const store = new Map<string, { body: ArrayBuffer; status: number; headers: [string, string][] }>();
    const edgeCache = {
      match: vi.fn(async (k: Request) => {
        const hit = store.get(k.url);
        return hit ? new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers }) : undefined;
      }),
      put: vi.fn(async (k: Request, r: Response) => {
        store.set(k.url, { body: await r.arrayBuffer(), status: r.status, headers: Array.from(r.headers.entries()) });
      }),
    };
    vi.stubGlobal("caches", { default: edgeCache });

    const html = '<script src="/_next/static/inline/a.js"></script><script type="application/ld+json">{}</script>';
    const nextHome = vi.fn(async () => htmlResponse(html, 200, { ETag: '"home1"', "X-Robots-Tag": "noindex" }));
    const preview = await run(req("/", {}, "https://abc123.stablecoin-dashboard.pages.dev"), saltManifest, nextHome);
    expect([h(preview, "X-Robots-Tag"), h(preview, "Cache-Control"), store.size]).toEqual(["noindex", "no-store", 0]);
    expect(edgeCache.match).not.toHaveBeenCalled();
    nextHome.mockClear();
    const first = await run(req("/"), saltManifest, nextHome);
    expect([first.status, h(first, "ETag"), h(first, "Cache-Control"), h(first, "CDN-Cache-Control"), h(first, "Cloudflare-CDN-Cache-Control"), await first.text()])
      .toEqual([200, 'W/"home1-public-html"', "public, max-age=0, must-revalidate", "no-store", "no-store", html]);
    const stored = store.get(`https://edge-cache.internal/${SALT}/public/html/`)!;
    const headers = new Headers(stored.headers);
    expect([h(first, "X-Robots-Tag"), headers.get("X-Robots-Tag"), headers.get("Cache-Control")])
      .toEqual([null, null, "public, max-age=2592000"]);
    expect(csp(first)).not.toContain("nonce-");
    expect(imgSrc(csp(first))).toContain("https://*.googletagmanager.com");

    stored.headers = [["Content-Type", "text/html"], ["ETag", 'W/"home1-public-html"'], ["X-Robots-Tag", "noindex"]];
    const hit = await run(req("/"), {}, nextHome);
    expect(h(hit, "X-Robots-Tag")).toBeNull();
    expect([hit.status, h(hit, "X-Frame-Options"), h(hit, "CDN-Cache-Control"), await hit.text(), nextHome.mock.calls.length]).toEqual([200, "DENY", "no-store", html, 1]);
    expect(scriptSrc(csp(hit))).toContain("script-src 'self'");
    expect([(await run(req("/", { method: "HEAD" }), {}, nextHome)).status, (await run(req("/", { headers: { "If-None-Match": 'W/"home1-public-html"' } }), {}, nextHome)).status]).toEqual([200, 304]);

    const mdFiles = { ...saltManifest, "/stablecoin/usdt-tether/index.md": "# USDT", "/stablecoin/usdt-tether/index.html": html };
    const mdRes = await run(mdRequest("/stablecoin/usdt-tether/"), mdFiles);
    expect([mdRes.status, h(mdRes, "ETag"), h(mdRes, "CDN-Cache-Control"), h(mdRes, "Vary")])
      .toEqual([200, `W/"${SALT}-public-md"`, "no-store", "Accept-Encoding, Accept"]);
    expect(store.has(`https://edge-cache.internal/${SALT}/public/md/stablecoin/usdt-tether/`)).toBe(true);
    for (const [format, status] of [["html", 200], ["md", 304]] as const) {
      expect((await run(mdRequest(undefined, { headers: { ...mdAccept.headers, "If-None-Match": `W/"${SALT}-public-${format}"` } }), mdFiles)).status).toBe(status);
    }

    const staticCc = { "Cache-Control": "public, max-age=0, must-revalidate" };
    const cc = async (r: Request, s = 200) => h(await run(r, saltManifest, async () => htmlResponse(html, s, staticCc)), "Cache-Control");
    expect([await cc(req("/status/", undefined, "https://ops.pharos.watch")), await cc(req("/api/key-pickup/")), await cc(req("/missing/"), 404), await cc(req("/share/scorecard/x/")), await cc(req("/methodology/index.md"), 404)])
      .toEqual(["private, no-store", "private, no-store", "no-store", "no-store", "no-store"]);
    const adminJson = await run(req("/api/admin/x"), {}, async () => new Response("{}", { headers: staticCc }));
    expect([h(adminJson, "Cache-Control"), h(adminJson, "CDN-Cache-Control"), csp(adminJson)]).toEqual(["private, no-store", "no-store", null]);
    expect([...store.keys()].some((k) => /\/ops\/|key-pickup|missing|scorecard/.test(k))).toBe(false);
    expect(nextHome.mock.calls.length).toBe(1);
  });

  it("bypasses edge cache cleanly when manifest is missing or malformed while keeping static CSP", async () => {
    const put = vi.fn();
    vi.stubGlobal("caches", { default: { match: vi.fn(), put } });
    for (const inv of [{}, { [manifest]: "{" }, { [manifest]: '{"v":2,"releaseSalt":"bad"}' }] as Record<string, string>[]) {
      resetReleaseSaltCacheForTests();
      const res = await run(req("/"), { ...inv, "/index.html": "<html>ok</html>" });
      expect([res.status, await res.text()]).toEqual([200, "<html>ok</html>"]);
      expect(scriptSrc(csp(res))).toContain("script-src 'self'");
    }
    expect(put).not.toHaveBeenCalled();
  });

  it("passes an HTML 304 revalidation through without mutating headers or body", async () => {
    const res = await run(req("/share/scorecard/x/", { headers: { "If-None-Match": '"page"' } }), {}, async () => new Response(null, { status: 304, headers: { "Content-Type": "text/html", ETag: '"page"' } }));
    expect([res.status, h(res, "ETag"), csp(res), await res.text()]).toEqual([304, '"page"', null, ""]);
  });

  it.each(["GET", "HEAD"])("retains direct Markdown SEO headers on %s 304", async (method) => {
    const res = await onRequest({ request: req("/methodology/index.md", { method, headers: { "If-None-Match": '"md"' } }), env: {}, next: async () => new Response(null, { status: 304, headers: { ETag: '"md"' } }) });
    expect([res.status, res.body, h(res, "ETag"), h(res, "X-Robots-Tag"), h(res, "Link")]).toEqual([304, null, '"md"', "noindex, follow", `<${PHAROS}/methodology/>; rel="canonical"`]);
  });

  it.each(["/portfolio", "/portfolio/", "/yield/coin", "/yield/coin/example"])(
    "applies the website HSTS and explicit robots policy on a cold HTML response for %s",
    async (path) => {
      const response = await run(req(path), {}, async () => htmlResponse("page", 200, {
        "Strict-Transport-Security": "max-age=31536000", "X-Robots-Tag": "noindex",
      }));
      expect(h(response, "Strict-Transport-Security")).toBe("max-age=63072000; includeSubDomains; preload");
      expect(h(response, "X-Robots-Tag")).toBe("noindex, follow");
      expect(await response.text()).toBe("page");
    },
  );

  it("allows Telegram bridge script and framing only on the Mini App route", async () => {
    const res = await run(req("/pharoswatchbot/app/"), saltManifest, async () => htmlResponse("<html></html>", 200, { "X-Frame-Options": "DENY", ETag: '"tg"' }));
    const policy = csp(res) ?? "";
    expect(scriptSrc(policy)).toContain("https://telegram.org");
    expect(policy).toContain("frame-ancestors https://telegram.org https://*.telegram.org");
    expect([h(res, "X-Frame-Options"), h(res, "X-Robots-Tag"), h(res, "ETag")]).toEqual([null, "noindex, nofollow", 'W/"tg-miniapp-html"']);
  });

  it("keeps the static CSP free of unsafe inline script execution and nonces", () => {
    const directives = buildStaticContentSecurityPolicy().split(";").map((v) => v.trim());
    const scripts = scriptSrc(directives.join(";"));
    expect(scripts).toContain("'self'");
    for (const banned of ["nonce-", "'unsafe-inline'", "'unsafe-eval'"]) expect(scripts).not.toContain(banned);
    expect(directives).toEqual(expect.arrayContaining(["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"]));
  });
});

describe("retired digest documents", () => {
  const dates = { "/digest/retired-dates.json": '["2026-03-01","2026-03-28"]' };
  it.each([["2026-03-28", "GET", "text/html"], ["2026-03-01/", "HEAD", "text/markdown"], ["2026-03-01/", "GET", "text/markdown"]])("redirects %s on %s with %s", async (path, method, accept) => {
    const c = ctx(req(`/digest/${path}?ref=telegram`, { method, headers: { Accept: accept } }), dates);
    const res = await onRequest({ ...c, next: async () => onDigestRequest(c) });
    expect([res.status, h(res, "Location"), await res.text()]).toEqual([301, `${PHAROS}/digest/?ref=telegram#date=${path.replace("/", "")}`, ""]);
  });

  it("redirects recent unbuilt editions temporarily", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await onDigestRequest(ctx(req(`/digest/${today}/`), dates));
    expect([res.status, h(res, "Location")]).toEqual([302, `${PHAROS}/digest/#date=${today}`]);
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
