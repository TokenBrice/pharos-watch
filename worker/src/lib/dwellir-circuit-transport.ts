import { AsyncLocalStorage } from "node:async_hooks";
import { CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { throwIfAborted } from "./abort";
import type {
  CircuitOutcomeDecision,
  CircuitProbeClaimResult,
  CircuitProbeGeneration,
  CircuitRecord,
  CircuitRecordAdmission,
} from "./circuit-breaker";
import { CIRCUIT_SOURCE } from "./constants";
import type { JsonRpcTransportOutcome } from "./evm-rpc";
import { classifySplittableLogError } from "./evm-rpc-errors";
import { logWorkerEvent } from "./structured-log";

export interface DwellirRuntimeAdmission {
  admitted: boolean;
  /** Non-closed breaker (open past cooldown or half-open) claims half-open lazily on first live Dwellir request. */
  needsProbeClaim: boolean;
}

export interface DwellirCircuitOps {
  getRecordForAdmission: (db: D1Database, source: string) => Promise<CircuitRecordAdmission>;
  claimProbe: (db: D1Database, source: string) => Promise<CircuitProbeClaimResult>;
  matchesProbeGeneration: (record: CircuitRecord, expected: CircuitProbeGeneration) => boolean;
}

export interface DwellirCircuitScope {
  readonly db: D1Database;
  readonly admission: DwellirRuntimeAdmission;
  /** Snapshotted at scope creation so closed-era scopes never promote into half-open probes. */
  readonly allowHalfOpenClaim: boolean;
  readonly ops: DwellirCircuitOps;
  claimPromise: Promise<boolean> | null;
  probeClaimed: boolean;
  claimedProbe: CircuitProbeGeneration | null;
  /** Pre-claim open timestamp when this scope transitioned open -> half-open. */
  preClaimOpenedAt?: number | null;
  /** True only once at least one physical Dwellir fetch has actually started in this scope. */
  physicalFetchStarted: boolean;
  successes: number;
  failures: number;
  neutral: number;
}

const dwellirCircuitScope = new AsyncLocalStorage<DwellirCircuitScope>();

const RPC_RATE_LIMIT_MESSAGE = /rate[- ]?limit|too many requests|throughput|quota (?:exceeded|exhausted)/i;
const RPC_BATCH_NOT_EXECUTED_MESSAGE = /\bbatch (?:did |was |has )?not (?:been )?execut|\bbatch (?:was )?(?:aborted|rejected)/i;
const RPC_LOG_LIMIT_MESSAGE = /block range|block limit|out of range|range (?:is )?(?:too|exceed)|too many logs|max(?:imum)? results|query returned more than|response size/i;
const RPC_UNAVAILABLE_MESSAGE = /internal (?:server )?error|server error|service unavailable|overload|timed? out|timeout/i;
const DWELLIR_FAILURE_4XX_STATUSES = new Set([401, 402, 403, 408, 429]);

/** Semantic client HTTP 4xx statuses that do not indict provider availability. */
export function isNeutralDwellirHttp4xx(status: number): boolean {
  return status >= 400 && status < 500 && !DWELLIR_FAILURE_4XX_STATUSES.has(status);
}

function isSemanticRpcError(error: { code?: number; message?: string }, method?: string): boolean {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) return false;
  if (
    error.code === 3
    || error.code === -32601
    || error.code === -32602
    || /execution reverted|does not support|not supported|unsupported/i.test(message)
  ) {
    return true;
  }
  if (method === "eth_getLogs") {
    return (error.code === -32005 && !RPC_UNAVAILABLE_MESSAGE.test(message))
      || RPC_LOG_LIMIT_MESSAGE.test(message);
  }
  if (method === undefined) {
    return RPC_LOG_LIMIT_MESSAGE.test(message);
  }
  return false;
}

function isValidJsonRpcErrorObject(value: unknown): value is { code: number; message: string } {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && "code" in value
    && typeof (value as { code?: unknown }).code === "number"
    && Number.isInteger((value as { code: number }).code)
    && "message" in value
    && typeof (value as { message?: unknown }).message === "string";
}

