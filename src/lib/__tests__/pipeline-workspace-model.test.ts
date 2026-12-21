import { describe, expect, it } from "vitest";
import type { D1UsageSummary } from "@shared/types/status/operational";
import type { StatusResponse } from "@shared/types/status/response";
import { makeReserveComposition } from "@shared/types/__tests__/status.test-support";
import {
  buildPipelineIntegrityModel,
  buildPipelineModeSummaries,
  buildPipelineQualityModel,
  collectPipelineLoaderErrors,
} from "@/lib/pipeline-workspace-model";
import {
  degraded,
  makeHealthyStatusResponse,
  makeHealthyReliabilityStatusResponse,
  makeOperationalDependencyFailureStatusResponse,
  makePublicationFailureStatusResponse,
  makeApiRequestAttributionResponse,
  makeAttributionMeasurement,
  makeHealthyHealthResponse,
  makeAvailableTelegramDeliverySli,
  makeCompleteTelegramBotStatus,
  makeDispatchMetadata,
} from "@/test-utils/status-fixtures";
import { STATUS_CACHE_RATIO_THRESHOLDS } from "@shared/lib/status-thresholds";
import { getCacheImpactStatus } from "@shared/lib/cache-health";
import { buildReliabilityWorkspaceModel } from "@/lib/reliability-workspace-issue-builder";
import type { ReliabilityWorkspaceInput } from "@/lib/reliability-workspace-model";
import type { CronStatus } from "@shared/types/status/cron";
import {
  allMeasuredZero,
  buildCommsWorkbenchModel,
  formatOldestBacklogAge,
} from "../comms-workbench-model";

function withReadyQuality() {
  const base = makeHealthyStatusResponse();
  return {
    ...base,
    dataQuality: {
      ...base.dataQuality, blacklistTotal: 100, blacklistMissingAmounts: 0,
      blacklistMissingRatio: 0, blacklistRecentMissingAmounts: 0,
    },
  };
}
const qualityWith = (patch: Partial<NonNullable<StatusResponse["dataQuality"]>>) => {
  const base = withReadyQuality();
  return degraded(base, { dataQuality: { ...base.dataQuality, ...patch } });
};
const modeOf = (data: StatusResponse, id: string) => buildPipelineModeSummaries(data).find((m) => m.id === id);
const qualityRow = (data: StatusResponse, id: string) => buildPipelineQualityModel(data).rows.find((r) => r.id === id);

