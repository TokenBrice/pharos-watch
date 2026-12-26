import {
  CSP_INVENTORY_FILE,
  type ContentSecurityPolicyOptions,
  isTelegramMiniAppPath,
} from "@shared/lib/site-csp";
import { PAGES_APP_HOSTNAME, SITE_HOSTNAME, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  getCanonicalPathForMarkdownAsset,
  getGeneratedMarkdownAssetPath,
  isNegotiableMarkdownRoute,
} from "@shared/lib/markdown-route-policy";
import { cloneResponse, etagMatches } from "@shared/lib/http-response";
import { noindexTextNotFoundResponse } from "./lib/noindex";
import { applyDocumentSecurityHeaders, injectHtmlCsp, loadReleaseSalt } from "./lib/csp-inject";
import { resolveOpsUiOrigin } from "./lib/ops-origin";
import { isHtmlResponse } from "./lib/proxy-utils";

interface MiddlewareEnv {
  ASSETS?: { fetch: typeof fetch };
  OPS_UI_ORIGIN?: string;
}

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

interface MiddlewareContext {
  request: Request;
  env: MiddlewareEnv;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

type HostBucket = "public" | "ops" | "miniapp";
type DocumentFormat = "html" | "md";

const PASSTHROUGH_PREFIXES = ["/_site-data/", "/_next/"] as const;
const WITHDRAWN_BLOG_PATHS = new Set([
  "/blog/eu-mica-stablecoin-compliance-jan-2027",
  "/blog/us-genius-act-stablecoin-framework-jan-2027",
  "/blog/yield-bearing-stablecoins-and-nav-token-mechanics",
  "/blog/stablecoin-bridge-and-mint-authority-risk",
]);
// What the ops host still serves (each path and its descendants): operator
// workspaces, the admin proxy, the status page and the release marker the
// admin history reads. Passthrough prefixes and public/_routes.json exclusions
// (fonts, icons, logos) never reach this check.
const OPERATOR_HOST_PATHS = ["/admin", "/admin-api", "/api/admin", "/status", "/__pharos_release.json", "/cdn-cgi"] as const;
const PRIVATE_NO_STORE_PATH_PREFIXES = ["/admin", "/admin-api", "/api/admin", "/ops", "/api/key-pickup"] as const;
const NON_CACHEABLE_PATH_PREFIXES = [
  ...PRIVATE_NO_STORE_PATH_PREFIXES,
  "/share/scorecard",
  "/__pharos_release.json",
  "/cdn-cgi",
] as const;

const EDGE_CACHE_ORIGIN = "https://edge-cache.internal";
const POP_CACHE_STORAGE_CONTROL = "public, max-age=2592000";
const PUBLIC_BROWSER_CACHE_CONTROL = "public, max-age=0, must-revalidate";

function hasForbiddenDecodedChar(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c || code === 0x3f || code === 0x23) return true;
  }
  return false;
}

/**
 * Decode `url.pathname` once and reject malformed or non-canonical percent-encoding
 * (e.g. `/%61dmin/`, `/admin%2F`, `/pharoswatchbot/%61pp/`, double encoding) before
 * any host redirect, path gate, or cache key runs.
 */
function decodeCanonicalPathname(rawPathname: string): string | null {
  if (!rawPathname.includes("%")) return rawPathname;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  const rawSegments = rawPathname.split("/");
  const decodedSegments = decoded.split("/");
  if (rawSegments.length !== decodedSegments.length) return null;
  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i]!;
    const decSeg = decodedSegments[i]!;
    if (decSeg === "." || decSeg === ".." || hasForbiddenDecodedChar(decSeg)) return null;
    if (rawSeg.includes("%") && (decSeg.includes("%") || encodeURIComponent(decSeg) !== rawSeg)) {
      return null;
    }
  }
  return decoded;
}

function noStoreNotFoundResponse(method: string): Response {
  const base = noindexTextNotFoundResponse();
  const headers = new Headers(base.headers);
  setOuterCdnNoStore(headers);
  return new Response(method === "HEAD" ? null : "Not found", { status: 404, headers });
}

function matchesPathPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function isOperatorHostPath(pathname: string): boolean {
  return matchesPathPrefix(pathname, OPERATOR_HOST_PATHS);
}

