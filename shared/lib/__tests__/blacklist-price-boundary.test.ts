import { describe, expect, it } from "vitest";
import {
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
  getBlacklistNativeFractionDigits,
  isBlacklistStablecoin,
  isGoldBlacklistStablecoin,
} from "../blacklist";
import { BLACKLIST_STABLECOINS } from "../../types/blacklist";

describe("blacklist price boundary", () => {
  it("records a pricing decision for every tracked symbol — an unmapped symbol fails here, not as $1.00", () => {
    for (const symbol of BLACKLIST_STABLECOINS) {
      expect(getBlacklistPriceAssetId(symbol), symbol).not.toBeUndefined();
    }
  });

  it("treats an explicit null as the reviewed USD-par decision, not a missing price", () => {
    expect(getBlacklistPriceAssetId("USDT")).toBeNull();
    expect(computeBlacklistAmountUsdAtEvent("USDT", 5_000)).toBe(5_000);
    expect(computeBlacklistAmountUsdAtEvent("USDT", 5_000, 0.98)).toBe(5_000);
  });

  it.each([
    ["A7A5", "a7a5-old-vector"], ["BRZ", "brz-transfero"], ["EURI", "euri-banking-circle"],
    ["TGBP", "tgbp-tokenised"], ["SUSDE", "susde-ethena"], ["GDLR", "gdlr-doma"],
    ["SDLR", "sdlr-doma"], ["STT", "stt-silvertimes"], ["PAXG", "paxg-paxos"],
  ] as const)("requires the %s quote", (symbol, id) => {
    expect(getBlacklistPriceAssetId(symbol)).toBe(id);
    expect(computeBlacklistAmountUsdAtEvent(symbol, 10, 2_050)).toBe(20_500);
    expect(computeBlacklistAmountUsdAtEvent(symbol, 10)).toBeNull();
    expect(computeBlacklistAmountUsdAtEvent(symbol, null, 2_050)).toBeNull();
  });

  it("applies fractional prices and preserves USD par", () => {
    expect(computeBlacklistAmountUsdAtEvent("BRZ", 1_000, 0.2)).toBe(200);
    expect(computeBlacklistAmountUsdAtEvent("SUSDE", 100, 1.25)).toBe(125);
    expect(computeBlacklistAmountUsdAtEvent("FDUSD", 1_000)).toBe(1_000);
  });

  it("keeps the gold-only classification narrow", () => {
    for (const symbol of BLACKLIST_STABLECOINS) {
      const gold = ["PAXG", "XAUT", "XAUM", "GDLR"].includes(symbol);
      expect(isGoldBlacklistStablecoin(symbol), symbol).toBe(gold);
      expect(getBlacklistNativeFractionDigits(symbol), symbol).toBe(gold ? 4 : 2);
    }
    expect(isGoldBlacklistStablecoin("NOT-A-COIN")).toBe(false);
  });

  it("recognizes tracked blacklist stablecoins and rejects others", () => {
    expect(isBlacklistStablecoin("USDC")).toBe(true);
    expect(isBlacklistStablecoin("XAUT")).toBe(true);
    expect(isBlacklistStablecoin("NOT-A-COIN")).toBe(false);
  });
});
