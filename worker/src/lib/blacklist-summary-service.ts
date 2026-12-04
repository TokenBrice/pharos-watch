import { blacklistEventOrderSql } from "@shared/lib/blacklist-event-order";
import { buildCronFreshnessHeaders, getLatestSuccessfulCronTimestampResult, type CronTimestampLookupResult } from "./api-freshness";
import { buildMethodologyEnvelope } from "./api-methodology";
import { errorResponse, jsonResponseWithHeaders } from "./api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import {
  BLACKLIST_TRACKER_METHODOLOGY_CHANGELOG_PATH,
  BLACKLIST_TRACKER_METHODOLOGY_VERSION,
  BLACKLIST_TRACKER_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/constants";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import type { BlacklistReconciliationStatus } from "@shared/types/status";
import { getBlacklistGapStatus, type FreshnessStatus } from "@shared/lib/status-thresholds";
import { CONTRACT_CONFIGS, getBlacklistConfigByContract } from "./blacklist-contracts";
import { getDeferredBlacklistCoverage } from "./blacklist-coverage-manifest";
import { loadBlacklistCurrentBalanceMap } from "./blacklist-current-balances";
import { queryBlacklistGapMetrics, type BlacklistGapMetrics } from "./blacklist-gaps";
import {
  BLACKLIST_STABLECOINS,
  BlacklistSummaryResponseSchema,
  type BlacklistChartPoint,
  type BlacklistSummaryRefresh,
  type BlacklistSummaryResponse,
  type BlacklistEvent,
  type BlacklistQuarterlyEventTypePoint,
  type BlacklistRecentEventTypeCounts,
  type BlacklistStablecoin,
} from "@shared/types/blacklist";
import { buildBlacklistAddressCountKey, isBlacklistStablecoin, isGoldBlacklistStablecoin } from "@shared/lib/blacklist";
import { mapBlacklistEventRow, type BlacklistEventRow } from "./blacklist-api";
import {
  BLACKLIST_POST_WIPE_CONTRACT,
  buildBlacklistActiveRecords,
  buildBlacklistIdentityLookupKeys,
  buildBlacklistRecordIdentityKey,
  computeBlacklistActiveSummaryStats,
  computeBlacklistTrackedSummaryStats,
  type BlacklistCurrentBalanceSnapshot,
} from "@shared/lib/blacklist-active-records";
import { loadBlacklistReconciliationStatus } from "./blacklist-reconciliation-status";
import {
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
  BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
  BLACKLIST_DERIVED_GENERATION_KEY,
  BLACKLIST_POST_WIPE_BALANCE_PREFIX,
  BLACKLIST_POST_WIPE_MAX_AGE_SEC,
} from "./blacklist-cache-keys";
import { claimCadenceBucket, failCadenceBucket, type CadenceBucketClaim } from "./cadence-bucket";
import { captureBlacklistSummaryFence, type BlacklistSummaryFence } from "./blacklist-cache-invalidation";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { reconcileBlacklistIdentities } from "./blacklist/identity-reconciliation";
import { BLACKLIST_PUBLIC_EVENT_SQL } from "./blacklist/shared";
import { loadBlacklistConfigStates } from "../cron/blacklist/sync-support";
import { getOldestBlacklistSuccessAt } from "../cron/blacklist/state";
import { parseJsonObject } from "./json-parse";
import { logWorkerEventArgs } from "./structured-log";

type BlacklistSummaryPayload = BlacklistSummaryResponse &
  Required<Pick<BlacklistSummaryResponse, "coverage" | "freezeLedgerMeta" | "dataQuality" | "methodology">> & {
    reconciliation?: BlacklistReconciliationStatus;
    stats: BlacklistSummaryResponse["stats"] & Required<Pick<BlacklistSummaryResponse["stats"], "valuationCoverage">>;
  };

const BlacklistSummaryCachePayloadSchema = BlacklistSummaryResponseSchema.required({
  coverage: true,
  freezeLedgerMeta: true,
  dataQuality: true,
  methodology: true,
}).extend({
  stats: BlacklistSummaryResponseSchema.shape.stats.required({ valuationCoverage: true }),
});

interface BuiltBlacklistSummary {
  payload: BlacklistSummaryPayload;
  freshness: CronTimestampLookupResult;
  postWipeValidThrough?: number;
}

interface CachedBlacklistSummarySnapshot {
  version: typeof BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION;
  materializedAt: number;
  generation: string | null;
  freshnessTs: number | null;
  freshnessStatus?: CronTimestampLookupResult["status"];
  payload: BlacklistSummaryPayload;
  postWipeValidThrough?: number;
}

const BLACKLIST_SUMMARY_REQUEST_CLAIM_KEY = "blacklist-summary:request-materialization-claim";
export const BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC = 45;
// Waiters poll with jittered exponential backoff inside the same ~2s budget the
// fixed 100 x 20ms loop used, so a stampede does not re-read D1 in lockstep.
const BLACKLIST_SUMMARY_REQUEST_WAIT_BUDGET_MS = 2_000;
const BLACKLIST_SUMMARY_REQUEST_WAIT_BASE_MS = 20;
const BLACKLIST_SUMMARY_REQUEST_WAIT_CAP_MS = 250;
const BLACKLIST_SUMMARY_RETRY_AFTER_SEC = 5;
const BLACKLIST_SUMMARY_RETRYABLE_ERRORS = new Set([
  "blacklist-summary-aggregate-missing",
  "blacklist-gap-aggregate-missing",
  "blacklist-summary-superseded",
  "blacklist-summary-rebuilding",
  "blacklist-summary-post-wipe-expired",
]);

/** Serving clock, never earlier than the request's captured `now`; re-read after every await. */
const blacklistServingClock = (now: number): number => Math.max(now, Math.floor(Date.now() / 1000));

function quarterToSortKey(timestamp: number): number {
  const d = new Date(timestamp * 1000);
  return d.getUTCFullYear() * 4 + Math.floor(d.getUTCMonth() / 3);
}

function sortKeyToLabel(sortKey: number): string {
  const year = Math.floor(sortKey / 4);
  const q = (sortKey % 4) + 1;
  return `Q${q} '${(year % 100).toString().padStart(2, "0")}`;
}

