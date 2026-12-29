import { buildYieldDegradationReasons } from "../yield-sync/health-policy";
import { describe, expect, it, vi } from "vitest";
import { getComparisonAnchorStaleThresholdMs } from "../../lib/yield-ranking-helpers";
import { buildHardcodedUsdBenchmark } from "../../lib/yield-config/benchmarks";
import { buildComparisonAnchorFreshnessMeta, buildYieldSafetySnapshotMeta, buildYieldSyncMetadata } from "../yield-sync/run-result";
import type { EvaluatedYieldSource } from "../yield-sync/evaluation";
import type { YieldEnvelopeRejection } from "../yield-sync/types";
import { makeReportCardsV9Response } from "../../test-helpers/report-cards-v9";

vi.mock("../../lib/yield-config/yield-opportunity-exclusions", () => ({
  YIELD_OPPORTUNITY_EXCLUSIONS: [{ projects: ["k3"], disposition: "temporary", nextReviewAt: "2026-12-18" }],
}));

const START_SEC = 1_800_000_000;
const STALE_THRESHOLD_SEC = getComparisonAnchorStaleThresholdMs("onchain") / 1000;

function makeEvaluatedSource(overrides: Partial<EvaluatedYieldSource>): EvaluatedYieldSource {
  return {
    id: "usdc-circle",
    symbol: "USDC",
    sourceKey: "source",
    dataSource: "onchain",
    comparisonAnchorObservedAt: null,
    ...overrides,
  } as EvaluatedYieldSource;
}

function makeEnvelopeRejection(index: number): YieldEnvelopeRejection {
  return {
    stablecoinId: `coin-${index}`,
    symbol: `C${index}`,
    sourceKey: `onchain:coin-${index}`,
    computedApy: 350 + index,
    exchangeRate: 1.2,
    previousExchangeRate: 1,
    anchorObservedAt: START_SEC - 7 * 86400,
    actualDays: 7,
  };
}

const cacheTelemetry = () => ({
  cacheValueChars: 812_345, yieldDataRowsChars: 120_000, historyRowsChars: 90_000,
  decisionRowsChars: 60_000, decisionAlternativeRowsChars: 10_000,
  largestPayloadChars: 812_345, oversize: false, pysInputsPersistedCount: 154, pysInputsNullCount: 3,
});

