import { describe, expect, it } from "vitest";
import {
  makeAltYieldSource,
  makeYieldProvenance,
  makeYieldRanking,
} from "@shared/test-utils/yield-ranking-fixtures";
import { RISK_BUDGET_FILTER_KEYS, YIELD_FILTER_AXIS_REGISTRY, YIELD_LANDING_RISK_BUDGET, buildYieldViewModel, describeYieldPickLiveState, prepareYieldUniverse, riskBudgetUrlValue, selectTopPysRows } from "@/lib/yield-view-model";
import type { CoinState } from "@shared/lib/coin-state";
import type { YieldViewModelUrlParams } from "@/lib/yield-view-config";
import { formatTvlOption } from "@/lib/yield-view-model-helpers";
import {
  formatYieldWarningSignalDescription,
  formatYieldRatioPercent,
  resolveYieldScoreQualification,
  computePysBreakdown,
} from "@/lib/yield-constants";
import { computeApyAxis, declutterScatterMarkers, resolveYieldZone } from "@/lib/yield-scatter";
import { buildYieldPeerRailModel, getYieldPeerSafetyBand, type YieldPeerRailModel } from "@/lib/yield-peers";
import type { PegCurrency } from "@shared/types/core";
import type { YieldRanking } from "@shared/types/yield";
import { buildYieldStoryCallouts } from "@/lib/yield-story-callouts";
import type { YieldViewModelRow } from "@/lib/yield-view-model";
import { buildYieldDecisionLedgerDisplay, formatYieldDecisionReasonLine } from "@/lib/yield-decision-ledger";
import type { YieldPublicDecisionLedger } from "@shared/types/yield-evidence-schemas";
import {
  YieldRankingSummarySchema,
  YieldRankingSummaryProvenanceSchema,
} from "@shared/types/yield-summary";
import { deriveYieldRowPresentation, getYieldDecisionReasonLine } from "@/lib/yield-workbench-row";
import { formatYieldSourceRiskSummary } from "@/lib/yield-source-risk";

const USD_BENCH = { benchmarkKey: "USD", benchmarkLabel: "USD 3M T-Bill", benchmarkRate: 4.25 } as const;
const EUR_BENCH = { benchmarkKey: "EUR", benchmarkLabel: "EUR 3M compounded ESTR", benchmarkRate: 2.5 } as const;

const rows = [
  makeYieldRanking({
    id: "usdc-circle", symbol: "USDC", name: "USD Coin", yieldType: "lending-opportunity",
    warningSignals: [], safetyScore: 82, sourceTvlUsd: 5_000_000, sourceRisk: { sourceDepthRatio: 0.0005 },
    pharosYieldScore: 72, ...USD_BENCH,
    provenance: makeYieldProvenance({ confidenceTier: "curated", sourceSwitch: true, ...USD_BENCH }),
    altSources: [makeAltYieldSource({ yieldSource: "Aave V3 USDC", dataSource: "defillama-auto" })],
  }),
  makeYieldRanking({
    id: "eurc-circle", symbol: "EURC", name: "EURC", yieldType: "lending-vault",
    warningSignals: ["yield-spike"], safetyScore: null, safetyGrade: null, sourceTvlUsd: null,
    pharosYieldScore: 66, ...EUR_BENCH,
    provenance: makeYieldProvenance({ confidenceTier: "deterministic", ...EUR_BENCH }),
  }),
  makeYieldRanking({
    id: "usdt-tether", symbol: "USDT", name: "Tether USD", yieldType: "lending-opportunity",
    warningSignals: ["low-source-tvl"], safetyScore: 65, sourceTvlUsd: 50_000_000, sourceRisk: { sourceDepthRatio: 0.005 },
    pharosYieldScore: 58, ...USD_BENCH,
    provenance: makeYieldProvenance({ confidenceTier: "discovered", ...USD_BENCH }),
  }),
];

type ViewParams = Parameters<typeof buildYieldViewModel>[1];
const viewOf = (list: YieldRanking[], params: ViewParams, watchlistIds: ReadonlySet<string> | null = null) =>
  buildYieldViewModel(prepareYieldUniverse(list, watchlistIds), params);
const viewOfRows = (params: ViewParams, watchlistIds: ReadonlySet<string> | null = null) =>
  viewOf(rows, params, watchlistIds);
const visibleIds = (model: ReturnType<typeof buildYieldViewModel>) => model.visibleRows.map((row) => row.id);

describe("TVL filter capacity labels", () => {
  it.each([NaN, Infinity, -Infinity])("keeps invalid capacity %s unavailable", (value) => {
    expect(formatTvlOption(value)).toBe("N/A");
  });
  it("preserves finite thresholds, zero, and negatives", () => {
    expect(formatTvlOption(250_000_000)).toBe("$250M+");
    expect(formatTvlOption(0)).toBe("$0+");
    expect(formatTvlOption(-250)).toBe("$-250+");
  });
});

