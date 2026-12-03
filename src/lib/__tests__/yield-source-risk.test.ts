import { describe, expect, it } from "vitest";
import {
  classifyYieldSourcePosture,
  classifyYieldSourceDepth,
  formatYieldSourceRiskSummary,
  formatYieldSourceRiskCompact,
  formatYieldSourcePosture,
  formatYieldSourcePostureCountSummary,
  formatYieldSourceRiskDriverSummary,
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

describe("yield source risk UI helpers", () => {
  it("classifies source posture from source-risk, warnings, and provenance evidence", () => {
    expect(classifyYieldSourcePosture({
      sourceRisk: {
        sourceRiskPenalty: 1.05,
        sourceDepthRatio: 0.005,
        sourceAgeSeconds: 60,
        venueRiskTier: "low",
      },
      sourceTvlUsd: 10_000_000,
    })).toBe("clean");

    expect(classifyYieldSourcePosture({
      sourceRisk: {
        sourceRiskPenalty: 1.15,
        sourceDepthRatio: 0.005,
        sourceAgeSeconds: 60,
        venueRiskTier: "unknown",
      },
      sourceTvlUsd: 10_000_000,
    })).toBe("watch");

    expect(classifyYieldSourcePosture({
      sourceRisk: {
        sourceRiskPenalty: 1,
        sourceDepthRatio: 0.005,
        sourceAgeSeconds: 60,
        venueRiskTier: "high",
      },
      sourceTvlUsd: 10_000_000,
    })).toBe("speculative");

    expect(classifyYieldSourcePosture({
      sourceRisk: {
        sourceRiskPenalty: 1,
        sourceDepthRatio: 0.005,
        sourceAgeSeconds: 60,
        venueRiskTier: "unknown",
      },
      sourceTvlUsd: 10_000_000,
      sourceChanged: true,
    })).toBe("watch");
  });

  it("uses source warning signals as posture drivers without treating unknown venue tier as high risk", () => {
    expect(classifyYieldSourcePosture({
      sourceRisk: { venueRiskTier: "unknown", sourceRiskPenalty: 1, sourceDepthRatio: 0.005, sourceAgeSeconds: 60 },
      sourceTvlUsd: 10_000_000,
      warningSignals: [],
    })).toBe("watch");

    expect(classifyYieldSourcePosture({
      sourceRisk: { venueRiskTier: "unknown", sourceRiskPenalty: 1, sourceDepthRatio: 0.005, sourceAgeSeconds: 60 },
      sourceTvlUsd: 10_000_000,
      warningSignals: ["reward-heavy"],
    })).toBe("speculative");

    expect(getYieldSourceRiskDrivers({
      sourceRisk: { venueRiskTier: "unknown" },
      warningSignals: ["data-stale"],
    }).map((driver) => driver.key)).toEqual(["stale-source"]);
  });

  it("does not treat a native source's unmeasured depth as evidence debt", () => {
    const unmeasured = {
      sourceRisk: { sourceRiskPenalty: 1, sourceDepthRatio: null, sourceAgeSeconds: 60, venueRiskTier: "low" as const },
      sourceTvlUsd: null,
    };
    // Callers that omit the yield identity keep the legacy evidence-debt read.
    expect(classifyYieldSourcePosture(unmeasured)).toBe("watch");
    expect(classifyYieldSourcePosture({ ...unmeasured, yieldType: "lending-vault", sourceRole: "canonical-holder" })).toBe("clean");
    // An external opportunity's unknown depth stays real evidence debt.
    expect(classifyYieldSourcePosture({ ...unmeasured, yieldType: "lending-opportunity", sourceRole: "external-opportunity" })).toBe("watch");
    // A native row with measured TVL but no supply-relative ratio is still unmeasured.
    expect(classifyYieldSourcePosture({
      ...unmeasured,
      sourceTvlUsd: 10_000_000,
      yieldType: "lending-vault",
      sourceRole: "canonical-holder",
    })).toBe("watch");
    // Measured native depth is classified on the measurement, not the yield type.
    expect(classifyYieldSourcePosture({
      ...unmeasured,
      sourceRisk: { ...unmeasured.sourceRisk, sourceDepthRatio: 0.02 },
      sourceTvlUsd: 10_000_000,
      yieldType: "lending-vault",
      sourceRole: "canonical-holder",
    })).toBe("clean");
  });

  it("formats material source-risk summaries for compact row cells", () => {
    expect(formatYieldSourceRiskSummary({ sourceRiskScore: 42, sourceRiskPenalty: 1.32 })).toBe(
      "Source risk 42/100 | 1.32x",
    );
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
    expect(formatYieldSourceRiskSummary({ sourceRiskScore: 42, sourceRiskPenalty: null }))
      .toBe("Source risk 42/100 | n/a");
    expect(formatYieldSourceRiskCompact(null)).toBe("n/a | n/a");
    expect(formatYieldSourceRiskCompact({ sourceRiskPenalty: 1 })).toBe("n/a | 1.00x");
  });

  it("keeps missing source-risk evidence neutral", () => {
    expect(getYieldSourceRiskDrivers({ sourceRisk: null })).toEqual([]);
    expect(getYieldSourceRiskDrivers({ sourceRisk: buildSourceRiskGoldenFixture("missing-safety") })).toEqual([]);
    expect(formatYieldSourceRiskDriverSummary([])).toBe("No source-risk drivers shown.");
  });

  it("describes a count-only source switch by its trailing-30-day window", () => {
    const [countOnly] = getYieldSourceRiskDrivers({ sourceRisk: { sourceSwitchCount30d: 1 } });
    expect(countOnly).toMatchObject({
      key: "source-changed",
      description: "Selected source changed within the last 30 days.",
    });

    const [latest] = getYieldSourceRiskDrivers({
      sourceRisk: { sourceSwitchCount30d: 2 },
      sourceChanged: true,
    });
    expect(latest).toMatchObject({
      key: "source-changed",
      description: "Selected source changed versus the prior published snapshot.",
    });
  });

  it("classifies source depth only when TVL and supply-relative depth are present", () => {
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.02 }, sourceTvlUsd: 10_000_000 })).toBe("deep");
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.005 }, sourceTvlUsd: 10_000_000 })).toBe("moderate");
    expect(classifyYieldSourceDepth({
      sourceRisk: buildSourceRiskGoldenFixture("low-source-depth"),
      sourceTvlUsd: 10_000_000,
    })).toBe("thin");
    expect(classifyYieldSourceDepth({ sourceRisk: { sourceDepthRatio: 0.02 }, sourceTvlUsd: null })).toBe("unknown");
    expect(classifyYieldSourceDepth({ sourceRisk: null, sourceTvlUsd: 10_000_000 })).toBe("unknown");
  });
});

