import { withAdmin } from "./auth";
import { runIdempotentAction, type IdempotentActionOptions } from "./idempotency";
import { errorResponse, jsonResponse, noStoreResponse } from "./api-response";
import { logWorkerEvent } from "./structured-log";
import type { JsonResponseOptions } from "./api-response";

import { MUTATING_METHODS, X_PHAROS_ADMIN_HEADER } from "@shared/lib/admin-gate";

export interface AdminRouteContext {
  db: D1Database;
  request: Request;
  trustedAdmin: boolean;
}

export interface AdminUrlRouteContext extends AdminRouteContext {
  url: URL;
}

function enforceAdminCsrf(request: Request): Response | null {
  const method = request.method.toUpperCase();
  // Access proves only that the operator's session is valid, not who started
  // the request: a cross-site link or page can drive it. Browsers set
  // Sec-Fetch-Site and page script cannot forge it; `none` is a typed URL or
  // bookmark, and in-process and server-to-server callers never send it.
  const secFetchSite = request.headers.get("Sec-Fetch-Site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return jsonResponse(
      { error: "Cross-site admin request refused; use the ops UI or paste the URL." },
      { status: 403, noStore: true },
    );
  }
  if (MUTATING_METHODS.has(method) && request.headers.get(X_PHAROS_ADMIN_HEADER) !== "1") {
    return jsonResponse(
      { error: "Missing required X-Pharos-Admin header; refusing mutation." },
      { status: 403, noStore: true },
    );
  }
  return null;
}

/** Called by the registry before invoking the endpoint implementation. */
export async function runAdminRoute(
  { request, trustedAdmin, db }: AdminRouteContext,
  handler: () => Promise<Response>,
  policy?: { action: string; options?: IdempotentActionOptions },
): Promise<Response> {
  const csrfDenied = enforceAdminCsrf(request);
  if (csrfDenied) return csrfDenied;
  return withAdmin(
    request,
    () => policy ? runIdempotentAction(db, policy.action, request, handler, policy.options) : handler(),
    trustedAdmin,
  ).then(noStoreResponse);
}

/**
 * Like `runAdminRoute`, but resolves a lazy module loader after CSRF + admin
 * auth and BEFORE reserving/starting idempotent execution so a failed dynamic
 * import returns 500 without consuming the caller's idempotency key.
 */
export async function runLazyAdminRoute(
  { request, trustedAdmin, db }: AdminRouteContext,
  loadHandler: () => Promise<() => Promise<Response>>,
  policy?: { action: string; options?: IdempotentActionOptions },
): Promise<Response> {
  const csrfDenied = enforceAdminCsrf(request);
  if (csrfDenied) return csrfDenied;
  return withAdmin(
    request,
    async () => {
      const handler = await loadHandler();
      return policy ? runIdempotentAction(db, policy.action, request, handler, policy.options) : handler();
    },
    trustedAdmin,
  ).then(noStoreResponse);
}

type AdminResponseOptions = Omit<JsonResponseOptions, "noStore">;

export function adminJsonResponse(body: unknown, options?: AdminResponseOptions): Response {
  return jsonResponse(body, { ...(options ?? {}), noStore: true });
}

export function adminErrorResponse(
  status: number,
  message: string,
  options?: Omit<AdminResponseOptions, "status">,
): Response {
  return errorResponse(status, message, { ...(options ?? {}), noStore: true });
}

/**
 * Wrap a trusted admin mutation body so all uncaught throws are captured and
 * shaped into a uniform JSON response. Route-level wrappers should own auth,
 * idempotency, and no-store policy before calling this helper.
 *
 * Returns the handler's Response on success (including its own controlled
 * error responses like 400/404/500). If the handler throws, logs the error
 * and returns 503 with `{ error: <error.name>, message: "Admin mutation failed" }`
 * — never leaks raw `error.message` (which may contain SQL or other internals).
 */
export async function runTrustedAdminMutation(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    logWorkerEvent({
      scope: "admin",
      level: "error",
      event: "admin_mutation_uncaught",
      message: "Admin mutation failed",
      error,
      metadata: { errorName: name },
    });
    return jsonResponse({ error: name, message: "Admin mutation failed" }, { status: 503, noStore: true });
  }
}
