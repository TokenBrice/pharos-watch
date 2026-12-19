import { bytesToBase64 } from "./base64";
import { API_ORIGIN } from "./runtime-origins";
import { isRecord } from "./type-guards";

const CSP_NONCE_BYTES = 16;

export function createCspNonce(): string {
  const bytes = new Uint8Array(CSP_NONCE_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

interface ContentSecurityPolicyOptions {
  telegramMiniApp?: boolean;
  /** The ops host never loads analytics, so it allows no Google origins. */
  operatorHost?: boolean;
  nonce?: string;
}

export function isTelegramMiniAppPath(pathname: string): boolean {
  return pathname === "/pharoswatchbot/app" || pathname.startsWith("/pharoswatchbot/app/");
}

function buildScriptSrc(options: ContentSecurityPolicyOptions): string {
  // No 'unsafe-eval': the static export, GTM/GA, and telegram-web-app.js all
  // run without eval (verified against the built chunks — Mythos audit P3-58).
  const scriptSrc = [
    "'self'",
    ...(options.nonce ? [`'nonce-${options.nonce}'`] : []),
    ...(options.telegramMiniApp ? ["https://telegram.org/js/telegram-web-app.js"] : []),
    ...(!options.telegramMiniApp && !options.operatorHost ? ["https://www.googletagmanager.com/gtag/js"] : []),
    "https://challenges.cloudflare.com/turnstile/v0/api.js",
  ];
  return scriptSrc.join(" ");
}

export function buildStaticContentSecurityPolicy(options: ContentSecurityPolicyOptions = {}): string {
  const frameAncestors = options.telegramMiniApp
    ? "frame-ancestors https://telegram.org https://*.telegram.org"
    : "frame-ancestors 'none'";
  const googleImageSources = options.telegramMiniApp || options.operatorHost
    ? ""
    : " https://www.google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://www.googletagmanager.com https://*.googletagmanager.com";
  const googleConnectSources = options.telegramMiniApp || options.operatorHost
    ? ""
    : " https://www.google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://www.googletagmanager.com https://*.googletagmanager.com";

  return [
    "default-src 'self'",
    `script-src ${buildScriptSrc(options)}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' https://coin-images.coingecko.com${googleImageSources} https://pbs.twimg.com https://abs.twimg.com data:`,
    `connect-src 'self' ${API_ORIGIN}${googleConnectSources}`,
    "font-src 'self'",
    "frame-src https://challenges.cloudflare.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    frameAncestors,
  ].join("; ");
}

export function buildContentSecurityPolicy(nonce: string | undefined, options: ContentSecurityPolicyOptions = {}): string {
  return buildStaticContentSecurityPolicy({ ...options, nonce });
}

export const CSP_INVENTORY_FILE = "__pharos_csp.json";
export const CSP_INVENTORY_MAX_BYTES = 2 * 1024 * 1024;
export type CspInventory = Readonly<Record<string, readonly number[]>>;

export async function htmlDigest(html: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  return bytesToBase64(new Uint8Array(hash));
}

// The producer writes compact ASCII JSON. Require that exact representation
// so duplicate digest keys cannot silently override an earlier offset list.
export function parseCspInventory(source: string): CspInventory {
  if (source.length > CSP_INVENTORY_MAX_BYTES || !source.startsWith("{")) throw new Error("Invalid CSP inventory");
  const data: unknown = JSON.parse(source);
  if (!isRecord(data) || JSON.stringify(data) !== source) {
    throw new Error("Invalid CSP inventory");
  }
  const entries = Object.entries(data);
  if (!entries.length) {
    throw new Error("Invalid CSP inventory");
  }
  const inventory: Record<string, readonly number[]> = {};
  for (const [digest, rawOffsets] of entries) {
    if (!/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(digest) || !Array.isArray(rawOffsets)) {
      throw new Error("Invalid CSP inventory entry");
    }
    const offsets: number[] = [];
    for (let i = 0; i < rawOffsets.length; i++) {
      const pos: unknown = rawOffsets[i];
      if (typeof pos !== "number" || !Number.isSafeInteger(pos) || pos < 7 || (i > 0 && pos <= offsets[i - 1]! + 7)) {
        throw new Error("Invalid script offsets");
      }
      offsets.push(pos);
    }
    inventory[digest] = offsets;
  }
  return inventory;
}

export function isScriptInsertionPoint(html: string, pos: number): boolean {
  return html.slice(pos - 7, pos).toLowerCase() === "<script" && /[\t\n\f\r >]/.test(html.charAt(pos));
}

// Both parse5 source locations and String.slice count UTF-16 code units.
// Only the complete, original UTF-8 document can select insertion points.
export async function addNonceToInlineScripts(
  html: string,
  nonce: string,
  inventory: CspInventory | undefined,
): Promise<string> {
  if (!inventory) return html;
  const offsets = inventory[await htmlDigest(html)];
  if (!offsets?.length) return html;
  let end = html.length;
  const parts: string[] = [];
  for (let i = offsets.length - 1; i >= 0; i--) {
    const pos = offsets[i];
    if (!isScriptInsertionPoint(html, pos)) return html;
    parts.push(html.slice(pos, end), ` nonce="${nonce}"`);
    end = pos;
  }
  parts.push(html.slice(0, end));
  return parts.reverse().join("");
}
