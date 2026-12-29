import { DAY_MS } from "@shared/lib/time-constants";
import { RETIRED_NATIVE_YIELD_POOLS } from "@shared/lib/yield-history-identity-transitions";
import { describe, expect, it } from "vitest";
import {
  classifyYieldSourcePosture,
  classifyYieldSourceDepth,
  formatYieldSourceRiskSummary,
  formatYieldSourceRiskCompact,
  formatYieldSourcePosture,
  formatYieldSourcePostureCountSummary,
  getYieldSourceDepthDisplay,
  getYieldSourceRiskDrivers,
  isNativeYieldSource,
  isYieldSourcePostureScoringWindowOnly,
  isYieldSourceRiskMaterial,
  projectYieldSourceDisplayDrivers,
} from "@/lib/yield-source-risk";
import {
  classifyYieldSourceAgeContext,
  getYieldSourceFreshnessDisplay,
} from "@/lib/yield-source-presentation";
import {
  buildSourceRiskGoldenFixture,
  SOURCE_RISK_GOLDEN_UI_DRIVER_LABELS,
  mergeSourceRiskGoldenFixtures,
} from "@shared/test-utils/yield-source-risk-golden-fixtures";
import { buildYieldSourceBoardModel, inferLaneConfidenceTier } from "@/lib/yield-source-board-model";
import { makeAltYieldSource, makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import type { YieldRanking, AltYieldSource } from "@shared/types/yield";
import { YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT } from "@shared/types/yield-summary";
import { buildYieldSourceExplorerModel } from "@/lib/yield-source-explorer-model";
import {
  SOURCE_SWITCH_DELTA_THRESHOLD_PP,
  classifyApyChange,
} from "@/lib/yield-change-attribution";
import type { YieldHistoryPoint } from "@shared/types/yield-evidence-schemas";

type PostureInput = Parameters<typeof classifyYieldSourcePosture>[0];
const BASE_RISK = { sourceRiskPenalty: 1, sourceDepthRatio: 0.005, sourceAgeSeconds: 60, venueRiskTier: "low" as const };
const posture = (risk: Partial<NonNullable<PostureInput["sourceRisk"]>> = {}, extra: Omit<PostureInput, "sourceRisk"> = {}) =>
  classifyYieldSourcePosture({ sourceTvlUsd: 10_000_000, ...extra, sourceRisk: { ...BASE_RISK, ...risk } });
const ZERO_CONF = { deterministic: 0, curated: 0, discovered: 0, fallback: 0 };
const ZERO_DEPTH = { deep: 0, moderate: 0, thin: 0, unknown: 0 };
const ZERO_POSTURE = { clean: 0, watch: 0, speculative: 0 };

describe("yield source risk UI helpers", () => {
  it("classifies source posture from source-risk, warnings, and provenance evidence", () => {
    expect(posture({ sourceRiskPenalty: 1.05 })).toBe("clean");
    expect(posture({ sourceRiskPenalty: 1.15, venueRiskTier: "unknown" })).toBe("watch");
    expect(posture({ venueRiskTier: "high" })).toBe("speculative");
    expect(posture({ venueRiskTier: "unknown" }, { sourceChanged: true })).toBe("watch");
  });

  it("uses source warning signals as posture drivers without treating unknown venue tier as high risk", () => {
    expect(posture({ venueRiskTier: "unknown" }, { warningSignals: [] })).toBe("watch");
    expect(posture({ venueRiskTier: "unknown" }, { warningSignals: ["reward-heavy"] })).toBe("speculative");
    expect(getYieldSourceRiskDrivers({ sourceRisk: { venueRiskTier: "unknown" }, warningSignals: ["data-stale"] }).map((d) => d.key)).toEqual(["stale-source"]);
  });

  it("does not treat a native source's unmeasured depth as evidence debt", () => {
    const unmeasured = { sourceRisk: { ...BASE_RISK, sourceDepthRatio: null }, sourceTvlUsd: null };
    const native = { yieldType: "lending-vault" as const, sourceRole: "canonical-holder" as const };
    // Callers that omit the yield identity keep the legacy evidence-debt read.
    expect(classifyYieldSourcePosture(unmeasured)).toBe("watch");
    expect(classifyYieldSourcePosture({ ...unmeasured, ...native })).toBe("clean");
    // An external opportunity's unknown depth stays real evidence debt.
    expect(classifyYieldSourcePosture({ ...unmeasured, yieldType: "lending-opportunity", sourceRole: "external-opportunity" })).toBe("watch");
    // A native row with measured TVL but no supply-relative ratio is still unmeasured.
    expect(classifyYieldSourcePosture({ ...unmeasured, sourceTvlUsd: 10_000_000, ...native })).toBe("watch");
    // Measured native depth is classified on the measurement, not the yield type.
    expect(posture({ sourceDepthRatio: 0.02 }, native)).toBe("clean");
  });

  it("formats material source-risk summaries for compact row cells", () => {
    expect(formatYieldSourceRiskSummary({ sourceRiskScore: 42, sourceRiskPenalty: 1.32 })).toBe("Source risk 42/100 | 1.32x");
    expect(formatYieldSourceRiskSummary({ sourceRiskScore: 2, sourceRiskPenalty: 1.01 })).toBeNull();
  });

  it.each([
    { sourceRisk: null, material: false },
    { sourceRisk: { sourceRiskScore: 9, sourceRiskPenalty: null }, material: false },
    { sourceRisk: { sourceRiskScore: 10, sourceRiskPenalty: null }, material: true },
    { sourceRisk: { sourceRiskScore: 42 }, material: true },
    { sourceRisk: { sourceRiskScore: 99, sourceRiskPenalty: 1.05 }, material: false },
    { sourceRisk: { sourceRiskScore: 2, sourceRiskPenalty: 1.06 }, material: true },
    { sourceRisk: { sourceRiskScore: 42, sourceRiskPenalty: Number.NaN }, material: true },
    { sourceRisk: { sourceRiskScore: Number.NaN }, material: false },
  ])("shares penalty-first materiality with summary visibility: $sourceRisk", ({ sourceRisk, material }) => {
    expect(isYieldSourceRiskMaterial(sourceRisk)).toBe(material);
    expect(formatYieldSourceRiskSummary(sourceRisk) !== null).toBe(material);
  });

  it("does not substitute a neutral scoring multiplier for unobserved display evidence", () => {
    expect(formatYieldSourceRiskSummary({ sourceRiskScore: 42, sourceRiskPenalty: null })).toBe("Source risk 42/100 | n/a");
    expect(formatYieldSourceRiskCompact(null)).toBe("n/a | n/a");
    expect(formatYieldSourceRiskCompact({ sourceRiskPenalty: 1 })).toBe("n/a | 1.00x");
  });

  it("keeps missing source-risk evidence neutral", () => {
    expect(getYieldSourceRiskDrivers({ sourceRisk: null })).toEqual([]);
    expect(getYieldSourceRiskDrivers({ sourceRisk: buildSourceRiskGoldenFixture("missing-safety") })).toEqual([]);
  });

  it("describes a count-only source switch by its trailing-30-day window", () => {
    const [countOnly] = getYieldSourceRiskDrivers({ sourceRisk: { sourceSwitchCount30d: 1 } });
    expect(countOnly).toMatchObject({ key: "source-changed", description: "Selected source changed within the last 30 days." });
    const [latest] = getYieldSourceRiskDrivers({ sourceRisk: { sourceSwitchCount30d: 2 }, sourceChanged: true });
    expect(latest).toMatchObject({ key: "source-changed", description: "Selected source changed versus the prior published snapshot." });
  });

  it("classifies source depth only when TVL and supply-relative depth are present", () => {
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.02 }, sourceTvlUsd: 10_000_000 })).toBe("deep");
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.005 }, sourceTvlUsd: 10_000_000 })).toBe("moderate");
    expect(classifyYieldSourceDepth({ sourceRisk: buildSourceRiskGoldenFixture("low-source-depth"), sourceTvlUsd: 10_000_000 })).toBe("thin");
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.02 }, sourceTvlUsd: null })).toBe("unknown");
    expect(classifyYieldSourceDepth({ sourceRisk: null, sourceTvlUsd: 10_000_000 })).toBe("unknown");
  });
});

