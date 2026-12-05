import {
  SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS,
  SAFETY_SCORE_V9_CATALOG_MAX_ASSETS,
} from "@shared/lib/safety-score-v9-capacity-limits";
import type { ResourcePressure } from "@shared/types/status/cron";
import { buildResourcePressure } from "../cron-resource-pressure";
import { REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES } from "../report-cards-fixed-input-cache-codec";

const SAFETY_SCORE_V9_INPUT_WARNING_RATIO = 0.75;

/**
 * Off (monolithic) mode evaluates every active asset in one invocation, so it
 * stays capped at the reviewed 397 active assets (Decision A6) even after
 * Release 3 raised the listing cap. Rolling back to "off" above this cap
 * withholds publication (`resource-budget-exceeded`) instead of slicing.
 */
const SAFETY_SCORE_V9_MONOLITHIC_ACTIVE_MAX_ASSETS = 397;

/**
 * The chunked queue bounds per-invocation work by chunk, so it admits the
 * reviewed Release 3 active listing cap (Owner Decision D2).
 */
function getSafetyScoreV9ActiveAssetCap(queueMode: "on" | "off" = "off"): number {
  return queueMode === "on" ? SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS : SAFETY_SCORE_V9_MONOLITHIC_ACTIVE_MAX_ASSETS;
}

export function assessSafetyScoreV9ResourceBudget(input: {
  catalogAssets: number;
  activeAssets: number;
  inputBytes: number | null;
  queueMode?: "on" | "off";
}): {
  admitted: boolean;
  reason: "resource-budget-exceeded" | null;
  resourcePressure: ResourcePressure;
} {
  const admitted = Number.isSafeInteger(input.catalogAssets) && input.catalogAssets >= 0 &&
    input.catalogAssets <= SAFETY_SCORE_V9_CATALOG_MAX_ASSETS &&
    Number.isSafeInteger(input.activeAssets) && input.activeAssets >= 0 &&
    input.activeAssets <= getSafetyScoreV9ActiveAssetCap(input.queueMode) &&
    (input.inputBytes === null || (Number.isSafeInteger(input.inputBytes) && input.inputBytes >= 0 &&
      input.inputBytes <= REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES));
  return {
    admitted,
    reason: admitted ? null : "resource-budget-exceeded",
    resourcePressure: buildResourcePressure({
      phase: "compile-admission",
      inputCapBytes: REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES,
      catalogMaxAssets: SAFETY_SCORE_V9_CATALOG_MAX_ASSETS,
      inputBytes: input.inputBytes,
      catalogAssets: input.catalogAssets,
      guard: !admitted ? "resource-budget-exceeded"
        : input.inputBytes !== null && input.inputBytes >= REPORT_CARDS_FIXED_INPUT_MAX_UNCOMPRESSED_BYTES * SAFETY_SCORE_V9_INPUT_WARNING_RATIO
          ? "approaching-resource-budget" : "within-policy",
    }),
  };
}
