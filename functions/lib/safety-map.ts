import type { KVNamespace } from "@shared/types/cloudflare-runtime";
import { cloneResponse } from "@shared/lib/http-response";
import { applySecurityHeaders } from "./security-headers";

export interface SafetyMapEnv {
  SELECTOR_SNAPSHOTS?: KVNamespace;
}

export interface SafetyMapContext {
  request: Request;
  env: SafetyMapEnv;
}

export const SAFETY_MAP_ARCHIVE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const SAFETY_MAP_LATEST_CACHE_CONTROL =
  "public, max-age=60, s-maxage=300, stale-while-revalidate=86400";
export const SAFETY_MAP_ARCHIVE_CACHE_CONTROL =
  "public, max-age=31536000, s-maxage=31536000, immutable";

export const SAFETY_MAP_JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, follow",
} as const;

export const SAFETY_MAP_ERROR_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export type SafetyMapReadMethod = "GET" | "HEAD";

export function getSafetyMapReadMethod(request: Request): SafetyMapReadMethod | null {
  const method = request.method.toUpperCase();
  return method === "GET" || method === "HEAD" ? method : null;
}

function mergeSafetyMapHeaders(base: Record<string, string>, extra?: HeadersInit): Headers {
  const responseHeaders = new Headers(base);
  if (extra) {
    new Headers(extra).forEach((value, key) => responseHeaders.set(key, value));
  }
  return applySecurityHeaders(responseHeaders);
}

export function safetyMapJsonResponse(
  status: number,
  body: unknown,
  method: SafetyMapReadMethod,
  headers?: HeadersInit,
): Response {
  return new Response(method === "HEAD" ? null : `${JSON.stringify(body)}\n`, {
    status,
    headers: mergeSafetyMapHeaders(SAFETY_MAP_JSON_HEADERS, headers),
  });
}

export function safetyMapTextError(status: number, message: string, headers?: HeadersInit): Response {
  return new Response(`${message}\n`, {
    status,
    headers: mergeSafetyMapHeaders(SAFETY_MAP_ERROR_HEADERS, headers),
  });
}

export function withoutSafetyMapBody(response: Response): Response {
  return cloneResponse(response, { body: null });
}

export type SafetyMapKvReadResult<T> =
  | { ok: true; value: T | null }
  | { ok: false; error: unknown };

export async function readSafetyMapKv<T>(read: () => Promise<T | null>): Promise<SafetyMapKvReadResult<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    console.warn("[safety-map] KV read failure", error);
    return { ok: false, error };
  }
}

export async function serveSafetyMapImage(
  env: SafetyMapEnv,
  keys: readonly string[],
  contentType: string,
  cacheControl: string,
): Promise<Response> {
  const store = env.SELECTOR_SNAPSHOTS;
  if (store) {
    for (const key of keys) {
      const result = await readSafetyMapKv(() => store.get(key, { type: "arrayBuffer" }));
      if (!result.ok) return safetyMapTextError(503, "Safety map store temporarily unavailable");
      if (result.value?.byteLength) return new Response(result.value, {
        headers: applySecurityHeaders(new Headers({
          "Content-Type": contentType, "Content-Length": String(result.value.byteLength),
          "X-Content-Type-Options": "nosniff", "Cache-Control": cacheControl,
        })),
      });
    }
  }
  return safetyMapTextError(404, "Safety map is not available");
}