function buildBlacklistQuarterlyChartFromSnapshots(
  currentBalances: ReadonlyMap<string, BlacklistCurrentBalanceSnapshot>,
  latestByAddr: BlacklistEvent[],
): BlacklistChartPoint[] {
  const latestBlacklistTsByKey = new Map<string, number>();
  for (const row of latestByAddr) {
    if (row.eventType !== "blacklist") continue;
    for (const key of buildBlacklistIdentityLookupKeys(row)) {
      const prev = latestBlacklistTsByKey.get(key);
      if (prev == null || row.timestamp > prev) latestBlacklistTsByKey.set(key, row.timestamp);
    }
  }
  const emptyBucket = (): Record<BlacklistStablecoin, number> =>
    Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0])) as Record<BlacklistStablecoin, number>;
  const buckets = new Map<number, Record<BlacklistStablecoin, number>>();
  for (const snapshot of currentBalances.values()) {
    if (snapshot.amountUsd == null || snapshot.amountUsd <= 0) continue;
    const scopedKey = buildBlacklistRecordIdentityKey(snapshot);
    const legacyKey = buildBlacklistAddressCountKey(snapshot.stablecoin, snapshot.chainId, snapshot.address);
    const ts = latestBlacklistTsByKey.get(scopedKey) ?? latestBlacklistTsByKey.get(legacyKey) ?? snapshot.observedAt;
    const sortKey = quarterToSortKey(ts);
    const bucket = buckets.get(sortKey) ?? emptyBucket();
    bucket[snapshot.stablecoin] = (bucket[snapshot.stablecoin] ?? 0) + snapshot.amountUsd;
    buckets.set(sortKey, bucket);
  }
  if (buckets.size === 0) return [];
  const sortKeys = [...buckets.keys()].sort((a, b) => a - b);
  const result: BlacklistChartPoint[] = [];
  for (let sortKey = sortKeys[0]; sortKey <= sortKeys[sortKeys.length - 1]; sortKey++) {
    const bucket = buckets.get(sortKey);
    const total = BLACKLIST_STABLECOINS.reduce((sum, s) => sum + (bucket?.[s] ?? 0), 0);
    const point = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, bucket?.[s] ?? 0])) as Record<BlacklistStablecoin, number>;
    result.push({ quarter: sortKeyToLabel(sortKey), ...point, total });
  }
  return result;
}

const BLACKLIST_IDENTITY_PARTITION_SQL = `
  stablecoin,
  chain_id,
  LOWER(address),
  COALESCE(LOWER(config_key), ''),
  COALESCE(LOWER(contract_address), '')
`;

