import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { supplementalFamilySnapshotHash } from "../../lib/yield-cache-readers";
import { COMPOUND_V3_COMETS } from "../../lib/yield-config/family-registry";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";

const lifecycleFixture = vi.hoisted(() => ({
  coins: undefined as Array<{ id: string; symbol: string }> | undefined,
  registry: undefined as Record<string, YieldAdapterLifecycleEntry> | undefined,
}));
vi.mock("@shared/lib/tracked-stablecoin-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/lib/tracked-stablecoin-utils")>();
  return {
    ...actual,
    get ACTIVE_YIELD_BEARING_STABLECOINS() {
      return lifecycleFixture.coins ?? actual.ACTIVE_YIELD_BEARING_STABLECOINS;
    },
  };
});
vi.mock("../../lib/yield-config/yield-config-rate-sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/yield-config/yield-config-rate-sources")>();
  return {
    ...actual,
    get YIELD_ADAPTER_LIFECYCLE() {
      return lifecycleFixture.registry ?? actual.YIELD_ADAPTER_LIFECYCLE;
    },
  };
});
vi.mock("../../lib/cron-logger", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/cron-logger")>(),
  logCronEvent: vi.fn(),
}));

vi.mock("../yield-sync/sources-dl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-dl")>();

  return {
    ...actual,
    loadDlStablecoinPools: vi.fn(),
  };
});
vi.mock("../../lib/db-cache", () => ({
  getCache: vi.fn(),
  getCaches: vi.fn(async () => new Map()),
  setCache: vi.fn(),
}));
vi.mock("../../lib/safety-scores", () => ({
  computeSafetyScoresSnapshot: vi.fn(),
}));

import { getCache, getCaches, setCache } from "../../lib/db-cache";
import { computeSafetyScoresSnapshot } from "../../lib/safety-scores";
import { logCronEvent } from "../../lib/cron-logger";
import type { CronProgressUpdate } from "../../lib/cron-logger";
import {
  auditExplicitYieldPools,
  auditLifecycleReviews,
  auditManifestAndRankingCompleteness,
  auditOnchainAnchorHygiene,
  auditSupplementalInventory,
  buildCoverageAuditOperatorQueue,
  buildNonDlCoverageAuditSummary,
  identifyCoverageGaps,
  identifyDeadCuratedPins,
  identifyStaleAutoLendingOverrides,
  isHighConfidenceProtocolCategory,
} from "../yield-coverage-audit/detectors";
import {
  runNonDlYieldCoverageAudit,
  runYieldCoverageAudit,
  summarizeAdapterLifecycle,
} from "../yield-coverage-audit";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../../lib/yield-config/yield-config-explicit-pools";
import { AUTO_LENDING_POOL_MAP } from "../../lib/yield-config/yield-config-lending-protocols";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { loadDlStablecoinPools } from "../yield-sync/sources-dl";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import type { YieldAdapterLifecycleEntry } from "../../lib/yield-config/yield-config-registry";
import type { DlPool } from "../yield-sync/types";
import { applyYieldReviewLedger, buildYieldCoverageEvidenceFingerprint } from "../yield-coverage-audit/review-ledger";
import type { ReviewLedger } from "@shared/types/review-ledgers";
import { makeDlYieldPool } from "./yield-resolve.test-support";
import { makeWorkerReportCardsV9Response } from "../../test-helpers/report-cards-v9";
import type { PublishedSafetyScoresResultMap } from "../../lib/safety-scores";
import { findStaleVenueRiskScores, type StaleVenueRiskScore } from "@shared/lib/yield-source-risk-registry";

function degradedSafetyFixture(reason: string) {
  return { kind: "degraded" as const, mode: "map" as const, coveredCount: 0, trackedCount: null, coverageRatio: null,
    reason, scores: new Map(), source: "safety-score-v9-publication" as const, safetyScoreIdentity: null,
    publicationGenerationId: null, methodologyVersion: null, publishedAt: null };
}

function dexCacheMeta(poolCount: number) {
  return { mode: "dex-cache" as const, updatedAt: 1_774_526_300, ageSeconds: 100, poolCount, fallbackMode: null };
}

const ledger = vi.hoisted((): ReviewLedger => ({ schemaVersion: 1, domain: "yield", lastQuarterlyReviewAt: null, entries: {} }));
vi.mock("@shared/data/yield/review-ledger.json", () => ({ default: ledger }));

function watch(item: Parameters<typeof buildYieldCoverageEvidenceFingerprint>[0], now = Date.now()) {
  ledger.entries = { [item.id]: {
    status: "watched", trigger: "Review changed pool evidence", reason: "Checked pool identity",
    decidedAt: new Date(now).toISOString(), evidenceFingerprint: buildYieldCoverageEvidenceFingerprint(item),
    nextReviewAt: new Date(now + 3600000).toISOString(), expiresAt: new Date(now + 7200000).toISOString(),
  } };
}
const EMPTY_RANKINGS = '{"rankings":[]}';
// A measured zero supply, and a protocol without a category.
const freshZeroRow = () => ({ value: '[{"id":"x","slug":"x","circulating":{"peggedUSD":0}}]', updatedAt: Math.floor(Date.now() / 1000) });

const mockLoadDlStablecoinPools = vi.mocked(loadDlStablecoinPools);
const mockGetCache = vi.mocked(getCache);
const mockGetCaches = vi.mocked(getCaches);
const mockSetCache = vi.mocked(setCache);
const mockComputeSafetyScoresSnapshot = vi.mocked(computeSafetyScoresSnapshot);

function successfulSafetySnapshot(): PublishedSafetyScoresResultMap {
  const { safetyScoreIdentity } = makeWorkerReportCardsV9Response();
  return {
    kind: "ok",
    mode: "map",
    coveredCount: 1,
    trackedCount: 1,
    coverageRatio: 1,
    scores: new Map([["dllr-sovryn", { score: 49, grade: "D" }]]),
    source: "safety-score-v9-publication",
    safetyScoreIdentity,
    publicationGenerationId: safetyScoreIdentity.publicationGenerationId,
    methodologyVersion: safetyScoreIdentity.methodologyVersion,
    publishedAt: Math.floor(Date.now() / 1000),
  };
}

// A live lending pool: the coverage gates key off a flat, non-null APY triple, so
// every candidate fixture carries the same 4% base unless a case varies it.
function lendingPool(overrides: Partial<DlPool> & { pool: string; project: string }): DlPool {
  return makeDlYieldPool({ apy: 4, apyBase: 4, apyMean30d: 4, ...overrides });
}

function protocolBasket(project: string, thirdSymbol: string, thirdTvlUsd: number, firstPool = 1): DlPool[] {
  return [
    lendingPool({ pool: `p${firstPool}`, project, symbol: "USDC", tvlUsd: 4_000_000 }),
    lendingPool({ pool: `p${firstPool + 1}`, project, symbol: "USDT", tvlUsd: 4_000_000, apy: 3.5, apyBase: 3.5, apyMean30d: 3.5 }),
    makeDlYieldPool({ pool: `p${firstPool + 2}`, project, chain: "Arbitrum", symbol: thirdSymbol, tvlUsd: thirdTvlUsd }),
  ];
}

afterEach(() => {
  ledger.entries = {};
  mockLoadDlStablecoinPools.mockReset();
  mockGetCache.mockReset();
  mockSetCache.mockReset();
  mockComputeSafetyScoresSnapshot.mockReset();
  vi.mocked(logCronEvent).mockClear();
  lifecycleFixture.coins = undefined;
  lifecycleFixture.registry = undefined;
  vi.useRealTimers();
});

