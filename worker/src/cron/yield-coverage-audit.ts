import { readYieldRankingsCache } from "../lib/yield-rankings-coin-cache";
/**
 * Monthly yield coverage audit.
 *
 * Identifies DeFiLlama stablecoin pools that are not covered by Pharos yield
 * tracking — either because the pool UUID is not in YIELD_POOL_MAP, or because
 * the protocol is not in LENDING_PROTOCOL_ALLOWLIST — and persists a summary
 * report to the cache for operator review.
 */

import { logCronEvent, type CronProgressReporter, type CronResult } from "../lib/cron-logger";
import { createCronResult } from "../lib/cron-result";
import { throwIfAborted } from "../lib/abort";
import { readCachedJson } from "../lib/api-cache-read";
import { getCache, getCaches, setCache } from "../lib/db-cache";
import { runWithOverloadRetry } from "../lib/d1-overload-retry";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { reportCronProgress } from "../lib/cron-progress";
import {
  REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
  type SupplementalSourceFamilyKey,
} from "../lib/yield-config/family-registry";
import {
  getYieldSupplementalFamilyCacheKey,
  getYieldSupplementalRunOutcomeCacheKey,
  parseYieldSupplementalRunOutcomeDetailed,
  parseYieldSupplementalSourcesCache,
  supplementalFamilySnapshotHash,
} from "../lib/yield-cache-readers";
import { loadDlStablecoinPools } from "./yield-sync/sources-dl";
import { AUTO_LENDING_POOL_MAP, LENDING_PROTOCOL_ALLOWLIST } from "../lib/yield-config/yield-config-lending-protocols";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "../lib/yield-config/yield-config-explicit-pools";
import { YIELD_ADAPTER_MANIFEST } from "../lib/yield-config/yield-config";
import { YIELD_POOL_MAP } from "../lib/yield-config/yield-config-pools";
import { computeSafetyScoresSnapshot, type PublishedSafetyScoresResultMap } from "../lib/safety-scores";
import { loadStablecoinSupplyMapFromCacheValue, type StablecoinSupplyMapState } from "./yield-sync/state";
import type { YieldAdapterLifecycleEntry } from "../lib/yield-config/yield-config-registry";
import { YIELD_ADAPTER_LIFECYCLE } from "../lib/yield-config/yield-config-rate-sources";
import { applyYieldReviewLedger } from "./yield-coverage-audit/review-ledger";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { findStaleVenueRiskScores } from "@shared/lib/yield-source-risk-registry";
import { ACTIVE_YIELD_BEARING_STABLECOINS } from "@shared/lib/tracked-stablecoin-utils";
import {
  YieldCoverageAuditRankingsSchema,
  type YieldAdapterLifecycle,
  type YieldSourceInputMeta,
} from "@shared/types/yield";
import {
  auditExplicitYieldPools,
  buildCoverageAuditOperatorQueue,
  buildNonDlCoverageAuditSummary,
  buildProtocolCategoryLookupFromCachePayload,
  identifyCoverageGaps,
  identifyDeadCuratedPins,
  identifyStaleAutoLendingOverrides,
  isHighConfidenceProtocolCategory,
  type OnchainAnchorHygieneRow,
  type PublishedYieldVenueRow,
  type SupplementalInventorySnapshotInput,
} from "./yield-coverage-audit/detectors";

const OPERATOR_QUEUE_ITEM_LIMIT = 20;
const REPORT_HEADLINE_ITEM_LIMIT = 50;
const LIFECYCLE_BUCKET_LIMIT = 100;
const YIELD_COVERAGE_AUDIT_PROGRESS_STAGES = 5;
// Bound history scan to 90d so raw + daily archive queries stay indexed while
// covering both 8d standard and 45d monthly-epoch anchor-maturation grace bands.
const ONCHAIN_SEED_STREAK_LOOKBACK_SEC = 90 * DAY_SECONDS;

export interface ProtocolCategoryAuditMeta {
  cacheKey: typeof CIRCUIT_SOURCE.DL_PROTOCOLS;
  status: "ok" | "missing" | "malformed";
  protocolCount: number;
  categorizedProtocolCount: number;
  highConfidenceCategoryCount: number;
}

async function loadProtocolCategoryLookup(db: D1Database): Promise<{
  categoriesByProject: Map<string, string>;
  meta: ProtocolCategoryAuditMeta;
}> {
  const cached = await getCache(db, CIRCUIT_SOURCE.DL_PROTOCOLS);
  const parsed = readCachedJson<unknown>("yield-coverage-audit", CIRCUIT_SOURCE.DL_PROTOCOLS, cached);
  const admitted = parsed.status === "ok"
    ? buildProtocolCategoryLookupFromCachePayload(parsed.data)
    : null;

  if (parsed.status !== "ok" || admitted == null) {
    return {
      categoriesByProject: new Map(),
      meta: {
        cacheKey: CIRCUIT_SOURCE.DL_PROTOCOLS,
        status: parsed.status === "ok" ? "malformed" : parsed.status,
        protocolCount: 0,
        categorizedProtocolCount: 0,
        highConfidenceCategoryCount: 0,
      },
    };
  }

  const { categoriesByProject, protocolCount } = admitted;
  return {
    categoriesByProject,
    meta: {
      cacheKey: CIRCUIT_SOURCE.DL_PROTOCOLS,
      status: "ok",
      protocolCount,
      categorizedProtocolCount: categoriesByProject.size,
      highConfidenceCategoryCount: [...categoriesByProject.values()]
        .filter(isHighConfidenceProtocolCategory).length,
    },
  };
}

export interface LifecycleAdapterBucketItem {
  stablecoinId: string;
  code: string;
  since: string;
  nextReviewAt?: string;
  note?: string;
}

export interface LifecycleSummary {
  active: number;
  quarantined: number;
  intentionalGap: number;
  experimental: number;
}

export interface LifecycleAuditBuckets {
  lifecycleSummary: LifecycleSummary;
  quarantinedAdapters: LifecycleAdapterBucketItem[];
  intentionalGaps: LifecycleAdapterBucketItem[];
  /**
   * Quarantined or intentionally uncovered adapters whose registry
   * `nextReviewAt` has arrived. The registry date is advisory, so the audit is
   * the only place a past-due lifecycle review becomes visible.
   */
  reviewDueAdapters: LifecycleAdapterBucketItem[];
  reviewDueAdapterCount: number;
  reviewDueAdaptersTruncated: boolean;
}