describe("getYieldSourceDepthDisplay", () => {
  it.each([
    ["native row with no venue TVL as not applicable", { depthLens: "unknown" as const, yieldType: "lending-vault" as const, sourceRole: "canonical-holder" as const, sourceTvlUsd: null }, { lens: "native-unmeasured", phrase: "Native · depth n/a", label: "Native", isNativeUnmeasured: true }],
    ["external opportunity with no venue TVL as unknown", { depthLens: "unknown" as const, yieldType: "lending-opportunity" as const, sourceRole: "external-opportunity" as const, sourceTvlUsd: null }, { lens: "unknown", phrase: "Unknown depth", isNativeUnmeasured: false }],
    ["measured depth verbatim, native or not", { depthLens: "deep" as const, yieldType: "lending-vault" as const, sourceRole: "canonical-holder" as const, sourceTvlUsd: 10_000_000 }, { lens: "deep", phrase: "Deep depth", isNativeUnmeasured: false }],
    ["native row with measured TVL but missing ratio as unknown", { depthLens: "unknown" as const, yieldType: "lending-vault" as const, sourceRole: "canonical-holder" as const, sourceTvlUsd: 10_000_000 }, { lens: "unknown", isNativeUnmeasured: false }],
  ])("reads %s", (_name, input, expected) => {
    expect(getYieldSourceDepthDisplay(input)).toMatchObject(expected);
  });

  it.each([
    [undefined, "rebase", true], [undefined, "fixed-yield", false],
    ["audit-alternate", "lending-opportunity", false], ["audit-alternate", "lending-vault", true],
    ["degraded-canonical", "lending-opportunity", true], ["fallback-proxy", "structured-tranche", true],
  ] as const)("reads role %s with type %s as native: %s", (role, yieldType, native) => {
    expect(isNativeYieldSource(role, yieldType)).toBe(native);
  });
});

describe("classifyYieldSourceAgeContext", () => {
  it.each([
    ["null", null, null],
    ["undefined", undefined, null],
    ["NaN", Number.NaN, null],
    ["0s", 0, { band: "within-6h", relativeText: "0s ago" }],
    ["6h boundary", 6 * 3600, { band: "within-6h", relativeText: "6h ago" }],
    ["12h boundary", 12 * 3600, { band: "within-12h", relativeText: "12h ago" }],
    ["24h boundary", 24 * 3600, { band: "within-24h", relativeText: "1d ago" }],
    ["31d clamped", 31 * 24 * 3600, { band: "over-24h", relativeText: ">30d ago" }],
  ] as const)("classifies %s", (_label, ageSeconds, expected) => {
    const result = classifyYieldSourceAgeContext(ageSeconds);
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject(expected);
  });
});