describe("pipeline quality model", () => {
  it("withholds zero counts and healthy quality when DB evidence is unavailable", () => {
    const data = degraded(makeHealthyStatusResponse(), {
      dataQuality: null, sectionErrors: { dataQuality: { code: "db-unavailable", message: "Database unavailable." } },
    });
    const quality = buildPipelineQualityModel(data);
    expect(quality.rows.map((row) => row.id)).toEqual(["missing-prices", "blacklist-gaps", "onchain-divergences", "stale-onchain"]);
    expect(quality.rows.every((r) => r.state === "unknown" && r.currentValue === "Unknown")).toBe(true);
    expect(quality.activeDepegs).toMatchObject({ currentValue: "Unknown", unavailable: true });
    const { controlRows } = buildPipelineIntegrityModel(data);
    expect(controlRows.map((row) => row.id)).toEqual(["stablecoin-publication", "repair-debt"]);
    expect(controlRows.every((r) => r.state === "unknown")).toBe(true);
  });

  it("distinguishes a real zero from an unknown denominator", () => {
    expect(qualityRow(makeHealthyStatusResponse(), "blacklist-gaps")).toMatchObject({ currentValue: "Unknown", state: "unknown" });
    expect(qualityRow(withReadyQuality(), "blacklist-gaps")).toMatchObject({ currentValue: "0 (0.00%); 0 recent", state: "healthy" });
  });

  it("caps the public blacklist gap ratio at Watch because only the server classification can prove Critical", () => {
    const data = qualityWith({ blacklistMissingAmounts: 5, blacklistMissingRatio: 0.05, blacklistRecentMissingAmounts: 0 });
    expect(qualityRow(data, "blacklist-gaps")).toMatchObject({ state: "watch", staleThreshold: ">=2% (watch cap)" });
  });

  it("keeps inactive on-chain ratio gates Unknown instead of reporting healthy zeroes", () => {
    const data = qualityWith({
      onchainSupplyTrackedCoins: 5, onchainSupplyDivergences: 0, onchainDivergenceRatio: 0,
      staleOnchainSupply: 0, onchainStaleRatio: 0,
    });
    const rows = buildPipelineQualityModel(data).rows;
    expect(rows.find((r) => r.id === "onchain-divergences")).toMatchObject({ currentValue: "Unknown", state: "unknown" });
    expect(rows.find((r) => r.id === "stale-onchain")?.stateDetail).toContain("Confidence floor is inactive");
  });

  it("builds dense threshold rows with critical state and explicit population", () => {
    const model = buildPipelineQualityModel(qualityWith({ totalStablecoins: 100, missingPrices: 50 }));
    expect(model.rows).toHaveLength(4);
    expect(model.rows.find((r) => r.id === "missing-prices")).toMatchObject({
      currentValue: "50 (50.0%)", eligiblePopulation: "100 active stablecoins returned by the cache",
      warningThreshold: ">=5 assets", staleThreshold: ">45%", state: "critical",
    });
  });

  it("describes stale snapshots with the canonical eight-hour freshness window", () => {
    const data = qualityWith({
      onchainSupplyQueryStatus: "ok", onchainSupplyMonitoring: "active", onchainSupplyTrackedCoins: 10,
      onchainSupplyDivergences: 0, onchainDivergenceRatio: 0, staleOnchainSupply: 1, onchainStaleRatio: 0.1,
    });
    expect(qualityRow(data, "stale-onchain")?.stateDetail).toBe("Snapshots older than 8h count as stale for this threshold.");
  });

  it("does not let informational depegs or Integrity repair debt drive the Quality badge", () => {
    const base = withReadyQuality();
    const data = qualityWith({ activeDepegStatus: "failed", repairDebt: { ...base.dataQuality.repairDebt, status: "present", openCount: 4 } });
    expect(buildPipelineQualityModel(data).activeDepegs).toMatchObject({ currentValue: "Unknown", unavailable: true });
    expect(modeOf(data, "quality")).toMatchObject({ severity: "healthy", issueCount: 0 });
  });

  it("counts only non-healthy threshold rows and reports their worst severity", () => {
    expect(modeOf(qualityWith({ totalStablecoins: 100, missingPrices: 50 }), "quality")).toMatchObject({ issueCount: 1, severity: "critical" });
  });
});

describe("pipeline market price scope", () => {
  const legacy = {
    totalAssets: 567, lastSync: 100,
    confidenceDistribution: { high: 115, "single-source": 325, low: 20, fallback: 1 },
    sourceDistribution: { missing: 106 },
  };
  it.each([
    ["empty active population", { ...legacy, active: { ...legacy, totalAssets: 0, sourceDistribution: { missing: 0 } } }, 1],
  ])("uses the %s population for the Markets badge", (_label, priceSourceHealth, priceIssues) => {
    const base = makeHealthyStatusResponse();
    const otherIssues = modeOf(degraded(base, { priceSourceHealth: { ...legacy, sourceDistribution: { missing: 0 } } }), "markets")!.issueCount;
    expect(modeOf(degraded(base, { priceSourceHealth }), "markets")!.issueCount).toBe(otherIssues + priceIssues);
  });
});

describe("pipeline storage capacity", () => {
  const telemetry: D1UsageSummary = {
    checkedAt: 100, windowStart: 0, windowEnd: 100, databaseId: "fixture", databaseName: null,
    databaseSizeBytes: 95, numTables: 10, region: null, readReplicationMode: null,
    readQueries24h: 1, writeQueries24h: 1, rowsRead24h: 1, rowsWritten24h: 1,
  };
  it.each([
    ["normal", "healthy", 0], ["watch", "watch", 1], ["warning", "watch", 1], ["critical", "critical", 1],
  ] as const)("uses published %s capacity rather than telemetry presence", (thresholdState, severity, issueCount) => {
    const data = degraded(makeHealthyStatusResponse(), { d1Usage: {
      ...telemetry,
      capacity: {
        observedAt: 100, databaseSizeBytes: 95, maximumSizeBytes: 100, utilizationRatio: 0.95, utilizationPercent: 95,
        thresholdState, crossedThresholdPercent: 90, nextThresholdPercent: 100, sampleCount: 1,
        forecastBasis: "insufficient-history", forecastSpanHours: 0,
        growthBytesPerDay: null, nextThresholdAt: null, exhaustionAt: null, daysUntilExhaustion: null,
      },
    } });
    expect(modeOf(data, "storage")).toMatchObject({ severity, issueCount });
  });

  it.each([
    ["absent capacity", telemetry, {}],
    ["null capacity", { ...telemetry, capacity: null }, {}],
    ["failed telemetry", null, { d1Usage: { code: "d1_usage_failed", message: "Telemetry failed" } }],
  ] as const)("keeps %s Unknown with an evidence issue", (_label, d1Usage, sectionErrors) => {
    expect(modeOf(degraded(makeHealthyStatusResponse(), { d1Usage, sectionErrors }), "storage"))
      .toMatchObject({ severity: "unknown", issueCount: 1 });
  });
});

