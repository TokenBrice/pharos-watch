import {
  assertDatasetEdition,
  DATASET_EDITION_CACHE_CONTROL,
  DATASET_EDITION_CONTENT_TYPES,
  datasetEditionIdentity,
} from "@shared/lib/dataset-edition-storage";
import type { SocialPreviewBucket } from "@shared/lib/social-preview-storage";
import { emptyError, respondImmutable } from "../lib/immutable-asset";
import { applySecurityHeaders } from "../lib/security-headers";

interface Context {
  request: Request;
  env: { SOCIAL_PREVIEWS?: SocialPreviewBucket };
  next: (input?: Request) => Promise<Response>;
}

/**
 * Permanent R2 edition first, then this release's export. The archive holds the
 * first published bytes, so a cited edition never changes on a later release.
 * While the archive is unreadable, an export file that proves it is this edition
 * may stand in, uncached. Any other file gets a 503.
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
        return respondImmutable(request, bytes, {
          "Content-Type": DATASET_EDITION_CONTENT_TYPES[edition.extension],
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": DATASET_EDITION_CACHE_CONTROL,
          "Access-Control-Allow-Origin": "*",
          "X-Robots-Tag": "noindex, follow",
          ...(sha256 ? { ETag: `"${sha256}"` } : {}),
        });
      }
      archiveRead = true;
    }
  } catch (error) {
    console.warn("[datasets] edition archive read failed", error);
  }
  if (archiveRead) {
    const bundled = await next();
    if (bundled.status !== 404) return bundled;
    await bundled.body?.cancel();
    return emptyError(404);
  }
  try {
    // A plain GET, because a HEAD or conditional read returns no bytes to check.
    const bundled = await next(new Request(request.url));
    const bytes = new Uint8Array(await bundled.arrayBuffer());
    const headers = applySecurityHeaders(new Headers(bundled.headers));
    headers.set("Cache-Control", "no-store");
    if (!bundled.ok) throw new Error(`export returned HTTP ${bundled.status}`);
    assertDatasetEdition(edition, bytes);
    return new Response(request.method === "HEAD" ? null : bytes, { headers });
  } catch (error) {
    console.warn("[datasets] no verified export for an unreadable archive", error);
    return emptyError(503);
  }
}