export function classifyDwellirRpcError(
  error: { code?: number; message?: string },
  options?: { httpStatus?: number; method?: string },
): CircuitOutcomeDecision {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) {
    return "failure";
  }
  if (
    options?.method === "eth_getLogs"
    && classifySplittableLogError({ status: options?.httpStatus, code: error.code, message }) !== null
  ) {
    return "neutral";
  }
  if (!isSemanticRpcError(error, options?.method) && (
    error.code === -32603
    || error.code === -32002
    || (error.code === -32005 && options?.method !== "eth_getLogs")
    || RPC_UNAVAILABLE_MESSAGE.test(message)
  )) {
    return "failure";
  }
  return "neutral";
}

export function classifyDwellirJsonRpcOutcome(
  outcome: JsonRpcTransportOutcome,
  options?: { method?: string; methodById?: ReadonlyMap<number, string> },
): CircuitOutcomeDecision {
  if (outcome.status === "control-error") return "neutral";
  // A response whose body/deadline read failed arrived; local intake failure is not a provider verdict.
  if (outcome.status === "transport-error" && outcome.responseReceived === true) {
    return "neutral";
  }
  if (outcome.status === "transport-error" || outcome.status === "parse-error" || outcome.status === "invalid-envelope") {
    return "failure";
  }
  if (outcome.invalidRows > 0 || outcome.rows.size === 0) return "failure";
  if (outcome.expectedCount != null && outcome.rows.size !== outcome.expectedCount) return "failure";

  const methodForId = (id: number): string | undefined =>
    options?.methodById?.get(id) ?? outcome.methodById?.get(id) ?? options?.method;

  if (outcome.status === "http-error") {
    const status = outcome.response.status;
    if (!isNeutralDwellirHttp4xx(status)) return "failure";
    for (const [id, row] of outcome.rows) {
      if (row == null || typeof row !== "object" || Array.isArray(row)) return "failure";
      if (row.jsonrpc !== "2.0") return "failure";
      const hasResult = "result" in row;
      const hasError = "error" in row;
      if (hasResult || !hasError || !isValidJsonRpcErrorObject(row.error)) return "failure";
      const method = methodForId(id);
      const semantic = isSemanticRpcError(row.error, method)
        || (method === "eth_getLogs"
          && classifySplittableLogError({ status, code: row.error.code, message: row.error.message }) !== null);
      if (!semantic) return "failure";
    }
    return "neutral";
  }

  let hasNonNullSuccess = false;
  for (const [id, row] of outcome.rows) {
    if (row == null || typeof row !== "object" || Array.isArray(row)) return "failure";
    if (row.jsonrpc !== "2.0") return "failure";
    const hasResult = "result" in row;
    const hasError = "error" in row;
    // Reject members with BOTH `result` and `error` (e.g. `result` alongside `error: {}`)
    // as well as members with neither.
    if (hasResult === hasError) return "failure";
    if (hasError) {
      if (!isValidJsonRpcErrorObject(row.error)) return "failure";
      if (
        classifyDwellirRpcError(row.error, {
          httpStatus: outcome.response.status,
          method: methodForId(id),
        }) === "failure"
      ) {
        return "failure";
      }
      continue;
    }
    if (row.result != null) {
      hasNonNullSuccess = true;
    }
  }
  return hasNonNullSuccess ? "success" : "neutral";
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function runWithDwellirCircuitScope<T>(
  scope: DwellirCircuitScope,
  fn: () => Promise<T>,
): Promise<T> {
  return dwellirCircuitScope.run(scope, fn);
}

function ensureHalfOpenProbeClaim(scope: DwellirCircuitScope): Promise<boolean> {
  if (!scope.claimPromise) {
    // Run the shared claim without any single caller's per-request AbortSignal
    // so one cancelled request never aborts sibling callers or skips failover.
    scope.claimPromise = scope.ops.claimProbe(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM)
      .then((claimed) => {
        if (claimed.admitted && claimed.claimedHalfOpen && claimed.probe) {
          scope.probeClaimed = true;
          scope.claimedProbe = claimed.probe;
          if (claimed.preClaimOpenedAt !== undefined) {
            scope.preClaimOpenedAt = claimed.preClaimOpenedAt;
          }
          scope.admission.needsProbeClaim = true;
        } else if (claimed.state === "closed") {
          scope.admission.needsProbeClaim = false;
        } else {
          scope.admission.needsProbeClaim = true;
        }
        return claimed.admitted;
      })
      .catch((error: unknown) => {
        logWorkerEvent({
          scope: "lib",
          level: "warn",
          event: "dwellir_circuit_probe_admission_failed",
          message: "Dwellir half-open probe admission failed; denying Dwellir request",
          provider: "dwellir",
          source: CIRCUIT_SOURCE.DWELLIR_EVM,
          error,
        });
        return false;
      })
      .finally(() => {
        scope.claimPromise = null;
      });
  }
  return scope.claimPromise;
}

/**
 * Gates a physical Dwellir request against the current circuit state (bounded
 * by the 5s isolate memo while closed and invalidated immediately on writes)
 * and lazily claims open -> half-open probes without binding the shared claim
 * to any single caller's AbortSignal. Callers outside a scheduled runtime scope
 * pass through.
 */
export async function admitDwellirTransportRequest(signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  const scope = dwellirCircuitScope.getStore();
  if (!scope) return true;

  if (scope.claimPromise) {
    return raceWithAbort(scope.claimPromise, signal);
  }

  let admissionRead: CircuitRecordAdmission;
  try {
    admissionRead = await raceWithAbort(
      scope.ops.getRecordForAdmission(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM),
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dwellir_circuit_probe_admission_failed",
      message: "Dwellir circuit revalidation failed; denying Dwellir request",
      provider: "dwellir",
      source: CIRCUIT_SOURCE.DWELLIR_EVM,
      error,
    });
    return false;
  }

  throwIfAborted(signal);
  const { record, invalid } = admissionRead;
  if (invalid) {
    scope.admission.needsProbeClaim = true;
    return false;
  }
  if (record.state === "closed") {
    scope.admission.needsProbeClaim = false;
    return true;
  }

  const now = Math.floor(Date.now() / 1000);
  if (record.state === "open") {
    scope.admission.needsProbeClaim = true;
    // Never promote a closed-era scope into a half-open probe claimant.
    if (!scope.allowHalfOpenClaim) {
      return false;
    }
    if (record.openedAt === null) {
      return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
    }
    if (now - record.openedAt < CIRCUIT_PROBE_INTERVAL_SEC) {
      return false;
    }
    if (scope.probeClaimed) {
      return false;
    }
    return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
  }

  // record.state === "half-open"
  const probeReferenceAt = record.openedAt ?? record.lastFailureAt ?? 0;
  if (now - probeReferenceAt >= CIRCUIT_PROBE_INTERVAL_SEC * 2) {
    if (!scope.allowHalfOpenClaim) {
      return false;
    }
    return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
  }
  if (scope.probeClaimed) {
    return scope.claimedProbe != null && scope.ops.matchesProbeGeneration(record, scope.claimedProbe);
  }
  if (!scope.allowHalfOpenClaim) {
    return false;
  }
  return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
}

export function markDwellirPhysicalFetchStarted(): void {
  const scope = dwellirCircuitScope.getStore();
  if (!scope) return;
  scope.physicalFetchStarted = true;
}

export function recordDwellirTransportOutcome(decision: CircuitOutcomeDecision): void {
  const scope = dwellirCircuitScope.getStore();
  if (!scope) return;
  if (decision === "success") scope.successes++;
  else if (decision === "failure") scope.failures++;
  else scope.neutral++;
}

export function observeDwellirJsonRpcOutcome(
  outcome: JsonRpcTransportOutcome,
  options?: { method?: string; methodById?: ReadonlyMap<number, string> },
): void {
  recordDwellirTransportOutcome(classifyDwellirJsonRpcOutcome(outcome, options));
}
