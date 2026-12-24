import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINE_VERSION, runSelector } from "../engine";
import { tradingDewsCeiling, tradingPegScoreFloor } from "../exclusions";
import { scoreRow } from "../scoring";
import { SELECTOR_ELIGIBLE_PEG_CURRENCIES, type MergedRow, type SelectorInput, type SelectorData, type SelectorProfile } from "../types";
import { buildFixtureData, FIXTURE_DATASET, FIXTURE_ROWS, makeInput, makeMergedRowWithIdentity } from "./fixture";
import { makeYieldRailRow } from "./engine.test-support";

afterEach(() => vi.restoreAllMocks());

const ROUTE_HORIZONS = ["lt24h", "1to7d", "1to4w", "1to6m", "6mplus"] as const;
const ROUTE_DEPEGS = ["zero", "tight", "moderate"] as const;
const ROUTE_EXITS = ["1h", "24h", "any"] as const;
const PROFILES = ["treasury", "yield", "trading"] as const;
type Composability = SelectorInput["composability"];
const ROUTE_COMPOSABILITY: Record<SelectorProfile, readonly Composability[]> = {
  treasury: ["none", "moderate", "high"],
  yield: ["moderate", "high"],
  trading: ["moderate", "high"],
};
const REP_COMPOSABILITY: Record<SelectorProfile, readonly Composability[]> = {
  treasury: ["moderate"], yield: ["moderate"], trading: ["moderate"],
};

function routeInputs(scope: "representative" | "full" = "representative"): SelectorInput[] {
  const horizons = scope === "full" ? ROUTE_HORIZONS : (["1to7d"] as const);
  const depegs = scope === "full" ? ROUTE_DEPEGS : (["tight"] as const);
  const composabilityByProfile = scope === "full" ? ROUTE_COMPOSABILITY : REP_COMPOSABILITY;
  const exitsAll = scope === "full" ? ROUTE_EXITS : (["24h"] as const);
  const out: SelectorInput[] = [];
  for (const pegCurrency of SELECTOR_ELIGIBLE_PEG_CURRENCIES) {
    for (const profile of PROFILES) {
      for (const horizon of horizons) {
        for (const depegTolerance of depegs) {
          for (const composability of composabilityByProfile[profile]) {
            const exits = profile === "treasury" && horizon === "6mplus" && depegTolerance === "zero" ? (["any"] as const) : exitsAll;
            for (const exitSpeed of exits) {
              out.push(makeInput({ profile, pegCurrency, horizon, depegTolerance, composability, exitSpeed }));
            }
          }
        }
      }
    }
  }
  return out;
}

const runSingleRow = (input: Parameters<typeof runSelector>[0], row: MergedRow) =>
  runSelector(input, { rows: new Map([[row.id, row]]) }, FIXTURE_DATASET);

const fixtureRow = (id = "usdc-circle"): MergedRow => {
  const row = buildFixtureData().rows.get(id);
  expect(row).toBeDefined();
  return row!;
};

function expectYieldRec(out: ReturnType<typeof runSelector>) {
  const rec = out.recommended[0];
  expect(rec?.profile).toBe("yield");
  if (rec?.profile !== "yield") throw new Error("Expected yield recommendation");
  return rec;
}

