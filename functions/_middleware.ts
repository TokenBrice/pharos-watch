import { CSP_INVENTORY_FILE, isTelegramMiniAppPath } from "@shared/lib/site-csp";
import { PAGES_APP_HOSTNAME, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  getCanonicalPathForMarkdownAsset,
  getGeneratedMarkdownAssetPath,
  isNegotiableMarkdownRoute,
} from "@shared/lib/markdown-route-policy";
import { cloneResponse } from "@shared/lib/http-response";
import { noindexTextNotFoundResponse } from "./lib/noindex";
import { injectHtmlCsp } from "./lib/csp-inject";
import { resolveOpsUiOrigin } from "./lib/ops-origin";

interface MiddlewareEnv {
  ASSETS?: { fetch: typeof fetch };
  OPS_UI_ORIGIN?: string;
}

interface MiddlewareContext {
  request: Request;
  env: MiddlewareEnv;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
}

const PASSTHROUGH_PREFIXES = ["/_site-data/", "/_next/"] as const;
// What the ops host still serves (each path and its descendants): operator
// workspaces, the admin proxy, the status page and the release marker the
// admin history reads. Passthrough prefixes and public/_routes.json exclusions
// (fonts, icons, logos) never reach this check.
const OPERATOR_HOST_PATHS = ["/admin", "/admin-api", "/api/admin", "/status", "/__pharos_release.json", "/cdn-cgi"] as const;

function isOperatorHostPath(pathname: string): boolean {
  return OPERATOR_HOST_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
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

function addNegotiationCacheHeaders(headers: Headers): void {
  addVaryToken(headers, "Accept");
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  headers.set("CDN-Cache-Control", "no-store");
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

function withNegotiationHeaders(response: Response, method: string): Response {
  return cloneResponse(response, {
    method,
    mutateHeaders: addNegotiationCacheHeaders,
  });
}

function withHtmlCsp(response: Response, { request, env }: MiddlewareContext, pathname: string, operatorHost: boolean): Promise<Response> {
  return injectHtmlCsp(response, {
    assets: env.ASSETS,
    method: request.method,
    cspOptions: { telegramMiniApp: isTelegramMiniAppPath(pathname), operatorHost },
    mutateHeaders: (headers) => addVaryToken(headers, "Accept-Encoding"),
  });
}

function decodeCanonicalPathname(rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (!rawPathname.includes("%")) return decoded;
  const rawSegments = rawPathname.split("/");
  const decodedSegments = decoded.split("/");
  if (rawSegments.length !== decodedSegments.length) return null;
  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i]!;
    const decSeg = decodedSegments[i]!;
    if (decSeg === "." || decSeg === ".." || decSeg.includes("\\") || /[\u0000-\u001f\u007f]/.test(decSeg)) {
      return null;
    }
    if (rawSeg.includes("%")) {
      if (decSeg.includes("%") || decSeg.includes("?") || decSeg.includes("#")) return null;
      if (rawSeg !== encodeURIComponent(decSeg)) return null;
    }
  }
  return decoded;
}

export const onRequest = async (ctx: MiddlewareContext): Promise<Response> => {
  const url = new URL(ctx.request.url);
  const pathname = decodeCanonicalPathname(url.pathname);
  if (pathname === null) return noindexTextNotFoundResponse();

  // The deployment inventory is fetched internally through ASSETS only.
  if (pathname === `/${CSP_INVENTORY_FILE}`) return noindexTextNotFoundResponse();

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

  if (/^\/(?:404|_not-found)\/?$/.test(pathname)) {
    // Read the exported error page directly to bypass asset redirects and conditional responses.
    const asset = await ctx.next(new Request(new URL("/404", url), { method: ctx.request.method }));
    const headers = new Headers(asset.headers);
    headers.set("Cache-Control", "no-store");
    headers.delete("ETag");
    headers.delete("Last-Modified");
    const response = new Response(ctx.request.method === "HEAD" ? null : asset.body, { status: 404, headers });
    return withHtmlCsp(response, ctx, pathname, operatorHost);
  }

  const directMarkdownCanonicalPath = getCanonicalPathForMarkdownAsset(pathname);
  if (directMarkdownCanonicalPath) {
    const directMarkdownResponse = await ctx.next();
    if (!directMarkdownResponse.ok && directMarkdownResponse.status !== 304) return directMarkdownResponse;

    return cloneResponse(directMarkdownResponse, {
      method: ctx.request.method,
      mutateHeaders: (headers) => addDirectMarkdownAssetSeoHeaders(headers, directMarkdownCanonicalPath),
    });
  }

  const shouldTryMarkdown =
    isNegotiableMarkdownRoute(pathname) && prefersMarkdown(ctx.request.headers.get("Accept"));

  if (shouldTryMarkdown && ctx.env.ASSETS) {
    const mdUrl = new URL(url);
    mdUrl.pathname = getGeneratedMarkdownAssetPath(pathname) ?? pathname;
    mdUrl.search = "";
    const mdResponse = await ctx.env.ASSETS.fetch(new Request(mdUrl.toString(), { method: "GET" }));

    if (mdResponse.ok) {
      const markdown = await mdResponse.text();
      const robots = getMarkdownFrontMatterRobots(markdown);
      return cloneResponse(mdResponse, {
        method: ctx.request.method,
        body: markdown,
        mutateHeaders: (headers) => {
          headers.delete("Content-Length");
          headers.set("Content-Type", "text/markdown; charset=utf-8; variant=GFM");
          if (robots) headers.set("X-Robots-Tag", robots);
          addNegotiationCacheHeaders(headers);
        },
      });
    }
    await mdResponse.body?.cancel();
  }

  const fallback = await ctx.next();
  const negotiated = isNegotiableMarkdownRoute(pathname)
    ? withNegotiationHeaders(fallback, ctx.request.method)
    : fallback;
  return withHtmlCsp(negotiated, ctx, pathname, operatorHost);
};