describe("getYieldSourceFreshnessDisplay", () => {
  const assessedAt = 1_800_000_000;
  const HOUR = 60 * 60;
  // Core `sync-yield-data` sources publish every 2h; the public gate is 12x.
  const core = { dataSource: "defillama", sourceKey: "defillama:pool" };
  const publicBoundarySec = 12 * 2 * HOUR;

  it("labels a scoring-stale 2h observation neutrally below the public gate", () => {
    const result = getYieldSourceFreshnessDisplay({ ...core, sourceAgeSeconds: 2 * HOUR, clock: { assessedAt } });
    expect(result).toMatchObject({ status: "fresh", displayText: "Observed 2h ago", ageContext: { band: "within-6h" } });
    expect(result?.textClassName).not.toContain("state-warn");
    expect(result?.tooltipText).toBe("Source observed 2h ago; age context: observed within 6 hours.");
  });

  it("warns only past 12x the producer cadence (exact boundary inclusive, +1ms stale)", () => {
    const at = (offsetMs: number) => getYieldSourceFreshnessDisplay({
      ...core, sourceAgeSeconds: 0, clock: { assessedAt, nowMs: (assessedAt + publicBoundarySec) * 1000 + offsetMs },
    });
    expect(at(0)?.status).toBe("fresh");
    expect(at(1)).toMatchObject({ status: "stale", displayText: "Stale · 1d ago" });
    expect(at(1)?.textClassName).toContain("state-warn");
  });

  it("prefers the original observation clock and uses each source's own cadence", () => {
    // A daily price-derived source is still neutral at 5 days.
    expect(getYieldSourceFreshnessDisplay({
      dataSource: "price-derived", sourceKey: "price-derived:x",
      sourceObservedAt: assessedAt - 5 * 24 * HOUR, sourceAgeSeconds: 0, clock: { assessedAt },
    })?.displayText).toBe("Observed 5d ago");
  });

  it.each([
    ["missing", { sourceAgeSeconds: null }],
    ["invalid", { sourceAgeSeconds: Number.NaN }],
    ["negative", { sourceAgeSeconds: -5 }],
    ["future", { sourceObservedAt: assessedAt + 60 }],
    ["zero observation clock", { sourceObservedAt: 0 }],
    ["missing identity", { dataSource: null, sourceAgeSeconds: 60 }],
  ])("keeps a %s clock neutral unavailable", (_label, input) => {
    const result = getYieldSourceFreshnessDisplay({ ...core, ...input, clock: { assessedAt } });
    expect(result).toMatchObject({ status: "unknown", displayText: "Unknown", ageContext: null });
    expect(result?.tooltipText).toBe("Source observation age is unavailable.");
  });

  it("treats a zero age as a valid observation", () => {
    expect(getYieldSourceFreshnessDisplay({ ...core, sourceAgeSeconds: 0, clock: { assessedAt } })?.status).toBe("fresh");
  });

  it("projects stale-source drivers and qualifies scoring-only speculative posture", () => {
    const params = { sourceRisk: { sourceDepthRatio: 0.02, venueRiskTier: "low" as const }, sourceTvlUsd: 10_000_000, sourceFreshness: "stale" as const };
    const drivers = getYieldSourceRiskDrivers(params);
    expect(drivers.map((d) => d.key)).toEqual(["stale-source"]);
    expect(projectYieldSourceDisplayDrivers(drivers, false)).toEqual([]);
    expect(projectYieldSourceDisplayDrivers([], true).map((d) => d.key)).toEqual(["stale-source"]);
    const postureResult = classifyYieldSourcePosture(params);
    expect(postureResult).toBe("speculative");
    expect(isYieldSourcePostureScoringWindowOnly(params, postureResult, false)).toBe(true);
    expect(isYieldSourcePostureScoringWindowOnly(params, postureResult, true)).toBe(false);
    expect(formatYieldSourcePosture(postureResult, true)).toBe("Speculative (scoring window)");
    // An independently justified speculative posture keeps its plain label.
    const thin = { ...params, sourceRisk: { sourceDepthRatio: 0.0001, venueRiskTier: "low" as const } };
    expect(isYieldSourcePostureScoringWindowOnly(thin, classifyYieldSourcePosture(thin), false)).toBe(false);
    expect(formatYieldSourcePostureCountSummary(3, 2)).toBe("Speculative: 3 sources, 2 due only to the scoring window.");
  });

  it("uses the authoritative status for stale-source risk drivers", () => {
    expect(getYieldSourceRiskDrivers({ sourceRisk: { sourceAgeSeconds: 4 * HOUR }, sourceFreshness: "stale" }).map((d) => d.key)).toContain("stale-source");
    expect(getYieldSourceRiskDrivers({ sourceRisk: { sourceAgeSeconds: 30 * HOUR }, sourceFreshness: "fresh" }).map((d) => d.key)).not.toContain("stale-source");
  });
});

function projectRows(rankings: YieldRanking[]) {
  return projectYieldRankingsSummary({ rankings, riskFreeRate: 4, scalingFactor: 8, medianApy: null, updatedAt: 1_800_000_000 });
}

