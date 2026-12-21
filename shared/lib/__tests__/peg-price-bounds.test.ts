import { describe, expect, it } from "vitest";

import { PEG_CURRENCY_VALUES } from "@shared/types/core";
import { PEG_HARDCODED_PRICE_BOUNDS } from "../peg-taxonomy";

import {
  classifyPegClass,
  FX_RATE_BOUNDS,
  normalizeLegacyPegType,
  normalizePegTypeFromCurrency,
  type PegClass,
} from "../peg-price-bounds";

type BoundsRow = readonly [
  label: string,
  hardcodedKey: string,
  hardcodedBounds: readonly [number, number],
  hardcodedWidth: number,
  fx: readonly [key: string, bounds: readonly [number, number], width: number] | undefined,
];

describe("peg price bounds", () => {
  const boundsRows: readonly BoundsRow[] = [
    ["USD", "USD", [0.01, 1.19], 1.18, undefined],
    ["EUR fiat FX", "EUR", [0.01, 2], 1.99, ["peggedEUR", [0.5, 2.5], 2]],
    ["CHF fiat FX", "CHF", [0.01, 2], 1.99, ["peggedCHF", [0.4, 2.5], 2.1]],
    ["JPY small-unit fiat FX", "JPY", [0.001, 0.05], 0.049, ["peggedJPY", [0.003, 0.03], 0.027]],
    ["NZD fiat FX", "NZD", [0.4, 0.85], 0.45, ["peggedNZD", [0.45, 0.8], 0.35]],
    ["GOLD commodity", "GOLD", [100, 100_000], 99_900, ["peggedGOLD", [500, 10_000], 9_500]],
    ["SILVER commodity", "SILVER", [5, 500], 495, ["peggedSILVER", [5, 500], 495]],
  ];

  it.each(boundsRows)("pins %s absolute price bounds", (_label, hardcodedKey, hardcodedBounds, hardcodedWidth, fx) => {
    const bounds = PEG_HARDCODED_PRICE_BOUNDS[hardcodedKey];

    expect(bounds).toEqual(hardcodedBounds);
    expect(bounds![1] - bounds![0]).toBeCloseTo(hardcodedWidth, 12);

    if (fx) {
      const [fxKey, expectedFxBounds, fxWidth] = fx;
      const fxBounds = FX_RATE_BOUNDS[fxKey];

      expect(fxBounds).toEqual(expectedFxBounds);
      expect(fxBounds![1] - fxBounds![0]).toBeCloseTo(fxWidth, 12);
    }
  });

  const classCases: Array<{
    label: string;
    pegCurrency: string | undefined;
    pegType: string | undefined;
    navToken: boolean;
    expected: PegClass;
  }> = [
    { label: "USD", pegCurrency: "USD", pegType: "peggedUSD", navToken: false, expected: "usd" },
    { label: "EUR", pegCurrency: "EUR", pegType: "peggedEUR", navToken: false, expected: "fiat_fx" },
    { label: "CHF", pegCurrency: "CHF", pegType: "peggedCHF", navToken: false, expected: "fiat_fx" },
    { label: "GOLD", pegCurrency: "GOLD", pegType: "peggedGOLD", navToken: false, expected: "commodity" },
    { label: "NAV token", pegCurrency: "USD", pegType: "peggedUSD", navToken: true, expected: "nav" },
    { label: "VAR", pegCurrency: "VAR", pegType: undefined, navToken: false, expected: "variable" },
    { label: "OTHER", pegCurrency: "OTHER", pegType: "peggedOTHER", navToken: false, expected: "variable" },
    { label: "missing peg type", pegCurrency: undefined, pegType: undefined, navToken: false, expected: "unknown" },
  ];

  for (const entry of classCases) {
    it(`classifies ${entry.label} pegs`, () => {
      expect(classifyPegClass(entry.pegCurrency, entry.pegType, entry.navToken)).toBe(entry.expected);
    });
  }

  it("pins peg-type normalization edge cases", () => {
    expect(normalizeLegacyPegType("peggedBRL")).toBe("peggedREAL");
    expect(normalizeLegacyPegType("peggedEUR")).toBe("peggedEUR");
    expect(normalizePegTypeFromCurrency("BRL")).toBe("peggedREAL");
    expect(normalizePegTypeFromCurrency("USD")).toBe("peggedUSD");
    expect(normalizePegTypeFromCurrency("VAR")).toBeUndefined();
    expect(normalizePegTypeFromCurrency("OTHER")).toBeUndefined();
  });

  it("covers every supported fiat and commodity peg currency", () => {
    const unsupported: string[] = [];
    const hardcodedKeys = Object.keys(PEG_HARDCODED_PRICE_BOUNDS).filter((key) => key !== "USD");

    for (const pegCurrency of PEG_CURRENCY_VALUES) {
      const pegType = normalizePegTypeFromCurrency(pegCurrency);
      const pegClass = classifyPegClass(pegCurrency, pegType, false);
      if (pegClass === "unknown") {
        unsupported.push(pegCurrency);
        continue;
      }
      if (pegClass !== "fiat_fx" && pegClass !== "commodity") continue;
      expect(pegType, `${pegCurrency} normalized peg type`).toBeDefined();
      if (!pegType) continue;
      expect(
        hardcodedKeys.some((key) => pegType.includes(key)),
        `${pegCurrency} hardcoded bounds`,
      ).toBe(true);
      expect(FX_RATE_BOUNDS[pegType], `${pegCurrency} FX bounds`).toBeDefined();
    }

    expect(unsupported).toEqual([]);
  });

  it("keeps non-USD hardcoded maxima within 0.1x-10x of FX maxima", () => {
    for (const [currency, [, hardcodedMax]] of Object.entries(PEG_HARDCODED_PRICE_BOUNDS)) {
      if (currency === "USD") continue;
      const pegType = normalizePegTypeFromCurrency(currency);
      const fxMax = pegType ? FX_RATE_BOUNDS[pegType]?.[1] : undefined;
      if (fxMax === undefined) continue;
      const ratio = hardcodedMax / fxMax;
      expect(ratio, `${currency} hardcoded/FX maximum ratio`).toBeGreaterThanOrEqual(0.1);
      expect(ratio, `${currency} hardcoded/FX maximum ratio`).toBeLessThanOrEqual(10);
    }
  });
});