function incrementCount(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function getProviderSource(chainType: "evm" | "tron" | "other"): "evm-logs" | "trongrid" | "other" {
  if (chainType === "tron") return "trongrid";
  if (chainType === "evm") return "evm-logs";
  return "other";
}

function buildCoverage() {
  const deferredCoverage = getDeferredBlacklistCoverage();
  const bySymbol: Record<string, number> = {};
  const byChain: Record<string, number> = {};
  const byProviderSource: Record<string, number> = {};
  const supported = CONTRACT_CONFIGS.map((config) => {
    const providerSource = getProviderSource(config.chain.type);
    incrementCount(bySymbol, config.stablecoin);
    incrementCount(byChain, config.chain.chainId);
    incrementCount(byProviderSource, providerSource);
    return {
      symbol: config.stablecoin,
      stablecoinId: config.stablecoinId,
      chainId: config.chain.chainId,
      chainName: config.chain.chainName,
      contractAddress: config.contractAddress,
      configKey: config.configKey,
      providerSource,
      eventFamilies: [...new Set(config.events.map((event) => event.signature))],
      eventTypes: [
        ...new Set(
          config.events.flatMap((event) =>
            typeof event.eventTypeFromDataBoolIndex === "number"
              ? (["blacklist", "unblacklist"] as const)
              : [event.eventType],
          ),
        ),
      ],
    };
  });

  return {
    supported,
    unsupportedDeferred: deferredCoverage,
    counts: {
      supportedConfigs: supported.length,
      unsupportedDeferredConfigs: deferredCoverage.length,
      bySymbol,
      byChain,
      byProviderSource,
    },
  };
}

function classifyLedgerFreshness(observedAt: number | null | undefined, now: number): FreshnessStatus {
  if (observedAt == null) return "stale";
  const ageSec = Math.max(0, now - observedAt);
  if (ageSec <= API_FRESHNESS_MAX_AGE_SEC.blacklistSummary) return "fresh";
  if (ageSec <= API_FRESHNESS_MAX_AGE_SEC.blacklistSummary * 2) return "degraded";
  return "stale";
}

function sourceCategory(source: string): "bootstrap" | "current" | "destroy" | "other" {
  if (source.includes("bootstrap")) return "bootstrap";
  if (source === "destroy_event") return "destroy";
  if (source === "current_balance") return "current";
  return "other";
}

function isDestroySnapshot(snapshot: BlacklistCurrentBalanceSnapshot): boolean {
  return sourceCategory(snapshot.source) === "destroy";
}

async function queryLatestEventTypeHistory(db: D1Database, now: number): Promise<{
  events: BlacklistEvent[];
  postWipeAmounts: Map<string, number | null>;
  postWipeValidThrough?: number;
}> {
  const config = getBlacklistConfigByContract("ethereum", BLACKLIST_POST_WIPE_CONTRACT);
  const activeHistoryResult = await db
    .prepare(
      `/* blacklist-summary-latest-event-type-history */
       WITH latest_event_type AS (
         SELECT
           id, stablecoin, chain_id, chain_name, event_type, address,
           amount_native, amount_usd_at_event, amount_source, amount_status,
           tx_hash, block_number, transaction_index, timestamp, methodology_version,
           contract_address, config_key, event_signature, event_topic0,
           suppression_reason, explorer_tx_url, explorer_address_url,
           ROW_NUMBER() OVER (
             PARTITION BY ${BLACKLIST_IDENTITY_PARTITION_SQL}, event_type
             ORDER BY ${blacklistEventOrderSql("DESC")}
           ) AS rn
         FROM blacklist_events
         WHERE ${BLACKLIST_PUBLIC_EVENT_SQL}
           AND event_type IN ('blacklist', 'unblacklist', 'destroy')
       )
       SELECT id, stablecoin, chain_id, chain_name, event_type, address,
              amount_native, amount_usd_at_event, amount_source, amount_status,
              tx_hash, block_number, transaction_index, timestamp, methodology_version,
              contract_address, config_key, event_signature, event_topic0,
              suppression_reason, explorer_tx_url, explorer_address_url,
              CASE WHEN event_type = 'destroy' AND chain_id = 'ethereum' AND stablecoin = 'USDT'
                AND LOWER(contract_address) = ?
              THEN (SELECT value FROM cache WHERE key = ? || latest_event_type.id) END AS post_wipe_balance,
              (SELECT MAX(last_block, COALESCE(cursor_value, 0))
               FROM blacklist_sync_state WHERE config_key = ? AND (cursor_kind IS NULL OR cursor_kind = 'evm_block'))
                AS committed_block
       FROM latest_event_type
       WHERE rn = 1 OR chain_id = 'tron'
       ORDER BY ${blacklistEventOrderSql("ASC")}`,
    )
    .bind(BLACKLIST_POST_WIPE_CONTRACT, BLACKLIST_POST_WIPE_BALANCE_PREFIX, config?.configKey ?? null)
    .all<BlacklistEventRow & { post_wipe_balance: string | null; committed_block: number | null }>();

  const rows = activeHistoryResult.results ?? [];
  const postWipeAmounts = new Map<string, number | null>();
  let postWipeValidThrough: number | undefined;
  const events = rows.map((row) => {
    const event = mapBlacklistEventRow(row);
    if (!config || row.chain_id !== "ethereum" || row.stablecoin !== "USDT"
      || row.contract_address?.toLowerCase() !== BLACKLIST_POST_WIPE_CONTRACT) return event;
    if (row.event_type === "destroy") {
      const { amountUsd, observedAt, blockNumber, blockHash } = parseJsonObject<{
        amountUsd?: unknown; observedAt?: unknown; blockNumber?: unknown; blockHash?: unknown;
      }>(row.post_wipe_balance) ?? {};
      postWipeAmounts.set(row.id, null);
      if (typeof amountUsd === "number" && Number.isFinite(amountUsd) && amountUsd >= 0
        && typeof blockNumber === "number" && Number.isSafeInteger(blockNumber) && blockNumber >= row.block_number
        && row.committed_block != null && blockNumber <= row.committed_block
        && typeof blockHash === "string" && /^0x[0-9a-f]{64}$/.test(blockHash)
        && typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt >= row.timestamp
        && observedAt <= now && now - observedAt <= BLACKLIST_POST_WIPE_MAX_AGE_SEC) {
        postWipeAmounts.set(row.id, amountUsd);
        const validThrough = observedAt + BLACKLIST_POST_WIPE_MAX_AGE_SEC;
        postWipeValidThrough = Math.min(postWipeValidThrough ?? validThrough, validThrough);
      }
    }
    // Legacy rows can name the exact contract while omitting its configuration key.
    return { ...event, configKey: config.configKey };
  });
  return { events, postWipeAmounts, postWipeValidThrough };
}

function buildFreezeLedgerMeta(
  currentBalances: ReadonlyMap<string, BlacklistCurrentBalanceSnapshot>,
  gapMetrics: BlacklistGapMetrics,
  trackedGapCount: number,
  now: number,
) {
  const statusDistribution: Record<string, number> = {};
  const sourceDistribution: Record<string, number> = {};
  const freshnessDistribution = { fresh: 0, degraded: 0, stale: 0 };
  const currentFreshnessDistribution = { fresh: 0, degraded: 0, stale: 0 };
  const sourceCategoryCounts = { bootstrap: 0, current: 0, destroy: 0, other: 0 };
  const lastErrorClassDistribution: Record<string, number> = {};
  let oldestObservedAt: number | null = null;
  let newestObservedAt: number | null = null;
  let providerFailedCount = 0;
  let scopedRows = 0;
  let legacyRows = 0;

  for (const snapshot of currentBalances.values()) {
    const category = sourceCategory(snapshot.source);
    // A failed first read has no successful clock: observed_at is the attempt
    // time, not evidence the ledger row was observed.
    const observedAt = snapshot.lastSuccessfulObservedAt
      ?? (snapshot.status === "resolved" && (snapshot.amountNative != null || snapshot.amountUsd != null)
        ? snapshot.observedAt
        : null);
    const freshness = classifyLedgerFreshness(observedAt, now);
    incrementCount(statusDistribution, snapshot.status);
    incrementCount(sourceDistribution, snapshot.source);
    sourceCategoryCounts[category]++;
    freshnessDistribution[freshness]++;
    if (category === "current" || snapshot.status === "provider_failed") {
      currentFreshnessDistribution[freshness]++;
    }
    if (snapshot.status === "provider_failed") providerFailedCount++;
    if (snapshot.lastErrorClass) incrementCount(lastErrorClassDistribution, snapshot.lastErrorClass);
    if (snapshot.configKey || snapshot.contractAddress) scopedRows++;
    else legacyRows++;
    if (observedAt != null) {
      oldestObservedAt = oldestObservedAt == null ? observedAt : Math.min(oldestObservedAt, observedAt);
      newestObservedAt = newestObservedAt == null ? observedAt : Math.max(newestObservedAt, observedAt);
    }
  }

  return {
    totalRows: currentBalances.size,
    scopedRows,
    legacyRows,
    oldestObservedAt,
    newestObservedAt,
    oldestAgeSec: oldestObservedAt == null ? null : Math.max(0, now - oldestObservedAt),
    newestAgeSec: newestObservedAt == null ? null : Math.max(0, now - newestObservedAt),
    statusDistribution,
    sourceDistribution,
    freshnessDistribution,
    currentFreshnessDistribution,
    providerFailedCount,
    lastErrorClassDistribution,
    sourceCategoryCounts,
    gaps: {
      tracked: trackedGapCount,
      recoverable: gapMetrics.missingAmounts,
      unrecoverable: gapMetrics.unrecoverableMissingAmounts,
      recentRecoverable: gapMetrics.recentMissingAmounts,
      neverAttempted: gapMetrics.neverAttemptedCount,
      repeatedFailures: gapMetrics.repeatedFailureCount,
      oldestRecoverableAgeSec: gapMetrics.oldestRecoverableAgeSec,
      amountStatusDistribution: gapMetrics.statusDistribution,
      amountSourceDistribution: gapMetrics.sourceDistribution,
    },
  };
}

function buildDataQuality(
  freezeLedgerMeta: ReturnType<typeof buildFreezeLedgerMeta>,
  gapMetrics: BlacklistGapMetrics,
  coverage: ReturnType<typeof buildCoverage>,
  ambiguousOrderCount: number,
): BlacklistSummaryPayload["dataQuality"] {
  const gapStatus = getBlacklistGapStatus({
    missingRatio: gapMetrics.totalEvents > 0 ? gapMetrics.classificationMissingAmounts / gapMetrics.totalEvents : 0,
  });
  // Retained historical snapshot age stays visible in freezeLedgerMeta.currentFreshnessDistribution;
  // ledger status degrades on provider failures and recoverable amount gaps, not on snapshot age.
  const status =
    gapStatus === "stale"
      ? "stale"
      : gapStatus === "degraded" || freezeLedgerMeta.providerFailedCount > 0 || ambiguousOrderCount > 0
        ? "degraded"
        : "ok";
  const warnings: string[] = [];
  if (gapStatus !== "healthy" && gapMetrics.missingAmounts > 0) warnings.push("recoverable-amount-gaps");
  if (freezeLedgerMeta.providerFailedCount > 0) warnings.push("current-balance-provider-failures");
  if (ambiguousOrderCount > 0) warnings.push("tron-cross-transaction-order");

  return {
    status,
    warnings,
    ambiguousOrderCount,
    ambiguousOrderReason: ambiguousOrderCount > 0 ? "tron-cross-transaction-order" : null,
    amountGaps: {
      totalEvents: gapMetrics.totalEvents,
      recoverable: gapMetrics.missingAmounts,
      unrecoverable: gapMetrics.unrecoverableMissingAmounts,
      recentRecoverable: gapMetrics.recentMissingAmounts,
      missingRatio: gapMetrics.missingRatio,
      recentWindowSec: gapMetrics.recentWindowSec,
    },
    freezeLedger: {
      providerFailedCount: freezeLedgerMeta.providerFailedCount,
      trackedGapCount: freezeLedgerMeta.gaps.tracked,
      scopedRows: freezeLedgerMeta.scopedRows,
      legacyRows: freezeLedgerMeta.legacyRows,
    },
    coverage: {
      supportedConfigs: coverage.counts.supportedConfigs,
      unsupportedDeferredConfigs: coverage.counts.unsupportedDeferredConfigs,
    },
  };
}

interface ActiveBlacklistRecords {
  activeRecordEvents: BlacklistEvent[];
  frozenAddresses: number;
  perCoinFrozenAddressCount: Record<BlacklistStablecoin, number>;
  activeStats: ReturnType<typeof computeBlacklistActiveSummaryStats>;
}

/**
 * Resolve active freeze records from event history for net blacklist state.
 * Current-balance rows are retained freeze-ledger snapshots, including after
 * releases, so they are only used to hydrate amounts for event-derived active
 * records and must not define the active address set.
 */
function resolveActiveBlacklistRecords(
  activeHistory: Awaited<ReturnType<typeof queryLatestEventTypeHistory>>,
  currentBalances: ReadonlyMap<string, BlacklistCurrentBalanceSnapshot>,
): ActiveBlacklistRecords {
  const activeRecordEvents = activeHistory.events;
  const activeRecords = buildBlacklistActiveRecords(activeRecordEvents, currentBalances, activeHistory.postWipeAmounts);
  const activeStats = computeBlacklistActiveSummaryStats(activeRecords);
  const frozenAddresses = activeRecords.filter((record) =>
    (record.destroyedAt == null || record.blockPersistsAfterDestroy) && !record.orderAmbiguityReason).length;

  const perCoinFrozenAddressCount = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0])) as Record<
    BlacklistStablecoin,
    number
  >;
  for (const record of activeRecords) {
    if (record.destroyedAt != null || record.orderAmbiguityReason) continue;
    if (!isBlacklistStablecoin(record.stablecoin)) continue;
    perCoinFrozenAddressCount[record.stablecoin] += 1;
  }

  return { activeRecordEvents, frozenAddresses, perCoinFrozenAddressCount, activeStats };
}

