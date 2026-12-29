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
vi.mock("../../lib/db-cache", () => ({
  getCache: vi.fn(),
  getCaches: vi.fn(async () => new Map()),
  setCache: vi.fn(),
}));

import { getCache, getCaches, setCache } from "../../lib/db-cache";
import { logCronEvent } from "../../lib/cron-logger";
import type { CronProgressUpdate } from "../../lib/cron-logger";
import {
  auditLifecycleReviews,
  auditManifestAndRankingCompleteness,
  auditOnchainAnchorHygiene,
  auditSupplementalInventory,
  buildCoverageAuditOperatorQueue,
  buildNonDlCoverageAuditSummary,
  buildPublishedVenueRiskConfigMissing,
} from "../yield-coverage-audit/detectors";
import {
  runNonDlYieldCoverageAudit,
  runYieldCoverageAudit,
  summarizeAdapterLifecycle,
} from "../yield-coverage-audit";
import type { YieldAdapterLifecycleEntry } from "../../lib/yield-config/yield-config-registry";
import { applyYieldReviewLedger, buildYieldCoverageEvidenceFingerprint } from "../yield-coverage-audit/review-ledger";
import type { ReviewLedger } from "@shared/types/review-ledgers";
import { findStaleVenueRiskScores, type StaleVenueRiskScore } from "@shared/lib/yield-source-risk-registry";

const ledger = vi.hoisted((): ReviewLedger => ({ schemaVersion: 1, domain: "yield", lastQuarterlyReviewAt: null, entries: {} }));
vi.mock("@shared/data/yield/review-ledger.json", () => ({ default: ledger }));

function watch(item: Parameters<typeof buildYieldCoverageEvidenceFingerprint>[0], now = Date.now()) {
  ledger.entries = { [item.id]: {
    status: "watched", trigger: "Review changed venue evidence", reason: "Checked venue identity",
    decidedAt: new Date(now).toISOString(), evidenceFingerprint: buildYieldCoverageEvidenceFingerprint(item),
    nextReviewAt: new Date(now + 3600000).toISOString(), expiresAt: new Date(now + 7200000).toISOString(),
  } };
}

const EMPTY_RANKINGS = '{"rankings":[]}';
const mockGetCache = vi.mocked(getCache);
const mockGetCaches = vi.mocked(getCaches);
const mockSetCache = vi.mocked(setCache);

afterEach(() => {
  ledger.entries = {};
  mockGetCache.mockReset();
  mockGetCaches.mockReset();
  mockGetCaches.mockResolvedValue(new Map());
  mockSetCache.mockReset();
  vi.mocked(logCronEvent).mockClear();
  lifecycleFixture.coins = undefined;
  lifecycleFixture.registry = undefined;
  vi.useRealTimers();
});

function mockCaches(rows: Record<string, string | { value: string; updatedAt: number } | undefined>) {
  mockGetCache.mockImplementation(async (_db, key) => {
    const row = rows[key];
    return typeof row === "string" ? { value: row, updatedAt: 1_774_526_300 } : row ?? null;
  });
}

const metadataOf = (result: { metadata?: string | null }) => JSON.parse(result.metadata ?? "{}");
const publishedReport = () => JSON.parse(String(mockSetCache.mock.calls.find((call) => call[1] === "yield-coverage-audit")?.[2]));

async function expectDeferred(metadata: Record<string, unknown>, db = mockD1()) {
  const result = await runYieldCoverageAudit(db);
  expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
  expect(metadataOf(result)).toMatchObject(metadata);
  expect(mockSetCache).not.toHaveBeenCalled();
}