describe("getYieldSourceDepthDisplay", () => {
  it("reads a native row with no venue TVL as not applicable, not unknown", () => {
    const display = getYieldSourceDepthDisplay({
      depthLens: "unknown",
      yieldType: "lending-vault",
      sourceRole: "canonical-holder",
      sourceTvlUsd: null,
    });

    expect(display.lens).toBe("native-unmeasured");
    expect(display.phrase).toBe("Native · depth n/a");
    expect(display.label).toBe("Native");
    expect(display.isNativeUnmeasured).toBe(true);
  });

  it("keeps unknown depth for an external opportunity with no venue TVL", () => {
    const display = getYieldSourceDepthDisplay({
      depthLens: "unknown",
      yieldType: "lending-opportunity",
      sourceRole: "external-opportunity",
      sourceTvlUsd: null,
    });

    expect(display.lens).toBe("unknown");
    expect(display.phrase).toBe("Unknown depth");
    expect(display.isNativeUnmeasured).toBe(false);
  });

  it("falls back to the yield-type split when the row omits sourceRole", () => {
    const native = getYieldSourceDepthDisplay({ depthLens: "unknown", yieldType: "rebase", sourceTvlUsd: null });
    const external = getYieldSourceDepthDisplay({ depthLens: "unknown", yieldType: "fixed-yield", sourceTvlUsd: null });

    expect(native.lens).toBe("native-unmeasured");
    expect(external.lens).toBe("unknown");
  });

  it("reports measured depth verbatim, native or not", () => {
    const display = getYieldSourceDepthDisplay({
      depthLens: "deep",
      yieldType: "lending-vault",
      sourceRole: "canonical-holder",
      sourceTvlUsd: 10_000_000,
    });

    expect(display.lens).toBe("deep");
    expect(display.phrase).toBe("Deep depth");
    expect(display.isNativeUnmeasured).toBe(false);
  });

  it("stays unknown for a native row whose venue TVL is measured but ratio is missing", () => {
    const display = getYieldSourceDepthDisplay({
      depthLens: "unknown",
      yieldType: "lending-vault",
      sourceRole: "canonical-holder",
      sourceTvlUsd: 10_000_000,
    });

    expect(display.lens).toBe("unknown");
    expect(display.isNativeUnmeasured).toBe(false);
  });

  it("treats an audit alternate by yield type and every canonical role as native", () => {
    expect(isNativeYieldSource("audit-alternate", "lending-opportunity")).toBe(false);
    expect(isNativeYieldSource("audit-alternate", "lending-vault")).toBe(true);
    expect(isNativeYieldSource("degraded-canonical", "lending-opportunity")).toBe(true);
    expect(isNativeYieldSource("fallback-proxy", "structured-tranche")).toBe(true);
  });
});