describe("buildComparisonAnchorFreshnessMeta", () => {
  it("summarizes anchored and stale comparison anchors using the shared stale threshold", () => {
    const meta = buildComparisonAnchorFreshnessMeta({
      startSec: START_SEC,
      evaluatedSources: [
        makeEvaluatedSource({
          id: "fresh",
          symbol: "FRESH",
          sourceKey: "onchain:fresh",
          comparisonAnchorObservedAt: START_SEC - STALE_THRESHOLD_SEC,
        }),
        makeEvaluatedSource({
          id: "stale",
          symbol: "STALE",
          sourceKey: "onchain:stale",
          comparisonAnchorObservedAt: START_SEC - STALE_THRESHOLD_SEC - 1,
        }),
        makeEvaluatedSource({
          id: "oldest",
          symbol: "OLD",
          sourceKey: "price-derived",
          dataSource: "price-derived",
          comparisonAnchorObservedAt: START_SEC - STALE_THRESHOLD_SEC - 100,
        }),
        makeEvaluatedSource({ id: "unanchored", comparisonAnchorObservedAt: null }),
      ],
    });

    expect(meta).toMatchObject({
      anchoredRowCount: 3,
      staleAnchorCount: 1,
      oldestAnchorAgeSeconds: STALE_THRESHOLD_SEC + 100,
      oldestAnchorStablecoinId: "oldest",
      oldestAnchorSourceKey: "price-derived",
      staleAnchorExamplesTruncated: false,
    });
    expect(meta.staleAnchorExamples.map((row) => row.stablecoinId)).toEqual(["stale"]);
  });

  it("flags monthly-epoch spacing violations (<15d or >45d) via isComparisonAnchorStale even within 90d anchor age", () => {
    const DAY = 86_400;
    const meta = buildComparisonAnchorFreshnessMeta({
      startSec: START_SEC,
      evaluatedSources: [
        // Healthy monthly-epoch: day 27 post-settlement, 28d spacing (55d total age <= 90d)
        makeEvaluatedSource({
          id: "aa-falconx-mev-capital",
          symbol: "AA_falconxUSDC",
          sourceKey: "onchain:aa-falconx-mev-capital",
          sourceObservedAt: START_SEC - 27 * DAY,
          comparisonAnchorObservedAt: START_SEC - 55 * DAY,
        }),
        // Too-short spacing (13d < 15d) despite 40d total age <= 90d
        makeEvaluatedSource({
          id: "mglo-midas-fasanara",
          symbol: "mGLO",
          sourceKey: "onchain:mglo-midas-fasanara",
          sourceObservedAt: START_SEC - 27 * DAY,
          comparisonAnchorObservedAt: START_SEC - 40 * DAY,
        }),
        // Too-wide spacing (50d > 45d) despite 60d total age <= 90d
        makeEvaluatedSource({
          id: "mglobal-midas-fasanara",
          symbol: "mGLOBAL",
          sourceKey: "onchain:mglobal-midas-fasanara",
          sourceObservedAt: START_SEC - 10 * DAY,
          comparisonAnchorObservedAt: START_SEC - 60 * DAY,
        }),
      ],
    });

    expect(meta.anchoredRowCount).toBe(3);
    expect(meta.staleAnchorCount).toBe(2);
    expect(meta.staleAnchorExamples.map((row) => row.stablecoinId).sort()).toEqual([
      "mglo-midas-fasanara",
      "mglobal-midas-fasanara",
    ]);
  });
});

describe("buildYieldSafetySnapshotMeta", () => {
  it.each([
    { kind: "degraded" as const, coverageRatio: null, trackedCount: null, coveredCount: 0, reason: "safety-score-index-missing", expectedRatio: null },
    { kind: "ok" as const, coverageRatio: 0, trackedCount: 4, coveredCount: 0, reason: null, expectedRatio: 0 },
    { kind: "degraded" as const, coverageRatio: 374 / 396, trackedCount: 396, coveredCount: 374, reason: "v9-publication-held", expectedRatio: 0.9444 },
  ])("preserves $reason coverage as $expectedRatio in serialized metadata", ({ expectedRatio, ...coverage }) => {
    const identity = coverage.trackedCount == null ? null : makeReportCardsV9Response().safetyScoreIdentity;
    const metadata = JSON.parse(JSON.stringify(buildYieldSafetySnapshotMeta({
      ...coverage,
      source: "safety-score-v9-publication",
      safetyScoreIdentity: identity,
      publicationGenerationId: identity?.publicationGenerationId ?? null,
      methodologyVersion: identity?.methodologyVersion ?? null,
      publishedAt: coverage.trackedCount == null ? null : START_SEC - 3600,
    })));
    expect(metadata).toMatchObject({
      ...coverage,
      coverageRatio: expectedRatio,
      maxAgeSeconds: 86400,
      safetyScoreIdentity: identity,
    });
  });
});

