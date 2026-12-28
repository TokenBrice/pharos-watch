import { AsyncLocalStorage } from "node:async_hooks";
import { CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { throwIfAborted } from "./abort";
import {
  claimCircuitProbe,
  getCircuitRecordForAdmission,
  matchesCircuitProbeGeneration,
  recordFencedOutcomeDecision,
  shouldAttemptFetch,
  type CircuitOutcomeDecision,
  type CircuitOutcomeRecord,
  type CircuitProbeGeneration,
  type CircuitRecord,
  type CircuitSettlementFence,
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

export interface DwellirCircuitScope {
  readonly db: D1Database;
  readonly admission: DwellirRuntimeAdmission;
  claimPromise: Promise<boolean> | null;
  probeClaimed: boolean;
  claimedProbe: CircuitProbeGeneration | null;
  /** Pre-claim open timestamp when this scope transitioned open -> half-open. */
  preClaimOpenedAt?: number | null;
  successes: number;
  failures: number;
  neutral: number;
}

const dwellirCircuitScope = new AsyncLocalStorage<DwellirCircuitScope>();

const RPC_RATE_LIMIT_MESSAGE = /rate[- ]?limit|too many requests|throughput|quota (?:exceeded|exhausted)/i;
const RPC_BATCH_NOT_EXECUTED_MESSAGE = /\bbatch (?:did |was |has )?not (?:been )?execut|\bbatch (?:was )?(?:aborted|rejected)/i;
const DWELLIR_FAILURE_4XX_STATUSES = new Set([401, 402, 403, 408, 429]);

/** Semantic client HTTP 4xx statuses that do not indict provider availability. */
export function isNeutralDwellirHttp4xx(status: number): boolean {
  return status >= 400 && status < 500 && !DWELLIR_FAILURE_4XX_STATUSES.has(status);
}

function isSemanticRpcError(error: { code?: number; message?: string }): boolean {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) return false;
  return error.code === 3 || error.code === -32601 || error.code === -32602 || error.code === -32005
    || /execution reverted|does not support|not supported|unsupported|block range|block limit|out of range|range (?:is )?(?:too|exceed)|too many logs|max(?:imum)? results|query returned more than|response size/i.test(message);
}

export function classifyDwellirRpcError(
  error: { code?: number; message?: string },
  options?: { httpStatus?: number },
): CircuitOutcomeDecision {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) {
    return "failure";
  }
  if (classifySplittableLogError({ status: options?.httpStatus, code: error.code, message }) !== null) {
    return "neutral";
  }
  if (!isSemanticRpcError(error) && (
    error.code === -32603
    || /internal (?:server )?error|server error|service unavailable|overload|timed? out|timeout/i.test(message)
  )) {
    return "failure";
  }
  return "neutral";
}

export function classifyDwellirJsonRpcOutcome(outcome: JsonRpcTransportOutcome): CircuitOutcomeDecision {
  if (outcome.status === "control-error") return "neutral";
  // A response whose body/deadline read failed arrived; local intake failure is not a provider verdict.
  if (outcome.status === "transport-error" && outcome.responseReceived === true) {
    return "neutral";
  }
  if (outcome.status === "transport-error" || outcome.status === "parse-error" || outcome.status === "invalid-envelope") {
    return "failure";
  }
  if (outcome.invalidRows > 0 || outcome.rows.size === 0) return "failure";
  const rows = [...outcome.rows.values()];
  if (outcome.status === "http-error") {
    const status = outcome.response.status;
    const semanticClientError = isNeutralDwellirHttp4xx(status)
      && rows.every((row) => row.error && (
        isSemanticRpcError(row.error)
        || classifySplittableLogError({ status, code: row.error.code, message: row.error.message }) !== null
      ));
    return semanticClientError ? "neutral" : "failure";
  }
  const missingExpectedRows = outcome.expectedCount != null && outcome.rows.size < outcome.expectedCount;
  for (const row of rows) {
    if (row.error != null) {
      if (classifyDwellirRpcError(row.error, { httpStatus: outcome.response.status }) === "failure") return "failure";
      continue;
    }
    if (!("result" in row)) return "failure";
  }
  if (missingExpectedRows) {
    return "failure";
  }
  if (rows.some((row) => row.error == null && row.result != null)) {
    return "success";
  }
  return "neutral";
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

/**
 * Preview-admits Dwellir for a scheduled runtime without claiming a half-open
 * probe on jobs that may never issue a Dwellir call. Malformed or abandoned
 * half-open rows still receive normal fail-closed repair.
 */
export async function admitDwellirRuntime(db: D1Database): Promise<DwellirRuntimeAdmission> {
  const allowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.DWELLIR_EVM, { allowHalfOpenProbe: "preview" });
  if (!allowed) return { admitted: false, needsProbeClaim: false };
  const { record, invalid } = await getCircuitRecordForAdmission(db, CIRCUIT_SOURCE.DWELLIR_EVM);
  if (invalid) return { admitted: false, needsProbeClaim: false };
  return { admitted: true, needsProbeClaim: record.state !== "closed" };
}