describe("classifyYieldSourceAgeContext", () => {
  it("returns null for null or undefined input", () => {
    expect(classifyYieldSourceAgeContext(null)).toBeNull();
    expect(classifyYieldSourceAgeContext(undefined)).toBeNull();
  });

  it("returns within-6h context for 0s", () => {
    const result = classifyYieldSourceAgeContext(0);
    expect(result?.band).toBe("within-6h");
    expect(result?.relativeText).toBe("0s ago");
  });

  it("returns within-6h context at the 6h boundary", () => {
    const result = classifyYieldSourceAgeContext(6 * 60 * 60);
    expect(result?.band).toBe("within-6h");
    expect(result?.relativeText).toBe("6h ago");
  });

  it("returns within-12h context at the 12h boundary", () => {
    const result = classifyYieldSourceAgeContext(12 * 60 * 60);
    expect(result?.band).toBe("within-12h");
    expect(result?.relativeText).toBe("12h ago");
  });

  it("returns within-24h context at the 24h boundary", () => {
    const result = classifyYieldSourceAgeContext(24 * 60 * 60);
    expect(result?.band).toBe("within-24h");
    expect(result?.relativeText).toBe("1d ago");
  });

  it("clamps days formatting at >30d for 31d", () => {
    const result = classifyYieldSourceAgeContext(31 * 24 * 60 * 60);
    expect(result?.band).toBe("over-24h");
    expect(result?.relativeText).toBe(">30d ago");
  });

  it("returns null for NaN", () => {
    expect(classifyYieldSourceAgeContext(Number.NaN)).toBeNull();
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
    const observed = { ...core, sourceAgeSeconds: 0 };
    const at = (offsetMs: number) => getYieldSourceFreshnessDisplay({
      ...observed,
      clock: { assessedAt, nowMs: (assessedAt + publicBoundarySec) * 1000 + offsetMs },
    });
    expect(at(0)?.status).toBe("fresh");
    expect(at(1)).toMatchObject({ status: "stale", displayText: "Stale · 1d ago" });
    expect(at(1)?.textClassName).toContain("state-warn");
  });

  it("prefers the original observation clock and uses each source's own cadence", () => {
    // A daily price-derived source is still neutral at 5 days.
    expect(getYieldSourceFreshnessDisplay({
      dataSource: "price-derived",
      sourceKey: "price-derived:x",
      sourceObservedAt: assessedAt - 5 * 24 * HOUR,
      sourceAgeSeconds: 0,
      clock: { assessedAt },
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
    expect(drivers.map((driver) => driver.key)).toEqual(["stale-source"]);
    expect(projectYieldSourceDisplayDrivers(drivers, false)).toEqual([]);
    expect(projectYieldSourceDisplayDrivers([], true).map((driver) => driver.key)).toEqual(["stale-source"]);
    const posture = classifyYieldSourcePosture(params);
    expect(posture).toBe("speculative");
    expect(isYieldSourcePostureScoringWindowOnly(params, posture, false)).toBe(true);
    expect(isYieldSourcePostureScoringWindowOnly(params, posture, true)).toBe(false);
    expect(formatYieldSourcePosture(posture, true)).toBe("Speculative (scoring window)");
    // An independently justified speculative posture keeps its plain label.
    const thin = { ...params, sourceRisk: { sourceDepthRatio: 0.0001, venueRiskTier: "low" as const } };
    expect(isYieldSourcePostureScoringWindowOnly(thin, classifyYieldSourcePosture(thin), false)).toBe(false);
    expect(formatYieldSourcePostureCountSummary(3, 2)).toBe("Speculative: 3 sources, 2 due only to the scoring window.");
  });

  it("uses the authoritative status for stale-source risk drivers", () => {
    expect(getYieldSourceRiskDrivers({
      sourceRisk: { sourceAgeSeconds: 4 * 60 * 60 },
      sourceFreshness: "stale",
    }).map((driver) => driver.key)).toContain("stale-source");
    expect(getYieldSourceRiskDrivers({
      sourceRisk: { sourceAgeSeconds: 30 * 60 * 60 },
      sourceFreshness: "fresh",
    }).map((driver) => driver.key)).not.toContain("stale-source");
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
      altSources: Array.from({ length: YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT + 2 }, (_, index) =>
        makeAltYieldSource({ sourceKey: `alt-${index}` })),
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
    const model = buildYieldSourceBoardModel([{
      ...row, altSources: row.altSources?.map((source) => ({ ...source, apy30d })),
    }]);
    expect(model.alternateCount).toBe(1);
    expect(model.representedSourceCount).toBe(2);
    expect(model.compositionMissingSourceCount).toBe(apy30d === undefined ? 1 : 0);
    expect(model.groups.reduce((sum, lane) => sum + lane.representedSourceCount, 0))
      .toBe(apy30d === undefined ? 1 : 2);
  });
  it("summarizes selected rows, alternate rows, confidence, switches, anomalies, and lanes", () => {
    const rankings = [
      makeYieldRanking({
        id: "usdc-circle",
        apy30d: 5,
        sourceRisk: {
          sourceRiskPenalty: 1.4,
          sourceRiskScore: 27,
          sourceDepthRatio: 0.0005,
          sourceAgeSeconds: 60,
          venueRiskTier: "unknown",
        },
        warningSignals: ["low-source-tvl"],
        provenance: makeYieldProvenance({
          sourceKey: "compound-usdc",
          confidenceTier: "curated",
          sourceSwitch: true,
          anomalies: ["low-source-tvl"],
        }),
        altSources: [
          makeAltYieldSource({
            sourceKey: "aave-usdc",
            yieldSource: "Aave V3 USDC",
            yieldType: "lending-opportunity",
            dataSource: "defillama-auto",
            apy30d: 4,
          }),
          makeAltYieldSource({
            sourceKey: "sky-usdc",
            yieldSource: "Sky Savings",
            yieldType: "lending-vault",
            dataSource: "defillama",
            apy30d: 6,
          }),
        ],
      }),
      makeYieldRanking({
        id: "eurc-circle",
        symbol: "EURC",
        name: "EURC",
        apy30d: 8,
        yieldSource: "Morpho EURC",
        dataSource: "protocol-api",
        sourceTvlUsd: 20_000_000,
        sourceRisk: {
          sourceRiskPenalty: 1.05,
          sourceRiskScore: 3,
          sourceDepthRatio: 0.005,
          sourceAgeSeconds: 60,
          venueRiskTier: "low",
        },
        benchmarkKey: "EUR",
        benchmarkLabel: "EUR 3M compounded ESTR",
        benchmarkCurrency: "EUR",
        provenance: makeYieldProvenance({
          sourceKey: "morpho-eurc",
          confidenceTier: "deterministic",
          benchmarkKey: "EUR",
          benchmarkLabel: "EUR 3M compounded ESTR",
          benchmarkCurrency: "EUR",
        }),
      }),
    ];

    const model = buildYieldSourceBoardModel(rankings);

    expect(model.selectedCount).toBe(2);
    expect(model.alternateCount).toBe(2);
    expect(model.representedSourceCount).toBe(4);
    expect(model.selectedConfidenceCounts).toEqual({
      deterministic: 1,
      curated: 1,
      discovered: 0,
      fallback: 0,
    });
    expect(model.selectedConfidenceUnknownCount).toBe(0);
    expect(model.depthCounts).toEqual({
      deep: 0,
      moderate: 1,
      thin: 1,
      unknown: 0,
    });
    expect(model.postureCounts).toEqual({
      clean: 1,
      watch: 0,
      speculative: 1,
    });
    expect(model.topSourceRiskDrivers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "source-changed", count: 1 }),
        expect.objectContaining({ key: "thin-source-depth", count: 1 }),
      ]),
    );
    expect(model.sourceSwitchCount).toBe(1);
    expect(model.anomalyCount).toBe(1);

    expect(model.groups[0]).toEqual(expect.objectContaining({
      key: "lending-opportunity:protocol-api",
      dataSourceLabel: "Protocol API",
      yieldTypeLabel: "Lending Opp.",
      laneConfidenceTier: "curated",
      selectedCount: 2,
      alternateCount: 0,
      representedSourceCount: 2,
    }));
    expect(model.groups.find((group) => group.key === "lending-opportunity:defillama-auto")).toEqual(
      expect.objectContaining({
        laneConfidenceTier: "discovered",
        selectedCount: 0,
        alternateCount: 1,
        representedSourceCount: 1,
      }),
    );
    expect(model.groups.find((group) => group.key === "lending-vault:defillama")).toEqual(
      expect.objectContaining({
        laneConfidenceTier: "curated",
        selectedCount: 0,
        alternateCount: 1,
        representedSourceCount: 1,
      }),
    );
  });

  it("does not assign confidence tiers to alternate source rows", () => {
    const model = buildYieldSourceBoardModel([
      makeYieldRanking({
        provenance: null,
        altSources: [
          makeAltYieldSource({
            dataSource: "defillama-auto",
            yieldType: "lending-opportunity",
            apy30d: 7,
          }),
        ],
      }),
    ]);

    expect(model.selectedCount).toBe(1);
    expect(model.alternateCount).toBe(1);
    expect(model.selectedConfidenceCounts).toEqual({
      deterministic: 0,
      curated: 0,
      discovered: 0,
      fallback: 0,
    });
    expect(model.selectedConfidenceUnknownCount).toBe(1);
  });

  it("infers lane confidence tier from known dataSource values and returns null for unknown", () => {
    expect(inferLaneConfidenceTier("onchain")).toBe("deterministic");
    expect(inferLaneConfidenceTier("rate-derived")).toBe("deterministic");
    expect(inferLaneConfidenceTier("defillama")).toBe("curated");
    expect(inferLaneConfidenceTier("protocol-api")).toBe("curated");
    expect(inferLaneConfidenceTier("defillama-auto")).toBe("discovered");
    expect(inferLaneConfidenceTier("price-derived")).toBe("fallback");
    expect(inferLaneConfidenceTier("mystery-feed")).toBeNull();
  });

  it("keeps each ecosystem's concentration evidence on its own chip", () => {
    const model = buildYieldSourceBoardModel([
      makeYieldRanking({
        id: "gtusdc-gauntlet",
        symbol: "GTUSDC",
        sourceRisk: {
          dependencyConcentration: {
            ecosystem: "Morpho (Gauntlet)",
            severity: "high",
            note: "The vault depends on Gauntlet's Morpho market, about $23M deposits.",
            reviewedAt: "2026-10-01",
          },
        },
      }),
      makeYieldRanking({
        id: "steakusdt-steakhouse",
        symbol: "STEAKUSDT",
        sourceRisk: {
          dependencyConcentration: {
            ecosystem: "Morpho (Steakhouse)",
            severity: "high",
            note: "The vault depends on Steakhouse's Morpho market, about $67M deposits.",
            reviewedAt: "2026-10-01",
          },
        },
      }),
    ]);

    const chips = model.topSourceRiskDrivers.filter((driver) => driver.key === "concentrated-dependency");
    expect(chips.map((chip) => chip.label)).toEqual([
      "Morpho (Gauntlet) concentration",
      "Morpho (Steakhouse) concentration",
    ]);
    expect(chips.map((chip) => chip.count)).toEqual([1, 1]);
    expect(chips.map((chip) => chip.description)).toEqual([
      "The vault depends on Gauntlet's Morpho market, about $23M deposits.",
      "The vault depends on Steakhouse's Morpho market, about $67M deposits.",
    ]);
  });

  it("returns empty summaries for an empty ranking set", () => {
    const model = buildYieldSourceBoardModel([]);

    expect(model).toMatchObject({
      selectedCount: 0,
      alternateCount: 0,
      representedSourceCount: 0,
      selectedConfidenceCounts: {
        deterministic: 0,
        curated: 0,
        discovered: 0,
        fallback: 0,
      },
      selectedConfidenceUnknownCount: 0,
      depthCounts: {
        deep: 0,
        moderate: 0,
        thin: 0,
        unknown: 0,
      },
      postureCounts: {
        clean: 0,
        watch: 0,
        speculative: 0,
      },
      topSourceRiskDrivers: [],
      sourceSwitchCount: 0,
      anomalyCount: 0,
      groups: [],
    });
  });
});

