import type { KVNamespace } from "@shared/types/cloudflare-runtime";
import { bufferReadableStream } from "@shared/lib/bounded-stream";
import { DailySocialManifestSchema, dailySocialImageKey, dailySocialManifestKey, DAILY_SOCIAL_IMAGE_MAX_BYTES } from "@shared/lib/daily-social-manifest";
import { emptyError, matchImmutable, respondImmutable } from "../lib/immutable-asset";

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
  if (request.method !== "GET" && request.method !== "HEAD") return emptyError(405);
  const match = /^\/social-posts\/(\d{4}-\d{2}-\d{2})\.(png|json)$/.exec(new URL(request.url).pathname);
  if (!match) return emptyError(404);
  const [, date, extension] = match;
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) return emptyError(404);
  const canonicalUrl = new URL(`/social-posts/${date}.${extension}`, request.url).toString();
  const cacheKey = new Request(canonicalUrl, { method: "GET" });
  const cached = await matchImmutable(request, cacheKey);
  if (cached) return cached;
  if (!env.SELECTOR_SNAPSHOTS) return emptyError(503);
  try {
    const manifestStream = await env.SELECTOR_SNAPSHOTS.get(dailySocialManifestKey(date), "stream");
    if (!manifestStream) return emptyError(404);
    const manifestBytes = (await bufferReadableStream(manifestStream, { maxBytes: 32_768 })).bytes;
    const manifest = DailySocialManifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes)));
    if (manifest.snapshot.editionDate !== date) return emptyError(502);
    let bytes = manifestBytes;
    let etag: string;
    if (extension === "png") {
      const stream = await env.SELECTOR_SNAPSHOTS.get(dailySocialImageKey(date, manifest.imageSha256), "stream");
      if (!stream) return emptyError(404);
      bytes = (await bufferReadableStream(stream, { maxBytes: DAILY_SOCIAL_IMAGE_MAX_BYTES })).bytes;
      if (![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return emptyError(502);
      if (await sha256HexBytes(bytes) !== manifest.imageSha256) return emptyError(502);
      etag = `"${manifest.imageSha256}"`;
    } else {
      etag = `"${await sha256HexBytes(manifestBytes)}"`;
    }
    return respondImmutable(request, bytes, {
      "Content-Type": extension === "png" ? "image/png" : "application/json; charset=utf-8",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: etag,
      "X-Robots-Tag": "noindex",
    }, { cacheKey, waitUntil });
  } catch {
    return emptyError(502);
  }
}
