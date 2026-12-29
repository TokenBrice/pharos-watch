import type { ExecutableRedemptionObserverDefinition, RedemptionBackstopEntry } from "../types/redemption";
import type { RedemptionBackstopConfig, RedemptionCapacityModel } from "./redemption-backstop-configs/shared";

/** Pinned executable-state age; independent of cached output-price generation age. */
export const EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC = 10 * 60;

export function matchesRedemptionOutputs(required: readonly string[], observed: readonly string[] | null | undefined): boolean {
  return Array.isArray(observed) && observed.length === required.length && required.every((key) => observed.includes(key));
}

type ObserverBindingMismatch =
  | "observer-config-mismatch"
  | "observer-capability-mismatch"
  | "observer-output-mismatch"
  | "observation-output-mismatch";

/** Configuration validation reports both capability and output drift. Runtime
 * callers can still retain diagnostic facts when measured capacity is unavailable. */
export function executableObserverBindingMismatches(
  coinId: string,
  model: Extract<RedemptionCapacityModel, { kind: "executable-observer" }>,
  descriptor: ExecutableRedemptionObserverDefinition | null | undefined,
  observation?: { outputAssetKeys?: readonly string[] | null },
): ObserverBindingMismatch[] {
  if (!descriptor || descriptor.coinId !== coinId || descriptor.sourceLane !== "direct") {
    return ["observer-config-mismatch"];
  }
  const mismatches: ObserverBindingMismatch[] = [];
  if (model.capacityUse === "measured" && descriptor.capacityCapability !== "measured") {
    mismatches.push("observer-capability-mismatch");
  }
  if (!matchesRedemptionOutputs(model.requiredOutputAssetKeys, descriptor.outputAssetKeys)) {
    mismatches.push("observer-output-mismatch");
  }
  if (observation && !matchesRedemptionOutputs(model.requiredOutputAssetKeys, observation.outputAssetKeys)) {
    mismatches.push("observation-output-mismatch");
  }
  return mismatches;
}

export function matchesRedemptionObserverContract(
  descriptor: ExecutableRedemptionObserverDefinition,
  trackedAddress: string | null | undefined,
): boolean {
  return !!trackedAddress && trackedAddress.toLowerCase() === descriptor.inputContract.toLowerCase();
}

export function resolveCapacityBasis(
  routeFamily: RedemptionBackstopConfig["routeFamily"] | null,
  model: RedemptionCapacityModel,
  capacityConfidence?: RedemptionBackstopEntry["capacityConfidence"],
): RedemptionBackstopEntry["capacityBasis"] | undefined {
  if (model.kind === "unquantified") return undefined;
  if (model.kind === "executable-observer") {
    return model.capacityUse === "measured" &&
      (capacityConfidence === "live-direct" || capacityConfidence === "documented-bound")
      ? "live-direct-telemetry" : undefined;
  }
  if (model.kind === "reserve-sync-metadata") {
    if (capacityConfidence === "live-direct") return "live-direct-telemetry";
    if (capacityConfidence === "live-proxy") return "live-proxy-buffer";
    if (model.basis) return model.basis;
    if (routeFamily === "psm-swap") return "psm-balance-share";
    if (routeFamily === "queue-redeem") return "strategy-buffer";
    return "hot-buffer";
  }

  if (model.basis) return model.basis;
  if (model.kind === "fixed-usd") return "fixed-buffer";
  if (model.kind === "supply-full") {
    return routeFamily === "offchain-issuer" || routeFamily === "stablecoin-redeem"
      ? "issuer-term-redemption"
      : "full-system-eventual";
  }

  if (routeFamily === "psm-swap") return "psm-balance-share";
  if (routeFamily === "queue-redeem") return "strategy-buffer";
  return "hot-buffer";
}