describe("runSelector — Treasury happy path", () => {
  const input = makeInput({ profile: "treasury" });

  it("produces a top-3 with the synthetic fixture", () => {
    const out = runSelector(input, buildFixtureData(), FIXTURE_DATASET);
    expect(out.recommended.length).toBeGreaterThan(0);
    expect(out.recommended.length).toBeLessThanOrEqual(3);
    expect(out.recommended.map((r) => r.id)).toContain("usdc-circle");
  });

  it.each(["centralized", "centralized-dependent", "decentralized", null] as const)(
    "pins strict control evidence and recommendation outcomes under %s governance",
    (governance) => {
      for (const canBeBlacklisted of [null, "possible", true, "inherited", false] as const) {
        const row = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }, { governance, canBeBlacklisted });
        const out = runSingleRow(makeInput({ decentralization: "required" }), row);
        const violation = governance === "centralized" || canBeBlacklisted === true || canBeBlacklisted === "inherited";
        const unavailable = !violation && canBeBlacklisted !== false;
        expect(out.recommended.map((r) => r.id)).toEqual(!violation && !unavailable ? [row.id] : []);
        expect(out.usedRelaxedFallback).toBe(false);
        expect(out.coverageWarnings.skippedForCoverage).toEqual(unavailable ? [{ id: row.id, symbol: row.symbol, missingSignals: ["insufficient-control-evidence"] }] : []);
        expect(out.exclusionSummary).toEqual(violation || unavailable ? [{
          reason: unavailable ? "insufficient-control-evidence" : "decentralization-required-violation",
          severity: unavailable ? "info" : "hard", count: 1, sampleIds: [row.id],
        }] : []);
        expect(runSingleRow(makeInput({ decentralization: "any" }), row).recommended.map((r) => r.id)).toEqual([row.id]);
      }
    },
  );

  it("output includes engineVersion + methodologyVersions + datasetHash", () => {
    const out = runSelector(input, buildFixtureData(), FIXTURE_DATASET);
    expect(out).toMatchObject({
      engineVersion: ENGINE_VERSION, datasetHash: FIXTURE_DATASET.datasetHash,
      timestamp: FIXTURE_DATASET.timestamp, usedRelaxedFallback: false, relaxedReasons: [],
    });
    expect(out.methodologyVersions).toEqual(FIXTURE_DATASET.methodologyVersions);
    expect(out.exclusionSummary.length).toBeGreaterThan(0);
    expect(out.relaxableConstraints.length).toBeGreaterThan(0);
  });

  it("threads dataset.timestamp; no Date.now read inside the engine", () => {
    const a = runSelector(input, buildFixtureData(), { ...FIXTURE_DATASET, timestamp: 1000 });
    const b = runSelector(input, buildFixtureData(), { ...FIXTURE_DATASET, timestamp: 2000 });
    expect([a.timestamp, b.timestamp]).toEqual([1000, 2000]);
    const { timestamp: _a, ...resultA } = a;
    const { timestamp: _b, ...resultB } = b;
    expect(resultA).toEqual(resultB);
  });

  it("variant dedup: the real USDC parent and gtUSDC child share one Treasury slot", () => {
    const root = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" });
    const child = { ...root, id: "gtusdc-gauntlet", symbol: "gtUSDC", variantOf: root.id, isYieldBearing: true };
    expect(runSelector(input, { rows: new Map([[root.id, root], [child.id, child]]) }, FIXTURE_DATASET).recommended).toHaveLength(1);
  });

  it("emits recommendedSource=null for Treasury entries", () => {
    for (const rec of runSelector(input, buildFixtureData(), FIXTURE_DATASET).recommended) {
      expect(rec).toMatchObject({ profile: "treasury", recommendedSource: null });
    }
  });

  it("keeps high-quality DeFi rows with depeg history eligible while surfacing context", () => {
    const row: MergedRow = {
      ...fixtureRow(), id: "bold-liquity-like", symbol: "BOLD", name: "BOLD-like DeFi Stable", protocolSlug: "liquity-like",
      variantOf: null, governance: "decentralized", canBeBlacklisted: false, custodyModel: "onchain", depegEventCount: 4,
      pegScore: 95, safetyScore: 92, safetyProvenance: "safety-score-v9", safetyResilienceScore: 91, safetyDecentralizationScore: 92, safetyLiquidityScore: 88,
    };
    const out = runSingleRow(makeInput({ profile: "treasury", depegTolerance: "zero" }), row);
    expect(out.recommended.map((r) => r.id)).toEqual([row.id]);
    expect(out.exclusionSummary.map((i) => i.reason)).not.toContain("depeg-event-count");
    expect(out.recommended[0]?.confidence).toBeLessThan(100);
    expect(out.recommended[0]?.lowestSubDimension.contextKeys).toContain("depeg-history");
    expect(out.recommended[0]?.watchText).toContain("4 events");
  });

  it("keeps weak Treasury PegScore rows hard-excluded", () => {
    const row: MergedRow = { ...fixtureRow(), id: "weak-peg-treasury", symbol: "WPEG", name: "Weak Peg Treasury", protocolSlug: "weak-peg", variantOf: null, depegEventCount: 3, pegScore: 65 };
    const out = runSingleRow(makeInput({ profile: "treasury", depegTolerance: "tight" }), row);
    expect(out.recommended).toEqual([]);
    expect(out.exclusionSummary).toEqual([expect.objectContaining({ reason: "peg-score-floor", count: 1 })]);
    expect(out.usedRelaxedFallback).toBe(false);
  });
});

describe("runSelector — shortlist family identity", () => {
  it("does not fill a relaxed Trading slot with a child of the strict root", () => {
    const root = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" });
    const child = { ...root, id: "gtusdc-gauntlet", symbol: "gtUSDC", variantOf: root.id, isYieldBearing: true, pegScore: 75 };
    const independent = { ...child, id: "usdt-tether", symbol: "USDT", variantOf: null, isYieldBearing: false };
    const out = runSelector(makeInput({ profile: "trading" }), { rows: new Map([root, child, independent].map((r) => [r.id, r])) }, FIXTURE_DATASET);
    expect(out.universe.surviving).toBe(1);
    expect(out.recommended.map((r) => r.id)).toEqual(["usdc-circle", "usdt-tether"]);
    expect(out.recommended[1]?.relaxedReason).toBe("peg-score-floor");
  });
});