describe("buildYieldViewModel", () => {
  it("normalizes invalid URL params back to defaults without breaking the view", () => {
    const model = viewOfRows({
      peg: "DOGE", yieldType: "rebasing", warnings: "bad", minSafety: "-1", minTvl: "tiny",
      sourceConfidence: "fallback", benchmark: "JPY", opportunity: "venue", sourcePosture: "reckless", attention: "urgent",
    });
    expect(model.filters).toMatchObject({
      peg: "all", yieldType: "all", warnings: "all", minSafety: null, minTvl: null,
      sourceConfidence: "all", benchmark: "all", opportunity: "all", sourcePosture: "all", attention: "all",
    });
    expect(model.invalidParamKeys).toEqual([
      "peg", "yieldType", "warnings", "minSafety", "minTvl",
      "sourceConfidence", "benchmark", "opportunity", "sourcePosture", "attention",
    ]);
    expect(model.visibleRows).toHaveLength(3);
  });

  it.each([
    [{ risk: "any", peg: "non-usd" }, ["eurc-circle"]],
    [{ risk: "any", yieldType: "lending-vault" }, ["eurc-circle"]],
    [{ risk: "any", q: "eur" }, ["eurc-circle"]],
    [{ risk: "any", warnings: "only" }, ["eurc-circle", "usdt-tether"]],
    [{ risk: "any", sourceConfidence: "deterministic" }, ["eurc-circle"]],
    [{ risk: "any", benchmark: "EUR" }, ["eurc-circle"]],
    [{ risk: "any", opportunity: "holder-yield" }, ["eurc-circle"]],
  ])("independently filters by %j", (filters, expected) => {
    expect(visibleIds(viewOfRows(filters)).sort()).toEqual(expected);
  });

  it("composes multiple current-payload filters with AND semantics", () => {
    const filter = {
      peg: "non-usd", yieldType: "lending-vault", q: "eur", warnings: "only",
      sourceConfidence: "deterministic", benchmark: "EUR", opportunity: "holder-yield",
    } as const;
    const model = viewOfRows({ risk: "any", ...filter });
    expect(visibleIds(model)).toEqual(["eurc-circle"]);
    expect(model.filters).toMatchObject(filter);
  });

  it("groups fixed-yield PT and structured-tranche rows with external opportunity rows", () => {
    const opportunityRows = [
      makeYieldRanking({ id: "native", symbol: "NATIVE", yieldType: "lending-vault" }),
      makeYieldRanking({ id: "lend", symbol: "LEND", yieldType: "lending-opportunity" }),
      makeYieldRanking({ id: "fixed", symbol: "FIXED", yieldType: "fixed-yield" }),
      makeYieldRanking({ id: "tranche", symbol: "TRANCHE", yieldType: "structured-tranche" }),
    ];
    const model = viewOf(opportunityRows, { risk: "any", opportunity: "lending-opportunity" });
    expect(visibleIds(model).sort()).toEqual(["fixed", "lend", "tranche"]);
    expect(model.comparisonLabel).toBe("External opportunities");
    expect(model.visibleRows[0]?.rankLabel).toContain("External opportunities");
    expect(model.options.opportunity).toEqual([
      { value: "all", label: "All opportunities", count: 4 },
      { value: "holder-yield", label: "Holder yield", count: 1 },
      { value: "lending-opportunity", label: "External opportunities", count: 3 },
    ]);

    const trancheModel = viewOf(opportunityRows, { risk: "any", yieldType: "structured-tranche" });
    expect(trancheModel.filters.yieldType).toBe("structured-tranche");
    expect(visibleIds(trancheModel)).toEqual(["tranche"]);
    expect(trancheModel.comparisonLabel).toBe("Structured Tranche");
    expect(trancheModel.options.yieldType).toContainEqual({ value: "structured-tranche", label: "Structured Tranche", count: 1 });
  });

  it("keeps expanded benchmark registry values valid when matching rows exist", () => {
    const mxn = { benchmarkKey: "MXN", benchmarkLabel: "MXN short rate", benchmarkRate: 10.5 } as const;
    const model = viewOf([makeYieldRanking({ id: "mxn-yield-row", symbol: "MXNY", name: "MXN Yield", ...mxn, provenance: makeYieldProvenance(mxn) })], { benchmark: "MXN" });
    expect(model.filters.benchmark).toBe("MXN");
    expect(model.invalidParamKeys).not.toContain("benchmark");
    expect(visibleIds(model)).toEqual(["mxn-yield-row"]);
    expect(model.options.benchmark).toContainEqual({ value: "MXN", label: "MXN", count: 1 });
  });

  it("excludes null safety and TVL only when minimum filters are set", () => {
    expect(visibleIds(viewOfRows({ risk: "any" }))).toContain("eurc-circle");
    expect(visibleIds(viewOfRows({ risk: "any", minSafety: "70" }))).toEqual(["usdc-circle"]);
    expect(visibleIds(viewOfRows({ risk: "any", minTvl: "10000000" }))).toEqual(["usdt-tether"]);
  });

  it("filters source confidence by the selected source, not alternate sources", () => {
    expect(visibleIds(viewOfRows({ sourceConfidence: "curated" }))).toEqual(["usdc-circle"]);
  });

  it("derives view-rank labels inside the filtered comparable set", () => {
    const model = viewOfRows({ risk: "any", peg: "non-usd" });
    expect(model.visibleRows).toHaveLength(1);
    expect(model.visibleRows[0]).toMatchObject({ id: "eurc-circle", viewRank: 1, rankLabel: "#1 in Non-USD set" });
  });

  it("filters by URL-backed source depth lens", () => {
    expect(visibleIds(viewOfRows({ risk: "any", depth: "thin" }))).toEqual(["usdc-circle"]);
    expect(visibleIds(viewOfRows({ risk: "any", depth: "moderate" }))).toEqual(["usdt-tether"]);
    expect(visibleIds(viewOfRows({ risk: "any", depth: "hide-thin" }))).toEqual(["eurc-circle", "usdt-tether"]);
    expect(viewOfRows({ risk: "any" }).options.depth.find((o) => o.value === "hide-thin")).toEqual({
      value: "hide-thin", label: "Hide thin venues", count: 2,
    });
  });

  it("filters rows with changed sources from URL state", () => {
    expect(visibleIds(viewOfRows({ risk: "any", sourceChanged: "only" }))).toEqual(["usdc-circle"]);
    expect(visibleIds(viewOfRows({ risk: "any", sourceChanged: "none" }))).toEqual(["eurc-circle", "usdt-tether"]);
  });

  it("filters by source posture with watch as a clean-or-watch cap", () => {
    const postureRow = (id: string, symbol: string, sourceRisk: NonNullable<YieldRanking["sourceRisk"]>) =>
      makeYieldRanking({ id, symbol, sourceRisk: { sourceAgeSeconds: 60, ...sourceRisk }, sourceTvlUsd: 10_000_000, warningSignals: [], provenance: makeYieldProvenance({ sourceSwitch: false }) });
    const postureRows = [
      postureRow("clean-row", "CLN", { sourceRiskPenalty: 1.05, sourceDepthRatio: 0.005, venueRiskTier: "low" }),
      postureRow("watch-row", "WCH", { sourceRiskPenalty: 1.15, sourceDepthRatio: 0.005, venueRiskTier: "medium" }),
      postureRow("spec-row", "SPC", { sourceRiskPenalty: 1.4, sourceDepthRatio: 0.0005, venueRiskTier: "unknown" }),
    ];
    for (const [sourcePosture, ids, label] of [
      ["clean", ["clean-row"], "Clean source posture"],
      ["watch", ["clean-row", "watch-row"], "Clean/watch source posture"],
      ["watch-only", ["watch-row"], "Watch source posture"],
    ] as const) {
      const m = viewOf(postureRows, { risk: "any", sourcePosture });
      expect(visibleIds(m)).toEqual(ids);
      expect(m.comparisonLabel).toBe(label);
    }
    const speculative = viewOf(postureRows, { risk: "any", sourcePosture: "speculative" });
    expect(visibleIds(speculative)).toEqual(["spec-row"]);
    expect(speculative.options.sourcePosture).toEqual([
      { value: "all", label: "All postures", count: 3 },
      { value: "clean", label: "Clean", count: 1 },
      { value: "watch", label: "Clean + watch", count: 2 },
      { value: "watch-only", label: "Watch only", count: 1 },
      { value: "speculative", label: "Speculative", count: 1 },
    ]);
    expect(speculative.visibleRows[0]?.sourcePosture).toBe("speculative");
  });

  it("filters rising rows by current vs 30d APY with observation floor", () => {
    const trendingRows = [
      makeYieldRanking({ id: "rising-row", symbol: "RISE", name: "Rising", currentApy: 8, apy30d: 5, sourceRisk: { observationCount30d: 12 } }),
      makeYieldRanking({ id: "flat-row", symbol: "FLAT", name: "Flat", currentApy: 5, apy30d: 5, sourceRisk: { observationCount30d: 12 } }),
      makeYieldRanking({ id: "thin-history-row", symbol: "THIN", name: "Thin History", currentApy: 9, apy30d: 5, sourceRisk: { observationCount30d: 3 } }),
    ];
    expect(visibleIds(viewOf(trendingRows, { trending: "rising" }))).toEqual(["rising-row"]);
  });

  it("filters rows by the aud-cad and other peg aggregates", () => {
    const audCadOtherRows = [
      makeYieldRanking({ id: "audd-novatti", symbol: "AUDD" }),
      makeYieldRanking({ id: "cadm-mento", symbol: "CADM" }),
      makeYieldRanking({ id: "zarp-zarp", symbol: "ZARP" }),
      makeYieldRanking({ id: "usdc-circle", symbol: "USDC" }),
    ];
    const audCadModel = viewOf(audCadOtherRows, { peg: "aud-cad" });
    expect(visibleIds(audCadModel)).toEqual(["audd-novatti", "cadm-mento"]);
    expect(audCadModel.comparisonLabel).toBe("AUD/CAD set");
    const otherModel = viewOf(audCadOtherRows, { peg: "other" });
    expect(visibleIds(otherModel)).toEqual(["zarp-zarp"]);
    expect(otherModel.comparisonLabel).toBe("Other currencies set");
  });

  it("accepts aud-cad and other peg URL params even when no peg-pill option matches", () => {
    const model = viewOf([makeYieldRanking({ id: "audd-novatti", symbol: "AUDD" })], { peg: "aud-cad" });
    expect(model.filters.peg).toBe("aud-cad");
    expect(model.invalidParamKeys).not.toContain("peg");
  });

  it("handles watchlist and attention filtering, defaults, and invalid URL params", () => {
    const base = viewOfRows({ risk: "any" });
    expect(base.filters.watchlist).toBe("all");
    expect(visibleIds(base)).toEqual(["usdc-circle", "eurc-circle", "usdt-tether"]);
    expect(base.options.watchlist.find((o) => o.value === "only")?.count).toBe(0);
    expect(viewOfRows({ watchlist: "only" }).visibleRows).toEqual([]);
    const bogus = viewOfRows({ watchlist: "bogus" });
    expect(bogus.filters.watchlist).toBe("all");
    expect(bogus.invalidParamKeys).toContain("watchlist");

    const two = new Set(["usdc-circle", "usdt-tether"]);
    expect(viewOfRows({ risk: "any" }, two).options.watchlist.find((o) => o.value === "only")?.count).toBe(2);
    expect(visibleIds(viewOfRows({ risk: "any", watchlist: "only" }, two))).toEqual(["usdc-circle", "usdt-tether"]);

    const three = new Set(["usdc-circle", "eurc-circle", "usdt-tether"]);
    expect(viewOfRows({ risk: "any" }, three).options.attention.find((o) => o.value === "watchlist")?.count).toBe(3);
    const att = viewOfRows({ risk: "any", attention: "watchlist" }, three);
    expect(visibleIds(att)).toEqual(["usdc-circle", "eurc-circle", "usdt-tether"]);
    expect(att.comparisonLabel).toBe("Watched rows needing attention");
    expect(visibleIds(viewOfRows({ risk: "any", watchlist: "only", warnings: "only", sourceChanged: "only" }, three))).toEqual([]);
  });

  it("matches each risk-budget stop's filter overrides and returns null when unmatched", () => {
    expect(viewOfRows({}).riskBudget.matching).toBe("opportunistic");
    const any = viewOfRows({ risk: "any" });
    expect(any.riskBudget.matching).toBe("all");
    expect(viewOfRows({ risk: "conservative" }).riskBudget.matching).toBe("conservative");
    expect(viewOfRows({ risk: "balanced" }).riskBudget.matching).toBe("balanced");
    expect(viewOfRows({ minSafety: "80" }).riskBudget.matching).toBeNull();
    expect(any.riskBudget.stops.map((s) => s.key)).toEqual(["conservative", "balanced", "opportunistic", "all"]);
    expect(any.riskBudget.stops.every((s) => s.count >= 0)).toBe(true);
    const custom = viewOfRows({ minSafety: "65" });
    expect(custom.riskBudget.matching).toBeNull();
    expect(custom.riskBudget.stops.every((s) => s.active === false)).toBe(true);
  });

  it("does not treat operational advisories as warnings for the warnings filter or watchlist attention", () => {
    const advisoryRows = [
      makeYieldRanking({ id: "advisory", symbol: "ADV", safetyScore: 90, warningSignals: ["aging", "data-stale", "benchmark-degraded"] }),
      makeYieldRanking({ id: "real", symbol: "REL", safetyScore: 90, warningSignals: ["aging", "yield-spike"] }),
    ];
    expect(visibleIds(viewOf(advisoryRows, { risk: "any", warnings: "only" }))).toEqual(["real"]);
    const hidden = viewOf(advisoryRows, { risk: "any", warnings: "hide" });
    expect(visibleIds(hidden)).toEqual(["advisory"]);
    expect(hidden.visibleRows[0].warningSignals).toEqual(["aging", "data-stale", "benchmark-degraded"]);
  });

  it("keeps blocked coins and venues out of the landing band and hero pick", () => {
    const paused: CoinState = { kind: "paused", notice: { type: "warning", title: "Deposits disabled", kind: "paused" } };
    const depeg = (deviationBps: number): CoinState => ({ kind: "depeg", deviationBps, ddrTier: null, ddrMethodologyVersion: null });
    const universe = prepareYieldUniverse([
      makeYieldRanking({ id: "usdg-paxos", symbol: "USDG", pharosYieldScore: 90,
        provenance: makeYieldProvenance({ sourceKey: "linked-variant:steakusdg-steakhouse:onchain:steakusdg-steakhouse" }) }),
      makeYieldRanking({ id: "depegged", symbol: "DPG", pharosYieldScore: 85 }),
      makeYieldRanking({ id: "dews-alert", symbol: "DWS", pharosYieldScore: 80 }),
      makeYieldRanking({ id: "calm", symbol: "CLM", pharosYieldScore: 70 }),
    ], null, new Map<string, readonly CoinState[]>([
      ["steakusdg-steakhouse", [{ kind: "quarantined" }, depeg(-150), paused, { kind: "dews", band: "ALERT" }]],
      ["depegged", [depeg(-420)]],
      ["dews-alert", [{ kind: "dews", band: "ALERT" }]],
    ]));
    expect(visibleIds(buildYieldViewModel(universe, {}))).toEqual(["dews-alert", "calm"]);
    const all = buildYieldViewModel(universe, { risk: "any" }).visibleRows;
    expect(all.map((r) => r.id)).toEqual(["usdg-paxos", "depegged", "dews-alert", "calm"]);
    expect(all[0].coinStates).toEqual([{ kind: "quarantined" }, depeg(-150), paused].map((s) => ({ ...s, venue: "steakUSDG" })));
    expect(selectTopPysRows(all).map((r) => r.id)).toEqual(["dews-alert", "calm"]);
    expect([{ isError: false }, { isError: true }, { data: {}, isError: true }].map((peg) => describeYieldPickLiveState(peg, true)))
      .toEqual(["live state pending", "live peg state unavailable", null]);
    expect(describeYieldPickLiveState({ data: {}, isError: false }, false)).toBe("live state pending");
  });

  it("applies the opportunistic landing band only when the URL omits risk", () => {
    const bandRows = [
      makeYieldRanking({ id: "low-safety", symbol: "LOW", safetyScore: 40, warningSignals: [] }),
      makeYieldRanking({ id: "warned", symbol: "WRN", safetyScore: 90, warningSignals: ["yield-spike"] }),
    ];
    expect(visibleIds(viewOf(bandRows, {}))).toEqual([]);
    expect(visibleIds(viewOf(bandRows, { risk: "any" })).sort()).toEqual(["low-safety", "warned"]);
  });

  it("stacks explicit risk-budget params on top of the landing band", () => {
    const stacked = viewOfRows({ minSafety: "80" });
    expect(visibleIds(stacked)).toEqual(["usdc-circle"]);
    expect(stacked.normalizedParams.risk).toBeNull();
  });

  it("computes cohort percentile per row and suppresses small cohorts", () => {
    const cohortRows = Array.from({ length: 12 }, (_, i) =>
      makeYieldRanking({ id: `lend-${i}`, symbol: `LEND${i}`, yieldType: "lending-opportunity", safetyGrade: "A", pharosYieldScore: i * 5 }));
    const smallCohort = Array.from({ length: 3 }, (_, i) =>
      makeYieldRanking({ id: `vault-${i}`, symbol: `VLT${i}`, yieldType: "lending-vault", safetyGrade: "B", pharosYieldScore: i * 10 }));
    const model = viewOf([...cohortRows, ...smallCohort], {});
    const byId = (id: string) => model.visibleRows.find((r) => r.id === id);
    expect(byId("lend-11")?.cohortPercentile?.cohortSize).toBe(12);
    expect(byId("lend-11")?.cohortPercentile?.value).toBe(100);
    expect(byId("lend-0")?.cohortPercentile?.value).toBeLessThan(20);
    expect(byId("vault-2")?.cohortPercentile?.cohortSize).toBe(3);
    expect(byId("vault-2")?.cohortPercentile?.value).toBeNull();
  });

  it("excludes tokenized funds by default, exempts ungraded funds from the default Safety floor when included, and recovers them via suggestions", () => {
    const unrated = (overrides: Partial<YieldRanking>) => makeYieldRanking({
      yieldType: "nav-appreciation", safetyGrade: "NR", safetyScore: 40, pharosYieldScore: null,
      provenance: makeYieldProvenance({ usedDefaultSafety: true }), ...overrides,
    });
    const withFundRows = [
      ...rows,
      unrated({ id: "buidl-blackrock", symbol: "BUIDL", name: "BlackRock USD Institutional Digital Liquidity Fund", warningSignals: ["safety-unrated"] }),
      unrated({ id: "usyc-hashnote", symbol: "USYC", name: "Circle USYC", warningSignals: ["safety-unrated", "yield-spike"] }),
      unrated({ id: "unrated-stablecoin", symbol: "UNR", name: "Unrated Stablecoin", yieldType: "lending-vault", warningSignals: [] }),
    ];
    const universe = prepareYieldUniverse(withFundRows, null);

    const defaultLanding = buildYieldViewModel(universe, {});
    expect(visibleIds(defaultLanding)).not.toContain("buidl-blackrock");
    expect(visibleIds(defaultLanding)).not.toContain("unrated-stablecoin");
    expect(defaultLanding.totalRows).toBe(rows.length + 1);

    const includedLanding = buildYieldViewModel(universe, { includeFunds: "true" });
    const buidlRow = includedLanding.visibleRows.find((r) => r.id === "buidl-blackrock");
    expect(buidlRow).toBeDefined();
    expect(buidlRow?.isTokenizedFund).toBe(true);
    expect(buidlRow?.safetyGrade).toBe("NR");
    expect(visibleIds(includedLanding)).not.toContain("unrated-stablecoin");
    expect(visibleIds(includedLanding)).not.toContain("usyc-hashnote");
    expect(includedLanding.totalRows).toBe(withFundRows.length);
    expect(includedLanding.invalidParamKeys).toEqual([]);

    const searchedCleanFund = buildYieldViewModel(universe, { q: "BUIDL" });
    expect(searchedCleanFund.emptyState.isEmpty).toBe(true);
    expect(searchedCleanFund.emptyState.suggestions).toEqual(expect.arrayContaining([
      expect.objectContaining({ filterKey: "includeFunds", targetValue: "true", gain: 1 }),
    ]));

    const searchedWarnedFund = buildYieldViewModel(universe, { q: "USYC" });
    expect(searchedWarnedFund.emptyState.isEmpty).toBe(true);
    expect(searchedWarnedFund.emptyState.suggestions).toEqual(expect.arrayContaining([
      expect.objectContaining({ filterKey: "risk+includeFunds", targetValue: "any", gain: 1 }),
    ]));

    const invalid = buildYieldViewModel(universe, { includeFunds: "nope" });
    expect(invalid.filters.includeFunds).toBe("exclude");
    expect(invalid.invalidParamKeys).toEqual(["includeFunds"]);
  });

  it("registers a descriptor for every YieldViewModelFilters key (no drift)", () => {
    const defaultFilterKeys = Object.keys(viewOf([], {}).filters).sort();
    const registryKeys = YIELD_FILTER_AXIS_REGISTRY.map((a) => a.key as string).sort();
    expect(registryKeys).toEqual(defaultFilterKeys);
    expect(YIELD_FILTER_AXIS_REGISTRY.length).toBe(defaultFilterKeys.length);
    expect(new Set(registryKeys).size).toBe(registryKeys.length);
    expect(YIELD_FILTER_AXIS_REGISTRY.every((a) => typeof (a as { matches?: unknown }).matches === "function")).toBe(true);
  });

  it.each([
    { name: "landing band", params: {} },
    { name: "non-USD research filter", params: { peg: "non-usd" } },
    { name: "USD search with custom risk axes", params: {
      risk: "any", peg: "USD", q: "US", sourceConfidence: "deterministic",
      depth: "hide-thin", minSafety: "80", sourcePosture: "clean", warnings: "only",
    } },
  ] satisfies Array<{ name: string; params: YieldViewModelUrlParams }>)(
    "counts every risk-budget stop after replacing risk axes from $name",
    ({ params }) => {
      const universe = prepareYieldUniverse(rows, null);
      const before = buildYieldViewModel(universe, params);
      for (const stop of before.riskBudget.stops) {
        const target = { ...params } as YieldViewModelUrlParams;
        for (const key of RISK_BUDGET_FILTER_KEYS) delete target[key];
        if (stop.key === YIELD_LANDING_RISK_BUDGET) delete target.risk;
        else target.risk = riskBudgetUrlValue(stop.key);
        const after = buildYieldViewModel(universe, target);
        expect(stop.count, stop.key).toBe(after.visibleRows.length);
        expect(after.filters.peg).toBe(before.filters.peg);
        expect(after.filters.q).toBe(before.filters.q);
      }
      const allCount = before.riskBudget.stops.find((s) => s.key === "all")?.count;
      expect(allCount).toBe(params.peg === "non-usd" ? 1 : 2 + (params.peg ? 0 : 1));
    },
  );

  it("names the applied risk band instead of one of its axes", () => {
    const universe = prepareYieldUniverse(rows, null);
    const landing = buildYieldViewModel(universe, {});
    expect(landing.comparisonLabel).toBe("Opportunistic");
    expect(landing.visibleRows.every((r) => r.rankLabel.endsWith("in Opportunistic"))).toBe(true);
    expect(buildYieldViewModel(universe, { risk: "conservative" }).comparisonLabel).toBe("Conservative");
    expect(buildYieldViewModel(universe, { risk: "balanced" }).comparisonLabel).toBe("Balanced");
    expect(buildYieldViewModel(universe, { risk: "any", warnings: "hide" }).comparisonLabel).toBe("No-warning set");
  });

  it("round-trips explicit risk-band params instead of flagging them", () => {
    const opportunistic = viewOfRows({ risk: "opportunistic" });
    expect(opportunistic.invalidParamKeys).not.toContain("risk");
    expect(opportunistic.normalizedParams.risk).toBe("opportunistic");
    expect(opportunistic.filters).toMatchObject({ minSafety: 50, warnings: "hide" });

    const all = viewOfRows({ risk: "all" });
    expect(all.invalidParamKeys).not.toContain("risk");
    expect(all.normalizedParams.risk).toBe("any");
    expect(all.filters).toMatchObject({ minSafety: null, warnings: "all" });

    expect(viewOfRows({ risk: "any" }).invalidParamKeys).not.toContain("risk");
    const unknown = viewOfRows({ risk: "yolo" });
    expect(unknown.invalidParamKeys).toContain("risk");
    expect(unknown.normalizedParams.risk).toBeNull();
  });

  it("assigns viewRank from published order, not input array order", () => {
    const rankedRows = [
      makeYieldRanking({ id: "bronze", symbol: "BRZ", liveRank: 3, publishedRank: 3 }),
      makeYieldRanking({ id: "gold", symbol: "GLD", liveRank: 1, publishedRank: 2 }),
      makeYieldRanking({ id: "unranked", symbol: "UNR", liveRank: null, publishedRank: null, pharosYieldScore: 5 }),
      makeYieldRanking({ id: "silver", symbol: "SLV", liveRank: null, publishedRank: 2 }),
    ];
    expect(viewOf(rankedRows, { risk: "any" }).visibleRows.map((r) => [r.id, r.viewRank])).toEqual([
      ["gold", 1], ["silver", 2], ["bronze", 3], ["unranked", 4],
    ]);
  });

  it("consolidates same-source variants under parent", () => {
    const mk = ([id, u, apy30d, sourceKey, name = id]: [string, string, number, string, string?]) =>
      makeYieldRanking({ id, symbol: id, name, yieldType: "governance-set", yieldSourceUrl: `https://${u}`, apy30d, provenance: makeYieldProvenance({ sourceKey }) });
    const u = prepareYieldUniverse(([
      ["zchf-frankencoin", "a.frankencoin.com", 3.5, "dl"], ["svzchf-frankencoin", "frankencoin.com", 3.5, "x", "SavingsVault"],
      ["usds-sky", "sky.money/s", 30, "linked-variant:stusds-sky:x"], ["stusds-sky", "sky.money/s", 30, "x"], ["susds-sky", "sky.money", 4, "y"],
      ["rusd-reservoir", "reservoir.xyz", 6, "linked-variant:wsrusd-reservoir:x"], ["wsrusd-reservoir", "reservoir.xyz", 6, "x"], ["srusd-reservoir", "reservoir.xyz", 6, "dl"],
      ["eurcv-societe-generale-forge", "app.morpho.org", 3, "dl"], ["steakeurcv-steakhouse", "app.morpho.org/1", 3, "x"],
      ["usdc-circle", "app.morpho.org", 4, "dl"], ["steakusdc-steakhouse", "app.morpho.org/2", 4, "x"], ["bbqusdc-steakhouse", "app.morpho.org/3", 4, "y"],
      ["yusd-aegis", "aegis.im", 6.7, "dl"], ["syusd-aegis", "aegis.im", 4.4, "x"], ["witry-brix", "brix.money", 37, "x"],
    ] as [string, string, number, string, string?][]).map(mk), new Set(["stusds-sky"]), new Map([["svzchf-frankencoin", [{ kind: "quarantined" }]]]));
    const all = buildYieldViewModel(u, { risk: "any" });
    expect(visibleIds(all).sort()).toEqual(["bbqusdc-steakhouse", "eurcv-societe-generale-forge", "rusd-reservoir", "steakusdc-steakhouse", "susds-sky", "syusd-aegis", "usdc-circle", "usds-sky", "witry-brix", "yusd-aegis", "zchf-frankencoin"]);
    expect(["susds-sky", "usdc-circle"].map((id) => all.visibleRows.find((r) => r.id === id)?.sourceTvlBasis)).toEqual(["coin-supply", undefined]);
    expect(visibleIds(buildYieldViewModel(u, { risk: "any", watchlist: "only" }))).toEqual(["usds-sky"]);
    expect(all.options.currencyTabs.find((o) => o.value === "CHF")?.count).toBe(1);
    expect(visibleIds(buildYieldViewModel(u, { risk: "any", q: "SavingsVault" }))).toEqual(["zchf-frankencoin"]);
    expect(all.visibleRows.find((r) => r.id === "zchf-frankencoin")?.coinStates).toEqual([{ kind: "quarantined", venue: "svZCHF" }]);
  });
});