/**
 * Build per-coin quarterly event-type arrays. Missing quarters between a coin's
 * first and last event are zero-filled so bars render contiguously, matching
 * buildBlacklistQuarterlyChartFromSnapshots.
 */
function buildPerCoinQuarterlyEventTypes(
  rows: readonly { stablecoin: string; quarter_sort_key: number; event_type: string; n: number }[],
): Record<BlacklistStablecoin, BlacklistQuarterlyEventTypePoint[]> {
  const perCoinQuarterlyEventTypes = Object.fromEntries(
    BLACKLIST_STABLECOINS.map((s) => [s, [] as BlacklistQuarterlyEventTypePoint[]]),
  ) as Record<BlacklistStablecoin, BlacklistQuarterlyEventTypePoint[]>;
  const perCoinBucketMap = new Map<
    BlacklistStablecoin,
    Map<number, { blacklist: number; unblacklist: number; destroy: number }>
  >();
  for (const row of rows) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const symbol = row.stablecoin;
    const coinBuckets = perCoinBucketMap.get(symbol) ?? new Map<number, { blacklist: number; unblacklist: number; destroy: number }>();
    const bucket = coinBuckets.get(row.quarter_sort_key) ?? { blacklist: 0, unblacklist: 0, destroy: 0 };
    if (row.event_type === "blacklist") bucket.blacklist += row.n;
    else if (row.event_type === "unblacklist") bucket.unblacklist += row.n;
    else if (row.event_type === "destroy") bucket.destroy += row.n;
    coinBuckets.set(row.quarter_sort_key, bucket);
    perCoinBucketMap.set(symbol, coinBuckets);
  }
  for (const [symbol, buckets] of perCoinBucketMap.entries()) {
    let minKey: number | null = null;
    let maxKey: number | null = null;
    for (const sortKey of buckets.keys()) {
      minKey = minKey == null ? sortKey : Math.min(minKey, sortKey);
      maxKey = maxKey == null ? sortKey : Math.max(maxKey, sortKey);
    }
    if (minKey == null || maxKey == null) continue;
    const points: BlacklistQuarterlyEventTypePoint[] = [];
    for (let k = minKey; k <= maxKey; k++) {
      const b = buckets.get(k) ?? { blacklist: 0, unblacklist: 0, destroy: 0 };
      points.push({ quarter: sortKeyToLabel(k), ...b });
    }
    perCoinQuarterlyEventTypes[symbol] = points;
  }
  return perCoinQuarterlyEventTypes;
}

/**
 * Build per-coin 7d event-type buckets so every supported coin has a defined
 * record (zero defaults) — clients can read without presence checks.
 */
function buildPerCoinRecentEventTypes(
  rows: readonly { stablecoin: string; event_type: string; n: number }[],
): Record<BlacklistStablecoin, BlacklistRecentEventTypeCounts> {
  const perCoinRecentEventTypes = Object.fromEntries(
    BLACKLIST_STABLECOINS.map((s) => [s, { freezes: 0, destroys: 0, releases: 0 }]),
  ) as Record<BlacklistStablecoin, BlacklistRecentEventTypeCounts>;
  for (const row of rows) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const symbol = row.stablecoin;
    if (row.event_type === "blacklist") perCoinRecentEventTypes[symbol].freezes += row.n;
    else if (row.event_type === "destroy") perCoinRecentEventTypes[symbol].destroys += row.n;
    else if (row.event_type === "unblacklist") perCoinRecentEventTypes[symbol].releases += row.n;
  }
  return perCoinRecentEventTypes;
}