describe("pipeline coverage summaries", () => {
  it.each([
    ["healthy", 0, "watch", undefined, 31], ["degraded", 0, "watch", undefined, 31], ["stale", 0, "critical", undefined, 31],
    ["healthy", 1, "critical", undefined, 32], ["healthy", 0, "watch", 0, 2], ["healthy", 0, "watch", 3, 5],
  ] as const)("uses aggregate reserve health %s and %i conservation mismatches", (status, criticalCount, severity, healthDegradedCoins, issueCount) => {
    const base = makeHealthyStatusResponse();
    const data = degraded(base, {
      reserveComposition: makeReserveComposition({ status, errorCoins: 2, degradedCoins: 29, healthDegradedCoins }),
      reserveDrift: [], mintBurnReconciliation: { checkedAt: base.timestamp, criticalCount, rows: [] },
    });
    expect(modeOf(data, "reserves")).toMatchObject({ severity, issueCount });
  });

  it.each([["info", "watch"], ["warning", "critical"], [null, "critical"]] as const)(
    "uses the publication evaluator's %s verdict for an isolated missing listing",
    (severity, state) => {
      const base = makeHealthyStatusResponse();
      const data = degraded(base, {
        dataQuality: {
          ...base.dataQuality,
          stablecoinPublication: {
            status: "incomplete", expectedActiveCount: 396, presentActiveCount: 395, waivedActiveCount: 0,
            waivedActiveIds: [], expiredWaiverIds: [], missingActiveIds: ["pyusdx-moonpay"], observedAt: base.timestamp,
          },
        },
        causes: {
          overall: [], availability: [],
          dataQuality: severity ? [{ code: "stablecoin_publication_incomplete", layer: "data-quality", severity, message: "Stablecoin publication is missing pyusdx-moonpay." }] : [],
        },
      });
      expect(buildPipelineIntegrityModel(data).controlRows[0]).toMatchObject({
        state, currentValue: "395/396", detail: "1 missing; 0 waived; 0 expired waivers.",
      });
    },
  );

  it.each([false, true])("preserves complete missing-evidence Integrity rows (inventory: %s)", (hasInventory) => {
    const base = makeHealthyStatusResponse();
    const { stablecoinPublication: _s, repairDebt: _r, ...dataQuality } = base.dataQuality;
    const dependencyHealth = hasInventory ? makeHealthyReliabilityStatusResponse(base).dependencyHealth : null;
    const model = buildPipelineIntegrityModel(degraded(base, {
      publicationHealth: null, dependencyHealth, dataQuality: dataQuality as StatusResponse["dataQuality"],
    }));
    expect(model.publicationRows).toEqual([{
      id: "publication-unavailable", label: "Publication health", rawCode: "publicationHealth",
      state: "unknown", currentValue: "Unknown", detail: "No publication-health payload was returned.",
    }]);
    expect(model.dependencyRows).toEqual([{
      id: dependencyHealth ? "dependency-empty" : "dependency-unavailable",
      label: dependencyHealth ? "Dependency inventory" : "Dependency health",
      rawCode: dependencyHealth ? "dependencyHealth.dependencies" : "dependencyHealth",
      state: "unknown", currentValue: "Unknown",
      detail: dependencyHealth ? "Dependency health returned an empty inventory." : "No dependency-health payload was returned.",
    }]);
    expect(model.controlRows).toEqual([
      { id: "stablecoin-publication", label: "Stablecoin publication coverage", rawCode: "stablecoin_publication", state: "unknown", currentValue: "Unknown", detail: "The status payload did not include publication coverage." },
      { id: "repair-debt", label: "Pipeline repair debt", rawCode: "repair_debt", state: "unknown", currentValue: "Unknown", detail: "The status payload did not include repair-debt evidence." },
    ]);
    expect({ issueCount: model.issueCount, severity: model.severity }).toEqual({ issueCount: 4, severity: "unknown" });
  });

  it("maps inactive loader errors to human labels while retaining raw keys and codes", () => {
    const data = degraded(makeHealthyStatusResponse(), {
      sectionErrors: {
        coingeckoPriceDiff: { code: "cg_query_failed", message: "Comparison timed out" },
        reserveDrift: { code: "reserve_drift_computation_failed", message: "Reserve query timed out" },
        dependencyHealth: { code: "dependency_query_failed", message: "Dependency inventory timed out" },
      },
    });
    expect(collectPipelineLoaderErrors(data)).toEqual([
      expect.objectContaining({ label: "CoinGecko comparison", rawKey: "coingeckoPriceDiff", code: "cg_query_failed" }),
      expect.objectContaining({ label: "Reserve drift", rawKey: "reserveDrift", code: "reserve_drift_computation_failed" }),
      expect.objectContaining({ label: "Dependency health", rawKey: "dependencyHealth" }),
    ]);
  });

  it("covers publication controls, publication failures, and dependency evidence in Integrity", () => {
    const dependencyData = makeOperationalDependencyFailureStatusResponse();
    const publicationData = makePublicationFailureStatusResponse();
    if (dependencyData.dataQuality == null) throw new Error("Operational dependency fixture must retain observed data quality.");
    const model = buildPipelineIntegrityModel(degraded(dependencyData, {
      publicationHealth: publicationData.publicationHealth,
      dataQuality: {
        ...dependencyData.dataQuality,
        stablecoinPublication: {
          status: "incomplete", expectedActiveCount: 10, presentActiveCount: 8, waivedActiveCount: 1,
          missingActiveIds: ["missing-coin"], waivedActiveIds: ["waived-coin"], expiredWaiverIds: [], observedAt: dependencyData.timestamp,
        },
      },
    }));
    expect(model.controlRows).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Stablecoin publication coverage", state: "critical" })]));
    expect(model.publicationRows).toEqual(expect.arrayContaining([expect.objectContaining({
      label: "DEX Liquidity", rawCode: "dex-liquidity", state: "unknown", currentValue: "Unavailable",
      detail: expect.stringContaining("publication_query_failed"),
    })]));
    expect(model.dependencyRows).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Fixture market cache", rawCode: "fixture-market-cache", state: "critical" })]));
  });
});