describe("runSelector — selected yield rail evidence", () => {
  const input = makeInput({ profile: "yield", venuePreferences: ["lend"] });

  it.each([
    ["minimum APY", { apy30d: 4 }, { minApy: 5 }],
    ["combined APY/native constraints", { apy30d: 1 }, { minApy: 5, yieldNativeOnly: true }],
    ["benchmark APY floor", { apy30d: 2.9 }, {}],
    ["native-only", {}, { yieldNativeOnly: true }],
    ["unknown native deployment", { deploymentPlace: null }, { yieldNativeOnly: true }],
  ] as const)("filters the preferred alternate against %s before venue ranking", (_name, alternate, constraints) => {
    const rec = expectYieldRec(runSingleRow({ ...input, ...constraints }, makeYieldRailRow(alternate)));
    expect(rec.recommendedSource.sourceKey).toBe("primary-wrapper");
    expect(rec.components.find((c) => c.key === "excessApy")?.rawValue).toBe(6);
    expect(rec.chainHints.topByYield).toEqual(["ethereum"]);
  });

  it("filters high-risk alternates on C-tier coins using the alternate risk tier", () => {
    const rec = expectYieldRec(runSingleRow(input, makeYieldRailRow({}, { safetyGrade: "C" })));
    expect(rec.recommendedSource.sourceKey).toBe("primary-wrapper");
    expect(rec.components.find((c) => c.key === "sourceRiskInverted")?.rawValue).toBe(10);
  });

  it("uses selected alternate evidence for scoring, explanations, watch context and chain hints", () => {
    const row = makeYieldRailRow();
    const rec = expectYieldRec(runSingleRow(input, row));
    expect(rec.recommendedSource).toMatchObject({ sourceKey: "alternate-lending", apy30d: 5, pharosYieldScore: null });
    expect(rec.components.find((c) => c.key === "excessApy")?.rawValue).toBe(1);
    expect(rec.components.find((c) => c.key === "sourceRiskInverted")?.rawValue).toBe(70);
    for (const key of ["pharosYieldScore", "yieldVariance"]) {
      expect(rec.components.find((c) => c.key === key)).toMatchObject({ rawValue: null, weight: 0, redistributed: true });
      expect(rec.confidenceReasons).toContain(`missing-critical-${key}`);
    }
    for (const key of ["top-pys", "yield-above-benchmark", "low-variance", "clean-yield-source", "native-wrapper-rail"]) {
      expect(rec.whyKeys).not.toContain(key);
    }
    expect(rec.lowestSubDimension).toMatchObject({ key: "sourceRisk", contextKeys: expect.arrayContaining(["high-venue-risk", "yield-source-switched"]) });
    expect(rec.watchText).toBeTruthy();
    expect(rec.confidenceReasons).toEqual(expect.arrayContaining(["short-yield-history", "yield-source-switched"]));
    expect(rec.chainHints).toMatchObject({ topByLiquidity: ["ethereum"], topByYield: ["arbitrum"], primary: "arbitrum" });
    expect(rec.safetyGrade).toBe(row.safetyGrade);
    expect(rec.supplyUsd).toBe(row.supplyUsd);
  });

  it("lets eligible alternates survive primary APY and warning failures", () => {
    const row = makeYieldRailRow({}, { apy30d: 1, warningSignals: ["unstable-apy", "thin-tvl"] });
    row.yieldSources = row.yieldSources!.map((s) => (s.isPrimary ? { ...s, apy30d: 1 } : s));
    const rec = runSingleRow(input, row).recommended[0];
    expect(rec?.recommendedSource?.sourceKey).toBe("alternate-lending");
    expect(rec?.lowestSubDimension.contextKeys).not.toContain("unstable-apy");
    expect(rec?.lowestSubDimension.contextKeys).not.toContain("thin-tvl");
  });

  it("uses alternate APY coverage when the primary APY is unavailable", () => {
    const row = makeYieldRailRow({}, { apy30d: null });
    row.yieldSources = row.yieldSources!.filter((s) => !s.isPrimary);
    const out = runSingleRow(input, row);
    expect(out.recommended[0]?.recommendedSource?.sourceKey).toBe("alternate-lending");
    expect(out.coverageWarnings.skippedForCoverage).toEqual([]);
  });

  it("keeps selected venue depth separate from coin-level DEX depth in watch output", () => {
    const rec = runSingleRow(input, makeYieldRailRow({ sourceRiskScore: 30, venueRiskTier: "mid", sourceTvlUsd: 1_000_000 }, { effectiveTvlUsd: 500_000_000 })).recommended[0]!;
    expect(rec.recommendedSource?.sourceTvlUsd).toBe(1_000_000);
    expect(rec.lowestSubDimension.key).toBe("sourceRisk");
    expect(rec.watchText).toBeTruthy();
    const deepRec = runSingleRow(input, makeYieldRailRow({ sourceRiskScore: 30, venueRiskTier: "mid", sourceTvlUsd: 100_000_000 }, { effectiveTvlUsd: 1_000_000 })).recommended[0]!;
    expect(rec.watchText).not.toBe(deepRec.watchText);
  });

  it("does not borrow missing alternate history or source risk from the primary", () => {
    const rec = runSingleRow(input, makeYieldRailRow({ observationCount30d: null, sourceRiskScore: null, venueRiskTier: "low" })).recommended[0]!;
    expect(rec.components.find((c) => c.key === "sourceRiskInverted")?.rawValue).toBeNull();
    expect(rec.confidenceReasons).toContain("source-risk-missing");
    expect(rec.confidenceReasons).not.toContain("short-yield-history");
    expect(rec.whyKeys).not.toContain("clean-yield-source");
  });

  it("does not relax source gates when filling a peg-floor fallback", () => {
    const rec = runSingleRow(input, makeYieldRailRow({ apy30d: 1 }, { pegScore: 50 })).recommended[0];
    expect(rec?.relaxedReason).toBe("peg-score-floor");
    expect(rec?.recommendedSource?.sourceKey).toBe("primary-wrapper");
  });

  it("excludes the coin when every resolved rail fails the APY floor", () => {
    const out = runSingleRow({ ...input, minApy: 11 }, makeYieldRailRow());
    expect(out.recommended).toEqual([]);
    expect(out.exclusionSummary).toContainEqual(expect.objectContaining({ reason: "apy-below-floor" }));
  });
});

