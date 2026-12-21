import { buildMethodologyEnvelope } from "./api-methodology";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { createHash, randomUUID } from "node:crypto";
import { etagMatches, cloneResponse, createJsonResponse } from "@shared/lib/http-response";
import { addFreshnessHeaders } from "./api-freshness-headers";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { logWorkerEvent } from "./structured-log";

type ApiHandler<T extends unknown[] = unknown[]> = (...args: T) => Promise<Response>;

export interface JsonResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  noStore?: boolean;
  retryAfterSec?: number;
}

export interface ResponseRepresentationPolicy {
  cacheable: boolean;
  identity: unknown;
}

/**
 * Semantic validators deliberately ignore assessment-clock churn. Callers must
 * include every mutable payload overlay (health/reason/version) in the identity.
 * Never pass the cohort/body: only bounded producer identity metadata is hashed.
 */
export function withRepresentationEtag(response: Response, identity: unknown, policy?: ResponseRepresentationPolicy): Response {
  if (!isReusableResponse(response, policy)) return withoutValidators(response);
  return withResponseHeaders(response, {
    ETag: `W/"${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}"`,
  });
}

function isReusableResponse(response: Response, representationPolicy?: ResponseRepresentationPolicy): boolean {
  const policy = response.headers.get("Cache-Control") ?? "";
  const freshness = response.headers.get("X-Data-Freshness");
  return response.status === 200 && !/\b(?:no-store|no-cache|private)\b/i.test(policy)
    && /\b(?:s-maxage|max-age)\s*=\s*[1-9]\d*/i.test(policy)
    && (freshness === null || freshness === "fresh")
    && representationPolicy?.cacheable !== false;
}

function withoutValidators(response: Response): Response {
  if (!response.headers.has("ETag") && !response.headers.has("Last-Modified")) return response;
  return cloneResponse(response, { mutateHeaders: (headers) => {
    headers.delete("ETag");
    headers.delete("Last-Modified");
  } });
}

/** Scope validators to the exact route/query representation before cache admission. */
export function scopeResponseEtag(response: Response, representation: string, cacheable: boolean, policy?: ResponseRepresentationPolicy): Response {
  if (!isReusableResponse(response, policy)) return withoutValidators(response);
  const sourceEtag = response.headers.get("ETag");
  if (!sourceEtag && !cacheable) return response;
  // Without a producer validator, identify this exact response-cache publication.
  // The token is stored with its bytes once, never inferred from a partial clock
  // that could omit independently mutable overlays.
  const scoped = withRepresentationEtag(response, [
    "http-representation-v1", representation,
    sourceEtag ?? ["response-cache-publication", response.headers.get("X-Data-Updated-At"), randomUUID()],
    response.headers.get("X-Data-Freshness"), response.headers.get("X-Data-Freshness-Reason"),
    policy?.identity ?? null,
  ], policy);
  if (scoped.headers.has("Date")) return scoped;
  return withResponseHeaders(scoped, { Date: new Date(Date.now()).toUTCString() });
}

/** Shared admission for edge hits and conditionals, including composed Date bounds. */
export function isResponseWithinFreshLifetime(response: Response): boolean {
  const policy = response.headers.get("Cache-Control") ?? "";
  const ttl = policy.match(/\bs-maxage\s*=\s*(\d+)/i) ?? policy.match(/\bmax-age\s*=\s*(\d+)/i);
  const date = Date.parse(response.headers.get("Date") ?? "");
  const age = Number(response.headers.get("Age") ?? "0");
  const now = Date.now() / 1000;
  if (!ttl || !Number.isFinite(date) || !Number.isFinite(age) || age < 0
    || Math.max(age, Math.max(0, now - date / 1000)) >= Number(ttl[1])) return false;
  const updatedAt = response.headers.get("X-Data-Updated-At");
  const budget = response.headers.get("X-Data-Freshness-Budget");
  return updatedAt === null || budget === null || (Number.isFinite(Number(updatedAt))
    && Number.isFinite(Number(budget)) && now < Number(updatedAt) + Number(budget));
}

