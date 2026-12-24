import { describe, expect, it } from "vitest";
import {
  CANONICAL_ETH_RESERVE_RISK,
  getCanonicalReserveAssetRisk,
} from "../reserve-asset-risk";

function expectRisks(first: string, firstRisk: string, second: string, secondRisk: string) {
  expect(getCanonicalReserveAssetRisk(first)).toBe(firstRisk);
  expect(getCanonicalReserveAssetRisk(second)).toBe(secondRisk);
}

describe("canonical reserve asset risk mapping", () => {
  it("treats WETH as ETH for direct reserve risk", () => {
    expect(CANONICAL_ETH_RESERVE_RISK).toBe("very-low");
    expect(getCanonicalReserveAssetRisk("WETH")).toBe(CANONICAL_ETH_RESERVE_RISK);
    expectRisks("ETH", "very-low", "WETH", "very-low");
  });

  it("keeps ETH liquid staking tokens below ETH but above wrapped BTC", () => {
    expectRisks("wstETH", "low", "rETH", "low");
    expect(getCanonicalReserveAssetRisk("WBTC")).toBe("medium");
  });

  it("returns null for symbols outside the canonical direct-asset map", () => {
    expect(getCanonicalReserveAssetRisk("UNKNOWN_XYZ")).toBeNull();
  });

  it("covers governance / DeFi tokens as very-high risk", () => {
    expectRisks("CRV", "very-high", "GNO", "very-high");
    expect(getCanonicalReserveAssetRisk("UNI")).toBe("very-high");
  });

  it("covers all stablecoin reserve assets commonly seen in adapters", () => {
    expectRisks("USDT", "low", "USDS", "low");
    expectRisks("FRXUSD", "low", "CBBTC", "medium");
    expectRisks("SOLVBTC", "medium", "SOL", "high");
    expect(getCanonicalReserveAssetRisk("CELO")).toBe("high");
  });
});