describe("coverage detector pre-cap cohorts and review ledger", () => {
  it("keeps all 25 unreviewed venue candidates until durable review and publication", async () => {
    const projects = Array.from({ length: 25 }, (_, i) => `uncurated-lender-${i}`);
    const publishedRows = projects.map((project, i) => ({
      stablecoinId: `coin-${i}`, venueProtocol: `unreviewed-${project}`, sourceKey: `protocol-api:${project}`,
      sourceTvlUsd: 10_000_000,
    }));
    const venueRiskConfigMissing = buildPublishedVenueRiskConfigMissing(publishedRows);
    expect(venueRiskConfigMissing).toHaveLength(25);
    const candidates = buildCoverageAuditOperatorQueue({
      manifestMissingIds: [],
      yieldBearingMissingFromRankings: [],
      venueRiskConfigMissing,
      staleVenueRiskScores: [],
    });
    expect(candidates.recommendationCandidates.filter((item) => item.kind === "venue-risk-config-missing")).toHaveLength(25);

    mockCaches({
      "yield-rankings": JSON.stringify({ rankings: publishedRows.map((row) => ({
        id: row.stablecoinId, sourceTvlUsd: row.sourceTvlUsd,
        sourceRisk: { venueProtocol: row.venueProtocol }, provenance: { sourceKey: row.sourceKey },
      })) }),
    });
    const db = mockD1([{ match: "onchain-seed-streaks", rows: [] }]);
    await runYieldCoverageAudit(db);
    const report = publishedReport();
    expect(report.mode).toBe("non-dl");
    expect(report.dlPoolChecksSkipped).toBe(true);
    expect(report.venueRiskConfigMissingCount).toBe(25);
    expect(report.venueRiskConfigMissing).toHaveLength(20);
    expect(report.queueTotals.totalItemCount).toBe(report.queueTotals.publishedItemCount + report.queueTotals.truncatedItemCount);
    expect(report.queueTotals.byKind["venue-risk-config-missing"]).toBe(25);

    const suppressed = candidates.recommendationCandidates.filter((item) => item.kind === "venue-risk-config-missing").at(-1)!;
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
    expect(reviewed.queueTotals.byKind["venue-risk-config-missing"]).toBe(24);
    expect(reviewed.queueTotals.totalItemCount).toBe(report.queueTotals.totalItemCount - 1);
    expect(reviewed.queueTotals.totalItemCount).toBe(reviewed.queueTotals.publishedItemCount + reviewed.queueTotals.truncatedItemCount);
  });

  it("queues unknown-venue published rows above the high-TVL floor and linked rows without inventing a venue", () => {
    const missing = buildPublishedVenueRiskConfigMissing([
      {
        stablecoinId: "mega-coin",
        venueProtocol: "unreviewed-mega-venue",
        sourceKey: "protocol-api:mega",
        sourceTvlUsd: 2_560_000_000,
      },
      {
        stablecoinId: "mega-sibling",
        venueProtocol: "Unreviewed-Mega-Venue",
        sourceKey: "protocol-api:mega-sibling",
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
      {
        stablecoinId: "base",
        venueProtocol: null,
        sourceKey: "linked-variant:receipt:onchain:receipt",
        sourceTvlUsd: 6_000_000,
      },
    ]);

    expect(missing.map((candidate) => candidate.project))
      .toEqual(["unreviewed-mega-venue", "kong", "linked-variant:receipt"]);
    expect(missing[0]).toMatchObject({
      poolCount: 2,
      totalTvlUsd: 2_600_000_000,
      stablecoinIds: ["mega-coin", "mega-sibling"],
      sourceKeys: ["protocol-api:mega", "protocol-api:mega-sibling"],
    });

    const queue = buildCoverageAuditOperatorQueue({
      manifestMissingIds: [],
      yieldBearingMissingFromRankings: [],
      venueRiskConfigMissing: missing,
      staleVenueRiskScores: [],
    });
    expect(queue.recommendationCandidates).toContainEqual(
      expect.objectContaining({
        id: "venue-risk-config-missing:unreviewed-mega-venue",
        kind: "venue-risk-config-missing",
        stablecoinIds: ["mega-coin", "mega-sibling"],
      }),
    );
    expect(queue.recommendationCandidates).toContainEqual(
      expect.objectContaining({
        sourceKey: "linked-variant:receipt:onchain:receipt",
        reasonCodes: ["venue-attribution-missing"],
      }),
    );
  });
});

describe("runYieldCoverageAudit", () => {
  it("runs directly in non-dl mode and keeps legacy DL counts explicitly null", async () => {
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });
    mockGetCaches.mockResolvedValueOnce(new Map());
    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]));
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({
      mode: "non-dl",
      dlPoolChecksSkipped: true,
      advisoryReasons: [],
      reason: "non-dl-coverage-audit-completed",
    });
    const report = publishedReport();
    expect(report).toMatchObject({
      mode: "non-dl",
      dlPoolChecksSkipped: true,
      deadCuratedPinCount: null,
      totalDlPools: null,
      staleAutoLendingOverrideCount: null,
      ineligibleExplicitPoolCount: null,
      unmatchedHighTvlPoolCount: null,
      venueRiskConfigMissingCount: expect.any(Number),
      staleVenueRiskScoreCount: expect.any(Number),
    });
    expect(report.yieldBearingMissingFromRankings.length).toBeGreaterThan(0);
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
    mockCaches({ "yield-rankings": value });
    const db = mockD1();
    await expectDeferred({ reason: "yield-rankings-cache-malformed" }, db);
    expect(db.getHistory()).toEqual([]);
  });

  it("defers when the yield-rankings cache is missing", async () => {
    mockCaches({});
    await expectDeferred({ reason: "yield-rankings-cache-missing", mode: "non-dl" });
  });

  it("treats a validated empty rankings array as available coverage", async () => {
    lifecycleFixture.coins = [{ id: "sbold-k3-capital", symbol: "sBOLD" }, { id: "susde-ethena", symbol: "sUSDe" }];
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });
    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]));
    expect(result.status).toBe("ok");
    const report = publishedReport();
    expect(report.intentionalGapIds).toContain("sbold-k3-capital");
    expect(report.yieldBearingMissingFromRankings).toEqual(["susde-ethena"]);
    expect(report.queueTotals.byKind["ranking-missing"]).toBe(1);
  });

  it("reports bounded progress stages through cache publication", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T00:00:00Z"));
    mockCaches({
      "yield-rankings": JSON.stringify({
        rankings: [{
          id: "coin-1",
          sourceTvlUsd: 12_000_000,
          sourceRisk: { venueProtocol: "new-unreviewed-venue" },
          provenance: { sourceKey: "protocol-api:new-unreviewed-venue" },
        }],
      }),
    });

    const expectedQueue = buildCoverageAuditOperatorQueue({
      manifestMissingIds: [],
      yieldBearingMissingFromRankings: [],
      venueRiskConfigMissing: buildPublishedVenueRiskConfigMissing([{
        stablecoinId: "coin-1",
        venueProtocol: "new-unreviewed-venue",
        sourceKey: "protocol-api:new-unreviewed-venue",
        sourceTvlUsd: 12_000_000,
      }]),
      staleVenueRiskScores: [],
    });
    const reviewedItem = expectedQueue.recommendationCandidates.find(
      (item) => item.id === "venue-risk-config-missing:new-unreviewed-venue",
    );
    expect(reviewedItem).toBeDefined();
    watch(reviewedItem!);
    const db = mockD1([{ match: "onchain-seed-streaks", rows: [] }]);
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
      expect.objectContaining({ id: "venue-risk-config-missing:new-unreviewed-venue" }),
    );
    expect(cachedReport.operatorReviewSummary.suppressedItemCount).toBe(1);
    expect(progressUpdates.map((update) => update.stage)).toEqual([
      "rankings-load",
      "anchor-seed-load",
      "supplemental-load",
      "audit-evaluate",
      "cache-write",
      "complete",
    ]);
    expect(progressUpdates.every((update) => update.itemsTotal === 5)).toBe(true);
    expect(progressUpdates[progressUpdates.length - 1]).toMatchObject({
      stage: "complete",
      itemsDone: 5,
      metadata: {
        cacheKey: "yield-coverage-audit",
      },
    });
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
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });
    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]));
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
    mockCaches({ "yield-rankings": EMPTY_RANKINGS });

    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]));

    expect(result.status).toBe("ok");
    const report = publishedReport() as {
      queueTotals: { byKind: Record<string, number>; byKindScope: string; totalItemCount: number; publishedItemCount: number; truncatedItemCount: number; suppressedItemCount: number; truncated: boolean };
      operatorQueue: {
        allowedActions: string[];
        headlineGaps: Array<{ kind: string }>;
        recommendationCandidates: Array<{ kind: string }>;
      };
      operatorReviewSummary: { candidateItemCount: number; truncatedItemCount: number };
      deadCuratedPinCount: number | null;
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
    expect(report.queueTotals.truncated).toBe(true);
    expect(report.operatorReviewSummary.candidateItemCount).toBe(
      publishedItems.length
      + report.operatorReviewSummary.truncatedItemCount
      + report.queueTotals.suppressedItemCount,
    );
    expect(report.operatorQueue.allowedActions).toEqual(["accept", "dismiss", "intentional-gap", "watch"]);
    expect(report.deadCuratedPinCount).toBeNull();
    expect(report.lifecycleReviewDueCount).toBe(report.reviewDueAdapters.length);
    const staleVenues = findStaleVenueRiskScores(Date.now());
    expect(staleVenues.length).toBeGreaterThan(20);
    expect(report.staleVenueRiskScores).toEqual(staleVenues);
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

  it("audits supplemental family inventory for missing, stale, empty, and degraded snapshots", () => {
    const audit = auditSupplementalInventory(
      {
        morpho: { updatedAt: nowSec - 600, candidateCount: 15, degraded: false },
        pendle: { updatedAt: nowSec - 50 * 3600, candidateCount: 4, degraded: false },
        yearnKong: { updatedAt: nowSec - 600, candidateCount: 0, degraded: false },
        beefy: { updatedAt: nowSec - 600, candidateCount: 8, degraded: true },
        compoundV3: { updatedAt: nowSec - 600, candidateCount: 9, degraded: false },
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
        {
          stablecoinId: "covered-ok",
          sourceKey: "onchain:covered-ok",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 3600,
          comparisonAnchorObservedAt: nowSec - 7 * 86_400,
        },
        {
          stablecoinId: "aa-falconx-mev-capital",
          sourceKey: "onchain:aa-falconx-mev-capital",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 27 * 86_400,
          comparisonAnchorObservedAt: nowSec - 55 * 86_400,
        },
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
        {
          stablecoinId: "mglo-midas-fasanara",
          sourceKey: "onchain:mglo-midas-fasanara",
          dataSource: "onchain",
          observationKind: "anchor-only",
          sourceObservedAt: nowSec - 25 * 86_400,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 25 * 86_400,
        },
        {
          stablecoinId: "mglobal-midas-fasanara",
          sourceKey: "onchain:mglobal-midas-fasanara",
          dataSource: "onchain",
          observationKind: "full",
          sourceObservedAt: nowSec - 27 * 86_400,
          comparisonAnchorObservedAt: nowSec - 40 * 86_400,
        },
        {
          stablecoinId: "stuck-coin",
          sourceKey: "onchain:stuck-coin",
          dataSource: "onchain",
          observationKind: "anchor-only",
          sourceObservedAt: nowSec - 10 * 3600,
          comparisonAnchorObservedAt: null,
          firstObservedAt: nowSec - 10 * 86_400,
        },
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

  it("persists a complete non-DL coverage audit report end-to-end", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowSec * 1000);
    lifecycleFixture.coins = [{ id: "susde-ethena", symbol: "sUSDe" }, { id: "sbold-k3-capital", symbol: "sBOLD" }];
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
    ]));

    const db = mockD1([{ match: "onchain-seed-streaks", rows: [] }]);
    const result = await runYieldCoverageAudit(db);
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

    const result = await runYieldCoverageAudit(mockD1([{ match: "onchain-seed-streaks", rows: [] }]));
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

      for (let day = 13; day >= 1; day -= 1) {
        const ts = nowSec - day * D;
        insertRaw.run("ustb-superstate", "onchain:ustb-superstate", ts, ts, 0, 0, null, null, 11.35 + (13 - day) * 0.001);
      }

      const falconStart = nowSec - 46 * D;
      insertDaily.run(
        "aa-falconx-mev-capital", "onchain:aa-falconx-mev-capital",
        Math.floor(falconStart / D) * D, falconStart, falconStart, 0, 0, null, null, 1.121,
      );
      insertRaw.run("aa-falconx-mev-capital", "onchain:aa-falconx-mev-capital", nowSec - 10 * D, nowSec - 10 * D, 0, 0, null, null, 1.129);

      insertRaw.run("mglo-midas-fasanara", "onchain:mglo-midas-fasanara", nowSec - 25 * D, nowSec - 25 * D, 0, 0, null, null, 1.022);

      const oldSeed = nowSec - 40 * D;
      insertDaily.run(
        "jtrsy-anemoy", "onchain:jtrsy-anemoy",
        Math.floor(oldSeed / D) * D, oldSeed, oldSeed, 0, 0, null, null, 1.01,
      );
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 20 * D, nowSec - 20 * D, 1, 4.3, 4.3, null, 1.02);
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 2 * D, nowSec - 2 * D, 0, 0, null, null, 1.025);
      insertRaw.run("jtrsy-anemoy", "onchain:jtrsy-anemoy", nowSec - 1 * D, nowSec - 1 * D, 0, 0, null, null, 1.026);

      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 25 * D, nowSec - 25 * D, 1, 4.5, 4.5, null, 1.05);
      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 9 * D, nowSec - 9 * D, 0, 0, null, null, 1.055);
      insertRaw.run("tbill-openeden", "onchain:tbill-openeden", nowSec - 1 * D, nowSec - 1 * D, 0, 0, null, null, 1.056);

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

      const result = await runNonDlYieldCoverageAudit({ db });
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
