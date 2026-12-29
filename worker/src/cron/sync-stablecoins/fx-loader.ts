import { REFERENCE_INTRADAY_BUDGET_SEC } from "@shared/lib/reference-admission";
import type { FxReferenceEvidenceMap } from "@shared/types/fx-reference";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { projectFxReferenceEvidence, type PriceValidationReferences } from "../../lib/price-validation";
import { type FxRateState, loadFxRateState, getFxReferenceTypeFromState } from "../../lib/fx-rate-state";

export interface StablecoinsFxSelection {
  fxFallbackRates?: Record<string, number>;
  fxReferenceObservations?: FxReferenceEvidenceMap;
  detectionFxState?: FxRateState | null;
}

export async function loadFreshFxRates(
  db: D1Database,
  logPrefix = "[sync-stablecoins]",
): Promise<StablecoinsFxSelection & { validationReferences?: PriceValidationReferences }> {
  const fxState = await loadFxRateState(db);
  if (!fxState) {
    return { fxReferenceObservations: {}, detectionFxState: null };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const typeByPeg: Record<string, PriceValidationReferences["type"]> = {};
  const updatedAtByPeg: Record<string, number | null> = {};
  const freshOrStaticRates: Record<string, number> = {};
  let hasStalePeg = false;
  let globalUpdatedAt: number | null = null;

  for (const pegKey of Object.keys(fxState.rates)) {
    const type = getFxReferenceTypeFromState(fxState, pegKey, REFERENCE_INTRADAY_BUDGET_SEC, nowSec);
    typeByPeg[pegKey] = type;
    updatedAtByPeg[pegKey] = fxState.sourceUpdatedAtByPeg[pegKey] ?? null;
    if (type === "fresh") {
      freshOrStaticRates[pegKey] = fxState.rates[pegKey];
      if (updatedAtByPeg[pegKey] != null) {
        globalUpdatedAt =
          globalUpdatedAt == null
            ? updatedAtByPeg[pegKey]
            : Math.min(globalUpdatedAt, updatedAtByPeg[pegKey] as number);
      }
    } else if (type === "stale") {
      hasStalePeg = true;
    }
  }

  if (Object.keys(freshOrStaticRates).length === 0) {
    const ageDescriptor =
      fxState.mode === "cached-fallback"
        ? `${fxState.usableAgeSec}s usable age`
        : `${Math.max(0, nowSec - fxState.usableSyncAt)}s usable age`;
    logWorkerEventArgs("handler", "warn", `${logPrefix} Ignoring FX references with no fresh source data (${ageDescriptor})`);
    return { ...(fxState.selectedReferenceEvidence === undefined ? {} : { fxReferenceObservations: {} }), detectionFxState: fxState };
  }

  if (hasStalePeg) {
    logWorkerEventArgs("handler", "warn", `${logPrefix} Excluding stale FX source entries while keeping fresh/static references`);
  }

  return {
    detectionFxState: fxState,
    ...(fxState.selectedReferenceEvidence === undefined ? {} : {
      fxReferenceObservations: Object.fromEntries(Object.entries(fxState.selectedReferenceEvidence)
        .filter(([peg, observation]) => observation.usdPerUnit === freshOrStaticRates[peg])),
    }),
    fxFallbackRates: freshOrStaticRates,
    validationReferences: {
      rates: fxState.rates,
      type: hasStalePeg ? "stale" : "fresh",
      updatedAt: globalUpdatedAt,
      updatedAtByPeg,
      typeByPeg,
      sourceModeByPeg: fxState.sourceModeByPeg,
      sourceCadenceByPeg: fxState.sourceCadenceByPeg,
      sourceDateByPeg: fxState.sourceDateByPeg,
      fxReferenceEvidenceByPeg: projectFxReferenceEvidence(fxState),
      maxAgeSec: REFERENCE_INTRADAY_BUDGET_SEC,
    },
  };
}
