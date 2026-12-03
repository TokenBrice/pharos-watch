import { describe, expect, it } from "vitest";
import {
  applyConcentrationSafeguard,
  compareScored,
  dedupVariants,
  rankScoredEntries,
  sortScoredEntries,
} from "../ranking";
import { type ScoredEntry, scoreRow } from "../scoring";
import type { MergedRow, ExclusionRecord, SelectorComponent } from "../types";
import { makeInput, makeMergedRowWithIdentity } from "./fixture";
import { selectLowerRanked, userEmphasizedDimension } from "../lower-ranked";
import {
  LOWEST_SUB_DIMENSION_CANDIDATES,
  lookupNormalizedSubDimension,
  selectLowestSubDimension,
} from "../lowest-sub-dimension";

function makeEntry(id: string, score: number, supplyUsd: number, overrides: Partial<MergedRow> = {}): ScoredEntry {
  return {
    row: makeMergedRowWithIdentity({ id, symbol: id.toUpperCase(), name: id }, {
      protocolSlug: id, supplyUsd, ...overrides,
    }),
    score,
    components: [],
    confidence: 100,
    confidenceReasons: [],
    redistributedSlots: 0,
    recommendedSource: null,
    perInputStaleness: null,
    relaxedReason: null,
  };
}

describe("selector ranking", () => {
  it.each(["treasury", "trading"] as const)(
    "%s buckets a real parent and all children into one family",
    (profile) => {
      const root = makeEntry("usdc-circle", 80, 100);
      const child = makeEntry("gtusdc-gauntlet", 90, 10, { variantOf: root.row.id, isYieldBearing: true });
      const sibling = makeEntry("other-usdc", 85, 20, { variantOf: root.row.id });
      expect(dedupVariants([root, child], profile).map((entry) => entry.row.id))
        .toEqual(["gtusdc-gauntlet"]);
      expect(dedupVariants([root, sibling, child], profile).map((entry) => entry.row.id))
        .toEqual(["gtusdc-gauntlet"]);
    },
  );

  it("splits yield-bearing and non-yield-bearing members only in Yield", () => {
    const root = makeEntry("usdc-circle", 80, 100);
    const child = makeEntry("gtusdc-gauntlet", 90, 10, { variantOf: root.row.id, isYieldBearing: true });
    const sibling = makeEntry("other-usdc", 85, 20, { variantOf: root.row.id, isYieldBearing: true });
    expect(dedupVariants([root, sibling, child], "yield").map((entry) => entry.row.id))
      .toEqual(["gtusdc-gauntlet", "usdc-circle"]);
  });

  it("chooses equal-score family representatives by the existing deterministic tie breakers", () => {
    const root = makeEntry("usdc-circle", 80, 100);
    const child = makeEntry("gtusdc-gauntlet", 80, 200, { variantOf: root.row.id });
    expect(dedupVariants([root, child], "trading")).toEqual([child]);
    expect(dedupVariants([child, root], "trading")).toEqual([child]);
    const tiedChild = makeEntry("gtusdc-gauntlet", 80, 100, { variantOf: root.row.id });
    expect(dedupVariants([root, tiedChild], "trading")).toEqual([tiedChild]);
    expect(dedupVariants([tiedChild, root], "trading")).toEqual([tiedChild]);
  });

  it("uses a transitive score comparator for raw Array.sort calls", () => {
    const topSmall = makeEntry("top-small", 100, 1);
    const nearLarger = makeEntry("near-larger", 98.6, 100);
    const chainLarger = makeEntry("chain-larger", 97.2, 200);

    expect(
      [chainLarger, nearLarger, topSmall]
        .sort(compareScored)
        .map((entry) => entry.row.id),
    ).toEqual(["top-small", "near-larger", "chain-larger"]);
    expect(compareScored(topSmall, nearLarger)).toBeLessThan(0);
    expect(compareScored(nearLarger, chainLarger)).toBeLessThan(0);
    expect(compareScored(topSmall, chainLarger)).toBeLessThan(0);
  });

  it("tie-breaks within one explicit score cluster without chaining clusters", () => {
    const topSmall = makeEntry("top-small", 100, 1);
    const nearLarger = makeEntry("near-larger", 98.6, 100);
    const chainLarger = makeEntry("chain-larger", 97.2, 200);

    expect(
      sortScoredEntries([chainLarger, nearLarger, topSmall]).map(
        (entry) => entry.row.id,
      ),
    ).toEqual(["near-larger", "top-small", "chain-larger"]);
    expect(
      rankScoredEntries(
        [chainLarger, nearLarger, topSmall],
        makeInput({ profile: "trading" }),
      ).map((entry) => entry.row.id),
    ).toEqual(["near-larger", "top-small", "chain-larger"]);
  });

  it("breaks equal supply by grade, liquidity, then identity with missing values last", () => {
    const entries = [
      makeEntry("missing-grade", 80, 100, { safetyGrade: null, liquidityScore: 100 }),
      makeEntry("lower-grade", 80, 100, { safetyGrade: "B", liquidityScore: 100 }),
      makeEntry("missing-liquidity", 80, 100, { liquidityScore: null }),
      makeEntry("low-liquidity", 80, 100, { liquidityScore: 0 }),
      makeEntry("z", 80, 100),
      makeEntry("a", 80, 100),
    ];
    expect(sortScoredEntries(entries).map((entry) => entry.row.id))
      .toEqual(["a", "z", "low-liquidity", "missing-liquidity", "lower-grade", "missing-grade"]);
  });

  it("includes exactly 1.5 points in a cluster but not the next larger gap", () => {
    expect(sortScoredEntries([
      makeEntry("outside", 98.499999, 1000),
      makeEntry("top", 100, 1),
      makeEntry("boundary", 98.5, 100),
    ]).map((entry) => entry.row.id)).toEqual(["boundary", "top", "outside"]);
  });

  it("does not relocate concentration onto an already-selected replacement protocol", () => {
    const ranked = applyConcentrationSafeguard([
      makeEntry("a1", 95, 100, { protocolSlug: "a" }),
      makeEntry("a2", 94, 100, { protocolSlug: "a" }),
      makeEntry("b1", 93, 100, { protocolSlug: "b" }),
      makeEntry("b2", 92, 100, { protocolSlug: "b" }),
      makeEntry("c1", 91, 100, { protocolSlug: "c" }),
    ]);
    expect(ranked.slice(0, 3).map((entry) => entry.row.protocolSlug)).toEqual(["a", "b", "c"]);
    expect(ranked[2]?.concentrationAdjusted).toBe(true);
  });

  it.each([
    { protocolSlug: "c", score: 91, expected: "candidate" },
    { protocolSlug: "c", score: 90.999, expected: "a2" },
    { protocolSlug: "a", score: 93, expected: "a2" },
    { protocolSlug: null, score: 93, expected: "a2" },
  ])("keeps the three-point boundary and fallback for $protocolSlug at $score", ({ protocolSlug, score, expected }) => {
    const ranked = applyConcentrationSafeguard([
      makeEntry("a1", 95, 100, { protocolSlug: "a" }),
      makeEntry("a2", 94, 100, { protocolSlug: "a" }),
      makeEntry("candidate", score, 100, { protocolSlug }),
    ]);
    expect(ranked[1]?.row.id).toBe(expected);
  });

  it.each(["treasury", "yield", "trading"] as const)(
    "%s demotes confidence 39 only outside trading and retains confidence 40",
    (profile) => {
      for (const confidence of [39, 40]) {
        const first = { ...makeEntry("first", 90, 100), confidence };
        const second = makeEntry("second", 80, 100);
        expect(rankScoredEntries([second, first], makeInput({ profile })).map((entry) => entry.row.id))
          .toEqual(confidence === 39 && profile !== "trading" ? ["second", "first"] : ["first", "second"]);
      }
    },
  );
});