function inferExpectedProtocolLabel(project: string): string {
  return project
    .split(/[-_.]+/u)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

/** One newly listed USDC lending pool in a fresh DEX-cache read. */
function mockNewUsdcLenderPool(): void {
  mockLoadDlStablecoinPools.mockResolvedValue({
    pools: [lendingPool({ pool: "new-usdc", project: "new-lender", symbol: "USDC", tvlUsd: 12_000_000 })],
    meta: dexCacheMeta(1),
  });
}

describe("buildProtocolCategoryLookupFromCachePayload", () => {
  it("accepts the allowed lending categories for high-confidence recommendations", () => {
    expect(isHighConfidenceProtocolCategory("Lending")).toBe(true);
    expect(isHighConfidenceProtocolCategory("CDP")).toBe(true);
    expect(isHighConfidenceProtocolCategory("RWA Lending")).toBe(true);
    expect(isHighConfidenceProtocolCategory("Uncollateralized Lending")).toBe(true);
    expect(isHighConfidenceProtocolCategory("Yield Aggregator")).toBe(false);
    expect(isHighConfidenceProtocolCategory(null)).toBe(false);
  });
});

const mockSafetySnapshot = () => mockComputeSafetyScoresSnapshot.mockResolvedValue(successfulSafetySnapshot());

/** Serves the audit's cache reads. A bare string is a payload read 100 s ago; an unlisted key is missing. */
function mockCaches(rows: Record<string, string | { value: string; updatedAt: number } | undefined>) {
  mockGetCache.mockImplementation(async (_db, key) => {
    const row = rows[key];
    return typeof row === "string" ? { value: row, updatedAt: 1_774_526_300 } : row ?? null;
  });
}

const metadataOf = (result: { metadata?: string | null }) => JSON.parse(result.metadata ?? "{}");
const publishedReport = () => JSON.parse(String(mockSetCache.mock.calls.find((call) => call[1] === "yield-coverage-audit")?.[2]));

/** An audit that defers before publishing anything. */
async function expectDeferred(metadata: Record<string, unknown>, db = mockD1()) {
  const result = await runYieldCoverageAudit(db);
  expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
  expect(metadataOf(result)).toMatchObject(metadata);
  expect(mockSetCache).not.toHaveBeenCalled();
}

describe("coverage detector pre-cap cohorts", () => {
  it("omits former sBOLD pools from native recommendations despite positive APY", () => {
    const held = lendingPool({
      pool: "dac71f4f-7b97-463a-b19f-9796c56c21f1", project: "liquity-v2", symbol: "sBOLD", tvlUsd: 6_000_000,
    });
    const gaps = identifyCoverageGaps([held, { ...held, pool: "other-sbold-pool" }], new Set());
    expect(gaps.nativeExactPoolRecommendations.flatMap(({ poolIds }) => poolIds)).toEqual(["other-sbold-pool"]);
  });

  it("keeps all 25 lending and venue candidates until durable review and publication", async () => {
    const projects = Array.from({ length: 25 }, (_, i) => `uncurated-lender-${i}`);
    const pools = projects.map((project, i) => lendingPool({ pool: `uncurated-pool-${i}`,
      project, symbol: "USDC", tvlUsd: 10_000_000 }));
    const publishedRows = projects.map((project, i) => ({
      stablecoinId: `coin-${i}`, venueProtocol: `unreviewed-${project}`, sourceKey: `protocol-api:${project}`,
      sourceTvlUsd: 10_000_000,
    }));
    const gaps = identifyCoverageGaps(pools, new Set(), undefined,
      new Map(projects.map((project) => [project, "Lending"])), { publishedVenueRows: publishedRows });
    expect(gaps.lendingAllowlistRecommendations).toHaveLength(25);
    expect(gaps.venueRiskConfigMissing).toHaveLength(25);
    const candidates = buildCoverageAuditOperatorQueue({ gaps, manifestMissingIds: [],
      yieldBearingMissingFromRankings: [], staleVenueRiskScores: [] });
    expect(candidates.recommendationCandidates.filter((item) => item.kind === "lending-allowlist")).toHaveLength(25);
    expect(candidates.recommendationCandidates.filter((item) => item.kind === "venue-risk-config-missing")).toHaveLength(25);

    mockLoadDlStablecoinPools.mockResolvedValue({ pools,
      meta: dexCacheMeta(pools.length) });
    mockCaches({
      stablecoins: freshZeroRow(),
      "yield-rankings": JSON.stringify({ rankings: publishedRows.map((row) => ({
        id: row.stablecoinId, sourceTvlUsd: row.sourceTvlUsd,
        sourceRisk: { venueProtocol: row.venueProtocol }, provenance: { sourceKey: row.sourceKey },
      })) }),
      "defillama-protocols": JSON.stringify({ protocols: projects.map((slug) => ({ slug, category: "Lending" })) }),
    });
    mockSafetySnapshot();
    const db = mockD1();
    await runYieldCoverageAudit(db);
    const report = publishedReport();
    expect(report.lendingAllowlistRecommendationCount).toBe(25);
    expect(report.venueRiskConfigMissingCount).toBe(25);
    expect(report.lendingAllowlistRecommendations).toHaveLength(20);
    expect(report.venueRiskConfigMissing).toHaveLength(20);
    expect(report.queueTotals.totalItemCount).toBe(report.queueTotals.publishedItemCount + report.queueTotals.truncatedItemCount);
    expect(report.queueTotals.byKind["lending-allowlist"]).toBe(25);
    expect(report.queueTotals.byKind["venue-risk-config-missing"]).toBe(25);
    expect(db.getHistory()).toEqual([]);
    const suppressed = candidates.recommendationCandidates.filter((item) => item.kind === "lending-allowlist").at(-1)!;
    const now = Date.now();
    watch(suppressed, now);
    const summary = (ms: number) => applyYieldReviewLedger(candidates, now + ms, 20).summary;
    expect(summary(-1).suppressedItemCount).toBe(0);
    expect(summary(3600000).reviewDueCount).toBe(1);
    expect(summary(7200000).expiredCount).toBe(1);
    watch({ ...suppressed, project: "different-project" }, now);
    expect(summary(1000).evidenceChangedCount).toBe(1);
    watch(suppressed);
    await runYieldCoverageAudit(db);
    const reviewWrites = mockSetCache.mock.calls.filter((call) => call[1] === "yield-coverage-audit");
    const reviewed = JSON.parse(String(reviewWrites[reviewWrites.length - 1]?.[2]));
    expect(reviewed.queueTotals.suppressedItemCount).toBe(1);
    expect(reviewed.queueTotals.byKind["lending-allowlist"]).toBe(24);
    expect(reviewed.queueTotals.totalItemCount).toBe(report.queueTotals.totalItemCount - 1);
    expect(reviewed.queueTotals.totalItemCount).toBe(reviewed.queueTotals.publishedItemCount + reviewed.queueTotals.truncatedItemCount);
  });
});

describe("runYieldCoverageAudit", () => {
  it.each(["http-410", "disabled", "direct-fetch-short"])("publishes independent checks when DL pools are unavailable (%s)", async (fallbackMode) => {
    const disabled = fallbackMode === "disabled";
    mockLoadDlStablecoinPools.mockResolvedValue({ pools: [], meta: {
      mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode,
    } });
    mockCaches({ "yield-rankings": EMPTY_RANKINGS, stablecoins: freshZeroRow() });
    mockGetCaches.mockResolvedValueOnce(new Map());
    mockSafetySnapshot();
    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]), undefined, undefined, disabled);
    expect(result.status).toBe(disabled ? "ok" : "degraded");
    expect(metadataOf(result)).toMatchObject({ dlPoolChecksSkipped: true, advisoryReasons: ["dl-pool-checks-skipped"],
      reason: disabled ? "non-dl-coverage-audit-completed" : `dl-pools:${fallbackMode}` });
    const report = publishedReport();
    expect(report).toMatchObject({ dlPoolChecksSkipped: true, deadCuratedPinCount: null, totalDlPools: null,
      staleAutoLendingOverrideCount: null, ineligibleExplicitPoolCount: null, unmatchedHighTvlPoolCount: null,
      venueRiskConfigMissingCount: expect.any(Number), staleVenueRiskScoreCount: expect.any(Number) });
    expect(report.yieldBearingMissingFromRankings.length).toBeGreaterThan(0);
  });

  it.each([
    ["missing", null, 0],
    ["malformed", "{", 0],
    ["malformed", JSON.stringify({ unexpected: [] }), 0],
    ["malformed", "[]", 0],
    ["stale", "[]", -86400],
    ["future-timestamp", "[]", 60],
  ] as const)("defers without publishing falsely clean supply evidence for %s cache", async (state, value, offset) => {
    mockNewUsdcLenderPool();
    mockSafetySnapshot();
    mockCaches({
      "yield-rankings": EMPTY_RANKINGS,
      stablecoins: value == null ? undefined : { value, updatedAt: Math.floor(Date.now() / 1000) + offset },
    });
    await expectDeferred({ reason: `stablecoins-cache-${state}`, stablecoinSupplyMapState: state });
  });

  it("defers when the compact safety snapshot is not complete and never requests computed V8 scores", async () => {
    mockNewUsdcLenderPool();
    mockComputeSafetyScoresSnapshot.mockResolvedValue(degradedSafetyFixture("safety-score-v9-publication:completeness-mismatch") as never);
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });
    await expectDeferred({ reason: "safety-snapshot-unavailable:safety-score-v9-publication:completeness-mismatch" });
    expect(mockComputeSafetyScoresSnapshot).toHaveBeenCalledOnce();
    expect(mockComputeSafetyScoresSnapshot).toHaveBeenCalledWith(expect.anything());
  });

  it.each([
    "{",
    "{}",
    JSON.stringify({ rankings: null }),
    JSON.stringify({ rankings: {} }),
    JSON.stringify({ rankings: [null] }),
    JSON.stringify({ rankings: [{ id: 42 }] }),
    JSON.stringify({ rankings: [{ id: "coin", sourceTvlUsd: "unknown" }] }),
    JSON.stringify({ rankings: [{ id: "coin", altSources: {} }] }),
    JSON.stringify({ rankings: [{ id: "coin", altSources: [null] }] }),
    JSON.stringify({ rankings: [{ id: "coin", altSources: [{}] }] }),
    JSON.stringify({ rankings: [{ id: "coin", altSources: [{ sourceKey: "alternate", sourceRisk: { venueProtocol: 42 } }] }] }),
    JSON.stringify({ rankings: [{ id: "coin", provenance: { sourceKey: 42 } }] }),
  ])("defers without report or durable candidate writes for malformed rankings: %s", async (value) => {
    mockNewUsdcLenderPool();
    mockCaches({ "yield-rankings": value });
    const db = mockD1();
    await expectDeferred({ reason: "yield-rankings-cache-malformed" }, db);
    expect(mockComputeSafetyScoresSnapshot).not.toHaveBeenCalled();
    expect(db.getHistory()).toEqual([]);
  });

  it("treats a validated empty rankings array as available coverage", async () => {
    lifecycleFixture.coins = [{ id: "sbold-k3-capital", symbol: "sBOLD" }, { id: "susde-ethena", symbol: "sUSDe" }];
    mockNewUsdcLenderPool();
    mockSafetySnapshot();
    mockCaches({ "yield-rankings": EMPTY_RANKINGS, stablecoins: freshZeroRow(), "defillama-protocols": '{"protocols":[]}' });
    const result = await runYieldCoverageAudit(mockD1());
    expect(result.status).toBe("ok");
    const report = publishedReport();
    expect(report.intentionalGapIds).toContain("sbold-k3-capital");
    expect(report.yieldBearingMissingFromRankings).toEqual(["susde-ethena"]);
    expect(report.queueTotals.byKind["ranking-missing"]).toBe(1);
  });

  it.each([
    { label: "envelope-rejected", envelopeRejectedCount: 1, rejection: "envelopeRejectedPoolIds" },
    { label: "malformed (missing symbol)", envelopeRejectedCount: 0, rejection: "rejectedPoolIds" },
  ] as const)("does not report a $label curated pin as a missing pool", async ({ envelopeRejectedCount, rejection }) => {
    const pinnedCoin = "susde-ethena";
    const pinnedPool = YIELD_POOL_MAP[pinnedCoin]!;
    // The u-united-stables auto-lending override was likewise read but rejected.
    const overridePool = AUTO_LENDING_POOL_MAP["u-united-stables"]!;
    const pools: DlPool[] = [];
    const seenPoolIds = new Set<string>();
    for (const poolId of [...Object.values(YIELD_POOL_MAP), ...Object.values(AUTO_LENDING_POOL_MAP)]) {
      if (poolId === pinnedPool || poolId === overridePool || seenPoolIds.has(poolId)) continue;
      seenPoolIds.add(poolId);
      pools.push(lendingPool({ pool: poolId, project: "curated-lending", symbol: "PINNED", tvlUsd: 1_000_000 }));
    }
    for (const variant of Object.values(YIELD_VARIANT_MAP)) {
      pools.push(makeDlYieldPool({
        pool: `variant-${variant.variantSymbol}`,
        chain: variant.variantChain ?? "Ethereum",
        project: variant.variantProject ?? "variant-project",
        symbol: variant.variantSymbol,
      }));
    }
    mockLoadDlStablecoinPools.mockResolvedValue({
      pools,
      envelopeRejectedCount,
      // The sUSDe pin was read but rejected by validation this run.
      [rejection]: [pinnedPool, overridePool],
      meta: dexCacheMeta(pools.length),
    });
    mockCaches({
      stablecoins: freshZeroRow(),
      "yield-rankings": JSON.stringify({ rankings: [{ id: pinnedCoin }] }),
      "defillama-protocols": '{"protocols":[]}',
    });
    mockSafetySnapshot();

    const result = await runYieldCoverageAudit(mockD1());
    expect(result.status).toBe("ok");

    const report = publishedReport() as {
      dlApyEnvelopeRejectedCount: number;
      staleAutoLendingOverrides: Array<{ stablecoinId: string; reasons: string[] }>;
      deadCuratedPins: Array<{
        stablecoinId: string;
        registry: string;
        reasons: string[];
      }>;
    };
    // A row read but rejected by validation is unavailable evidence, not proof
    // that the curated pin disappeared (R2/R6); the envelope count stays separate.
    expect(report.dlApyEnvelopeRejectedCount).toBe(envelopeRejectedCount);
    expect(report).toMatchObject({ dlRejectedPoolCount: 2, dlRejectedPoolIds: [pinnedPool, overridePool] });
    expect(report.deadCuratedPins.find(
      (pin) => pin.registry === "native-pool"
        && pin.stablecoinId === pinnedCoin
        && pin.reasons.includes("missing-pool"),
    )).toBeUndefined();
    expect(report.staleAutoLendingOverrides.find((row) => row.stablecoinId === "u-united-stables")).toBeUndefined();
  });

  it("names the yield-rankings generation behind dead-pin coverage verdicts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-09-27T00:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);
    const staleRankingsUpdatedAt = nowSec - 30 * 24 * 60 * 60;
    const targetStablecoinId = "busd0-usual";
    const targetPoolId = YIELD_POOL_MAP[targetStablecoinId]!;
    const dlPools = Object.entries(YIELD_POOL_MAP)
      .filter(([stablecoinId]) => stablecoinId !== targetStablecoinId)
      .map(([, poolId]) => makeDlYieldPool({
        pool: poolId,
        project: "defillama-tracked-vault",
        symbol: "vUSD",
        tvlUsd: 1_000_000,
      }));

    mockLoadDlStablecoinPools.mockResolvedValue({
      pools: dlPools,
      meta: { mode: "dex-cache", updatedAt: nowSec - 600, ageSeconds: 600, poolCount: dlPools.length, fallbackMode: null },
    });
    mockCaches({
      stablecoins: freshZeroRow(),
      "defillama-protocols": { value: "[]", updatedAt: nowSec },
      "yield-rankings": {
        value: JSON.stringify({
          updatedAt: staleRankingsUpdatedAt,
          rankings: [{
            id: targetStablecoinId, sourceTvlUsd: 1_000_000,
            sourceRisk: { venueProtocol: "usual" }, provenance: { sourceKey: "defillama:busd0-usual" },
          }],
        }),
        updatedAt: staleRankingsUpdatedAt,
      },
    });
    mockSafetySnapshot();

    await runYieldCoverageAudit(mockD1());

    const report = publishedReport() as {
      deadCuratedPins: Array<{ stablecoinId: string; pin: string; coverage: string | null }>;
      rankingsMeta?: { updatedAt?: number; ageSeconds?: number };
    };
    expect(report.deadCuratedPins.find((pin) => pin.stablecoinId === targetStablecoinId)).toMatchObject({
      pin: targetPoolId,
      coverage: "dead-config",
    });
    // R6: the verdict must name the rankings cache clock it was classified
    // against, so a month-old generation reads as stale, not as current cleanup.
    expect(report.rankingsMeta).toMatchObject({
      updatedAt: staleRankingsUpdatedAt,
      ageSeconds: 30 * 24 * 60 * 60,
    });
  });

  it.each([
    ["active V9 marker", "active-safety-score:v9"],
    ["malformed V9 marker", "active-safety-score:activation-marker-invalid"],
    ["mismatched V9 identity", "active-safety-score:v9-identity-mismatch"],
  ])("defers with explicit V9 provenance for %s", async (_label, reason) => {
    mockNewUsdcLenderPool();
    mockComputeSafetyScoresSnapshot.mockResolvedValue(degradedSafetyFixture(reason) as never);
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });
    await expectDeferred({ reason: `safety-snapshot-unavailable:${reason}`, safetyScoreIdentity: null });
  });

  it("reports bounded progress stages through cache publication", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T00:00:00Z"));
    const dlPools: DlPool[] = [lendingPool({
      pool: "new-usdc", project: "new-lender", symbol: "USDC", tvlUsd: 12_000_000,
    })];
    mockLoadDlStablecoinPools.mockResolvedValue({
      pools: dlPools,
      meta: dexCacheMeta(1),
    });
    const updatedAt = Math.floor(Date.now() / 1000);
    mockCaches({
      stablecoins: freshZeroRow(),
      "defillama-protocols": JSON.stringify({ protocols: [{ slug: "new-lender", category: "Lending" }] }),
      "yield-rankings": EMPTY_RANKINGS,
      report_card_cache: { updatedAt, value: JSON.stringify({
        scores: { "dllr-sovryn": { score: 49, grade: "D" } }, updatedAt, methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
      }) },
    });
    mockSafetySnapshot();

    const expectedQueue = buildCoverageAuditOperatorQueue({
      gaps: identifyCoverageGaps(
        dlPools,
        new Set(),
        undefined,
        new Map([["new-lender", "Lending"]]),
      ),
      manifestMissingIds: [],
      yieldBearingMissingFromRankings: [],
      staleVenueRiskScores: [],
    });
    const reviewedItem = expectedQueue.recommendationCandidates.find(
      (item) => item.id === "lending-allowlist:new-lender",
    );
    expect(reviewedItem).toBeDefined();
    watch(reviewedItem!);
    const db = mockD1();
    const progressUpdates: CronProgressUpdate[] = [];
    const result = await runYieldCoverageAudit(db, undefined, async (update) => {
      progressUpdates.push(update);
    });

    expect(result.status).toBe("ok");
    expect(mockSetCache).toHaveBeenCalledWith(db, "yield-coverage-audit", expect.stringContaining('"reportedAt"'));
    const cachedReport = publishedReport();
    expect(cachedReport.operatorQueue).toMatchObject({
      persistence: "durable",
      promotionMode: "human-reviewed",
      suppressedItemCount: 1,
    });
    expect(cachedReport.operatorQueue.recommendationCandidates).not.toContainEqual(
      expect.objectContaining({ id: "lending-allowlist:new-lender" }),
    );
    expect(cachedReport.operatorReviewSummary.suppressedItemCount).toBe(1);
    expect(progressUpdates.map((update) => update.stage)).toEqual(
      expect.arrayContaining([
        "pool-load",
        "protocol-category-load",
        "safety-supply-load",
        "cache-write",
        "complete",
      ]),
    );
    expect(progressUpdates.every((update) => update.itemsTotal === 5)).toBe(true);
    expect(mockComputeSafetyScoresSnapshot).toHaveBeenCalledWith(db);
    expect(progressUpdates.some((update) => update.stage === "quarantine-probe")).toBe(false);
    expect(progressUpdates[progressUpdates.length - 1]).toMatchObject({
      stage: "complete",
      itemsDone: 5,
      metadata: {
        cacheKey: "yield-coverage-audit",
      },
    });
  });

  it.each([
    ["missing", undefined, 0, 0],
    ["malformed", "{", 0, 0],
    ...[{}, null, { data: {} }, { protocols: null }, { data: [{}] },
      { protocols: [{ slug: "new-lender", category: 4 }] },
      [{ slug: "new-lender", category: "Lending" }, { slug: "" }],
    ].map((payload): [string, string | undefined, number, number] => ["malformed", JSON.stringify(payload), 0, 0]),
    ["ok", "[]", 0, 0],
    ["ok", JSON.stringify({ data: [] }), 0, 0],
    ["ok", JSON.stringify({ protocols: [] }), 0, 0],
    ["ok", JSON.stringify([{ slug: "uncategorized" }, { slug: "unknown", category: null }]), 2, 0],
    ["ok", JSON.stringify({ data: [{ slug: "new-lender", category: "Lending" }] }), 1, 1],
  ])("publishes admitted protocol evidence and matching terminal status: %s %s", async (status, value, count, categorized) => {
    mockNewUsdcLenderPool();
    mockCaches({ "defillama-protocols": value, stablecoins: freshZeroRow(), "yield-rankings": EMPTY_RANKINGS });
    mockSafetySnapshot();
    const result = await runYieldCoverageAudit(mockD1());
    const report = publishedReport();
    expect(report.protocolCategoryMeta).toMatchObject({
      status, protocolCount: count, categorizedProtocolCount: categorized, highConfidenceCategoryCount: categorized,
    });
    expect(result.status).toBe(status === "ok" ? "ok" : "degraded");
    expect(metadataOf(result)).toMatchObject({
      protocolCategoryStatus: status, protocolCategoryCount: categorized,
      reason: status === "ok" ? "coverage-audit-completed" : `protocol-category-cache-${status}`,
    });
    if (categorized === 0) expect(report.protocolRecommendations.every(
      (item: { protocolCategory: string | null; recommendedTier: string }) =>
        item.protocolCategory === null && item.recommendedTier === "review-needed",
    )).toBe(true);
  });

  it.each([0, 100, 101])("reports the full %i lifecycle review cohort beside capped event and report details", async (count) => {
    lifecycleFixture.coins = Array.from({ length: count }, (_, i) => ({ id: `due-${i}`, symbol: `DUE${i}` }));
    lifecycleFixture.registry = Object.fromEntries(lifecycleFixture.coins.map(({ id }, i): [string, YieldAdapterLifecycleEntry] => [id, {
      lifecycle: i % 2 === 0 ? "quarantined" : "intentional-gap",
      reason: { code: "needs-review", since: "2020-01-01", nextReviewAt: "2020-02-01" },
    }]));
    const buckets = summarizeAdapterLifecycle(lifecycleFixture.coins.map(({ id }) => id), lifecycleFixture.registry);
    expect(buckets.reviewDueAdapterCount).toBe(count);
    expect(buckets.reviewDueAdapters).toHaveLength(Math.min(count, 100));
    expect(buckets.reviewDueAdaptersTruncated).toBe(count > 100);
    mockNewUsdcLenderPool();
    mockCaches({ stablecoins: freshZeroRow(), "defillama-protocols": freshZeroRow(), "yield-rankings": EMPTY_RANKINGS });
    mockSafetySnapshot();
    const result = await runYieldCoverageAudit(mockD1());
    const report = publishedReport();
    expect(report.lifecycleReviewDueCount).toBe(count);
    expect(report.reviewDueAdapters).toHaveLength(Math.min(count, 100));
    expect(report.reviewDueAdaptersTruncated).toBe(count > 100);
    expect(metadataOf(result).lifecycleReviewDueCount).toBe(count);
    const event = vi.mocked(logCronEvent).mock.calls.find(([, entry]) => entry.eventType === "lifecycle-review-due")?.[1];
    if (count === 0) {
      expect(event).toBeUndefined();
    } else {
      expect(event?.message?.startsWith(`${count} `)).toBe(true);
      expect(event?.metadata).toMatchObject({
        lifecycleReviewDueCount: count, reviewDueAdaptersTruncated: count > 100,
        reviewDue: expect.any(Array),
      });
      expect((event?.metadata?.reviewDue as unknown[]).length).toBe(Math.min(count, 100));
    }
  });

  it("publishes queue totals that account for every candidate item", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-09-27T00:00:00Z"));
    const dlPools: DlPool[] = [
      lendingPool({ pool: "new-usdc", project: "new-lender", symbol: "USDC", tvlUsd: 12_000_000 }),
      makeDlYieldPool({
        pool: "dex-usdt",
        project: "new-dex",
        symbol: "USDT",
        tvlUsd: 30_000_000,
        apy: 3,
        apyBase: 3,
        apyMean30d: 3,
      }),
    ];
    mockLoadDlStablecoinPools.mockResolvedValue({
      pools: dlPools,
      meta: dexCacheMeta(2),
    });
    mockCaches({
      stablecoins: freshZeroRow(),
      "defillama-protocols": JSON.stringify([{ slug: "new-lender", category: "Lending" }, { slug: "new-dex", category: "Dexs" }]),
      "yield-rankings": EMPTY_RANKINGS,
    });
    mockSafetySnapshot();

    const result = await runYieldCoverageAudit(mockD1());

    expect(result.status).toBe("ok");
    const report = publishedReport() as {
      queueTotals: { byKind: Record<string, number>; byKindScope: string; totalItemCount: number; publishedItemCount: number; truncatedItemCount: number; suppressedItemCount: number; truncated: boolean };
      operatorQueue: {
        allowedActions: string[];
        headlineGaps: Array<{ kind: string }>;
        recommendationCandidates: Array<{ kind: string }>;
      };
      operatorReviewSummary: { candidateItemCount: number; truncatedItemCount: number };
      deadCuratedPinCount: number;
      lifecycleReviewDueCount: number;
      reviewDueAdapters: unknown[];
      staleVenueRiskScores: StaleVenueRiskScore[];
    };
    const publishedItems = [
      ...report.operatorQueue.headlineGaps,
      ...report.operatorQueue.recommendationCandidates,
    ];
    expect(report.queueTotals.byKindScope).toBe("full-visible");
    expect(Object.values(report.queueTotals.byKind).reduce((total, count) => total + count, 0))
      .toBe(report.queueTotals.totalItemCount);
    expect(report.queueTotals.publishedItemCount).toBe(publishedItems.length);
    expect(report.queueTotals.totalItemCount).toBe(report.queueTotals.publishedItemCount + report.queueTotals.truncatedItemCount);
    // Publication caps each class at 20 items, and this snapshot leaves every
    // curated pin and ranking row uncovered, so the queue must report truncation.
    expect(report.queueTotals.truncated).toBe(true);
    expect(report.operatorReviewSummary.candidateItemCount).toBe(
      publishedItems.length
      + report.operatorReviewSummary.truncatedItemCount
      + report.queueTotals.suppressedItemCount,
    );
    expect(report.operatorQueue.allowedActions).toEqual(["accept", "dismiss", "intentional-gap", "watch"]);
    expect(report.deadCuratedPinCount).toBeGreaterThanOrEqual(Object.keys(YIELD_POOL_MAP).length);
    expect(report.lifecycleReviewDueCount).toBe(report.reviewDueAdapters.length);
    const staleVenues = findStaleVenueRiskScores(Date.now());
    expect(staleVenues.length).toBeGreaterThan(20);
    expect(report.staleVenueRiskScores).toEqual(staleVenues);
  });
});