function isNonCacheablePath(pathname: string): boolean {
  return matchesPathPrefix(pathname, NON_CACHEABLE_PATH_PREFIXES);
}

function parseQ(params: string[]): number {
  const qParam = params.find((param) => /^q\s*=/i.test(param));
  if (!qParam) return 1;
  const q = Number.parseFloat(qParam.split("=")[1]?.trim() ?? "");
  if (!Number.isFinite(q)) return 1;
  return Math.min(1, Math.max(0, q));
}

export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;

  const entries = accept
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((entry) => {
      const [type = "", ...params] = entry.split(";").map((part) => part.trim());
      const qualityIndex = params.findIndex((param) => /^q\s*=/i.test(param));
      const mediaParams = qualityIndex === -1 ? params : params.slice(0, qualityIndex);
      return { type: type.toLowerCase(), q: parseQ(params), mediaParams };
    });

  function preferenceFor(types: string[], markdown = false) {
    for (const range of [types, ["text/*"], ["*/*"]]) {
      const matches = entries.filter(({ type, mediaParams }) => range.includes(type) && mediaParams.every((param) =>
        /^charset\s*=\s*(?:utf-8|"utf-8")$/i.test(param) || (markdown && /^variant\s*=\s*(?:GFM|"GFM")$/i.test(param)),
      ));
      if (matches.length === 0) continue;
      const specificity = Math.max(...matches.map((entry) => entry.mediaParams.length));
      const q = Math.max(...matches.filter((entry) => entry.mediaParams.length === specificity).map((entry) => entry.q));
      return { q, explicit: range === types };
    }
    return { q: 0, explicit: false };
  }

  const markdown = preferenceFor(["text/markdown", "text/x-markdown"], true);
  const html = preferenceFor(["text/html"]);
  return markdown.q > 0 && (markdown.q > html.q || (markdown.explicit && markdown.q === html.q));
}

function matchesPassthrough(pathname: string): boolean {
  return PASSTHROUGH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isNegotiableMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

function hasVaryToken(value: string | null, token: string): boolean {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .includes(token.toLowerCase());
}

function addVaryToken(headers: Headers, token: string): void {
  const existing = headers.get("Vary");
  if (!hasVaryToken(existing, token)) {
    headers.set("Vary", existing ? `${existing}, ${token}` : token);
  }
}

function addDirectMarkdownAssetSeoHeaders(headers: Headers, canonicalPath: string): void {
  const canonicalUrl = new URL(canonicalPath, SITE_ORIGIN);
  const canonicalLink = `<${canonicalUrl.toString()}>; rel="canonical"`;
  const existingLink = headers.get("Link");

  headers.set("X-Robots-Tag", "noindex, follow");
  headers.set("Link", existingLink ? `${existingLink}, ${canonicalLink}` : canonicalLink);
}

/**
 * A twin of a `noindex` HTML route (non-indexable chain profiles, daily
 * digests, older changelog archives) carries `robots:` front matter; echo it
 * so the negotiated Markdown never becomes the indexable copy of that route.
 */
function getMarkdownFrontMatterRobots(markdown: string): string | null {
  if (!markdown.startsWith("---\n")) return null;
  const end = markdown.indexOf("\n---\n", 3);
  if (end < 0) return null;
  return /^robots: "([^"\n]+)"$/m.exec(markdown.slice(4, end))?.[1] ?? null;
}

