import { describe, expect, it } from "vitest";
import {
  deriveStablecoinVerdict,
  type VerdictInputs,
  type StablecoinVerdictArchetype,
} from "@shared/lib/stablecoin-verdict";
import { VERDICT_LABELS } from "@shared/lib/classification/verdict";

const BASE_INPUTS: VerdictInputs = {
  status: "active",
  reportCardGrade: "B",
  pegScore: 85,
  dewsBand: "CALM",
  mechanismArchetype: "fiat-cash",
  governance: "centralized",
  yieldBearing: false,
  activeDepeg: false,
};

function inputs(overrides: Partial<VerdictInputs>): VerdictInputs {
  return { ...BASE_INPUTS, ...overrides };
}

function archetypeOf(overrides: Partial<VerdictInputs>): StablecoinVerdictArchetype {
  const verdict = deriveStablecoinVerdict(inputs(overrides));
  expect(verdict.label).toBe(VERDICT_LABELS[verdict.archetype]);
  return verdict.archetype;
}

describe("deriveStablecoinVerdict — rule precedence", () => {
  it.each([
    ["quarantined", "quarantined-record", "Quarantined Record"],
    ["delisted", "delisted-record", "Delisted Record"],
  ] as const)("returns an inactive record verdict for %s", (status, archetype, label) => {
    const verdict = deriveStablecoinVerdict(inputs({ status, activeDepeg: true }));
    expect(verdict.archetype).toBe(archetype);
    expect(verdict.label).toBe(label);
  });

  it("pre-launch beats every other rule", () => {
    // Centralized fiat-cash A+ would otherwise be institutional-default; here pre-launch wins.
    const archetype = archetypeOf({
      status: "pre-launch",
      reportCardGrade: "A+",
      mechanismArchetype: "fiat-cash",
      governance: "centralized",
      activeDepeg: true,
    });
    expect(archetype).toBe("pre-launch");
  });

  it("frozen-archive beats distressed even when an active depeg is set", () => {
    const archetype = archetypeOf({ status: "frozen", activeDepeg: true });
    expect(archetype).toBe("frozen-archive");
  });

  it("returns distressed on active depeg even for an A-grade fiat-cash coin", () => {
    const archetype = archetypeOf({
      activeDepeg: true,
      reportCardGrade: "A",
      mechanismArchetype: "fiat-cash",
      governance: "centralized",
    });
    expect(archetype).toBe("distressed");
  });

  it.each([["WARNING"] as const, ["DANGER"] as const])(
    "returns distressed when DEWS band is %s",
    (band) => {
      const archetype = archetypeOf({ dewsBand: band });
      expect(archetype).toBe("distressed");
    },
  );

  // `RISKY_GRADES` is every grade below C-; the ladder in `report-card-core.ts`
  // has no D+/D- members, so D and F are the whole risky bucket.
  it.each([["D"] as const, ["F"] as const])(
    "returns low-safety-score (not distressed) when overall grade is %s",
    (grade) => {
      const verdict = deriveStablecoinVerdict(inputs({ reportCardGrade: grade }));
      expect(verdict.archetype).toBe("low-safety-score");
      expect(verdict.label).toBe("Low Safety Score");
    },
  );

  it("does not return distressed for a low grade with no measured distress signal", () => {
    // Regression: a D/F grade alone used to render the red "Distressed" pill on
    // 147 of 337 rated coins with a healthy peg and a CALM DEWS band.
    const archetype = archetypeOf({
      reportCardGrade: "F",
      dewsBand: "CALM",
      activeDepeg: false,
      yieldBearing: true,
      navToken: false,
      mechanismArchetype: "tbill",
    });
    expect(archetype).toBe("low-safety-score");
  });

  it("prefers distressed over low-safety-score when a low grade coincides with an active depeg", () => {
    const archetype = archetypeOf({ reportCardGrade: "F", activeDepeg: true });
    expect(archetype).toBe("distressed");
  });

  it.each([["WARNING"] as const, ["DANGER"] as const])(
    "prefers distressed over low-safety-score when a low grade coincides with DEWS %s",
    (band) => {
      const archetype = archetypeOf({ reportCardGrade: "F", dewsBand: band });
      expect(archetype).toBe("distressed");
    },
  );

  it("keeps the low-grade rule ahead of the yield-hybrid and benchmark rules", () => {
    // The branch was re-labelled, not reordered: a badly rated yield-bearing
    // tbill must still surface the grade rather than fall through to "ok".
    expect(
      archetypeOf({ reportCardGrade: "D", yieldBearing: true, mechanismArchetype: "tbill" }),
    ).toBe("low-safety-score");
    expect(
      archetypeOf({ reportCardGrade: "F", mechanismArchetype: "cdp", governance: "decentralized" }),
    ).toBe("low-safety-score");
  });

  it("returns yield-bearing-hybrid for NAV tokens before the low-grade rule", () => {
    const archetype = archetypeOf({
      navToken: true,
      yieldBearing: true,
      mechanismArchetype: undefined,
      reportCardGrade: "F",
      pegScore: null,
      activeDepeg: false,
    });
    expect(archetype).toBe("yield-bearing-hybrid");
  });

  it("does not let non-yielding NAV tokens bypass the low-grade rule", () => {
    expect(archetypeOf({
      navToken: true,
      yieldBearing: false,
      mechanismArchetype: undefined,
      reportCardGrade: "F",
    })).toBe("low-safety-score");
  });

  it.each(["tbill", "synthetic-delta-neutral"] as const)(
    "does not classify non-yielding %s assets as yield hybrids",
    (mechanismArchetype) => {
      expect(archetypeOf({ mechanismArchetype, yieldBearing: false })).toBe("uncategorized");
    },
  );

  it("still returns distressed for NAV tokens with an explicit active depeg signal", () => {
    const archetype = archetypeOf({
      navToken: true,
      yieldBearing: true,
      reportCardGrade: "F",
      pegScore: null,
      activeDepeg: true,
    });
    expect(archetype).toBe("distressed");
  });

  it.each<[string, StablecoinVerdictArchetype, Partial<VerdictInputs>]>([
    ["yield-bearing synthetic-delta-neutral", "yield-bearing-hybrid",
      { yieldBearing: true, mechanismArchetype: "synthetic-delta-neutral", governance: "decentralized" }],
    ["yield-bearing tbill", "yield-bearing-hybrid",
      { yieldBearing: true, mechanismArchetype: "tbill", governance: "centralized" }],
    ["yield-bearing CDP (falls through, not yield-bearing-hybrid)", "decentralized-benchmark",
      { yieldBearing: true, mechanismArchetype: "cdp", governance: "decentralized" }],
    ["decentralized CDP", "decentralized-benchmark",
      { mechanismArchetype: "cdp", governance: "decentralized" }],
    ["CDP under centralized governance", "uncategorized",
      { mechanismArchetype: "cdp", governance: "centralized" }],
    ["centralized-dependent fiat-cash A (not institutional-default)", "uncategorized",
      { mechanismArchetype: "fiat-cash", governance: "centralized-dependent", reportCardGrade: "A" }],
    ["undefined mechanism archetype", "uncategorized",
      { mechanismArchetype: undefined, governance: "centralized", reportCardGrade: "A" }],
    ["centralized fiat-cash with null grade and no other match", "uncategorized",
      { mechanismArchetype: "fiat-cash", governance: "centralized", reportCardGrade: null }],
    ["centralized fiat-cash A with null DEWS band (non-distressed)", "institutional-default",
      { dewsBand: null, reportCardGrade: "A", mechanismArchetype: "fiat-cash", governance: "centralized" }],
    ["algorithmic-only decentralized C with no other match", "uncategorized",
      { mechanismArchetype: "algorithmic", governance: "decentralized", reportCardGrade: "C" }],
  ])("classifies %s as %s", (_label, expected, overrides) => {
    expect(archetypeOf(overrides)).toBe(expected);
  });

  it.each([
    ["A+", "institutional-default"],
    ["A", "institutional-default"],
    ["A-", "institutional-default"],
    ["B+", "institutional-default"],
    ["B", "institutional-default"],
    ["B-", "institutional-default"],
    ["C+", "uncategorized"],
    ["C", "uncategorized"],
    ["C-", "uncategorized"],
    ["NR", "uncategorized"],
  ] as const)("treats grade %s as %s for fiat-cash centralized", (grade, expected) => {
    const archetype = archetypeOf({
      mechanismArchetype: "fiat-cash",
      governance: "centralized",
      reportCardGrade: grade,
    });
    expect(archetype).toBe(expected);
  });
});
