import type { KVNamespace } from "@shared/types/cloudflare-runtime";
import { bufferReadableStream } from "@shared/lib/bounded-stream";
import { DailySocialManifestSchema, dailySocialImageKey, dailySocialManifestKey, DAILY_SOCIAL_IMAGE_MAX_BYTES } from "@shared/lib/daily-social-manifest";
import { etagMatches } from "@shared/lib/http-response";
import { applySecurityHeaders, withSecurityHeaders } from "../lib/security-headers";

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

interface Context {
  request: Request;
  env: { SELECTOR_SNAPSHOTS?: KVNamespace };
  waitUntil?: (promise: Promise<unknown>) => void;
}

async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Immutable daily graphics and their manifest (published last as a commit marker). */
export async function onRequest({ request, env, waitUntil }: Context): Promise<Response> {
  const fail = (status: number) => new Response(null, {
    status,
    headers: applySecurityHeaders(new Headers({
      "Cache-Control": "no-store",
      ...(status === 405 ? { Allow: "GET, HEAD" } : {}),
    })),
  });
  if (request.method !== "GET" && request.method !== "HEAD") return fail(405);
  const match = /^\/social-posts\/(\d{4}-\d{2}-\d{2})\.(png|json)$/.exec(new URL(request.url).pathname);
  if (!match) return fail(404);
  const [, date, extension] = match;
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) return fail(404);
  const canonicalUrl = new URL(`/social-posts/${date}.${extension}`, request.url).toString();
  const cacheKey = new Request(canonicalUrl, { method: "GET" });
  const edgeCache = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached && cached.status === 200) {
        const cachedEtag = cached.headers.get("etag");
        if (cachedEtag) {
          const cachedHeaders = applySecurityHeaders(new Headers(cached.headers));
          if (etagMatches(request.headers.get("If-None-Match"), cachedEtag)) {
            await cached.body?.cancel();
            return new Response(null, { status: 304, headers: cachedHeaders });
          }
          if (request.method === "HEAD") {
            await cached.body?.cancel();
            return new Response(null, { status: 200, headers: cachedHeaders });
          }
          return withSecurityHeaders(cached);
        }
      }
      await cached?.body?.cancel();
    } catch {
      // Cache API failures must fail open to KV.
    }
  }
  if (!env.SELECTOR_SNAPSHOTS) return fail(503);
  try {
    const manifestStream = await env.SELECTOR_SNAPSHOTS.get(dailySocialManifestKey(date), "stream");
    if (!manifestStream) return fail(404);
    const manifestBytes = (await bufferReadableStream(manifestStream, { maxBytes: 32_768 })).bytes;
    const manifest = DailySocialManifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes)));
    if (manifest.snapshot.editionDate !== date) return fail(502);
    let bytes = manifestBytes;
    let etag: string;
    if (extension === "png") {
      const stream = await env.SELECTOR_SNAPSHOTS.get(dailySocialImageKey(date, manifest.imageSha256), "stream");
      if (!stream) return fail(404);
      bytes = (await bufferReadableStream(stream, { maxBytes: DAILY_SOCIAL_IMAGE_MAX_BYTES })).bytes;
      if (![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return fail(502);
      if (await sha256HexBytes(bytes) !== manifest.imageSha256) return fail(502);
      etag = `"${manifest.imageSha256}"`;
    } else {
      etag = `"${await sha256HexBytes(manifestBytes)}"`;
    }
    const headers = applySecurityHeaders(new Headers({
      "Content-Type": extension === "png" ? "image/png" : "application/json; charset=utf-8",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    }));
    const notModified = etagMatches(request.headers.get("If-None-Match"), etag);
    if (edgeCache) {
      try {
        const store = Promise.resolve(edgeCache.put(cacheKey, new Response(bytes, { status: 200, headers }))).catch(() => {});
        if (waitUntil) waitUntil(store);
        else await store;
      } catch {
        // Cache write failures must not break a verified response.
      }
    }
    if (notModified) return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : bytes, { headers });
  } catch {
    return fail(502);
  }
}