function getEdgeCache(): EdgeCache | undefined {
  return (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
}

function resolveHostBucket(operatorHost: boolean, pathname: string): HostBucket {
  if (operatorHost) return "ops";
  if (isTelegramMiniAppPath(pathname)) return "miniapp";
  return "public";
}

function buildEdgeCacheKey(releaseSalt: string, hostBucket: HostBucket, format: DocumentFormat, pathname: string): Request {
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return new Request(`${EDGE_CACHE_ORIGIN}/${releaseSalt}/${hostBucket}/${format}${normalizedPath}`, { method: "GET" });
}

function buildVariantEtag(
  assetEtag: string | null,
  hostBucket: HostBucket,
  format: DocumentFormat,
  releaseSalt: string | undefined,
): string | null {
  const cleanAsset = assetEtag?.trim().replace(/^W\//i, "").replace(/^"|"$/g, "") ?? "";
  const base = cleanAsset || releaseSalt || "";
  return base ? `W/"${base}-${hostBucket}-${format}"` : null;
}

function isPrivateRoute(hostBucket: HostBucket, pathname: string): boolean {
  return hostBucket === "ops" || matchesPathPrefix(pathname, PRIVATE_NO_STORE_PATH_PREFIXES);
}

function setOuterCdnNoStore(headers: Headers): void {
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  headers.set("CDN-Cache-Control", "no-store");
}

// Pages previews add a bare noindex. Keep explicit route policies such as
// "noindex, follow" and the robots front matter of Markdown twins intact.
function stripPreviewNoindex(headers: Headers): void {
  if (headers.get("X-Robots-Tag")?.toLowerCase() === "noindex") headers.delete("X-Robots-Tag");
}

function hasPrivateOrNoStore(headers: Headers): boolean {
  if (headers.has("Set-Cookie")) return true;
  const cc = (headers.get("Cache-Control") ?? "").toLowerCase();
  return cc.includes("no-store") || cc.includes("private");
}

function applyClientDocumentCacheHeaders(
  headers: Headers,
  {
    negotiable,
    cacheable,
    privateNoStore,
  }: {
    negotiable: boolean;
    cacheable: boolean;
    privateNoStore?: boolean;
  },
): void {
  addVaryToken(headers, "Accept-Encoding");
  if (negotiable) addVaryToken(headers, "Accept");
  // Keep outer CDN strictly no-store on document responses so stale HTML can
  // never skew against rotated /_next/static/inline/<hash>.js chunks across
  // deploys/rollbacks; POP caching lives solely in releaseSalt-keyed caches.default.
  setOuterCdnNoStore(headers);

  if (!cacheable) {
    headers.set("Cache-Control", privateNoStore ? "private, no-store" : "no-store");
    return;
  }

  headers.set("Cache-Control", PUBLIC_BROWSER_CACHE_CONTROL);
}

function buildStorageCopy(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", POP_CACHE_STORAGE_CONTROL);
  headers.set("Vary", "Accept-Encoding");
  headers.delete("CDN-Cache-Control");
  headers.delete("Cloudflare-CDN-Cache-Control");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function storeInEdgeCache(
  edgeCache: EdgeCache | undefined,
  cacheKey: Request | null,
  response: Response,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  if (!edgeCache || !cacheKey) return;
  const storageCopy = buildStorageCopy(response);
  try {
    const store = Promise.resolve(edgeCache.put(cacheKey, storageCopy)).catch(() => {
      void storageCopy.body?.cancel().catch(() => {});
    });
    if (waitUntil) waitUntil(store);
    else await store;
  } catch {
    void storageCopy.body?.cancel().catch(() => {});
  }
}

async function serveFromEdgeCache(
  edgeCache: EdgeCache | undefined,
  cacheKey: Request | null,
  request: Request,
  {
    pathname,
    cspOptions,
    format,
    negotiable,
  }: {
    pathname: string;
    cspOptions: ContentSecurityPolicyOptions;
    format: DocumentFormat;
    negotiable: boolean;
  },
): Promise<Response | null> {
  if (!edgeCache || !cacheKey) return null;
  try {
    const cached = await edgeCache.match(cacheKey);
    if (!cached || cached.status !== 200) {
      await cached?.body?.cancel();
      return null;
    }
    const headers = new Headers(cached.headers);
    if (format === "html") stripPreviewNoindex(headers);
    applyDocumentSecurityHeaders(headers, { cspOptions, pathname, format });
    applyClientDocumentCacheHeaders(headers, { negotiable, cacheable: true });
    const cachedEtag = headers.get("ETag");
    if (cachedEtag && etagMatches(request.headers.get("If-None-Match"), cachedEtag)) {
      await cached.body?.cancel();
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") {
      await cached.body?.cancel();
      return new Response(null, { status: 200, headers });
    }
    return new Response(cached.body, { status: 200, headers });
  } catch {
    return null;
  }
}

async function finalizeDocumentResponse(
  response: Response,
  {
    request,
    waitUntil,
    edgeCache,
    cacheKey,
    pathname,
    cspOptions,
    hostBucket,
    format,
    releaseSalt,
    negotiable,
    cacheableRoute,
  }: {
    request: Request;
    waitUntil?: (promise: Promise<unknown>) => void;
    edgeCache: EdgeCache | undefined;
    cacheKey: Request | null;
    pathname: string;
    cspOptions: ContentSecurityPolicyOptions;
    hostBucket: HostBucket;
    format: DocumentFormat;
    releaseSalt: string | undefined;
    negotiable: boolean;
    cacheableRoute: boolean;
  },
): Promise<Response> {
  const isCacheableResponse =
    cacheableRoute && response.status === 200 && !hasPrivateOrNoStore(response.headers);
  const variantEtag = isCacheableResponse
    ? buildVariantEtag(response.headers.get("ETag"), hostBucket, format, releaseSalt)
    : null;
  const existingCc = (response.headers.get("Cache-Control") ?? "").toLowerCase();
  const privateNoStore =
    response.status < 400
    && (isPrivateRoute(hostBucket, pathname) || existingCc.includes("private") || response.headers.has("Set-Cookie"));

  const headers = new Headers(response.headers);
  if (variantEtag) headers.set("ETag", variantEtag);
  applyDocumentSecurityHeaders(headers, { cspOptions, pathname, format });
  applyClientDocumentCacheHeaders(headers, { negotiable, cacheable: isCacheableResponse, privateNoStore });

  const prepared = new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  if (request.method === "HEAD") await response.body?.cancel();

  if (isCacheableResponse && request.method === "GET" && edgeCache && cacheKey) {
    await storeInEdgeCache(edgeCache, cacheKey, prepared.clone(), waitUntil);
  }

  if (variantEtag && etagMatches(request.headers.get("If-None-Match"), variantEtag)) {
    await prepared.body?.cancel();
    return new Response(null, { status: 304, headers: prepared.headers });
  }

  return prepared;
}

export const onRequest = async (ctx: MiddlewareContext): Promise<Response> => {
  const url = new URL(ctx.request.url);
  const pathname = decodeCanonicalPathname(url.pathname);
  if (pathname === null) return noStoreNotFoundResponse(ctx.request.method);

  // The deployment release salt manifest is fetched internally through ASSETS only.
  if (pathname === `/${CSP_INVENTORY_FILE}`) return noStoreNotFoundResponse(ctx.request.method);
  if (WITHDRAWN_BLOG_PATHS.has(pathname.replace(/\/$/, ""))) return noStoreNotFoundResponse(ctx.request.method);

  if (matchesPassthrough(pathname) || !isNegotiableMethod(ctx.request.method)) {
    return ctx.next();
  }

  // The ops host shares its origin with the admin proxy, so public pages move
  // to the canonical site. A 302 keeps a path-list mistake out of caches.
  const operatorHost = url.origin === resolveOpsUiOrigin(ctx.env);
  if (operatorHost && !isOperatorHostPath(pathname)) {
    return Response.redirect(`${SITE_ORIGIN}${url.pathname}${url.search}`, 302);
  }

  // Exact alias host only; the release pipeline still reads its marker here.
  if (url.hostname === PAGES_APP_HOSTNAME && pathname !== "/__pharos_release.json") {
    return Response.redirect(`${SITE_ORIGIN}${url.pathname}${url.search}`, 301);
  }

  const cspOptions: ContentSecurityPolicyOptions = {
    telegramMiniApp: isTelegramMiniAppPath(pathname),
    operatorHost,
  };

  if (/^\/(?:404|_not-found)\/?$/.test(pathname)) {
    // Read the exported error page directly to bypass asset redirects and conditional responses.
    const asset = await ctx.next(new Request(new URL("/404", url), { method: ctx.request.method }));
    const headers = new Headers(asset.headers);
    headers.set("Cache-Control", "no-store");
    headers.delete("ETag");
    headers.delete("Last-Modified");
    if (ctx.request.method === "HEAD") await asset.body?.cancel();
    const response = new Response(ctx.request.method === "HEAD" ? null : asset.body, { status: 404, headers });
    return injectHtmlCsp(response, {
      method: ctx.request.method,
      cspOptions,
      pathname,
      noStore: true,
      mutateHeaders: (h) => addVaryToken(h, "Accept-Encoding"),
    });
  }

  const directMarkdownCanonicalPath = getCanonicalPathForMarkdownAsset(pathname);
  if (directMarkdownCanonicalPath) {
    const directMarkdownResponse = await ctx.next();
    const found = directMarkdownResponse.ok || directMarkdownResponse.status === 304;

    return cloneResponse(directMarkdownResponse, {
      method: ctx.request.method,
      mutateHeaders: (headers) => {
        setOuterCdnNoStore(headers);
        if (found) addDirectMarkdownAssetSeoHeaders(headers, directMarkdownCanonicalPath);
        else headers.set("Cache-Control", "no-store");
      },
    });
  }

  const negotiable = isNegotiableMarkdownRoute(pathname);
  const wantMarkdown = negotiable && prefersMarkdown(ctx.request.headers.get("Accept"));
  const hostBucket = resolveHostBucket(operatorHost, pathname);
  const format: DocumentFormat = wantMarkdown ? "md" : "html";
  const cacheableRoute = url.hostname === SITE_HOSTNAME && !operatorHost && !isNonCacheablePath(pathname);
  const edgeCache = cacheableRoute ? getEdgeCache() : undefined;
  const releaseSalt = cacheableRoute ? await loadReleaseSalt(ctx.env.ASSETS) : undefined;
  const cacheKey = cacheableRoute && releaseSalt
    ? buildEdgeCacheKey(releaseSalt, hostBucket, format, url.pathname)
    : null;

  const cachedHit = await serveFromEdgeCache(edgeCache, cacheKey, ctx.request, {
    pathname,
    cspOptions,
    format,
    negotiable,
  });
  if (cachedHit) return cachedHit;

  if (wantMarkdown && ctx.env.ASSETS) {
    const mdUrl = new URL(url);
    mdUrl.pathname = getGeneratedMarkdownAssetPath(pathname) ?? pathname;
    mdUrl.search = "";
    const mdResponse = await ctx.env.ASSETS.fetch(new Request(mdUrl.toString(), { method: "GET" }));

    if (mdResponse.ok) {
      const markdown = await mdResponse.text();
      const robots = getMarkdownFrontMatterRobots(markdown);
      const rendered = cloneResponse(mdResponse, {
        body: markdown,
        mutateHeaders: (headers) => {
          headers.delete("Content-Length");
          headers.set("Content-Type", "text/markdown; charset=utf-8; variant=GFM");
          if (robots) headers.set("X-Robots-Tag", robots);
        },
      });
      return finalizeDocumentResponse(rendered, {
        request: ctx.request,
        waitUntil: ctx.waitUntil,
        edgeCache,
        cacheKey,
        pathname,
        cspOptions,
        hostBucket,
        format: "md",
        releaseSalt,
        negotiable: true,
        cacheableRoute,
      });
    }
    await mdResponse.body?.cancel();
  }

  const fallback = await ctx.next();
  if (!isHtmlResponse(fallback) || fallback.status === 304) {
    if (cacheableRoute && fallback.status === 304 && (!fallback.headers.has("Content-Type") || isHtmlResponse(fallback))) {
      return cloneResponse(fallback, { mutateHeaders: stripPreviewNoindex });
    }
    if (!isPrivateRoute(hostBucket, pathname)) return fallback;
    return cloneResponse(fallback, {
      mutateHeaders: (headers) => {
        setOuterCdnNoStore(headers);
        headers.set("Cache-Control", "private, no-store");
      },
    });
  }

  const cspApplied = injectHtmlCsp(fallback, {
    method: "GET",
    cspOptions,
    pathname,
    noStore: !cacheableRoute || fallback.status !== 200,
    mutateHeaders: cacheableRoute && fallback.status === 200 ? stripPreviewNoindex : undefined,
  });

  // If the client requested Markdown on a negotiable route whose .md twin was missing,
  // do not store the HTML fallback under the `md` cache key; key it under `html`.
  const actualCacheKey = cacheableRoute && releaseSalt
    ? buildEdgeCacheKey(releaseSalt, hostBucket, "html", url.pathname)
    : null;

  return finalizeDocumentResponse(cspApplied, {
    request: ctx.request,
    waitUntil: ctx.waitUntil,
    edgeCache,
    cacheKey: actualCacheKey,
    pathname,
    cspOptions,
    hostBucket,
    format: "html",
    releaseSalt,
    negotiable,
    cacheableRoute,
  });
};