function makeRow(id: string, overrides: Partial<MergedRow> = {}): MergedRow {
  return makeMergedRowWithIdentity({ id, symbol: id.toUpperCase(), name: id }, {
    protocolSlug: id,
    supplyUsd: 100_000_000,
    dewsScore: 25,
    effectiveTvlUsd: 50_000_000,
    concentrationHhi: 0.3,
    chainTvl: { ethereum: 40_000_000 },
    ...overrides,
  });
}

function comp(key: SelectorComponent["key"], normalized: number): SelectorComponent {
  return {
    key,
    weight: 10,
    rawValue: normalized,
    normalizedValue: normalized,
    contribution: 0,
    redistributed: false,
  };
}

describe("userEmphasizedDimension", () => {
  it.each([
    ["treasury", "pegStabilityHistory"],
    ["yield", "pegStabilityLive"],
    ["trading", "pegScoreNow"],
  ] as const)("zero-tolerance %s reaches Slot B using its actual %s scoring component", (profile, dimension) => {
    const input = makeInput({ profile, depegTolerance: "zero" });
    const rows = [99, 98, 97, 96, 95, 94].map((pegScore, index) =>
      makeRow(`protocol-${index}`, { pegScore }),
    );
    const scored = rows.map((row) => {
      const result = scoreRow(row, profile, input);
      expect(result).not.toBeNull();
      return { row, ...result! };
    }).sort((left, right) => right.score - left.score);
    const shortlist = new Set(scored.slice(0, 3).map((entry) => entry.row.id));
    expect(userEmphasizedDimension(input)).toBe(dimension);
    expect(scored.every((entry) => entry.components.some((component) => component.key === dimension))).toBe(true);
    const lowerRanked = selectLowerRanked(scored, [], input, rows, shortlist, (row) =>
      scoreRow(row, profile, input)?.score ?? null,
    );
    expect(lowerRanked).toMatchObject([{ slot: "B", id: "protocol-5", failedComponent: dimension }]);
  });
  it("zero tolerance precedes composability and minimum APY, which lose to liquidity next", () => {
    const input = makeInput({ profile: "yield", depegTolerance: "zero", composability: "high", minApy: 8 });
    expect(userEmphasizedDimension(input)).toBe("pegStabilityLive");
    expect(userEmphasizedDimension({ ...input, depegTolerance: "tight" })).toBe("liquidity");
  });
});

