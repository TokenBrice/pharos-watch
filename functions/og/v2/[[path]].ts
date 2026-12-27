import { bufferReadableStream } from "@shared/lib/bounded-stream";
import {
  SOCIAL_PREVIEW_ASSET_CACHE_CONTROL,
  SOCIAL_PREVIEW_ASSET_MAX_BYTES,
  assertSocialPreviewPng,
  socialPreviewAssetIdentity,
} from "@shared/lib/social-preview-asset";
import type { SocialPreviewBucket } from "@shared/lib/social-preview-storage";
import { emptyError, matchImmutable, respondImmutable } from "../../lib/immutable-asset";

interface Context {
  request: Request;
  env: { SOCIAL_PREVIEWS?: SocialPreviewBucket };
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** POP cache -> permanent R2 primary/archive -> current export fallback (when bundled). */
export async function onRequest({ request, env, next, waitUntil }: Context): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return emptyError(405);
  const identity = socialPreviewAssetIdentity(new URL(request.url).pathname);
  if (!identity) return emptyError(404);
  const canonicalUrl = new URL(`/og/v2/${identity.filename}`, request.url).toString();
  const cacheKey = new Request(canonicalUrl, { method: "GET" });
  const cached = await matchImmutable(request, cacheKey);
  if (cached) return cached;
  try {
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    let r2Failed = false;
    if (env.SOCIAL_PREVIEWS) {
      // Production exports are R2-first (omitting out/og/v2/), so consult permanent
      // storage first and avoid an unnecessary static-asset miss probe. Objects from
      // every publisher generation are served: no metadata is required.
      // Catch R2 read/PNG validation errors separately so a bundled static export
      // fallback can still serve a verified PNG before returning 502.
      try {
        const stored = await env.SOCIAL_PREVIEWS.get(identity.key);
        if (stored) {
          const candidate = new Uint8Array(await stored.arrayBuffer());
          assertSocialPreviewPng(candidate);
          bytes = candidate;
        }
      } catch {
        r2Failed = true;
        bytes = null;
      }
    }
    if (!bytes) {
      // Read complete static bytes even for HEAD/conditional requests: a 304 or
      // cached metadata alone cannot establish PNG integrity. Never fetch a live image.
      const staticHeaders = new Headers(request.headers);
      for (const header of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "range", "if-range"]) staticHeaders.delete(header);
      const staticResponse = await next(new Request(request, { method: "GET", headers: staticHeaders }));
      if (staticResponse.status === 200) {
        if (staticResponse.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/png" || !staticResponse.body) {
          await staticResponse.body?.cancel();
          return emptyError(502);
        }
        bytes = (await bufferReadableStream(staticResponse.body, { maxBytes: SOCIAL_PREVIEW_ASSET_MAX_BYTES })).bytes;
        assertSocialPreviewPng(bytes);
      } else {
        await staticResponse.body?.cancel();
        if (r2Failed || staticResponse.status !== 404) return emptyError(502);
        return emptyError(env.SOCIAL_PREVIEWS ? 404 : 503);
      }
    }
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const etag = `"${hash}"`;
    // Indexable: Article JSON-LD names these images.
    return respondImmutable(request, bytes, {
      "Content-Type": "image/png",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": SOCIAL_PREVIEW_ASSET_CACHE_CONTROL,
      ETag: etag,
    }, { cacheKey, waitUntil });
  } catch {
    return emptyError(502);
  }
}
