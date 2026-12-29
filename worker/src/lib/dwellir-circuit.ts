import {
  claimCircuitProbe,
  getCircuitRecordForAdmission,
  matchesCircuitProbeGeneration,
  recordFencedOutcomeDecision,
  shouldAttemptFetch,
  type CircuitOutcomeDecision,
  type CircuitOutcomeRecord,
  type CircuitSettlementFence,
} from "./circuit-breaker";
import { CIRCUIT_SOURCE } from "./constants";
import {
  admitDwellirTransportRequest,
  classifyDwellirJsonRpcOutcome,
  classifyDwellirRpcError,
  runWithDwellirCircuitScope,
  type DwellirCircuitScope,
  type DwellirRuntimeAdmission,
} from "./dwellir-circuit-transport";
import { logWorkerEvent } from "./structured-log";

export {
  admitDwellirTransportRequest,
  classifyDwellirJsonRpcOutcome,
  classifyDwellirRpcError,
  runWithDwellirCircuitScope,
  type DwellirCircuitScope,
  type DwellirRuntimeAdmission,
};

/**
 * Preview-admits Dwellir for a scheduled runtime without claiming a half-open
 * probe on jobs that may never issue a Dwellir call. Malformed or abandoned
 * half-open rows still receive normal fail-closed CAS repair.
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
    allowHalfOpenClaim: admission.needsProbeClaim,
    ops: {
      getRecordForAdmission: (database, source) => getCircuitRecordForAdmission(database, source),
      claimProbe: (database, source) => claimCircuitProbe(database, source),
      matchesProbeGeneration: matchesCircuitProbeGeneration,
    },
    claimPromise: null,
    probeClaimed: false,
    claimedProbe: null,
    physicalFetchStarted: false,
    successes: 0,
    failures: 0,
    neutral: 0,
  };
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
  const pendingClaim = scope.claimPromise;
  if (pendingClaim) {
    try {
      await pendingClaim;
    } catch {
      // Claim failure is logged inside ensureHalfOpenProbeClaim; continue flush.
    }
  }
  if (!scope.probeClaimed && scope.successes === 0 && scope.failures === 0) {
    return null;
  }
  let decision: CircuitOutcomeDecision;
  let restoreOpenedAt: number | null | undefined;
  if (scope.probeClaimed && !scope.physicalFetchStarted) {
    decision = "neutral";
    restoreOpenedAt = scope.preClaimOpenedAt;
  } else if (scope.probeClaimed && scope.physicalFetchStarted && scope.successes === 0 && scope.failures === 0) {
    decision = "neutral";
    restoreOpenedAt = undefined;
  } else {
    const summarized = summarizeDwellirCircuitScope(scope);
    if (summarized == null) return null;
    decision = summarized;
    restoreOpenedAt = undefined;
  }
  const fence: CircuitSettlementFence = scope.probeClaimed && scope.claimedProbe
    ? { kind: "half-open-probe", probe: scope.claimedProbe }
    : { kind: "closed-era" };
  try {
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
