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