function lifecycleBucketKey(lifecycle: YieldAdapterLifecycle): keyof LifecycleSummary {
  switch (lifecycle) {
    case "active":
      return "active";
    case "quarantined":
      return "quarantined";
    case "intentional-gap":
      return "intentionalGap";
    case "experimental":
      return "experimental";
  }
}

function isLifecycleReviewDue(nextReviewAt: string | undefined, nowMs: number): boolean {
  if (!nextReviewAt) return false;
  // Registry dates are calendar days (`YYYY-MM-DD`); a review is due once that
  // UTC day starts. Full ISO timestamps are parsed as-is.
  const dueMs = Date.parse(nextReviewAt.length === 10 ? `${nextReviewAt}T00:00:00Z` : nextReviewAt);
  return Number.isFinite(dueMs) && dueMs <= nowMs;
}

/**
 * Pure function: given the set of yield-bearing stablecoin IDs and the typed
 * adapter lifecycle registry, returns a summary count and bounded actionable
 * lists of quarantined adapters, intentional gaps, and past-due reviews.
 */
export function summarizeAdapterLifecycle(
  yieldBearingIds: readonly string[],
  lifecycleRegistry: Record<string, YieldAdapterLifecycleEntry> = YIELD_ADAPTER_LIFECYCLE,
  nowMs: number = Date.now(),
): LifecycleAuditBuckets {
  const summary: LifecycleSummary = {
    active: 0,
    quarantined: 0,
    intentionalGap: 0,
    experimental: 0,
  };
  const quarantinedAdapters: LifecycleAdapterBucketItem[] = [];
  const intentionalGaps: LifecycleAdapterBucketItem[] = [];
  const reviewDueAdapters: LifecycleAdapterBucketItem[] = [];

  for (const stablecoinId of yieldBearingIds) {
    const entry = lifecycleRegistry[stablecoinId] ?? { lifecycle: "active" };
    summary[lifecycleBucketKey(entry.lifecycle)] += 1;

    if (entry.lifecycle === "quarantined" && entry.reason) {
      const item: LifecycleAdapterBucketItem = {
        stablecoinId,
        code: entry.reason.code,
        since: entry.reason.since,
        nextReviewAt: entry.reason.nextReviewAt,
        note: entry.reason.note,
      };
      quarantinedAdapters.push(item);
      if (isLifecycleReviewDue(entry.reason.nextReviewAt, nowMs)) reviewDueAdapters.push(item);
    } else if (entry.lifecycle === "intentional-gap" && entry.reason) {
      const item: LifecycleAdapterBucketItem = {
        stablecoinId,
        code: entry.reason.code,
        since: entry.reason.since,
        nextReviewAt: entry.reason.nextReviewAt,
        note: entry.reason.note,
      };
      intentionalGaps.push(item);
      if (isLifecycleReviewDue(entry.reason.nextReviewAt, nowMs)) reviewDueAdapters.push(item);
    }
  }

  quarantinedAdapters.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));
  intentionalGaps.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));
  reviewDueAdapters.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));

  return {
    lifecycleSummary: summary,
    quarantinedAdapters: quarantinedAdapters.slice(0, LIFECYCLE_BUCKET_LIMIT),
    intentionalGaps: intentionalGaps.slice(0, LIFECYCLE_BUCKET_LIMIT),
    reviewDueAdapters: reviewDueAdapters.slice(0, LIFECYCLE_BUCKET_LIMIT),
    reviewDueAdapterCount: reviewDueAdapters.length,
    reviewDueAdaptersTruncated: reviewDueAdapters.length > LIFECYCLE_BUCKET_LIMIT,
  };
}

async function loadStablecoinSupplyMapForAudit(db: D1Database, startSec: number) {
  const row = await getCache(db, "stablecoins");
  const supplyMeta = {
    updatedAt: row?.updatedAt ?? null,
    assessedAt: startSec,
    maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
  };
  if (row) {
    const clock = assessFreshnessTimestamp(startSec, row.updatedAt, 0);
    const state: StablecoinSupplyMapState | null = clock.reason ??
      (clock.ageSeconds != null && clock.ageSeconds > supplyMeta.maxAgeSec ? "stale" : null);
    if (state) return { state, supplyById: new Map<string, number>(), supplyMeta };
  }
  return { ...loadStablecoinSupplyMapFromCacheValue(row?.value), supplyMeta };
}

async function loadSafetyScoresForAudit(db: D1Database): Promise<PublishedSafetyScoresResultMap> {
  return computeSafetyScoresSnapshot(db);
}

interface OnchainSeedStreakQueryRow {
  stablecoin_id: string;
  source_key: string;
  first_observed_at: number | null;
  latest_source_observed_at: number | null;
  latest_seed_recorded_at: number;
}

/**
 * Loads active published anchor-only seed streaks across `yield_history` and
 * `yield_history_daily` so history-only seeds (which never enter `yield-rankings`)
 * are evaluated against the 8d / 45d maturation grace windows.
 *
 * A series is in a seed streak only when its latest published row is an
 * anchor-only seed (`data_source = 'onchain'`, `exchange_rate > 0`, `is_best = 0`,
 * `apy = 0`, `apy_base IS NULL`, `apy_reward IS NULL`). Direct-read on-chain
 * sources (`exchange_rate IS NULL`) and matured full rows (`apy_base IS NOT NULL`)
 * are excluded, and reseeding after a prior full row measures the streak from the
 * first seed strictly after the last full row.
 */