describe("identifyCoverageGaps", () => {
  it("does not recommend owner-excluded opportunities", () => {
    const gaps = identifyCoverageGaps(["loopscale-lending", "TrueFi", "truefi"].map((project, i) =>
      lendingPool({ pool: String(i), project, tvlUsd: 50_000_000 })), new Set());
    const queue = buildCoverageAuditOperatorQueue({ gaps, manifestMissingIds: [], yieldBearingMissingFromRankings: [], staleVenueRiskScores: [] });
    expect(queue).toMatchObject({ headlineGaps: [], recommendationCandidates: [],
      terminalHoldAdvisories: [{ project: "truefi", poolCount: 2, examplePool: "1", reopenTrigger: expect.stringContaining("TrueFi") }] });
    expect(gaps.unmatchedHighTvlPools).toEqual([]);
    expect(gaps.missingProtocols).toEqual([]);
    expect(gaps.venueRiskConfigMissing).toEqual([]);
  });

  it.each(["NEW_STABLE", "USR"])("identifies unmatched high-TVL pools despite symbol keywords: %s", (symbol) => {
    const dlPools: DlPool[] = [makeDlYieldPool({
      pool: "unknown-pool",
      project: "new-protocol",
      symbol,
      tvlUsd: 50_000_000,
    })];
    const gaps = identifyCoverageGaps(dlPools, new Set());
    expect(gaps.unmatchedHighTvlPools.length).toBe(1);
    expect(gaps.unmatchedHighTvlPools[0].pool).toBe("unknown-pool");
  });

  it("drops sub-threshold pools from the protocol bucket", () => {
    const dlPools: DlPool[] = [lendingPool({ pool: "dust-usdc", project: "dust-dex", symbol: "USDC", tvlUsd: 900_000 })];

    const gaps = identifyCoverageGaps(dlPools, new Set(), undefined, new Map([["dust-dex", "Dexs"]]));

    expect(gaps.missingProtocols).toEqual([]);
    expect(gaps.unmatchedHighTvlPools).toEqual([]);
  });

  it("queues unknown-venue published rows above the high-TVL floor", () => {
    const gaps = identifyCoverageGaps([], new Set(), undefined, new Map(), {
      publishedVenueRows: [
        {
          stablecoinId: "mega-coin",
          venueProtocol: "unreviewed-mega-venue",
          sourceKey: "defillama:mega",
          sourceTvlUsd: 2_560_000_000,
        },
        {
          stablecoinId: "mega-sibling",
          venueProtocol: "Unreviewed-Mega-Venue",
          sourceKey: "defillama:mega-sibling",
          sourceTvlUsd: 40_000_000,
        },
        {
          stablecoinId: "small-coin",
          venueProtocol: "unreviewed-small-venue",
          sourceKey: null,
          sourceTvlUsd: 1_000_000,
        },
        {
          stablecoinId: "reviewed-coin",
          venueProtocol: "aave-v3",
          sourceKey: null,
          sourceTvlUsd: 900_000_000,
        },
        {
          stablecoinId: "routed-coin",
          venueProtocol: null,
          sourceKey: "protocol-api:kong:ethereum:0xabc",
          sourceTvlUsd: 25_000_000,
        },
      ],
    });

    expect(gaps.venueRiskConfigMissing.map((candidate) => candidate.project))
      .toEqual(["unreviewed-mega-venue", "kong"]);
    expect(gaps.venueRiskConfigMissing[0]).toMatchObject({
      poolCount: 2,
      totalTvlUsd: 2_600_000_000,
      stablecoinIds: ["mega-coin", "mega-sibling"],
      sourceKeys: ["defillama:mega", "defillama:mega-sibling"],
    });

    const queue = buildCoverageAuditOperatorQueue({
      gaps,
      manifestMissingIds: [],
      yieldBearingMissingFromRankings: [],
      staleVenueRiskScores: [],
    });
    expect(queue.recommendationCandidates).toContainEqual(
      expect.objectContaining({
        id: "venue-risk-config-missing:unreviewed-mega-venue",
        kind: "venue-risk-config-missing",
        stablecoinIds: ["mega-coin", "mega-sibling"],
      }),
    );
  });

  it("suppresses only the installed Morpho family after a published vault match", () => {
    const pools = [...protocolBasket("morpho-blue", "USDC", 6e6), ...protocolBasket("beefy", "USDT", 6e6, 4)];
    const projects = (sourceKey: string) => identifyCoverageGaps(pools, new Set(), undefined, undefined, {
      publishedVenueRows: [{ stablecoinId: "usdc-circle", venueProtocol: "morpho-blue", sourceKey, sourceTvlUsd: null }],
    }).sourceFamilyAdapterRecommendations.map(({ project }) => project);
    expect(projects("protocol-api:morpho-vault:ethereum:bad")).toEqual(["morpho-blue", "beefy"]);
    expect(projects(`linked-variant:child:protocol-api:morpho-vault:ethereum:0x${"A".repeat(40)}`)).toEqual(["beefy"]);
  });

  it.each([
    ["over $10M TVL, 3+ pools and an allowed category", protocolBasket("candidate", "USDC", 3_000_000), "Lending", 11_000_000, "high-confidence"],
    ["a category outside lending", protocolBasket("candidate", "DAI", 4_000_000), "Yield Aggregator", 12_000_000, "review-needed"],
    ["no category", protocolBasket("candidate", "DAI", 4_000_000), null, 12_000_000, "review-needed"],
    ["under $10M TVL and 3 pools", [lendingPool({ pool: "p1", project: "candidate", symbol: "USDC", tvlUsd: 6_000_000 })], null, 6_000_000, "review-needed"],
  ])("tiers a protocol with %s", (_name, pools, protocolCategory, totalTvlUsd, recommendedTier) => {
    const categories = new Map(protocolCategory ? [["candidate", protocolCategory]] : []);
    expect(identifyCoverageGaps(pools, new Set(), undefined, categories).protocolRecommendations)
      .toContainEqual(expect.objectContaining({ project: "candidate", protocolCategory, totalTvlUsd, recommendedTier }));
  });

  it("targets yield-config-lending-venues.ts and escapes provider slugs in suggested lending allowlist snippets", () => {
    const maliciousProject = 'evil"\n  __pwned__: (() => { throw new Error("injected"); })(),\n  "tail';
    const dlPools: DlPool[] = [
      lendingPool({ pool: "evil-usdc", project: maliciousProject, symbol: "USDC", tvlUsd: 12_000_000 }),
    ];

    const gaps = identifyCoverageGaps(
      dlPools,
      new Set(),
      new Set(),
      new Map([[maliciousProject.trim().toLowerCase(), "Lending"]]),
    );

    expect(gaps.lendingAllowlistRecommendations).toContainEqual(
      expect.objectContaining({
        project: maliciousProject,
        suggestedConfig: expect.objectContaining({
          targetFile: "worker/src/lib/yield-config/yield-config-lending-venues.ts",
          exportName: "LENDING_PROTOCOLS",
          anchor: "YIELD_ALLOWLIST_AUDIT_QUEUE_ANCHOR",
          snippet: `  ${JSON.stringify(maliciousProject)}: { label: ${JSON.stringify(
            inferExpectedProtocolLabel(maliciousProject),
          )} },`,
        }),
      }),
    );
    expect(gaps.lendingAllowlistRecommendations[0]?.suggestedConfig?.snippet).toMatch(/^  "evil\\"/u);
  });

  const usdxPool = (overrides: Partial<DlPool>) => makeDlYieldPool({
    pool: "be50b874-8147-440d-b8ca-f2c202e9ed64", chain: "Flare", project: "clearpool-lending", symbol: "USDX",
    underlyingTokens: ["0x4a771cc1a39fdd8aa08b8ea51f7fd412e73b3d2b"], ...overrides,
  });
  const eurcvPool = makeDlYieldPool({
    pool: "d3b28212-a46b-4db8-8bb7-2c946b3cbe76", project: "morpho-blue", symbol: "STEAKEURCV", tvlUsd: 2_000_000,
  });
  it.each([
    ["the static venue gates", "usdx-hex-trust", usdxPool({ tvlUsd: 1, apy: 0.01, apyBase: 0.01, apyMean30d: 0.01 }), 1_000_000, undefined,
      { pool: "be50b874-8147-440d-b8ca-f2c202e9ed64", reasons: expect.arrayContaining(["below-apy-floor", "below-tvl-floor"]) }],
    ["the supply-relative TVL floor of hourly publication", "usdx-hex-trust", usdxPool({ tvlUsd: 500_000 }), 1_000_000_000, undefined,
      { requiredMinTvlUsd: 1_000_000, reasons: expect.arrayContaining(["below-tvl-floor"]) }],
    ["missing coin supply", "eurcv-societe-generale-forge", eurcvPool, null, [50],
      { requiredMinTvlUsd: null, reasons: ["supply-unavailable"] }],
    ["the safety gate", "eurcv-societe-generale-forge", eurcvPool, 1_000_000, [49],
      { reasons: expect.arrayContaining(["below-safety-score"]) }],
    // The snapshot is available, but this coin has no rated card.
    ["an unrated card, which is not a low score", "eurcv-societe-generale-forge", eurcvPool, 1_000_000, [],
      { reasons: ["safety-score-unavailable"] }],
  ])("flags a deterministic auto-lending override that fails %s", (_name, stablecoinId, pool, supply, scores, expected) => {
    const stale = identifyStaleAutoLendingOverrides([pool], {
      stablecoinSupplyById: new Map(supply == null ? [] : [[stablecoinId, supply]]),
      ...(scores ? { safetyScores: new Map(scores.map((score) => [stablecoinId, { score }])), overridePoolMap: { [stablecoinId]: pool.pool } } : {}),
    });
    expect(stale.find((entry) => entry.stablecoinId === stablecoinId)).toMatchObject(expected);
  });
});