describe("runSelector — Yield happy path", () => {
  const input = makeInput({ profile: "yield", depegTolerance: "tight" });

  it("emits recommendedSource for Yield entries", () => {
    const row = makeMergedRowWithIdentity({ id: "yield", symbol: "Y", name: "Yield" }, { yieldProtocolSlug: "issuer", yieldVenueChain: "ethereum" });
    const out = runSingleRow(input, row);
    expect(out.recommended.map((r) => r.id)).toEqual(["yield"]);
    for (const rec of out.recommended) {
      expect(rec.profile).toBe("yield");
      expect(rec.recommendedSource).not.toBeNull();
      if (rec.profile === "yield") {
        expect(rec.recommendedSource.protocol).toBeTypeOf("string");
        expect(rec.recommendedSource.chain).toBeTypeOf("string");
      }
    }
  });

  it("caps yield confidence on the selected alternate rail's short observation history", () => {
    const rowsWithAlternateHistory = (observationCount30d: number) => {
      const rows = new Map(buildFixtureData().rows);
      const base = rows.get("usdc-circle");
      expect(base).toBeDefined();
      rows.set("usdc-circle", {
        ...base!,
        yieldSources: [
          { sourceKey: "primary-wrapper", protocol: "Issuer wrapper", chain: "Ethereum", yieldType: "rebase", apy30d: 4.8, pharosYieldScore: 78, sourceTvlUsd: 100_000_000, dataSource: "test", sourceRiskScore: 15, venueRiskTier: "low", deploymentPlace: "issuer-savings", sourceDepthRatio: 0.8, sourceSwitchCount30d: 0, observationCount30d: 30, freshness: { capturedAt: 1_700_000_000, ageSeconds: 120 }, isPrimary: true },
          { sourceKey: "dex-lp", protocol: "Curve", chain: "Ethereum", yieldType: "lp-receipt", apy30d: 4.5, pharosYieldScore: 78, sourceTvlUsd: 80_000_000, dataSource: "test", sourceRiskScore: 18, venueRiskTier: "low", deploymentPlace: "lp", sourceDepthRatio: 0.7, sourceSwitchCount30d: 0, observationCount30d, freshness: { capturedAt: 1_700_000_000, ageSeconds: 90 }, isPrimary: false },
        ],
      });
      return rows;
    };
    const dexInput = makeInput({ profile: "yield", depegTolerance: "tight", venuePreferences: ["dex"] });
    const mature = runSelector(dexInput, { rows: rowsWithAlternateHistory(30) }, FIXTURE_DATASET).recommended.find((r) => r.id === "usdc-circle");
    const short = runSelector(dexInput, { rows: rowsWithAlternateHistory(2) }, FIXTURE_DATASET).recommended.find((r) => r.id === "usdc-circle");
    expect(short?.profile).toBe("yield");
    expect(mature?.profile).toBe("yield");
    if (short?.profile === "yield" && mature?.profile === "yield") {
      expect(short.recommendedSource.sourceKey).toBe("dex-lp");
      expect(mature.recommendedSource.sourceKey).toBe("dex-lp");
      expect(short.confidence).toBe(Math.min(mature.confidence, 80));
      expect(short.confidenceReasons).toContain("short-yield-history");
      expect(mature.confidenceReasons).not.toContain("short-yield-history");
    }
  });

  it("sourceRiskInverted null contributes neutral 50 while lowering confidence", () => {
    const rows = new Map(buildFixtureData().rows);
    rows.set("usds-sky", { ...fixtureRow("usds-sky"), sourceRiskScore: null });
    const out = runSelector(input, { rows }, FIXTURE_DATASET);
    const rec = out.recommended.find((e) => e.id === "usds-sky");
    expect(rec).toBeDefined();
    const component = rec!.components.find((c) => c.key === "sourceRiskInverted");
    expect(component).toMatchObject({ rawValue: null, normalizedValue: 50, redistributed: true });
    expect(component!.weight).toBeGreaterThan(0);
    expect(component!.contribution).toBeGreaterThan(0);
    expect(rec!.confidence).toBeLessThan(100);
    expect(out.coverageWarnings.redistributionCount).toBeGreaterThan(0);
  });

  it("removes Yield rows without a usable source before ranking and alternates", () => {
    const { id: _id, symbol: _symbol, name: _name, ...base } = fixtureRow("usds-sky");
    const makeYieldRow = (id: string, over: Partial<MergedRow>): MergedRow =>
      makeMergedRowWithIdentity({ id, symbol: id.slice(0, 5).toUpperCase(), name: id }, {
        ...base, protocolSlug: id, variantOf: null, yieldProtocolSlug: `source-${id}`, yieldVenueChain: "ethereum", yieldSources: undefined, ...over,
      });
    const phantom = makeYieldRow("phantom-yield-no-source", { safetyScore: 87, pharosYieldScore: 83, apy30d: 5, supplyUsd: 70_000_000_000, yieldProtocolSlug: null, yieldVenueChain: null, yieldSources: [] });
    const rows = new Map<string, MergedRow>(([
      ["valid-a", 92, 88, 5.5, 100_000_000_000], ["valid-b", 90, 86, 5.3, 90_000_000_000],
      ["valid-c", 88, 84, 5.1, 80_000_000_000], ["valid-d", 70, 60, 4.2, 10_000_000_000], ["valid-e", 65, 58, 4.1, 9_000_000_000],
    ] as const).map(([id, safetyScore, pharosYieldScore, apy30d, supplyUsd]) => [id, makeYieldRow(id, { safetyScore, pharosYieldScore, apy30d, supplyUsd })]));
    rows.set(phantom.id, phantom);

    const out = runSelector(input, { rows }, FIXTURE_DATASET);
    expect(out.recommended.map((r) => r.id)).toEqual(["valid-a", "valid-b", "valid-c"]);
    expect(out.recommended[2]?.rankRobustness).toEqual({ label: "clear-margin", scoreMargin: 12.8 });
    expect(out.lowerRanked.map((r) => r.id)).not.toContain(phantom.id);
    expect(out.lowerRanked.map((r) => r.id)).toContain("valid-e");
    expect(out.coverageWarnings.skippedForCoverage).toContainEqual({ id: phantom.id, symbol: phantom.symbol, missingSignals: ["recommendedSource"] });
    expect(out.exclusionSummary).toContainEqual(expect.objectContaining({ reason: "coverage-too-thin", sampleIds: [phantom.id] }));
  });
});

