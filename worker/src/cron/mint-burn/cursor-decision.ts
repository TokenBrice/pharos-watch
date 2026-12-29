import type { MintBurnScanCoverage } from "../../lib/mint-burn-pipeline/scan-coverage";

/**
 * Single cursor-advancement authority shared across scanning, retry, staging,
 * coverage/supply-proof repair, and hourly publication.
 *
 * - `hold`: do not advance the cursor (`no-safe-frontier` or `scan-coverage-unproven`).
 * - `certified-range`: advance cursor to `toBlock` alongside durable `scanCoverage`.
 * - `durable-quarantine`: cursor-only advance past durably receipted decode failures
 *   without scan proof or writer-epoch hour certification.
 */
export type CursorDecision =
  | {
      kind: "hold";
      reason: "no-safe-frontier" | "scan-coverage-unproven";
    }
  | {
      kind: "certified-range";
      toBlock: number;
      scanCoverage: MintBurnScanCoverage;
    }
  | {
      kind: "durable-quarantine";
      toBlock: number;
    };

export type StagedCursorDecision = Exclude<CursorDecision, { kind: "hold" }>;

/**
 * Resolve a `CursorDecision` from a scan outcome. Production scanners always
 * emit `cursorDecision` directly; this helper preserves compatibility with unit
 * test stubs that specify only legacy `newLastBlock`/`scanCoverage`/`advanceReason`.
 */
export function deriveCursorDecision(outcome: {
  cursorDecision?: CursorDecision;
  newLastBlock?: number | null;
  scanCoverage?: MintBurnScanCoverage;
  summary: { advanceReason: string | null };
}): CursorDecision {
  if (outcome.cursorDecision) return outcome.cursorDecision;
  if (outcome.newLastBlock != null && outcome.scanCoverage?.toBlock === outcome.newLastBlock) {
    return { kind: "certified-range", toBlock: outcome.newLastBlock, scanCoverage: outcome.scanCoverage };
  }
  if (outcome.newLastBlock != null && outcome.summary.advanceReason === "decode-quarantine-advance") {
    return { kind: "durable-quarantine", toBlock: outcome.newLastBlock };
  }
  return {
    kind: "hold",
    reason: outcome.summary.advanceReason === "no-safe-frontier"
      ? "no-safe-frontier"
      : "scan-coverage-unproven",
  };
}
