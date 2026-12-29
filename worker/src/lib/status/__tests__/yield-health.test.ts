import { describe, expect, it, vi } from "vitest";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeAltYieldSource, makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { handleYieldRankings } from "../../../api/yield-rankings-cache-read";
import { YIELD_RANKINGS_VERSION_KEY } from "../../yield-rankings-coin-cache";
import { loadYieldHealthSummary } from "../yield-health";
import { runNonDlYieldCoverageAudit } from "../../../cron/yield-coverage-audit";
import { ACTIVE_YIELD_BEARING_STABLECOINS } from "@shared/lib/tracked-stablecoin-utils";
import type { CronRunStatus, CronStatusDetail } from "@shared/types/status";
import { YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC } from "@shared/lib/yield-safety-fallback";
import { SafetyScoreV9PublicationIdentitySchema } from "@shared/types/safety-score-publication";
import * as scoreIndex from "../../safety-score-index";
import {
  buildYieldSupplementalRunOutcome,
  getYieldSupplementalFamilyCacheKey,
  getYieldSupplementalRunOutcomeCacheKey,
  supplementalFamilySnapshotHash,
  type SupplementalFamilyCacheResult,
} from "../../../cron/yield-sync/cache";
import {
  COMPOUND_V3_COMETS,
  SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  type SupplementalSourceFamilyKey,
} from "../../yield-config/family-registry";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  emptyYieldAudit,
  healthyYieldProvenance,
  liveShapeRankings,
  liveShapeSourceRows,
  publishedRankings,
  publishedRankingsRow,
  stampedSafetyIdentity,
  yieldCacheRow,
} from "./yield-health.test-support";

const NOW = 1_777_000_000;
const familyCount = SUPPLEMENTAL_SOURCE_FAMILY_KEYS.length;

function supplementalPayload(
  updatedAt: number,
  sourceCount = 0,
  family?: SupplementalSourceFamilyKey,
) {
  return {
    version: 1, updatedAt, source: "sync-yield-supplemental", sourceCount,
    data: Array.from({ length: sourceCount }, (_, index) => {
      if (family === "compoundV3") {
        const comet = COMPOUND_V3_COMETS[index]!;
        const address = WORKER_TRACKED_META_BY_ID.get(comet.stablecoinId)?.contracts?.find(
          (contract) => contract.chain.toLowerCase() === comet.chain.toLowerCase(),
        )?.address ?? null;
        return {
          stablecoinId: comet.stablecoinId,
          symbol: comet.symbol,
          chain: comet.chain,
          address,
          yield: {
            sourceKey: `protocol-api:compound-v3-supply:${comet.chain}:${comet.comet.toLowerCase()}`,
            currentApy: 1, apyBase: 1, apyReward: null,
            sourcePool: comet.comet, sourceTvlUsd: 10_000_000, dataSource: "protocol-api", exchangeRate: null,
            sourceObservedAt: updatedAt, comparisonAnchorObservedAt: updatedAt,
          },
        };
      }
      return {
        symbol: `fixture-${index}`,
        yield: {
          sourceKey: `fixture-${index}`, currentApy: 1, apyBase: null, apyReward: null,
          sourcePool: null, sourceTvlUsd: null, dataSource: "protocol-api", exchangeRate: null,
          sourceObservedAt: updatedAt, comparisonAnchorObservedAt: updatedAt,
        },
      };
    }),
  };
}

function supplementalFamilyRows(updatedAt: number, sourceCount = 0) {
  return SUPPLEMENTAL_SOURCE_FAMILY_KEYS.map((family) => yieldCacheRow(
    `yield:supplemental-sources:v1:${family}`, updatedAt, supplementalPayload(updatedAt, sourceCount, family),
  ));
}

function cron(status: CronRunStatus = "ok", ageSec = 120, metadata?: Record<string, unknown>): CronStatusDetail {
  return {
    expectedIntervalSec: CRON_INTERVALS["sync-yield-data"],
    healthy: true,
    confirmedOutputAt: null,
    runs: [{
      startedAt: NOW - ageSec,
      durationMs: 1000,
      status,
      ...(metadata ? { metadata } : {}),
    }],
  };
}

function makeDb(rows: Record<string, unknown>[]) {
  return mockD1([{ match: "yield-rankings", rows }]);
}

function loadHealth(rows: Record<string, unknown>[], run: CronStatusDetail | null = cron()) {
  return loadYieldHealthSummary(makeDb(rows), NOW, run ? { "sync-yield-data": run } : {});
}

const isoDay = (offsetSec = 0) => new Date((NOW - offsetSec) * 1000).toISOString().slice(0, 10);

function benchmarkMeta(key: string, source: string, patch: Record<string, unknown> = {}) {
  return {
    key, label: `${key} benchmark`, currency: key, rate: 4, recordDate: isoDay(),
    fetchedAt: NOW - 3600, ageSeconds: 3600, source, isFallback: false, fallbackMode: null, ...patch,
  };
}

function loadSafetyHydration(
  first: Record<string, unknown> | null,
  rankingAge: number,
  safetyAge = rankingAge,
  opts: { rankings?: Parameters<typeof publishedRankingsRow>[1]["rankings"]; run?: CronStatusDetail | null; extraSafety?: Record<string, unknown> } = {},
) {
  return loadYieldHealthSummary(mockD1([
    { match: "i.value AS score_index", rows: [], first },
    {
      match: "yield-rankings",
      rows: [publishedRankingsRow(NOW - rankingAge, {
        rankings: opts.rankings ?? [],
        provenance: healthyYieldProvenance(NOW, 1, {
          safetySnapshot: { ...opts.extraSafety, safetyScoreIdentity: stampedSafetyIdentity(), publishedAt: NOW - safetyAge },
        }),
      })],
    },
  ]), NOW, opts.run ? { "sync-yield-data": opts.run } : {});
}

function summarizeRankings(
  payload: Parameters<typeof publishedRankingsRow>[1],
  { rankingAge = 300, familyAge = 3600, auditAge = 86400, rows = [], run = cron() }: {
    rankingAge?: number; familyAge?: number; auditAge?: number;
    rows?: Record<string, unknown>[]; run?: CronStatusDetail | null;
  } = {},
) {
  return loadHealth([
    publishedRankingsRow(NOW - rankingAge, payload),
    ...rows,
    ...supplementalFamilyRows(NOW - familyAge),
    yieldCacheRow("yield-coverage-audit", NOW - auditAge, emptyYieldAudit()),
  ], run);
}

const makeEmptyHealthyYieldRow = () => publishedRankingsRow(NOW - 300, {
  rankings: [], provenance: healthyYieldProvenance(NOW, 1),
});

const AUDIT_QUEUE_ACTIONS = ["accept", "dismiss", "intentional-gap", "watch"];