describe("missing-evidence warning descriptions", () => {
  it.each(["safety-unrated", "opportunity-evidence-missing"])(
    "does not assert an estimated PYS or historical fallback from %s alone",
    (signal) => {
      expect(formatYieldWarningSignalDescription(signal)).not.toMatch(/This estimated PYS|uses the conservative 40-point/);
      expect(formatYieldWarningSignalDescription(signal)).toMatch(/evidence|unavailable/);
    },
  );
});

describe("computePysBreakdown", () => {
  type B = ReturnType<typeof computePysBreakdown>;
  it.each([
    ["typical inputs", [10, 80, 0.9, 4] as const, (b: B) => {
      expect(b.riskPenalty).toBeCloseTo(1.05, 2);
      expect(b.adjustedRiskPenalty).toBeCloseTo(Math.pow(1.05, 1.75), 2);
      expect(b.benchmarkSpread).toBeCloseTo(6, 2);
      expect(b.benchmarkAdjustment).toBeCloseTo(1.5, 2);
      expect(b.effectiveYield).toBeCloseTo(11.5, 2);
      expect(b.yieldEfficiency).toBeCloseTo(11.5 / Math.pow(1.05, 1.75), 1);
      expect(b.sustainabilityMult).toBeCloseTo(0.9, 2);
    }],
    ["default safety 40 when null", [5, null, 0.8] as const, (b: B) => { expect(b.riskPenalty).toBeCloseTo(3.05, 2); }],
    ["risk penalty floor 0.5", [5, 100, 0.8] as const, (b: B) => { expect(b.riskPenalty).toBe(0.5); }],
    ["null stability", [5, 80, null] as const, (b: B) => { expect(b.sustainabilityMult).toBeNull(); }],
    ["low stability floor 0.3", [5, 80, 0.1] as const, (b: B) => { expect(b.sustainabilityMult).toBe(0.3); }],
    ["omits benchmark adjustment", [5, 80, 0.8] as const, (b: B) => {
      expect(b.benchmarkSpread).toBeNull();
      expect(b.benchmarkAdjustment).toBe(0);
      expect(b.effectiveYield).toBe(5);
    }],
    ["v8 source-risk penalty", [8, 80, 0.9, 4, 2] as const, (b: B) => {
      expect(b.sourceRiskPenalty).toBe(2);
      expect(b.rowUtility).toBeCloseTo(4.5, 6);
      expect(b.yieldEfficiency).toBeCloseTo(4.131723405832814, 6);
    }],
    ["USD_EFFR no re-base", [4.32, 80, 0.9, 4.32, null, 3.95, "USD"] as const, (b: B) => {
      expect(b.hurdleRebase).toBe(0);
      expect(b.effectiveYield).toBeCloseTo(4.32, 6);
    }],
  ] as Array<[string, Parameters<typeof computePysBreakdown>, (b: B) => void]>)("computes %s", (_name, args, assert) => {
    assert(computePysBreakdown(...args));
  });
});

