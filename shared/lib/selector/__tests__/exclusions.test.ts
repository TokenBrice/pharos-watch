import { describe, expect, it } from "vitest";
import {
  HOWEY_UNCERTAIN_ASSETS,
  applyInputDrivenExclusions,
  evaluateExclusions,
  hasRequiredSignals,
} from "../exclusions";
import type { MergedRow, SelectorInput } from "../types";
import { makeInput, makeMergedRowWithIdentity } from "./fixture";

function makeRow(overrides: Partial<MergedRow> = {}): MergedRow {
  return makeMergedRowWithIdentity({ id: "test-coin", symbol: "TEST", name: "Test Stable" }, {
    protocolSlug: "test",
    mechanismArchetype: "cdp",
    pegScore: 95,
    dewsScore: 25,
    safetyScore: 90,
    safetyDecentralizationScore: 70,
    safetyLiquidityScore: 75,
    concentrationHhi: 0.3,
    chainTvl: { ethereum: 40_000_000, base: 10_000_000 },
    yieldProtocolSlug: "aave-v3",
    yieldVenueChain: "ethereum",
    yieldFreshness: { capturedAt: 0, ageSeconds: 60 },
    pegSummaryAgeSec: 30,
    dexTvlAgeSec: 120,
    dewsAgeSec: 200,
    ...overrides,
  });
}

/** `evaluateExclusions` over a made row, so each case reads as row → verdict. */
const exclude = (row: Partial<MergedRow>, input = makeInput()) => evaluateExclusions(makeRow(row), input);
const reason = (expected: string, severity?: string) =>
  expect.objectContaining(severity === undefined ? { reason: expected } : { reason: expected, severity });
/** Row custody × allowed custody → verdict, shared by every custody-rail case. */
const custody = (custodyModel: MergedRow["custodyModel"], custodyOk: SelectorInput["custodyOk"]) =>
  applyInputDrivenExclusions(makeRow({ custodyModel }), makeInput({ custodyOk }));

describe("universal exclusions", () => {
  it("below-supply-floor: $4.5M excluded, $5.5M passes", () => {
    expect(exclude({ supplyUsd: 4_500_000 })).toEqual(reason("below-supply-floor"));
    expect(exclude({ supplyUsd: 5_500_000 })).toBeNull();
  });

  it("supply-unavailable: an unread supply is not the supply floor", () => {
    expect(exclude({ supplyUsd: null })).toEqual(reason("supply-unavailable", "hard"));
    expect(exclude({ supplyUsd: 0 })).toEqual(reason("below-supply-floor"));
  });

  it.each([["zero", 50], ["tight", 100], ["moderate", 200]] as const)("active-depeg boundary for %s", (depegTolerance, threshold) => {
    const input = makeInput({ depegTolerance });
    expect(exclude({ activeDepeg: true, currentDeviationBps: threshold }, input)).toBeNull();
    expect(exclude({ activeDepeg: true, currentDeviationBps: threshold + 1 }, input)).toEqual(reason("active-depeg"));
  });

  it("active-depeg uses absolute current deviation", () => {
    expect(exclude({ activeDepeg: true, currentDeviationBps: -60 }, makeInput({ depegTolerance: "zero" }))).toEqual(reason("active-depeg"));
  });

  it("fails closed when an active depeg has no readable current deviation", () => {
    // R2: an unread observation may not imply the deviation is within the
    // ceiling. The event flag alone is sufficient to exclude.
    expect(exclude({ activeDepeg: true, currentDeviationBps: null, pegScore: 95 }, makeInput({ depegTolerance: "zero" })))
      .toEqual(reason("active-depeg", "hard"));
  });

  it("gates every profile on critical and paused notices", () => {
    const critical = { kind: "critical", title: "Chain halted" } as const;
    const paused = { kind: "paused", title: "Redemptions paused" } as const;
    for (const profile of ["treasury", "yield", "trading"] as const) {
      expect(exclude({ holderNotice: critical }, makeInput({ profile })))
        .toEqual({ id: "test-coin", reason: "critical-notice", severity: "hard", detail: "Chain halted" });
      expect(exclude({ holderNotice: paused }, makeInput({ profile }))).toEqual(reason("paused-notice", "hard"));
    }
    const depeg = { activeDepeg: true, currentDeviationBps: 900 };
    expect(exclude({ ...depeg, holderNotice: critical })?.reason).toBe("critical-notice");
    expect(exclude({ ...depeg, holderNotice: paused })?.reason).toBe("active-depeg");
  });

  it("F grade always excluded", () => {
    expect(exclude({ safetyGrade: "F" })).toEqual(reason("safety-grade-floor"));
  });

  it("howey-uncertain pre-exclusion list", () => {
    expect(HOWEY_UNCERTAIN_ASSETS.has("susde-ethena")).toBe(true);
    expect(HOWEY_UNCERTAIN_ASSETS.has("usdc-circle")).toBe(false);
    expect(exclude({ id: "susde-ethena" })).toEqual(reason("howey-uncertain"));
  });
});

