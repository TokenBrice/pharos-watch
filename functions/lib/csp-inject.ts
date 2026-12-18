import { bufferReadableStream } from "@shared/lib/bounded-stream";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  CSP_INVENTORY_FILE,
  CSP_INVENTORY_MAX_BYTES,
  type CspInventory,
  parseCspInventory,
  addNonceToInlineScripts,
  buildContentSecurityPolicy,
  createCspNonce,
} from "@shared/lib/site-csp";
import { cloneResponse } from "@shared/lib/http-response";
import { NOINDEX_HEADER_VALUE } from "./noindex";
import { isHtmlResponse } from "./proxy-utils";

type Assets = { fetch: typeof fetch };

// One immutable Pages bundle per isolate. Binding wrappers can change across
// requests, so retain only validated data, never a binding or pending fetch.
let cachedInventory: CspInventory | undefined;

export function resetCspInventoryCacheForTests(): void {
  cachedInventory = undefined;
}

async function loadInventory(assets?: Assets): Promise<CspInventory | undefined> {
  if (!assets) return;
  if (cachedInventory) return cachedInventory;
  try {
    const response = await assets.fetch(new Request(new URL(`/${CSP_INVENTORY_FILE}`, SITE_ORIGIN)));
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return;
    }
    const { bytes } = await bufferReadableStream(response.body, { maxBytes: CSP_INVENTORY_MAX_BYTES });
    cachedInventory = parseCspInventory(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return cachedInventory;
  } catch {
    // An unavailable or invalid deployment asset must never authorize scripts.
    return;
  }
}

export interface InjectHtmlCspOptions {
  assets?: Assets;
  method: string;
  cspOptions?: { telegramMiniApp?: boolean; operatorHost?: boolean };
  /** Apply handler-specific header mutations (e.g. Vary) before the body is rewritten. */
  mutateHeaders?: (headers: Headers) => void;
}

/**
 * Rewrite an HTML response to carry a fresh CSP nonce and no-store cache headers.
 * Non-HTML and bodyless 304 responses pass through untouched: a 304 cannot carry a
 * body, and a new nonce would not match the HTML the client revalidated. The decoded body is returned, so any
 * inherited upstream Content-Encoding is dropped to keep the transport encoding sane.
 */
export async function injectHtmlCsp(response: Response, options: InjectHtmlCspOptions): Promise<Response> {
  if (!isHtmlResponse(response) || response.status === 304) return response;

  const nonce = createCspNonce();
  const head = options.method === "HEAD";
  const original = head ? null : await response.text();
  const html = original === null ? null : await addNonceToInlineScripts(original, nonce, await loadInventory(options.assets));
  const policy = buildContentSecurityPolicy(head || html !== original ? nonce : undefined, options.cspOptions);

  return cloneResponse(response, {
    body: html,
    mutateHeaders(headers) {
      headers.set("Content-Security-Policy", policy);
      headers.set("Cloudflare-CDN-Cache-Control", "no-store");
      headers.set("CDN-Cache-Control", "no-store");
      headers.delete("Content-Length");
      // response.text() is decoded. Let the edge negotiate compression again.
      if (!head) headers.delete("Content-Encoding");
      if (options.cspOptions?.telegramMiniApp) {
        headers.delete("X-Frame-Options");
        headers.set("X-Robots-Tag", NOINDEX_HEADER_VALUE);
      }
      options.mutateHeaders?.(headers);
    },
  });
}