describe("identifyDeadCuratedPins variant liveness", () => {
  const stablecoinId = "thusd-theo";
  const wrapperAddress = YIELD_VARIANT_MAP[stablecoinId]!.variantAddress!;

  it("withholds a dead variant when its published pool was rejected", () => {
    const pins = identifyDeadCuratedPins([], { unavailablePoolIds: new Set(["rejected"]),
      publishedVenueRows: [{ stablecoinId, sourceKey: "rejected", venueProtocol: null, sourceTvlUsd: null }] });
    expect(pins.some((pin) => pin.registry === "variant-pool" && pin.stablecoinId === stablecoinId)).toBe(false);
  });

  it.each([
    {
      name: "contradictory underlying address evidence",
      pools: [makeDlYieldPool({
        pool: "ethereum-sthusd-contradictory",
        project: "yo-protocol",
        symbol: "sthUSD",
        underlyingTokens: ["0x000000000000000000000000000000000000dead"],
      })],
    },
    {
      name: "same-symbol ambiguity",
      pools: [
        makeDlYieldPool({ pool: "ethereum-sthusd-first", project: "aave-v3", symbol: "sthUSD" }),
        makeDlYieldPool({ pool: "ethereum-sthusd-second", project: "compound-v3", symbol: "sthUSD" }),
      ],
    },
    {
      name: "a yield-tokenization market",
      pools: [makeDlYieldPool({
        pool: "ethereum-pendle-sthusd",
        project: "pendle-v2",
        symbol: "sthUSD",
        underlyingTokens: [wrapperAddress],
      })],
    },
  ])("reports the variant pin as missing when $name leaves no runtime-resolvable pool", ({ pools }) => {
    const pin = identifyDeadCuratedPins(pools).find(
      (entry) => entry.registry === "variant-pool" && entry.stablecoinId === stablecoinId,
    );
    expect(pin).toMatchObject({ reasons: ["missing-pool"] });
  });

  it("clears the variant pin when the configured wrapper address resolves", () => {
    const pools = [makeDlYieldPool({
      pool: "ethereum-sthusd-wrapper",
      project: "theo",
      symbol: "sthUSD",
      tvlUsd: 3_200_000,
      underlyingTokens: [wrapperAddress],
    })];

    expect(identifyDeadCuratedPins(pools).find(
      (entry) => entry.registry === "variant-pool" && entry.stablecoinId === stablecoinId,
    )).toBeUndefined();
  });
});