describe("buildYieldSourceBoardModel", () => {
  it("preserves detailed source lanes and anomaly evidence through the summary projection", () => {
    const rankings = [makeYieldRanking({
      dataSource: "onchain",
      provenance: makeYieldProvenance({ anomalies: ["low-source-tvl"] }),
      altSources: [makeAltYieldSource({ dataSource: "defillama", apy30d: 7 })],
    })];
    const summary = projectRows(rankings);
    const detailModel = buildYieldSourceBoardModel(rankings);
    const summaryModel = buildYieldSourceBoardModel(summary.rankings);
    expect(summaryModel.groups).toEqual(detailModel.groups);
    expect(summaryModel.anomalyDetails).toEqual(detailModel.anomalyDetails);
    expect(summaryModel.anomalyCount).toBe(1);
    expect(summaryModel.anomalyUnavailableCount).toBe(0);
    expect(summaryModel.compositionMissingSourceCount).toBe(0);
  });

  it("keeps complete totals independent of bounded alternate lane detail", () => {
    const rankings = [makeYieldRanking({
      altSources: Array.from({ length: YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT + 2 }, (_, i) => makeAltYieldSource({ sourceKey: `alt-${i}` })),
    })];
    const summary = projectRows(rankings);
    const model = buildYieldSourceBoardModel(summary.rankings);
    expect(model.representedSourceCount).toBe(1 + rankings[0].altSources.length);
    expect(model.compositionMissingSourceCount).toBe(2);
    expect(model.groups.reduce((sum, lane) => sum + lane.representedSourceCount, 0)).toBe(1 + YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT);
    const legacy = { ...summary.rankings[0], provenance: null, altSources: undefined };
    expect(buildYieldSourceBoardModel([legacy])).toMatchObject({
      representedSourceCount: model.representedSourceCount,
      compositionMissingSourceCount: rankings[0].altSources.length,
      anomalyUnavailableCount: 1,
    });
  });

  it.each([undefined, 0])("preserves alternate APY metadata eligibility without aggregating APY: %s", (apy30d) => {
    const summary = projectRows([makeYieldRanking({ altSources: [makeAltYieldSource()] })]);
    const row = summary.rankings[0];
    const model = buildYieldSourceBoardModel([{ ...row, altSources: row.altSources?.map((s) => ({ ...s, apy30d })) }]);
    expect(model.alternateCount).toBe(1);
    expect(model.representedSourceCount).toBe(2);
    expect(model.compositionMissingSourceCount).toBe(apy30d === undefined ? 1 : 0);
    expect(model.groups.reduce((sum, lane) => sum + lane.representedSourceCount, 0)).toBe(apy30d === undefined ? 1 : 2);
  });

  it("summarizes selected rows, alternate rows, confidence, switches, anomalies, and lanes", () => {
    const rankings = [
      makeYieldRanking({
        id: "usdc-circle", apy30d: 5, warningSignals: ["low-source-tvl"],
        sourceRisk: { sourceRiskPenalty: 1.4, sourceRiskScore: 27, sourceDepthRatio: 0.0005, sourceAgeSeconds: 60, venueRiskTier: "unknown" },
        provenance: makeYieldProvenance({ sourceKey: "compound-usdc", confidenceTier: "curated", sourceSwitch: true, anomalies: ["low-source-tvl"] }),
        altSources: [
          makeAltYieldSource({ sourceKey: "aave-usdc", yieldSource: "Aave V3 USDC", yieldType: "lending-opportunity", dataSource: "defillama-auto", apy30d: 4 }),
          makeAltYieldSource({ sourceKey: "sky-usdc", yieldSource: "Sky Savings", yieldType: "lending-vault", dataSource: "defillama", apy30d: 6 }),
        ],
      }),
      makeYieldRanking({
        id: "eurc-circle", symbol: "EURC", name: "EURC", apy30d: 8, yieldSource: "Morpho EURC", dataSource: "protocol-api", sourceTvlUsd: 20_000_000,
        sourceRisk: { sourceRiskPenalty: 1.05, sourceRiskScore: 3, sourceDepthRatio: 0.005, sourceAgeSeconds: 60, venueRiskTier: "low" },
        benchmarkKey: "EUR", benchmarkLabel: "EUR 3M compounded ESTR", benchmarkCurrency: "EUR",
        provenance: makeYieldProvenance({ sourceKey: "morpho-eurc", confidenceTier: "deterministic", benchmarkKey: "EUR", benchmarkLabel: "EUR 3M compounded ESTR", benchmarkCurrency: "EUR" }),
      }),
    ];
    const model = buildYieldSourceBoardModel(rankings);
    expect(model.selectedCount).toBe(2);
    expect(model.alternateCount).toBe(2);
    expect(model.representedSourceCount).toBe(4);
    expect(model.selectedConfidenceCounts).toEqual({ ...ZERO_CONF, deterministic: 1, curated: 1 });
    expect(model.selectedConfidenceUnknownCount).toBe(0);
    expect(model.depthCounts).toEqual({ ...ZERO_DEPTH, moderate: 1, thin: 1 });
    expect(model.postureCounts).toEqual({ ...ZERO_POSTURE, clean: 1, speculative: 1 });
    expect(model.topSourceRiskDrivers).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "source-changed", count: 1 }),
      expect.objectContaining({ key: "thin-source-depth", count: 1 }),
    ]));
    expect(model.sourceSwitchCount).toBe(1);
    expect(model.anomalyCount).toBe(1);
    expect(model.groups[0]).toEqual(expect.objectContaining({
      key: "lending-opportunity:protocol-api", dataSourceLabel: "Protocol API", yieldTypeLabel: "Lending Opp.",
      laneConfidenceTier: "curated", selectedCount: 2, alternateCount: 0, representedSourceCount: 2,
    }));
    expect(model.groups.find((g) => g.key === "lending-opportunity:defillama-auto")).toEqual(
      expect.objectContaining({ laneConfidenceTier: "discovered", selectedCount: 0, alternateCount: 1, representedSourceCount: 1 }),
    );
    expect(model.groups.find((g) => g.key === "lending-vault:defillama")).toEqual(
      expect.objectContaining({ laneConfidenceTier: "curated", selectedCount: 0, alternateCount: 1, representedSourceCount: 1 }),
    );
  });

  it("does not assign confidence tiers to alternate source rows", () => {
    const model = buildYieldSourceBoardModel([makeYieldRanking({
      provenance: null,
      altSources: [makeAltYieldSource({ dataSource: "defillama-auto", yieldType: "lending-opportunity", apy30d: 7 })],
    })]);
    expect(model.selectedCount).toBe(1);
    expect(model.alternateCount).toBe(1);
    expect(model.selectedConfidenceCounts).toEqual(ZERO_CONF);
    expect(model.selectedConfidenceUnknownCount).toBe(1);
  });

  it("infers lane confidence tier from known dataSource values and returns null for unknown", () => {
    for (const [src, tier] of [
      ["onchain", "deterministic"], ["rate-derived", "deterministic"], ["defillama", "curated"],
      ["protocol-api", "curated"], ["defillama-auto", "discovered"], ["price-derived", "fallback"], ["mystery-feed", null],
    ] as const) expect(inferLaneConfidenceTier(src)).toBe(tier);
  });

  it("keeps each ecosystem's concentration evidence on its own chip", () => {
    const conc = (id: string, symbol: string, ecosystem: string, note: string) => makeYieldRanking({
      id, symbol, sourceRisk: { dependencyConcentration: { ecosystem, severity: "high", note, reviewedAt: "2026-10-01" } },
    });
    const model = buildYieldSourceBoardModel([
      conc("gtusdc-gauntlet", "GTUSDC", "Morpho (Gauntlet)", "The vault depends on Gauntlet's Morpho market, about $23M deposits."),
      conc("steakusdt-steakhouse", "STEAKUSDT", "Morpho (Steakhouse)", "The vault depends on Steakhouse's Morpho market, about $67M deposits."),
    ]);
    const chips = model.topSourceRiskDrivers.filter((d) => d.key === "concentrated-dependency");
    expect(chips.map((c) => c.label)).toEqual(["Morpho (Gauntlet) concentration", "Morpho (Steakhouse) concentration"]);
    expect(chips.map((c) => c.count)).toEqual([1, 1]);
    expect(chips.map((c) => c.description)).toEqual([
      "The vault depends on Gauntlet's Morpho market, about $23M deposits.",
      "The vault depends on Steakhouse's Morpho market, about $67M deposits.",
    ]);
  });

  it("returns empty summaries for an empty ranking set", () => {
    expect(buildYieldSourceBoardModel([])).toMatchObject({
      selectedCount: 0, alternateCount: 0, representedSourceCount: 0,
      selectedConfidenceCounts: ZERO_CONF, selectedConfidenceUnknownCount: 0,
      depthCounts: ZERO_DEPTH, postureCounts: ZERO_POSTURE,
      topSourceRiskDrivers: [], sourceSwitchCount: 0, anomalyCount: 0, groups: [],
    });
  });
});

