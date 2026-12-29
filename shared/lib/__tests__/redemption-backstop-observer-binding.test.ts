import { describe, expect, it } from "vitest";
import { EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS } from "../../types/redemption";
import {
  executableObserverBindingMismatches,
  matchesRedemptionObserverContract,
  matchesRedemptionOutputs,
} from "../redemption-backstop-capacity";

const descriptor = EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS["usdfr-par-controller"];
const model = {
  kind: "executable-observer" as const,
  observerId: "usdfr-par-controller" as const,
  capacityUse: "measured" as const,
  requiredOutputAssetKeys: [...descriptor.outputAssetKeys],
};

describe("direct executable redemption observer binding", () => {
  it("requires the coin and lane before reporting individual mismatches", () => {
    for (const invalid of [null, { ...descriptor, coinId: "other" }, { ...descriptor, sourceLane: "reserve-backed" as const }]) {
      expect(executableObserverBindingMismatches(descriptor.coinId, model, invalid, {})).toEqual(["observer-config-mismatch"]);
    }
  });

  it("reports both descriptor errors and distinguishes missing observation outputs", () => {
    expect(executableObserverBindingMismatches(descriptor.coinId, model, {
      ...descriptor, capacityCapability: "diagnostic-only", outputAssetKeys: [],
    })).toEqual(["observer-capability-mismatch", "observer-output-mismatch"]);
    expect(executableObserverBindingMismatches(descriptor.coinId, model, descriptor, {})).toEqual(["observation-output-mismatch"]);
    expect(executableObserverBindingMismatches(descriptor.coinId, model, descriptor, descriptor)).toEqual([]);
  });

  it("binds complete outputs independent of order and requires the tracked address", () => {
    expect(matchesRedemptionOutputs(["a", "b"], ["b", "a"])).toBe(true);
    expect(matchesRedemptionOutputs(["a"], ["a", "b"])).toBe(false);
    expect(matchesRedemptionOutputs(["a", "b"], ["b", "b"])).toBe(false);
    expect(matchesRedemptionObserverContract(descriptor, descriptor.inputContract.toUpperCase())).toBe(true);
    expect(matchesRedemptionObserverContract(descriptor, null)).toBe(false);
    expect(matchesRedemptionObserverContract(descriptor, "other")).toBe(false);
  });
});