describe("treasury exclusions", () => {
  const input = makeInput({ profile: "treasury" });

  it("safety-grade-floor: C excluded, C+ passes", () => {
    expect(exclude({ safetyGrade: "C" }, input)).toEqual(reason("safety-grade-floor"));
    expect(exclude({ safetyGrade: "C+" }, input)).toBeNull();
  });

  it("safety-resilience-floor: 49 excluded, 51 passes", () => {
    expect(exclude({ safetyResilienceScore: 49 }, input)).toEqual(reason("safety-resilience-floor"));
    expect(exclude({ safetyResilienceScore: 51 }, input)).toBeNull();
  });

  it("dews-ceiling: 65 excluded, 55 passes", () => {
    expect(exclude({ dewsScore: 65 }, input)).toEqual(reason("dews-ceiling"));
    expect(exclude({ dewsScore: 55 }, input)).toBeNull();
  });

  it("historical depeg count does not exclude DeFi rows when PegScore passes", () => {
    const defi = { governance: "decentralized", custodyModel: "onchain", canBeBlacklisted: false } as const;
    expect(exclude(
      { ...defi, id: "bold-liquity-like", symbol: "BOLD", depegEventCount: 4, pegScore: 93, safetyDecentralizationScore: 88 },
      makeInput({ profile: "treasury", depegTolerance: "zero" }),
    )).toBeNull();
    expect(exclude(
      { ...defi, id: "lusd-liquity-like", symbol: "LUSD", depegEventCount: 565, pegScore: 76, safetyDecentralizationScore: 90 },
      makeInput({ profile: "treasury", depegTolerance: "tight" }),
    )).toBeNull();
  });

  it("historical depeg count is not a hard Treasury gate when peg data is missing", () => {
    expect(exclude({ depegEventCount: 2, pegScore: null }, input)).toBeNull();
  });

  it("weak PegScore fails Treasury by tolerance", () => {
    const moderate = makeInput({ profile: "treasury", depegTolerance: "moderate" });
    expect(exclude({ pegScore: 95, depegEventCount: 2 }, input)).toBeNull();
    expect(exclude({ pegScore: 69, depegEventCount: 2 }, input)).toEqual(reason("peg-score-floor"));
    expect(exclude({ pegScore: 59 }, moderate)).toEqual(reason("peg-score-floor"));
    expect(exclude({ pegScore: 60 }, moderate)).toBeNull();
  });
});

describe("yield exclusions", () => {
  const input = makeInput({ profile: "yield" });

  it("yield grade floor: D excluded, C- passes", () => {
    expect(exclude({ safetyGrade: "D" }, input)).toEqual(reason("safety-grade-floor"));
    expect(exclude({ safetyGrade: "C-" }, input)).toBeNull();
  });

  it("pys-null excluded", () => {
    expect(exclude({ pharosYieldScore: null }, input)).toEqual(reason("pys-null"));
  });

  it("apy-below-floor: benchmark*0.75 floor", () => {
    // benchmark 4.5 → floor = 3.375
    expect(exclude({ apy30d: 3.0, benchmarkRate: 4.5 }, input)).toEqual(reason("apy-below-floor"));
    expect(exclude({ apy30d: 4.0, benchmarkRate: 4.5 }, input)).toBeNull();
  });

  it("yield-warning-unstable", () => {
    expect(exclude({ warningSignals: ["unstable-apy"] }, input)).toEqual(reason("yield-warning-unstable"));
  });

  it("yield-warning-thin-tvl", () => {
    expect(exclude({ warningSignals: ["thin-tvl"] }, input)).toEqual(reason("yield-warning-thin-tvl"));
  });

  it("high-venue-on-c-tier: high venue + C- excluded; high + B passes", () => {
    expect(exclude({ venueRiskTier: "high", safetyGrade: "C" }, input)).toEqual(reason("high-venue-on-c-tier"));
    expect(exclude({ venueRiskTier: "high", safetyGrade: "B" }, input)).toBeNull();
  });

  it("Yield depeg tolerance uses PegScore, not depeg event count", () => {
    const tight = makeInput({ profile: "yield", depegTolerance: "tight" });
    expect(exclude({ depegEventCount: 6, pegScore: 100 }, tight)).toBeNull();
    expect(exclude({ pegScore: 54 }, tight)).toEqual(reason("peg-score-floor"));
  });

  it.each([["zero", 65], ["tight", 55], ["moderate", 45]] as const)("peg-score-floor boundary for %s", (depegTolerance, floor) => {
    const input = makeInput({ profile: "yield", depegTolerance });
    expect(exclude({ pegScore: floor }, input)).toBeNull();
    expect(exclude({ pegScore: floor - 1 }, input)).toEqual(reason("peg-score-floor"));
  });
});