describe("explicit and linked opportunities", () => {
  it("requires rated USDRIF safety for LayerBank", () => {
    const id = "usdrif-rif", pool = EXPLICIT_YIELD_SOURCE_POOL_MAP[id][0].poolId;
    const row = makeDlYieldPool({ pool, chain: "Rootstock", symbol: "USDRIF", project: "layerbank",
      underlyingTokens: ["0x3a15461d8ae0f0fb5fa2629e9da7d66a794a6e37"] });
    for (const score of [null, 49, 50]) {
      const audit = auditExplicitYieldPools([row], new Map([[id, 1e6]]), new Set(), new Map(score == null ? [] : [[id, { score }]]));
      expect(audit.eligible.has(pool)).toBe(score === 50);
      expect(audit.failures.find(r => r.pool === pool)?.reasons[0])
        .toBe(score == null ? "safety-score-unavailable" : score < 50 ? "below-safety-score" : undefined);
    }
  });

  it("reports thin gold pins, contradictory addresses and unmeasured supply", () => {
    const x = "xaut-tether", p = "paxg-paxos";
    const pools = [x, p].flatMap(id => EXPLICIT_YIELD_SOURCE_POOL_MAP[id].map(c => makeDlYieldPool({
      pool: c.poolId, symbol: c.expectedSymbol, chain: c.expectedChain, project: c.expectedProject, tvlUsd: 550_000,
      underlyingTokens: id === p ? ["coingecko:pax-gold"] : null,
    })));
    const supply = new Map([[x, 2e9], [p, 1e9]]);
    const audit = () => auditExplicitYieldPools(pools, supply, new Set(
      Object.entries(EXPLICIT_YIELD_SOURCE_POOL_MAP).flatMap(([id, pins]) =>
        id === x || id === p ? [] : pins.map(pin => pin.poolId)),
    ));
    expect(audit().failures.map(row => row.requiredMinTvlUsd)).toEqual([2e6, 2e6, 1e6]);
    pools[1].underlyingTokens = ["0x68749665ff8d2d112fa859aa293f07a622782f38"];
    supply.delete(p);
    supply.set(x, 1e8);
    expect(audit().failures.map(row => row.reasons[0])).toEqual(["identity-mismatch", "supply-unavailable"]);
    expect([...audit().eligible]).toEqual([pools[0].pool]);
  });

  it("queues high-TVL linked rows without inventing a venue", () => {
    const sourceKey = "linked-variant:receipt:onchain:receipt";
    const gaps = identifyCoverageGaps([], new Set(), undefined, undefined, { publishedVenueRows: [
      { stablecoinId: "base", sourceKey, sourceTvlUsd: 6e6, venueProtocol: null },
    ] });
    const queue = buildCoverageAuditOperatorQueue({ gaps, manifestMissingIds: [], yieldBearingMissingFromRankings: [] });
    expect(queue.recommendationCandidates[0]).toMatchObject({ sourceKey, reasonCodes: ["venue-attribution-missing"] });
  });
});