function isBlacklistSummaryPayload(value: unknown): value is BlacklistSummaryPayload {
  // Validate without projecting: additive fields in retained snapshots must survive.
  return BlacklistSummaryCachePayloadSchema.safeParse(value).success;
}

// Rollout-only compatibility: pre-pilot cached snapshots written right before
// Wave-1 ETH pilot expansion omit only these two newly added pilot keys.
// Historical symbols remain strictly required so damaged chart rows still fail.
const BLACKLIST_ROLLOUT_OPTIONAL_CHART_SYMBOLS: readonly BlacklistStablecoin[] = ["USDF", "USDGO"];

function hydratePrePilotChartPoints(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.chart)) return payload;
  let changed = false;
  const chart = record.chart.map((point: unknown) => {
    if (!point || typeof point !== "object" || Array.isArray(point)) return point;
    const pointRecord = point as Record<string, unknown>;
    const missing = BLACKLIST_ROLLOUT_OPTIONAL_CHART_SYMBOLS.filter((symbol) => !(symbol in pointRecord));
    if (missing.length === 0) return point;
    changed = true;
    const hydrated: Record<string, unknown> = { ...pointRecord };
    for (const symbol of missing) hydrated[symbol] = 0;
    return hydrated;
  });
  return changed ? { ...record, chart } : payload;
}

function parseBlacklistSummarySnapshot(value: string, now = Math.floor(Date.now() / 1000)): CachedBlacklistSummarySnapshot | null {
  try {
    const parsed = JSON.parse(value) as Partial<CachedBlacklistSummarySnapshot>;
    const hydratedPayload = hydratePrePilotChartPoints(parsed.payload);
    if (
      parsed.version !== BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION ||
      typeof parsed.materializedAt !== "number" ||
      (parsed.generation !== null && typeof parsed.generation !== "string") ||
      (parsed.freshnessTs !== null && typeof parsed.freshnessTs !== "number") ||
      (parsed.freshnessStatus !== undefined &&
        !["ok", "missing", "lookup_failed"].includes(parsed.freshnessStatus)) ||
      (parsed.postWipeValidThrough !== undefined &&
        (!Number.isSafeInteger(parsed.postWipeValidThrough) || parsed.postWipeValidThrough < now)) ||
      !isBlacklistSummaryPayload(hydratedPayload)
    ) {
      return null;
    }
    return {
      version: parsed.version,
      materializedAt: parsed.materializedAt,
      generation: parsed.generation,
      freshnessTs: parsed.freshnessTs,
      freshnessStatus: parsed.freshnessStatus,
      payload: hydratedPayload,
      postWipeValidThrough: parsed.postWipeValidThrough,
    };
  } catch {
    return null;
  }
}

interface BlacklistSummarySnapshotRead {
  snapshot: CachedBlacklistSummarySnapshot;
  /** False only when a valid, unexpired, non-rolled-back snapshot names a superseded generation. */
  current: boolean;
}

// Rollback-superseded rows never match the SQL, and post-wipe-expired or invalid
// rows fail parsing, so only a pure generation mismatch can be served stale.
// Expiry is judged on the clock after the awaited read, not the caller's `now`.
async function readBlacklistSummarySnapshotState(db: D1Database, now: number): Promise<BlacklistSummarySnapshotRead | null> {
  const row = await db
    .prepare(`/* blacklist-summary-snapshot-read */ SELECT snapshot.value, generation.value AS generation
      FROM cache AS snapshot
      LEFT JOIN cache AS generation ON generation.key = ?
      LEFT JOIN cache AS rollback ON rollback.key = ?
      WHERE snapshot.key = ? AND (rollback.updated_at IS NULL OR rollback.updated_at < snapshot.updated_at)`)
    .bind(BLACKLIST_DERIVED_GENERATION_KEY, BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY)
    .first<{ value: string; generation: string | null }>();
  if (!row) return null;
  const snapshot = parseBlacklistSummarySnapshot(row.value, blacklistServingClock(now));
  return snapshot ? { snapshot, current: snapshot.generation === row.generation } : null;
}

async function readBlacklistSummarySnapshot(db: D1Database, now: number): Promise<CachedBlacklistSummarySnapshot | null> {
  const read = await readBlacklistSummarySnapshotState(db, now);
  return read?.current ? read.snapshot : null;
}

async function writeBlacklistSummarySnapshot(
  db: D1Database,
  snapshot: CachedBlacklistSummarySnapshot,
  fence: BlacklistSummaryFence,
  claim?: CadenceBucketClaim,
): Promise<boolean> {
  const [result] = await runWithOverloadRetry(() => db.batch([
    db.prepare(
      `/* blacklist-summary-snapshot-write */ INSERT INTO cache (key, value, updated_at)
        SELECT ?, ?, ? WHERE (SELECT value FROM cache WHERE key = ?) IS ?
        AND (SELECT value FROM cache WHERE key = ?) IS ?
        AND (SELECT updated_at FROM cache WHERE key = ?) IS ?
        AND (SELECT value FROM cache WHERE key = ?) IS ?
        ${claim ? `AND EXISTS (SELECT 1 FROM cache WHERE key = ? AND value = ? AND updated_at > unixepoch() - ?)` : ""}
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          WHERE cache.updated_at <= excluded.updated_at`,
    ).bind(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, JSON.stringify(snapshot), snapshot.materializedAt,
      BLACKLIST_DERIVED_GENERATION_KEY, fence.generation, BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, fence.rollbackValue,
      BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY, fence.rollbackUpdatedAt, BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, fence.summaryValue,
      ...(claim ? [claim.key, claim.serializedClaim, BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC] : [])),
    // Only the winning snapshot can retire the v5 row it rebuilt after reading.
    db.prepare("DELETE FROM cache WHERE key = ? AND changes() = 1").bind(BLACKLIST_SUMMARY_ROLLBACK_CACHE_KEY),
  ]), 3, undefined, { waitOutResourceWindow: true });
  return result.meta.changes === 1;
}