function ranking(overrides: Partial<YieldRanking> = {}): YieldRanking {
  return makeYieldRanking({
    currentApy: 0.052,
    apy7d: 0.051,
    apy30d: 0.05,
    yieldSource: "Aave",
    yieldSourceUrl: null,
    yieldType: "lending-vault",
    dataSource: "defillama",
    sourceTvlUsd: 10_000_000,
    pharosYieldScore: 42,
    safetyScore: 90,
    yieldToRisk: 1,
    excessYield: 0.01,
    benchmarkRate: 0.04,
    benchmarkLabel: "T-bill",
    benchmarkSelectionMode: "native",
    benchmarkIsFallback: false,
    apyVariance30d: 0.001,
    apyMin30d: 0.04,
    apyMax30d: 0.06,
    provenance: makeYieldProvenance({
      sourceKey: "aave-usdc",
      sourceObservedAt: 1_700_000_000,
      sourceAgeSeconds: 60,
      selectionReason: "Higher confidence than retained alternates.",
      benchmarkRecordDate: null,
    }),
    ...overrides,
  });
}

describe("buildYieldSourceExplorerModel", () => {
  it("returns selected source, retained alternates, risk labels, and switch metadata", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      sourceRisk: mergeSourceRiskGoldenFixtures([
        "reward-heavy",
        "low-source-depth",
        "stale-source-age",
        "bootstrap-observation-count",
        "source-switch-churn",
      ], { sourceRiskPenalty: 2.5 }),
      provenance: {
        sourceKey: "aave-usdc",
        sourceObservedAt: 1_700_000_000,
        sourceAgeSeconds: 60,
        sourceFreshness: "stale",
        confidenceTier: "curated",
        selectionMethod: "confidence-weighted",
        selectionReason: "Higher confidence than retained alternates.",
        sourceSwitch: true,
        previousBestSourceKey: "compound-usdc",
        usedLegacyHistory: false,
        usedDefaultSafety: false,
        benchmarkRecordDate: null,
        benchmarkIsFallback: false,
        benchmarkFallbackMode: null,
        anomalies: [],
      },
      altSources: [
        {
          sourceKey: "compound-usdc",
          yieldSource: "Compound",
          yieldSourceUrl: "https://example.com/compound",
          yieldType: "lending-vault",
          currentApy: 0.07,
          apy30d: 0.069,
          sourceTvlUsd: 20_000_000,
          dataSource: "defillama",
        },
      ],
    }));

    expect(model.selectedSource).toMatchObject({ sourceKey: "aave-usdc", apy30d: 0.05 });
    expect(model.retainedAlternates.map((source) => source.sourceKey)).toEqual(["compound-usdc"]);
    expect(model.sourceRiskDrivers.map((driver) => driver.label)).toEqual(SOURCE_RISK_GOLDEN_UI_DRIVER_LABELS);
    expect(model.sourceSwitch).toMatchObject({
      changed: true,
      previousSourceKey: "compound-usdc",
      previousSourceDisplayLabel: "Compound",
    });
  });

  it("keeps duplicate labels identifiable and missing URLs safe", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      yieldSourceUrl: undefined,
      altSources: [
        {
          sourceKey: "aave-usdt",
          yieldSource: "Aave",
          yieldSourceUrl: null,
          yieldType: "lending-vault",
          currentApy: 0.041,
          apy30d: 0.04,
          sourceTvlUsd: 5_000_000,
          dataSource: "defillama",
        },
      ],
    }));

    expect(model.selectedSource.displayLabel).toBe("Aave (aave-usdc)");
    expect(model.retainedAlternates[0]?.displayLabel).toBe("Aave (aave-usdt)");
    expect(model.selectedSource.url).toBeNull();
    expect(model.historySources.map((source) => source.yieldSource)).toEqual([
      "Aave (aave-usdc)",
      "Aave (aave-usdt)",
    ]);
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