describe("formatYieldRatioPercent", () => {
  it("scales a 0-1 ratio to a whole-number percent and fails unknowns closed", () => {
    expect(formatYieldRatioPercent(0.923)).toBe(92);
    expect(formatYieldRatioPercent(null)).toBe("unknown");
    expect(formatYieldRatioPercent(undefined)).toBe("unknown");
    expect(formatYieldRatioPercent(Number.NaN)).toBe("unknown");
  });
});

describe("resolveYieldScoreQualification", () => {
  it("falls back to NR/rated from score presence", () => {
    expect(resolveYieldScoreQualification({ pharosYieldScore: null })).toBe("NR");
    expect(resolveYieldScoreQualification({ pharosYieldScore: 50 })).toBe("rated");
    expect(resolveYieldScoreQualification({ pharosYieldScore: 50, provenance: { scoreQualification: "partial" } })).toBe("partial");
  });
});

describe("resolveYieldZone", () => {
  it("returns null only when no benchmark resolves at all or the row is unscored", () => {
    expect(resolveYieldZone(80, 5, null)).toBeNull();
    expect(resolveYieldZone(80, 5, undefined)).toBeNull();
    expect(resolveYieldZone(80, 5, Number.NaN)).toBeNull();
    expect(resolveYieldZone(null, 5, 4)).toBeNull();
  });

  it("maps safety and benchmark-relative yield onto the four zones", () => {
    expect(resolveYieldZone(80, 6, 4)).toBe("sweet-spot");
    expect(resolveYieldZone(80, 3, 4)).toBe("play-it-safe");
    expect(resolveYieldZone(40, 6, 4)).toBe("danger-zone");
    expect(resolveYieldZone(40, 3, 4)).toBe("why-bother");
    // Yield exactly at the benchmark is not "paid".
    expect(resolveYieldZone(80, 4, 4)).toBe("play-it-safe");
  });
});

