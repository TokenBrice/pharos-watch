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

const rows = [
  makeYieldRanking({
    id: "usdc-circle",
    symbol: "USDC",
    name: "USD Coin",
    yieldType: "lending-opportunity",
    warningSignals: [],
    safetyScore: 82,
    sourceTvlUsd: 5_000_000,
    sourceRisk: {
      sourceDepthRatio: 0.0005,
    },
    pharosYieldScore: 72,
    benchmarkKey: "USD",
    benchmarkLabel: "USD 3M T-Bill",
    benchmarkRate: 4.25,
    provenance: makeYieldProvenance({
      confidenceTier: "curated",
      sourceSwitch: true,
      benchmarkKey: "USD",
      benchmarkLabel: "USD 3M T-Bill",
      benchmarkRate: 4.25,
    }),
    altSources: [
      makeAltYieldSource({
        yieldSource: "Aave V3 USDC",
        dataSource: "defillama-auto",
      }),
    ],
  }),
  makeYieldRanking({
    id: "eurc-circle",
    symbol: "EURC",
    name: "EURC",
    yieldType: "lending-vault",
    warningSignals: ["yield-spike"],
    safetyScore: null,
    safetyGrade: null,
    sourceTvlUsd: null,
    pharosYieldScore: 66,
    benchmarkKey: "EUR",
    benchmarkLabel: "EUR 3M compounded ESTR",
    benchmarkRate: 2.5,
    provenance: makeYieldProvenance({
      confidenceTier: "deterministic",
      benchmarkKey: "EUR",
      benchmarkLabel: "EUR 3M compounded ESTR",
      benchmarkRate: 2.5,
    }),
  }),
  makeYieldRanking({
    id: "usdt-tether",
    symbol: "USDT",
    name: "Tether USD",
    yieldType: "lending-opportunity",
    warningSignals: ["low-source-tvl"],
    safetyScore: 65,
    sourceTvlUsd: 50_000_000,
    sourceRisk: {
      sourceDepthRatio: 0.005,
    },
    pharosYieldScore: 58,
    benchmarkKey: "USD",
    benchmarkLabel: "USD 3M T-Bill",
    benchmarkRate: 4.25,
    provenance: makeYieldProvenance({
      confidenceTier: "discovered",
      benchmarkKey: "USD",
      benchmarkLabel: "USD 3M T-Bill",
      benchmarkRate: 4.25,
    }),
  }),
];