describe("trading exclusions", () => {
  const input = makeInput({ profile: "trading", exitSpeed: "any" });

  it("liquidity-floor: 45 excluded, 55 passes", () => {
    expect(exclude({ liquidityScore: 45 }, input)).toEqual(reason("liquidity-floor"));
    expect(exclude({ liquidityScore: 55 }, input)).toBeNull();
  });

  it("Trading depeg tolerance uses PegScore", () => {
    expect(exclude({ pegScore: 79 }, input)).toEqual(reason("peg-score-floor"));
    expect(exclude({ pegScore: 80 }, input)).toBeNull();
  });

  it.each([["1h", 35], ["24h", 45], ["any", 55]] as const)("dews-ceiling boundary for %s", (exitSpeed, ceiling) => {
    const input = makeInput({ profile: "trading", exitSpeed });
    expect(exclude({ dewsScore: ceiling, liquidityScore: 70 }, input)).toBeNull();
    expect(exclude({ dewsScore: ceiling + 1, liquidityScore: 70 }, input)).toEqual(reason("dews-ceiling"));
  });

  it.each([null, 20_000_000])("requires $25M of observed depth for one-hour exits (%s)", (effectiveTvlUsd) => {
    const fast = makeInput({ profile: "trading", exitSpeed: "1h" });
    expect(exclude({ effectiveTvlUsd, liquidityScore: 70 }, fast)).toEqual(reason("supply-tvl-floor-1h"));
    expect(exclude({ effectiveTvlUsd: 30_000_000, liquidityScore: 70 }, fast)).toBeNull();
  });

  // Since `selector-v2.1` the floor reads the published V9 Exit pillar
  // (`safetyLiquidityScore`) directly; the duplicate `effectiveExitScore` row
  // field that carried a character-identical copy of it is gone.
  it("effective-exit-floor under 24h: 45 excluded, 55 passes", () => {
    const day = makeInput({ profile: "trading", exitSpeed: "24h" });
    expect(exclude({ safetyLiquidityScore: 45 }, day)).toEqual(reason("effective-exit-floor"));
    expect(exclude({ safetyLiquidityScore: 55 }, day)).toBeNull();
  });
});

