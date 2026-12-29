import { API_ORIGIN } from "./runtime-origins";
import { isRecord } from "./type-guards";

export const SITE_HSTS = "max-age=63072000; includeSubDomains; preload";
export const NOINDEX_FOLLOW_HTML_PREFIXES = ["/portfolio", "/yield/coin"] as const;

export interface ContentSecurityPolicyOptions {
  telegramMiniApp?: boolean;
  /** The ops host never loads analytics, so it allows no Google origins. */
  operatorHost?: boolean;
}

export function isTelegramMiniAppPath(pathname: string): boolean {
  return pathname === "/pharoswatchbot/app" || pathname.startsWith("/pharoswatchbot/app/");
}

function buildScriptSrc(options: ContentSecurityPolicyOptions): string {
  // Strict static script-src: zero 'unsafe-inline', zero 'unsafe-eval', and no
  // per-request nonces because postbuild externalizes all executable inline
  // scripts into content-hashed /_next/static/inline/<hash>.js assets.
  const scriptSrc = [
    "'self'",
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

export const CSP_INVENTORY_FILE = "__pharos_csp.json";
export const CSP_INVENTORY_MAX_BYTES = 4096;
export const NON_EXECUTABLE_SCRIPT_TYPES = new Set(["application/ld+json", "application/json"]);

export function normalizeScriptType(rawType: string | undefined): string {
  return (rawType ?? "").split(";", 1)[0].trim().toLowerCase();
}

export interface ReleaseSaltManifest {
  readonly v: 2;
  readonly releaseSalt: string;
}

const RELEASE_SALT_RE = /^[a-f0-9]{16,64}$/;

// The producer writes compact ASCII JSON. Reject non-canonical JSON, extra keys,
// or non-hex salts so edge cache keys cannot be injected or poisoned.
export function parseReleaseSaltManifest(source: string): ReleaseSaltManifest {
  if (source.length > CSP_INVENTORY_MAX_BYTES || !source.startsWith("{")) {
    throw new Error("Invalid release salt manifest");
  }
  const data: unknown = JSON.parse(source);
  if (
    !isRecord(data)
    || data.v !== 2
    || typeof data.releaseSalt !== "string"
    || !RELEASE_SALT_RE.test(data.releaseSalt)
    || Object.keys(data).length !== 2
    || JSON.stringify(data) !== source
  ) {
    throw new Error("Invalid release salt manifest");
  }
  return { v: 2, releaseSalt: data.releaseSalt };
}
