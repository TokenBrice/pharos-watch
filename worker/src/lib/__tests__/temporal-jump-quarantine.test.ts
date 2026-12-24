import { describe, expect, it } from "vitest";
import { shouldWithholdTemporalJump } from "../price-publish-policy";
import type { PriceValidationContext } from "../price-validation";

const USD_CONTEXT: PriceValidationContext = {
  pegClass: "usd",
  pegType: "peggedUSD",
  navToken: false,
  tracked: true,
};

describe("shouldWithholdTemporalJump", () => {
  it.each([
    ["returns false when confidence=high with an authoritative agreement source",
      0.79, "pyth", "high", "pyth", "high", false],
    ["returns false for soft-guardrail-exempt sources (pool-tvl-weighted)",
      0.60, "pool-tvl-weighted", "low", "pyth", "high", false],
    ["returns false when moveBps is below the 2000 bps threshold",
      0.9, "coingecko", "low", "coingecko", "low", false],
    ["returns true for uncorroborated curve-thin-onchain jumps",
      0.7, "curve-thin-onchain", "fallback", "pyth", "high", true],
    ["returns true when moveBps is at/above the 2000 bps threshold and no bypass applies",
      0.78, "coingecko", "low", "coingecko", "low", true],
  ] as const)("%s", (_title, price, source, confidence, previousSource, previousConfidence, expected) => {
    const withheld = shouldWithholdTemporalJump({
      price, source, confidence,
      agreeSources: [source],
      mode: "primary_authoritative",
      validationContext: USD_CONTEXT,
      previousTrustedPrice: {
        price: 1,
        source: previousSource,
        confidence: previousConfidence,
        observedAt: null,
        agreeSources: [previousSource],
      },
    });
    expect(withheld).toBe(expected);
  });
});
