import {
  DATASET_EDITION_CACHE_CONTROL,
  DATASET_EDITION_CONTENT_TYPES,
  datasetEditionIdentity,
} from "@shared/lib/dataset-edition-storage";
import { etagMatches } from "@shared/lib/http-response";
import type { SocialPreviewBucket } from "@shared/lib/social-preview-storage";

interface Context {
  request: Request;
  env: { SOCIAL_PREVIEWS?: SocialPreviewBucket };
  next: () => Promise<Response>;
}

/**
 * Permanent R2 edition first, then this release's export. The archive holds the
 * first published bytes, so a cited edition never changes on a later release.
 */
export async function onRequest({ request, env, next }: Context): Promise<Response> {
  const edition = datasetEditionIdentity(new URL(request.url).pathname);
  if (!edition || (request.method !== "GET" && request.method !== "HEAD")) return next();
  let archiveRead = false;
  try {
    if (env.SOCIAL_PREVIEWS) {
      const stored = await env.SOCIAL_PREVIEWS.get(edition.key);
      if (stored) {
        const bytes = await stored.arrayBuffer();
        const sha256 = stored.customMetadata?.sha256;
        const headers = {
          "Content-Type": DATASET_EDITION_CONTENT_TYPES[edition.extension],
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": DATASET_EDITION_CACHE_CONTROL,
          "Access-Control-Allow-Origin": "*",
          "X-Content-Type-Options": "nosniff",
          "X-Robots-Tag": "noindex, follow",
          ...(sha256 ? { ETag: `"${sha256}"` } : {}),
        };
        if (sha256 && etagMatches(request.headers.get("If-None-Match"), `"${sha256}"`)) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(request.method === "HEAD" ? null : bytes, { headers });
      }
      archiveRead = true;
    }
  } catch (error) {
    console.warn("[datasets] edition archive read failed", error);
  }
  const bundled = await next();
  if (bundled.status !== 404) return bundled;
  await bundled.body?.cancel();
  // Only a completed archive read can say that the edition was never published.
  return new Response(null, { status: archiveRead ? 404 : 503, headers: { "Cache-Control": "no-store" } });
}