async function buildBlacklistSummaryPayload(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
  options?: { freshnessTsOverride?: number | null },
): Promise<BuiltBlacklistSummary> {
  await reconcileBlacklistIdentities(db);
  const sevenDayCutoffSec = now - 7 * 86400;
  const [
    perCoinResult,
    perCoinQuarterlyResult,
    perCoinRecentResult,
    aggregateRow,
    currentBalances,
    activeHistory,
    gapMetrics,
    reconciliation,
  ] = await Promise.all([
    db
      .prepare(
        `/* blacklist-summary-per-coin-event-counts */
           SELECT stablecoin, event_type, COUNT(*) AS n, SUM(amount_usd_at_event) AS usd_sum,
             COUNT(amount_usd_at_event) AS usd_known
           FROM blacklist_events
           WHERE ${BLACKLIST_PUBLIC_EVENT_SQL}
           GROUP BY stablecoin, event_type`,
      )
      .all<{ stablecoin: string; event_type: string; n: number; usd_sum: number | null; usd_known: number }>(),

    // Per-coin, per-quarter, per-event-type counts for the stablecoin detail
    // page chart. Bucketing matches the local quarterToSortKey helper
    // (year*4 + floor(month/3)) so labels align with the main-page chart.
    db
      .prepare(
        `/* blacklist-summary-quarterly-event-counts */
           SELECT
             stablecoin,
             (CAST(strftime('%Y', datetime(timestamp, 'unixepoch')) AS INTEGER) * 4 +
              CAST((CAST(strftime('%m', datetime(timestamp, 'unixepoch')) AS INTEGER) - 1) / 3 AS INTEGER)) AS quarter_sort_key,
             event_type,
             COUNT(*) AS n
           FROM blacklist_events
           WHERE ${BLACKLIST_PUBLIC_EVENT_SQL}
           GROUP BY stablecoin, quarter_sort_key, event_type`,
      )
      .all<{ stablecoin: string; quarter_sort_key: number; event_type: string; n: number }>(),

    // Public summary contract: per-coin event-type counts over the last 7 days,
    // without requiring clients to fetch and aggregate the event payload.
    db
      .prepare(
        `/* blacklist-summary-per-coin-recent-7d per_coin_recent_7d */
           SELECT stablecoin, event_type, COUNT(*) AS n
           FROM blacklist_events
           WHERE ${BLACKLIST_PUBLIC_EVENT_SQL}
             AND timestamp >= ?
           GROUP BY stablecoin, event_type`,
      )
      .bind(sevenDayCutoffSec)
      .all<{ stablecoin: string; event_type: string; n: number }>(),

    // Collapse total / max(timestamp) / recoverable-gap / recent-30d /
    // recent-24h and freeze-only window totals into a single aggregate pass
    // under the WHERE suppression_reason IS NULL predicate.
    db
      .prepare(
        `/* blacklist-summary-public-aggregate */
           SELECT
             COUNT(*) AS total,
             MAX(timestamp) AS max_ts,
             SUM(CASE WHEN timestamp >= ? THEN 1 ELSE 0 END) AS recent_30d,
             SUM(CASE WHEN timestamp >= ? THEN 1 ELSE 0 END) AS recent_24h,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN 1 ELSE 0 END) AS freeze_24h,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN 1 ELSE 0 END) AS freeze_7d,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN amount_usd_at_event END) AS freeze_usd_24h,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? THEN amount_usd_at_event END) AS freeze_usd_7d,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? AND amount_usd_at_event IS NOT NULL THEN 1 ELSE 0 END) AS freeze_known_24h,
             SUM(CASE WHEN event_type IN ('blacklist', 'destroy') AND timestamp >= ? AND amount_usd_at_event IS NOT NULL THEN 1 ELSE 0 END) AS freeze_known_7d
           FROM blacklist_events
           WHERE ${BLACKLIST_PUBLIC_EVENT_SQL}`,
      )
      .bind(now - 30 * 86400, now - 86400, now - 86400, sevenDayCutoffSec, now - 86400, sevenDayCutoffSec, now - 86400, sevenDayCutoffSec)
      .first<{
        total: number;
        max_ts: number | null;
        recent_30d: number;
        recent_24h: number;
        freeze_24h: number;
        freeze_7d: number;
        freeze_usd_24h: number | null;
        freeze_usd_7d: number | null;
        freeze_known_24h: number;
        freeze_known_7d: number;
      }>(),

    loadBlacklistCurrentBalanceMap(db),

    queryLatestEventTypeHistory(db, now),
    // Gap cache writers are unfenced; a delayed pre-invalidation upsert cannot be summary evidence.
    runWithOverloadRetry(() => queryBlacklistGapMetrics(db, now), 3, undefined, { waitOutResourceWindow: true }),
    loadBlacklistReconciliationStatus(db),
  ]);
  if (aggregateRow == null) throw new Error("blacklist-summary-aggregate-missing");
  const latestTs = aggregateRow.max_ts ?? now;

  const { activeRecordEvents, frozenAddresses, perCoinFrozenAddressCount, activeStats } = resolveActiveBlacklistRecords(
    activeHistory,
    currentBalances,
  );
  const trackedStats = computeBlacklistTrackedSummaryStats(currentBalances);
  const coverage = buildCoverage();
  const freezeLedgerMeta = buildFreezeLedgerMeta(currentBalances, gapMetrics, trackedStats.trackedAmountGapCount, now);
  const dataQuality = buildDataQuality(freezeLedgerMeta, gapMetrics, coverage, activeStats.ambiguousOrderCount);

  const perCoinBlacklistCounts = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0])) as Record<
    BlacklistStablecoin,
    number
  >;
  const perCoinTotalEvents = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0])) as Record<
    BlacklistStablecoin,
    number
  >;
  let destroyedTotal = 0;
  const destroyedCoverage = { knownCount: 0, unavailableCount: 0 };
  const blacklistBySymbol = new Map<string, number>();
  for (const row of perCoinResult.results ?? []) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const symbol = row.stablecoin;
    perCoinTotalEvents[symbol] += row.n;
    if (row.event_type === "blacklist") {
      perCoinBlacklistCounts[symbol] = row.n;
      blacklistBySymbol.set(row.stablecoin, row.n);
    }
    if (row.event_type === "destroy") {
      destroyedTotal += row.usd_sum ?? 0;
      destroyedCoverage.knownCount += row.usd_known;
      destroyedCoverage.unavailableCount += row.n - row.usd_known;
    }
  }

  const usdcBlacklisted = blacklistBySymbol.get("USDC") ?? 0;
  const usdtBlacklisted = blacklistBySymbol.get("USDT") ?? 0;
  const goldBlacklisted = [...blacklistBySymbol].reduce(
    (sum, [symbol, count]) => sum + (isGoldBlacklistStablecoin(symbol) ? count : 0), 0,
  );

  // ---------------- Per-coin detail fields (detail-page block) ----------------
  // The detail-page count describes latest freeze actions. The global count also includes persistent blocks after a wipe.

  const emptyCoverage = () => ({ knownCount: 0, unavailableCount: 0 });
  const perCoinFrozenCoverage = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, emptyCoverage()]));
  const perCoinDestroyedCoverage = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, emptyCoverage()]));
  const perCoinFrozenTotal: Record<string, number | null> = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0]));
  const perCoinDestroyedTotal: Record<string, number | null> = Object.fromEntries(BLACKLIST_STABLECOINS.map((s) => [s, 0]));
  for (const snapshot of currentBalances.values()) {
    if (isDestroySnapshot(snapshot) || !isBlacklistStablecoin(snapshot.stablecoin)) continue;
    const coverage = perCoinFrozenCoverage[snapshot.stablecoin]!;
    if (snapshot.amountUsd == null) coverage.unavailableCount++;
    else {
      coverage.knownCount++;
      perCoinFrozenTotal[snapshot.stablecoin] = (perCoinFrozenTotal[snapshot.stablecoin] ?? 0) + snapshot.amountUsd;
    }
  }
  for (const row of perCoinResult.results ?? []) {
    if (row.event_type !== "destroy" || !isBlacklistStablecoin(row.stablecoin)) continue;
    const coverage = perCoinDestroyedCoverage[row.stablecoin]!;
    coverage.knownCount += row.usd_known;
    coverage.unavailableCount += row.n - row.usd_known;
    perCoinDestroyedTotal[row.stablecoin] = row.usd_sum;
  }
  for (const symbol of BLACKLIST_STABLECOINS) {
    if (perCoinFrozenCoverage[symbol]!.knownCount === 0 && perCoinFrozenCoverage[symbol]!.unavailableCount > 0) perCoinFrozenTotal[symbol] = null;
    if (perCoinDestroyedCoverage[symbol]!.knownCount === 0 && perCoinDestroyedCoverage[symbol]!.unavailableCount > 0) perCoinDestroyedTotal[symbol] = null;
  }
  const recent24hCoverage = {
    knownCount: aggregateRow.freeze_known_24h ?? 0,
    unavailableCount: (aggregateRow.freeze_24h ?? 0) - (aggregateRow.freeze_known_24h ?? 0),
  };
  const recent7dCoverage = {
    knownCount: aggregateRow.freeze_known_7d ?? 0,
    unavailableCount: (aggregateRow.freeze_7d ?? 0) - (aggregateRow.freeze_known_7d ?? 0),
  };

  const perCoinQuarterlyEventTypes = buildPerCoinQuarterlyEventTypes(perCoinQuarterlyResult.results ?? []);
  const perCoinRecentEventTypes = buildPerCoinRecentEventTypes(perCoinRecentResult.results ?? []);

  const chart = buildBlacklistQuarterlyChartFromSnapshots(currentBalances, activeRecordEvents);

  const chainOptions = [
    ...new Map(
      CONTRACT_CONFIGS.map((c) => [c.chain.chainId, { id: c.chain.chainId, name: c.chain.chainName }]),
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name));

  const freshness: CronTimestampLookupResult = options?.freshnessTsOverride !== undefined
    ? { timestamp: options.freshnessTsOverride, status: options.freshnessTsOverride === null ? "missing" : "ok" }
    : await getLatestSuccessfulCronTimestampResult(db, "sync-blacklist");

  return {
    payload: {
      stats: {
        usdcBlacklisted,
        usdtBlacklisted,
        goldBlacklisted,
        frozenAddresses, // NET, not distinct-ever
        destroyedTotal: destroyedCoverage.knownCount === 0 && destroyedCoverage.unavailableCount > 0 ? null : destroyedTotal,
        recentCount: aggregateRow.recent_30d ?? 0,
        recentCount24h: aggregateRow.recent_24h ?? 0,
        recentFreezeCount24h: aggregateRow.freeze_24h ?? 0,
        recentFreezeCount7d: aggregateRow.freeze_7d ?? 0,
        recentFreezeAmount24hUsd: recent24hCoverage.knownCount === 0 && recent24hCoverage.unavailableCount > 0 ? null : aggregateRow.freeze_usd_24h ?? 0,
        recentFreezeAmount7dUsd: recent7dCoverage.knownCount === 0 && recent7dCoverage.unavailableCount > 0 ? null : aggregateRow.freeze_usd_7d ?? 0,
        recoverableGapCount: gapMetrics.missingAmounts,
        activeAddressCount: activeStats.activeAddressCount,
        activeFrozenTotal: activeStats.activeFrozenTotal,
        activeAmountGapCount: activeStats.activeAmountGapCount,
        trackedAddressCount: trackedStats.trackedAddressCount,
        trackedFrozenTotal: trackedStats.trackedFrozenTotal,
        trackedAmountGapCount: trackedStats.trackedAmountGapCount,
        perCoinBlacklistCounts,
        perCoinTotalEvents,
        perCoinFrozenAddressCount,
        perCoinFrozenTotal,
        perCoinDestroyedTotal,
        valuationCoverage: {
          destroyed: destroyedCoverage, recent24h: recent24hCoverage, recent7d: recent7dCoverage,
          perCoinFrozen: perCoinFrozenCoverage, perCoinDestroyed: perCoinDestroyedCoverage,
        },
        perCoinQuarterlyEventTypes,
        perCoinRecentEventTypes,
      },
      chart,
      chains: chainOptions,
      coverage,
      freezeLedgerMeta,
      dataQuality,
      reconciliation,
      totalEvents: aggregateRow.total,
      methodology: buildMethodologyEnvelope({
        version: BLACKLIST_TRACKER_METHODOLOGY_VERSION,
        versionLabel: BLACKLIST_TRACKER_METHODOLOGY_VERSION_LABEL,
        currentVersion: BLACKLIST_TRACKER_METHODOLOGY_VERSION,
        currentVersionLabel: BLACKLIST_TRACKER_METHODOLOGY_VERSION_LABEL,
        changelogPath: BLACKLIST_TRACKER_METHODOLOGY_CHANGELOG_PATH,
        asOf: latestTs,
      }),
    },
    freshness,
    postWipeValidThrough: activeHistory.postWipeValidThrough,
  };
}