describe("input-driven exclusions", () => {
  it.each([
    ["centralized", ["violation", "violation", "violation", "violation", "violation"]],
    ["centralized-dependent", ["unknown", "unknown", "violation", "violation", null]],
    ["decentralized", ["unknown", "unknown", "violation", "violation", null]],
    [null, ["unknown", "unknown", "violation", "violation", null]],
  ] as const)("requires evidenced freeze-control absence under %s governance", (governance, expected) => {
    const controls = [null, "possible", true, "inherited", false] as const;
    controls.forEach((canBeBlacklisted, index) => {
      const row = makeRow({ governance, canBeBlacklisted });
      const result = applyInputDrivenExclusions(row, makeInput({ decentralization: "required" }));
      const reason = expected[index];
      expect(result, `${governance}/${canBeBlacklisted}`).toEqual(reason === null ? null
        : expect.objectContaining({
          reason: reason === "unknown" ? "insufficient-control-evidence" : "decentralization-required-violation",
          severity: reason === "unknown" ? "info" : "hard",
        }));
      expect(applyInputDrivenExclusions(row, makeInput({ decentralization: "any" }))).toBeNull();
    });
  });

  it("custody=onchain-only + institutional-top excluded", () => {
    expect(custody("institutional-top", "onchain-only")).toEqual(reason("custody-onchain-only-violation"));
  });

  it("custody=onchain-only requires known on-chain custody", () => {
    expect(custody("onchain", "onchain-only")).toBeNull();
    expect(custody(null, "onchain-only")).toEqual(reason("custody-onchain-only-violation"));
  });

  it("custody=regulated-only allows regulated custody and excludes on-chain custody", () => {
    expect(custody("institutional-regulated", "regulated-only")).toBeNull();
    expect(custody("institutional-top", "regulated-only")).toBeNull();
    expect(custody("onchain", "regulated-only")).toEqual(reason("custody-regulated-only-violation"));
    expect(custody(null, "regulated-only")).toEqual(reason("custody-regulated-only-violation"));
  });

  // `selector-v2.1`. Before the row read curated custody, the only two custody
  // models it could ever carry were `onchain` and `institutional-regulated` —
  // the entire range of the V8 `backing × governance` inference table. An
  // exchange-custodied coin was therefore inferred `onchain` and cleared the
  // "on-chain only" rail; unregulated institutional custody was inferred
  // `institutional-regulated` and cleared the "regulated only" rail. Both rails
  // now see the reviewed value, so `cex` fails each of them.
  it("cex custody fails both custody rails", () => {
    expect(custody("cex", "onchain-only")).toEqual(reason("custody-onchain-only-violation"));
    expect(custody("cex", "regulated-only")).toEqual(reason("custody-regulated-only-violation"));
    expect(custody("cex", "any")).toBeNull();
  });

  it("unregulated and sanctioned institutional custody fail the regulated rail", () => {
    for (const custodyModel of ["institutional-unregulated", "institutional-sanctioned"] as const) {
      expect(custody(custodyModel, "regulated-only")).toEqual(reason("custody-regulated-only-violation"));
    }
  });

  it("yieldNativeOnly + lending deployment excluded", () => {
    expect(applyInputDrivenExclusions(
      makeRow({ deploymentPlace: "lending" }), makeInput({ profile: "yield", yieldNativeOnly: true }),
    )).toEqual(reason("yield-native-only-violation"));
  });
});

describe("hasRequiredSignals", () => {
  it("PegScore coverage does not require peg-stability history", () => {
    const row = makeRow({ pegScore: 95 });
    expect(hasRequiredSignals(row, "treasury")).toEqual({ ok: true, missing: [] });
    expect(hasRequiredSignals(row, "yield")).toEqual({ ok: true, missing: [] });
    expect(hasRequiredSignals(row, "trading")).toEqual({ ok: true, missing: [] });
  });

  it("Treasury surfaces missing signals", () => {
    const row = makeRow({ safetyResilienceScore: null, dewsScore: null });
    const result = hasRequiredSignals(row, "treasury");
    expect(result.ok).toBe(false);
    expect(result.missing.sort()).toEqual(["dewsScore", "safetyResilienceScore"]);
  });

  it("Yield required set", () => {
    const row = makeRow({ pharosYieldScore: null });
    expect(hasRequiredSignals(row, "yield").missing).toContain("pharosYieldScore");
  });

  it("Trading required set", () => {
    const row = makeRow({ liquidityScore: null });
    expect(hasRequiredSignals(row, "trading").missing).toContain("liquidityScore");
  });

  it("treats V9 NR as a coverage skip and preserves the public reason", () => {
    const row = makeRow({ safetyGrade: "NR", safetyScore: null, safetyNrReasons: ["Critical V9 evidence remains unresolved."] });
    for (const profile of ["treasury", "yield", "trading"] as const) {
      expect(hasRequiredSignals(row, profile)).toEqual(expect.objectContaining({
        ok: false,
        missing: expect.arrayContaining(["safetyScore", "safety-nr: Critical V9 evidence remains unresolved."]),
      }));
    }
  });

  it("requires V9 provenance even when another model supplies a score", () => {
    const row = makeRow({ safetyProvenance: "yield-opportunity" });
    expect(hasRequiredSignals(row, "yield").missing).toContain("safety-score-v9");
  });
});
