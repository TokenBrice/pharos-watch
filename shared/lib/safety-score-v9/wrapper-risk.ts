import type { V9ApplicableWrapperLocalFacts, V9WrapperForm } from "../../types/safety-score-v9-wrapper";
import type { V9FactStatusV2, V9ReserveExposureFactV2 } from "../../types/safety-score-v9-facts";
import type { V9ResolvedDependencyInputs } from "./dependencies";
import { meetsV9ParentWeight } from "../../types/dependency-types";
import { sumReserveWeights } from "../dependency-derivation";
import { assertScore } from "./primitives";

export type { V9WrapperForm } from "../../types/safety-score-v9-wrapper";

export type V9WrapperParentLimitInput =
  | {
      parentScore: number;
      localFacts: Pick<V9ApplicableWrapperLocalFacts, "form">;
      formDiscounts: Readonly<Record<V9WrapperForm, number>>;
      appliedDiscount?: number;
    }
  | {
      parentScore: number;
      localFacts: Pick<V9ApplicableWrapperLocalFacts, "form">;
      appliedDiscount: number;
      formDiscounts?: Readonly<Record<V9WrapperForm, number>>;
    };


export interface V9WrapperParentLimit {
  schemaVersion: 1;
  parentKind?: "serial" | "concentrated-collateral";
  parentAssetId?: string;
  parentScore: number;
  form: V9WrapperForm;
  appliedDiscount: number;
  limit: number;
}

/** Price the wrapper form once at its premium-free serial-parent ceiling. */
export function resolveV9WrapperParentLimit(input: V9WrapperParentLimitInput): V9WrapperParentLimit {
  assertScore(input.parentScore, "wrapper parent score");
  const form = input.localFacts.form;
  const appliedDiscount = input.appliedDiscount ?? input.formDiscounts?.[form];
  if (appliedDiscount === undefined) {
    throw new Error(`Safety Score v9 wrapper parent limit requires a discount for ${form}`);
  }
  assertScore(appliedDiscount, "wrapper form deduction");
  return {
    schemaVersion: 1,
    parentScore: input.parentScore,
    form,
    appliedDiscount,
    limit: Math.max(0, Math.floor(input.parentScore - appliedDiscount)),
  };
}

/** Only admitted collateral weights establish a concentrated parent claim. */
export function resolveV9SingleCollateralParent(
  status: V9FactStatusV2,
  inputs: V9ResolvedDependencyInputs,
  exposures: readonly V9ReserveExposureFactV2[],
): V9ResolvedDependencyInputs["basket"][number] | undefined {
  if (inputs.cycleBlocked || status.applicability.state !== "required" ||
      status.observationState !== "known" || status.evidenceRefIds.length === 0) return undefined;
  return inputs.basket.find((parent) => {
    if (!meetsV9ParentWeight(parent.weight)) return false;
    const claims = exposures.filter((exposure) =>
      exposure.trackedAssetId === parent.upstreamAssetId &&
      (exposure.assetClass === "stablecoin" || exposure.assetClass === "fund-share") &&
      exposure.status.applicability.state === "required" &&
      exposure.status.observationState === "known" &&
      exposure.status.evidenceRefIds.length > 0 &&
      (exposure.factorStatuses?.assetClass?.observationState ?? "known") === "known" &&
      exposure.factorStatuses?.assetClass?.applicability.state !== "unresolved"
    );
    return meetsV9ParentWeight(sumReserveWeights(claims));
  });
}