function altSource(overrides: Partial<AltYieldSource> & Pick<AltYieldSource, "sourceKey">): AltYieldSource {
  return makeAltYieldSource({
    yieldSource: "Alt",
    yieldSourceUrl: null,
    yieldType: "lending-vault",
    currentApy: 0.04,
    apy30d: 0.039,
    sourceTvlUsd: 10_000_000,
    dataSource: "defillama",
    sourceRisk: null,
    ...overrides,
  });
}

describe("buildYieldSourceExplorerModel — published rejection reasons", () => {
  it.each([undefined, "unspecified"] as const)("keeps %s reasons unavailable even with stale reward-heavy evidence", (code) => {
    const model = buildYieldSourceExplorerModel(ranking({
      altSources: [altSource({
        sourceKey: "alt",
        rejectionReasonCode: code,
        confidenceTier: "discovered",
        sourceRisk: { sourceAgeSeconds: 999999, rewardShare: 0.9 },
      })],
    }));
    expect(model.retainedAlternates[0]?.rejectionHint).toBeNull();
  });

  it("renders the published confidence tier on alternates even when lane inference disagrees (B33)", () => {
    const model = buildYieldSourceExplorerModel(ranking({
      dataSource: "protocol-api",
      provenance: makeYieldProvenance({
        sourceKey: "primary-source", sourceObservedAt: 1_700_000_000, sourceAgeSeconds: 60,
        confidenceTier: "curated",
        selectionReason: "Higher confidence than retained alternates.", benchmarkRecordDate: null,
      }),
      sourceRisk: null,
      altSources: [
        altSource({
          sourceKey: "onchain-alt",
          dataSource: "onchain", // lane inference says "deterministic"
          confidenceTier: "discovered", // API publishes a lower tier
          rejectionReasonCode: "lower-confidence",
          sourceTvlUsd: 10_000_000,
          sourceRisk: { sourceDepthRatio: 0.05, sourceAgeSeconds: 60, rewardShare: 0 },
        }),
      ],
    }));

    // Fails pre-fix (B33): the tier was fabricated from dataSource.
    expect(model.retainedAlternates[0]?.confidenceTier).toBe("discovered");
    expect(model.retainedAlternates[0]?.rejectionHint?.code).toBe("lower-confidence");
  });

});