const requestStats = () => makeApiRequestAttributionResponse({
  window: { from: 1_699_913_600, to: 1_700_000_000, durationSec: 86_400, bucketSizeSec: 3_600, routeLimit: 5, apiKeyLimit: 25, retentionDays: 35 },
});
const completeStatus = (base = makeHealthyStatusResponse()): StatusResponse =>
  degraded(makeHealthyReliabilityStatusResponse(base), { caches: { stablecoins: { ageSeconds: 60, maxAge: 60, healthy: true } } });

function input(overrides: Partial<ReliabilityWorkspaceInput> = {}): ReliabilityWorkspaceInput {
  const data = completeStatus();
  return {
    data, healthData: makeHealthyHealthResponse(), healthLoading: false,
    probes: [{ path: "/api/health", status: 200, latencyMs: 20, semanticStatus: "healthy", semanticScope: "health" }],
    probesLoading: false,
    browserProbeSummary: { sampleCount: 1, passCount: 1, failCount: 0, degradedCount: 0, staleCount: 0, p95LatencyMs: 20, status: "healthy", updatedAt: data.timestamp },
    requestSourceStats: requestStats(), requestSourceLoading: false, ...overrides,
  };
}
const relModel = (overrides: Partial<ReliabilityWorkspaceInput> = {}) => buildReliabilityWorkspaceModel(input(overrides));
const relMode = (model: ReturnType<typeof buildReliabilityWorkspaceModel>, id: string) => model.modeSummaries.find((m) => m.id === id);

