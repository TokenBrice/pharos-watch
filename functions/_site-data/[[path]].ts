import { resolveApiRequestRouteMetric } from "@shared/lib/request-attribution";
import { SITE_HSTS } from "@shared/lib/site-csp";
import { readSiteSessionCookie, SITE_SESSION_HEADER, SITE_SESSION_HINT_HEADER } from "@shared/lib/site-session-token";
import {
  SITE_DATA_ALLOWED_METHOD,
  SITE_DATA_CLIENT_IP_HEADER,
  SITE_DATA_PROXY_SECRET_HEADER,
  isSiteDataAllowedMethod,
  resolveSiteDataUpstreamPath,
} from "@shared/lib/site-data-lane";
import {
  jsonError,
  buildUpstreamHeaders as buildUpstreamHeadersShared,
  buildProxyResponse as buildProxyResponseShared,
} from "../lib/proxy-utils";
import { isRequestSourceAttributionDisabled, recordSiteDataRequest } from "../lib/request-attribution";
import { rejectIfNotSiteDataUiOrigin } from "../lib/site-data-origin";
import { isSiteDataRateLimited } from "../lib/site-data-rate-limit";
import { resolveSiteApiOrigin, validatePagesSiteDataProxyEnv, type SiteDataProxyEnv } from "../lib/site-api-env";
import { withNoindex } from "../lib/noindex";
import {
  createProxyRequest,
  rejectInvalidProxyEnvironment,
  runPagesProxy,
  type PagesProxyContext,
} from "../lib/pages-proxy-harness";
import { resolveSiteDataRequestedPath } from "../lib/proxy-paths";

const FORWARDED_REQUEST_HEADERS = ["Accept", "If-None-Match", "If-Modified-Since"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  SITE_SESSION_HINT_HEADER,
  "Age",
  "Cache-Control",
  "Content-Type",
  "Date",
  "ETag",
  "Last-Modified",
  "Warning",
  "X-Data-Age",
  "X-Data-Updated-At",
  "X-Data-Freshness",
  "X-Data-Freshness-Reason",
  "X-Data-Freshness-Budget",
  "X-Safety-Score-Status",
  "X-Safety-Score-Generation",
  "X-Safety-Score-Freshness-Budget",
  "X-Content-Type-Options",
  "Referrer-Policy",
  "Content-Security-Policy",
  "Vary",
  "Access-Control-Allow-Origin",
  "Access-Control-Allow-Methods",
  "Access-Control-Allow-Headers",
  "Access-Control-Expose-Headers",
  "Access-Control-Max-Age",
] as const;

type SiteDataProxyContext = PagesProxyContext<SiteDataProxyEnv>;

function methodNotAllowed(): Response {
  return jsonError(405, "Method not allowed", { Allow: SITE_DATA_ALLOWED_METHOD });
}

function buildUpstreamHeaders(request: Request, env: SiteDataProxyEnv): Headers {
  const secret = env.SITE_API_SHARED_SECRET?.trim() ?? "";
  const session = readSiteSessionCookie(request.headers.get("Cookie"));
  return buildUpstreamHeadersShared(request, FORWARDED_REQUEST_HEADERS, {
    ...(session ? { [SITE_SESSION_HEADER]: session } : {}),
    [SITE_DATA_PROXY_SECRET_HEADER]: secret,
    // The edge sets CF-Connecting-IP and strips client-supplied copies. Forward
    // it so the Worker can key site-lane limits per reader instead of collapsing
    // every caller into one shared bucket.
    [SITE_DATA_CLIENT_IP_HEADER]: request.headers.get("CF-Connecting-IP") ?? "unknown",
  });
}

function buildProxyResponse(upstreamResponse: Response): Response {
  // The browser sees the website host, so the API's shorter HSTS must not replace its policy.
  const response = buildProxyResponseShared(upstreamResponse, FORWARDED_RESPONSE_HEADERS);
  response.headers.set("Strict-Transport-Security", SITE_HSTS);
  return response;
}