describe("runSelector — Trading happy path", () => {
  const input = makeInput({ profile: "trading", exitSpeed: "any" });

  it("emits perInputStaleness on Trading entries", () => {
    const row = makeMergedRowWithIdentity({ id: "trading", symbol: "T", name: "Trading" }, { pegSummaryAgeSec: 10, dexTvlAgeSec: 20, dewsAgeSec: 30 });
    const out = runSingleRow(input, row);
    expect(out.recommended.map((r) => r.id)).toEqual(["trading"]);
    for (const rec of out.recommended) {
      expect(rec).toMatchObject({ profile: "trading", recommendedSource: null });
      if (rec.profile === "trading") {
        expect(rec.perInputStaleness).toMatchObject({ pegSummary: expect.any(Number), dexTvl: expect.any(Number), dews: expect.any(Number) });
      }
    }
  });

  it("omits Trading per-input staleness keys when freshness timestamps are unavailable", () => {
    const data = buildFixtureData();
    data.rows = new Map(Array.from(data.rows, ([id, row]) => [id, { ...row, pegSummaryAgeSec: null, dexTvlAgeSec: null, dewsAgeSec: null }]));
    const out = runSelector(input, data, FIXTURE_DATASET);
    expect(out.recommended.map((r) => r.id)).toContain("usdc-circle");
    for (const rec of out.recommended) if (rec.profile === "trading") expect(rec.perInputStaleness).toEqual({});
  });

  it("keeps score order when the higher-scored trading candidate has lower confidence", () => {
    const high = makeMergedRowWithIdentity({ id: "high", symbol: "HIGH", name: "High" }, { protocolSlug: "high", safetyScore: 99, liquidityScore: 99, pegScore: 99, safetyEvidenceLevel: "insufficient" });
    const low = makeMergedRowWithIdentity({ id: "low", symbol: "LOW", name: "Low" }, { protocolSlug: "low", safetyScore: 70, liquidityScore: 60, pegScore: 85 });
    const out = runSelector(input, { rows: new Map([[low.id, low], [high.id, high]]) }, FIXTURE_DATASET);
    expect(out.recommended.map((r) => r.id)).toEqual(["high", "low"]);
    expect(out.recommended[0]!.score).toBeGreaterThan(out.recommended[1]!.score);
    expect(out.recommended[0]!.confidence).toBeLessThan(70);
    expect(out.recommended[1]!.confidence).toBeGreaterThanOrEqual(70);
  });
});