describe("reliability issue model", () => {
  it("classifies probes through the shared triage classifier, including non-2xx below 400", () => {
    const model = relModel({
      probes: [
        { path: "/api/redirected", status: 302, latencyMs: 15 },
        { path: "/api/degraded", status: 200, latencyMs: 15, semanticStatus: "degraded" },
        { path: "/api/ok", status: 204, latencyMs: 15, semanticStatus: "healthy" },
      ],
    });
    expect(model.endpoints.unhealthyProbes.map((p) => p.path)).toEqual(["/api/redirected", "/api/degraded"]);
    expect(model.endpoints.healthyProbes.map((p) => p.path)).toEqual(["/api/ok"]);
    expect(model.issues.find((i) => i.id === "endpoint:/api/redirected")?.kind).toBe("critical");
    expect(model.issues.find((i) => i.id === "endpoint:/api/degraded")?.kind).toBe("warning");
  });

  it("uses shared degraded and stale cache thresholds instead of worstCacheRatio > 1", () => {
    const withRatio = (ratio: number) => {
      const base = completeStatus();
      const data = degraded(base, {
        summary: { ...base.summary, worstCacheRatio: ratio },
        caches: { fixture: { ageSeconds: ratio * 60, maxAge: 60, healthy: ratio <= 1 } },
      });
      return relMode(relModel({ data }), "cache");
    };
    expect(withRatio(1.1)).toMatchObject({ severity: "healthy", issueCount: 0 });
    expect(withRatio(STATUS_CACHE_RATIO_THRESHOLDS.degraded + 0.1)).toMatchObject({ severity: "watch", issueCount: 1 });
    expect(withRatio(STATUS_CACHE_RATIO_THRESHOLDS.stale + 0.1)).toMatchObject({ severity: "critical", issueCount: 1 });
  });

  it.each([2, 2.01, 4, 4.01])("uses the yield-data override at %sx its availability budget", (ratio) => {
    const cache = { ageSeconds: ratio * 3_600, maxAge: 3_600, healthy: ratio <= 2 };
    const status = getCacheImpactStatus(cache, "yield-data");
    expect(relMode(relModel({ data: degraded(completeStatus(), { caches: { "yield-data": cache } }) }), "cache")).toMatchObject({
      severity: status === "stale" ? "critical" : status === "degraded" ? "watch" : "healthy",
      issueCount: status === "healthy" ? 0 : 1,
    });
  });

  it("keeps fresh cached-fallback rows degraded through the shared cache-impact helper", () => {
    const data = degraded(completeStatus(), { caches: { fixture: { ageSeconds: 0, maxAge: 60, healthy: true, mode: "cached-fallback" } } });
    expect(relModel({ data }).issues.find((i) => i.id === "cache:fixture")).toMatchObject({ kind: "warning" });
  });

  it("keeps missing cache evidence Unknown while preserving a real zero-demand response", () => {
    const data = degraded(completeStatus(), { caches: { fixture: { ageSeconds: null, maxAge: 60, healthy: false } } });
    const model = relModel({ data, requestSourceStats: requestStats() });
    expect(relMode(model, "cache")).toMatchObject({ severity: "unknown", issueCount: 1 });
    expect(relMode(model, "demand")).toMatchObject({ severity: "healthy", issueCount: 0 });
  });

  it("keeps sampling precision and inconsistent key bases as evidence gaps, not healthy zero traffic", () => {
    const stats = requestStats();
    stats.totals.measurement.totalRequests = makeAttributionMeasurement({
      kind: "estimated", coverage: "unknown", reason: "low-sample", standardError: null,
      probabilityStrata: [{ inverseRate: 64, observedSampleCount: 0 }],
    });
    stats.keyedPublicApi.measurement.totalRequests = makeAttributionMeasurement({
      kind: "unavailable", coverage: "unknown", reason: "invalid-key-regime", standardError: null,
    });
    const model = relModel({ requestSourceStats: stats });
    expect(model.evidenceGaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ mode: "demand", code: "low-sample" }),
      expect.objectContaining({ mode: "demand", code: "invalid-key-regime" }),
    ]));
    expect(relMode(model, "impact")?.severity).toBe("healthy");
    expect(relMode(model, "demand")?.severity).toBe("unknown");
  });

  it.each([["degraded", "warning"], ["stale", "critical"], ["unknown", "unknown"]] as const)(
    "raises one dependencies issue for a %s canary aggregate",
    (status, kind) => {
      const base = makeHealthyReliabilityStatusResponse();
      const data = degraded(base, {
        canaries: { ...base.canaries!, status, totalChecks: 8, okCount: 5, staleCount: 1, failedCount: 1, unknownExecutionCount: 1, missingCheckIds: ["check-a", "check-b"] },
      });
      const issue = relModel({ data }).issues.find((c) => c.id === "canary:aggregate");
      expect(issue).toMatchObject({ mode: "dependencies", kind });
      expect(issue?.detail).toBe("5/8 checks ok; 1 stale, 1 failed, 1 unknown execution, 2 missing.");
    },
  );

  it("names the degraded, error and skipped buckets behind a non-healthy canary aggregate", () => {
    const base = makeHealthyReliabilityStatusResponse();
    const data = degraded(base, {
      canaries: { ...base.canaries!, status: "degraded", totalChecks: 8, okCount: 4, degradedCount: 2, errorCount: 1, skippedCount: 1, staleCount: 0, failedCount: 0, unknownExecutionCount: 0, missingCheckIds: [] },
    });
    expect(relModel({ data }).issues.find((c) => c.id === "canary:aggregate")?.detail)
      .toBe("4/8 checks ok; 2 degraded, 1 error, 1 skipped.");
  });

  it("adds no canary aggregate issue for a healthy aggregate and leaves per-check issues to their loop", () => {
    expect(relModel({ data: makeHealthyReliabilityStatusResponse() }).issues.find((i) => i.id === "canary:aggregate")).toBeUndefined();
  });

  it("surfaces absent inactive evidence in the workspace summary", () => {
    const model = relModel({
      data: degraded(makeHealthyStatusResponse(), { caches: {} }),
      healthData: null, probes: undefined, browserProbeSummary: null, requestSourceStats: null,
    });
    expect(model.evidenceGaps.map((g) => g.rawCode)).toEqual(expect.arrayContaining([
      "publicHealth", "browserProbes", "requestSourceStats", "dependencyHealth", "providerCircuitHealth", "canaries", "caches",
    ]));
    expect(model.issues.filter((i) => i.mode === "impact" && i.label === "Public health")).toHaveLength(1);
  });

  it("builds copy diagnostics from allowlisted fields without probe errors or query strings", () => {
    const secret = "Bearer should-never-copy";
    const data = completeStatus();
    const model = relModel({
      data,
      probes: [{ path: "/api/status?token=should-never-copy", status: null, latencyMs: 500, semanticStatus: "stale", error: secret }],
      browserProbeSummary: { sampleCount: 1, passCount: 0, failCount: 1, degradedCount: 0, staleCount: 1, p95LatencyMs: 500, status: "stale", updatedAt: data.timestamp },
    });
    expect(model.endpoints.diagnosticText).toContain('"path": "/api/status"');
    expect(model.endpoints.diagnosticText).not.toContain(secret);
    expect(model.endpoints.diagnosticText).not.toContain("should-never-copy");
    expect(model.endpoints.workerPlane.sampledAt).toBe(data.probe.timestamp);
    expect(model.endpoints.browserPlane?.updatedAt).toBe(data.timestamp);
  });
});

