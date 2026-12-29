import { describe, expect, it } from "vitest";


import { AUTO_LENDING_OVERRIDES, hasExpectedYieldCoverage, type ExpectedYieldCoverageCoin } from "@shared/lib/yield-auto-lending";

describe("yield workbench static route policy", () => {
  it("keeps AUTO_LENDING_OVERRIDES empty and selects only active intrinsic yield-bearing coins", () => {
    expect(AUTO_LENDING_OVERRIDES).toEqual({});
    const fixtures: [ExpectedYieldCoverageCoin, boolean][] = [
      [{ id: "intrinsic-fixture", flags: { yieldBearing: true }, status: "active" }, true],
      [{ id: "plain-fixture", flags: { yieldBearing: false }, status: "active" }, false],
      [{ id: "u-united-stables", flags: { yieldBearing: false }, status: "active" }, false],
      [{ id: "intrinsic-fixture", flags: { yieldBearing: true }, status: "pre-launch" }, false],
      [{ id: "u-united-stables", flags: { yieldBearing: false }, status: "pre-launch" }, false],
    ];
    for (const [coin, expected] of fixtures) {
      expect(hasExpectedYieldCoverage(coin), `${coin.id}:${coin.status}`).toBe(expected);
    }
  });
});