describe("selectLowerRanked — Slot A", () => {
  const scorer = (row: MergedRow) => row.safetyScore ?? 0;

  it("picks by declaration-order priority, then by hypothetical score", () => {
    const allMerged = [
      makeRow("nearMissA", { safetyScore: 70 }),
      makeRow("nearMissB", { safetyScore: 60 }),
    ];
    const excluded: ExclusionRecord[] = [
      { id: "nearMissA", reason: "dews-ceiling", severity: "hard" },
      { id: "nearMissB", reason: "safety-resilience-floor", severity: "hard" },
    ];
    const result = selectLowerRanked([], excluded, makeInput(), allMerged, new Set(), scorer);
    expect(result).toHaveLength(1);
    expect(result[0]!.slot).toBe("A");
    // Treasury PROFILE_DEFINING_EXCLUSIONS declares safety-resilience-floor before
    // dews-ceiling, so nearMissB wins on priority even with a lower hypothetical.
    expect(result[0]!.id).toBe("nearMissB");
  });

  it("skips coverage-too-thin (anti-rule)", () => {
    const allMerged = [makeRow("thin", { safetyScore: 95 })];
    const excluded: ExclusionRecord[] = [
      { id: "thin", reason: "coverage-too-thin", severity: "info" },
    ];
    expect(
      selectLowerRanked([], excluded, makeInput(), allMerged, new Set(), scorer),
    ).toHaveLength(0);
  });

  it("skips shortlisted coins", () => {
    const allMerged = [makeRow("excludedShortlist", { safetyScore: 70 })];
    const excluded: ExclusionRecord[] = [
      { id: "excludedShortlist", reason: "dews-ceiling", severity: "hard" },
    ];
    const result = selectLowerRanked(
      [],
      excluded,
      makeInput(),
      allMerged,
      new Set(["excludedShortlist"]),
      scorer,
    );
    expect(result).toHaveLength(0);
  });

  it("continues past an unscorable priority candidate", () => {
    const rows = [makeRow("unscorable", { safetyScore: null }), makeRow("scorable", { safetyScore: 60 })];
    const excluded: ExclusionRecord[] = [
      { id: "unscorable", reason: "safety-resilience-floor", severity: "hard" },
      { id: "scorable", reason: "dews-ceiling", severity: "hard" },
    ];
    expect(selectLowerRanked([], excluded, makeInput(), rows, new Set(), (row) => row.safetyScore))
      .toMatchObject([{ slot: "A", id: "scorable", hypotheticalScore: 60 }]);
  });
});