const NOW_SECONDS = 1_700_001_000;
const dispatchCron = (metadata: Record<string, unknown>, status: "ok" | "degraded" | "error" = "ok"): CronStatus => ({
  runs: [{ startedAt: NOW_SECONDS - 60, durationMs: 1_200, status, itemCount: 0 }],
  latestRunFacts: metadata, confirmedOutputAt: status === "ok" ? NOW_SECONDS - 60 : null,
  expectedIntervalSec: 300, healthy: status === "ok",
});
const comms = (
  botPatch: Partial<ReturnType<typeof makeCompleteTelegramBotStatus>> | null = {},
  dispatchPatch: Record<string, unknown> | null = {},
  status: "ok" | "degraded" | "error" = "ok",
) => buildCommsWorkbenchModel({
  telegramBot: botPatch === null ? null : { ...makeCompleteTelegramBotStatus(), ...botPatch },
  ...(dispatchPatch === null ? {} : { dispatchCron: dispatchCron(makeDispatchMetadata(dispatchPatch), status) }),
  nowSeconds: NOW_SECONDS,
});

describe("buildCommsWorkbenchModel", () => {
  it("does not certify a present Telegram payload without quality as complete", () => {
    const bot = makeCompleteTelegramBotStatus();
    delete bot.quality;
    const model = buildCommsWorkbenchModel({ telegramBot: bot, dispatchCron: dispatchCron(makeDispatchMetadata()), nowSeconds: NOW_SECONDS });
    expect(model.quality).toEqual({ status: "unknown", unavailableFields: [], errors: [], sectionError: null });
    expect(model.audience.totalChats).toBe(bot.totalChats);
  });

  it.each(["complete", "partial", "unknown"] as const)("preserves supplied %s quality", (status) => {
    const model = comms({ quality: { status, unavailableFields: ["topCoins"], errors: { topCoins: "read failed" } } }, null);
    expect(model.quality).toEqual({ status, unavailableFields: ["topCoins"], errors: [{ field: "topCoins", message: "read failed" }], sectionError: null });
  });

  it("preserves measured zeroes but marks missing Telegram and dispatch evidence unknown", () => {
    const missing = comms(null, null);
    expect([missing.delivery.health, missing.delivery.pendingDeliveries, missing.delivery.permanentFailures.total, missing.audience.totalChats])
      .toEqual(["unknown", null, null, null]);

    const measuredZero = comms();
    expect([measuredZero.delivery.pendingDeliveries, measuredZero.delivery.permanentFailures.total, measuredZero.delivery.retries.rateLimited])
      .toEqual([0, 0, false]);

    const missingMetadata = buildCommsWorkbenchModel({ telegramBot: makeCompleteTelegramBotStatus(), dispatchCron: dispatchCron({}), nowSeconds: NOW_SECONDS });
    expect([missingMetadata.delivery.health, missingMetadata.delivery.permanentFailures.total, missingMetadata.delivery.retries.rateLimited])
      .toEqual(["unknown", null, null]);
  });

  it("uses shared age, drain, and near-TTL policy without classifying queue size by a client threshold", () => {
    const bot = makeCompleteTelegramBotStatus();
    const model = comms(
      {
        pendingDeliveries: 2, oldestPendingDeliveryAgeSec: 901, oldestDuePendingAgeSec: 901, estimatedDrainTimeSec: 1_801,
        pendingDeliveryBacklog: { ...bot.pendingDeliveryBacklog!, claimable: 1, due: 1, deferred: 1, nearTtl: 1 },
      },
      { safetyAlertsSuppressed: true, safetyAlertSourceState: "stale" },
    );
    expect(model.delivery.backlogAssessment).toBe("attention");
    expect(model.delivery.health).toBe("degraded");
    expect(model.delivery.healthReason).toBe("Oldest queued delivery reached the 15-minute policy threshold.");
    expect(model.delivery.backlogReasons).toHaveLength(3);
    expect(model.delivery.backlogPolicy).toMatchObject({ oldestAgeSec: 900, estimatedDrainTimeSec: 1_800, nearTtlWindowSec: 900, countThresholdShared: false });
  });

  it("prioritizes permanent failures and retains retry, rate-limit, and latest-dispatch evidence", () => {
    const model = comms(
      { retryErrorClassCounts: { rate_limit: 4, gateway_timeout: 2 } },
      { pendingRetryQueued: 3, pendingDroppedPermanentFailure: 2, pendingDroppedMaxAttemptsFallback: 3, pendingRateLimited: true, pendingRetryAfterSec: 45, messagesSent: 12 },
    );
    expect(model.delivery.health).toBe("failed");
    expect(model.delivery.permanentFailures.total).toBe(5);
    expect(model.delivery.retries).toMatchObject({ totalQueued: 3, pendingQueued: 3, rateLimited: true, retryAfterSec: 45 });
    expect(model.delivery.retries.errorClasses?.map((e) => e.errorClass)).toEqual(["rate_limit", "gateway_timeout"]);
    expect(model.delivery.latestDispatch).toMatchObject({ status: "ok", startedAt: NOW_SECONDS - 60, ageSec: 60, messagesSent: 12 });
    const hrefs = model.delivery.recoveryLinks.map((l) => l.href);
    expect(hrefs).toContain("/admin/crons/");
    expect(hrefs).toContain("/admin/actions/");
    expect(hrefs.some((h) => h.includes("telegram-delivery.md#rate-limit-storm"))).toBe(true);
    expect(hrefs.some((h) => h.includes("telegram-delivery.md"))).toBe(true);
  });

  it.each([
    [{ safetyAlertsSuppressed: true, safetyAlertSourceState: "stale" }, "Safety alerts are suppressed because their source input is stale."],
    [{ reserveAlertsSuppressed: true, reserveAlertSourceState: "unavailable" }, "Reserve alerts are suppressed because their source input is unavailable."],
    [{ safetyAlertsSuppressed: true, safetyAlertSourceState: "held", reserveAlertsSuppressed: true, reserveAlertSourceState: "stale" }, "Safety alerts are paused while Safety Score publication is held. Reserve alerts are suppressed because their source input is stale."],
    [{ safetyAlertsSuppressed: true, safetyAlertSourceState: undefined }, "Safety alerts are suppressed because their source input is unknown."],
    [{ safetyAlertsSuppressed: true, safetyAlertSourceState: "corrupt" }, "Safety alerts are suppressed because their source input is corrupt."],
  ] as const)("explains source suppression without reporting a failed ok dispatch (%j)", (metadata, reason) => {
    const model = comms({}, metadata);
    expect(model.delivery.health).toBe("degraded");
    expect(model.delivery.healthReason).toBe(reason);
    expect(model.delivery.latestDispatch.status).toBe("ok");
    expect(model.delivery.permanentFailures.total).toBe(0);
    expect(model.delivery.retries.totalQueued).toBe(0);
  });

  it.each([
    ["error", {}, "failed", "The latest dispatch failed."],
    ["ok", { pendingDroppedPermanentFailure: 1 }, "failed", "1 permanent failure was recorded in the latest dispatch."],
    ["ok", { pendingRetryQueued: 1 }, "degraded", "The latest dispatch queued delivery retries."],
    ["ok", { pendingRateLimited: true }, "degraded", "Telegram rate limiting affected the latest dispatch."],
  ] as const)("preserves delivery failure and retry precedence over suppression (%s, %j)", (status, metadata, health, reason) => {
    const model = comms({}, { safetyAlertsSuppressed: true, safetyAlertSourceState: "stale", ...metadata }, status);
    expect(model.delivery.health).toBe(health);
    expect(model.delivery.healthReason).toBe(reason);
  });

  it("reserves degraded-dispatch copy for an actual degraded terminal outcome", () => {
    const model = comms({}, {}, "degraded");
    expect(model.delivery.health).toBe("degraded");
    expect(model.delivery.healthReason).toBe("The latest dispatch reported a degraded outcome.");
  });

  it("fails closed on a future-skewed lifecycle snapshot", () => {
    const lifecycleSnapshot = { snapshotAt: NOW_SECONDS + 120 } as NonNullable<StatusResponse["telegramBot"]>["lifecycleSnapshot"];
    expect(comms({ lifecycleSnapshot }).audience.lifecycle).toMatchObject({ stale: null, ageSec: null });
  });

  it("uses pending retry evidence without a synthetic fresh-side denominator", () => {
    const current = comms();
    expect(current.delivery.health).toBe("healthy");
    expect(current.delivery.retries).toMatchObject({ totalQueued: 0, pendingQueued: 0 });
    const missing = comms({}, { pendingRetryQueued: undefined });
    expect(missing.delivery.health).toBe("unknown");
    expect(missing.delivery.retries.totalQueued).toBeNull();
  });

  it("treats a skipped latest dispatch as degraded even when the runner recorded ok", () => {
    const bot = makeCompleteTelegramBotStatus();
    const model = comms(
      { pendingDeliveries: 3, oldestDuePendingAgeSec: 600, pendingDeliveryBacklog: { ...bot.pendingDeliveryBacklog!, due: 3, claimable: 3, deferred: 0 } },
      { skipped: "circuit-open" },
    );
    expect(model.delivery.latestDispatch.status).toBe("ok");
    expect(model.delivery.latestDispatch.skipped).toBe("circuit-open");
    expect(model.delivery.health).toBe("degraded");
    expect(model.delivery.healthReason).toContain("circuit-open");
  });

  it("uses row SLI outcomes and preserves their window, freshness and mixed-family lineage", () => {
    const sli = makeAvailableTelegramDeliverySli();
    const model = comms({ deliverySli: sli }, { perAlertType: { dews: { sent: 0 } }, freshPermanentFailures: 99, freshRetryQueued: 99 });
    expect(model.delivery.sli).toEqual(sli);
    expect(model.delivery.sli?.rollup?.authoritativeTargetOutcomes.telegramAccepted).toBe(7);
    expect(model.delivery.sli?.rollup?.familyAttribution.mixed).toBe(5);
    expect(model.delivery.health).toBe("healthy");
    expect(model.delivery).not.toHaveProperty("perAlertType");
    expect(comms({}, null).delivery.sli).toMatchObject({ availability: "unavailable", rollup: null });
  });
});

describe("comms not-applicable formatting (A4)", () => {
  it("separates not-applicable from missing telemetry", () => {
    expect(formatOldestBacklogAge(null, 0)).toBe("No backlog");
    expect(formatOldestBacklogAge(null, null)).toBe("Unknown");
    expect(formatOldestBacklogAge(null, 3)).toBe("Unknown");
    expect(formatOldestBacklogAge(120, 3)).toBe("2m");
  });

  it("collapses only when every value is a measured zero", () => {
    expect(allMeasuredZero([0, 0])).toBe(true);
    expect(allMeasuredZero([0, null])).toBe(false);
    expect(allMeasuredZero([0, 1])).toBe(false);
  });
});