export function createDwellirCircuitScope(
  db: D1Database,
  admission: DwellirRuntimeAdmission,
): DwellirCircuitScope {
  return {
    db,
    admission,
    claimPromise: null,
    probeClaimed: false,
    claimedProbe: null,
    successes: 0,
    failures: 0,
    neutral: 0,
  };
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
    scope.claimPromise = claimCircuitProbe(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM)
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

  let admissionRead: { record: CircuitRecord; invalid: boolean };
  try {
    admissionRead = await raceWithAbort(
      getCircuitRecordForAdmission(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM),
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
    return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
  }
  if (scope.probeClaimed) {
    return scope.claimedProbe != null && matchesCircuitProbeGeneration(record, scope.claimedProbe);
  }
  if (!scope.admission.needsProbeClaim) {
    return false;
  }
  return raceWithAbort(ensureHalfOpenProbeClaim(scope), signal);
}

export function recordDwellirTransportOutcome(decision: CircuitOutcomeDecision): void {
  const scope = dwellirCircuitScope.getStore();
  if (!scope) return;
  if (decision === "success") scope.successes++;
  else if (decision === "failure") scope.failures++;
  else scope.neutral++;
}

export function observeDwellirJsonRpcOutcome(outcome: JsonRpcTransportOutcome): void {
  recordDwellirTransportOutcome(classifyDwellirJsonRpcOutcome(outcome));
}

export function summarizeDwellirCircuitScope(
  scope: Pick<DwellirCircuitScope, "successes" | "failures" | "probeClaimed">,
): CircuitOutcomeDecision | null {
  if (scope.successes > 0 || scope.failures > 0) {
    return scope.successes >= scope.failures ? "success" : "failure";
  }
  return scope.probeClaimed ? "neutral" : null;
}

/**
 * Persists at most one generation-fenced circuit outcome per leased job
 * settlement. Non-Dwellir jobs emit zero D1 writes, preserving any pending
 * open-past-cooldown probe for the next live Dwellir caller. Never throws.
 */
export async function flushDwellirCircuitScope(
  scope: DwellirCircuitScope | null,
): Promise<CircuitOutcomeRecord | null> {
  if (!scope) return null;
  const decision = summarizeDwellirCircuitScope(scope);
  if (decision == null) return null;
  const fence: CircuitSettlementFence = scope.probeClaimed && scope.claimedProbe
    ? { kind: "half-open-probe", probe: scope.claimedProbe }
    : { kind: "closed-era" };
  try {
    const restoreOpenedAt = decision === "neutral" && scope.neutral === 0
      ? scope.preClaimOpenedAt
      : undefined;
    const recorded = await recordFencedOutcomeDecision(
      scope.db,
      CIRCUIT_SOURCE.DWELLIR_EVM,
      decision,
      fence,
      restoreOpenedAt !== undefined ? { restoreOpenedAt } : undefined,
    );
    if (recorded) {
      scope.admission.needsProbeClaim = recorded.after.state !== "closed";
    }
    return recorded;
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dwellir_circuit_outcome_write_failed",
      message: "Failed to record live Dwellir circuit outcome",
      provider: "dwellir",
      source: CIRCUIT_SOURCE.DWELLIR_EVM,
      error,
    });
    return null;
  }
}