describe("buildYieldDegradationReasons", () => {
  const baseParams = {
    safetyCoverageRatio: 1,
    defaultBenchmarkMeta: {
      ...buildHardcodedUsdBenchmark("test"),
      ageSeconds: 0,
      isFallback: false,
      fallbackMode: null,
    },
    selectedSources: [] as EvaluatedYieldSource[],
    dlPoolsMeta: {
      mode: "dex-cache" as const,
      updatedAt: START_SEC,
      ageSeconds: 0,
      poolCount: 0,
      fallbackMode: null,
    },
    supplementalMeta: {
      mode: "cache" as const,
      updatedAt: START_SEC,
      ageSeconds: 0,
      sourceCount: 12,
      fallbackMode: null,
      degradedFamilies: [] as string[],
    },
    stablecoinSupplyMapState: "ok" as const,
    allDeterministicFailed: false,
    maskedAllDeterministicFailure: false,
    onChainSkippedDueToCooldown: false,
    onChainAlternativeCoverageMissingIds: [] as string[],
    previousTvlRowsTruncated: false,
  };

  it.each([
    { dataSource: "defillama", altSources: [] },
    { dataSource: "onchain", altSources: [{ dataSource: "defillama-auto" }] },
    { dataSource: "onchain", altSources: [null] },
    { dataSource: "onchain", altSources: [{}] },
    { dataSource: "onchain", altSources: "bad" },
    { dataSource: undefined, altSources: [] },
  ])("keeps an outage destructive-cleanup blocking for dependent or unreadable prior rows %j", (row) => {
    const advisoryReasons: string[] = [];
    expect(buildYieldDegradationReasons({
      ...baseParams, selectedSources: [], publishedRowsUseDlPools: false, advisoryReasons,
      previousYieldPublicationSnapshot: { status: "ok", malformed: false, rankings: [{ id: "coin", ...row }] },
      dlPoolsMeta: { ...baseParams.dlPoolsMeta, mode: "unavailable", fallbackMode: "circuit-open" },
    })).toContain("dl-pools:circuit-open");
    expect(advisoryReasons).toEqual([]);
  });

  it("does not mistake a malformed prior cache for a pool-independent cohort", () => {
    expect(buildYieldDegradationReasons({
      ...baseParams, selectedSources: [], publishedRowsUseDlPools: false,
      previousYieldPublicationSnapshot: { status: "malformed-json", malformed: true, rankings: [] },
      dlPoolsMeta: { ...baseParams.dlPoolsMeta, mode: "unavailable", fallbackMode: null },
    })).toContain("dl-pools:unavailable");
  });

  it.each([
    ["onchain", null, true], ["defillama", "disabled", true],
    ["defillama", "http-402", false], ["defillama-auto", null, false],
  ] as const)("classifies pool loss with %s and %s", (dataSource, fallbackMode, advisory) => {
    const advisoryReasons: string[] = [];
    const degraded = buildYieldDegradationReasons({
      ...baseParams, selectedSources: [makeEvaluatedSource({ dataSource })], advisoryReasons,
      previousYieldPublicationSnapshot: { status: "ok", malformed: false,
        rankings: [{ id: "coin", dataSource: "onchain", altSources: [] }] },
      dlPoolsMeta: { ...baseParams.dlPoolsMeta, mode: "unavailable", fallbackMode },
    });
    const reason = `dl-pools:${fallbackMode ?? "unavailable"}`;
    expect(advisoryReasons).toEqual(advisory ? [reason] : []);
    expect(degraded.includes(reason)).toBe(!advisory);
  });

  it.each([0, 0.7499, 0.75, 0.7501])("uses raw coverage %s against the shared floor", (safetyCoverageRatio) => {
    expect(buildYieldDegradationReasons({ ...baseParams, safetyCoverageRatio }).includes("safety-snapshot-coverage"))
      .toBe(safetyCoverageRatio < 0.75);
  });

  it("names unavailable safety separately from measured low coverage", () => {
    const reasons = buildYieldDegradationReasons({ ...baseParams, safetyCoverageRatio: null });
    expect(reasons).toContain("safety-snapshot-unavailable");
    expect(reasons).not.toContain("safety-snapshot-coverage");
  });

  it("retains default benchmark fallback health when no source row is selected", () => {
    expect(buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: buildHardcodedUsdBenchmark("fred-api-error-retained"),
    })).toContain("risk-free-rate:fred-api-error-retained");
  });

  it("reports total supplemental-lane loss that the aggregate coverage floor cannot see", () => {
    expect(
      buildYieldDegradationReasons({
        ...baseParams,
        defaultBenchmarkMeta: buildHardcodedUsdBenchmark("test"),
        supplementalMeta: {
          mode: "unavailable",
          updatedAt: null,
          ageSeconds: null,
          sourceCount: 0,
          fallbackMode: "stale-cache",
          degradedFamilies: [],
        },
      }),
    ).toContain("yield-supplemental:stale-cache");
  });

  it.each(["missing", "malformed"] as const)("reports the %s bulk stablecoin supply map", (state) => {
    expect(buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: buildHardcodedUsdBenchmark("test"),
      stablecoinSupplyMapState: state,
    })).toContain(`yield-supply-map:${state}`);
  });

  it("reports retained degraded families by name and keeps optional-source failures out of the reasons", () => {
    const reasons = buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: buildHardcodedUsdBenchmark("test"),
      supplementalMeta: {
        mode: "cache",
        updatedAt: START_SEC,
        ageSeconds: 0,
        sourceCount: 40,
        fallbackMode: "partial-family-cache",
        degradedFamilies: ["morpho"],
      },
    });

    expect(reasons).toEqual(expect.arrayContaining([
      "yield-supplemental:partial-family-cache",
      "yield-supplemental:family-degraded:morpho",
    ]));
    // B15/W1d: a failed optional family is not a degraded run on its own (the
    // sync-yield-data rates-history contract); it travels in the run metadata
    // asserted in the `buildYieldSyncMetadata` block below.
    expect(reasons.filter((reason) => reason.startsWith("yield-source:family-failed:"))).toEqual([]);
  });

  it("excludes the advisory Pendle outage from freshness-blocking degradation", () => {
    const reasons = buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: baseParams.defaultBenchmarkMeta,
      supplementalMeta: {
        mode: "cache",
        updatedAt: START_SEC,
        ageSeconds: 0,
        sourceCount: 40,
        fallbackMode: null,
        degradedFamilies: ["pendle"],
        degradedFamilyReasons: { pendle: "pendle-rate-limited-backoff" },
      },
    });

    expect(reasons).toEqual([]);
  });

  it.each([
    { unavailableRequiredFamilies: ["pendle"], degraded: false },
    { unavailableRequiredFamilies: ["pendle", "aaveV3"], degraded: true },
    { unavailableRequiredFamilies: undefined, degraded: true },
  ])("does not hide non-Pendle or unattributed partial cache loss: $unavailableRequiredFamilies", ({ unavailableRequiredFamilies, degraded }) => {
    const reasons = buildYieldDegradationReasons({
      ...baseParams,
      supplementalMeta: {
        ...baseParams.supplementalMeta,
        fallbackMode: "partial-family-cache",
        degradedFamilies: ["pendle"],
        unavailableRequiredFamilies,
      },
    });
    expect(reasons.includes("yield-supplemental:partial-family-cache")).toBe(degraded);
  });

  it("keeps optional vaults.fyi diagnostics out of publication quality", () => {
    expect(buildYieldDegradationReasons({
      ...baseParams,
      supplementalMeta: {
        ...baseParams.supplementalMeta,
        degradedFamilies: ["retired-family"],
        degradedFamilyReasons: { "retired-family": "historical-diagnostic" },
      },
    })).toEqual(buildYieldDegradationReasons(baseParams));
  });

  it("reports an invalid benchmark registry as input quality", () => {
    expect(buildYieldDegradationReasons({
      ...baseParams,
      riskFreeRateRegistryCacheState: "invalid",
    })).toContain("yield-benchmarks:registry-invalid");
  });

  it("names the stale selected source in the degradation reason", () => {
    const reasons = buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: buildHardcodedUsdBenchmark("test"),
      selectedSources: [
        makeEvaluatedSource({
          sourceKey: "defillama:expired-pool",
          sourceFreshness: "stale",
          benchmarkKey: "USD",
          benchmarkFreshness: "healthy",
        }),
      ],
    });

    expect(reasons).toContain("yield-source:expired-selected:defillama:expired-pool");
  });

  it("excludes rejected diagnostic winners from served source and benchmark health", () => {
    const reasons = buildYieldDegradationReasons({
      ...baseParams,
      defaultBenchmarkMeta: buildHardcodedUsdBenchmark("test"),
      selectedSources: [makeEvaluatedSource({
        sourceKey: "price-derived",
        rejected: true,
        sourceFreshness: "stale",
        benchmarkKey: "EUR",
        benchmarkFreshness: "stale",
      })],
    });
    expect(reasons.some((reason) => reason.startsWith("yield-source:expired-selected:"))).toBe(false);
    expect(reasons.some((reason) => reason.startsWith("risk-free-rate:EUR:"))).toBe(false);
  });
});