describe("declutterScatterMarkers", () => {
  it("never moves a point", () => {
    const points = [{ id: "a", plotX: 66, plotY: 5.22, tvl: 10 }, { id: "b", plotX: 66, plotY: 5.22, tvl: 5 }, { id: "c", plotX: 66.1, plotY: 5.3, tvl: null }];
    const result = declutterScatterMarkers(points, [35, 90], [0, 12], 900, 300, false);
    expect(result.map((row) => row.marker)).toEqual(["dot", "dot", "logo"]);
    for (const point of points) {
      const out = result.find((r) => r.id === point.id)!;
      expect(out.cluster).toEqual(points);
      expect(out.plotX).toBe(point.plotX);
      expect(out.plotY).toBe(point.plotY);
    }
  });
});

describe("computeApyAxis", () => {
  it("clips rare extreme APY outliers so one point does not dominate the chart", () => {
    expect(computeApyAxis([0.4, 1.2, 2.5, 3.8, 4.4, 5.1, 5.7, 6.1, 6.8, 7.3, 8.5, 24.9], 3.7)).toEqual({
      domainMin: 0, domainMax: 11, clipThreshold: 11, clippedCount: 1, floorThreshold: null, floorClippedCount: 0,
    });
  });

  it("keeps a linear axis when the upper range is broadly occupied", () => {
    expect(computeApyAxis([1.1, 2.4, 3.2, 4.7, 5.9, 7.1, 8.4, 9.2, 10.3, 11.1, 12.4, 13.2], 3.7)).toEqual({
      domainMin: 0, domainMax: 15, clipThreshold: null, clippedCount: 0, floorThreshold: null, floorClippedCount: 0,
    });
  });

  it("pins a rare extreme losing tail to a disclosed floor rail", () => {
    const apys = [-48.2, -0.4, 0.8, 1.6, 2.5, 3.1, 3.8, 4.4, 5.1, 5.7, 6.2, 6.8, 7.3, 8.1];
    const axis = computeApyAxis(apys, 4.2);
    expect(axis).toMatchObject({ floorThreshold: -3, floorClippedCount: 1, domainMin: -3 });
    for (const apy of apys.slice(1)) expect(apy).toBeGreaterThanOrEqual(axis.domainMin);
  });

  it("keeps a broadly occupied losing tail linear", () => {
    expect(computeApyAxis([-9, -8.5, -7, -6, -4.2, 1, 2, 3, 4, 5, 6, 7], 4.2)).toMatchObject({
      floorThreshold: null, floorClippedCount: 0, domainMin: -10,
    });
  });

  it.each([
    { apys: [-5, -2, -0.1], min: -6 },
    { apys: [-1.9549203966, 0, 5], min: -3 },
    { apys: [-1_000, 2, 8], min: -1_080 },
    { apys: [], min: 0 },
  ])("keeps the complete lower tail on a continuous domain: $apys", ({ apys, min }) => {
    const axis = computeApyAxis(apys, 3.7);
    expect(axis.domainMin).toBe(min);
    expect(axis.domainMax).toBeGreaterThanOrEqual(8);
    expect(axis.clippedCount).toBe(0);
    expect(axis.floorClippedCount).toBe(0);
    for (const apy of apys) {
      expect(apy).toBeGreaterThanOrEqual(axis.domainMin);
      expect(apy).toBeLessThanOrEqual(axis.domainMax);
    }
  });
});