const viewOfRows = (params: Parameters<typeof buildYieldViewModel>[1]) =>
  buildYieldViewModel(prepareYieldUniverse(rows, null), params);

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
      peg: "DOGE",
      yieldType: "rebasing",
      warnings: "bad",
      minSafety: "-1",
      minTvl: "tiny",
      sourceConfidence: "fallback",
      benchmark: "JPY",
      opportunity: "venue",
      sourcePosture: "reckless",
      attention: "urgent",
    });

    expect(model.filters).toMatchObject({
      peg: "all",
      yieldType: "all",
      warnings: "all",
      minSafety: null,
      minTvl: null,
      sourceConfidence: "all",
      benchmark: "all",
      opportunity: "all",
      sourcePosture: "all",
      attention: "all",
    });
    expect(model.invalidParamKeys).toEqual([
      "peg",
      "yieldType",
      "warnings",
      "minSafety",
      "minTvl",
      "sourceConfidence",
      "benchmark",
      "opportunity",
      "sourcePosture",
      "attention",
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
    const model = viewOfRows(filters);
    expect(model.visibleRows.map((row) => row.id).sort()).toEqual(expected);
  });

  it("composes multiple current-payload filters with AND semantics", () => {
    const model = viewOfRows({
      risk: "any",
      peg: "non-usd",
      yieldType: "lending-vault",
      q: "eur",
      warnings: "only",
      sourceConfidence: "deterministic",
      benchmark: "EUR",
      opportunity: "holder-yield",
    });

    expect(model.visibleRows.map((row) => row.id)).toEqual(["eurc-circle"]);
    expect(model.filters).toMatchObject({
      peg: "non-usd",
      yieldType: "lending-vault",
      q: "eur",
      warnings: "only",
      sourceConfidence: "deterministic",
      benchmark: "EUR",
      opportunity: "holder-yield",
    });
  });

  it("groups fixed-yield PT and structured-tranche rows with external opportunity rows", () => {
    const opportunityRows = [
      makeYieldRanking({ id: "native", symbol: "NATIVE", yieldType: "lending-vault" }),
      makeYieldRanking({ id: "lend", symbol: "LEND", yieldType: "lending-opportunity" }),
      makeYieldRanking({ id: "fixed", symbol: "FIXED", yieldType: "fixed-yield" }),
      makeYieldRanking({ id: "tranche", symbol: "TRANCHE", yieldType: "structured-tranche" }),
    ];
    const model = buildYieldViewModel(prepareYieldUniverse(opportunityRows, null), { risk: "any", opportunity: "lending-opportunity" });

    expect(model.visibleRows.map((row) => row.id).sort()).toEqual(["fixed", "lend", "tranche"]);
    expect(model.comparisonLabel).toBe("External opportunities");
    expect(model.visibleRows[0]?.rankLabel).toContain("External opportunities");
    expect(model.options.opportunity).toEqual([
      { value: "all", label: "All opportunities", count: 4 },
      { value: "holder-yield", label: "Holder yield", count: 1 },
      { value: "lending-opportunity", label: "External opportunities", count: 3 },
    ]);

    const trancheModel = buildYieldViewModel(prepareYieldUniverse(opportunityRows, null), { risk: "any", yieldType: "structured-tranche" });
    expect(trancheModel.filters.yieldType).toBe("structured-tranche");
    expect(trancheModel.visibleRows.map((row) => row.id)).toEqual(["tranche"]);
    expect(trancheModel.comparisonLabel).toBe("Structured Tranche");
    expect(trancheModel.options.yieldType).toContainEqual({
      value: "structured-tranche",
      label: "Structured Tranche",
      count: 1,
    });
  });

  it("keeps expanded benchmark registry values valid when matching rows exist", () => {
    const model = buildYieldViewModel(
      prepareYieldUniverse(
        [
          makeYieldRanking({
          id: "mxn-yield-row",
          symbol: "MXNY",
          name: "MXN Yield",
          benchmarkKey: "MXN",
          benchmarkLabel: "MXN short rate",
          benchmarkRate: 10.5,
          provenance: makeYieldProvenance({
            benchmarkKey: "MXN",
            benchmarkLabel: "MXN short rate",
            benchmarkRate: 10.5,
          }),
        }),
        ],
        null,
      ),
      { benchmark: "MXN" },
    );

    expect(model.filters.benchmark).toBe("MXN");
    expect(model.invalidParamKeys).not.toContain("benchmark");
    expect(model.visibleRows.map((row) => row.id)).toEqual(["mxn-yield-row"]);
    expect(model.options.benchmark).toContainEqual({ value: "MXN", label: "MXN", count: 1 });
  });

  it("excludes null safety and TVL only when minimum filters are set", () => {
    expect(viewOfRows({ risk: "any" }).visibleRows.map((row) => row.id)).toContain("eurc-circle");

    const safetyFiltered = viewOfRows({ risk: "any", minSafety: "70" });
    expect(safetyFiltered.visibleRows.map((row) => row.id)).toEqual(["usdc-circle"]);

    const tvlFiltered = viewOfRows({ risk: "any", minTvl: "10000000" });
    expect(tvlFiltered.visibleRows.map((row) => row.id)).toEqual(["usdt-tether"]);
  });

  it("filters source confidence by the selected source, not alternate sources", () => {
    const model = viewOfRows({ sourceConfidence: "curated" });

    expect(model.visibleRows.map((row) => row.id)).toEqual(["usdc-circle"]);
  });

  it("derives view-rank labels inside the filtered comparable set", () => {
    const model = viewOfRows({ risk: "any", peg: "non-usd" });

    expect(model.visibleRows).toHaveLength(1);
    expect(model.visibleRows[0]).toMatchObject({
      id: "eurc-circle",
      viewRank: 1,
      rankLabel: "#1 in Non-USD set",
    });
  });

  it("filters by URL-backed source depth lens", () => {
    expect(viewOfRows({ risk: "any", depth: "thin" }).visibleRows.map((row) => row.id)).toEqual(["usdc-circle"]);
    expect(viewOfRows({ risk: "any", depth: "moderate" }).visibleRows.map((row) => row.id)).toEqual(["usdt-tether"]);
    expect(viewOfRows({ risk: "any", depth: "hide-thin" }).visibleRows.map((row) => row.id)).toEqual([
      "eurc-circle",
      "usdt-tether",
    ]);

    expect(viewOfRows({ risk: "any" }).options.depth.find((option) => option.value === "hide-thin")).toEqual({
      value: "hide-thin",
      label: "Hide thin venues",
      count: 2,
    });
  });

  it("filters rows with changed sources from URL state", () => {
    expect(viewOfRows({ risk: "any", sourceChanged: "only" }).visibleRows.map((row) => row.id)).toEqual([
      "usdc-circle",
    ]);
    expect(viewOfRows({ risk: "any", sourceChanged: "none" }).visibleRows.map((row) => row.id)).toEqual([
      "eurc-circle",
      "usdt-tether",
    ]);
  });

  it("filters by source posture with watch as a clean-or-watch cap", () => {
    const postureRows = [
      makeYieldRanking({
        id: "clean-row",
        symbol: "CLN",
        sourceRisk: {
          sourceRiskPenalty: 1.05,
          sourceDepthRatio: 0.005,
          sourceAgeSeconds: 60,
          venueRiskTier: "low",
        },
        sourceTvlUsd: 10_000_000,
        warningSignals: [],
        provenance: makeYieldProvenance({ sourceSwitch: false }),
      }),
      makeYieldRanking({
        id: "watch-row",
        symbol: "WCH",
        sourceRisk: {
          sourceRiskPenalty: 1.15,
          sourceDepthRatio: 0.005,
          sourceAgeSeconds: 60,
          venueRiskTier: "medium",
        },
        sourceTvlUsd: 10_000_000,
        warningSignals: [],
        provenance: makeYieldProvenance({ sourceSwitch: false }),
      }),
      makeYieldRanking({
        id: "spec-row",
        symbol: "SPC",
        sourceRisk: {
          sourceRiskPenalty: 1.4,
          sourceDepthRatio: 0.0005,
          sourceAgeSeconds: 60,
          venueRiskTier: "unknown",
        },
        sourceTvlUsd: 10_000_000,
        warningSignals: [],
        provenance: makeYieldProvenance({ sourceSwitch: false }),
      }),
    ];

    const clean = buildYieldViewModel(prepareYieldUniverse(postureRows, null), { risk: "any", sourcePosture: "clean" });
    expect(clean.visibleRows.map((row) => row.id)).toEqual(["clean-row"]);
    expect(clean.comparisonLabel).toBe("Clean source posture");

    const watch = buildYieldViewModel(prepareYieldUniverse(postureRows, null), { risk: "any", sourcePosture: "watch" });
    expect(watch.visibleRows.map((row) => row.id)).toEqual(["clean-row", "watch-row"]);
    expect(watch.comparisonLabel).toBe("Clean/watch source posture");

    const watchOnly = buildYieldViewModel(prepareYieldUniverse(postureRows, null), { risk: "any", sourcePosture: "watch-only" });
    expect(watchOnly.visibleRows.map((row) => row.id)).toEqual(["watch-row"]);
    expect(watchOnly.comparisonLabel).toBe("Watch source posture");

    const speculative = buildYieldViewModel(prepareYieldUniverse(postureRows, null), { risk: "any", sourcePosture: "speculative" });
    expect(speculative.visibleRows.map((row) => row.id)).toEqual(["spec-row"]);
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
      makeYieldRanking({
        id: "rising-row",
        symbol: "RISE",
        name: "Rising",
        currentApy: 8,
        apy30d: 5,
        sourceRisk: { observationCount30d: 12 },
      }),
      makeYieldRanking({
        id: "flat-row",
        symbol: "FLAT",
        name: "Flat",
        currentApy: 5,
        apy30d: 5,
        sourceRisk: { observationCount30d: 12 },
      }),
      makeYieldRanking({
        id: "thin-history-row",
        symbol: "THIN",
        name: "Thin History",
        currentApy: 9,
        apy30d: 5,
        sourceRisk: { observationCount30d: 3 },
      }),
    ];

    const model = buildYieldViewModel(prepareYieldUniverse(trendingRows, null), { trending: "rising" });
    expect(model.visibleRows.map((row) => row.id)).toEqual(["rising-row"]);
  });

  it("filters rows by the aud-cad and other peg aggregates", () => {
    const audCadOtherRows = [
      makeYieldRanking({ id: "audd-novatti", symbol: "AUDD" }),
      makeYieldRanking({ id: "cadm-mento", symbol: "CADM" }),
      makeYieldRanking({ id: "zarp-zarp", symbol: "ZARP" }),
      makeYieldRanking({ id: "usdc-circle", symbol: "USDC" }),
    ];

    const audCadModel = buildYieldViewModel(prepareYieldUniverse(audCadOtherRows, null), { peg: "aud-cad" });
    expect(audCadModel.visibleRows.map((row) => row.id)).toEqual(["audd-novatti", "cadm-mento"]);
    expect(audCadModel.comparisonLabel).toBe("AUD/CAD set");

    const otherModel = buildYieldViewModel(prepareYieldUniverse(audCadOtherRows, null), { peg: "other" });
    expect(otherModel.visibleRows.map((row) => row.id)).toEqual(["zarp-zarp"]);
    expect(otherModel.comparisonLabel).toBe("Other currencies set");
  });

  it("accepts aud-cad and other peg URL params even when no peg-pill option matches", () => {
    const audCadRows = [
      makeYieldRanking({ id: "audd-novatti", symbol: "AUDD" }),
    ];

    const model = buildYieldViewModel(prepareYieldUniverse(audCadRows, null), { peg: "aud-cad" });
    expect(model.filters.peg).toBe("aud-cad");
    expect(model.invalidParamKeys).not.toContain("peg");
  });

  it("defaults to all when watchlistIds is not provided", () => {
    const model = viewOfRows({ risk: "any" });

    expect(model.filters.watchlist).toBe("all");
    expect(model.visibleRows.map((row) => row.id)).toEqual(["usdc-circle", "eurc-circle", "usdt-tether"]);
    expect(model.options.watchlist.find((option) => option.value === "only")?.count).toBe(0);
  });

  it("counts watchlist matches and filters to only watchlist rows", () => {
    const watchlistIds = new Set(["usdc-circle", "usdt-tether"]);

    const allModel = buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds), { risk: "any" });
    expect(allModel.options.watchlist.find((option) => option.value === "only")?.count).toBe(2);
    expect(allModel.visibleRows).toHaveLength(3);

    const onlyModel = buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds), { risk: "any", watchlist: "only" });
    expect(onlyModel.visibleRows.map((row) => row.id)).toEqual(["usdc-circle", "usdt-tether"]);
  });

  it("filters watched rows that need attention without forcing warnings/source-changed AND semantics", () => {
    const watchlistIds = new Set(["usdc-circle", "eurc-circle", "usdt-tether"]);

    const allModel = buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds), { risk: "any" });
    expect(allModel.options.attention.find((option) => option.value === "watchlist")?.count).toBe(3);

    const attentionModel = buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds), { risk: "any", attention: "watchlist" });
    expect(attentionModel.visibleRows.map((row) => row.id)).toEqual([
      "usdc-circle",
      "eurc-circle",
      "usdt-tether",
    ]);
    expect(attentionModel.comparisonLabel).toBe("Watched rows needing attention");

    const warningAndChangedOnly = buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds), {
      risk: "any",
      watchlist: "only",
      warnings: "only",
      sourceChanged: "only",
    });
    expect(warningAndChangedOnly.visibleRows.map((row) => row.id)).toEqual([]);
  });

  it("normalizes invalid watchlist URL params back to default", () => {
    const model = viewOfRows({ watchlist: "bogus" });

    expect(model.filters.watchlist).toBe("all");
    expect(model.invalidParamKeys).toContain("watchlist");
  });

  it("yields empty visible rows when watchlist=only and no ids are provided", () => {
    const model = viewOfRows({ watchlist: "only" });

    expect(model.visibleRows).toEqual([]);
  });

  it("matches each risk-budget stop's filter overrides to its matching key", () => {
    // Empty URL lands on the opportunistic band, risk=any is the neutral
    // band, and an explicit key stacked on the landing band matches no stop.
    const landing = viewOfRows({});
    expect(landing.riskBudget.matching).toBe("opportunistic");

    const any = viewOfRows({ risk: "any" });
    expect(any.riskBudget.matching).toBe("all");

    const conservative = viewOfRows({ risk: "conservative" });
    expect(conservative.riskBudget.matching).toBe("conservative");

    const balanced = viewOfRows({ risk: "balanced" });
    expect(balanced.riskBudget.matching).toBe("balanced");

    const stacked = viewOfRows({ minSafety: "80" });
    expect(stacked.riskBudget.matching).toBeNull();

    const stops = any.riskBudget.stops.map((stop) => stop.key);
    expect(stops).toEqual(["conservative", "balanced", "opportunistic", "all"]);
    expect(any.riskBudget.stops.every((stop) => stop.count >= 0)).toBe(true);
  });

  it("returns null matchingRiskBudget when filters don't match any stop", () => {
    const model = viewOfRows({ minSafety: "65" });
    expect(model.riskBudget.matching).toBeNull();
    expect(model.riskBudget.stops.every((stop) => stop.active === false)).toBe(true);
  });

  it("does not treat operational advisories as warnings for the warnings filter or watchlist attention", () => {
    const advisoryRows = [
      makeYieldRanking({ id: "advisory", symbol: "ADV", safetyScore: 90, warningSignals: ["aging", "data-stale", "benchmark-degraded"] }),
      makeYieldRanking({ id: "real", symbol: "REL", safetyScore: 90, warningSignals: ["aging", "yield-spike"] }),
    ];
    const only = buildYieldViewModel(prepareYieldUniverse(advisoryRows, null), { risk: "any", warnings: "only" });
    expect(only.visibleRows.map((row) => row.id)).toEqual(["real"]);
    const hidden = buildYieldViewModel(prepareYieldUniverse(advisoryRows, null), { risk: "any", warnings: "hide" });
    expect(hidden.visibleRows.map((row) => row.id)).toEqual(["advisory"]);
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

    expect(buildYieldViewModel(universe, {}).visibleRows.map((row) => row.id)).toEqual(["dews-alert", "calm"]);
    const all = buildYieldViewModel(universe, { risk: "any" }).visibleRows;
    expect(all.map((row) => row.id)).toEqual(["usdg-paxos", "depegged", "dews-alert", "calm"]);
    // The venue's states join under its symbol, except its DEWS band.
    expect(all[0].coinStates).toEqual([{ kind: "quarantined" }, depeg(-150), paused].map((state) => ({ ...state, venue: "steakUSDG" })));
    // A DEWS band alone does not disqualify.
    expect(selectTopPysRows(all).map((row) => row.id)).toEqual(["dews-alert", "calm"]);
    // Until the peg summary and day clock are read the pick stands, qualified.
    expect([{ isError: false }, { isError: true }, { data: {}, isError: true }].map((peg) => describeYieldPickLiveState(peg, true)))
      .toEqual(["live state pending", "live peg state unavailable", null]);
    expect(describeYieldPickLiveState({ data: {}, isError: false }, false)).toBe("live state pending");
  });

  it("applies the opportunistic landing band only when the URL omits risk", () => {
    const bandRows = [
      makeYieldRanking({ id: "low-safety", symbol: "LOW", safetyScore: 40, warningSignals: [] }),
      makeYieldRanking({ id: "warned", symbol: "WRN", safetyScore: 90, warningSignals: ["yield-spike"] }),
    ];

    const landing = buildYieldViewModel(prepareYieldUniverse(bandRows, null), {});
    expect(landing.visibleRows.map((row) => row.id)).toEqual([]);

    const neutral = buildYieldViewModel(prepareYieldUniverse(bandRows, null), { risk: "any" });
    expect(neutral.visibleRows.map((row) => row.id).sort()).toEqual(["low-safety", "warned"]);
  });

  it("stacks explicit risk-budget params on top of the landing band", () => {
    const stacked = viewOfRows({ minSafety: "80" });

    // The band fills only the keys the URL leaves unset (warnings=hide), so
    // warning and null-safety rows stay hidden alongside the explicit floor,
    // and the implicit landing band is not echoed back into the URL state.
    expect(stacked.visibleRows.map((row) => row.id)).toEqual(["usdc-circle"]);
    expect(stacked.normalizedParams.risk).toBeNull();
  });

  it("computes cohort percentile per row and suppresses small cohorts", () => {
    const cohortRows = Array.from({ length: 12 }, (_, i) =>
      makeYieldRanking({
        id: `lend-${i}`,
        symbol: `LEND${i}`,
        yieldType: "lending-opportunity",
        safetyGrade: "A",
        pharosYieldScore: i * 5,
      }),
    );
    // 3 rows in a "B" band — too small (<8) for a percentile.
    const smallCohort = Array.from({ length: 3 }, (_, i) =>
      makeYieldRanking({
        id: `vault-${i}`,
        symbol: `VLT${i}`,
        yieldType: "lending-vault",
        safetyGrade: "B",
        pharosYieldScore: i * 10,
      }),
    );

    const model = buildYieldViewModel(prepareYieldUniverse([...cohortRows, ...smallCohort], null), {});
    const top = model.visibleRows.find((row) => row.id === "lend-11");
    const bottom = model.visibleRows.find((row) => row.id === "lend-0");
    const smallCohortRow = model.visibleRows.find((row) => row.id === "vault-2");

    expect(top?.cohortPercentile?.cohortSize).toBe(12);
    expect(top?.cohortPercentile?.value).toBe(100);
    expect(bottom?.cohortPercentile?.value).toBeLessThan(20);

    expect(smallCohortRow?.cohortPercentile?.cohortSize).toBe(3);
    expect(smallCohortRow?.cohortPercentile?.value).toBeNull();
  });

  it("excludes tokenized funds by default, exempts ungraded funds from the default Safety floor when included, and recovers them via suggestions", () => {
    const withFundRows = [
      ...rows,
      makeYieldRanking({
        id: "buidl-blackrock",
        symbol: "BUIDL",
        name: "BlackRock USD Institutional Digital Liquidity Fund",
        yieldType: "nav-appreciation",
        warningSignals: ["safety-unrated"],
        safetyGrade: "NR",
        safetyScore: 40,
        pharosYieldScore: null,
        provenance: makeYieldProvenance({ usedDefaultSafety: true }),
      }),
      makeYieldRanking({
        id: "usyc-hashnote",
        symbol: "USYC",
        name: "Circle USYC",
        yieldType: "nav-appreciation",
        warningSignals: ["safety-unrated", "yield-spike"],
        safetyGrade: "NR",
        safetyScore: 40,
        pharosYieldScore: null,
        provenance: makeYieldProvenance({ usedDefaultSafety: true }),
      }),
      makeYieldRanking({
        id: "unrated-stablecoin",
        symbol: "UNR",
        name: "Unrated Stablecoin",
        yieldType: "lending-vault",
        warningSignals: [],
        safetyGrade: "NR",
        safetyScore: 40,
        pharosYieldScore: null,
        provenance: makeYieldProvenance({ usedDefaultSafety: true }),
      }),
    ];
    const universe = prepareYieldUniverse(withFundRows, null);

    // Default opportunistic landing band (minSafety=50, warnings=hide) excludes funds by default.
    const defaultLanding = buildYieldViewModel(universe, {});
    expect(defaultLanding.visibleRows.map((row) => row.id)).not.toContain("buidl-blackrock");
    expect(defaultLanding.visibleRows.map((row) => row.id)).not.toContain("unrated-stablecoin");
    expect(defaultLanding.totalRows).toBe(rows.length + 1);

    // Toggling includeFunds=true on the default landing band reveals ungraded funds without inventing a score,
    // keeps unrated stablecoins blocked by minSafety=50, and still hides funds with real investment warnings.
    const includedLanding = buildYieldViewModel(universe, { includeFunds: "true" });
    const buidlRow = includedLanding.visibleRows.find((row) => row.id === "buidl-blackrock");
    expect(buidlRow).toBeDefined();
    expect(buidlRow?.isTokenizedFund).toBe(true);
    expect(buidlRow?.safetyGrade).toBe("NR");
    expect(includedLanding.visibleRows.map((row) => row.id)).not.toContain("unrated-stablecoin");
    expect(includedLanding.visibleRows.map((row) => row.id)).not.toContain("usyc-hashnote");
    expect(includedLanding.totalRows).toBe(withFundRows.length);
    expect(includedLanding.invalidParamKeys).toEqual([]);

    // Searching a hidden clean ungraded fund under the default landing band suggests includeFunds=true.
    const searchedCleanFund = buildYieldViewModel(universe, { q: "BUIDL" });
    expect(searchedCleanFund.emptyState.isEmpty).toBe(true);
    expect(searchedCleanFund.emptyState.suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ filterKey: "includeFunds", targetValue: "true", gain: 1 }),
      ]),
    );

    // Searching a hidden fund with a real investment warning under the default landing band suggests lifting both.
    const searchedWarnedFund = buildYieldViewModel(universe, { q: "USYC" });
    expect(searchedWarnedFund.emptyState.isEmpty).toBe(true);
    expect(searchedWarnedFund.emptyState.suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ filterKey: "risk+includeFunds", targetValue: "any", gain: 1 }),
      ]),
    );

    const invalid = buildYieldViewModel(universe, { includeFunds: "nope" });
    expect(invalid.filters.includeFunds).toBe("exclude");
    expect(invalid.invalidParamKeys).toEqual(["includeFunds"]);
  });

  it("registers a descriptor for every YieldViewModelFilters key (no drift)", () => {
    // Guards the invariant that every filter key has a registry entry, or the
    // row predicates, active-summary chips, and empty-state suggestion ranker
    // can drift silently.
    const defaultFilterKeys = Object.keys(buildYieldViewModel(prepareYieldUniverse([], null), {}).filters).sort();
    const registryKeys = YIELD_FILTER_AXIS_REGISTRY.map((axis) => axis.key as string).sort();

    expect(registryKeys).toEqual(defaultFilterKeys);
    expect(YIELD_FILTER_AXIS_REGISTRY.length).toBe(defaultFilterKeys.length);
    expect(new Set(registryKeys).size).toBe(registryKeys.length);
    expect(
      YIELD_FILTER_AXIS_REGISTRY.every((axis) => typeof (axis as { matches?: unknown }).matches === "function"),
    ).toBe(true);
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
        // Mirror the URL replacement applied by the slider's click handler.
        const target = { ...params } as YieldViewModelUrlParams;
        for (const key of RISK_BUDGET_FILTER_KEYS) delete target[key];
        if (stop.key === YIELD_LANDING_RISK_BUDGET) delete target.risk;
        else target.risk = riskBudgetUrlValue(stop.key);
        const after = buildYieldViewModel(universe, target);
        expect(stop.count, stop.key).toBe(after.visibleRows.length);
        expect(after.filters.peg).toBe(before.filters.peg);
        expect(after.filters.q).toBe(before.filters.q);
      }
      const allCount = before.riskBudget.stops.find((stop) => stop.key === "all")?.count;
      expect(allCount).toBe(params.peg === "non-usd" ? 1 : 2 + (params.peg ? 0 : 1));
    },
  );

  it("names the applied risk band instead of one of its axes", () => {
    const universe = prepareYieldUniverse(rows, null);
    const landing = buildYieldViewModel(universe, {});
    expect(landing.comparisonLabel).toBe("Opportunistic");
    expect(landing.visibleRows.every((row) => row.rankLabel.endsWith("in Opportunistic"))).toBe(true);

    expect(buildYieldViewModel(universe, { risk: "conservative" }).comparisonLabel).toBe("Conservative");
    expect(buildYieldViewModel(universe, { risk: "balanced" }).comparisonLabel).toBe("Balanced");
    // A single axis without a band still names that axis.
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

    const any = viewOfRows({ risk: "any" });
    expect(any.invalidParamKeys).not.toContain("risk");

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
    const model = buildYieldViewModel(prepareYieldUniverse(rankedRows, null), { risk: "any" });

    expect(model.visibleRows.map((row) => [row.id, row.viewRank])).toEqual([
      ["gold", 1],
      ["silver", 2],
      ["bronze", 3],
      ["unranked", 4],
    ]);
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
  it("computes correct breakdown for typical inputs", () => {
    const {
      riskPenalty,
      adjustedRiskPenalty,
      benchmarkSpread,
      benchmarkAdjustment,
      effectiveYield,
      yieldEfficiency,
      sustainabilityMult,
    } = computePysBreakdown(10, 80, 0.9, 4);
    expect(riskPenalty).toBeCloseTo(1.05, 2);
    expect(adjustedRiskPenalty).toBeCloseTo(Math.pow(1.05, 1.75), 2);
    expect(benchmarkSpread).toBeCloseTo(6, 2);
    expect(benchmarkAdjustment).toBeCloseTo(1.5, 2);
    expect(effectiveYield).toBeCloseTo(11.5, 2);
    expect(yieldEfficiency).toBeCloseTo(11.5 / Math.pow(1.05, 1.75), 1);
    expect(sustainabilityMult).toBeCloseTo(0.9, 2);
  });

  it("uses default safety score of 40 when null", () => {
    const { riskPenalty } = computePysBreakdown(5, null, 0.8);
    expect(riskPenalty).toBeCloseTo((101 - 40) / 20, 2);
  });

  it("clamps risk penalty floor to 0.5", () => {
    const { riskPenalty } = computePysBreakdown(5, 100, 0.8);
    expect(riskPenalty).toBe(0.5);
  });

  it("keeps sustainability unavailable when stability is null", () => {
    const { sustainabilityMult } = computePysBreakdown(5, 80, null);
    expect(sustainabilityMult).toBeNull();
  });

  it("clamps sustainability floor to 0.3 when stability is very low", () => {
    const { sustainabilityMult } = computePysBreakdown(5, 80, 0.1);
    expect(sustainabilityMult).toBe(0.3);
  });

  it("omits benchmark adjustment when the row has no benchmark metadata", () => {
    const { benchmarkSpread, benchmarkAdjustment, effectiveYield } = computePysBreakdown(5, 80, 0.8);
    expect(benchmarkSpread).toBeNull();
    expect(benchmarkAdjustment).toBe(0);
    expect(effectiveYield).toBe(5);
  });

  it("includes v8 source-risk penalty in the displayed breakdown", () => {
    const breakdown = computePysBreakdown(8, 80, 0.9, 4, 2);
    expect(breakdown.sourceRiskPenalty).toBe(2);
    expect(breakdown.rowUtility).toBeCloseTo(4.5, 6);
    expect(breakdown.yieldEfficiency).toBeCloseTo(4.131723405832814, 6);
  });
});

