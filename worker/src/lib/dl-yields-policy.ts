import { DAY_SECONDS } from "@shared/lib/time-constants";
import { throwIfAborted } from "./abort";
import { CIRCUIT_SOURCE } from "./constants";
import { recordFencedOutcomeDecision, recordOutcome, shouldAttemptFetch, type CircuitProbeGeneration } from "./circuit-breaker";

export const MIN_DL_YIELDS_DISTINCT_POOLS = 1_000;

/** Shared by the DEX cache producer, Yield and the coverage audit. */
export function dlYieldsDisabled(value?: string): boolean {
  return /^(true|1)$/i.test(value?.trim() ?? "");
}

/** /pools is retired or requires payment. Probe once daily in case access returns. */
export function dlYieldsCutoff(status: number | undefined) {
  return status === 402 || status === 410
    ? { openImmediately: true, cooldownSec: DAY_SECONDS }
    : undefined;
}

/** Bind every outcome to this read. An abort can only release its own probe. */
export async function admitDlYieldsFetch(db: D1Database, signal?: AbortSignal) {
  const source = CIRCUIT_SOURCE.DL_YIELDS;
  let probe: CircuitProbeGeneration | undefined;
  const cancel = async () => {
    if (probe) await recordFencedOutcomeDecision(db, source, "neutral", { kind: "half-open-probe", probe });
  };
  try {
    const admitted = await shouldAttemptFetch(db, source, { signal, onProbeClaim: (claim) => { probe = claim; } });
    throwIfAborted(signal);
    if (!admitted) return null;
  } catch (error) {
    await cancel();
    throw error;
  }
  return {
    cancel,
    async settle(success: boolean, status?: number) {
      await recordOutcome(db, source, success, {
        ...dlYieldsCutoff(status),
        fence: probe ? { kind: "half-open-probe", probe } : { kind: "closed-era" },
      });
    },
  };
}