function row(id: string, pharosYieldScore: number | null, overrides: Partial<YieldRanking> = {}): YieldRanking {
  return makeYieldRanking({
    id, symbol: id.toUpperCase(), name: id, pharosYieldScore,
    currentApy: overrides.apy30d ?? pharosYieldScore ?? 1,
    apy7d: overrides.apy30d ?? pharosYieldScore ?? 1,
    apy30d: pharosYieldScore ?? 1, safetyScore: 75, ...overrides,
  });
}

function expectModel(model: YieldPeerRailModel | null): YieldPeerRailModel {
  expect(model).not.toBeNull();
  return model as YieldPeerRailModel;
}

describe("getYieldPeerSafetyBand", () => {
  it("maps null and finite safety scores into broad cohorts", () => {
    for (const [score, band] of [[null, "unknown"], [82, "80-plus"], [74, "70-79"], [64, "60-69"], [54, "50-59"], [44, "under-50"]] as const) {
      expect(getYieldPeerSafetyBand(score)).toBe(band);
    }
  });
});

describe("buildYieldPeerRailModel", () => {
  it("prefers same-peg neighbors and caps at three above and below", () => {
    const current = row("current", 70);
    const rankings = [row("eur-top", 99), row("usd-a", 95), row("usd-b", 90), row("usd-c", 80), current, row("usd-d", 60), row("usd-e", 50), row("usd-f", 40), row("usd-g", 30)];
    const model = expectModel(buildYieldPeerRailModel({
      rankings, currentId: current.id, currentRow: current,
      getPegForId: (id): PegCurrency => (id === "eur-top" ? "EUR" : "USD"),
    }));
    expect(model.cohortKind).toBe("same-peg");
    expect(model.selectionMode).toBe("neighbors");
    expect(model.items.map((item) => item.row.id)).toEqual(["usd-a", "usd-b", "usd-c", "usd-d", "usd-e", "usd-f"]);
    expect(model.items.map((item) => item.relation)).toEqual(["above", "above", "above", "below", "below", "below"]);
  });

  it("uses live rank before PYS when every peer has an official rank", () => {
    const current = row("current", 99, { liveRank: 3 });
    const model = expectModel(buildYieldPeerRailModel({
      rankings: [row("rank-1", 10, { liveRank: 1 }), row("rank-2", 20, { liveRank: 2 }), current, row("rank-4", 90, { liveRank: 4 })],
      currentId: current.id, currentRow: current, getPegForId: () => "USD",
    }));
    expect(model.selectionMode).toBe("neighbors");
    expect(model.items.map((item) => item.row.id)).toEqual(["rank-1", "rank-2", "rank-4"]);
    expect(model.items.map((item) => item.rank)).toEqual([1, 2, 4]);
  });
});