/** Shared/edge lifetime ceiling for an otherwise cacheable 200 carrying a `199` advisory. */
export const WARNED_RESPONSE_SHARED_TTL_SEC = 15;

function parseHeaderNumber(value: string | null, min: number): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : null;
}

/**
 * Producer-clock invariant, applied after route warnings and before validators,
 * conditional GET and edge-cache admission. A response that names a producer
 * clock or budget must carry a valid clock and positive runway; every TTL stays
 * inside that runway, and a `199` advisory caps the shared lifetime. Explicit
 * no-store/no-cache/private policies, clock-free composite or immutable
 * lifetimes, and non-200 responses pass through untouched.
 */
export function finalizeProducerClockResponse(response: Response, nowSec = Date.now() / 1000): Response {
  const policy = response.headers.get("Cache-Control") ?? "";
  if (response.status !== 200 || /\b(?:no-store|no-cache|private)\b/i.test(policy)
    || !/\b(?:s-maxage|max-age)\s*=\s*\d/i.test(policy)) return response;
  const clockHeader = response.headers.get("X-Data-Updated-At");
  const budgetHeader = response.headers.get("X-Data-Freshness-Budget");
  let runway = Infinity;
  if (clockHeader !== null || budgetHeader !== null) {
    const updatedAt = parseHeaderNumber(clockHeader, 0);
    const budget = budgetHeader === null ? Infinity : parseHeaderNumber(budgetHeader, Number.MIN_VALUE);
    if (updatedAt === null || budget === null) return noStoreResponse(response);
    runway = Math.floor(updatedAt + budget - nowSec);
    if (!(runway > 0)) return noStoreResponse(response);
  }
  const warned = /(?:^|,)\s*199\b/.test(response.headers.get("Warning") ?? "");
  if (!warned && runway === Infinity) return response;
  const sharedCap = warned ? Math.min(runway, WARNED_RESPONSE_SHARED_TTL_SEC) : runway;
  const maxAge = policy.match(/\bmax-age\s*=\s*(\d+)/i);
  let longestTtl = 0;
  let bounded = policy.replace(/\b(s-maxage|max-age)\s*=\s*(\d+)/gi, (_, name: string, value: string) => {
    const ttl = Math.min(Number(value), name.toLowerCase() === "s-maxage" ? sharedCap : runway);
    longestTtl = Math.max(longestTtl, ttl);
    return `${name}=${ttl}`;
  });
  // Without s-maxage, shared caches reuse max-age; the advisory cap needs its own directive.
  if (warned && maxAge && !/\bs-maxage\s*=/i.test(policy)) {
    bounded += `, s-maxage=${Math.min(Number(maxAge[1]), sharedCap)}`;
  }
  bounded = bounded.replace(/\bstale-while-revalidate\s*=\s*(\d+)/gi, (_, value: string) =>
    `stale-while-revalidate=${Math.max(0, Math.min(Number(value), runway - longestTtl))}`);
  return bounded === policy ? response : withResponseHeaders(response, { "Cache-Control": bounded });
}

/** A 304 keeps the original Date/Age and bounded policy; it never renews a verdict. */
export function conditionalGetResponse(request: Request, response: Response, policy?: ResponseRepresentationPolicy): Response {
  if ((request.method !== "GET" && request.method !== "HEAD") || !isReusableResponse(response, policy)) return withoutValidators(response);
  const etag = response.headers.get("ETag");
  const condition = request.headers.get("If-None-Match");
  if (!etag || !condition) return response;
  if (!isResponseWithinFreshLifetime(response)) return response;
  if (!etagMatches(condition, etag)) return response;
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  headers.delete("Content-Range");
  // Do not await cancellation of a tee branch; another cache writer may consume it.
  void response.body?.cancel().catch(() => undefined);
  return new Response(null, { status: 304, headers });
}


export function withErrorHandler<T extends unknown[]>(endpoint: string, handler: ApiHandler<T>): ApiHandler<T> {
  return async (...args: T): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      logWorkerEvent({
        scope: "api",
        level: "error",
        event: "api_handler_error",
        route: endpoint,
        message: "API handler error",
        error: err,
      });
      return errorResponse(500, "Internal Server Error");
    }
  };
}