describe("loadYieldHealthSummary", () => {
  it.each(["published", "staged", "payload clock", "publication clock", "string sourceFetchedAt", "older version"])(
    "matches public rankings admission for a %s cache entry in SQLite", async (scenario) => {
      const { sqlite, db } = createLatestSchemaSqlite();
      try {
        const at = Math.floor(Date.now() / 1000) - 60;
        const valid = { ...publishedRankings(at), rankings: [makeYieldRanking()] };
        const version = {
          ...valid,
          updatedAt: scenario === "payload clock" ? at - 1 : at,
          publication: {
            ...valid.publication,
            status: scenario === "staged" || scenario === "older version" ? "staged" : "published",
            updatedAt: scenario === "publication clock" ? at - 1 : at,
          },
          rankings: [{ ...makeYieldRanking(), provenance: {
            ...makeYieldProvenance(), sourceFetchedAt: scenario === "string sourceFetchedAt" ? String(at) : at,
          } }],
        };
        const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
        insert.run("yield-rankings", JSON.stringify(valid), at);
        insert.run(YIELD_RANKINGS_VERSION_KEY, JSON.stringify(version), scenario === "older version" ? at - 1 : at);
        const admitted = scenario === "published" || scenario === "older version";
        expect((await handleYieldRankings(db)).status).toBe(admitted ? 200 : 503);
        expect(await loadYieldHealthSummary(db, at + 60, {})).toMatchObject(admitted ? {
          rankingStatus: "healthy", rankingCount: 1, rankingUnavailableReason: null, statusImpact: "admin-watch",
        } : {
          status: "stale", rankingStatus: "stale", rankingCount: null,
          rankingUnavailableReason: "rankings-malformed", statusImpact: "public-critical",
        });
      } finally {
        sqlite.close();
      }
    },
  );

  it.each([null, 0])("keeps unavailable Safety coverage distinct from measured zero: %s", async (coverageRatio) => {
    const summary = await loadHealth([
      publishedRankingsRow(NOW, {
        rankings: [{ id: "usdc-circle" }],
        provenance: healthyYieldProvenance(NOW, 0, {
          safetySnapshot: {
            coveredCount: 0, trackedCount: coverageRatio == null ? null : 1,
            coverageRatio, reason: "safety-score-publication-missing",
          },
        }),
      }),
    ]);
    expect(summary.safetyCoverage).toMatchObject({
      coveredCount: 0, trackedCount: coverageRatio == null ? null : 1,
      coverageRatio, status: coverageRatio == null ? "unknown" : "degraded",
      reason: "safety-score-publication-missing",
    });
  });

  it.each([60, 61])("admits yield ranking clocks only through the %s-second future boundary", async (offset) => {
    const summary = await loadHealth([publishedRankingsRow(NOW + offset, { rankings: [] })]);
    expect(summary.rankingAgeSec).toBe(offset === 60 ? 0 : null);
    expect(summary.rankingStatus).toBe(offset === 60 ? "healthy" : "stale");
    expect(summary.rankingTimestampReason).toBe(offset === 60 ? null : "future-timestamp");
  });

  it.each(["{", "{}", '{"rankings":null}', '{"rankings":{}}', '{"rankings":[null]}', '{"rankings":[{}]}'])(
    "never grades fresh malformed rankings %s from the row timestamp", async (value) => {
      const summary = await loadHealth([{ key: "yield-rankings", updated_at: NOW, value }], null);
      expect(summary).toMatchObject({
        rankingStatus: "stale", statusImpact: "public-critical", rankingCount: null, rankingUnavailableReason: "rankings-malformed",
      });
    },
  );

  it.each([null, "{", "{}", '{"sourceCount":0}', '{"sourceCount":"0"}'])(
    "keeps fresh unreadable family evidence %s explicitly unknown", async (value) => {
      const summary = await loadHealth([
        publishedRankingsRow(NOW, { rankings: [] }),
        { key: "yield:supplemental-sources:v1:morpho", updated_at: NOW, value },
      ], null);
      expect(summary.supplemental.families?.morpho).toMatchObject({
        status: "unknown", sourceCount: null, unavailableReason: "supplemental-malformed", retained: false,
      });
      expect(summary.supplemental.status).toBe("unknown");
      expect(summary.statusImpact).toBe("admin-watch");
    },
  );

  it("keeps a supplemental family with a missing cache clock unavailable", async () => {
    const summary = await loadHealth([
      publishedRankingsRow(NOW, { rankings: [] }),
      { key: "yield:supplemental-sources:v1:morpho", updated_at: null, value: JSON.stringify(supplementalPayload(NOW)) },
    ], null);
    expect(summary.supplemental.families?.morpho).toMatchObject({
      status: "unknown", updatedAt: null, ageSec: null, timestampReason: "missing-timestamp",
      sourceCount: null, unavailableReason: "supplemental-malformed", retained: false,
    });
  });

  it.each(["{", "{}", '{"manifestMissingCount":0}', '{"manifestMissingCount":"0"}'])(
    "keeps fresh unreadable coverage audit %s explicitly unknown", async (value) => {
      const summary = await loadHealth([
        publishedRankingsRow(NOW, { rankings: [] }),
        { key: "yield-coverage-audit", updated_at: NOW, value },
      ], null);
      expect(summary.coverageAudit).toMatchObject({ status: "unknown", unavailableReason: "coverage-audit-malformed" });
    },
  );

  it.each(["disabled", "direct-fetch-short"])("keeps skipped pool counts null without degrading health for retired fallback %s", async (fallbackMode) => {
    const summary = await loadHealth([yieldCacheRow("yield-coverage-audit", NOW, emptyYieldAudit({
      dlPoolChecksSkipped: true, poolMeta: { fallbackMode }, manifestMissingCount: 2, venueRiskConfigMissingCount: 3,
      unmatchedHighTvlPoolCount: null, unmatchedHighTvlPools: [], staleAutoLendingOverrideCount: 0,
    }))]);
    expect(summary.coverageAudit).toMatchObject({
      status: "healthy", unavailableReason: null,
      dlPoolChecksSkipped: true, unmatchedHighTvlPoolCount: null, missingProtocolCount: null,
      staleAutoLendingOverrideCount: null, nativeExactPoolRecommendationCount: null,
      sourceFamilyAdapterRecommendationCount: null, lendingAllowlistRecommendationCount: null,
      venueRiskConfigMissingCount: 3, manifestMissingCount: 2, staleVenueRiskScoreCount: 0,
    });
  });

  it("admits valid empty ranking, family and audit evidence as healthy", async () => {
    const summary = await summarizeRankings({ rankings: [] }, { rankingAge: 0, familyAge: 0, auditAge: 0, run: null });
    expect(summary).toMatchObject({
      rankingStatus: "healthy", rankingCount: 0, rankingUnavailableReason: null,
      supplemental: { status: "healthy", freshFamilyCount: familyCount, missingFamilyCount: 0 },
      coverageAudit: { status: "healthy", unavailableReason: null, headlineGapCount: 0, recommendationCandidateCount: 0 },
    });
    expect(summary.supplemental.families?.morpho).toMatchObject({ sourceCount: 0, unavailableReason: null });
  });

  it("rejects inconsistent source counts and unusable supplemental candidates", async () => {
    for (const payload of [
      { ...supplementalPayload(NOW), sourceCount: 1 },
      { ...supplementalPayload(NOW, 1), data: [null] },
      { ...supplementalPayload(NOW), version: 99 },
    ]) {
      const summary = await loadHealth([yieldCacheRow("yield:supplemental-sources:v1:morpho", NOW, payload)], null);
      expect(summary.supplemental.families?.morpho).toMatchObject({
        status: "unknown", sourceCount: null, unavailableReason: "supplemental-malformed",
      });
    }
  });

  it("summarizes rankings, safety coverage, supplemental sources, benchmark registry, and audit cache state", async () => {
    const summary = await summarizeRankings({
      updatedAt: NOW - 600,
      rankings: [{ id: "usdc-circle" }, { id: "usdt-tether" }],
      provenance: healthyYieldProvenance(NOW, 84, {
        safetySnapshot: { coverageRatio: 0.84, trackedCount: 100 },
      }),
    }, { rankingAge: 600, rows: [{ key: "yield:supplemental-sources:v1", updated_at: NOW - 3600, value: "{}" }] });

    expect(summary).toMatchObject({
      status: "degraded", statusImpact: "admin-watch", rankingCount: 2,
      rankingUpdatedAt: NOW - 600, rankingAgeSec: 600, rankingStatus: "healthy",
      safetyCoverage: { coveredCount: 84, trackedCount: 100, coverageRatio: 0.84, status: "healthy" },
      supplemental: { ageSec: 3600, status: "healthy", familyCount, freshFamilyCount: familyCount, degradedFamilyCount: 0, staleFamilyCount: 0, missingFamilyCount: 0 },
      coverageAudit: { ageSec: 86400, status: "healthy", headlineGapCount: 0, recommendationCandidateCount: 0 },
      sourceRiskCoverage: { status: "degraded", totalRows: 2, bestRows: 2, altRows: 0, rowsWithSourceRisk: 0 },
      latestCronStatus: "ok", latestCronStartedAt: NOW - 120,
    });
    expect(summary.sourceRiskCoverage.fields.sourceRiskScore.nullRate).toBe(1);
    expect(summary.sourceRiskCoverage.fields.sourceRiskPenalty.coverageRatio).toBe(0);
  });

  it("treats a valid empty operator queue as authoritative after disposition filtering", async () => {
    const summary = await loadHealth([yieldCacheRow("yield-coverage-audit", NOW - 600, {
      manifestMissingIds: ["dismissed-manifest-item"],
      staleVenueRiskScores: [{ protocol: "dismissed-venue-item" }],
      operatorQueue: {
        persistence: "durable", promotionMode: "human-reviewed", allowedActions: AUDIT_QUEUE_ACTIONS,
        headlineGaps: [], recommendationCandidates: [], suppressedItemCount: 2,
      },
    })]);
    expect(summary.coverageAudit).toMatchObject({
      headlineGapCount: 1, recommendationCandidateCount: 1, allowedActions: AUDIT_QUEUE_ACTIONS,
      queuePersistence: "durable", headlineGaps: [], recommendationCandidates: [],
    });
  });

  it.each([
    ["missing", { manifestMissingIds: ["legacy-item-must-not-reappear"] }],
    ["malformed", { manifestMissingIds: ["legacy-item-must-not-reappear"], operatorQueue: { persistence: "durable", headlineGaps: "not-an-array", recommendationCandidates: [] } }],
  ])("returns an unavailable queue for a %s current operator-queue contract", async (_kind, payload) => {
    const summary = await loadHealth([yieldCacheRow("yield-coverage-audit", NOW - 600, payload)]);
    expect(summary.coverageAudit).toMatchObject({
      allowedActions: AUDIT_QUEUE_ACTIONS, queuePersistence: "deferred", headlineGaps: [], recommendationCandidates: [],
    });
  });

  it("degrades aggregate health when a published non-USD benchmark is stale behind fresh USD", async () => {
    const sourceRisk = { sourceRiskScore: 0, sourceRiskPenalty: 1, sourceDepthRatio: 0.1, rewardShare: 0, sourceAgeSeconds: 60, observationCount30d: 10, venueRiskTier: "low" } as const;
    const usd = benchmarkMeta("USD", "fred-dgs3mo", { recordDate: "2026-04-20" });
    const gbp = benchmarkMeta("GBP", "fred-sonia-compounded-index", { recordDate: "2026-04-20", fetchedAt: NOW - 49 * 3600, ageSeconds: 49 * 3600 });
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: [{ id: "usdc-circle", benchmarkKey: "USD", sourceRisk }, { id: "tgbp-tokenised", benchmarkKey: "GBP", sourceRisk }],
      benchmarks: { USD: usd, GBP: gbp },
      provenance: healthyYieldProvenance(NOW, 2, { benchmark: usd, benchmarks: { USD: usd, GBP: gbp } }),
    });
    expect(summary.status).toBe("degraded");
    expect(summary.benchmarkRegistry).toMatchObject({
      status: "degraded", usedBenchmarkCount: 2, healthyBenchmarkCount: 1, staleBenchmarkCount: 1, degradedBenchmarkCount: 0, unknownBenchmarkCount: 0,
      benchmarks: { USD: { status: "healthy", rowCount: 1 }, GBP: { status: "stale", rowCount: 1, ageSec: 49 * 3600 } },
    });
  });

  describe.each(["USD", "GBP"] as const)("%s benchmark observation freshness", (key) => {
    it.each([
      { recordDate: undefined, status: "stale", recordAgeSec: null },
      { recordDate: null, status: "stale", recordAgeSec: null },
      { recordDate: "", status: "stale", recordAgeSec: null },
      { recordDate: "not-a-date", status: "stale", recordAgeSec: null },
      { recordDate: "2026-01-01", status: "stale", recordAgeSec: expect.any(Number) },
      { recordDate: "2026-05-01", status: "stale", recordAgeSec: expect.any(Number) },
      { recordDate: isoDay(), status: "healthy", recordAgeSec: expect.any(Number) },
    ])("grades fresh fetch with recordDate=$recordDate as $status against the status clock", async ({ recordDate, status, recordAgeSec }) => {
      const benchmark = benchmarkMeta(key, "fixture", { fetchedAt: NOW - 60, ageSeconds: 60, recordDate });
      const summary = await loadHealth([publishedRankingsRow(NOW, {
        rankings: [{ id: "fixture", benchmarkKey: key }],
        ...(key === "USD" ? { provenance: healthyYieldProvenance(NOW, 1, { benchmark }) }
          : { benchmarks: { USD: benchmarkMeta("USD", "fred-dgs3mo"), [key]: benchmark } }),
      })], null);
      if (recordDate === undefined) {
        expect(summary).toMatchObject({ rankingUnavailableReason: "rankings-malformed", statusImpact: "public-critical" });
        return;
      }
      expect(summary.benchmarkRegistry).toMatchObject({
        status: status === "healthy" ? "healthy" : "degraded",
        usedBenchmarkCount: 1, healthyBenchmarkCount: status === "healthy" ? 1 : 0, staleBenchmarkCount: status === "stale" ? 1 : 0, unknownBenchmarkCount: 0,
        benchmarks: { [key]: { status, ageSec: 60, recordAgeSec } },
      });
      if (recordDate === "2026-05-01") expect(summary.benchmarkRegistry.benchmarks[key]?.recordAgeSec).toBeLessThan(0);
    });
  });

  it("surfaces comparison-anchor freshness without affecting top-level yield health", async () => {
    const anchorExample = {
      stablecoinId: "usde-ethena", symbol: "USDe", sourceKey: "onchain:usde-ethena",
      dataSource: "onchain", anchorAgeSeconds: 15 * 86400, comparisonAnchorObservedAt: NOW - 15 * 86400,
    };
    const anchorBase = {
      anchoredRowCount: 2, staleAnchorCount: 1, oldestAnchorAgeSeconds: 15 * 86400,
      oldestAnchorStablecoinId: "usde-ethena", oldestAnchorSourceKey: "onchain:usde-ethena",
      staleAnchorExamplesTruncated: false,
    };
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: [{
        id: "usde-ethena",
        sourceRisk: { sourceRiskScore: 0, sourceRiskPenalty: 1, sourceDepthRatio: 0.12, rewardShare: 0, sourceAgeSeconds: 120, observationCount30d: 10, venueRiskTier: "low" },
      }],
      provenance: healthyYieldProvenance(NOW, 1),
    }, {
      run: cron("ok", 120, { sourceCoverage: { comparisonAnchorFreshness: { ...anchorBase, staleAnchorExamples: [anchorExample] } } }),
    });
    expect(summary.status).toBe("healthy");
    expect(summary.comparisonAnchorFreshness).toEqual({
      status: "degraded", ...anchorBase, sourceRunStartedAt: NOW - 120,
      staleAnchorExamples: [{ ...anchorExample, maxAgeSeconds: null }],
    });
  });

  it("treats unknown venue risk tiers as missing evidence for penalty coverage", async () => {
    const summary = await loadHealth([
      publishedRankingsRow(NOW - 300, {
        updatedAt: NOW - 300,
        rankings: [{ id: "usdc-circle", sourceRisk: { sourceRiskPenalty: 1, venueRiskTier: "unknown" } }],
        provenance: healthyYieldProvenance(NOW, 1),
      }),
      ...supplementalFamilyRows(NOW - 3600),
      { key: "yield-coverage-audit", updated_at: NOW - 86400, value: "{}" },
    ]);
    expect(summary.sourceRiskCoverage.fields.venueRiskTier).toMatchObject({ eligibleCount: 1, populatedCount: 0, nullRate: 1 });
    expect(summary.sourceRiskCoverage.fields.sourceRiskPenalty).toMatchObject({ eligibleCount: 1, populatedCount: 0, nullRate: 1 });
  });

  it("rejects fresh non-object ranking cache payloads as missing rankings", async () => {
    for (const value of ["[]", "0", "true", JSON.stringify("text")]) {
      const summary = await loadHealth([
        { key: "yield-rankings", updated_at: NOW - 60, value },
        { key: "yield:supplemental-sources:v1:morpho", updated_at: NOW - 60, value: "[]" },
        { key: "yield-coverage-audit", updated_at: NOW - 60, value: "true" },
      ]);
      expect(summary.rankingStatus).toBe("stale");
      expect(summary.statusImpact).toBe("public-critical");
      expect(summary.rankingCount).toBeNull();
      expect(summary.supplemental.families?.morpho?.sourceCount).toBeNull();
      expect(summary.coverageAudit.manifestMissingCount).toBeNull();
    }
  });

  it("keeps sparse non-ranking signals as admin watch and marks missing rankings public critical", async () => {
    const summary = await loadHealth([], cron("error"));
    expect(summary.status).toBe("stale");
    expect(summary.statusImpact).toBe("public-critical");
    expect(summary.rankingStatus).toBe("stale");
    expect(summary.rankingCount).toBeNull();
    expect(summary.safetyCoverage.status).toBe("unknown");
    expect(summary.supplemental.status).toBe("unknown");
    expect(summary.coverageAudit.status).toBe("unknown");
    expect(summary.sourceRiskCoverage.totalRows).toBe(0);
    expect(summary.latestCronStatus).toBe("error");
  });

  it("classifies low safety coverage and retained benchmark fallback as degraded admin-watch", async () => {
    const summary = await loadHealth([
      publishedRankingsRow(NOW - 300, {
        rankings: [{ id: "usdc-circle" }],
        provenance: healthyYieldProvenance(NOW, 1, {
          safetySnapshot: { kind: "degraded", coverageRatio: 0.5, trackedCount: 2, reason: "low-row-safety-coverage" },
          benchmark: { fetchedAt: NOW - 3 * 3600, ageSeconds: 3 * 3600, source: "risk_free_rates", isFallback: true, fallbackMode: "retained-last-good" },
        }),
      }),
      ...supplementalFamilyRows(NOW - 10 * 3600),
      yieldCacheRow("yield-coverage-audit", NOW - 60 * 86400, emptyYieldAudit()),
    ], cron("degraded"));
    expect(summary.status).toBe("degraded");
    expect(summary.statusImpact).toBe("admin-watch");
    expect(summary.rankingStatus).toBe("healthy");
    expect(summary.safetyCoverage.status).toBe("degraded");
    expect(summary.supplemental.status).toBe("degraded");
    expect(summary.coverageAudit.status).toBe("degraded");
  });

  it("uses fresh per-family supplemental caches without aggregate fallback", async () => {
    const summary = await loadHealth([
      makeEmptyHealthyYieldRow(),
      yieldCacheRow("yield:supplemental-sources:v1", NOW - 20 * 3600, { sourceCount: 20 }),
      ...supplementalFamilyRows(NOW - 1800, 2),
      yieldCacheRow("yield:supplemental-sources:v1:roycoDawn", NOW - 20 * 3600, supplementalPayload(NOW - 20 * 3600)),
      { key: "yield-coverage-audit", updated_at: NOW - 86400, value: "{}" },
    ]);
    expect(summary.supplemental.families).not.toHaveProperty("roycoDawn");
    expect(summary.supplemental).toMatchObject({ status: "healthy", familyCount, freshFamilyCount: familyCount, missingFamilyCount: 0 });
  });

  it("surfaces partial supplemental family health", async () => {
    const summary = await loadHealth([
      makeEmptyHealthyYieldRow(),
      yieldCacheRow("yield:supplemental-sources:v1:morpho", NOW - 1800, supplementalPayload(NOW - 1800, 4)),
      yieldCacheRow("yield:supplemental-sources:v1:beefy", NOW - 20 * 3600, supplementalPayload(NOW - 20 * 3600, 1)),
      { key: "yield-coverage-audit", updated_at: NOW - 86400, value: "{}" },
    ]);
    expect(summary.supplemental.status).toBe("degraded");
    expect(summary.supplemental.freshFamilyCount).toBe(1);
    expect(summary.supplemental.degradedFamilyCount).toBe(1);
    expect(summary.supplemental.staleFamilyCount).toBe(0);
    expect(summary.supplemental.missingFamilyCount).toBe(familyCount - 2);
    expect(summary.supplemental.families?.morpho?.sourceCount).toBe(4);
  });

  it("grades each supplemental family against its own staleness budget", async () => {
    const summary = await loadHealth([
      makeEmptyHealthyYieldRow(),
      ...supplementalFamilyRows(NOW - 1800).filter((row) => row.key !== "yield:supplemental-sources:v1:pendle"),
      yieldCacheRow("yield:supplemental-sources:v1:pendle", NOW - 20 * 3600, supplementalPayload(NOW - 20 * 3600, 3)),
      yieldCacheRow("yield-coverage-audit", NOW - 86400, emptyYieldAudit()),
    ]);
    expect(summary.supplemental.families?.pendle).toMatchObject({ status: "healthy", maxAgeSec: 48 * 3600 });
    expect(summary.supplemental.families?.morpho?.maxAgeSec).toBe(8 * 3600);
    expect(summary.supplemental.status).toBe("healthy");
  });

  it("degrades a family the run outcome retained even while its marker is fresh", async () => {
    const familyRows = supplementalFamilyRows(NOW - 3600);
    const morphoRow = familyRows.find((row) => row.key.endsWith(":morpho"))!;
    const summary = await loadHealth([
      makeEmptyHealthyYieldRow(),
      ...familyRows,
      yieldCacheRow("yield:supplemental-source-run:v1", NOW - 60, {
        version: 1, checkedAt: NOW - 60,
        familyCacheResults: { morpho: "retained-previous", beefy: "published" },
        familySnapshotHashes: { morpho: supplementalFamilySnapshotHash({ value: morphoRow.value!, updatedAt: morphoRow.updated_at }) },
        degradedFamilies: ["morpho"],
      }),
      { key: "yield-coverage-audit", updated_at: NOW - 86400, value: "{}" },
    ]);
    expect(summary.supplemental.degradedFamilies).toEqual(["morpho"]);
    expect(summary.supplemental.families?.morpho).toMatchObject({ status: "degraded", retained: true });
    expect(summary.supplemental.families?.beefy).toMatchObject({ status: "healthy" });
    expect(summary.supplemental.families?.beefy?.retained).toBe(false);
    expect(summary.supplemental.degradedFamilyCount).toBe(1);
    expect(summary.supplemental.freshFamilyCount).toBe(familyCount - 1);
    expect(summary.supplemental.status).toBe("degraded");
  });

  it.each([
    ["pendle", "degraded", false],
    ["aaveV3", "degraded", true],
  ] as const)("keeps %s input quality separate from completed producer status", async (family, expectedStatus, degraded) => {
    const familyRows = supplementalFamilyRows(NOW - 60);
    const familyRow = familyRows.find((row) => row.key.endsWith(`:${family}`))!;
    const summary = await loadHealth([
      ...familyRows,
      yieldCacheRow("yield:supplemental-source-run:v1", NOW - 30, {
        version: 1, checkedAt: NOW - 30,
        familyCacheResults: { [family]: "retained-previous" },
        familySnapshotHashes: { [family]: supplementalFamilySnapshotHash({ value: familyRow.value, updatedAt: familyRow.updated_at }) },
        degradedFamilies: [family],
      }),
    ], cron("ok", 30, {
      quality: {
        degraded,
        reasons: degraded ? [`yield-supplemental:family-degraded:${family}`] : [],
        advisoryReasons: family === "pendle" ? ["yield-supplemental:family-degraded:pendle"] : [],
      },
    }));
    expect(summary.latestCronStatus).toBe("ok");
    expect(summary.supplemental.status).toBe(expectedStatus);
    expect(summary.supplemental.families?.[family]).toMatchObject({ status: "degraded", retained: true });
  });

  it("reports a fresh non-fallback USD feed with proxy-selecting rows as healthy", async () => {
    const usd = benchmarkMeta("USD", "fred-dgs3mo", {
      label: "USD 3M T-Bill", rate: 3.95, recordDate: isoDay(2 * 86400), fetchedAt: NOW - 59_920,
    });
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: liveShapeRankings(liveShapeSourceRows()),
      benchmarks: { USD: usd, EUR: { ...usd, key: "EUR", currency: "EUR", source: "ecb-estr" } },
      provenance: healthyYieldProvenance(NOW, 157),
    });
    expect(summary.benchmarkRegistry.benchmarks.USD).toMatchObject({
      status: "healthy", rowCount: 137, fallbackSelectionRowCount: 4, proxySelectionRowCount: 4,
    });
    expect(summary.benchmarkRegistry.status).toBe("healthy");
  });

  it("returns a null coverage ratio when no row can carry the field", async () => {
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: [{
        id: "usdy-ondo", dataSource: "price-derived", apyBase: 4, apyReward: null,
        sourceRisk: { sourceRiskPenalty: 1, sourceAgeSeconds: 60, observationCount30d: 4, deploymentPlace: "price-derived" },
      }],
      provenance: healthyYieldProvenance(NOW, 1),
    });
    expect(summary.sourceRiskCoverage.fields.rewardShare.coverageRatio).toBeNull();
    expect(summary.sourceRiskCoverage.fields.sourceDepthRatio.eligibleCount).toBe(0);
    expect(summary.sourceRiskCoverage.fields.venueRiskTier.coverageRatio).toBeNull();
  });

  it("requires two evidence families for penalty coverage and a populated field for sourceRisk", async () => {
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: [
        { id: "one-family", dataSource: "defillama", sourceRisk: { sourceRiskPenalty: 1.2, sourceAgeSeconds: 90 } },
        { id: "empty-risk", dataSource: "protocol-api", sourceRisk: {}, altSources: [makeAltYieldSource()] },
      ],
      provenance: healthyYieldProvenance(NOW, 2),
    });
    expect(summary.sourceRiskCoverage.fields.sourceRiskPenalty.populatedCount).toBe(0);
    expect(summary.sourceRiskCoverage.fields.sourceAgeSeconds).toMatchObject({
      eligibleCount: 1, ineligibleCount: 2, nullCount: 1, coverageRatio: 0, altEligibleCount: 0,
    });
    expect(summary.sourceRiskCoverage.rowsWithSourceRisk).toBe(1);
  });

  it("rejects a published benchmark key outside the response schema", async () => {
    const summary = await loadHealth([yieldCacheRow("yield-rankings", NOW, {
      ...publishedRankings(NOW), rankings: [{ ...makeYieldRanking(), benchmarkKey: "XYZ" }],
    })]);
    expect(summary).toMatchObject({ rankingUnavailableReason: "rankings-malformed", statusImpact: "public-critical" });
  });

  it("reports fetched-but-unused keys without degrading", async () => {
    const summary = await summarizeRankings({
      updatedAt: NOW - 300,
      rankings: [{ id: "usdc-circle", benchmarkKey: "USD" }],
      benchmarks: {
        USD: benchmarkMeta("USD", "feed-usd", { recordDate: isoDay(86400) }),
        CAD: benchmarkMeta("CAD", "feed-cad", { recordDate: isoDay(42 * 86400) }),
      },
      provenance: healthyYieldProvenance(NOW, 2),
    });
    expect(summary.benchmarkRegistry.benchmarks.USD?.status).toBe("healthy");
    expect(summary.benchmarkRegistry.unusedBenchmarkKeys).toEqual([expect.objectContaining({ key: "CAD", source: "feed-cad" })]);
    expect(summary.benchmarkRegistry.unusedBenchmarkKeys?.[0]?.recordAgeSec).toBeGreaterThan(41 * 86400);
    expect(summary.benchmarkRegistry.unknownKeys).toEqual([]);
    expect(summary.benchmarkRegistry.unknownKeyRowCount).toBe(0);
    expect(summary.benchmarkRegistry.status).toBe("healthy");
  });

  it("classifies ranking freshness on the public yield-data 3x/6x producer grace bands", async () => {
    const interval = CRON_INTERVALS["sync-yield-data"];
    for (const [ageSec, expected] of [
      [interval * 3, "healthy"], [interval * 3 + 60, "degraded"],
      [interval * 6, "degraded"], [interval * 6 + 60, "stale"],
    ] as const) {
      const summary = await summarizeRankings({
        updatedAt: NOW - ageSec, rankings: [{ id: "usdc-circle" }], provenance: healthyYieldProvenance(NOW, 1),
      }, { rankingAge: ageSec });
      expect(`${ageSec}:${summary.rankingStatus}`).toBe(`${ageSec}:${expected}`);
    }
  });

  it.each([
    [150, 100, "healthy"],
    [151, 100, "degraded"],
    [150, 101, "degraded"],
  ])("grades unresolved pre-truncation counts (%i/%i) as %s", async (headline, recommendations, status) => {
    const summary = await loadHealth([yieldCacheRow("yield-coverage-audit", NOW - 600, emptyYieldAudit({
      manifestMissingCount: 200, nativeExactPoolRecommendationCount: 10, deadCuratedPinCount: 1,
      operatorReviewSummary: { visibleHeadlineGapCount: headline, visibleRecommendationCandidateCount: recommendations },
      queueTotals: { byKind: { "manifest-missing": 6 }, suppressedItemCount: 4, truncated: true },
      operatorQueue: { persistence: "durable", allowedActions: ["accept", "watch"], headlineGaps: [], recommendationCandidates: [] },
    }))]);
    expect(summary.coverageAudit.status).toBe(status);
    expect(summary.coverageAudit.headlineGapCount).toBe(headline);
    expect(summary.coverageAudit.recommendationCandidateCount).toBe(recommendations);
    expect(summary.coverageAudit.queueBudgetBasis).toBe("post-disposition");
    expect(summary.coverageAudit.queueTotals).toEqual({
      byKind: { "manifest-missing": 6 }, byKindScope: "published-sample",
      totalItemCount: null, publishedItemCount: null, truncatedItemCount: null, suppressedItemCount: 4, truncated: true,
    });
    expect(summary.coverageAudit.allowedActions).toEqual(["accept", "watch"]);
    expect(summary.coverageAudit.queueDisplayOnly).toBe(true);
  });

  it("marks legacy raw detector counts as the budget fallback", async () => {
    const summary = await loadHealth([yieldCacheRow("yield-coverage-audit", NOW - 600, emptyYieldAudit({ manifestMissingCount: 151 }))]);
    expect(summary.coverageAudit).toMatchObject({ status: "degraded", headlineGapCount: 151, queueBudgetBasis: "raw-detectors" });
  });

  it.each([
    { label: "degrades when part of the run persisted no PYS inputs", meta: { publicationStats: { pysInputsPersistedCount: 100, pysInputsNullCount: 57 } }, expected: { status: "degraded", persistedCount: 100, nullCount: 57, nullRate: 0.3631 }, topStatus: "degraded" },
    { label: "reports healthy PYS inputs from publicationStats", meta: { publicationStats: { pysInputsPersistedCount: 242, pysInputsNullCount: 0 } }, expected: { status: "healthy", persistedCount: 242, nullCount: 0, nullRate: 0 }, topStatus: null },
    { label: "keeps PYS inputs unknown when no counters published", meta: { cacheWriteSkipped: "stale-inputs" }, expected: { status: "unknown", persistedCount: null, nullCount: null, nullRate: null }, topStatus: null },
  ])("PYS input health: $label", async ({ meta, expected, topStatus }) => {
    const summary = await loadHealth([publishedRankingsRow(NOW - 300, {
      updatedAt: NOW - 300, rankings: [{ id: "usdc-circle" }], provenance: healthyYieldProvenance(NOW, 1),
    })], cron("ok", 120, meta));
    expect(summary.pysInputs).toMatchObject(expected);
    if (topStatus) expect(summary.status).toBe(topStatus);
  });

  it.each([
    { pysInputsPersistedCount: 10 },
    { pysInputsNullCount: 0 },
    { pysInputsPersistedCount: -1, pysInputsNullCount: 0 },
    { pysInputsPersistedCount: 1.5, pysInputsNullCount: 0 },
    { pysInputsPersistedCount: 0, pysInputsNullCount: 0 },
  ])("keeps incomplete or unmeasurable publisher counters unknown: %j", async (publicationStats) => {
    const summary = await loadHealth([], cron("ok", 120, { publicationStats }));
    expect(summary.pysInputs).toMatchObject({ status: "unknown", nullRate: null, sourceRunStartedAt: NOW - 120 });
  });

  it("surfaces a publish-time-snapshot safety fallback and its stale-coherent expiry", async () => {
    const loadWithAge = (ageSec: number) => loadSafetyHydration(null, ageSec, ageSec, {
      rankings: [{ id: "usdc-circle" }], run: cron(),
      extraSafety: { coverageRatio: 1, coveredCount: 1, trackedCount: 1, reason: null },
    });
    expect((await loadWithAge(3600)).liveSafetyHydration).toMatchObject({
      status: "degraded", reason: "v9-snapshot-unavailable", fallback: "publish-time-snapshot",
    });
    expect((await loadWithAge(YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC + 3600)).liveSafetyHydration).toMatchObject({
      status: "stale", fallback: null,
    });
  });

  it("never falls back on malformed canonical index evidence even with fresh stamped clocks", async () => {
    const summary = await loadSafetyHydration({ score_index: "{" }, 10);
    expect(summary.liveSafetyHydration).toMatchObject({ status: "stale", reason: "safety-score-index-invalid", fallback: null });
  });

  it("expires safety independently of a refreshed ranking cache", async () => {
    const summary = await loadSafetyHydration(null, 10, 86401);
    expect(summary.liveSafetyHydration).toMatchObject({ status: "stale", fallback: null, cachedAgeSec: 10, safetyAgeSec: 86401 });
  });

  it.each([false, true])("shares the original current/held safety deadline with serving (held=%s)", async (held) => {
    const identity = SafetyScoreV9PublicationIdentitySchema.parse(stampedSafetyIdentity());
    const active = vi.spyOn(scoreIndex, "loadActiveSafetyScoreIndex");
    try {
      for (const age of [-1, 86401, 86400]) {
        const publishedAt = NOW - age;
        const snapshot: scoreIndex.SafetyScoreGradeSnapshot = {
          lifecycle: "active", safetyScoreIdentity: identity, methodology: { version: identity.methodologyVersion },
          asOfSec: publishedAt - 30, updatedAt: publishedAt, completeness: { expectedCount: 0 }, cards: [],
          publicationHealth: { schemaVersion: 2, status: held ? "held" : "current",
            acceptedPublicationGenerationId: identity.publicationGenerationId, acceptedAtSec: publishedAt,
            attemptedAtSec: NOW, heldSinceSec: held ? NOW : null, reasons: held ? [{ code: "dex-stale" }] : [] },
        };
        active.mockResolvedValue(held ? { kind: "held", reason: "v9-publication-held", detail: "held", snapshot } : { kind: "v9", snapshot });
        const summary = await loadHealth([publishedRankingsRow(NOW - 10, {
          rankings: [], provenance: healthyYieldProvenance(NOW, 1, { safetySnapshot: { safetyScoreIdentity: identity, publishedAt } }),
        })], null);
        expect(summary.liveSafetyHydration).toMatchObject({
          status: age === 86400 ? held ? "degraded" : "healthy" : "stale",
          fallback: held && age === 86400 ? "publish-time-snapshot" : null,
          safetyPublishedAt: publishedAt,
        });
        if (!held && age !== 86400) expect(summary.liveSafetyHydration?.reason).toBe("safety-publication-clock-out-of-budget");
      }
      const summary = await loadHealth([publishedRankingsRow(NOW - 100000, {
        rankings: [], provenance: healthyYieldProvenance(NOW, 1, { safetySnapshot: { safetyScoreIdentity: identity, publishedAt: NOW - 100000 } }),
      })], null);
      expect(summary.liveSafetyHydration?.status).toBe(held ? "stale" : "healthy");
    } finally {
      active.mockRestore();
    }
  });
});

