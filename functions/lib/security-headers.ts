import { cloneResponse } from "@shared/lib/http-response";

/**
 * Default security headers for synthetic Pages Function responses.
 * Cloudflare Pages `public/_headers` only applies to static asset responses,
 * not synthetic `Response` objects created inside Functions.
 */
export const DYNAMIC_SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
} as const;

/** Apply default security headers to `headers` without clobbering existing values. */
export function applySecurityHeaders(headers: Headers): Headers {
  for (const [name, value] of Object.entries(DYNAMIC_SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return headers;
}

/** Clone a synthetic Response with default security headers applied. */
export function withSecurityHeaders(response: Response): Response {
  return cloneResponse(response, {
    mutateHeaders: (headers) => {
      applySecurityHeaders(headers);
    },
  });
}