function ranking(overrides: Partial<YieldRanking> = {}): YieldRanking {
  return makeYieldRanking({
    currentApy: 0.052, apy7d: 0.051, apy30d: 0.05, yieldSource: "Aave", yieldSourceUrl: null,
    yieldType: "lending-vault", dataSource: "defillama", sourceTvlUsd: 10_000_000,
    pharosYieldScore: 42, safetyScore: 90, yieldToRisk: 1, excessYield: 0.01,
    benchmarkRate: 0.04, benchmarkLabel: "T-bill", benchmarkSelectionMode: "native", benchmarkIsFallback: false,
    apyVariance30d: 0.001, apyMin30d: 0.04, apyMax30d: 0.06,
    provenance: makeYieldProvenance({
      sourceKey: "aave-usdc", sourceObservedAt: 1_700_000_000, sourceAgeSeconds: 60,
      selectionReason: "Higher confidence than retained alternates.", benchmarkRecordDate: null,
    }),
    ...overrides,
  });
}

function altSource(overrides: Partial<AltYieldSource> & Pick<AltYieldSource, "sourceKey">): AltYieldSource {
  return makeAltYieldSource({
    yieldSource: "Alt", yieldSourceUrl: null, yieldType: "lending-vault",
    currentApy: 0.04, apy30d: 0.039, sourceTvlUsd: 10_000_000, dataSource: "defillama", sourceRisk: null,
    ...overrides,
  });
}