async function buildAndWriteBlacklistSummarySnapshot(
  db: D1Database,
  now: number,
  fence: BlacklistSummaryFence,
  freshnessTs?: number | null,
  behindConfigs?: BlacklistSummaryRefresh["behindConfigs"],
  claim?: CadenceBucketClaim,
): Promise<{ snapshot: CachedBlacklistSummarySnapshot; written: boolean }> {
  const boundedFreshnessTs = freshnessTs == null
    ? freshnessTs
    : Math.min(now, Math.max(0, Math.floor(freshnessTs)));
  const built = await buildBlacklistSummaryPayload(
    db,
    now,
    boundedFreshnessTs === undefined ? undefined : { freshnessTsOverride: boundedFreshnessTs },
  );
  const snapshot: CachedBlacklistSummarySnapshot = {
    version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
    materializedAt: now,
    generation: fence.generation,
    freshnessTs: built.freshness.timestamp,
    freshnessStatus: built.freshness.status,
    postWipeValidThrough: built.postWipeValidThrough,
    payload: behindConfigs === undefined
      ? built.payload
      : { ...built.payload, refresh: { observedAt: now, behindConfigs } },
  };
  const written = await writeBlacklistSummarySnapshot(db, snapshot, fence, claim);
  return { snapshot, written };
}