describe("buildYieldSyncMetadata", () => {
  it.each([
    ["pendle", "2026-11-20T23:59:59Z"],
    ["aaveV3", "2026-11-20T23:59:59Z"],
    ["exclusion-due", "2026-12-17T23:59:59Z"],
    ["exclusion-due", "2026-12-18T00:00:00Z"],
  ] as const)("preserves %s quality diagnostics at %s separately from publication health and bounded telemetry", (family, startedAt) => {
    const comparisonAnchorFreshness = buildComparisonAnchorFreshnessMeta({
      startSec: START_SEC,
      evaluatedSources: [
        makeEvaluatedSource({
          id: "stale",
          symbol: "STALE",
          sourceKey: "onchain:stale",
          comparisonAnchorObservedAt: START_SEC - STALE_THRESHOLD_SEC - 1,
        }),
      ],
    });
    const envelopeRejections = Array.from({ length: 26 }, (_, index) => makeEnvelopeRejection(index));

    const metadata = JSON.parse(
      buildYieldSyncMetadata({
        startSec: Date.parse(startedAt) / 1000,
        rowsRead: 1,
        safetySnapshotHeld: true,
        rowsWritten: 1,
        rowsRejected: 0,
        divergenceFlags: 0,
        sourceSwitches: 0,
        defaultSafetyCoinCount: 0,
        safetySnapshot: buildYieldSafetySnapshotMeta({
          kind: "degraded",
          coverageRatio: 374 / 396,
          coveredCount: 374,
          trackedCount: 396,
          reason: "v9-publication-held",
          source: "safety-score-v9-publication",
          safetyScoreIdentity: null,
          publicationGenerationId: "report-cards:v9:accepted",
          methodologyVersion: "9.28",
          publishedAt: START_SEC - 3600,
        }),
        resolvedYieldBearingCount: 1,
        expectedYieldBearingCount: 1,
        publishedYieldBearingCount: 1,
        previousPublishedYieldBearingCount: 1,
        publishedOpportunityCount: 0,
        previousPublishedOpportunityCount: 0,
        publishedRankingCount: 1,
        previousPublishedRankingCount: 1,
        dlPoolsMeta: {
          mode: "dex-cache",
          updatedAt: START_SEC,
          ageSeconds: 0,
          poolCount: 1,
          fallbackMode: null,
        },
        dlApyEnvelopeRejectedCount: 3,
        supplementalMeta: {
          mode: "cache",
          updatedAt: START_SEC,
          ageSeconds: 0,
          sourceCount: 12,
          fallbackMode: null,
          degradedFamilies: [family],
          degradedFamilyReasons: { [family]: "upstream-unavailable" },
        },
        stablecoinSupplyMapState: "ok",
        optionalSourceFailures: [
          { label: "Midas mMEV NAV oracle source", outcome: "timeout" },
          { label: "Yearn yBOLD source", outcome: "failed" },
        ],
        onChain: {
          ratesResolved: 0,
          ratesConfigured: 1,
          envelopeRejections,
          attempted: 1,
          allDeterministicFailed: false,
          explorerAttempted: 0,
          explorerResolved: 0,
          failureMaskedByAlternativeCoverage: false,
          alternativeCoverageMissingIds: [],
          failures: null,
          skippedDueToCooldown: false,
          cooldownTriggered: false,
          cooldownUntil: null,
          cooldownRemainingSec: 0,
          consecutiveAllFailRuns: 0,
          consecutiveMaskedAllFailRuns: 0,
        },
        qualityReasons: family === "aaveV3" ? [`yield-supplemental:family-degraded:${family}:upstream-unavailable`] : [],
        validationFailures: 0,
        riskFreeRate: 4,
        cacheWriteSkipped: false,
        comparisonAnchorFreshness,
        previousTvlRowsTruncated: true,
        publicationStats: cacheTelemetry(),
      }),
    ) as {
      quality: { degraded: boolean; reasons: string[]; advisoryReasons: string[] };
      publicationStats: { pysInputsPersistedCount: number; pysInputsNullCount: number; largestPayloadChars: number };
      sourceCoverage: {
        publishedRankingCountDelta: number;
        dlApyEnvelopeRejectedCount: number;
        onChainEnvelopeRejectionCount: number;
        onChainEnvelopeRejections: YieldEnvelopeRejection[];
        onChainEnvelopeRejectionsTruncated: boolean;
        comparisonAnchorFreshness: typeof comparisonAnchorFreshness;
        previousTvlRowsTruncated: boolean;
        optionalSourceFailures: Array<{ label: string; outcome: string }>;
        optionalSourceFailureCount: number;
        stablecoinSupplyMapState: string;
        safetySnapshot: {
          source: string;
          publicationGenerationId: string;
          methodologyVersion: string;
          publishedAt: number;
        };
      };
    };

    const reason = `yield-supplemental:family-degraded:${family}:upstream-unavailable`;
    const due = family === "exclusion-due" && startedAt >= "2026-12-18T00:00:00Z";
    expect(metadata.quality).toEqual({
      degraded: family !== "exclusion-due" && family !== "pendle",
      reasons: family === "exclusion-due" || family === "pendle" ? [] : [reason],
      advisoryReasons: [
        ...(due ? ["yield-opportunity-exclusion-review-due:k3"] : []),
        "safety-snapshot-held",
        ...(family === "pendle" ? [reason] : []),
      ],
    });
    expect(metadata.sourceCoverage.onChainEnvelopeRejectionCount).toBe(26);
    expect(metadata.sourceCoverage.dlApyEnvelopeRejectedCount).toBe(3);
    expect(metadata.sourceCoverage.publishedRankingCountDelta).toBe(0);
    expect(metadata.sourceCoverage.onChainEnvelopeRejections).toHaveLength(25);
    expect(metadata.sourceCoverage.onChainEnvelopeRejections[0]).toEqual(envelopeRejections[0]);
    expect(metadata.sourceCoverage.onChainEnvelopeRejectionsTruncated).toBe(true);
    expect(metadata.sourceCoverage.comparisonAnchorFreshness).toEqual(comparisonAnchorFreshness);
    expect(metadata.sourceCoverage.previousTvlRowsTruncated).toBe(true);
    expect(metadata.sourceCoverage.optionalSourceFailures).toEqual([
      { label: "Midas mMEV NAV oracle source", outcome: "timeout" },
      { label: "Yearn yBOLD source", outcome: "failed" },
    ]);
    expect(metadata.sourceCoverage.optionalSourceFailureCount).toBe(2);
    expect(metadata.sourceCoverage.stablecoinSupplyMapState).toBe("ok");
    expect(metadata.publicationStats).toEqual(cacheTelemetry());
    expect(metadata.sourceCoverage.safetySnapshot).toMatchObject({
      source: "safety-score-v9-publication",
      publicationGenerationId: "report-cards:v9:accepted",
      methodologyVersion: "9.28",
      publishedAt: START_SEC - 3600,
      maxAgeSeconds: 86400,
      coverageRatio: 0.9444,
      coveredCount: 374,
      trackedCount: 396,
    });
  });
});