async function loadPublishedOnchainAnchorSeedStreaks(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<OnchainAnchorHygieneRow[]> {
  const cutoffRecordedAt = Math.max(0, nowSec - ONCHAIN_SEED_STREAK_LOOKBACK_SEC);
  const cutoffSnapshotDate = Math.floor(cutoffRecordedAt / DAY_SECONDS) * DAY_SECONDS;
  const rows = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `WITH onchain_rows AS (
             SELECT
               stablecoin_id,
               source_key,
               recorded_at,
               source_observed_at,
               CASE
                 WHEN exchange_rate > 0
                  AND is_best = 0
                  AND apy = 0
                  AND apy_base IS NULL
                  AND apy_reward IS NULL
                 THEN 1 ELSE 0
               END AS is_seed
             FROM yield_history
             WHERE data_source = 'onchain'
               AND (publication_generation_id IS NULL OR publication_state = 'published')
               AND recorded_at >= ?
             UNION ALL
             SELECT
               stablecoin_id,
               source_key,
               recorded_at,
               source_observed_at,
               CASE
                 WHEN exchange_rate > 0
                  AND is_best = 0
                  AND apy = 0
                  AND apy_base IS NULL
                  AND apy_reward IS NULL
                 THEN 1 ELSE 0
               END AS is_seed
             FROM yield_history_daily
             WHERE data_source = 'onchain'
               AND (publication_generation_id IS NULL OR publication_state = 'published')
               AND snapshot_date >= ?
               AND recorded_at >= ?
           ),
           series_bounds AS (
             SELECT
               stablecoin_id,
               source_key,
               MAX(CASE WHEN is_seed = 0 THEN recorded_at END) AS last_full_recorded_at,
               MAX(CASE WHEN is_seed = 1 THEN recorded_at END) AS latest_seed_recorded_at
             FROM onchain_rows
             GROUP BY stablecoin_id, source_key
             HAVING latest_seed_recorded_at IS NOT NULL
               AND (last_full_recorded_at IS NULL OR latest_seed_recorded_at > last_full_recorded_at)
           )
           SELECT /* pharos:yield-coverage-audit:onchain-seed-streaks */
             b.stablecoin_id,
             b.source_key,
             MIN(COALESCE(r.source_observed_at, r.recorded_at)) AS first_observed_at,
             (
               SELECT r2.source_observed_at
               FROM onchain_rows r2
               WHERE r2.stablecoin_id = b.stablecoin_id
                 AND r2.source_key = b.source_key
                 AND r2.is_seed = 1
                 AND (b.last_full_recorded_at IS NULL OR r2.recorded_at > b.last_full_recorded_at)
               ORDER BY r2.recorded_at DESC,
                        CASE WHEN r2.source_observed_at IS NULL THEN 1 ELSE 0 END ASC,
                        r2.source_observed_at DESC
               LIMIT 1
             ) AS latest_source_observed_at,
             b.latest_seed_recorded_at
           FROM series_bounds b
           JOIN onchain_rows r
             ON r.stablecoin_id = b.stablecoin_id
            AND r.source_key = b.source_key
            AND r.is_seed = 1
            AND (b.last_full_recorded_at IS NULL OR r.recorded_at > b.last_full_recorded_at)
           GROUP BY b.stablecoin_id, b.source_key, b.latest_seed_recorded_at
           ORDER BY b.stablecoin_id, b.source_key`,
        )
        .bind(cutoffRecordedAt, cutoffSnapshotDate, cutoffRecordedAt)
        .all<OnchainSeedStreakQueryRow>(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return (rows.results ?? []).map((row) => ({
    stablecoinId: row.stablecoin_id,
    sourceKey: row.source_key,
    dataSource: "onchain",
    observationKind: "anchor-only" as const,
    sourceObservedAt: row.latest_source_observed_at ?? null,
    comparisonAnchorObservedAt: null,
    firstObservedAt: row.first_observed_at ?? null,
  }));
}

/**
 * Self-contained non-DL coverage audit path when DeFiLlama pools are absent.
 * Audits supplemental family snapshots, manifest/ranking completeness, on-chain
 * anchor hygiene (including history-only seed streaks), lifecycle deadlines, and
 * venue-risk coverage, then persists the report under `yield-coverage-audit`.
 */
export async function runNonDlYieldCoverageAudit(params: {
  db: D1Database;
  signal?: AbortSignal;
  poolMeta: YieldSourceInputMeta;
  unavailablePoolIds: ReadonlySet<string>;
  dlPoolFailure?: string | null;
  reportAuditProgress?: (
    stage: string,
    message: string,
    itemsDone: number,
    metadata?: Record<string, unknown>,
  ) => Promise<void>;
}): Promise<CronResult> {
  const {
    db,
    signal,
    poolMeta,
    unavailablePoolIds,
    dlPoolFailure = null,
    reportAuditProgress = async () => {},
  } = params;
  const rankingsCacheRow = await readYieldRankingsCache(db);
  const rankingsCache = readCachedJson<unknown>("yield-coverage-audit", "yield-rankings", rankingsCacheRow);
  const validatedRankings = rankingsCache.status === "ok"
    ? YieldCoverageAuditRankingsSchema.safeParse(rankingsCache.data)
    : null;
  if (!validatedRankings?.success) {
    const reason = rankingsCache.status === "missing"
      ? "yield-rankings-cache-missing"
      : "yield-rankings-cache-malformed";
    await reportAuditProgress("complete", "Non-DL yield coverage audit deferred pending a readable rankings cache", 5, {
      reason,
      mode: "non-dl",
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason, mode: "non-dl", poolMeta },
    });
  }

  const nowMs = Date.now();
  const reportedAt = Math.floor(nowMs / 1000);
  const publishedRankingRows = validatedRankings.data.rankings;
  const publishedYieldIds = new Set(
    publishedRankingRows
      .map((ranking) => ranking.id)
      .filter((id): id is string => typeof id === "string"),
  );
  const publishedVenueRows: PublishedYieldVenueRow[] = publishedRankingRows.flatMap((ranking) => {
    const stablecoinId = ranking.id;
    if (typeof stablecoinId !== "string") return [];
    return [
      {
        stablecoinId,
        venueProtocol: ranking.sourceRisk?.venueProtocol ?? null,
        sourceKey: ranking.provenance?.sourceKey ?? null,
        sourceTvlUsd: ranking.sourceTvlUsd ?? null,
      },
      ...(ranking.altSources ?? []).map((alternate) => ({
        stablecoinId,
        venueProtocol: alternate.sourceRisk?.venueProtocol ?? null,
        sourceKey: alternate.sourceKey ?? null,
        sourceTvlUsd: alternate.sourceTvlUsd ?? null,
      })),
    ];
  });
  const anchorRows: OnchainAnchorHygieneRow[] = publishedRankingRows.flatMap((ranking) => {
    if (ranking.dataSource !== "onchain" || !ranking.provenance?.sourceKey) return [];
    return [{
      stablecoinId: ranking.id,
      sourceKey: ranking.provenance.sourceKey,
      dataSource: ranking.dataSource,
      observationKind: "full",
      sourceObservedAt: ranking.provenance.sourceObservedAt ?? null,
      comparisonAnchorObservedAt: ranking.provenance.comparisonAnchorObservedAt ?? null,
    }];
  });
  const publishedAnchorKeys = new Set(
    anchorRows.map((row) => `${row.stablecoinId}::${row.sourceKey}`),
  );
  const seedStreakRows = await loadPublishedOnchainAnchorSeedStreaks(db, reportedAt, signal);
  for (const seedRow of seedStreakRows) {
    if (publishedAnchorKeys.has(`${seedRow.stablecoinId}::${seedRow.sourceKey}`)) continue;
    anchorRows.push(seedRow);
  }

  const outcomeKey = getYieldSupplementalRunOutcomeCacheKey();
  const familyKeys = REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS.map((family) => ({
    family,
    cacheKey: getYieldSupplementalFamilyCacheKey(family),
  }));
  const cacheRows = await getCaches(
    db,
    [...familyKeys.map((entry) => entry.cacheKey), outcomeKey],
    signal,
  );
  throwIfAborted(signal);
  const outcomeRaw = cacheRows.get(outcomeKey)?.value;
  const runOutcome = outcomeRaw ? parseYieldSupplementalRunOutcomeDetailed(outcomeRaw) : null;
  const degradedFamilies = new Set<SupplementalSourceFamilyKey>();
  const unknownOutcomeFamilies: SupplementalSourceFamilyKey[] = [];
  const supplementalSnapshots = new Map<SupplementalSourceFamilyKey, SupplementalInventorySnapshotInput>();
  for (const { family, cacheKey } of familyKeys) {
    const row = cacheRows.get(cacheKey) ?? null;
    const expectedHash = runOutcome?.familySnapshotHashes[family];
    const currentHash = supplementalFamilySnapshotHash(row);
    // R6 (ADR-33): honour a degraded outcome only when it binds the exact family
    // value/publication clock currently cached. Missing or mismatched hashes stay
    // explicitly unattributed instead of marking a refreshed family degraded.
    if (!expectedHash || expectedHash !== currentHash) {
      unknownOutcomeFamilies.push(family);
    } else if (runOutcome?.degradedFamilies.includes(family)) {
      degradedFamilies.add(family);
    }
    if (!row) continue;
    const parsed = parseYieldSupplementalSourcesCache(row.value, row.updatedAt, reportedAt, family);
    if (!parsed) continue;
    supplementalSnapshots.set(family, {
      updatedAt: parsed.updatedAt,
      candidateCount: parsed.candidates.length,
      degraded: degradedFamilies.has(family),
    });
  }

  const summary = buildNonDlCoverageAuditSummary({
    nowSec: reportedAt,
    supplementalSnapshots,
    manifestEntries: YIELD_ADAPTER_MANIFEST,
    publishedStablecoinIds: publishedYieldIds,
    publishedVenueRows,
    anchorRows,
  });
  const lifecycleBuckets = summarizeAdapterLifecycle(
    ACTIVE_YIELD_BEARING_STABLECOINS.map((coin) => coin.id),
    YIELD_ADAPTER_LIFECYCLE,
    nowMs,
  );
  const { queue: operatorQueue, summary: operatorReviewSummary } =
    applyYieldReviewLedger(summary.operatorQueue, nowMs, OPERATOR_QUEUE_ITEM_LIMIT);
  const queueTotals = {
    byKind: operatorReviewSummary.visibleByKind,
    byKindScope: "full-visible" as const,
    totalItemCount: operatorReviewSummary.visibleItemCount,
    publishedItemCount: operatorReviewSummary.publishedItemCount,
    truncatedItemCount: operatorReviewSummary.truncatedItemCount,
    suppressedItemCount: operatorReviewSummary.suppressedItemCount,
    truncated: operatorReviewSummary.truncatedItemCount > 0,
  };
  const rankingsUpdatedAt = rankingsCacheRow?.updatedAt ?? null;
  const auditCounts = {
    totalDlPools: null,
    dlPoolChecksSkipped: true,
    advisoryReasons: ["dl-pool-checks-skipped"],
    dlRejectedPoolCount: null,
    deadCuratedPinCount: null,
    staleAutoLendingOverrideCount: null,
    ineligibleExplicitPoolCount: null,
    unmatchedHighTvlPoolCount: null,
    manifestYieldBearingCount: YIELD_ADAPTER_MANIFEST.length,
    supplementalHealthyFamilyCount: summary.supplementalInventory.healthyCount,
    supplementalFindingCount: summary.supplementalInventory.findings.length,
    anchorHygieneFindingCount: summary.anchorHygiene.length,
    lifecycleReviewFindingCount: summary.lifecycleReviews.length,
    lifecycleReviewDueCount: lifecycleBuckets.reviewDueAdapterCount,
    venueRiskConfigMissingCount: summary.venueRiskConfigMissing.length,
    staleVenueRiskScoreCount: summary.staleVenueRiskScores.length,
  };
  const report = {
    mode: "non-dl" as const,
    reportedAt,
    ...auditCounts,
    dlRejectedPoolIds: [...unavailablePoolIds].slice(0, REPORT_HEADLINE_ITEM_LIMIT),
    supplementalInventory: summary.supplementalInventory,
    supplementalUnknownOutcomeFamilies: unknownOutcomeFamilies,
    anchorHygiene: summary.anchorHygiene,
    lifecycleReviews: summary.lifecycleReviews,
    manifestMissingIds: summary.manifestAndRanking.manifestMissingIds,
    intentionalGapIds: summary.manifestAndRanking.intentionalGapIds,
    yieldBearingMissingFromRankings: summary.manifestAndRanking.yieldBearingMissingFromRankings,
    venueRiskConfigMissing: summary.venueRiskConfigMissing.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    staleVenueRiskScores: summary.staleVenueRiskScores,
    operatorQueue,
    operatorReviewSummary,
    queueTotals,
    reviewDueAdapters: lifecycleBuckets.reviewDueAdapters,
    reviewDueAdaptersTruncated: lifecycleBuckets.reviewDueAdaptersTruncated,
    lifecycleSummary: lifecycleBuckets.lifecycleSummary,
    quarantinedAdapters: lifecycleBuckets.quarantinedAdapters,
    intentionalGaps: lifecycleBuckets.intentionalGaps,
    poolMeta,
    rankingsMeta: {
      updatedAt: rankingsUpdatedAt,
      ageSeconds: rankingsUpdatedAt == null ? null : Math.max(0, reportedAt - rankingsUpdatedAt),
    },
  };

  await reportAuditProgress("cache-write", "Publishing non-DL yield coverage audit cache", 4, {
    cacheKey: "yield-coverage-audit",
    mode: "non-dl",
    countTotals: auditCounts,
  });
  throwIfAborted(signal);
  await setCache(db, "yield-coverage-audit", JSON.stringify(report));
  if (lifecycleBuckets.reviewDueAdapterCount > 0) {
    await logCronEvent(db, {
      job: "yield-coverage-audit",
      eventType: "lifecycle-review-due",
      severity: "warning",
      message: `${lifecycleBuckets.reviewDueAdapterCount} adapter lifecycle review(s) are past due.`,
      metadata: {
        lifecycleReviewDueCount: lifecycleBuckets.reviewDueAdapterCount,
        reviewDueAdaptersTruncated: lifecycleBuckets.reviewDueAdaptersTruncated,
        reviewDue: lifecycleBuckets.reviewDueAdapters.map((adapter) => ({
          stablecoinId: adapter.stablecoinId,
          code: adapter.code,
          nextReviewAt: adapter.nextReviewAt ?? null,
        })),
      },
    });
  }
  await reportAuditProgress("complete", "Published non-DL yield coverage audit cache", 5, {
    cacheKey: "yield-coverage-audit",
    mode: "non-dl",
    countTotals: auditCounts,
  });

  const itemCount =
    summary.supplementalInventory.findings.length
    + summary.anchorHygiene.length
    + summary.lifecycleReviews.length
    + summary.venueRiskConfigMissing.length
    + summary.staleVenueRiskScores.length
    + summary.manifestAndRanking.manifestMissingIds.length
    + summary.manifestAndRanking.yieldBearingMissingFromRankings.length;

  return createCronResult({
    status: dlPoolFailure ? "degraded" : "ok",
    itemCount,
    productivity: { productive: true },
    metadata: {
      reason: dlPoolFailure ?? "non-dl-coverage-audit-completed",
      mode: "non-dl",
      outputPublishedAt: reportedAt,
      ...auditCounts,
      manifestMissingCount: summary.manifestAndRanking.manifestMissingIds.length,
      intentionalGapCount: summary.manifestAndRanking.intentionalGapIds.length,
      yieldBearingMissingFromRankingsCount: summary.manifestAndRanking.yieldBearingMissingFromRankings.length,
      operatorSuppressedItemCount: operatorQueue.suppressedItemCount,
      operatorQueueTruncated: queueTotals.truncated,
      supplementalUnknownOutcomeFamilies: unknownOutcomeFamilies,
    },
  });
}