describe("selectLowerRanked — Slot B", () => {
  const scorer = (row: MergedRow) => row.safetyScore ?? 0;

  function buildScored(rows: MergedRow[]) {
    return rows.map((row) => ({
      row,
      score: row.safetyScore ?? 0,
      confidence: 100,
      components: [
        comp("safetyOverall", row.safetyScore ?? 0),
        comp("liquidity", row.liquidityScore ?? 0),
      ],
    }));
  }

  it("picks bottom-quartile on the user-emphasized dimension among rank 4..N", () => {
    // 6 survivors; top 3 are #1-3. Among #4-6 the one with lowest safetyOverall
    // sits in the bottom quartile; we pick highest-scoring within that set.
    const rows = [
      makeRow("r1", { safetyScore: 90 }),
      makeRow("r2", { safetyScore: 88 }),
      makeRow("r3", { safetyScore: 86 }),
      // Rank 4-6 (input default emphasizes safetyOverall)
      makeRow("r4", { safetyScore: 50 }), // bottom-quartile candidate
      makeRow("r5", { safetyScore: 80 }),
      makeRow("r6", { safetyScore: 75 }),
    ];
    const scored = buildScored(rows);
    const result = selectLowerRanked(
      scored,
      [],
      makeInput(),
      rows,
      new Set(["r1", "r2", "r3"]),
      scorer,
    );
    const slotB = result.find((r) => r.slot === "B");
    expect(slotB).toBeDefined();
    expect(slotB!.id).toBe("r4");
    // Slot B is a survivor that ranked lower on an emphasized weight, not an
    // excluded coin: the published watch-out must not claim a profile mismatch
    // or a constraint it missed.
    expect(slotB!.verdictText).toContain("weaker on");
    expect(slotB!.verdictText).not.toMatch(/profile mismatch/i);
    expect(slotB!.teachingText).not.toMatch(/\bmissed\b/i);
    expect(slotB!.teachingText).not.toMatch(/relaxing that constraint/i);
  });

  it("returns 0 when scored.length < 5 (insufficient candidates)", () => {
    const rows = [makeRow("a"), makeRow("b"), makeRow("c"), makeRow("d")];
    const scored = buildScored(rows);
    const result = selectLowerRanked(
      scored,
      [],
      makeInput(),
      rows,
      new Set(),
      scorer,
    );
    // No slot B since scored.length < 5
    expect(result.filter((r) => r.slot === "B")).toHaveLength(0);
  });

  it("anti-rule: shared protocolSlug with shortlist → tries the next eligible Slot B candidate", () => {
    const rows = [
      makeRow("r1", { safetyScore: 90, protocolSlug: "circle" }),
      makeRow("r2", { safetyScore: 88, protocolSlug: "tether" }),
      makeRow("r3", { safetyScore: 86, protocolSlug: "sky" }),
      makeRow("r4", { safetyScore: 51, protocolSlug: "circle" }), // shares with r1
      makeRow("r5", { safetyScore: 50, protocolSlug: "novel" }),
      makeRow("r6", { safetyScore: 52, protocolSlug: "novel2" }),
      makeRow("r7", { safetyScore: 80, protocolSlug: "novel3" }),
      makeRow("r8", { safetyScore: 78, protocolSlug: "novel4" }),
    ];
    const scored = buildScored(rows);
    const result = selectLowerRanked(
      scored,
      [],
      makeInput(),
      rows,
      new Set(["r1", "r2", "r3"]),
      scorer,
    );
    const slotB = result.find((r) => r.slot === "B");
    // r4 would be the bottom-quartile pick by score, but shares protocolSlug with r1.
    expect(slotB?.id).toBe("r5");
    expect(slotB?.teachingText).not.toContain("weak-");
  });

  it("uses liquidity for quartile admission but overall score within that quartile", () => {
    const rows = [
      makeRow("r1"), makeRow("r2"), makeRow("r3"),
      makeRow("higher-score", { safetyScore: 75, liquidityScore: 20 }),
      makeRow("lowest-liquidity", { safetyScore: 60, liquidityScore: 10 }),
      makeRow("c", { safetyScore: 50, liquidityScore: 80 }),
      makeRow("d", { safetyScore: 40, liquidityScore: 90 }),
      makeRow("e", { safetyScore: 30, liquidityScore: 100 }),
    ];
    expect(selectLowerRanked(buildScored(rows), [], makeInput({ composability: "high" }), rows,
      new Set(["r1", "r2", "r3"]), scorer))
      .toMatchObject([{ slot: "B", id: "higher-score", failedComponent: "liquidity", hypotheticalScore: 75 }]);
  });

  it("admits exactly five survivors and ignores a missing emphasized component", () => {
    const rows = [makeRow("r1"), makeRow("r2"), makeRow("r3"), makeRow("missing"), makeRow("valid")];
    const scored = buildScored(rows);
    scored[3]!.components = [];
    expect(selectLowerRanked(scored, [], makeInput({ composability: "high" }), rows,
      new Set(["r1", "r2", "r3"]), scorer))
      .toMatchObject([{ slot: "B", id: "valid", failedComponent: "liquidity" }]);
  });
});