async function queueSiteDataTelemetry(
  context: SiteDataProxyContext,
  upstreamPath: string,
  deliveryPath: "pages-upstream-fetch" | "pages-upstream-timeout" | "pages-upstream-error",
  upstreamLane: "" | "site-api" = "",
): Promise<void> {
  if (isRequestSourceAttributionDisabled(context.env)) {
    return;
  }

  const route = resolveApiRequestRouteMetric(upstreamPath);
  if (!context.env.DB) {
    return;
  }

  if (!route) {
    console.warn(`[site-data-proxy] Attribution route unavailable for ${upstreamPath}`);
    return;
  }

  const promise = recordSiteDataRequest(context.env.DB, route, deliveryPath, upstreamLane).catch((error: unknown) => {
    console.warn("[site-data-proxy] Failed to record site-data attribution:", error);
  });
  if (typeof context.waitUntil === "function") {
    context.waitUntil(promise);
    return;
  }

  await promise;
}

export const onRequest = async (context: SiteDataProxyContext): Promise<Response> =>
  runPagesProxy(context, {
    logPrefix: "site-data-proxy",
    // Every response on this website-data lane, including early rejections,
    // transport errors and conditional 304s, is a machine read rather than a
    // search result. The policy stays local to this Function.
    finalizeResponse: (_context, response) => withNoindex(response),
    rejectRequest: ({ request, env }) => {
      const rejected = rejectIfNotSiteDataUiOrigin(request, env, () => jsonError(404, "Not found"));
      if (rejected) {
        return rejected;
      }

      return isSiteDataAllowedMethod(request.method) ? null : methodNotAllowed();
    },
    validateEnv: ({ env }) => {
      return rejectInvalidProxyEnvironment({
        issues: validatePagesSiteDataProxyEnv(env),
        fatalCodes: ["site-api-origin-missing", "site-api-origin-invalid", "site-api-secret-missing"],
        logPrefix: "site-data-proxy",
        publicMessage: "Site API proxy is not configured",
      });
    },
    resolveUpstreamPath: ({ params }) => {
      const requestedPath = resolveSiteDataRequestedPath(params);
      return requestedPath ? resolveSiteDataUpstreamPath(requestedPath) : null;
    },
    rejectUpstreamPath: (_context, upstreamPath) => (upstreamPath ? null : jsonError(404, "Not found")),
    // Only admitted reads are metered, so path/method rejections stay unmetered.
    beforeFetch: async ({ request, env }) =>
      (await isSiteDataRateLimited(request, env))
        ? jsonError(429, "Too many requests", { "Retry-After": "60" })
        : null,
    buildUpstreamRequest: ({ request, env }, upstreamPath) => {
      const upstreamHeaders = buildUpstreamHeaders(request, env);

      const upstreamOrigin = resolveSiteApiOrigin(env);
      if (!upstreamOrigin) {
        return jsonError(500, "Site API proxy is not configured");
      }

      return createProxyRequest({
        request,
        origin: upstreamOrigin,
        path: upstreamPath,
        search: new URL(request.url).search,
        method: "GET",
        headers: upstreamHeaders,
        label: "Site API",
        serviceBinding: env.SITE_API,
        // Stream large reads (e.g. /api/report-cards/v9) instead of holding up to
        // 24 MiB per request inside the 128 MiB Pages isolate. Header timeout
        // clears once response headers arrive; per-chunk idle timeout still bounds stalled bodies.
        streamBody: true,
      });
    },
    onFetchError: async (proxyContext, upstreamPath, errorKind, response) => {
      await queueSiteDataTelemetry(
        proxyContext,
        upstreamPath,
        errorKind === "timeout" ? "pages-upstream-timeout" : "pages-upstream-error",
        "site-api",
      );
      return response;
    },
    buildResponse: async (proxyContext, upstreamPath, upstreamResponse) => {
      const response = buildProxyResponse(upstreamResponse);
      await queueSiteDataTelemetry(proxyContext, upstreamPath, "pages-upstream-fetch", "site-api");
      return response;
    },
  });
