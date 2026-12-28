import { AsyncLocalStorage } from "node:async_hooks";
import {
  getCircuitRecordForAdmission,
  recordOutcome,
  settleHalfOpenNeutral,
  shouldAttemptFetch,
  type CircuitOutcomeDecision,
  type CircuitOutcomeRecord,
} from "./circuit-breaker";
import { CIRCUIT_SOURCE } from "./constants";
import type { JsonRpcTransportOutcome } from "./evm-rpc";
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
  successes: number;
  failures: number;
  neutral: number;
}

const dwellirCircuitScope = new AsyncLocalStorage<DwellirCircuitScope>();

const RPC_RATE_LIMIT_MESSAGE = /rate[- ]?limit|too many requests|throughput|quota (?:exceeded|exhausted)/i;
const RPC_BATCH_NOT_EXECUTED_MESSAGE = /\bbatch (?:did |was |has )?not (?:been )?execut|\bbatch (?:was )?(?:aborted|rejected)/i;

function isSemanticRpcError(error: { code?: number; message?: string }): boolean {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) return false;
  return error.code === 3 || error.code === -32601 || error.code === -32602 || error.code === -32005
    || /execution reverted|does not support|not supported|unsupported|block range|block limit|out of range|range (?:is )?(?:too|exceed)|too many logs|max(?:imum)? results|query returned more than|response size/i.test(message);
}

export function classifyDwellirRpcError(error: { code?: number; message?: string }): CircuitOutcomeDecision {
  const message = error.message ?? "";
  if (RPC_RATE_LIMIT_MESSAGE.test(message) || RPC_BATCH_NOT_EXECUTED_MESSAGE.test(message)) {
    return "failure";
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
    const semanticClientError = status >= 400 && status < 500 && ![401, 402, 403, 408, 429].includes(status)
      && rows.every((row) => row.error && isSemanticRpcError(row.error));
    return semanticClientError ? "neutral" : "failure";
  }
  for (const row of rows) {
    if (!row.error) continue;
    if (classifyDwellirRpcError(row.error) === "failure") return "failure";
  }
  if (rows.some((row) => !row.error && row.result != null)) {
    return "success";
  }
  return "neutral";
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

/**
 * Gates a physical Dwellir request when the active scope requires a lazy
 * half-open probe claim. Callers outside a scheduled runtime scope pass through.
 */
export async function admitDwellirTransportRequest(signal?: AbortSignal): Promise<boolean> {
  const scope = dwellirCircuitScope.getStore();
  if (!scope || !scope.admission.needsProbeClaim) return true;
  if (!scope.claimPromise) {
    scope.claimPromise = shouldAttemptFetch(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM, {
      allowHalfOpenProbe: true,
      signal,
    }).then((allowed) => {
      if (allowed) scope.probeClaimed = true;
      return allowed;
    }).catch((error: unknown) => {
      if (signal?.aborted) {
        scope.claimPromise = null;
        throw error;
      }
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
    });
  }
  return scope.claimPromise;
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
 * Persists at most one circuit outcome per leased job settlement. Non-Dwellir
 * jobs emit zero D1 writes, preserving any pending open-past-cooldown probe for
 * the next live Dwellir caller. Never throws.
 */
export async function flushDwellirCircuitScope(
  scope: DwellirCircuitScope | null,
): Promise<CircuitOutcomeRecord | null> {
  if (!scope) return null;
  const decision = summarizeDwellirCircuitScope(scope);
  if (decision == null) return null;
  try {
    const recorded = decision === "neutral"
      ? await settleHalfOpenNeutral(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM)
      : await recordOutcome(scope.db, CIRCUIT_SOURCE.DWELLIR_EVM, decision === "success");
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