function makeSubDimensionRow(overrides: Partial<MergedRow> = {}): MergedRow {
  return makeMergedRowWithIdentity({ id: "t", symbol: "T", name: "T" }, {
    effectiveTvlUsd: 1e8,
    ...overrides,
  });
}

describe("candidate sets", () => {
  it("no candidate set offers a retired axis", () => {
    for (const candidates of Object.values(LOWEST_SUB_DIMENSION_CANDIDATES)) {
      for (const retired of ["dependencyRisk", "collateralQuality", "custodyModel"]) {
        expect(candidates).not.toContain(retired);
      }
    }
  });
});

describe("lookupNormalizedSubDimension", () => {
  it("retired axes never resolve to a value", () => {
    expect(lookupNormalizedSubDimension(makeSubDimensionRow({ custodyModel: "cex" }), "custodyModel")).toBeNull();
    expect(lookupNormalizedSubDimension(makeSubDimensionRow(), "collateralQuality")).toBeNull();
    expect(lookupNormalizedSubDimension(makeSubDimensionRow(), "dependencyRisk")).toBeNull();
  });
});

describe("selectLowestSubDimension", () => {
  it("picks the minimum non-null dimension", () => {
    const row = makeSubDimensionRow({
      safetyResilienceScore: 30,
      safetyDecentralizationScore: 80,
      safetyLiquidityScore: 80,
    });
    const result = selectLowestSubDimension(row, "treasury", []);
    expect(result?.key).toBe("resilience");
    expect(result?.score).toBe(30);
  });

  it("yieldVariance + sourceRisk only surface under Yield profile", () => {
    const row = makeSubDimensionRow({
      apyVariance30d: 4, // → normalizes to 0 (lowest possible)
      safetyLiquidityScore: 80,
      safetyResilienceScore: 80,
      safetyDecentralizationScore: 80,
    });
    const yieldResult = selectLowestSubDimension(row, "yield", []);
    expect(yieldResult?.key).toBe("yieldVariance");

    const treasuryResult = selectLowestSubDimension(row, "treasury", []);
    expect(treasuryResult?.key).not.toBe("yieldVariance");
  });
});