describe("computePysBreakdown benchmarkCurrency (USD_EFFR re-base)", () => {
  it("takes no re-base on a USD-benchmarked row (USD_EFFR key)", () => {
    // EFFR row: benchmarkRate and the USD reference are both USD rates, so
    // the spread between them must not be credited as excess yield.
    const { hurdleRebase, effectiveYield } = computePysBreakdown(4.32, 80, 0.9, 4.32, null, 3.95, "USD");
    expect(hurdleRebase).toBe(0);
    expect(effectiveYield).toBeCloseTo(4.32, 6);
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
    expect(
      resolveYieldScoreQualification({ pharosYieldScore: 50, provenance: { scoreQualification: "partial" } }),
    ).toBe("partial");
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
  const xDomain: [number, number] = [35, 90];
  const yDomain: [number, number] = [0, 12];
  const w = 900;
  const h = 300;

  it("never moves a point", () => {
    const points = [
      { id: "a", plotX: 66, plotY: 5.22, tvl: 10 },
      { id: "b", plotX: 66, plotY: 5.22, tvl: 5 },
      { id: "c", plotX: 66.1, plotY: 5.3, tvl: null },
    ];
    const result = declutterScatterMarkers(points, xDomain, yDomain, w, h, false);
    for (const point of points) {
      const out = result.find((r) => r.id === point.id)!;
      expect(out.plotX).toBe(point.plotX);
      expect(out.plotY).toBe(point.plotY);
    }
  });

});

describe("computeApyAxis", () => {
  it("clips rare extreme APY outliers so one point does not dominate the chart", () => {
    expect(computeApyAxis([0.4, 1.2, 2.5, 3.8, 4.4, 5.1, 5.7, 6.1, 6.8, 7.3, 8.5, 24.9], 3.7)).toEqual({
      domainMin: 0,
      domainMax: 11,
      clipThreshold: 11,
      clippedCount: 1,
      floorThreshold: null,
      floorClippedCount: 0,
    });
  });

  it("keeps a linear axis when the upper range is broadly occupied", () => {
    expect(computeApyAxis([1.1, 2.4, 3.2, 4.7, 5.9, 7.1, 8.4, 9.2, 10.3, 11.1, 12.4, 13.2], 3.7)).toEqual({
      domainMin: 0,
      domainMax: 15,
      clipThreshold: null,
      clippedCount: 0,
      floorThreshold: null,
      floorClippedCount: 0,
    });
  });

  it("pins a rare extreme losing tail to a disclosed floor rail", () => {
    const apys = [-48.2, -0.4, 0.8, 1.6, 2.5, 3.1, 3.8, 4.4, 5.1, 5.7, 6.2, 6.8, 7.3, 8.1];
    const axis = computeApyAxis(apys, 4.2);
    expect(axis.floorThreshold).toBe(-3);
    expect(axis.floorClippedCount).toBe(1);
    expect(axis.domainMin).toBe(-3);
    for (const apy of apys.slice(1)) expect(apy).toBeGreaterThanOrEqual(axis.domainMin);
  });

  it("keeps a broadly occupied losing tail linear", () => {
    const axis = computeApyAxis([-9, -8.5, -7, -6, -4.2, 1, 2, 3, 4, 5, 6, 7], 4.2);
    expect(axis.floorThreshold).toBeNull();
    expect(axis.floorClippedCount).toBe(0);
    expect(axis.domainMin).toBe(-10);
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
    id,
    symbol: id.toUpperCase(),
    name: id,
    pharosYieldScore,
    currentApy: overrides.apy30d ?? pharosYieldScore ?? 1,
    apy7d: overrides.apy30d ?? pharosYieldScore ?? 1,
    apy30d: pharosYieldScore ?? 1,
    safetyScore: 75,
    ...overrides,
  });
}

function pegLookup(pegs: Record<string, PegCurrency>) {
  return (id: string): PegCurrency | null => pegs[id] ?? null;
}

function expectModel(model: YieldPeerRailModel | null): YieldPeerRailModel {
  expect(model).not.toBeNull();
  return model as YieldPeerRailModel;
}

describe("getYieldPeerSafetyBand", () => {
  it("maps null and finite safety scores into broad cohorts", () => {
    expect(getYieldPeerSafetyBand(null)).toBe("unknown");
    expect(getYieldPeerSafetyBand(82)).toBe("80-plus");
    expect(getYieldPeerSafetyBand(74)).toBe("70-79");
    expect(getYieldPeerSafetyBand(64)).toBe("60-69");
    expect(getYieldPeerSafetyBand(54)).toBe("50-59");
    expect(getYieldPeerSafetyBand(44)).toBe("under-50");
  });
});

describe("buildYieldPeerRailModel", () => {
  it("prefers same-peg neighbors and caps at three above and below", () => {
    const current = row("current", 70);
    const rankings = [
      row("eur-top", 99),
      row("usd-a", 95),
      row("usd-b", 90),
      row("usd-c", 80),
      current,
      row("usd-d", 60),
      row("usd-e", 50),
      row("usd-f", 40),
      row("usd-g", 30),
    ];
    const model = expectModel(
      buildYieldPeerRailModel({
        rankings,
        currentId: current.id,
        currentRow: current,
        getPegForId: pegLookup({
          current: "USD",
          "usd-a": "USD",
          "usd-b": "USD",
          "usd-c": "USD",
          "usd-d": "USD",
          "usd-e": "USD",
          "usd-f": "USD",
          "usd-g": "USD",
          "eur-top": "EUR",
        }),
      }),
    );

    expect(model.cohortKind).toBe("same-peg");
    expect(model.selectionMode).toBe("neighbors");
    expect(model.items.map((item) => item.row.id)).toEqual(["usd-a", "usd-b", "usd-c", "usd-d", "usd-e", "usd-f"]);
    expect(model.items.map((item) => item.relation)).toEqual(["above", "above", "above", "below", "below", "below"]);
  });

  it("uses live rank before PYS when every peer has an official rank", () => {
    const current = row("current", 99, { liveRank: 3 });
    const model = expectModel(
      buildYieldPeerRailModel({
        rankings: [
          row("rank-1", 10, { liveRank: 1 }),
          row("rank-2", 20, { liveRank: 2 }),
          current,
          row("rank-4", 90, { liveRank: 4 }),
        ],
        currentId: current.id,
        currentRow: current,
        getPegForId: pegLookup({
          current: "USD",
          "rank-1": "USD",
          "rank-2": "USD",
          "rank-4": "USD",
        }),
      }),
    );

    expect(model.selectionMode).toBe("neighbors");
    expect(model.items.map((item) => item.row.id)).toEqual(["rank-1", "rank-2", "rank-4"]);
    expect(model.items.map((item) => item.rank)).toEqual([1, 2, 4]);
  });
});

describe("Yield story callouts", () => {
  function row(id: string, overrides: Partial<YieldViewModelRow>): YieldViewModelRow {
    return {
      id, symbol: id.toUpperCase(), name: id, apy30d: 0, safetyGrade: "B",
      yieldStability: null, sourceTvlUsd: null, warningSignals: [], ...overrides,
    } as YieldViewModelRow;
  }

  describe("buildYieldStoryCallouts", () => {
    it("selects top yield, stable A-grade yield, and largest tracked market deterministically", () => {
      const callouts = buildYieldStoryCallouts([
        row("lusd", { apy30d: 7.2, safetyGrade: "A", yieldStability: 0.8, sourceTvlUsd: 5_000_000 }),
        row("usdc", { apy30d: 4.2, safetyGrade: "A+", yieldStability: 0.95, sourceTvlUsd: 40_000_000 }),
        row("usdt", { apy30d: 8.5, safetyGrade: "C", yieldStability: 0.7, sourceTvlUsd: 30_000_000 }),
      ]);

      expect(callouts?.topYield?.id).toBe("usdt");
      expect(callouts?.mostStable?.id).toBe("usdc");
      expect(callouts?.largestMarket?.id).toBe("usdc");
    });

    it("counts the rows the largest-market tile excludes for unmeasured TVL", () => {
      const callouts = buildYieldStoryCallouts([
        row("usdc", { apy30d: 4.2, sourceTvlUsd: 40_000_000 }),
        row("usde", { apy30d: 8.1, sourceTvlUsd: null }),
        row("buidl", { apy30d: 4.9, sourceTvlUsd: 0 }),
        row("tether", { apy30d: 3.3, sourceTvlUsd: 10_000_000 }),
      ]);

      // A native giant with no TVL figure can never win the tile; the count
      // footnotes that exclusion instead of presenting the tile as absolute fact.
      expect(callouts?.largestMarket?.id).toBe("usdc");
      expect(callouts?.unmeasuredTvlCount).toBe(2);
    });

    it("returns null when filters hide every row", () => {
      expect(buildYieldStoryCallouts([])).toBeNull();
    });
  });
});

const ledger: YieldPublicDecisionLedger = {
  selectedReasonCode: "curated-over-discovered",
  previousBestSourceKey: "defillama-auto:legacy",
  sourceSwitch: true,
  apy30dDeltaFromPrevious: 1.8,
  rejectedCount: 1,
  alternatives: [
    {
      sourceKey: "defillama-auto:compound-v3:usdc",
      yieldSource: "Compound V3 USDC",
      apy30dDelta: -0.51,
      rejectionReasonCode: "lower-confidence",
    },
  ],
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

describe("deriveYieldRowPresentation", () => {
  it("explains Morpho selection in both projections", () => {
    const full = makeYieldRanking({
      yieldType: "lending-vault",
      provenance: makeYieldProvenance({ sourceKey: "protocol-api:morpho-net:ethereum:0x1" }),
      decisionLedger: { selectedReasonCode: "tier-preference", selectedReasonDetail: "morpho-net-preferred",
        rejectedCount: 0, sourceSwitch: false, alternatives: [] },
    });
    const summary = YieldRankingSummarySchema.strip().parse({
      ...full, alternateSourceCount: 0, altSources: [], decisionReasonCode: "tier-preference",
      provenance: YieldRankingSummaryProvenanceSchema.strip().parse(full.provenance),
    });
    for (const row of [full, summary]) expect(getYieldDecisionReasonLine(row)).toBe("Morpho net APY preferred");
  });

  it.each([
    { sourceRisk: { sourceRiskScore: 42, sourceRiskPenalty: null }, material: true },
    { sourceRisk: { sourceRiskScore: 10 }, material: true },
    { sourceRisk: { sourceRiskScore: 9 }, material: false },
    { sourceRisk: { sourceRiskScore: 99, sourceRiskPenalty: 1.05 }, material: false },
    { sourceRisk: { sourceRiskScore: 2, sourceRiskPenalty: 1.06 }, material: true },
  ])("agrees with source-risk summaries in full and compact rows: $sourceRisk", ({ sourceRisk, material }) => {
    const full = makeYieldRanking({ sourceRisk });
    const summary = YieldRankingSummarySchema.strip().parse({
      ...full, alternateSourceCount: 0, altSources: [],
      provenance: YieldRankingSummaryProvenanceSchema.strip().parse(full.provenance),
    });
    for (const row of [full, summary]) {
      expect(deriveYieldRowPresentation(row).sourceRiskMaterial).toBe(material);
      expect(formatYieldSourceRiskSummary(row.sourceRisk) !== null).toBe(material);
    }
  });

  it("labels a score using a delivery clock without inventing an observation age", () => {
    const row = makeYieldRanking({ dataSource: "defillama", warningSignals: ["data-freshness-unknown"], provenance: makeYieldProvenance({
      sourceObservedAt: null, sourceAgeSeconds: null, sourceFreshness: "unknown",
    }) });
    expect(deriveYieldRowPresentation(row).freshness).toMatchObject({ displayText: "Delivery only", ageContext: null });
  });

  it("displays the served observation age in detailed and compact rows", () => {
    // The observation was 900 seconds old at publication; serving it 14,401
    // seconds later advances its age to 15,301 seconds in either payload.
    const full = makeYieldRanking({
      provenance: makeYieldProvenance({ sourceObservedAt: null, sourceAgeSeconds: 15301, sourceFreshness: "stale" }),
      sourceRisk: {
        sourceRiskScore: 22, sourceRiskPenalty: 1.11, sourceDepthRatio: 0.008,
        rewardShare: 0.2, sourceAgeSeconds: 15301,
        observationCount30d: 720, sourceSwitchCount30d: 1,
      },
    });
    const summary = YieldRankingSummarySchema.strip().parse({
      ...full,
      alternateSourceCount: 0,
      altSources: [],
      provenance: YieldRankingSummaryProvenanceSchema.strip().parse(full.provenance),
    });

    for (const row of [full, summary]) {
      expect(deriveYieldRowPresentation(row).freshness?.displayText).toContain("4h");
    }
  });
});
