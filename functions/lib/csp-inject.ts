import { bufferReadableStream } from "@shared/lib/bounded-stream";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  CSP_INVENTORY_FILE,
  CSP_INVENTORY_MAX_BYTES,
  type ContentSecurityPolicyOptions,
  buildStaticContentSecurityPolicy,
  parseReleaseSaltManifest,
} from "@shared/lib/site-csp";
import { cloneResponse } from "@shared/lib/http-response";
import { NOINDEX_HEADER_VALUE } from "./noindex";
import { isHtmlResponse } from "./proxy-utils";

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

const NOINDEX_FOLLOW_HTML_PREFIXES = ["/portfolio", "/yield/coin"] as const;

export interface DocumentSecurityHeaderOptions {
  cspOptions?: ContentSecurityPolicyOptions;
  pathname?: string;
  format?: "html" | "md";
}

export function applyDocumentSecurityHeaders(
  headers: Headers,
  options: DocumentSecurityHeaderOptions = {},
): void {
  headers.set("Content-Security-Policy", buildStaticContentSecurityPolicy(options.cspOptions));
  if (options.cspOptions?.telegramMiniApp) {
    headers.delete("X-Frame-Options");
    headers.set("X-Robots-Tag", NOINDEX_HEADER_VALUE);
    return;
  }
  headers.set("X-Frame-Options", "DENY");
  if (
    options.format === "html"
    && options.pathname
    && NOINDEX_FOLLOW_HTML_PREFIXES.some((prefix) => options.pathname === prefix || options.pathname!.startsWith(`${prefix}/`))
  ) {
    headers.set("X-Robots-Tag", "noindex, follow");
  }
}

export interface InjectHtmlCspOptions {
  method: string;
  cspOptions?: ContentSecurityPolicyOptions;
  pathname?: string;
  noStore?: boolean;
  /** Apply handler-specific header mutations (e.g. Vary, ETag, Cache-Control). */
  mutateHeaders?: (headers: Headers) => void;
}

/**
 * Apply the strict static nonce-free Content-Security-Policy header to an HTML
 * response without decoding or rewriting the body stream. Non-HTML and 304
 * responses pass through untouched.
 */
export function injectHtmlCsp(response: Response, options: InjectHtmlCspOptions): Response {
  if (!isHtmlResponse(response) || response.status === 304) return response;

  return cloneResponse(response, {
    method: options.method,
    mutateHeaders(headers) {
      applyDocumentSecurityHeaders(headers, {
        cspOptions: options.cspOptions,
        pathname: options.pathname,
        format: "html",
      });
      if (options.noStore) {
        headers.set("Cloudflare-CDN-Cache-Control", "no-store");
        headers.set("CDN-Cache-Control", "no-store");
        headers.set(
          "Cache-Control",
          response.status >= 400
            ? "no-store"
            : options.cspOptions?.operatorHost
              ? "private, no-store"
              : "no-store",
        );
      }
      options.mutateHeaders?.(headers);
    },
  });
}