describe("identifyDeadCuratedPins", () => {
  it("emits a missing-pool item for every curated pin when the snapshot is empty", () => {
    const pins = identifyDeadCuratedPins([]);

    expect(pins.filter((pin) => pin.registry === "native-pool").map((pin) => pin.stablecoinId).sort())
      .toEqual(Object.keys(YIELD_POOL_MAP).sort());
    expect(pins.filter((pin) => pin.registry === "variant-pool").map((pin) => pin.stablecoinId).sort())
      .toEqual(Object.keys(YIELD_VARIANT_MAP).sort());
    expect([...new Set(pins.map((pin) => pin.reasons.join(",")))]).toEqual(["missing-pool"]);
    // Without published ranking ids the audit cannot classify coverage.
    expect([...new Set(pins.map((pin) => pin.coverage))]).toEqual([null]);
  });

  it("no longer walks retired native and variant pins", () => {
    // Retired 2026-12-07: the yoUSD pendle pin and Neutrl's PT pin left
    // DeFiLlama; the nUSD, sUSDu, syzUSD and fxSAVE wrapper entries were
    // redundant with a live native pin or a separately tracked wrapper coin.
    const pins = identifyDeadCuratedPins([]);
    const walked = new Set(pins.map((pin) => `${pin.registry}:${pin.stablecoinId}`));
    for (const key of [
      "native-pool:yousd-yield-optimizer",
      "native-pool:nusd-neutrl",
      "native-pool:usdu-unitas",
      "native-pool:yzusd-yuzu",
      "native-pool:fxusd-f-x-protocol",
      "native-pool:usn-noon",
      "variant-pool:nusd-neutrl",
      "variant-pool:usdu-unitas",
      "variant-pool:yzusd-yuzu",
      "variant-pool:fxusd-f-x-protocol",
    ]) {
      expect(walked.has(key), key).toBe(false);
    }
    // The remaining live native pins still resolve when DeFiLlama lists them.
    const liveIds = ["syzusd-yuzu", "said-gaib"];
    const live = liveIds.map((id) => makeDlYieldPool({ pool: YIELD_POOL_MAP[id]!, project: "p", symbol: "S" }));
    for (const id of liveIds) {
      expect(identifyDeadCuratedPins(live).some((pin) => pin.stablecoinId === id), id).toBe(false);
    }
  });

  it("separates a dead config from a coverage outage and clears resolved pins", () => {
    const pins = identifyDeadCuratedPins(
      [makeDlYieldPool({ pool: YIELD_POOL_MAP["susde-ethena"], project: "ethena", symbol: "sUSDe" })],
      { publishedStablecoinIds: new Set(["yusd-aegis"]) },
    );

    expect(pins.find((pin) => pin.registry === "native-pool" && pin.stablecoinId === "susde-ethena"))
      .toBeUndefined();
    expect(pins.find((pin) => pin.registry === "native-pool" && pin.stablecoinId === "yusd-aegis"))
      .toMatchObject({
        pin: YIELD_POOL_MAP["yusd-aegis"],
        missingPoolIds: [YIELD_POOL_MAP["yusd-aegis"]],
        reasons: ["missing-pool"],
        coverage: "dead-config",
      });
    expect(pins.find((pin) => pin.registry === "native-pool" && pin.stablecoinId === "ousd-origin-protocol"))
      .toMatchObject({ coverage: "coverage-outage" });
  });

});


describe("summarizeAdapterLifecycle", () => {
  const syntheticRegistry: Record<string, YieldAdapterLifecycleEntry> = {
    "alpha-active": { lifecycle: "active" },
    "beta-quarantined": {
      lifecycle: "quarantined",
      reason: {
        code: "convert-to-assets-empty",
        since: "2026-04-01",
        nextReviewAt: "2026-05-01",
        note: "needs protocol-specific reader",
      },
    },
    "gamma-gap": {
      lifecycle: "intentional-gap",
      reason: {
        code: "no-public-yield-source",
        since: "2026-03-10",
        note: "issuer publishes no APY oracle",
      },
    },
    "delta-experimental": {
      lifecycle: "experimental",
      reason: { code: "exploratory", since: "2026-05-15" },
    },
  };

  it("flags a lifecycle review whose registry date has arrived", () => {
    const buckets = summarizeAdapterLifecycle(
      ["alpha-active", "beta-quarantined", "gamma-gap", "delta-experimental"],
      syntheticRegistry,
      Date.parse("2026-05-01T00:00:00Z"),
    );

    expect(buckets.reviewDueAdapters.map((adapter) => adapter.stablecoinId)).toEqual(["beta-quarantined"]);
  });

  it("does not flag a lifecycle review before its registry date or without one", () => {
    const buckets = summarizeAdapterLifecycle(
      ["beta-quarantined", "gamma-gap"],
      syntheticRegistry,
      Date.parse("2026-04-30T23:59:59Z"),
    );

    expect(buckets.reviewDueAdapters).toEqual([]);
  });
});