export function withResponseHeaders(response: Response, headersInit: HeadersInit): Response {
  return cloneResponse(response, {
    mutateHeaders: (headers) => {
      new Headers(headersInit).forEach((value, key) => {
        headers.set(key, value);
      });
    },
  });
}

export function noStoreResponse(response: Response): Response {
  const uncached = response.headers.get("Cache-Control") === "no-store"
    ? response : withResponseHeaders(response, { "Cache-Control": "no-store" });
  return withoutValidators(uncached);
}

export function errorResponse(status: number, message: string, options: JsonResponseOptions = {}): Response {
  return jsonResponse({ error: message }, { ...options, status });
}

/**
 * Headers-only form. Kept explicit because the previous single signature
 * sniffed its argument shape and misread any header record that happened to
 * carry a `status` / `headers` / `noStore` / `retryAfterSec` key.
 */
export function jsonResponseWithHeaders(body: unknown, headers: Record<string, string>): Response {
  return jsonResponse(body, { headers });
}

export function jsonResponse(body: unknown, options: JsonResponseOptions = {}): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers ?? {}),
  };
  if (options.noStore) {
    headers["Cache-Control"] = "no-store";
  }
  if (options.retryAfterSec != null) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(options.retryAfterSec)));
  }

  return createJsonResponse(body, {
    status: options.status,
    headers,
  });
}

export function methodNotAllowedResponse(message: string, allowedMethods: readonly string[]): Response {
  const response = errorResponse(405, message);
  response.headers.set("Allow", allowedMethods.join(", "));
  return response;
}

interface JsonFreshResponseOptions {
  cacheControl?: string;
  updatedAt?: number | null;
  maxAgeSec?: number;
  headers?: Record<string, string>;
}

export function jsonFreshResponse(body: unknown, options: JsonFreshResponseOptions): Response {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };

  if (options.cacheControl) {
    headers["Cache-Control"] = options.cacheControl;
  }

  if (options.updatedAt != null && options.maxAgeSec != null) {
    return jsonResponseWithHeaders(body, addFreshnessHeaders(headers, options.updatedAt, options.maxAgeSec));
  }

  return jsonResponseWithHeaders(body, headers);
}

export function cacheControlForDegradedPayload(payload: { _meta: { degraded: boolean } }): string {
  return payload._meta.degraded ? CACHE_PROFILES.noStore : CACHE_PROFILES.standard;
}

export function jsonFreshDegradedResponse(payload: { _meta: { degraded: boolean } }, updatedAt: number | null, maxAgeSec: number): Response {
  if (updatedAt == null) {
    return jsonFreshResponse(payload, {
      cacheControl: CACHE_PROFILES.noStore,
      headers: {
        "X-Data-Freshness": "unknown",
        "X-Data-Freshness-Reason": "generation-unavailable",
        "X-Data-Age": "unavailable",
        "X-Data-Updated-At": "unknown",
      },
    });
  }
  return jsonFreshResponse(payload, { cacheControl: cacheControlForDegradedPayload(payload), updatedAt, maxAgeSec });
}

export function undatedDigestHeaders(edition: string): Record<string, string> {
  return {
    "Cache-Control": CACHE_PROFILES.noStore,
    "X-Data-Updated-At": "unknown",
    "X-Data-Age": "unavailable",
    Warning: `199 - "${edition} has no published edition to date the response"`,
  };
}

export function createMethodologyEnvelopeFactory(
  currentVersion: string,
  currentVersionLabel: string,
  defaultChangelogPath: string,
) {
  return (
    asOf: number,
    version = currentVersion,
    versionLabel = version === currentVersion ? currentVersionLabel : toMethodologyVersionLabel(version),
    changelogPath = defaultChangelogPath,
  ) => buildMethodologyEnvelope({ version, versionLabel, currentVersion, currentVersionLabel, changelogPath, asOf });
}