describe("buildYieldSourceExplorerModel", () => {
  it("returns selected source, retained alternates, risk labels, and switch metadata", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      sourceRisk: mergeSourceRiskGoldenFixtures([
        "reward-heavy", "low-source-depth", "stale-source-age", "bootstrap-observation-count", "source-switch-churn",
      ], { sourceRiskPenalty: 2.5 }),
      provenance: makeYieldProvenance({
        sourceKey: "aave-usdc", sourceObservedAt: 1_700_000_000, sourceAgeSeconds: 60, sourceFreshness: "stale",
        confidenceTier: "curated", selectionReason: "Higher confidence than retained alternates.",
        sourceSwitch: true, previousBestSourceKey: "compound-usdc", benchmarkRecordDate: null,
      }),
      altSources: [altSource({
        sourceKey: "compound-usdc", yieldSource: "Compound", yieldSourceUrl: "https://example.com/compound",
        currentApy: 0.07, apy30d: 0.069, sourceTvlUsd: 20_000_000,
      })],
    }));
    expect(model.selectedSource).toMatchObject({ sourceKey: "aave-usdc", apy30d: 0.05 });
    expect(model.retainedAlternates.map((s) => s.sourceKey)).toEqual(["compound-usdc"]);
    expect(model.sourceRiskDrivers.map((d) => d.label)).toEqual(SOURCE_RISK_GOLDEN_UI_DRIVER_LABELS);
    expect(model.sourceSwitch).toMatchObject({ changed: true, previousSourceKey: "compound-usdc", previousSourceDisplayLabel: "Compound" });
  });

  it("keeps duplicate labels identifiable and missing URLs safe", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      yieldSourceUrl: undefined,
      altSources: [altSource({ sourceKey: "aave-usdt", yieldSource: "Aave", currentApy: 0.041, apy30d: 0.04, sourceTvlUsd: 5_000_000 })],
    }));
    expect(model.selectedSource.displayLabel).toBe("Aave (aave-usdc)");
    expect(model.retainedAlternates[0]?.displayLabel).toBe("Aave (aave-usdt)");
    expect(model.selectedSource.url).toBeNull();
    expect(model.historySources.map((s) => s.yieldSource)).toEqual(["Aave (aave-usdc)", "Aave (aave-usdt)"]);
  });

  it("does not present an unretained source key as a human-readable previous venue", () => {
    const missingKey = "75ff7280-not-retained";
    const model = buildYieldSourceExplorerModel(ranking({
      provenance: makeYieldProvenance({ sourceSwitch: true, previousBestSourceKey: missingKey }),
      altSources: [],
    }));
    expect(model.sourceSwitch.previousSourceKey).toBe(missingKey);
    expect(model.sourceSwitch.previousSourceDisplayLabel).not.toContain(missingKey);
    expect(model.sourceSwitch.previousSourceDisplayLabel).toMatch(/not retained/i);
  });
});

describe("buildYieldSourceExplorerModel — published rejection reasons", () => {
  it.each([undefined, "unspecified"] as const)("keeps %s reasons unavailable even with stale reward-heavy evidence", (code) => {
    const model = buildYieldSourceExplorerModel(ranking({
      altSources: [altSource({ sourceKey: "alt", rejectionReasonCode: code, confidenceTier: "discovered", sourceRisk: { sourceAgeSeconds: 999999, rewardShare: 0.9 } })],
    }));
    expect(model.retainedAlternates[0]?.rejectionHint).toBeNull();
  });

  it("renders the published confidence tier on alternates even when lane inference disagrees (B33)", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      dataSource: "protocol-api", sourceRisk: null,
      provenance: makeYieldProvenance({
        sourceKey: "primary-source", sourceObservedAt: 1_700_000_000, sourceAgeSeconds: 60,
        confidenceTier: "curated", selectionReason: "Higher confidence than retained alternates.", benchmarkRecordDate: null,
      }),
      altSources: [altSource({
        sourceKey: "onchain-alt", dataSource: "onchain", confidenceTier: "discovered",
        rejectionReasonCode: "lower-confidence", sourceRisk: { sourceDepthRatio: 0.05, sourceAgeSeconds: 60, rewardShare: 0 },
      })],
    }));
    // Fails pre-fix (B33): the tier was fabricated from dataSource.
    expect(model.retainedAlternates[0]?.confidenceTier).toBe("discovered");
    expect(model.retainedAlternates[0]?.rejectionHint?.code).toBe("lower-confidence");
  });
});

const NOW_MS = Date.parse("2026-05-19T12:00:00Z");
const point = (daysAgo: number, apy: number, overrides: Partial<YieldHistoryPoint> = {}): YieldHistoryPoint => ({
  date: NOW_MS - daysAgo * DAY_MS, apy, apyBase: null, apyReward: null, exchangeRate: null,
  sourceTvlUsd: null, warningSignals: [], sourceKey: "same-source", ...overrides,
});
const hourlyPoint = (day: number, hour: number, apy: number): YieldHistoryPoint =>
  point(0, apy, { date: Date.UTC(2026, 4, day, hour) });
type ClassifyInput = Parameters<typeof classifyApyChange>[0];
const classify = (history: YieldHistoryPoint[], extra: Omit<ClassifyInput, "history" | "nowMs"> = {}) =>
  classifyApyChange({ history, nowMs: NOW_MS, ...extra });
const switchLedger = (apy30dDeltaFromPrevious: number | null, extra: Omit<NonNullable<ClassifyInput["decisionLedger"]>, "sourceSwitch" | "apy30dDeltaFromPrevious"> = {}) =>
  ({ sourceSwitch: true, apy30dDeltaFromPrevious, ...extra });