/**
 * Async cron function: loads DL pools from cache, loads the existing yield
 * coverage state from the DB, computes gaps, and persists a summary report.
 */
export async function runYieldCoverageAudit(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  dlYieldsDisabled?: boolean,
): Promise<CronResult> {
  const startSec = Math.floor(Date.now() / 1000);
  const reportAuditProgress = async (
    stage: string,
    message: string,
    itemsDone: number,
    metadata: Record<string, unknown> = {},
  ) => {
    await reportCronProgress(reportProgress, {
      stage,
      message,
      providerFamily: "yield-coverage-audit",
      itemsDone,
      itemsTotal: YIELD_COVERAGE_AUDIT_PROGRESS_STAGES,
      metadata,
    });
  };

  // Load DL stablecoin pools (uses cache written by dex-liquidity sync)
  await reportAuditProgress("pool-load", "Loading DeFiLlama stablecoin yield pools", 0, {
    providerFamilies: ["defillama-yields"],
  });
  const {
    pools: dlPools,
    meta: poolMeta,
    envelopeRejectedCount: dlApyEnvelopeRejectedCount = 0,
    envelopeRejectedPoolIds = [],
    rejectedPoolIds = [],
  } = await loadDlStablecoinPools(db, signal, dlYieldsDisabled);
  const dlPoolChecksSkipped = dlYieldsDisabled === true || poolMeta.mode === "unavailable" || dlPools.length === 0;
  const dlPoolFailure = dlPoolChecksSkipped && !dlYieldsDisabled
    ? `dl-pools:${poolMeta.fallbackMode ?? "unavailable"}` : null;
  const measuredPoolCount = (count: number) => dlPoolChecksSkipped ? null : count;
  const unavailablePoolIds = new Set([...envelopeRejectedPoolIds, ...rejectedPoolIds]);
  await reportAuditProgress("pool-load", "Loaded DeFiLlama stablecoin yield pools", 1, {
    providerFamilies: ["defillama-yields"],
    countTotals: {
      dlPools: measuredPoolCount(dlPools.length),
      dlApyEnvelopeRejectedCount: measuredPoolCount(dlApyEnvelopeRejectedCount),
    },
    poolMeta,
  });
  throwIfAborted(signal);

  await reportAuditProgress("protocol-category-load", "Loading DeFiLlama protocol categories", 1, {
    providerFamilies: ["defillama-protocols"],
    cacheKey: CIRCUIT_SOURCE.DL_PROTOCOLS,
  });
  const protocolCategoryLookup = await loadProtocolCategoryLookup(db);
  await reportAuditProgress("protocol-category-load", "Loaded DeFiLlama protocol categories", 2, {
    providerFamilies: ["defillama-protocols"],
    cacheKey: protocolCategoryLookup.meta.cacheKey,
    protocolCategoryStatus: protocolCategoryLookup.meta.status,
    countTotals: {
      protocols: protocolCategoryLookup.meta.protocolCount,
      categorizedProtocols: protocolCategoryLookup.meta.categorizedProtocolCount,
      highConfidenceCategories: protocolCategoryLookup.meta.highConfidenceCategoryCount,
    },
  });

  if (dlPoolChecksSkipped) {
    return runNonDlYieldCoverageAudit({
      db,
      signal,
      poolMeta,
      unavailablePoolIds,
      dlPoolFailure,
      reportAuditProgress,
    });
  }
  const rankingsCacheRow = await readYieldRankingsCache(db);
  const rankingsCache = readCachedJson<unknown>(
    "yield-coverage-audit",
    "yield-rankings",
    rankingsCacheRow,
  );
  const validatedRankings = rankingsCache.status === "ok"
    ? YieldCoverageAuditRankingsSchema.safeParse(rankingsCache.data)
    : null;
  if (!validatedRankings?.success) {
    const reason = rankingsCache.status === "missing"
      ? "yield-rankings-cache-missing"
      : "yield-rankings-cache-malformed";
    await reportAuditProgress("complete", "Yield coverage audit deferred pending a readable rankings cache", 5, {
      reason,
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason },
    });
  }
  const publishedRankingRows = validatedRankings.data.rankings;
  const publishedYieldIds = new Set(
    publishedRankingRows
      .map((ranking) => ranking.id)
      .filter((id): id is string => typeof id === "string"),
  );
  // Selected and retained alternate rows both publish venue evidence, and both
  // carry the registry gap A10 has to queue.
  const publishedVenueRows: PublishedYieldVenueRow[] = publishedRankingRows.flatMap((ranking) => {
    const stablecoinId = ranking.id;
    if (typeof stablecoinId !== "string") return [];
    return [
      {
        stablecoinId,
        venueProtocol: ranking.sourceRisk?.venueProtocol ?? null,
        sourceKey: ranking.provenance?.sourceKey ?? null,
        sourceTvlUsd: ranking.sourceTvlUsd ?? null,
      },
      ...(ranking.altSources ?? []).map((alternate) => ({
        stablecoinId,
        venueProtocol: alternate.sourceRisk?.venueProtocol ?? null,
        sourceKey: alternate.sourceKey ?? null,
        sourceTvlUsd: alternate.sourceTvlUsd ?? null,
      })),
    ];
  });
  await reportAuditProgress("safety-supply-load", "Loading stablecoin supply and safety snapshots", 2, {
    providerFamilies: ["stablecoins-cache", "safety-scores"],
  });
  const supplySnapshot = await loadStablecoinSupplyMapForAudit(db, startSec);
  const stablecoinSupplyById = supplySnapshot.supplyById;
  const safetySnapshot = await loadSafetyScoresForAudit(db);
  await reportAuditProgress("safety-supply-load", "Loaded stablecoin supply and safety snapshots", 3, {
    providerFamilies: ["stablecoins-cache", "safety-scores"],
    countTotals: {
      stablecoinSupplyRows: stablecoinSupplyById.size,
      safetyScoresComputed: safetySnapshot.coveredCount,
      safetyScoresExpected: safetySnapshot.trackedCount,
    },
    safetySnapshotKind: safetySnapshot.kind,
    stablecoinSupplyMapState: supplySnapshot.state,
    safetySnapshotReason: safetySnapshot.reason ?? null,
    safetySnapshotSource: safetySnapshot.source,
    safetyScoreIdentity: safetySnapshot.safetyScoreIdentity,
  });
  throwIfAborted(signal);
  if (safetySnapshot.kind !== "ok" || safetySnapshot.safetyScoreIdentity == null) {
    const reason =
      safetySnapshot.reason ??
      "safety-score-v9-publication:identity-missing";
    await reportAuditProgress("complete", "Yield coverage audit deferred pending an identified safety snapshot", 5, {
      reason,
      safetySnapshotSource: safetySnapshot.source,
      safetyScoreIdentity: safetySnapshot.safetyScoreIdentity,
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: `safety-snapshot-unavailable:${reason}`,
        safetySnapshotSource: safetySnapshot.source,
        safetyScoreIdentity: safetySnapshot.safetyScoreIdentity,
        safetyScoresComputed: safetySnapshot.coveredCount,
        safetyScoresExpected: safetySnapshot.trackedCount,
      },
    });
  }
  if (supplySnapshot.state !== "ok") {
    const reason = `stablecoins-cache-${supplySnapshot.state}`;
    await reportAuditProgress("complete", "Yield coverage audit deferred pending an available supply snapshot", 5, {
      reason,
      stablecoinSupplyMapState: supplySnapshot.state,
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason, stablecoinSupplyMapState: supplySnapshot.state, supplyMeta: supplySnapshot.supplyMeta },
    });
  }
  // Every identifiable row the validator rejected (envelope, missing symbol,
  // null TVL, ...) was read this run, so its pin is unavailable rather than dead.
  const explicit = dlPoolChecksSkipped ? { eligible: new Set<string>(), failures: [] }
    : auditExplicitYieldPools(dlPools, stablecoinSupplyById, unavailablePoolIds, safetySnapshot.scores);
  // Failed pins have their own findings. Do not recommend adding them again.
  const failedExplicitIds = new Set(explicit.failures.map((row) => row.pool));
  const coveredPools = new Set([
    ...Object.values(YIELD_POOL_MAP),
    ...Object.values(AUTO_LENDING_POOL_MAP),
    ...explicit.eligible,
  ]);
  // This detector also checks published venue risk independently of the DL pool loop.
  const gaps = identifyCoverageGaps(
    dlPoolChecksSkipped ? [] : dlPools.filter((pool) => !failedExplicitIds.has(pool.pool)),
    coveredPools,
    LENDING_PROTOCOL_ALLOWLIST,
    protocolCategoryLookup.categoriesByProject,
    { publishedVenueRows, publishedStablecoinIds: publishedYieldIds },
  );
  const staleAutoLendingOverrides = dlPoolChecksSkipped ? [] : identifyStaleAutoLendingOverrides(dlPools, {
    stablecoinSupplyById,
    stablecoinSupplyMapState: supplySnapshot.state,
    safetyScores: safetySnapshot.scores,
    rejectedPoolIds: unavailablePoolIds,
  });
  const deadCuratedPins = dlPoolChecksSkipped ? [] : identifyDeadCuratedPins(dlPools, {
    publishedStablecoinIds: publishedYieldIds,
    unavailablePoolIds,
    publishedVenueRows,
  });
  const manifestById = new Map(YIELD_ADAPTER_MANIFEST.map((entry) => [entry.stablecoinId, entry]));
  const manifestMissingIds = ACTIVE_YIELD_BEARING_STABLECOINS
    .filter((coin) => !manifestById.has(coin.id))
    .map((coin) => coin.id);
  const intentionalGapIds = YIELD_ADAPTER_MANIFEST
    .filter((entry) => entry.status === "intentional-gap")
    .map((entry) => entry.stablecoinId);
  const yieldBearingIds = new Set(ACTIVE_YIELD_BEARING_STABLECOINS.map((coin) => coin.id));
  const explicitPoolOverrides = Object.entries(EXPLICIT_YIELD_SOURCE_POOL_MAP).flatMap(
    ([stablecoinId, configs]) => configs.map((config) => ({
      stablecoinId,
      poolId: config.poolId,
      yieldType: config.yieldType,
      yieldSource: config.yieldSource,
      expectedProject: config.expectedProject ?? null,
      expectedChain: config.expectedChain ?? null,
    })),
  );
  const exactPoolOverrideYieldBearingIds = [...new Set(
    explicitPoolOverrides
      .filter((entry) => yieldBearingIds.has(entry.stablecoinId))
      .map((entry) => entry.stablecoinId),
  )].sort();
  const exactPoolOverrideNonYieldBearingOpportunityIds = [...new Set(
    explicitPoolOverrides
      .filter((entry) => !yieldBearingIds.has(entry.stablecoinId))
      .map((entry) => entry.stablecoinId),
  )].sort();

  const yieldBearingMissingFromRankings = ACTIVE_YIELD_BEARING_STABLECOINS
    .filter((coin) => {
      const manifestEntry = manifestById.get(coin.id);
      return manifestEntry?.status !== "intentional-gap" && !publishedYieldIds.has(coin.id);
    })
    .map((coin) => coin.id);
  const nowMs = Date.now();
  const rankingsUpdatedAt = rankingsCacheRow?.updatedAt ?? null;
  const lifecycleBuckets = summarizeAdapterLifecycle(
    ACTIVE_YIELD_BEARING_STABLECOINS.map((coin) => coin.id),
    YIELD_ADAPTER_LIFECYCLE,
    nowMs,
  );
  const staleVenueRiskScores = findStaleVenueRiskScores(nowMs);
  const candidateOperatorQueue = buildCoverageAuditOperatorQueue({
    gaps,
    manifestMissingIds,
    yieldBearingMissingFromRankings,
    staleAutoLendingOverrides: [...explicit.failures, ...staleAutoLendingOverrides],
    deadCuratedPins,
    staleVenueRiskScores,
  });

  const reportedAt = Math.floor(nowMs / 1000);
  throwIfAborted(signal);
  const { queue: operatorQueue, summary: operatorReviewSummary } =
    applyYieldReviewLedger(candidateOperatorQueue, nowMs, OPERATOR_QUEUE_ITEM_LIMIT);
  // Full visible post-disposition totals are measured before either 20-item cap.
  // candidate = visible + suppressed; visible = published + truncated.
  const queueTotals = {
    byKind: operatorReviewSummary.visibleByKind,
    byKindScope: "full-visible" as const,
    totalItemCount: operatorReviewSummary.visibleItemCount,
    publishedItemCount: operatorReviewSummary.publishedItemCount,
    truncatedItemCount: operatorReviewSummary.truncatedItemCount,
    suppressedItemCount: operatorReviewSummary.suppressedItemCount,
    truncated: operatorReviewSummary.truncatedItemCount > 0,
  };
  // Count fields shared between the persisted report payload and the CronResult
  // metadata. The two payloads otherwise diverge deliberately.
  const auditCounts = {
    totalDlPools: measuredPoolCount(dlPools.length),
    dlPoolChecksSkipped,
    advisoryReasons: dlPoolChecksSkipped ? ["dl-pool-checks-skipped"] : [],
    dlRejectedPoolCount: measuredPoolCount(unavailablePoolIds.size),
    dlApyEnvelopeRejectedCount: measuredPoolCount(dlApyEnvelopeRejectedCount),
    coveredPoolCount: measuredPoolCount(coveredPools.size),
    manifestYieldBearingCount: YIELD_ADAPTER_MANIFEST.length,
    unmatchedHighTvlPoolCount: measuredPoolCount(gaps.unmatchedHighTvlPools.length),
    missingProtocolCount: measuredPoolCount(gaps.missingProtocols.length),
    protocolRecommendationCount: measuredPoolCount(gaps.protocolRecommendations.length),
    nativeExactPoolRecommendationCount: measuredPoolCount(gaps.nativeExactPoolRecommendations.length),
    sourceFamilyAdapterRecommendationCount: measuredPoolCount(gaps.sourceFamilyAdapterRecommendations.length),
    lendingAllowlistRecommendationCount: measuredPoolCount(gaps.lendingAllowlistRecommendations.length),
    venueRiskConfigMissingCount: gaps.venueRiskConfigMissing.length,
    staleAutoLendingOverrideCount: measuredPoolCount(staleAutoLendingOverrides.length),
    deadCuratedPinCount: measuredPoolCount(deadCuratedPins.length),
    lifecycleReviewDueCount: lifecycleBuckets.reviewDueAdapterCount,
    exactPoolOverrideCount: explicitPoolOverrides.length,
    ineligibleExplicitPoolCount: measuredPoolCount(explicit.failures.length),
    exactPoolOverrideNonYieldBearingOpportunityCount: exactPoolOverrideNonYieldBearingOpportunityIds.length,
    staleVenueRiskScoreCount: staleVenueRiskScores.length,
  };
  const report = {
    reportedAt,
    ...auditCounts,
    dlRejectedPoolIds: [...unavailablePoolIds],
    manifestMissingIds,
    intentionalGapIds,
    yieldBearingMissingFromRankings,
    exactPoolOverrideYieldBearingCount: exactPoolOverrideYieldBearingIds.length,
    exactPoolOverrideYieldBearingIds,
    exactPoolOverrideNonYieldBearingOpportunityIds,
    ineligibleExplicitPools: explicit.failures.slice(0, REPORT_HEADLINE_ITEM_LIMIT),
    exactPoolOverrides: explicitPoolOverrides.slice(0, REPORT_HEADLINE_ITEM_LIMIT),
    unmatchedHighTvlPools: gaps.unmatchedHighTvlPools.slice(0, REPORT_HEADLINE_ITEM_LIMIT),
    missingProtocols: gaps.missingProtocols.slice(0, REPORT_HEADLINE_ITEM_LIMIT),
    protocolRecommendations: gaps.protocolRecommendations.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    nativeExactPoolRecommendations: gaps.nativeExactPoolRecommendations.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    sourceFamilyAdapterRecommendations: gaps.sourceFamilyAdapterRecommendations.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    lendingAllowlistRecommendations: gaps.lendingAllowlistRecommendations.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    venueRiskConfigMissing: gaps.venueRiskConfigMissing.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    staleAutoLendingOverrides: staleAutoLendingOverrides.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    staleVenueRiskScores,
    operatorQueue,
    operatorReviewSummary,
    queueTotals,
    deadCuratedPins: deadCuratedPins.slice(0, OPERATOR_QUEUE_ITEM_LIMIT),
    reviewDueAdapters: lifecycleBuckets.reviewDueAdapters,
    reviewDueAdaptersTruncated: lifecycleBuckets.reviewDueAdaptersTruncated,
    lifecycleSummary: lifecycleBuckets.lifecycleSummary,
    quarantinedAdapters: lifecycleBuckets.quarantinedAdapters,
    intentionalGaps: lifecycleBuckets.intentionalGaps,
    protocolCategoryMeta: protocolCategoryLookup.meta,
    manifest: YIELD_ADAPTER_MANIFEST.map((entry) => ({
      stablecoinId: entry.stablecoinId,
      status: entry.status,
      strategyKinds: entry.strategies.map((strategy) => strategy.kind),
      strategyLabels: entry.strategies.map((strategy) => strategy.label),
    })),
    poolMeta,
    supplyMeta: supplySnapshot.supplyMeta,
    // R6: the dead-pin coverage verdicts above were classified against this
    // exact yield-rankings generation; name its clock so a stale cache reads as
    // stale rather than as a current cleanup decision.
    rankingsMeta: {
      updatedAt: rankingsUpdatedAt,
      ageSeconds: rankingsUpdatedAt == null ? null : Math.max(0, reportedAt - rankingsUpdatedAt),
    },
    safetyScoreIdentity: safetySnapshot.safetyScoreIdentity,
  };

  await reportAuditProgress("cache-write", "Publishing yield coverage audit cache", 4, {
    cacheKey: "yield-coverage-audit",
    countTotals: {
      ...auditCounts,
      manifestMissing: manifestMissingIds.length,
      yieldBearingMissingFromRankings: yieldBearingMissingFromRankings.length,
      operatorHeadlineGaps: operatorQueue.headlineGaps.length,
      operatorRecommendationCandidates: operatorQueue.recommendationCandidates.length,
      operatorSuppressedItems: operatorQueue.suppressedItemCount,
    },
  });
  throwIfAborted(signal);
  await setCache(db, "yield-coverage-audit", JSON.stringify(report));
  if (deadCuratedPins.length > 0) {
    await logCronEvent(db, {
      job: "yield-coverage-audit",
      eventType: "curated-pin-missing",
      severity: "warning",
      message: `${deadCuratedPins.length} curated yield pin(s) are absent from the DeFiLlama snapshot.`,
      metadata: {
        deadCuratedPinCount: deadCuratedPins.length,
        coverageOutageCount: deadCuratedPins.filter((pin) => pin.coverage === "coverage-outage").length,
        pins: deadCuratedPins.slice(0, REPORT_HEADLINE_ITEM_LIMIT).map((pin) => ({
          stablecoinId: pin.stablecoinId,
          registry: pin.registry,
          pin: pin.pin,
          coverage: pin.coverage,
        })),
      },
    });
  }
  if (lifecycleBuckets.reviewDueAdapterCount > 0) {
    await logCronEvent(db, {
      job: "yield-coverage-audit",
      eventType: "lifecycle-review-due",
      severity: "warning",
      message: `${lifecycleBuckets.reviewDueAdapterCount} adapter lifecycle review(s) are past due.`,
      metadata: {
        lifecycleReviewDueCount: lifecycleBuckets.reviewDueAdapterCount,
        reviewDueAdaptersTruncated: lifecycleBuckets.reviewDueAdaptersTruncated,
        reviewDue: lifecycleBuckets.reviewDueAdapters.map((adapter) => ({
          stablecoinId: adapter.stablecoinId,
          code: adapter.code,
          nextReviewAt: adapter.nextReviewAt ?? null,
        })),
      },
    });
  }
  await reportAuditProgress("complete", "Published yield coverage audit cache", 5, {
    cacheKey: "yield-coverage-audit",
    countTotals: {
      ...auditCounts,
      manifestMissing: manifestMissingIds.length,
      yieldBearingMissingFromRankings: yieldBearingMissingFromRankings.length,
      operatorHeadlineGaps: operatorQueue.headlineGaps.length,
      operatorRecommendationCandidates: operatorQueue.recommendationCandidates.length,
      operatorSuppressedItems: operatorQueue.suppressedItemCount,
    },
  });

  const itemCount =
    gaps.unmatchedHighTvlPools.length +
    gaps.missingProtocols.length +
    gaps.nativeExactPoolRecommendations.length +
    gaps.sourceFamilyAdapterRecommendations.length +
    gaps.lendingAllowlistRecommendations.length +
    gaps.venueRiskConfigMissing.length +
    explicit.failures.length +
    staleAutoLendingOverrides.length +
    deadCuratedPins.length +
    staleVenueRiskScores.length +
    manifestMissingIds.length +
    yieldBearingMissingFromRankings.length;

  const protocolCategoryStatus = protocolCategoryLookup.meta.status;
  const degradedReason = dlPoolFailure ??
    (dlPoolChecksSkipped || protocolCategoryStatus === "ok" ? null : `protocol-category-cache-${protocolCategoryStatus}`);

  return createCronResult({
    status: degradedReason == null ? "ok" : "degraded",
    itemCount,
    productivity: { productive: true },
    metadata: {
      reason: degradedReason ?? "coverage-audit-completed",
      outputPublishedAt: reportedAt,
      ...auditCounts,
      manifestMissingCount: manifestMissingIds.length,
      intentionalGapCount: intentionalGapIds.length,
      yieldBearingMissingFromRankingsCount: yieldBearingMissingFromRankings.length,
      operatorSuppressedItemCount: operatorQueue.suppressedItemCount,
      operatorQueueTruncated: queueTotals.truncated,
      protocolCategoryStatus,
      protocolCategoryCount: protocolCategoryLookup.meta.categorizedProtocolCount,
      safetyScoreIdentity: safetySnapshot.safetyScoreIdentity,
    },
  });
}
