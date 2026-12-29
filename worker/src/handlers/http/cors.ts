import { API_HOSTNAME, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { cloneResponse } from "@shared/lib/http-response";

// OD-C15 Option B keeps api.pharos.watch on one year without preload.
// The website's two-year policy is independent of this API commitment.
const API_HSTS = "max-age=31536000; includeSubDomains";
const DEFAULT_CORS_ORIGIN = SITE_ORIGIN;
const MCP_REQUEST_HEADERS = "MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name";

function resolveAllowedCorsOrigins(configured: string): string[] {
  const values = configured
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : [DEFAULT_CORS_ORIGIN];
}

export function resolveCorsOrigin(request: Request, configured: string): string | null {
  const allowedOrigins = resolveAllowedCorsOrigins(configured);
  const requestOrigin = request.headers.get("Origin")?.trim();
  if (!requestOrigin) {
    return allowedOrigins[0];
  }
  if (allowedOrigins.includes(requestOrigin)) {
    return requestOrigin;
  }
  return null;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    // X-Pharos-Admin is a routing marker sent by the site's admin panel
    // (src/lib/admin-access.ts) from both allowed origins; it is NEVER an
    // authentication credential -- admin trust comes from the CF Access JWT
    // (handlers/http/auth.ts trustedAdmin). Do not treat it as a secret.
    "Access-Control-Allow-Headers": `Content-Type, Idempotency-Key, X-API-Key, X-Pharos-Admin, If-None-Match, If-Modified-Since, ${MCP_REQUEST_HEADERS}`,
    "Access-Control-Expose-Headers": "ETag, Age, Date, Cache-Control, X-Data-Age, X-Data-Updated-At, X-Data-Freshness, X-Data-Freshness-Reason, X-Data-Freshness-Budget, X-Safety-Score-Status, X-Safety-Score-Generation, X-Safety-Score-Freshness-Budget, Warning, Retry-After, X-RateLimit-Limit",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": API_HSTS,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function isPublicBadgePath(pathname: string): boolean {
  return pathname.startsWith("/api/badge/");
}

function isPublicMcpRequest(pathname: string, hostname?: string): boolean {
  return pathname === "/api/mcp" && hostname === API_HOSTNAME;
}

function badgeCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Expose-Headers": "ETag, Age, Date, Cache-Control, X-Data-Updated-At, X-Data-Freshness-Budget, X-Safety-Score-Status, X-Safety-Score-Generation, X-Badge-Reason, Retry-After",
    "Access-Control-Max-Age": "86400",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": API_HSTS,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'none'; img-src data:; frame-ancestors 'none'",
  };
}

/**
 * Stateless public MCP CORS policy, strictly scoped to API_HOSTNAME so the ops
 * host (which trusts ambient Cloudflare Access cookies) never gets ACAO: *.
 * Never sets Access-Control-Allow-Credentials or echoes Mcp-Session-Id.
 */
function mcpCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": `Content-Type, X-API-Key, Accept, ${MCP_REQUEST_HEADERS}`,
    "Access-Control-Expose-Headers": "X-RateLimit-Limit, Retry-After, Cache-Control",
    "Access-Control-Max-Age": "86400",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": API_HSTS,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  };
}

export function addCorsHeaders(
  response: Response,
  origin: string | null,
  pathname?: string,
  hostname?: string,
): Response {
  const isBadge = pathname ? isPublicBadgePath(pathname) : false;
  const isPublicMcp = pathname ? isPublicMcpRequest(pathname, hostname) : false;
  const headerEntries = isBadge
    ? badgeCorsHeaders()
    : isPublicMcp
      ? mcpCorsHeaders()
      : corsHeaders(origin);
  return cloneResponse(response, {
    mutateHeaders: (headers) => {
      for (const [key, value] of Object.entries(headerEntries)) {
        headers.set(key, value);
      }
      if (isBadge || isPublicMcp) {
        headers.delete("Vary");
      }
    },
  });
}

export function handleCorsPreflight(request: Request, origin: string | null): Response | null {
  if (request.method !== "OPTIONS") return null;
  const url = new URL(request.url);
  if (isPublicBadgePath(url.pathname)) {
    return new Response(null, { status: 204, headers: badgeCorsHeaders() });
  }
  if (isPublicMcpRequest(url.pathname, url.hostname)) {
    return new Response(null, { status: 204, headers: mcpCorsHeaders() });
  }
  if (request.headers.has("Origin") && !origin) {
    return new Response(null, { status: 403, headers: corsHeaders(null) });
  }
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}