describe("non-DL coverage audit detectors (#2936)", () => {
  const nowSec = Math.floor(Date.parse("2026-12-29T12:00:00Z") / 1000);

  it("suppresses DL-only missing-pool floods when dlSnapshotAvailable is false", () => {
    expect(identifyDeadCuratedPins([], { dlSnapshotAvailable: false })).toEqual([]);
    expect(identifyStaleAutoLendingOverrides([], { dlSnapshotAvailable: false })).toEqual([]);
    expect(auditExplicitYieldPools([], new Map(), new Set(), undefined, { dlSnapshotAvailable: false })).toEqual({
      eligible: new Set(),
      failures: [],
    });
  });

  it("audits supplemental family inventory for missing, stale, empty, and degraded snapshots", () => {
    const audit = auditSupplementalInventory(
      {
        morpho: { updatedAt: nowSec - 600, candidateCount: 15, degraded: false },
        pendle: { updatedAt: nowSec - 50 * 3600, candidateCount: 4, degraded: false }, // > 48h stale
        yearnKong: { updatedAt: nowSec - 600, candidateCount: 0, degraded: false }, // empty
        beefy: { updatedAt: nowSec - 600, candidateCount: 8, degraded: true }, // degraded
        compoundV3: { updatedAt: nowSec - 600, candidateCount: 9, degraded: false },
        // aaveV3 intentionally omitted -> missing-snapshot
      },
      nowSec,
      ["morpho", "pendle", "yearnKong", "beefy", "compoundV3", "aaveV3"],
    );

    expect(audit.healthyCount).toBe(2);
    expect(audit.findings).toEqual([
      expect.objectContaining({ family: "pendle", reasons: ["stale-snapshot"] }),
      expect.objectContaining({ family: "yearnKong", reasons: ["empty-inventory"] }),
      expect.objectContaining({ family: "beefy", reasons: ["degraded-family"] }),
      expect.objectContaining({ family: "aaveV3", reasons: ["missing-snapshot"] }),
    ]);
  });

  it("audits manifest/ranking completeness, anchor hygiene, lifecycle reviews, and venue risk without DL pools", () => {
    const summary = buildNonDlCoverageAuditSummary({
      nowSec,
      supplementalSnapshots: new Map([
        ["morpho", { updatedAt: nowSec - 60, candidateCount: 10 }],
        ["pendle", { updatedAt: nowSec - 60, candidateCount: 5 }],
        ["yearnKong", { updatedAt: nowSec - 60, candidateCount: 4 }],
        ["beefy", { updatedAt: nowSec - 60, candidateCount: 3 }],
        ["compoundV3", { updatedAt: nowSec - 60, candidateCount: 9 }],
        ["aaveV3", { updatedAt: nowSec - 60, candidateCount: 40 }],
      ]),
      activeYieldBearingIds: ["covered-ok", "missing-ranking", "missing-manifest", "gap-coin"],
      manifestEntries: [
        { stablecoinId: "covered-ok", status: "covered" },
        { stablecoinId: "missing-ranking", status: "covered" },
        { stablecoinId: "gap-coin", status: "intentional-gap" },
      ],
      publishedStablecoinIds: new Set(["covered-ok"]),
      publishedVenueRows: [
        { stablecoinId: "covered-ok", venueProtocol: "unreviewed-venue", sourceKey: "onchain:covered-ok", sourceTvlUsd: 12_000_000 },
      ],
      anchorRows: [
        // Healthy standard on-chain row (1h old, 7d anchor)
        {
          stablecoinId: "covered-ok",
          sourceKey: "onchain:covered-ok",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 3600,
          comparisonAnchorObservedAt: nowSec - 7 * 86_400,
        },
        // Healthy monthly-epoch FalconX row (27d settled, 28d epoch spacing -> 55d total age within 90d bound)
        {
          stablecoinId: "aa-falconx-mev-capital",
          sourceKey: "onchain:aa-falconx-mev-capital",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 27 * 86_400,
          comparisonAnchorObservedAt: nowSec - 55 * 86_400,
        },
        // Healthy direct-read on-chain rows without anchors (Liquity, Metal X, scrvUSD) must NOT flag stuck-anchor-only
        {
          stablecoinId: "bold-liquity",
          sourceKey: "onchain:bold-liquity",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 600,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 60 * 86_400,
        },
        {
          stablecoinId: "xmd-metal-dollar",
          sourceKey: "onchain:xmd-metal-dollar",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 600,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 30 * 86_400,
        },
        {
          stablecoinId: "scrvusd-curve",
          sourceKey: "onchain:scrvusd-curve:scrvusd-current-rate",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 600,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 45 * 86_400,
        },
        // Healthy monthly-epoch anchor-only seed at day 25 (within 45d monthly maturation grace)
        {
          stablecoinId: "mglo-midas-fasanara",
          sourceKey: "onchain:mglo-midas-fasanara",
          dataSource: "onchain",
          observationKind: "anchor-only",
          sourceObservedAt: nowSec - 25 * 86_400,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 25 * 86_400,
        },
        // Invalid monthly-epoch spacing (13d < 15d) -> flagged as stale-comparison-anchor
        {
          stablecoinId: "mglobal-midas-fasanara",
          sourceKey: "onchain:mglobal-midas-fasanara",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 27 * 86_400,
          comparisonAnchorObservedAt: nowSec - 40 * 86_400,
        },
        // Stuck anchor-only row past 8d grace + stale observation
        {
          stablecoinId: "stuck-coin",
          sourceKey: "onchain:stuck-coin",
          dataSource: "onchain",
          observationKind: "anchor-only",
          sourceObservedAt: nowSec - 10 * 3600,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 10 * 86_400,
        },
        // Stale comparison anchor (>14d for standard on-chain)
        {
          stablecoinId: "old-anchor",
          sourceKey: "onchain:old-anchor",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 600,
          comparisonAnchorObservedAt: nowSec - 20 * 86_400,
        },
      ],
      lifecycleRegistry: {
        "due-coin": {
          lifecycle: "intentional-gap",
          reason: { code: "issuer-distributed-yield", since: "2026-10-01", nextReviewAt: "2026-12-20" },
        },
        "future-coin": {
          lifecycle: "intentional-gap",
          reason: { code: "issuer-distributed-yield", since: "2026-12-29", nextReviewAt: "2027-03-29" },
        },
      },
      includeOpportunityExclusions: false,
    });

    expect(summary.supplementalInventory.findings).toEqual([]);
    expect(summary.manifestAndRanking).toEqual({
      activeYieldBearingCount: 4,
      manifestCoveredCount: 2,
      intentionalGapIds: ["gap-coin"],
      manifestMissingIds: ["missing-manifest"],
      yieldBearingMissingFromRankings: ["missing-ranking"],
    });
    expect(summary.anchorHygiene).toEqual([
      expect.objectContaining({ stablecoinId: "mglobal-midas-fasanara", reasons: ["stale-comparison-anchor"] }),
      expect.objectContaining({ stablecoinId: "old-anchor", reasons: ["stale-comparison-anchor"] }),
      expect.objectContaining({ stablecoinId: "stuck-coin", reasons: ["stale-source-observation", "stuck-anchor-only"] }),
    ]);
    expect(summary.lifecycleReviews).toEqual([
      expect.objectContaining({ id: "due-coin", reason: "review-due", overdueDays: 9 }),
    ]);
    expect(summary.venueRiskConfigMissing).toHaveLength(1);
    expect(summary.venueRiskConfigMissing[0]!.project).toBe("unreviewed-venue");
    expect(summary.operatorQueue.headlineGaps.map((item) => item.kind)).toEqual([
      "manifest-missing",
      "ranking-missing",
    ]);
    expect(summary.operatorQueue.recommendationCandidates.some((item) => item.kind === "venue-risk-config-missing")).toBe(true);
  });

  it("exposes standalone manifest/anchor/lifecycle helpers cleanly", () => {
    expect(auditManifestAndRankingCompleteness({
      manifestEntries: [{ stablecoinId: "a", status: "covered" }],
      publishedStablecoinIds: new Set(["a"]),
      activeYieldBearingIds: ["a"],
    }).yieldBearingMissingFromRankings).toEqual([]);
    expect(auditOnchainAnchorHygiene([], nowSec)).toEqual([]);
    expect(auditLifecycleReviews(nowSec * 1000, {
      lifecycleRegistry: {
        bad: { lifecycle: "quarantined", reason: { code: "broken", since: "2026-01-01", nextReviewAt: "2026-02-29" } },
      },
      includeOpportunityExclusions: false,
    })).toEqual([expect.objectContaining({ id: "bad", reason: "invalid-review-date" })]);
    // Monthly-epoch anchor-only past 45d grace IS flagged.
    expect(auditOnchainAnchorHygiene([{
      stablecoinId: "aa-falconx-mev-capital",
      sourceKey: "onchain:aa-falconx-mev-capital",
      dataSource: "onchain",
      observationKind: "anchor-only",
      sourceObservedAt: nowSec - 10 * 86_400,
      comparisonAnchorObservedAt: null,
      firstObservedAt: nowSec - 46 * 86_400,
    }], nowSec)).toEqual([
      expect.objectContaining({ stablecoinId: "aa-falconx-mev-capital", reasons: ["stuck-anchor-only"] }),
    ]);
  });

  it("persists a complete non-DL coverage audit report end-to-end when DeFiLlama pools are empty", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowSec * 1000);
    lifecycleFixture.coins = [{ id: "susde-ethena", symbol: "sUSDe" }, { id: "sbold-k3-capital", symbol: "sBOLD" }];
    mockLoadDlStablecoinPools.mockResolvedValue({
      pools: [],
      meta: { mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode: null },
    });
    const familySnapshot = (updatedAt: number, count: number) => ({
      updatedAt,
      value: JSON.stringify({
        version: 1,
        updatedAt,
        source: "sync-yield-supplemental",
        sourceCount: count,
        data: Array.from({ length: count }, (_, idx) => ({
          symbol: "USDC",
          chain: "ethereum",
          yield: {
            currentApy: 4.5,
            apyBase: 4.5,
            apyReward: null,
            sourcePool: `0x${idx}`,
            sourceTvlUsd: 1_000_000,
            dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: `protocol-api:beefy:ethereum:0x${idx}`,
          },
        })),
      }),
    });
    mockCaches({
      "yield-rankings": {
        updatedAt: nowSec - 120,
        value: JSON.stringify({
          rankings: [
            {
              id: "susde-ethena",
              dataSource: "onchain",
              sourceTvlUsd: 500_000_000,
              sourceRisk: { venueProtocol: "ethena" },
              provenance: {
                sourceKey: "onchain:susde-ethena",
                sourceObservedAt: nowSec - 300,
                comparisonAnchorObservedAt: nowSec - 7 * 86_400,
              },
            },
            {
              id: "bold-liquity",
              dataSource: "onchain",
              sourceTvlUsd: 25_000_000,
              sourceRisk: { venueProtocol: "liquity-v2" },
              provenance: {
                sourceKey: "onchain:bold-liquity",
                sourceObservedAt: nowSec - 300,
                comparisonAnchorObservedAt: null,
              },
            },
          ],
        }),
      },
    });
    const compoundSnapshot = (updatedAt: number, count: number) => ({
      updatedAt,
      value: JSON.stringify({
        version: 1,
        updatedAt,
        source: "sync-yield-supplemental",
        sourceCount: count,
        data: COMPOUND_V3_COMETS.slice(0, count).map((comet) => ({
          stablecoinId: comet.stablecoinId,
          symbol: comet.symbol,
          chain: comet.chain,
          address: WORKER_TRACKED_META_BY_ID.get(comet.stablecoinId)?.contracts?.find(
            (contract) => contract.chain.toLowerCase() === comet.chain.toLowerCase(),
          )?.address ?? null,
          yield: {
            currentApy: 4.5,
            apyBase: 4.5,
            apyReward: null,
            sourcePool: comet.comet,
            sourceTvlUsd: 10_000_000,
            dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: `protocol-api:compound-v3-supply:${comet.chain}:${comet.comet.toLowerCase()}`,
          },
        })),
      }),
    });
    const morphoSnap = familySnapshot(nowSec - 60, 12);
    const pendleSnap = familySnapshot(nowSec - 60, 8);
    const yearnSnap = familySnapshot(nowSec - 60, 6);
    const beefySnap = familySnapshot(nowSec - 60, 5);
    const compoundSnap = compoundSnapshot(nowSec - 60, 8);
    mockGetCaches.mockResolvedValueOnce(new Map([
      ["yield:supplemental-sources:v1:morpho", morphoSnap],
      ["yield:supplemental-sources:v1:pendle", pendleSnap],
      ["yield:supplemental-sources:v1:yearnKong", yearnSnap],
      ["yield:supplemental-sources:v1:beefy", beefySnap],
      ["yield:supplemental-sources:v1:compoundV3", compoundSnap],
      ["yield:supplemental-source-run:v1", {
        updatedAt: nowSec - 60,
        value: JSON.stringify({
          version: 1,
          checkedAt: nowSec - 60,
          degradedFamilies: ["beefy"],
          familyCacheResults: { beefy: "retained-previous" },
          familySnapshotHashes: {
            morpho: supplementalFamilySnapshotHash(morphoSnap),
            pendle: supplementalFamilySnapshotHash(pendleSnap),
            yearnKong: supplementalFamilySnapshotHash(yearnSnap),
            beefy: supplementalFamilySnapshotHash(beefySnap),
            compoundV3: supplementalFamilySnapshotHash(compoundSnap),
            aaveV3: supplementalFamilySnapshotHash(null),
          },
        }),
      }],
      // Omit aaveV3 snapshot to verify supplementalInventory reports missing-snapshot in the persisted report.
    ]));

    const db = mockD1([{ match: "onchain-seed-streaks", rows: [] }]);
    const result = await runYieldCoverageAudit(db, undefined, undefined, true);
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({
      reason: "non-dl-coverage-audit-completed",
      mode: "non-dl",
      dlPoolChecksSkipped: true,
      totalDlPools: null,
      supplementalFindingCount: 2,
      anchorHygieneFindingCount: 0,
      supplementalUnknownOutcomeFamilies: [],
    });
    expect(mockSetCache).toHaveBeenCalledWith(db, "yield-coverage-audit", expect.stringContaining('"mode":"non-dl"'));
    const report = publishedReport();
    expect(report).toMatchObject({
      mode: "non-dl",
      dlPoolChecksSkipped: true,
      totalDlPools: null,
      yieldBearingMissingFromRankings: [],
      anchorHygiene: [],
      supplementalUnknownOutcomeFamilies: [],
    });
    expect(report.supplementalInventory.findings).toEqual([
      expect.objectContaining({ family: "beefy", reasons: ["degraded-family"] }),
      expect.objectContaining({ family: "aaveV3", reasons: ["missing-snapshot"] }),
    ]);
  });

  it("does not flag a refreshed or hash-unbound supplemental family as degraded in non-DL audits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowSec * 1000);
    lifecycleFixture.coins = [{ id: "susde-ethena", symbol: "sUSDe" }];
    mockLoadDlStablecoinPools.mockResolvedValue({
      pools: [],
      meta: { mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode: null },
    });
    const familySnapshot = (updatedAt: number, count: number) => ({
      updatedAt,
      value: JSON.stringify({
        version: 1,
        updatedAt,
        source: "sync-yield-supplemental",
        sourceCount: count,
        data: Array.from({ length: count }, (_, idx) => ({
          symbol: "USDC",
          chain: "ethereum",
          yield: {
            currentApy: 4.5,
            apyBase: 4.5,
            apyReward: null,
            sourcePool: `0x${idx}`,
            sourceTvlUsd: 1_000_000,
            dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: `protocol-api:beefy:ethereum:0x${idx}`,
          },
        })),
      }),
    });
    const compoundSnapshot = (updatedAt: number, count: number) => ({
      updatedAt,
      value: JSON.stringify({
        version: 1,
        updatedAt,
        source: "sync-yield-supplemental",
        sourceCount: count,
        data: COMPOUND_V3_COMETS.slice(0, count).map((comet) => ({
          stablecoinId: comet.stablecoinId,
          symbol: comet.symbol,
          chain: comet.chain,
          address: WORKER_TRACKED_META_BY_ID.get(comet.stablecoinId)?.contracts?.find(
            (contract) => contract.chain.toLowerCase() === comet.chain.toLowerCase(),
          )?.address ?? null,
          yield: {
            currentApy: 4.5,
            apyBase: 4.5,
            apyReward: null,
            sourcePool: comet.comet,
            sourceTvlUsd: 10_000_000,
            dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: `protocol-api:compound-v3-supply:${comet.chain}:${comet.comet.toLowerCase()}`,
          },
        })),
      }),
    });
    const morphoSnap = familySnapshot(nowSec - 60, 12);
    const pendleSnap = familySnapshot(nowSec - 60, 8);
    const yearnSnap = familySnapshot(nowSec - 60, 6);
    const oldBeefySnap = familySnapshot(nowSec - 3600, 5);
    const refreshedBeefySnap = familySnapshot(nowSec - 30, 7);
    const compoundSnap = compoundSnapshot(nowSec - 60, 8);
    const aaveSnap = familySnapshot(nowSec - 60, 10);

    mockCaches({
      "yield-rankings": {
        updatedAt: nowSec - 120,
        value: JSON.stringify({
          rankings: [{
            id: "susde-ethena",
            dataSource: "onchain",
            sourceTvlUsd: 500_000_000,
            sourceRisk: { venueProtocol: "ethena" },
            provenance: {
              sourceKey: "onchain:susde-ethena",
              sourceObservedAt: nowSec - 300,
              comparisonAnchorObservedAt: nowSec - 7 * 86_400,
            },
          }],
        }),
      },
    });
    mockGetCaches.mockResolvedValueOnce(new Map([
      ["yield:supplemental-sources:v1:morpho", morphoSnap],
      ["yield:supplemental-sources:v1:pendle", pendleSnap],
      ["yield:supplemental-sources:v1:yearnKong", yearnSnap],
      ["yield:supplemental-sources:v1:beefy", refreshedBeefySnap],
      ["yield:supplemental-sources:v1:compoundV3", compoundSnap],
      ["yield:supplemental-sources:v1:aaveV3", aaveSnap],
      ["yield:supplemental-source-run:v1", {
        updatedAt: nowSec - 600,
        value: JSON.stringify({
          version: 1,
          checkedAt: nowSec - 600,
          // beefy hash is stale (refreshed since degraded run); aaveV3 hash is missing (legacy unbound).
          degradedFamilies: ["beefy", "aaveV3"],
          familyCacheResults: { beefy: "retained-previous", aaveV3: "retained-previous" },
          familySnapshotHashes: {
            morpho: supplementalFamilySnapshotHash(morphoSnap),
            pendle: supplementalFamilySnapshotHash(pendleSnap),
            yearnKong: supplementalFamilySnapshotHash(yearnSnap),
            beefy: supplementalFamilySnapshotHash(oldBeefySnap),
            compoundV3: supplementalFamilySnapshotHash(compoundSnap),
          },
        }),
      }],
    ]));

    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]), undefined, undefined, true);
    expect(result.status).toBe("ok");
    const report = publishedReport();
    expect(report.supplementalInventory.findings).toEqual([]);
    expect(report.supplementalUnknownOutcomeFamilies).toEqual(["beefy", "aaveV3"]);
  });

  it("loads published anchor-only seed streaks from yield_history + yield_history_daily for stuck USTB, monthly expiry, reseeding, and direct reads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowSec * 1000);
    lifecycleFixture.coins = [];
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const D = 86_400;
      const insertRaw = sqlite.prepare(
        `INSERT INTO yield_history (
          stablecoin_id, source_key, recorded_at, source_observed_at, is_best,
          apy, apy_base, apy_reward, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'onchain', 'published')`,
      );
      const insertDaily = sqlite.prepare(
        `INSERT INTO yield_history_daily (
          stablecoin_id, source_key, snapshot_date, recorded_at, source_observed_at, is_best,
          apy, apy_base, apy_reward, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'onchain', 'published')`,
      );

      // 1. 13 consecutive stuck USTB seeds in yield_history (never in yield-rankings) -> flagged stuck-anchor-only!
      for (let day = 13; day >= 1; day -= 1) {
        const ts = nowSec - day * D;
        insertRaw.run("ustb-superstate", "onchain:ustb-superstate", ts, ts, 0, 0, null, null, 11.35 + (13 - day) * 0.001);
      }

      // 2a. Monthly-epoch expiry spanning yield_history_daily (day -46) + yield_history (day -10) -> flagged stuck-anchor-only!
      const falconStart = nowSec - 46 * D;
      insertDaily.run(
        "aa-falconx-mev-capital", "onchain:aa-falconx-mev-capital",
        Math.floor(falconStart / D) * D, falconStart, falconStart, 0, 0, null, null, 1.121,
      );
      insertRaw.run("aa-falconx-mev-capital", "onchain:aa-falconx-mev-capital", nowSec - 10 * D, nowSec - 10 * D, 0, 0, null, null, 1.129);

      // 2b. Monthly-epoch within 45d grace (day -25) -> healthy, NOT flagged!
      insertRaw.run("mglo-midas-fasanara", "onchain:mglo-midas-fasanara", nowSec - 25 * D, nowSec - 25 * D, 0, 0, null, null, 1.022);

      // 3a. Healthy reseed: old bootstrap seed (day -40) -> matured full row (day -20) -> fresh reseed (days -2, -1) -> NOT flagged!
      const oldSeed = nowSec - 40 * D;
      insertDaily.run(
        "jtrsy-anemoy", "onchain:jtrsy-anemoy",
        Math.floor(oldSeed / D) * D, oldSeed, oldSeed, 0, 0, null, null, 1.01,
      );
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 20 * D, nowSec - 20 * D, 1, 4.3, 4.3, null, 1.02);
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 2 * D, nowSec - 2 * D, 0, 0, null, null, 1.025);
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 1 * D, nowSec - 1 * D, 0, 0, null, null, 1.026);

      // 3b. Stuck reseed: matured full row (day -25) -> reseed stuck from day -9 through day -1 -> flagged stuck-anchor-only!
      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 25 * D, nowSec - 25 * D, 1, 4.5, 4.5, null, 1.05);
      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 9 * D, nowSec - 9 * D, 0, 0, null, null, 1.055);
      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 1 * D, nowSec - 1 * D, 0, 0, null, null, 1.056);

      // 4. Direct-read onchain source (exchange_rate = NULL, apy_base = 5.2) in yield_history + rankings -> NEVER flagged!
      insertRaw.run("bold-liquity", "onchain:bold-liquity", nowSec - 20 * D, nowSec - 20 * D, 1, 5.2, 5.2, null, null);
      insertRaw.run("bold-liquity", "onchain:bold-liquity", nowSec - 300, nowSec - 300, 1, 5.2, 5.2, null, null);

      mockCaches({
        "yield-rankings": {
          updatedAt: nowSec - 120,
          value: JSON.stringify({
            rankings: [{
              id: "bold-liquity",
              dataSource: "onchain",
              sourceTvlUsd: 25_000_000,
              sourceRisk: { venueProtocol: "liquity-v2" },
              provenance: {
                sourceKey: "onchain:bold-liquity",
                sourceObservedAt: nowSec - 300,
                comparisonAnchorObservedAt: null,
              },
            }],
          }),
        },
      });
      mockGetCaches.mockResolvedValueOnce(new Map());

      const result = await runNonDlYieldCoverageAudit({
        db,
        poolMeta: { mode: "unavailable", updatedAt: null, ageSeconds: null, poolCount: 0, fallbackMode: null },
        unavailablePoolIds: new Set(),
      });
      expect(result.status).toBe("ok");
      const report = publishedReport();
      expect(report.anchorHygiene).toEqual([
        expect.objectContaining({
          stablecoinId: "aa-falconx-mev-capital",
          sourceKey: "onchain:aa-falconx-mev-capital",
          reasons: ["stuck-anchor-only"],
        }),
        expect.objectContaining({
          stablecoinId: "tbill-openeden",
          sourceKey: "onchain:tbill-openeden",
          reasons: ["stuck-anchor-only"],
        }),
        expect.objectContaining({
          stablecoinId: "ustb-superstate",
          sourceKey: "onchain:ustb-superstate",
          reasons: ["stuck-anchor-only"],
        }),
      ]);
    } finally {
      sqlite.close();
    }
  });
});