const NOW_MS = Date.parse("2026-05-19T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function point(daysAgo: number, apy: number, overrides: Partial<YieldHistoryPoint> = {}): YieldHistoryPoint {
  return {
    date: NOW_MS - daysAgo * DAY_MS,
    apy,
    apyBase: null,
    apyReward: null,
    exchangeRate: null,
    sourceTvlUsd: null,
    warningSignals: [],
    sourceKey: "same-source",
    ...overrides,
  };
}

function hourlyPoint(day: number, hour: number, apy: number): YieldHistoryPoint {
  return point(0, apy, { date: Date.UTC(2026, 4, day, hour) });
}

describe("classifyApyChange", () => {
  it("returns insufficient-data when history is empty", () => {
    const result = classifyApyChange({ history: [], nowMs: NOW_MS });
    expect(result.attribution).toBe("insufficient-data");
    expect(result.confidence).toBe("low");
    expect(result.largestDelta).toBeNull();
    expect(result.headline).toMatch(/not enough data/i);
  });

  it("distinguishes adequate quiet history from missing history", () => {
    const history = [point(5, 5.0), point(4, 5.05), point(3, 5.0), point(2, 4.97), point(1, 5.01)];
    const result = classifyApyChange({ history, nowMs: NOW_MS });
    expect(result.attribution).toBe("insufficient-data");
    expect(result.largestDelta).not.toBeNull();
    expect(result.headline).toMatch(/no material APY change/i);
  });

  it("does not infer mixed drivers from unknown endpoint identities", () => {
    const result = classifyApyChange({
      history: [point(2, 4, { sourceKey: null }), point(1, 7, { sourceKey: null })],
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("insufficient-data");
    expect(result.confidence).toBe("low");
    expect(result.sourceSwitchDetail).toBeUndefined();
    expect(result.largestDelta?.value).toBe(3);
  });

  it("resamples hourly history to daily closes before applying per-day thresholds", () => {
    // Hour-over-hour swings of 3–4pp are noise; the daily closes barely move.
    const history = [
      hourlyPoint(17, 10, 5.0),
      hourlyPoint(17, 14, 8.0),
      hourlyPoint(17, 22, 5.0), // day-17 close
      hourlyPoint(18, 10, 7.5),
      hourlyPoint(18, 14, 3.5),
      hourlyPoint(18, 22, 5.05), // day-18 close
    ];
    const result = classifyApyChange({ history, nowMs: NOW_MS });
    // Fails pre-fix (B34): adjacent hourly points made the 4pp swing "organic".
    expect(result.attribution).toBe("insufficient-data");
    expect(result.largestDelta?.value).toBeCloseTo(0.05);
  });

  it("collapses same-day hourly points into one daily close", () => {
    const history = [
      hourlyPoint(17, 9, 4.0),
      hourlyPoint(18, 10, 5.0),
      hourlyPoint(18, 23, 5.5), // day-18 close supersedes the earlier 5.0
    ];
    const result = classifyApyChange({ history, nowMs: NOW_MS });
    expect(result.largestDelta?.value).toBeCloseTo(1.5); // 4.0 -> 5.5
  });

  it("does not turn a six-day observation gap into a high-confidence organic daily move", () => {
    const result = classifyApyChange({
      history: [point(7, 4), point(1, 7)],
      yieldStability: 0.9,
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("insufficient-data");
    expect(result.confidence).toBe("low");
    expect(result.largestDelta).toBeNull();
  });

  it.each([
    ["exact next day", [hourlyPoint(17, 22, 4), hourlyPoint(18, 22, 7)], 3],
    ["adjacent UTC buckets with timestamp jitter", [hourlyPoint(17, 23, 4), hourlyPoint(18, 1, 7)], 3],
    ["same-day timestamp jitter", [hourlyPoint(18, 21, 4), hourlyPoint(18, 23, 7)], null],
  ] as const)("requires adjacent UTC closes: %s", (_name, history, delta) => {
    const result = classifyApyChange({ history: [...history], yieldStability: 0.9, nowMs: NOW_MS });
    expect(result.largestDelta?.value ?? null).toBe(delta);
    expect(result.attribution).toBe(delta === null ? "insufficient-data" : "organic");
  });

  it("retains independently dated ledger switch evidence when no adjacent daily pair exists", () => {
    const result = classifyApyChange({
      history: [point(7, 4), point(1, 7)],
      decisionLedger: { sourceSwitch: true, apy30dDeltaFromPrevious: 2, previousBestSourceKey: "old", switchedAtMs: NOW_MS - DAY_MS },
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("source-switch");
    expect(result.confidence).toBe("high");
    expect(result.largestDelta).toBeNull();
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(2);
    // The ledger delta is a trailing-30d difference; the history branch reuses
    // this headline for a one-day jump, so the label names no window.
    expect(result.headline).toBe("Source switched from old (+2.0pp impact).");
  });

  it("attributes a real switch observed in history with high confidence (no ledger timestamp)", () => {
    const history = [
      point(6, 4.0, { sourceKey: "aave-v3", yieldSource: "Aave" }),
      point(5, 6.1, { sourceKey: "nimbus", yieldSource: "Nimbus", sourceSwitch: true }),
      point(4, 6.0, { sourceKey: "nimbus", yieldSource: "Nimbus" }),
      point(1, 6.05, { sourceKey: "nimbus", yieldSource: "Nimbus" }),
    ];
    const result = classifyApyChange({
      history,
      decisionLedger: {
        sourceSwitch: true,
        apy30dDeltaFromPrevious: 1.8,
        previousBestSourceKey: "aave-v3",
        previousSourceLabel: "Aave",
      },
      nowMs: NOW_MS,
    });
    // Fails pre-fix (B35): with switchedAtMs always null the largest daily move
    // (on the switch day) was downgraded to mixed/low confidence.
    expect(result.attribution).toBe("source-switch");
    expect(result.confidence).toBe("high");
    expect(result.headline).toContain("Aave");
  });

  it("does not treat a ledger switch without any observable switch point as recent", () => {
    const history = [point(3, 5.0), point(2, 7.0), point(1, 7.05)];
    const result = classifyApyChange({
      history,
      decisionLedger: { sourceSwitch: true, apy30dDeltaFromPrevious: 1.8 },
      nowMs: NOW_MS,
    });
    // Fails pre-fix (B35): isRecentSwitch(null) returned true, so every ledger
    // switch was treated as in-window.
    expect(result.attribution).toBe("organic");
    expect(result.sourceSwitchDetail).toBeUndefined();
  });

  it("derives the previous source identity from the history point before the switch", () => {
    const history = [
      point(6, 5.0, { sourceKey: "old-src", yieldSource: "Old Source" }),
      point(5, 5.4, { sourceKey: "new-src", yieldSource: "New Source", sourceSwitch: true }),
      point(1, 5.45, { sourceKey: "new-src", yieldSource: "New Source" }),
    ];
    const result = classifyApyChange({
      history,
      decisionLedger: { sourceSwitch: true, apy30dDeltaFromPrevious: 1.0 },
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("source-switch");
    expect(result.sourceSwitchDetail).toEqual({
      previousSourceKey: "old-src",
      previousSourceLabel: "Old Source",
      apy30dDelta: 1.0,
    });
  });

  it("ignores source switch when the delta is below the threshold", () => {
    const ledger = {
      sourceSwitch: true,
      apy30dDeltaFromPrevious: SOURCE_SWITCH_DELTA_THRESHOLD_PP - 0.1,
      previousBestSourceKey: "aave-v3",
      switchedAtMs: NOW_MS - 5 * DAY_MS,
    };
    const history = [point(5, 5.0), point(1, 5.05)];
    const result = classifyApyChange({ history, decisionLedger: ledger, nowMs: NOW_MS });
    expect(result.attribution).not.toBe("source-switch");
  });

  it("ignores source switch when the ledger timestamp falls outside the 30d window", () => {
    const ledger = {
      sourceSwitch: true,
      apy30dDeltaFromPrevious: 1.8,
      previousBestSourceKey: "aave-v3",
      switchedAtMs: NOW_MS - 60 * DAY_MS,
    };
    const history = [point(5, 5.0), point(1, 5.05)];
    const result = classifyApyChange({ history, decisionLedger: ledger, nowMs: NOW_MS });
    expect(result.attribution).not.toBe("source-switch");
  });

  it("attributes organic drift when the largest move exceeds the organic threshold without source switch", () => {
    const history = [point(10, 5.0), point(3, 5.1), point(2, 6.5), point(1, 6.55)];
    const result = classifyApyChange({ history, yieldStability: 0.8, nowMs: NOW_MS });
    expect(result.attribution).toBe("organic");
    expect(result.confidence).toBe("high");
    expect(result.headline).toMatch(/organic/i);
    expect(result.headline).toMatch(/80%/);
  });

  it("uses lower organic confidence when stability is weak", () => {
    const history = [point(3, 5.0), point(2, 7.0), point(1, 7.05)];
    const result = classifyApyChange({ history, yieldStability: 0.3, nowMs: NOW_MS });
    expect(result.attribution).toBe("organic");
    expect(result.confidence).toBe("low");
  });

  it("flags mixed attribution when both a source switch AND a non-overlapping organic move exist", () => {
    // Ledger-timestamped switch 14 days ago; largest organic move at day 2.
    const history = [
      point(20, 4.0),
      point(15, 4.05),
      point(14, 5.0), // switch impact
      point(13, 5.05),
      point(3, 5.05),
      point(2, 6.5), // unrelated organic spike
      point(1, 6.55),
    ];
    const result = classifyApyChange({
      history,
      decisionLedger: {
        sourceSwitch: true,
        apy30dDeltaFromPrevious: 1.0,
        previousBestSourceKey: "aave-v3",
        switchedAtMs: NOW_MS - 14 * DAY_MS,
      },
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("mixed");
    expect(result.confidence).toBe("low");
    expect(result.headline).toMatch(/multiple drivers/i);
  });

  it("keeps source-switch attribution when the largest move overlaps the derived switch timestamp", () => {
    const history: YieldHistoryPoint[] = [
      { ...hourlyPoint(4, 22, 4.05), sourceKey: "aave-v3", yieldSource: "Aave" },
      { ...hourlyPoint(5, 10, 6.0), sourceKey: "nimbus", yieldSource: "Nimbus", sourceSwitch: true },
      point(1, 6.05),
    ];
    const result = classifyApyChange({
      history,
      decisionLedger: { sourceSwitch: true, apy30dDeltaFromPrevious: 1.8 },
      nowMs: NOW_MS,
    });
    // Day closes: 4.05 -> 6.0 on the switch day; the 1.95pp move sits on the
    // switch timestamp, so the overlap guard keeps source-switch (not mixed).
    expect(result.attribution).toBe("source-switch");
    expect(result.confidence).toBe("high");
  });

  it("treats history points outside the 30d window as ineligible for largest-delta selection", () => {
    const history = [
      point(40, 1.0),
      point(39, 9.0), // huge but outside window
      point(5, 5.0),
      point(4, 5.5),
    ];
    const result = classifyApyChange({ history, nowMs: NOW_MS });
    expect(result.largestDelta?.value).toBeCloseTo(0.5);
  });

  it("attributes a retained Savings to Frankencoin switch after the ledger resets", () => {
    const result = classifyApyChange({
      history: [
        point(8, 1, { sourceKey: "ethereum", yieldSource: "Frankencoin Savings" }),
        point(7, 3.5, { sourceKey: "gnosis", yieldSource: "Frankencoin", sourceSwitch: true }),
        point(1, 3.5, { sourceKey: "gnosis" }),
      ],
      decisionLedger: { sourceSwitch: false, apy30dDeltaFromPrevious: null },
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("source-switch");
    expect(result.confidence).toBe("medium");
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(2.5);
    expect(result.sourceSwitchDetail?.previousSourceLabel).toBe("Frankencoin Savings");
  });

  it("does not borrow a current switch's delta for an older source transition", () => {
    const result = classifyApyChange({
      history: [
        point(12, 1, { sourceKey: "a" }),
        point(11, 5, { sourceKey: "b", sourceSwitch: true }),
        point(2, 5, { sourceKey: "b" }),
        point(1, 6, { sourceKey: "c", sourceSwitch: true }),
      ],
      decisionLedger: { sourceSwitch: true, apy30dDeltaFromPrevious: 0.7 },
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("source-switch");
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(4);
    expect(result.confidence).toBe("medium");
  });

  it("does not call matching daily closes organic when a switch marker is nearby", () => {
    const result = classifyApyChange({
      history: [point(4, 1), point(3.5, 2, { sourceSwitch: true }), point(3, 4)],
      nowMs: NOW_MS,
    });
    expect(result.attribution).toBe("mixed");
    expect(result.sourceSwitchDetail?.apy30dDelta).toBe(3);
  });
});
