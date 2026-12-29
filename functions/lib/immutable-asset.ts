import { etagMatches } from "@shared/lib/http-response";
import { applySecurityHeaders } from "./security-headers";
import { getEdgeCache } from "./edge-cache";

export async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function emptyError(status: number): Response {
  return new Response(null, {
    status,
    headers: applySecurityHeaders(new Headers({
      "Cache-Control": "no-store",
      ...(status === 405 ? { Allow: "GET, HEAD" } : {}),
    })),
  });
}

function responseStatus(request: Request, headers: Headers): number {
  const etag = headers.get("ETag");
  return etag && etagMatches(request.headers.get("If-None-Match"), etag) ? 304 : 200;
}

/** Only GET representations with a validator can satisfy a POP hit. */
export async function matchImmutable(request: Request, cacheKey: Request): Promise<Response | null> {
  try {
    const cached = await getEdgeCache()?.match(cacheKey);
    if (!cached) return null;
    if (cached.status !== 200 || !cached.headers.get("ETag")) {
      void cached.body?.cancel().catch(() => undefined);
      return null;
    }
    const headers = applySecurityHeaders(new Headers(cached.headers));
    const status = responseStatus(request, headers);
    if (status === 304 || request.method === "HEAD") {
      void cached.body?.cancel().catch(() => undefined);
      return new Response(null, { status, headers });
    }
    return new Response(cached.body, { headers });
  } catch {
    return null;
  }
}

/** Store the full verified representation even on a cold HEAD or conditional GET. */
export async function respondImmutable(
  request: Request,
  body: ArrayBuffer | Uint8Array<ArrayBuffer> | string,
  fields: HeadersInit,
  pop?: { cacheKey: Request; waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  const headers = applySecurityHeaders(new Headers(fields));
  if (pop) {
    try {
      const store = getEdgeCache()?.put(pop.cacheKey, new Response(body, { headers })).catch(() => undefined);
      if (store && pop.waitUntil) pop.waitUntil(store);
      else await store;
    } catch {
      // The backing store remains authoritative when the Cache API is unavailable.
    }
  }
  const status = responseStatus(request, headers);
  return new Response(status === 304 || request.method === "HEAD" ? null : body, { status, headers });
}
