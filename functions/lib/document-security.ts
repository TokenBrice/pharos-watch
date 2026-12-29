import { bufferReadableStream } from "@shared/lib/bounded-stream";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  CSP_INVENTORY_FILE,
  CSP_INVENTORY_MAX_BYTES,
  NOINDEX_FOLLOW_HTML_PREFIXES,
  SITE_HSTS,
  type ContentSecurityPolicyOptions,
  buildStaticContentSecurityPolicy,
  parseReleaseSaltManifest,
} from "@shared/lib/site-csp";
import { NOINDEX_HEADER_VALUE } from "./noindex";

type Assets = { fetch: typeof fetch };

// One immutable Pages bundle per isolate. Binding wrappers can change across
// requests, so retain only the validated release salt, never a binding or pending fetch.
let cachedReleaseSalt: string | undefined;

export function resetReleaseSaltCacheForTests(): void {
  cachedReleaseSalt = undefined;
}

export async function loadReleaseSalt(assets?: Assets): Promise<string | undefined> {
  if (!assets) return undefined;
  if (cachedReleaseSalt) return cachedReleaseSalt;
  try {
    const response = await assets.fetch(new Request(new URL(`/${CSP_INVENTORY_FILE}`, SITE_ORIGIN)));
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return undefined;
    }
    const { bytes } = await bufferReadableStream(response.body, { maxBytes: CSP_INVENTORY_MAX_BYTES });
    cachedReleaseSalt = parseReleaseSaltManifest(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).releaseSalt;
    return cachedReleaseSalt;
  } catch {
    // Missing or invalid manifest fails safe: bypasses edge caching without breaking HTML serving.
    return undefined;
  }
}

interface DocumentSecurityHeaderOptions {
  cspOptions: ContentSecurityPolicyOptions;
  pathname?: string;
  format: "html" | "md";
}

export function applyDocumentSecurityHeaders(
  headers: Headers,
  options: DocumentSecurityHeaderOptions,
): void {
  headers.set("Strict-Transport-Security", SITE_HSTS);
  headers.set("Content-Security-Policy", buildStaticContentSecurityPolicy(options.cspOptions));
  if (options.cspOptions.telegramMiniApp) {
    headers.delete("X-Frame-Options");
    headers.set("X-Robots-Tag", NOINDEX_HEADER_VALUE);
    return;
  }
  headers.set("X-Frame-Options", "DENY");
  const { pathname } = options;
  if (
    options.format === "html"
    && pathname
    && NOINDEX_FOLLOW_HTML_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  ) {
    headers.set("X-Robots-Tag", "noindex, follow");
  }
}

export function setOuterCdnNoStore(headers: Headers): void {
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  headers.set("CDN-Cache-Control", "no-store");
}
