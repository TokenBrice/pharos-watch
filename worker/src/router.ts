import {
  getEndpointAllowedMethods,
  isAdminPath,
  validateAllowedEndpointMethods,
} from "@shared/lib/api-endpoints/validation";
import type { EndpointMethodValidationError } from "@shared/lib/api-endpoints/definitions";

import { errorResponse, jsonResponse, methodNotAllowedResponse, noStoreResponse } from "./lib/api-response";
import { getRouteMatch } from "./routes/registry";
import { logWorkerEvent } from "./lib/structured-log";
import { auditCatalogActionResponseSafely } from "./lib/catalog-action-audit";
import type { FullRouteContext, RouteMatch } from "./routes/shared";

export interface ResolvedRoute {
  routeMatch: RouteMatch;
  methodValidation: EndpointMethodValidationError | null;
}

function auditPersistenceFailureResponse(response: Response): Response {
  const headers: Record<string, string> = {
    "X-Execution-Certainty": "audit-incomplete",
    Warning: '199 pharos "Admin action audit persistence failed"',
  };
  for (const name of ["Idempotency-Key", "X-Idempotent-Replay"]) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  return jsonResponse(
    {
      error: "audit_persistence_failed",
      message: "The action result could not be durably audited. Retry with the same idempotency key.",
    },
    { status: 503, noStore: true, headers },
  );
}

function validateRouteMatchMethod(
  url: URL,
  method: string,
  routeMatch: RouteMatch,
): EndpointMethodValidationError | null {
  const allowedMethods = routeMatch.endpoint ? getEndpointAllowedMethods(url, routeMatch.endpoint) : routeMatch.methods;
  return validateAllowedEndpointMethods(method, allowedMethods);
}

export function resolveRoute(url: URL, method: string): ResolvedRoute | null {
  const routeMatch = getRouteMatch(url.pathname);
  if (!routeMatch) return null;

  return {
    routeMatch,
    methodValidation: validateRouteMatchMethod(url, method, routeMatch),
  };
}

function getRouteErrorLabel(routeMatch: RouteMatch, path: string): string {
  return routeMatch.endpoint?.key ?? routeMatch.routeKey ?? path;
}

async function handleRouteWithErrorBoundary(
  routeCtx: FullRouteContext,
  routeMatch: RouteMatch,
  path: string,
): Promise<Response> {
  let response: Response;
  try {
    response = await routeMatch.handle(routeCtx);
  } catch (err) {
    logWorkerEvent({
      scope: "http",
      level: "error",
      event: "route_handler_error",
      route: getRouteErrorLabel(routeMatch, path),
      message: "Route handler error",
      error: err,
    });
    response = errorResponse(500, "Internal Server Error");
  }

  // Include failed imports and thrown mutations, including dynamic admin routes.
  const responseWithHeaders = (routeMatch.endpoint?.adminRequired ?? isAdminPath(path))
    ? noStoreResponse(response) : response;
  const audited = await auditCatalogActionResponseSafely({
    db: routeCtx.db,
    endpoint: routeMatch.endpoint,
    request: routeCtx.request,
    response: responseWithHeaders,
    internalProbe: routeCtx.internalProbe,
  });
  return audited ? responseWithHeaders : auditPersistenceFailureResponse(responseWithHeaders);
}

export function route(routeCtx: FullRouteContext, resolvedRoute: ResolvedRoute): Promise<Response>;
export function route(routeCtx: FullRouteContext, resolvedRoute?: ResolvedRoute | null): Promise<Response> | null;
export function route(
  routeCtx: FullRouteContext,
  resolvedRoute: ResolvedRoute | null = resolveRoute(routeCtx.url, routeCtx.request.method),
): Promise<Response> | null {
  const path = routeCtx.url.pathname;
  if (!resolvedRoute) return null;

  if (resolvedRoute.methodValidation) {
    const { message, allowedMethods } = resolvedRoute.methodValidation;
    const response = methodNotAllowedResponse(message, allowedMethods);
    return Promise.resolve(isAdminPath(path) ? noStoreResponse(response) : response);
  }

  // Backstop for the registration-time admin checks: `trustedAdmin` is the dispatch
  // gate's verified Access verdict or an in-process trusted call.
  if (routeCtx.trustedAdmin !== true && isAdminPath(path)) {
    return Promise.resolve(errorResponse(401, "Unauthorized", { noStore: true }));
  }

  return handleRouteWithErrorBoundary(routeCtx, resolvedRoute.routeMatch, path);
}