describe("yield benchmark and supplemental run-outcome evidence boundaries", () => {
  it("does not attribute a previous run's degraded outcome to a replacement family row", async () => {
    const retainedMorphoRow = yieldCacheRow(getYieldSupplementalFamilyCacheKey("morpho"), NOW - 2 * 3600, supplementalPayload(NOW - 2 * 3600, 2));
    const replacementMorphoRow = yieldCacheRow(getYieldSupplementalFamilyCacheKey("morpho"), NOW - 120, supplementalPayload(NOW - 120, 3));
    const siblingFamilyRows = SUPPLEMENTAL_SOURCE_FAMILY_KEYS
      .filter((family) => family !== "morpho")
      .map((family) => yieldCacheRow(getYieldSupplementalFamilyCacheKey(family), NOW - 1800, supplementalPayload(NOW - 1800, 3, family)));
    const familyCacheResults = Object.fromEntries(
      SUPPLEMENTAL_SOURCE_FAMILY_KEYS.map((family) => [family, "published"]),
    ) as Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>;
    familyCacheResults.morpho = "retained-previous";

    const summary = await loadHealth([
      makeEmptyHealthyYieldRow(),
      ...siblingFamilyRows,
      replacementMorphoRow,
      {
        key: getYieldSupplementalRunOutcomeCacheKey(),
        updated_at: NOW - 600,
        value: buildYieldSupplementalRunOutcome(
          familyCacheResults, ["morpho"], NOW - 600, { morpho: "fetch-failed" },
          { morpho: supplementalFamilySnapshotHash({ value: retainedMorphoRow.value, updatedAt: retainedMorphoRow.updated_at }) }),
      },
      yieldCacheRow("yield-coverage-audit", NOW - 86400, emptyYieldAudit()),
    ], null);
    expect(summary.supplemental.families?.morpho).toMatchObject({ status: "healthy", retained: false, sourceCount: 3 });
    expect(summary.supplemental.degradedFamilies).toEqual([]);
    expect(summary.supplemental.degradedFamilyCount).toBe(0);
    expect(summary.supplemental.status).toBe("healthy");
  });

  it("does not claim registry keys were fetched but unused when the published rows are unreadable", async () => {
    const summary = await loadHealth([yieldCacheRow("yield-rankings", NOW - 300, {
      ...publishedRankings(NOW - 300), rankings: null, benchmarks: { USD: benchmarkMeta("USD", "fred-dgs3mo") },
    })], null);
    expect(summary.rankingUnavailableReason).toBe("rankings-malformed");
    expect(summary.benchmarkRegistry.status).toBe("unknown");
    expect(summary.benchmarkRegistry.unusedBenchmarkKeys ?? []).toEqual([]);
  });

  it("reports the holiday-adjusted CETES bound for a legacy entry", async () => {
    const deadline = Date.parse("2026-04-02T12:00:00Z") / 1000;
    const placement = { ...benchmarkMeta("MXN", "banxico-cetes"), key: undefined, recordDate: "2026-03-26",
      fetchedAt: deadline - 60, maxRecordAgeSec: 5 * 86400 };
    for (const now of [deadline, deadline + 1]) {
      const summary = await loadYieldHealthSummary(makeDb([publishedRankingsRow(deadline, {
        updatedAt: deadline, rankings: [{ id: "cetes-etherfuse", benchmarkKey: "MXN" }], benchmarks: { USD: benchmarkMeta("USD", "fred-dgs3mo"), MXN: placement },
      })]), now, {});
      expect(summary.benchmarkRegistry.benchmarks.MXN).toMatchObject({
        maxRecordAgeSec: 7.5 * 86400, status: now === deadline ? "healthy" : "stale",
      });
    }
  });

  it("lists only fetched registry entries as unused, never the empty registry slots", async () => {
    const nullSlots = Object.fromEntries(
      ["USD_EFFR", "EUR", "CHF", "JPY", "MXN", "BRL", "AUD", "CAD", "RUB", "TRY", "SGD"].map((k) => [k, null]),
    );
    const summary = await loadHealth([publishedRankingsRow(NOW - 300, {
      updatedAt: NOW - 300,
      rankings: [{ id: "usdc-circle", benchmarkKey: "USD" }],
      benchmarks: { USD: benchmarkMeta("USD", "fred-dgs3mo"), GBP: benchmarkMeta("GBP", "boe-sonia"), ...nullSlots },
      provenance: healthyYieldProvenance(NOW, 1, { benchmark: benchmarkMeta("USD", "fred-dgs3mo") }),
    })], null);
    expect(summary.benchmarkRegistry.status).toBe("healthy");
    expect(summary.benchmarkRegistry.usedBenchmarkCount).toBe(1);
    expect(summary.benchmarkRegistry.unusedBenchmarkKeys?.map((entry) => entry.key)).toEqual(["GBP"]);
  });

  it("admits a mode=non-dl coverage audit round-tripped through SQLite while keeping unavailable DL counts null", async () => {
    vi.useFakeTimers();
    const nowSec = NOW;
    vi.setSystemTime(nowSec * 1000);
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const insertCache = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
      const rankingsPayload = {
        ...publishedRankings(nowSec - 120),
        rankings: ACTIVE_YIELD_BEARING_STABLECOINS.map((coin) => makeYieldRanking({
          id: coin.id,
          dataSource: "onchain",
          sourceTvlUsd: 20_000_000,
          sourceRisk: {
            venueProtocol: "ethena",
            sourceRiskScore: 10,
            sourceRiskPenalty: 1.0,
            sourceDepthRatio: 0.2,
            rewardShare: 0,
            sourceAgeSeconds: 120,
            observationCount30d: 20,
            venueRiskTier: "low",
          },
          provenance: makeYieldProvenance({
            sourceKey: `onchain:${coin.id}`,
            sourceObservedAt: nowSec - 120,
            comparisonAnchorObservedAt: nowSec - 28 * 86_400,
          }),
        })),
        provenance: healthyYieldProvenance(nowSec, ACTIVE_YIELD_BEARING_STABLECOINS.length),
      };
      insertCache.run("yield-rankings", JSON.stringify(rankingsPayload), nowSec - 120);

      const familyHashes: Partial<Record<SupplementalSourceFamilyKey, string>> = {};
      const familyCacheResults = {} as Record<SupplementalSourceFamilyKey, SupplementalFamilyCacheResult>;
      for (const family of SUPPLEMENTAL_SOURCE_FAMILY_KEYS) {
        const value = JSON.stringify(supplementalPayload(nowSec - 60, 4, family));
        insertCache.run(getYieldSupplementalFamilyCacheKey(family), value, nowSec - 60);
        familyHashes[family] = supplementalFamilySnapshotHash({ value, updatedAt: nowSec - 60 });
        familyCacheResults[family] = "published";
      }
      insertCache.run(
        getYieldSupplementalRunOutcomeCacheKey(),
        buildYieldSupplementalRunOutcome(familyCacheResults, [], nowSec - 60, {}, familyHashes),
        nowSec - 60,
      );

      const auditResult = await runNonDlYieldCoverageAudit({ db });
      expect(auditResult.status).toBe("ok");

      const summary = await loadYieldHealthSummary(db, nowSec, { "sync-yield-data": cron("ok", 60) });
      expect(summary.rankingStatus).toBe("healthy");
      expect(summary.coverageAudit.unavailableReason).toBeNull();
      expect(summary.coverageAudit.status).toBe("healthy");
      expect(summary.coverageAudit.manifestMissingCount).toBe(0);
      expect(summary.coverageAudit.yieldBearingMissingFromRankingsCount).toBe(0);
      expect(summary.coverageAudit.venueRiskConfigMissingCount).toBe(0);
      expect(typeof summary.coverageAudit.staleVenueRiskScoreCount).toBe("number");
      // ADR-28: DL-only counts stay null when DL pools were not audited, never fabricated as 0.
      expect(summary.coverageAudit.unmatchedHighTvlPoolCount).toBeNull();
      expect(summary.coverageAudit.missingProtocolCount).toBeNull();
      expect(summary.coverageAudit.nativeExactPoolRecommendationCount).toBeNull();
      expect(summary.coverageAudit.sourceFamilyAdapterRecommendationCount).toBeNull();
      expect(summary.coverageAudit.lendingAllowlistRecommendationCount).toBeNull();
      expect(summary.coverageAudit.staleAutoLendingOverrideCount).toBeNull();
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it("treats mode=non-dl coverage audit payloads without poolMeta as healthy", async () => {
    const summary = await loadHealth([
      publishedRankingsRow(NOW, { rankings: [] }),
      yieldCacheRow("yield-coverage-audit", NOW - 300, {
        mode: "non-dl",
        dlPoolChecksSkipped: true,
        manifestMissingIds: [],
        yieldBearingMissingFromRankings: [],
        venueRiskConfigMissing: [],
        staleVenueRiskScores: [],
        supplementalInventory: { healthyCount: familyCount, findings: [] },
        anchorHygiene: [],
        lifecycleReviews: [],
        operatorQueue: {
          persistence: "durable",
          promotionMode: "human-reviewed",
          allowedActions: AUDIT_QUEUE_ACTIONS,
          headlineGaps: [],
          recommendationCandidates: [],
          suppressedItemCount: 0,
        },
      }),
    ]);
    expect(summary.coverageAudit).toMatchObject({
      status: "healthy",
      unavailableReason: null,
      dlPoolChecksSkipped: true,
      unmatchedHighTvlPoolCount: null,
      missingProtocolCount: null,
    });
  });

  it("rejects malformed mode=non-dl or unknown-mode coverage audit payloads as coverage-audit-malformed", async () => {
    for (const payload of [
      { mode: "non-dl", manifestMissingIds: [], yieldBearingMissingFromRankings: [], venueRiskConfigMissing: [], staleVenueRiskScores: [] },
      { mode: "non-dl", manifestMissingIds: [], yieldBearingMissingFromRankings: [], venueRiskConfigMissing: [], staleVenueRiskScores: [], supplementalInventory: { healthyCount: 0, findings: [] }, anchorHygiene: [], lifecycleReviews: [], unmatchedHighTvlPoolCount: "bad" },
      { mode: "bogus", ...emptyYieldAudit() },
    ]) {
      const summary = await loadHealth([
        publishedRankingsRow(NOW, { rankings: [] }),
        yieldCacheRow("yield-coverage-audit", NOW, payload),
      ], null);
      expect(summary.coverageAudit).toMatchObject({
        status: "unknown",
        unavailableReason: "coverage-audit-malformed",
      });
    }
  });
});