describe("classifyApyChange", () => {
  it.each([
    ["returns insufficient-data when history is empty", [], {}, { attribution: "insufficient-data", confidence: "low", largestDelta: null }, /not enough data/i],
    ["distinguishes adequate quiet history from missing history", [point(5, 5.0), point(4, 5.05), point(3, 5.0), point(2, 4.97), point(1, 5.01)], {}, { attribution: "insufficient-data" }, /no material APY change/i],
    ["does not turn a six-day observation gap into a high-confidence organic daily move", [point(7, 4), point(1, 7)], { yieldStability: 0.9 }, { attribution: "insufficient-data", confidence: "low", largestDelta: null }, null],
    ["attributes organic drift when the largest move exceeds the organic threshold", [point(10, 5.0), point(3, 5.1), point(2, 6.5), point(1, 6.55)], { yieldStability: 0.8 }, { attribution: "organic", confidence: "high" }, /organic.*80%|80%.*organic/i],
    ["uses lower organic confidence when stability is weak", [point(3, 5.0), point(2, 7.0), point(1, 7.05)], { yieldStability: 0.3 }, { attribution: "organic", confidence: "low" }, null],
  ] as const)("%s", (_name, history, extra, expected, headlineRe) => {
    const result = classify([...history], extra);
    expect(result).toMatchObject(expected);
    if (_name.includes("quiet")) expect(result.largestDelta).not.toBeNull();
    if (headlineRe) expect(result.headline).toMatch(headlineRe);
  });

  it("does not infer mixed drivers from unknown endpoint identities", () => {
    const result = classify([point(2, 4, { sourceKey: null }), point(1, 7, { sourceKey: null })]);
    expect(result).toMatchObject({ attribution: "insufficient-data", confidence: "low" });
    expect(result.sourceSwitchDetail).toBeUndefined();
    expect(result.largestDelta?.value).toBe(3);
  });

  it.each([
    ["resamples hourly history to daily closes", [hourlyPoint(17, 10, 5.0), hourlyPoint(17, 14, 8.0), hourlyPoint(17, 22, 5.0), hourlyPoint(18, 10, 7.5), hourlyPoint(18, 14, 3.5), hourlyPoint(18, 22, 5.05)], 0.05, "insufficient-data"],
    ["collapses same-day hourly points into one daily close", [hourlyPoint(17, 9, 4.0), hourlyPoint(18, 10, 5.0), hourlyPoint(18, 23, 5.5)], 1.5, null],
    ["treats history points outside the 30d window as ineligible", [point(40, 1.0), point(39, 9.0), point(5, 5.0), point(4, 5.5)], 0.5, null],
  ] as const)("%s", (_name, history, expectedDelta, expectedAttr) => {
    const result = classify([...history]);
    if (expectedAttr) expect(result.attribution).toBe(expectedAttr);
    expect(result.largestDelta?.value).toBeCloseTo(expectedDelta);
  });

  it.each([
    ["exact next day", [hourlyPoint(17, 22, 4), hourlyPoint(18, 22, 7)], 3],
    ["adjacent UTC buckets with timestamp jitter", [hourlyPoint(17, 23, 4), hourlyPoint(18, 1, 7)], 3],
    ["same-day timestamp jitter", [hourlyPoint(18, 21, 4), hourlyPoint(18, 23, 7)], null],
  ] as const)("requires adjacent UTC closes: %s", (_name, history, delta) => {
    const result = classify([...history], { yieldStability: 0.9 });
    expect(result.largestDelta?.value ?? null).toBe(delta);
    expect(result.attribution).toBe(delta === null ? "insufficient-data" : "organic");
  });

  it("retains independently dated ledger switch evidence when no adjacent daily pair exists", () => {
    const result = classify([point(7, 4), point(1, 7)], {
      decisionLedger: switchLedger(2, { previousBestSourceKey: "old", switchedAtMs: NOW_MS - DAY_MS }),
    });
    expect(result).toMatchObject({ attribution: "source-switch", confidence: "high", largestDelta: null });
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(2);
    expect(result.headline).toBe("Source switched from old (+2.0pp impact).");
  });

  it("attributes a real switch observed in history with high confidence (no ledger timestamp)", () => {
    const result = classify([
      point(6, 4.0, { sourceKey: "aave-v3", yieldSource: "Aave" }),
      point(5, 6.1, { sourceKey: "nimbus", yieldSource: "Nimbus", sourceSwitch: true }),
      point(4, 6.0, { sourceKey: "nimbus", yieldSource: "Nimbus" }),
      point(1, 6.05, { sourceKey: "nimbus", yieldSource: "Nimbus" }),
    ], { decisionLedger: switchLedger(1.8, { previousBestSourceKey: "aave-v3", previousSourceLabel: "Aave" }) });
    // Fails pre-fix (B35): with switchedAtMs always null the largest daily move was downgraded to mixed/low.
    expect(result).toMatchObject({ attribution: "source-switch", confidence: "high" });
    expect(result.headline).toContain("Aave");
  });

  it("does not treat a ledger switch without any observable switch point as recent", () => {
    const result = classify([point(3, 5.0), point(2, 7.0), point(1, 7.05)], { decisionLedger: switchLedger(1.8) });
    expect(result.attribution).toBe("organic");
    expect(result.sourceSwitchDetail).toBeUndefined();
  });

  it("derives the previous source identity from the history point before the switch", () => {
    const result = classify([
      point(6, 5.0, { sourceKey: "old-src", yieldSource: "Old Source" }),
      point(5, 5.4, { sourceKey: "new-src", yieldSource: "New Source", sourceSwitch: true }),
      point(1, 5.45, { sourceKey: "new-src", yieldSource: "New Source" }),
    ], { decisionLedger: switchLedger(1.0) });
    expect(result.attribution).toBe("source-switch");
    expect(result.sourceSwitchDetail).toEqual({ previousSourceKey: "old-src", previousSourceLabel: "Old Source", apy30dDelta: 1.0 });
  });

  it.each([
    ["delta is below the threshold", switchLedger(SOURCE_SWITCH_DELTA_THRESHOLD_PP - 0.1, { previousBestSourceKey: "aave-v3", switchedAtMs: NOW_MS - 5 * DAY_MS })],
    ["ledger timestamp falls outside the 30d window", switchLedger(1.8, { previousBestSourceKey: "aave-v3", switchedAtMs: NOW_MS - 60 * DAY_MS })],
  ])("ignores source switch when %s", (_name, decisionLedger) => {
    expect(classify([point(5, 5.0), point(1, 5.05)], { decisionLedger }).attribution).not.toBe("source-switch");
  });

  it("canonicalizes retired UUID migrations for linked steakUSDG and direct sDOLA while keeping sUSDai and real switches", () => {
    const steakLinked = "linked-variant:steakusdg-steakhouse:";
    const linked = classify([
      point(2, 3.0, { sourceKey: `${steakLinked}${RETIRED_NATIVE_YIELD_POOLS["steakusdg-steakhouse"]}`, yieldSource: "steakUSDG", sourceSwitch: false }),
      point(1, 4.0, { sourceKey: `${steakLinked}onchain:steakusdg-steakhouse`, yieldSource: "steakUSDG", sourceSwitch: false }),
    ], { stablecoinId: "usdg-paxos", yieldStability: 0.9 });
    expect(linked.attribution).not.toBe("source-switch");
    expect(linked.sourceSwitchDetail).toBeUndefined();

    const direct = classify([
      point(2, 3.0, { sourceKey: RETIRED_NATIVE_YIELD_POOLS["sdola-inverse-finance"], yieldSource: "Inverse sDOLA", sourceSwitch: false }),
      point(1, 4.5, { sourceKey: "onchain:sdola-inverse-finance", yieldSource: "Inverse sDOLA", sourceSwitch: false }),
    ], { stablecoinId: "sdola-inverse-finance", yieldStability: 0.9 });
    expect(direct.attribution).toBe("organic");
    expect(direct.sourceSwitchDetail).toBeUndefined();

    // Negative control: sUSDai remains intentionally unspliced (DEC-20261225-5) and keeps original key.
    const susdaiLegacy = RETIRED_NATIVE_YIELD_POOLS["susdai-usd-ai"];
    const susdai = classify([
      point(2, 3.0, { sourceKey: susdaiLegacy, yieldSource: "sUSDai", sourceSwitch: false }),
      point(1, 4.0, { sourceKey: "onchain:susdai-usd-ai", yieldSource: "sUSDai", sourceSwitch: false }),
    ], { stablecoinId: "susdai-usd-ai" });
    expect(susdai.attribution).toBe("source-switch");
    expect(susdai.sourceSwitchDetail?.previousSourceKey).toBe(susdaiLegacy);

    // Genuine switch between distinct sources still reports source-switch.
    const genuine = classify([
      point(2, 3.0, { sourceKey: "onchain:sdola-inverse-finance", yieldSource: "Inverse sDOLA", sourceSwitch: false }),
      point(1, 4.0, { sourceKey: "protocol-api:aave-v3:sdola", yieldSource: "Aave V3", sourceSwitch: false }),
    ], { stablecoinId: "sdola-inverse-finance" });
    expect(genuine.attribution).toBe("source-switch");
    expect(genuine.sourceSwitchDetail?.previousSourceKey).toBe("onchain:sdola-inverse-finance");
  });

  it("flags mixed attribution when both a source switch AND a non-overlapping organic move exist", () => {
    const result = classify([
      point(20, 4.0), point(15, 4.05), point(14, 5.0), point(13, 5.05), point(3, 5.05), point(2, 6.5), point(1, 6.55),
    ], { decisionLedger: switchLedger(1.0, { previousBestSourceKey: "aave-v3", switchedAtMs: NOW_MS - 14 * DAY_MS }) });
    expect(result).toMatchObject({ attribution: "mixed", confidence: "low" });
    expect(result.headline).toMatch(/multiple drivers/i);
  });

  it("keeps source-switch attribution when the largest move overlaps the derived switch timestamp", () => {
    const result = classify([
      { ...hourlyPoint(4, 22, 4.05), sourceKey: "aave-v3", yieldSource: "Aave" },
      { ...hourlyPoint(5, 10, 6.0), sourceKey: "nimbus", yieldSource: "Nimbus", sourceSwitch: true },
      point(1, 6.05),
    ], { decisionLedger: switchLedger(1.8) });
    expect(result).toMatchObject({ attribution: "source-switch", confidence: "high" });
  });

  it.each([
    ["attributes a retained Savings to Frankencoin switch after the ledger resets", [
      point(8, 1, { sourceKey: "ethereum", yieldSource: "Frankencoin Savings" }),
      point(7, 3.5, { sourceKey: "gnosis", yieldSource: "Frankencoin", sourceSwitch: true }),
      point(1, 3.5, { sourceKey: "gnosis" }),
    ], { sourceSwitch: false, apy30dDeltaFromPrevious: null }, "source-switch", "medium", 2.5, "Frankencoin Savings"],
    ["does not borrow a current switch's delta for an older source transition", [
      point(12, 1, { sourceKey: "a" }),
      point(11, 5, { sourceKey: "b", sourceSwitch: true }),
      point(2, 5, { sourceKey: "b" }),
      point(1, 6, { sourceKey: "c", sourceSwitch: true }),
    ], switchLedger(0.7), "source-switch", "medium", 4, undefined],
    ["does not call matching daily closes organic when a switch marker is nearby", [
      point(4, 1), point(3.5, 2, { sourceSwitch: true }), point(3, 4),
    ], undefined, "mixed", undefined, 3, undefined],
  ] as const)("%s", (_name, history, decisionLedger, attribution, confidence, delta, prevLabel) => {
    const result = classify([...history], decisionLedger ? { decisionLedger } : {});
    expect(result.attribution).toBe(attribution);
    if (confidence) expect(result.confidence).toBe(confidence);
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(delta);
    if (prevLabel) expect(result.sourceSwitchDetail?.previousSourceLabel).toBe(prevLabel);
  });
});