describe("runSelector — universal properties", () => {
  it("runs against a selected non-USD peg universe", () => {
    const rows = new Map(buildFixtureData().rows);
    rows.set("eurc-circle", { ...fixtureRow(), id: "eurc-circle", symbol: "EURC", name: "EURC", protocolSlug: "eurc-circle", variantOf: null, pegCurrency: "EUR" as const, supplyUsd: 45_000_000 });
    const out = runSelector(makeInput({ pegCurrency: "EUR" }), { rows }, FIXTURE_DATASET);
    expect(out.universe.active).toBe(1);
    expect(out.recommended.map((r) => r.id)).toEqual(["eurc-circle"]);
  });

  it("marks selected-peg coverage sparse when too many rows lack required signals", () => {
    const base = fixtureRow();
    const rows = new Map([
      ["eur-complete", { ...base, id: "eur-complete", symbol: "EUR1", name: "EUR Complete", protocolSlug: "eur-complete", variantOf: null, pegCurrency: "EUR" as const }],
      ["eur-thin", { ...base, id: "eur-thin", symbol: "EUR2", name: "EUR Thin", protocolSlug: "eur-thin", variantOf: null, pegCurrency: "EUR" as const, pegScore: null }],
    ]);
    const out = runSelector(makeInput({ pegCurrency: "EUR" }), { rows }, FIXTURE_DATASET);
    expect(out.coverageWarnings).toMatchObject({ skippedForCoverageCount: 1, sparse: true });
    expect(out.lowConfidence).toBe(true);
  });

  it("uses a low-confidence fallback instead of empty results for strict CHF and Gold Yield routes", () => {
    const base = fixtureRow();
    for (const pegCurrency of ["CHF", "GOLD"] as const) {
      const row: MergedRow = {
        ...base, id: `${pegCurrency.toLowerCase()}-yield-fallback`, symbol: pegCurrency === "GOLD" ? "PAXG" : "ZCHF",
        name: `${pegCurrency} fallback candidate`, protocolSlug: `${pegCurrency.toLowerCase()}-fallback`, variantOf: null, pegCurrency, depegEventCount: 9, pegScore: 40,
      };
      const out = runSingleRow(makeInput({ profile: "yield", pegCurrency, depegTolerance: "zero" }), row);
      expect(out.recommended.map((r) => r.id)).toEqual([row.id]);
      expect(out.recommended[0]?.profile).toBe("yield");
      expect(out).toMatchObject({ lowConfidence: true, usedRelaxedFallback: true });
      expect(out.relaxedReasons).toContain("peg-score-floor");
    }
  });

  it("does not use relaxed fallback for non-relaxable or input-driven exclusions", () => {
    const base = fixtureRow();
    const cases: Array<{ name: string; input: Partial<SelectorInput>; row: Partial<MergedRow>; reason: string }> = [
      { name: "minimum APY floor", input: { profile: "yield", minApy: 10 }, row: { apy30d: 1, pegScore: 95 }, reason: "apy-below-floor" },
      { name: "decentralization requirement", input: { profile: "yield", decentralization: "required" }, row: { governance: "centralized", canBeBlacklisted: true, pegScore: 95 }, reason: "decentralization-required-violation" },
      { name: "on-chain custody requirement", input: { profile: "yield", custodyOk: "onchain-only" }, row: { custodyModel: "institutional-regulated", pegScore: 95 }, reason: "custody-onchain-only-violation" },
      { name: "yield-native-only requirement", input: { profile: "yield", yieldNativeOnly: true }, row: { deploymentPlace: "lp", pegScore: 95 }, reason: "yield-native-only-violation" },
    ];
    for (const tc of cases) {
      const slug = tc.name.replaceAll(" ", "-");
      const row: MergedRow = { ...base, id: `fallback-blocked-${slug}`, symbol: "BLK", name: `Blocked ${tc.name}`, protocolSlug: `blocked-${slug}`, variantOf: null, ...tc.row };
      const out = runSingleRow(makeInput(tc.input), row);
      expect(out.universe.surviving, tc.name).toBe(0);
      expect(out.recommended.map((r) => r.id), tc.name).not.toContain(row.id);
      expect(out.usedRelaxedFallback, tc.name).toBe(false);
      expect(out.relaxedReasons, tc.name).not.toContain(tc.reason);
      expect(out.exclusionSummary.some((i) => i.reason === tc.reason), tc.name).toBe(true);
    }
  });

  it("does not relax the Trading peg floor past a non-relaxable DEWS ceiling", () => {
    const base = fixtureRow();
    const input = makeInput({ profile: "trading", depegTolerance: "tight", exitSpeed: "any" });
    const mk = (id: string, over: Partial<MergedRow>): MergedRow => ({ ...base, id, symbol: id.toUpperCase(), name: id, protocolSlug: id, variantOf: null, ...over });
    const healthy = mk("usdt-tether", {});
    const belowPeg = mk("dai-makerdao", { pegScore: 60, dewsScore: 70 });
    expect(belowPeg.pegScore!).toBeLessThan(tradingPegScoreFloor(input.depegTolerance));
    expect(belowPeg.dewsScore!).toBeGreaterThan(tradingDewsCeiling(input.exitSpeed));
    const out = runSelector(input, { rows: new Map([[healthy.id, healthy], [belowPeg.id, belowPeg]]) }, FIXTURE_DATASET);
    expect(out.recommended.map((r) => r.id)).toEqual([healthy.id]);
    expect(out).toMatchObject({ usedRelaxedFallback: false, relaxedReasons: [] });
  });

  it.each([
    { input: { decentralization: "required" }, row: { governance: "centralized" } },
    { input: { custodyOk: "onchain-only" }, row: { custodyModel: "institutional-regulated" } },
    { input: { yieldNativeOnly: true }, row: { deploymentPlace: "lp" } },
  ] as Array<{ input: Partial<SelectorInput>; row: Partial<MergedRow> }>)(
    "does not relax a peg failure past mandatory constraints: $input",
    ({ input, row }) => {
      const candidate = makeMergedRowWithIdentity({ id: "blocked", symbol: "BLK", name: "Blocked" }, { pegScore: 40, yieldProtocolSlug: "issuer", yieldVenueChain: "ethereum", ...row });
      const control = runSingleRow(makeInput({ profile: "yield" }), candidate);
      expect(control.recommended.map((r) => r.id)).toEqual(["blocked"]);
      expect(control.usedRelaxedFallback).toBe(true);
      const out = runSingleRow(makeInput({ profile: "yield", ...input }), candidate);
      expect(out).toMatchObject({ recommended: [], usedRelaxedFallback: false, relaxedReasons: [] });
      expect(out.exclusionSummary).toContainEqual(expect.objectContaining({
        reason: input.yieldNativeOnly ? "yield-native-only-violation" : "peg-score-floor", sampleIds: ["blocked"],
      }));
    },
  );

  it("emits authored explanation text and confidence reasons instead of raw keys", () => {
    const rows = new Map(buildFixtureData().rows);
    rows.set("usds-sky", { ...fixtureRow("usds-sky"), sourceRiskScore: null });
    const rec = runSelector(makeInput({ profile: "yield" }), { rows }, FIXTURE_DATASET).recommended.find((e) => e.id === "usds-sky");
    expect(rec?.whyText).toMatch(/Score \d/);
    expect(rec?.whyText).not.toMatch(/top-|strong-|weak-/);
    expect(rec?.watchText).toBeTypeOf("string");
    expect(rec?.confidenceReasons).toEqual(expect.arrayContaining(["source-risk-missing", "missing-critical-sourceRiskInverted"]));
  });

  it("names normalized score components as indices instead of publishing them as raw readings", () => {
    const out = runSelector(makeInput({ profile: "yield", depegTolerance: "zero", exitSpeed: "1h", composability: "high", horizon: "lt24h" }), buildFixtureData(), FIXTURE_DATASET);
    for (const id of ["usds-sky", "usdt-tether"]) {
      const rec = out.recommended.find((e) => e.id === id);
      expect(rec, `${id} must stay on the yield shortlist`).toBeDefined();
      const variance = rec!.components.find((c) => c.key === "yieldVariance");
      expect(variance?.rawValue).not.toBe(variance?.normalizedValue);
      expect(rec!.whyText).toContain(`APY stability ${Math.round(variance!.normalizedValue!)}`);
      expect(rec!.whyText).not.toContain("APY variance");
    }
  });

  it("never allocates the retired bluechip slot", () => {
    const row = fixtureRow("usds-sky");
    for (const profile of PROFILES) {
      expect(scoreRow(row, profile, makeInput({ profile }))?.components.some((c) => c.key === "bluechip")).toBe(false);
    }
  });

  it("uses a close substitute to reduce top-3 protocol concentration", () => {
    const { id: _id, symbol: _symbol, name: _name, ...base } = fixtureRow();
    const mk = (id: string, protocolSlug: string, safetyScore: number, supplyUsd: number): MergedRow =>
      makeMergedRowWithIdentity({ id, symbol: id.toUpperCase(), name: id }, { ...base, protocolSlug, variantOf: null, safetyScore, safetyResilienceScore: safetyScore, liquidityScore: safetyScore, supplyUsd });
    const rows = new Map<string, MergedRow>([
      ["issuer-a-1", mk("issuer-a-1", "issuer-a", 96, 100_000_000_000)],
      ["issuer-a-2", mk("issuer-a-2", "issuer-a", 95, 90_000_000_000)],
      ["issuer-b-1", mk("issuer-b-1", "issuer-b", 94, 80_000_000_000)],
      ["issuer-c-1", mk("issuer-c-1", "issuer-c", 80, 70_000_000_000)],
    ]);
    const out = runSelector(makeInput({ profile: "treasury" }), { rows }, FIXTURE_DATASET);
    expect(out.recommended.slice(0, 2).map((r) => r.id)).toEqual(["issuer-a-1", "issuer-b-1"]);
    expect(out.recommended[1]?.rankRobustness?.label).toBe("concentration-adjusted");
  });

  function routeMatrixData(): SelectorData {
    const rows = new Map(buildFixtureData().rows);
    for (const pegCurrency of SELECTOR_ELIGIBLE_PEG_CURRENCIES) {
      if (pegCurrency === "USD") continue;
      for (const base of [fixtureRow(), fixtureRow("yzusd-yuzu")]) {
        const id = `${base.id}-${pegCurrency}`;
        rows.set(id, { ...base, id, pegCurrency });
      }
    }
    return { rows };
  }

  it("never recommends an NR asset across a representative route matrix", () => {
    const data = routeMatrixData();
    for (const input of routeInputs()) {
      const out = runSelector(input, data, FIXTURE_DATASET);
      expect(out.universe.active).toBeGreaterThan(1);
      expect(out.recommended.some((r) => r.safetyGrade === "NR"), `${input.pegCurrency}/${input.profile}/${input.horizon}/${input.depegTolerance}/${input.composability}/${input.exitSpeed}`).toBe(false);
    }
    const treasury = runSelector(makeInput({ profile: "treasury" }), data, FIXTURE_DATASET);
    expect(treasury.coverageWarnings.skippedForCoverage).toContainEqual({
      id: "yzusd-yuzu", symbol: "YZUSD", missingSignals: ["safety-nr: Critical V9 evidence remains unresolved.", "safetyScore"],
    });
  });

  it("never recommends an NR asset across the combinatorial route suite", { tags: ["nightly"] }, () => {
    const data = routeMatrixData();
    for (const input of routeInputs("full")) {
      const out = runSelector(input, data, FIXTURE_DATASET);
      expect(out.universe.active).toBeGreaterThan(1);
      expect(out.recommended.some((r) => r.safetyGrade === "NR"), `${input.pegCurrency}/${input.profile}/${input.horizon}/${input.depegTolerance}/${input.composability}/${input.exitSpeed}`).toBe(false);
    }
  });

  it("does not re-admit an NR row through relaxed fallback", () => {
    const out = runSingleRow(makeInput({ profile: "yield", depegTolerance: "zero" }), { ...fixtureRow("yzusd-yuzu"), pegScore: 60 });
    expect(out).toMatchObject({ recommended: [], usedRelaxedFallback: false });
    expect(out.exclusionSummary).toContainEqual(expect.objectContaining({ reason: "peg-score-floor", sampleIds: ["yzusd-yuzu"] }));
  });

  it("carries limited V9 evidence and binding caps into confidence and watch text", () => {
    const row: MergedRow = {
      ...fixtureRow(), safetyEvidenceLevel: "limited", safetyWeakestPillar: { pillar: "backing", score: 72 },
      safetyBindingCap: { kind: "track-record", limit: 80, source: "track-record", reason: "Reserve evidence is bounded.", binding: true },
    };
    const rec = runSingleRow(makeInput({ profile: "treasury" }), row).recommended[0];
    expect(rec?.confidence).toBeLessThanOrEqual(80);
    expect(rec?.confidenceReasons).toEqual(expect.arrayContaining(["limited-v9-evidence", "v9-binding-cap"]));
    expect(rec?.watchText).toContain("capped at 80");
    expect(rec?.watchText).toContain("Safety Score is capped");
    expect(rec?.watchText).not.toContain("V9");
    expect(rec?.watchText).toContain("Reserve evidence is bounded.");
  });

  it("surfaces the published weakest V9 pillar when no binding cap or higher-priority warning applies", () => {
    const row: MergedRow = {
      ...fixtureRow(),
      governance: "decentralized",
      canBeBlacklisted: false,
      safetyEvidenceLevel: "adequate",
      safetyWeakestPillar: { pillar: "control", score: 40 },
      safetyBindingCap: null,
    };
    const watchText = runSingleRow(makeInput({ profile: "treasury" }), row).recommended[0]?.watchText;
    expect(watchText).toContain("Economic Control at 40");
    expect(watchText).not.toContain("V9");
  });

  it("howey-uncertain coins are pre-excluded", () => {
    const base = fixtureRow();
    const rows = new Map([base.id, "susde-ethena", "sdai-sky"].map((id) => [id, { ...base, id }]));
    const out = runSelector(makeInput(), { rows }, FIXTURE_DATASET);
    expect(out.universe.active).toBe(1);
    expect(out.recommended.map((rec) => rec.id)).toEqual([base.id]);
  });

  it("active-depeg blocks the test coin under tight tolerance", () => {
    const out = runSingleRow(makeInput({ depegTolerance: "tight" }), fixtureRow("active-depeg-test"));
    expect(out.exclusionSummary).toContainEqual(expect.objectContaining({ reason: "active-depeg", sampleIds: ["active-depeg-test"] }));
    expect(out.recommended).toEqual([]);
  });

  it("coverage-too-thin row is reported in skippedForCoverage", () => {
    expect(runSelector(makeInput(), buildFixtureData(), FIXTURE_DATASET).coverageWarnings.skippedForCoverage.map((s) => s.id)).toContain("coverage-thin-test");
  });

  it("scoring components are populated and bounded [0, 100]", () => {
    for (const rec of runSelector(makeInput(), buildFixtureData(), FIXTURE_DATASET).recommended) {
      expect(rec.score).toBeGreaterThanOrEqual(0);
      expect(rec.score).toBeLessThanOrEqual(100);
      for (const c of rec.components) {
        if (c.normalizedValue != null) {
          expect(c.normalizedValue).toBeGreaterThanOrEqual(0);
          expect(c.normalizedValue).toBeLessThanOrEqual(100);
        }
      }
    }
  });

  it.each([
    { recent: false, events: 0, confidence: 100, low: false },
    { recent: true, events: 4, confidence: 78, low: false },
    { recent: true, events: 4, confidence: 65, low: true, evidence: "insufficient" as const },
  ])("sets lowConfidence from controlled non-sparse confidence $confidence", (tc) => {
    const row = makeMergedRowWithIdentity({ id: "confidence", symbol: "C", name: "Confidence" }, { isRecentListing: tc.recent, depegEventCount: tc.events, safetyEvidenceLevel: tc.evidence });
    const out = runSingleRow(makeInput(), row);
    expect(out.recommended.map((r) => r.id)).toEqual(["confidence"]);
    expect(out.recommended[0]!.confidence).toBe(tc.confidence);
    expect(out.coverageWarnings.sparse).toBe(false);
    expect(out.lowConfidence).toBe(tc.low);
  });
});