export async function materializeBlacklistSummarySnapshot(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
  freshnessTs: number | null = now,
  behindConfigs?: BlacklistSummaryRefresh["behindConfigs"],
  fence?: BlacklistSummaryFence,
): Promise<{ written: boolean; reason?: "superseded" }> {
  const { written } = await buildAndWriteBlacklistSummarySnapshot(
    db, now, fence ?? await captureBlacklistSummaryFence(db), freshnessTs, behindConfigs,
  );
  return written ? { written } : { written, reason: "superseded" };
}
async function materializeBlacklistSummaryForRequest(
  db: D1Database,
  now: number,
  execCtx?: ExecutionContext,
): Promise<CachedBlacklistSummarySnapshot> {
  for (let claimAttempt = 0; claimAttempt < 2; claimAttempt++) {
    const claim = await claimCadenceBucket(db, {
      key: BLACKLIST_SUMMARY_REQUEST_CLAIM_KEY,
      bucket: 0,
      nowSec: now,
      staleClaimAfterSec: BLACKLIST_SUMMARY_REQUEST_CLAIM_STALE_SEC,
    });
    if (claim.kind === "claimed") {
      const buildPromise = (async () => {
        try {
          const fence = await captureBlacklistSummaryFence(db);
          const incumbent = await readBlacklistSummarySnapshot(db, now);
          if (incumbent) return incumbent;
          const { configStates } = await loadBlacklistConfigStates(db);
          const { oldestSuccessAt } = getOldestBlacklistSuccessAt(configStates);
          const result = await buildAndWriteBlacklistSummarySnapshot(db, now, fence, oldestSuccessAt, undefined, claim.claim);
          if (result.written) return result.snapshot;
          const winner = await readBlacklistSummarySnapshot(db, now);
          if (winner) return winner;
          throw new Error("blacklist-summary-superseded");
        } finally {
          const releaseAtSec = Math.max(now, Math.floor(Date.now() / 1000));
          await failCadenceBucket(db, claim.claim, releaseAtSec).catch(() => false);
        }
      })();
      // Keep the winning build and claim release alive past a client disconnect/timeout.
      execCtx?.waitUntil(buildPromise.then(() => undefined, () => undefined));
      return await buildPromise;
    }

    for (let waitedMs = 0, waitAttempt = 0; waitedMs < BLACKLIST_SUMMARY_REQUEST_WAIT_BUDGET_MS; waitAttempt++) {
      const ceilingMs = Math.min(BLACKLIST_SUMMARY_REQUEST_WAIT_CAP_MS, BLACKLIST_SUMMARY_REQUEST_WAIT_BASE_MS * 2 ** waitAttempt);
      const delayMs = Math.ceil(ceilingMs * (0.5 + Math.random() / 2));
      waitedMs += delayMs;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      const snapshot = await readBlacklistSummarySnapshot(db, now);
      if (snapshot) return snapshot;
    }
  }
  throw new Error("blacklist-summary-rebuilding");
}


// Coalesces this isolate's background stale-generation rebuilds per database;
// cold misses keep the D1 claim protocol so a stale claim can still be taken over.
const backgroundBlacklistSummaryRebuilds = new WeakMap<D1Database, Promise<unknown>>();

function scheduleBlacklistSummaryRebuild(db: D1Database, now: number, execCtx: ExecutionContext): void {
  if (backgroundBlacklistSummaryRebuilds.has(db)) return;
  const rebuild: Promise<unknown> = materializeBlacklistSummaryForRequest(db, now, execCtx)
    .catch((error: unknown) => {
      logWorkerEventArgs("lib", "warn", "[blacklist-summary] Background stale-generation rebuild failed:", error);
    })
    .finally(() => {
      if (backgroundBlacklistSummaryRebuilds.get(db) === rebuild) backgroundBlacklistSummaryRebuilds.delete(db);
    });
  backgroundBlacklistSummaryRebuilds.set(db, rebuild);
  execCtx.waitUntil(rebuild);
}

function blacklistSummaryHeaders(
  snapshot: CachedBlacklistSummarySnapshot,
  now: number,
  staleGeneration = false,
): Record<string, string> {
  // Leave room for the producer-backed browser cache's freshness and revalidation horizons.
  const expiresSoon = snapshot.postWipeValidThrough != null && snapshot.postWipeValidThrough - now < 360;
  return buildCronFreshnessHeaders(
    {
      timestamp: snapshot.freshnessTs,
      status: snapshot.freshnessStatus ?? (snapshot.freshnessTs == null ? "missing" : "ok"),
    },
    API_FRESHNESS_MAX_AGE_SEC.blacklistSummary,
    expiresSoon || staleGeneration ? CACHE_PROFILES.noStore : CACHE_PROFILES.producerBacked,
  );
}

export const handleBlacklistSummary = async (
  db: D1Database,
  execCtx?: ExecutionContext,
): Promise<Response> => {
  const now = Math.floor(Date.now() / 1000);
  // Post-wipe evidence must still be valid on the clock at serve time, not at request start.
  const serve = (snapshot: CachedBlacklistSummarySnapshot, staleGeneration = false): Response => {
    const servedAt = blacklistServingClock(now);
    if (snapshot.postWipeValidThrough != null && snapshot.postWipeValidThrough < servedAt) {
      throw new Error("blacklist-summary-post-wipe-expired");
    }
    return jsonResponseWithHeaders(snapshot.payload, blacklistSummaryHeaders(snapshot, servedAt, staleGeneration));
  };
  try {
    const read = await readBlacklistSummarySnapshotState(db, now);
    if (read?.current) return serve(read.snapshot);
    // Without waitUntil a background rebuild could be dropped, so callers lacking
    // an execution context keep the synchronous rebuild.
    if (read && execCtx) {
      scheduleBlacklistSummaryRebuild(db, now, execCtx);
      return serve(read.snapshot, true);
    }
    return serve(await materializeBlacklistSummaryForRequest(db, now, execCtx));
  } catch (error) {
    if (error instanceof Error && BLACKLIST_SUMMARY_RETRYABLE_ERRORS.has(error.message)) {
      return errorResponse(503, error.message, {
        noStore: true,
        retryAfterSec: BLACKLIST_SUMMARY_RETRY_AFTER_SEC,
      });
    }
    throw error;
  }
};