describe("Yield story callouts", () => {
  const vmRow = (id: string, overrides: Partial<YieldViewModelRow>) => ({
    id, symbol: id.toUpperCase(), name: id, apy30d: 0, safetyGrade: "B",
    yieldStability: null, sourceTvlUsd: null, warningSignals: [], ...overrides,
  }) as YieldViewModelRow;

  describe("buildYieldStoryCallouts", () => {
    it("selects top yield, stable A-grade yield, and largest tracked market deterministically", () => {
      const callouts = buildYieldStoryCallouts([
        vmRow("lusd", { apy30d: 7.2, safetyGrade: "A", yieldStability: 0.8, sourceTvlUsd: 5_000_000 }),
        vmRow("usdc", { apy30d: 4.2, safetyGrade: "A+", yieldStability: 0.95, sourceTvlUsd: 40_000_000 }),
        vmRow("usdt", { apy30d: 8.5, safetyGrade: "C", yieldStability: 0.7, sourceTvlUsd: 30_000_000 }),
      ]);
      expect(callouts?.topYield?.id).toBe("usdt");
      expect(callouts?.mostStable?.id).toBe("usdc");
      expect(callouts?.largestMarket?.id).toBe("usdc");
    });

    it("counts the rows the largest-market tile excludes for unmeasured TVL", () => {
      const callouts = buildYieldStoryCallouts([
        vmRow("usdc", { apy30d: 4.2, sourceTvlUsd: 40_000_000 }),
        vmRow("usde", { apy30d: 8.1, sourceTvlUsd: null }),
        vmRow("buidl", { apy30d: 4.9, sourceTvlUsd: 0 }),
        vmRow("tether", { apy30d: 3.3, sourceTvlUsd: 10_000_000 }),
      ]);
      expect(callouts?.largestMarket?.id).toBe("usdc");
      expect(callouts?.unmeasuredTvlCount).toBe(1);
    });

    it("returns null when filters hide every row", () => {
      expect(buildYieldStoryCallouts([])).toBeNull();
      expect(buildYieldStoryCallouts([vmRow("usd", { safetyGrade: "A+", yieldStability: null })])?.mostStable).toBeNull();
    });
  });
});