describe("runSelector — purity", () => {
  it("does not mutate inputs or depend on ambient clocks and randomness", () => {
    const first = structuredClone(buildFixtureData());
    const before = structuredClone(first);
    const second = structuredClone(first);
    vi.spyOn(Date, "now").mockReturnValue(1000);
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const a = runSelector(makeInput(), first, FIXTURE_DATASET);
    expect(first).toEqual(before);
    vi.mocked(Date.now).mockReturnValue(9_000_000_000_000);
    vi.mocked(Math.random).mockReturnValue(0.9);
    const b = runSelector(makeInput(), second, FIXTURE_DATASET);
    expect(second).toEqual(before);
    expect(a).toEqual(b);
  });
});

const harshFixture = (transform: (row: MergedRow) => MergedRow): SelectorData =>
  ({ rows: new Map(FIXTURE_ROWS.map((r) => [r.id, transform(r)])) });
const depegFixture = () => harshFixture((r) => ({ ...r, activeDepeg: true, currentDeviationBps: 60 }));

const ADVERSARIAL_INPUTS: Array<{ name: string; input: SelectorInput; data: SelectorData }> = [
  { name: "Treasury × zero tolerance × fixture-wide deviation", input: makeInput({ profile: "treasury", horizon: "6mplus", depegTolerance: "zero", composability: "none", exitSpeed: "any" }), data: depegFixture() },
  { name: "Yield × minApy=20 × yieldNativeOnly=true × zero tolerance", input: makeInput({ profile: "yield", horizon: "1to4w", depegTolerance: "zero", composability: "high", exitSpeed: "any", minApy: 20, yieldNativeOnly: true }), data: buildFixtureData() },
  { name: "Trading × 1h × zero tolerance × fixture-wide deviation", input: makeInput({ profile: "trading", horizon: "lt24h", depegTolerance: "zero", composability: "high", exitSpeed: "1h" }), data: depegFixture() },
];

describe("empty-state reachable per profile", () => {
  it.each(ADVERSARIAL_INPUTS)("$name → 0 survivors", ({ input, data }) => {
    const out = runSelector(input, data, FIXTURE_DATASET);
    expect(out.recommended).toHaveLength(0);
    expect(out.lowConfidence).toBe(true);
    if (input.profile === "treasury") expect(out.lowerRanked.length).toBeLessThanOrEqual(2);
  });
});
