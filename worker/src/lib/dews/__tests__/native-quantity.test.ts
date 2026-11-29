import { describe, expect, it } from "vitest";
import { hasNativeSupplyEvidence } from "../native-quantity";

describe("hasNativeSupplyEvidence", () => {
  it("returns false when row is undefined", () => {
    expect(hasNativeSupplyEvidence(undefined)).toBe(false);
  });

  it("returns false when native count is missing even if clock is present", () => {
    const row = {
      stablecoin_id: "eurc-circle",
      snapshot_date: 1_700_000_000,
      circulating_native: null,
      supply_provenance: "supplyObservedAt=1620000000;source=onchain-circulating-supply",
    };
    expect(hasNativeSupplyEvidence(row)).toBe(false);
  });

  it("returns true when native count is present without a clock", () => {
    const row = {
      stablecoin_id: "eurc-circle",
      snapshot_date: 1_700_000_000,
      circulating_native: 123456,
      supply_provenance: "source=onchain-circulating-supply",
    };
    expect(hasNativeSupplyEvidence(row)).toBe(true);
  });

  it("returns true when native count and clock are both present", () => {
    const row = {
      stablecoin_id: "eurc-circle",
      snapshot_date: 1_700_000_000,
      circulating_native: 123456,
      supply_provenance: "supplyObservedAt=1620000000;source=onchain-circulating-supply",
    };
    expect(hasNativeSupplyEvidence(row)).toBe(true);
  });
});