const ledger: YieldPublicDecisionLedger = {
  selectedReasonCode: "curated-over-discovered", previousBestSourceKey: "defillama-auto:legacy",
  sourceSwitch: true, apy30dDeltaFromPrevious: 1.8, rejectedCount: 1,
  alternatives: [{ sourceKey: "defillama-auto:compound-v3:usdc", yieldSource: "Compound V3 USDC", apy30dDelta: -0.51, rejectionReasonCode: "lower-confidence" }],
};

describe("buildYieldDecisionLedgerDisplay", () => {
  it.each([[1, "+1.00 pp"], [-1, "-1.00 pp"], [-0.001, "+0.00 pp"]] as const)(
    "formats absolute APY delta %s in normalized percentage points",
    (delta, label) => {
      expect(buildYieldDecisionLedgerDisplay({ ...ledger, apy30dDeltaFromPrevious: delta })?.sourceSwitchLabel)
        .toBe(`Source changed (${label} APY30d)`);
    },
  );

  it("returns null for missing ledgers instead of inventing copy", () => {
    expect(buildYieldDecisionLedgerDisplay(null)).toBeNull();
    expect(formatYieldDecisionReasonLine(undefined)).toBeNull();
  });
});

function toSummary(full: YieldRanking, extra: Record<string, unknown> = {}) {
  return YieldRankingSummarySchema.strip().parse({
    ...full, alternateSourceCount: 0, altSources: [], ...extra,
    provenance: YieldRankingSummaryProvenanceSchema.strip().parse(full.provenance),
  });
}

describe("deriveYieldRowPresentation", () => {
  it("explains Morpho selection in both projections", () => {
    const full = makeYieldRanking({
      yieldType: "lending-vault",
      provenance: makeYieldProvenance({ sourceKey: "protocol-api:morpho-net:ethereum:0x1" }),
      decisionLedger: { selectedReasonCode: "tier-preference", selectedReasonDetail: "morpho-net-preferred", rejectedCount: 0, sourceSwitch: false, alternatives: [] },
    });
    for (const r of [full, toSummary(full, { decisionReasonCode: "tier-preference" })]) {
      expect(getYieldDecisionReasonLine(r)).toBe("Morpho net APY preferred");
    }
  });

  it.each([
    { sourceRisk: { sourceRiskScore: 42, sourceRiskPenalty: null }, material: true },
    { sourceRisk: { sourceRiskScore: 10 }, material: true },
    { sourceRisk: { sourceRiskScore: 9 }, material: false },
    { sourceRisk: { sourceRiskScore: 99, sourceRiskPenalty: 1.05 }, material: false },
    { sourceRisk: { sourceRiskScore: 2, sourceRiskPenalty: 1.06 }, material: true },
  ])("agrees with source-risk summaries in full and compact rows: $sourceRisk", ({ sourceRisk, material }) => {
    const full = makeYieldRanking({ sourceRisk });
    for (const r of [full, toSummary(full)]) {
      expect(deriveYieldRowPresentation(r).sourceRiskMaterial).toBe(material);
      expect(formatYieldSourceRiskSummary(r.sourceRisk) !== null).toBe(material);
    }
  });

  it("labels a score using a delivery clock without inventing an observation age", () => {
    const r = makeYieldRanking({
      dataSource: "defillama", warningSignals: ["data-freshness-unknown"],
      provenance: makeYieldProvenance({ sourceObservedAt: null, sourceAgeSeconds: null, sourceFreshness: "unknown" }),
    });
    expect(deriveYieldRowPresentation(r).freshness).toMatchObject({ displayText: "Delivery only", ageContext: null });
  });

  it("displays the served observation age in detailed and compact rows", () => {
    const full = makeYieldRanking({
      provenance: makeYieldProvenance({ sourceObservedAt: null, sourceAgeSeconds: 15301, sourceFreshness: "stale" }),
      sourceRisk: { sourceRiskScore: 22, sourceRiskPenalty: 1.11, sourceDepthRatio: 0.008, rewardShare: 0.2, sourceAgeSeconds: 15301, observationCount30d: 720, sourceSwitchCount30d: 1 },
    });
    for (const r of [full, toSummary(full)]) expect(deriveYieldRowPresentation(r).freshness?.displayText).toContain("4h");
  });
});
