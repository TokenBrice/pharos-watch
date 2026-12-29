import type {
  EndpointDefinition,
  StatusPageActionAuditMode,
  StatusPageActionScope,
} from "@shared/lib/api-endpoints/definitions";
import { logAdminAction } from "./admin-action-audit";
import { sha256Hex } from "./hash";
import { logWorkerEvent } from "./structured-log";

export type CatalogActionAuditOwner = "canonical" | "handler";
export type CatalogActionAuditOutcome = "succeeded" | "accepted" | "queued" | "failed" | "unknown";
/**
 * Non-spoofable marker for a route dispatched by an internal prober. Set only
 * on contexts built in-process (never derived from request headers).
 */
export type InternalRouteProbe = "status-self-check";

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const SAFE_TARGET_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;
const EXECUTION_CERTAINTY_MAX_LENGTH = 32;

export function getCatalogActionAuditOwner(endpoint: EndpointDefinition): CatalogActionAuditOwner | null {
  if (!endpoint.statusPageAction) return null;
  const owner: StatusPageActionAuditMode = endpoint.statusPageAction.auditMode ?? "canonical";
  return owner;
}

function getSafeIdempotencyKey(request: Request): string | null {
  const value = request.headers.get("Idempotency-Key")?.trim() ?? "";
  return value.length > 0 && value.length <= IDEMPOTENCY_KEY_MAX_LENGTH ? value : null;
}

function getSafeTarget(scope: StatusPageActionScope, url: URL): { target: string; label: string } {
  if (scope.type !== "asset-or-batch") {
    return { target: scope.label, label: scope.label };
  }

  const requestedTargetParam = url.searchParams.get(scope.queryParam);
  if (requestedTargetParam == null) {
    return { target: "batch", label: scope.batchLabel };
  }
  const requestedTarget = requestedTargetParam.trim();
  if (SAFE_TARGET_PATTERN.test(requestedTarget)) {
    return { target: requestedTarget, label: scope.assetLabel };
  }
  return { target: "invalid-target", label: scope.assetLabel };
}

async function getActionMode(endpoint: EndpointDefinition, url: URL, request: Request, response: Response): Promise<"dry-run" | "live" | "inspect"> {
  const action = endpoint.statusPageAction;
  if (!action) return "inspect";
  const mutatingRequest = endpoint.mutatingAdmin && request.method.toUpperCase() !== "GET";
  if (action.dryRun.supported || mutatingRequest) {
    // The handler's resolved mode includes body/query aliases and precedence.
    // The catalog default is an operator-UI preview default, not execution
    // policy, and a dual-mode POST may emit its own flag without one.
    try {
      const result: unknown = await response.clone().json();
      if (result && typeof result === "object" && "dryRun" in result && typeof result.dryRun === "boolean") {
        return result.dryRun ? "dry-run" : "live";
      }
    } catch {
      // Error/empty responses may not carry the resolved execution mode.
    }
    if (action.dryRun.supported) {
      if (url.searchParams.get(action.dryRun.queryParam) === "true") return "dry-run";
      if (!action.dryRun.liveSupported && !url.searchParams.has(action.dryRun.queryParam)) return "dry-run";
    }
  }
  if (mutatingRequest) return "live";
  if (action.kind === "inspect" || action.risk === "read-only") return "inspect";
  return "live";
}

function getOutcome(endpoint: EndpointDefinition, response: Response): CatalogActionAuditOutcome {
  if (response.headers.get("X-Execution-Certainty")?.toLowerCase() === "unknown") return "unknown";
  if (response.status < 200 || response.status >= 300) return "failed";
  if (response.status === 202) {
    return endpoint.statusPageAction?.resultMode === "queued" ? "queued" : "accepted";
  }
  return "succeeded";
}

function getExecutionCertainty(response: Response, outcome: CatalogActionAuditOutcome): string {
  const header = response.headers.get("X-Execution-Certainty")?.trim().toLowerCase() ?? "";
  if (/^[a-z0-9_-]+$/u.test(header) && header.length <= EXECUTION_CERTAINTY_MAX_LENGTH) return header;
  // A 5xx without a certainty header says nothing about whether the effect
  // committed; the idempotency ledger records the same attempt as unknown.
  if (outcome === "unknown" || response.status >= 500) return "unknown";
  return "confirmed";
}

export async function auditCatalogActionResponse({
  db,
  endpoint,
  request,
  response,
  internalProbe,
}: {
  db: D1Database;
  endpoint: EndpointDefinition | undefined;
  request: Request;
  response: Response;
  internalProbe?: InternalRouteProbe;
}): Promise<void> {
  if (!endpoint?.statusPageAction || getCatalogActionAuditOwner(endpoint) !== "canonical") return;
  if (internalProbe) {
    // Route health monitoring reuses the operator dispatch path. Its rows are
    // not operator actions and would fill the ops History window within days,
    // so the probe is recorded as a structured event instead. The marker comes
    // from the internally built route context, never from a request header.
    logWorkerEvent({
      scope: "admin",
      level: "debug",
      event: "catalog_action_audit_skipped_internal_probe",
      route: endpoint.key,
      source: internalProbe,
      message: "Skipped canonical admin action audit for an internal route probe",
      metadata: { httpStatus: response.status },
    });
    return;
  }
  if (response.headers.get("X-Idempotency-Conflict") === "request-mismatch") return;

  const idempotencyKey = getSafeIdempotencyKey(request);
  const idempotencyKeyHash = idempotencyKey ? await sha256Hex(idempotencyKey) : null;
  const intentKey = idempotencyKeyHash ? `catalog:v1:${idempotencyKeyHash}` : undefined;
  const url = new URL(request.url);
  const { target, label: scopeLabel } = getSafeTarget(endpoint.statusPageAction.scope, url);
  const outcome = getOutcome(endpoint, response);
  const executionCertainty = getExecutionCertainty(response, outcome);
  const idempotencyReplayHeader = response.headers.get("X-Idempotent-Replay");
  const idempotentReplay = idempotencyReplayHeader === "true";
  const intentWriteMode = idempotencyReplayHeader === "false"
    ? "authoritative"
    : idempotencyReplayHeader === "true" ? "insert-if-missing" : "replace-failed";

  const mode = await getActionMode(endpoint, url, request, response);

  const persisted = await logAdminAction(
    db,
    {
      action: endpoint.key,
      target,
      result: outcome === "failed" || outcome === "unknown" ? "error" : "ok",
      httpStatus: response.status,
      intentKey,
      intentWriteMode,
      details: {
        path: endpoint.path,
        method: request.method.toUpperCase(),
        mode,
        outcome,
        status: outcome,
        executionCertainty,
        resultMode: endpoint.statusPageAction.resultMode,
        scope: {
          type: endpoint.statusPageAction.scope.type,
          label: scopeLabel,
        },
        idempotencyKeyHash,
        idempotentReplay,
      },
    },
    request,
  );
  if (!persisted) {
    throw new Error("Canonical admin action audit could not be persisted");
  }
}

export async function auditCatalogActionResponseSafely(
  input: Parameters<typeof auditCatalogActionResponse>[0],
): Promise<boolean> {
  try {
    await auditCatalogActionResponse(input);
    return true;
  } catch (error) {
    logWorkerEvent({
      scope: "admin",
      level: "warn",
      event: "catalog_action_audit_failed",
      route: input.endpoint?.key,
      source: "admin_action_audit",
      message: "Catalog action audit failed after the route returned",
      error,
    });
    return false;
  }
}
