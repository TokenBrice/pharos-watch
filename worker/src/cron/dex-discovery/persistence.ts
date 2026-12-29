import { logWorkerEventArgs } from "../../lib/structured-log";
import { batchExecute, D1_MAX_BOUND_PARAMETERS } from "../../lib/db";
import { throwIfAborted } from "../../lib/abort";
import { runWithOverloadRetry, type OverloadRetryOptions } from "../../lib/d1-overload-retry";
import { runCappedPruneFamily } from "../../lib/capped-delete";
import { WORKER_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { HOUR_SECONDS } from "@shared/lib/time-constants";
import {
  getDexDiscoveryProviders,
  type DexDeploymentOutcome,
} from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { DexDeploymentCensusRow } from "../dex-liquidity/deployment-census-coverage";
import { tryParseJson } from "../../lib/json-parse";
import {
  STAGED_POOL_CONFIDENCE_HORIZON_HOURS,
  TEZOS_POOL_IDENTITY_REVIEW_VERSION,
  CG_POOL_REVIEW_VERSION,
  AERO_WINDOW_END_MAX_LEAD_SEC,
  DIRECT_POOL_REVIEW_VERSION,
  STAGED_POOL_MAX_TVL_USD,
  type DiscoveryMeta,
  type DiscoveryRunCheckpoint,
  type StagedPool,
} from "./types";

// Each registry row is keyed by (stablecoin_id, pool_id, source), so lanes cannot overwrite each other.
// Three guards keep a source's observation from regressing when writers overlap:
// - monotonic refreshed_at: discovery (:06) can overlap the :10 write-back stage, so a slower
//   older writer must not clobber a row another writer already refreshed;
// - no COALESCE on tvl_usd/volume_24h/price_usd: hasValidStagedPoolTvl admits a null tvl, so a
//   valueless observation would keep the stored value while refreshed_at advances — the same
//   staleness laundering already rejected for price_usd (keeping a stale price would make the
//   24 h price pin treat a dead observation as fresh). A null observation must fall out via
//   hasInvalidTvl in the merge until the pool is genuinely observed again;
// - minRefreshGapSec: the hourly write-back passes a gap so rows refreshed within it are skipped.
const STAGING_INSERT_SQL = `INSERT INTO dex_pool_registry
  (pool_id, stablecoin_id, source, chain, protocol, dex_id, symbol, tvl_usd, volume_24h, quality_multiplier, pool_type, fee_tier, balance_ratio,
   is_stable, base_token, quote_token, quote_symbol, price_usd, locked_liq_pct, raw_json, discovered_at, refreshed_at)`;
const STAGING_ROW_COLUMN_COUNT = 22;
const STAGING_ROW_VALUES_SQL = `(${new Array(STAGING_ROW_COLUMN_COUNT).fill("?").join(", ")})`;
const STAGING_ROWS_PER_STATEMENT = Math.floor((D1_MAX_BOUND_PARAMETERS - 2) / STAGING_ROW_COLUMN_COUNT);
const STAGING_CONFLICT_SQL = `ON CONFLICT(stablecoin_id, pool_id, source) DO UPDATE SET
  chain = excluded.chain,
  protocol = excluded.protocol,
  dex_id = excluded.dex_id,
  symbol = excluded.symbol,
  tvl_usd = excluded.tvl_usd,
  volume_24h = excluded.volume_24h,
  quality_multiplier = excluded.quality_multiplier,
  pool_type = excluded.pool_type,
  fee_tier = excluded.fee_tier,
  balance_ratio = excluded.balance_ratio,
  is_stable = excluded.is_stable,
  base_token = excluded.base_token,
  quote_token = excluded.quote_token,
  quote_symbol = excluded.quote_symbol,
  price_usd = excluded.price_usd,
  locked_liq_pct = excluded.locked_liq_pct,
  raw_json = excluded.raw_json,
  refreshed_at = excluded.refreshed_at
WHERE excluded.refreshed_at >= dex_pool_registry.refreshed_at
  AND (? = 0 OR dex_pool_registry.refreshed_at < excluded.refreshed_at - ?)`;

const STAGING_BATCH_SIZE = 50;
// Rows must outlive the merge horizon by a day so the stale_confidence_zero grace window always finds them.
const STAGING_DELETE_TTL_SEC = (STAGED_POOL_CONFIDENCE_HORIZON_HOURS + 24) * 60 * 60;
const STAGING_RAW_JSON_TTL_SEC = 4 * 60 * 60;
const STAGING_CLEANUP_MAX_ROWS_PER_RUN = 1_000;
const CURVE_PRICE_CLOCK_SQL = `json_type(raw_json, '$.curvePriceObservedAtSec') = 'integer'
  AND json_extract(raw_json, '$.curvePriceObservedAtSec') BETWEEN 1 AND refreshed_at`;
const AERO_WINDOW_CLOCK_SQL = `pool_type GLOB 'aero-*'
  AND json_type(raw_json, '$.aeroVolumeWindowEndSec') = 'integer'
  AND json_extract(raw_json, '$.aeroVolumeWindowEndSec') BETWEEN 1 AND refreshed_at + ${AERO_WINDOW_END_MAX_LEAD_SEC}`;
const CURVE_OVERLAP_SQL = `json_type(raw_json, '$.curveBasePoolOverlap.basePoolKey') = 'text'
  AND length(json_extract(raw_json, '$.curveBasePoolOverlap.basePoolKey')) <= 64
  AND json_type(raw_json, '$.curveBasePoolOverlap.lpLegTvlUsd') IN ('integer', 'real')
  AND json_extract(raw_json, '$.curveBasePoolOverlap.lpLegTvlUsd') > 0
  AND json_extract(raw_json, '$.curveBasePoolOverlap.lpLegTvlUsd') <= tvl_usd`;
// Keep bounded producer evidence needed for replay, never raw provider payloads.
const SOURCE_EVIDENCE_SQL = `CASE
    WHEN source IN ('dl', 'direct_api') AND (protocol = 'curve' OR dex_id = 'curve')
      AND ( (${CURVE_PRICE_CLOCK_SQL}) OR (${CURVE_OVERLAP_SQL}) )
      THEN json_patch(
        CASE WHEN ${CURVE_PRICE_CLOCK_SQL}
          THEN json_object('curvePriceObservedAtSec', json_extract(raw_json, '$.curvePriceObservedAtSec')) ELSE '{}' END,
        CASE WHEN ${CURVE_OVERLAP_SQL}
          THEN json_object('curveBasePoolOverlap', json_object(
            'basePoolKey', json_extract(raw_json, '$.curveBasePoolOverlap.basePoolKey'),
            'lpLegTvlUsd', json_extract(raw_json, '$.curveBasePoolOverlap.lpLegTvlUsd'))) ELSE '{}' END)
    WHEN source = 'direct_api' AND pool_type GLOB 'pancakeswap-v3*'
      AND json_type(raw_json, '$.pancakeV3VolumeWindowEndSec') = 'integer'
      AND json_extract(raw_json, '$.pancakeV3VolumeWindowEndSec') BETWEEN 1 AND refreshed_at
      AND json_extract(raw_json, '$.pancakeV3VolumeWindowEndSec') % ${HOUR_SECONDS} = 0
      THEN json_object('pancakeV3VolumeWindowEndSec', json_extract(raw_json, '$.pancakeV3VolumeWindowEndSec'))
    WHEN source = 'sundaeswap'
      AND json_type(raw_json, '$.sundaeswapVolumeWindowEndSec') = 'integer'
      AND json_extract(raw_json, '$.sundaeswapVolumeWindowEndSec') BETWEEN 1 AND refreshed_at
      AND json_extract(raw_json, '$.sundaeswapVolumeWindowEndSec') % ${HOUR_SECONDS} = 0
      THEN json_object('sundaeswapVolumeWindowEndSec', json_extract(raw_json, '$.sundaeswapVolumeWindowEndSec'))
    WHEN source = 'horizon' AND json_extract(raw_json, '$.valuation.kind') = 'market'
      AND json_type(raw_json, '$.valuation.observedAtSec') = 'integer'
      AND json_extract(raw_json, '$.valuation.observedAtSec') BETWEEN 1 AND refreshed_at
      THEN json_object('valuation', json_object('kind', 'market',
        'observedAtSec', json_extract(raw_json, '$.valuation.observedAtSec'),
        'counterparty', json_extract(raw_json, '$.valuation.counterparty')))
    WHEN (SELECT COUNT(*) FROM json_each(raw_json) WHERE key = 'identityReviewVersion') <> 1 THEN NULL
    WHEN source = 'tezos' AND json_extract(raw_json, '$.identityReviewVersion') = '${TEZOS_POOL_IDENTITY_REVIEW_VERSION}'
      THEN json_object('identityReviewVersion', '${TEZOS_POOL_IDENTITY_REVIEW_VERSION}')
    WHEN source = 'direct_api' AND (instr(pool_type, 'slipstream') > 0 OR pool_type GLOB 'raydium-*' OR pool_type GLOB 'aero-*')
      AND json_extract(raw_json, '$.identityReviewVersion') = '${DIRECT_POOL_REVIEW_VERSION}'
      THEN CASE WHEN ${AERO_WINDOW_CLOCK_SQL}
        THEN json_object('identityReviewVersion', '${DIRECT_POOL_REVIEW_VERSION}',
          'aeroVolumeWindowEndSec', json_extract(raw_json, '$.aeroVolumeWindowEndSec'))
        ELSE json_object('identityReviewVersion', '${DIRECT_POOL_REVIEW_VERSION}') END
    WHEN source = 'cg_onchain' AND json_extract(raw_json, '$.identityReviewVersion') = '${CG_POOL_REVIEW_VERSION}'
      THEN json_object('identityReviewVersion', '${CG_POOL_REVIEW_VERSION}')
    ELSE NULL END`;
// These independent clocks must survive payload cleanup alongside Curve LP
// overlap and the exact reserve proof. Never retain a later registry refresh as evidence.
const NATIVE_EVIDENCE_SQL = `CASE WHEN source = 'direct_api' AND protocol IN ('curve','uniswap-v3','uniswap-v4')
  THEN NULLIF(json_patch(COALESCE(${SOURCE_EVIDENCE_SQL}, '{}'), json_object(
    'feeTierPips', CASE WHEN protocol = 'uniswap-v3' AND base_token IS NOT NULL AND quote_token IS NOT NULL
      AND json_type(raw_json, '$.feeTierPips') = 'integer' AND json_extract(raw_json, '$.feeTierPips') BETWEEN 1 AND 100000
      THEN json_extract(raw_json, '$.feeTierPips') END,
    'nativeVolumeObservedAtSec', CASE WHEN json_type(raw_json, '$.nativeVolumeObservedAtSec') = 'integer'
      AND json_extract(raw_json, '$.nativeVolumeObservedAtSec') BETWEEN 1 AND refreshed_at
      THEN json_extract(raw_json, '$.nativeVolumeObservedAtSec') END,
    'nativePriceObservedAtSec', CASE WHEN protocol = 'uniswap-v3' AND json_type(raw_json, '$.nativePriceObservedAtSec') = 'integer'
      AND json_extract(raw_json, '$.nativePriceObservedAtSec') BETWEEN 1 AND refreshed_at
      THEN json_extract(raw_json, '$.nativePriceObservedAtSec') END)), '{}')
  ELSE ${SOURCE_EVIDENCE_SQL} END`;
const STAGING_EVIDENCE_ENVELOPE_SQL = `CASE WHEN json_valid(raw_json) THEN
  CASE WHEN (source IN ('direct_api', 'cg_onchain') OR (source = 'dl' AND (protocol = 'curve' OR dex_id = 'curve')))
    AND json_type(raw_json, '$.reserveVerified') = 'true'
    AND json_type(raw_json, '$.reserveVerifiedTvlUsd') IN ('integer', 'real')
    AND json_extract(raw_json, '$.reserveVerifiedTvlUsd') = tvl_usd AND tvl_usd > 0
    THEN json_patch(COALESCE(${NATIVE_EVIDENCE_SQL}, '{}'),
      json_object('reserveVerified', json('true'), 'reserveVerifiedTvlUsd', json(raw_json -> '$.reserveVerifiedTvlUsd')))
    ELSE ${NATIVE_EVIDENCE_SQL} END
  ELSE NULL END`;
const RUN_SEQ_KEY = "discovery_run_seq";
const TARGET_CURSOR_KEY = "discovery_target_cursors";
const RUN_CHECKPOINT_KEY = "discovery_run_checkpoint";
const ORDERBOOK_POOL_ID_PREFIX = "orderbook:";

/**
 * Canonical chains a provider mapping can reach. An unsupported-scope census
 * row on one of these chains is a pre-coverage artifact once the mapping lands,
 * so it is counted separately and feeds the refresh-tier re-attempt gate.
 * Chains outside this set have no registered provider: the static writer
 * re-asserts their rows every run, so those rows never go stale.
 */
const remappableChains = new Set<string>();
for (const coin of WORKER_TRACKED_STABLECOINS) {
  for (const { chain, address } of [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])]) {
    if (!remappableChains.has(chain) && getDexDiscoveryProviders(chain, address).length > 0) remappableChains.add(chain);
  }
}
const REMAPPABLE_UNSUPPORTED_CHAIN_IDS = JSON.stringify([...remappableChains].sort());

// Canonical pool_id shapes observed in dex_pool_registry:
//   "chain:0xhex"                 (EVM, lowercased)
//   "chain:base58MixedCase"       (Solana et al)
//   "orderbook:exchangeId:coinId" (synthetic CG-tickers rows)
// Left side (chain slug) is lowercase. Right side tolerates mixed case for
// base58 addresses and the extra coin segment for orderbook rows.
const POOL_ID_REGEX = /^[a-z0-9-]+:[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

export function isValidStagedPoolId(poolId: string): boolean {
  return POOL_ID_REGEX.test(poolId);
}

export function hasValidStagedPoolTvl(pool: Pick<StagedPool, "tvlUsd">): boolean {
  return (
    pool.tvlUsd == null ||
    (Number.isFinite(pool.tvlUsd) && pool.tvlUsd >= 0 && pool.tvlUsd <= STAGED_POOL_MAX_TVL_USD)
  );
}

function legacyOrderbookPoolId(pool: Pick<StagedPool, "poolId" | "stablecoinId" | "source">): string | null {
  if (pool.source !== "cg_tickers") return null;
  if (!pool.poolId.startsWith(ORDERBOOK_POOL_ID_PREFIX)) return null;
  const suffix = pool.poolId.slice(ORDERBOOK_POOL_ID_PREFIX.length);
  const stablecoinSuffix = `:${pool.stablecoinId.toLowerCase()}`;
  if (!suffix.toLowerCase().endsWith(stablecoinSuffix)) return null;
  const exchangeId = suffix.slice(0, suffix.length - stablecoinSuffix.length);
  if (!exchangeId || exchangeId.includes(":")) return null;
  return `${ORDERBOOK_POOL_ID_PREFIX}${exchangeId.toLowerCase()}`;
}

/**
 * Upsert discovered pools into dex_pool_registry.
 * Preserves initial discovery timestamp on re-discovery by updating conflicting rows in place.
 * Conflicts never regress a fresher row: the update only applies when the incoming refreshed_at
 * is not older than the stored one, a null tvl/volume overwrites the stored value instead of
 * preserving stale metrics, and `options.minRefreshGapSec` skips rows another writer
 * refreshed within that gap.
 * Packs four rows per statement (90 binds including the shared gap predicate),
 * then batches 50 statements. Legacy cleanup remains ordered before its insert.
 */
export interface StagedPoolUpsertOptions {
  /** When set, an existing row refreshed within this many seconds is left untouched (the DO UPDATE becomes a no-op, which D1 counts as zero rows written). */
  minRefreshGapSec?: number;
}

export async function upsertStagedPools(db: D1Database, pools: StagedPool[], signal?: AbortSignal, options?: StagedPoolUpsertOptions): Promise<number> {
  throwIfAborted(signal);
  if (pools.length === 0) return 0;

  const validPools = pools.filter((pool) => {
    if (!isValidStagedPoolId(pool.poolId)) {
      logWorkerEventArgs("handler", "warn",
        `[dex-discovery] rejected malformed pool_id: ${JSON.stringify(pool.poolId)} (stablecoin=${pool.stablecoinId})`,
      );
      return false;
    }
    if (!hasValidStagedPoolTvl(pool)) {
      logWorkerEventArgs("handler", "warn",
        `[dex-discovery] rejected staged pool with invalid tvl_usd=${String(pool.tvlUsd)} (pool=${pool.poolId}, stablecoin=${pool.stablecoinId})`,
      );
      return false;
    }
    return true;
  });
  if (validPools.length === 0) return 0;

  const minRefreshGapSec = options?.minRefreshGapSec ?? 0;

  const statements: D1PreparedStatement[] = [];
  const rows: unknown[][] = [];
  let changedRows = 0;
  const flushRows = (): void => {
    if (rows.length === 0) return;
    statements.push(db.prepare(
      `${STAGING_INSERT_SQL} VALUES ${new Array(rows.length).fill(STAGING_ROW_VALUES_SQL).join(", ")} ${STAGING_CONFLICT_SQL}`,
    ).bind(...rows.flat(), minRefreshGapSec, minRefreshGapSec));
    rows.length = 0;
  };
  const flushStatements = async (): Promise<void> => {
    if (statements.length === 0) return;
    changedRows += await batchExecute(db, statements, { chunkSize: STAGING_BATCH_SIZE, signal });
    statements.length = 0;
  };
  for (const pool of validPools) {
    throwIfAborted(signal);
    const cleanupPoolId = legacyOrderbookPoolId(pool);
    if (cleanupPoolId) {
      // Never move a legacy delete past an earlier insert (including duplicates).
      flushRows();
      if (statements.length === STAGING_BATCH_SIZE) await flushStatements();
      statements.push(db.prepare(
        "DELETE FROM dex_pool_registry WHERE stablecoin_id = ? AND source = 'cg_tickers' AND pool_id = ?",
      ).bind(pool.stablecoinId, cleanupPoolId));
    }
    rows.push([
      pool.poolId, pool.stablecoinId, pool.source, pool.chain, pool.protocol,
      pool.dexId, pool.symbol, pool.tvlUsd, pool.volume24h, pool.qualityMultiplier,
      pool.poolType, pool.feeTier, pool.balanceRatio,
      pool.isStable === null ? null : pool.isStable ? 1 : 0,
      pool.baseToken, pool.quoteToken, pool.quoteSymbol, pool.priceUsd,
      pool.lockedLiqPct, pool.rawJson, pool.discoveredAt, pool.refreshedAt,
    ]);
    if (rows.length === STAGING_ROWS_PER_STATEMENT) flushRows();
    if (statements.length === STAGING_BATCH_SIZE) await flushStatements();
  }
  flushRows();
  await flushStatements();
  return changedRows;
}

/**
 * Update dex_discovery_meta after crawling a coin.
 * Resets consecutive_misses to 0 if poolsFound > 0.
 * Increments consecutive_misses if poolsFound === 0.
 */
export async function updateDiscoveryMeta(
  db: D1Database,
  stablecoinId: string,
  poolsFound: number,
  nowSec: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (poolsFound > 0) {
    await runWithOverloadRetry(() =>
      db
        .prepare(
          `INSERT INTO dex_discovery_meta (stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at)
           VALUES (?, 0, ?, ?)
           ON CONFLICT(stablecoin_id) DO UPDATE SET
             consecutive_misses = 0,
             last_crawl_at = excluded.last_crawl_at,
             last_hit_at = excluded.last_hit_at`,
        )
        .bind(stablecoinId, nowSec, nowSec)
        .run(),
      3,
      signal,
    );
    throwIfAborted(signal);
    return;
  }

  throwIfAborted(signal);
  // This arithmetic update is intentionally not retried: after an ambiguous D1
  // timeout the first attempt may already have committed, and retrying would
  // double-count the miss for the same crawl.
  const result = await db
    .prepare(
      "UPDATE dex_discovery_meta SET consecutive_misses = consecutive_misses + 1, last_crawl_at = ? WHERE stablecoin_id = ?",
    )
    .bind(nowSec, stablecoinId)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    throwIfAborted(signal);
    await db
      .prepare(
        "INSERT OR IGNORE INTO dex_discovery_meta (stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at) VALUES (?, 1, ?, NULL)",
      )
      .bind(stablecoinId, nowSec)
      .run();
  }
  throwIfAborted(signal);
}

/**
 * Persist a discovery-attempt boundary without changing its backoff counters.
 * Callers write this before network work so an abort, budget discard, or later
 * persistence failure cannot leave an older verified-empty outcome current.
 */
export async function recordDiscoveryAttemptFence(
  db: D1Database,
  stablecoinId: string,
  deployments: readonly ContractDeployment[],
  nowSec: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const deploymentKeysJson = JSON.stringify(
    deployments.map((deployment) => ({
      chain: deployment.chain,
      address: canonicalExitRouteScopedId(deployment.chain, deployment.address),
    })),
  );
  await runWithOverloadRetry(
    () =>
      db.batch([
        // Reconcile a legacy writer before enabling per-deployment attribution.
        // A legacy write changes last_crawl_at without changing the attribution
        // marker, so every retained row inherits that conservative coin fence
        // once. This also closes the migration-to-activation race.
        db
          .prepare(
            `UPDATE dex_deployment_outcomes
                SET last_attempt_at = MAX(
                      COALESCE(last_attempt_at, observed_at),
                      COALESCE(
                        (SELECT last_crawl_at
                           FROM dex_discovery_meta
                          WHERE stablecoin_id = ?),
                        observed_at
                      )
                    )
              WHERE stablecoin_id = ?
                AND EXISTS (
                  SELECT 1
                    FROM dex_discovery_meta
                   WHERE stablecoin_id = ?
                     AND (
                       deployment_fence_attribution_at IS NULL
                       OR deployment_fence_attribution_at <> last_crawl_at
                     )
                )`,
          )
          .bind(stablecoinId, stablecoinId, stablecoinId),
        // Fence only rows in this rotating window. Missing outcome rows need no
        // placeholder: they already classify as missing until a result lands.
        db
          .prepare(
            `UPDATE dex_deployment_outcomes
                SET last_attempt_at = ?
              WHERE stablecoin_id = ?
                AND EXISTS (
                  SELECT 1
                    FROM json_each(?) AS target
                   WHERE json_extract(target.value, '$.chain') = dex_deployment_outcomes.chain
                     AND json_extract(target.value, '$.address') = dex_deployment_outcomes.contract_address
                )`,
          )
          .bind(nowSec, stablecoinId, deploymentKeysJson),
        db
          .prepare(
            `INSERT INTO dex_discovery_meta
               (stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at,
                deployment_fence_attribution_at)
             VALUES (?, 0, ?, NULL, ?)
             ON CONFLICT(stablecoin_id) DO UPDATE SET
               last_crawl_at = excluded.last_crawl_at,
               deployment_fence_attribution_at = excluded.deployment_fence_attribution_at`,
          )
          .bind(stablecoinId, nowSec, nowSec),
      ]),
    3,
    signal,
  );
  throwIfAborted(signal);
}

/**
 * Cleanup stale staging data.
 * - Delete rows past the delete TTL (merge horizon plus a day), after confidence has fully decayed.
 * - Raw provider payloads expire after four hours; valid identity review envelopes survive with the row.
 *   Ticker price evidence uses normalized price/observed-flow columns and does not depend on raw depth.
 * - Bound both oldest-first passes so a retention shortening drains gradually.
 */
export interface DexPoolStagingRetentionResult {
  rowCutoff: number;
  rawJsonCutoff: number;
  deletedRows: number;
  rawJsonClearedRows: number;
  oldestRemainingAt: number | null;
  oldestRawJsonRemainingAt: number | null;
  durationMs: number;
  error: string | null;
}

export async function cleanupStaging(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
  retry?: OverloadRetryOptions,
): Promise<DexPoolStagingRetentionResult> {
  const rowCutoff = nowSec - STAGING_DELETE_TTL_SEC;
  const rawJsonCutoff = nowSec - STAGING_RAW_JSON_TTL_SEC;
  const family = await runCappedPruneFamily({
    db,
    signal,
    retry,
    statements: {
      rows: {
        sql: `DELETE FROM dex_pool_registry
            WHERE rowid IN (
              SELECT rowid
                FROM dex_pool_registry
               WHERE refreshed_at < ?
               ORDER BY refreshed_at ASC, rowid ASC
               LIMIT ?
            )`,
        bindsForLimit: (limit) => [rowCutoff, limit],
        batchLimit: STAGING_CLEANUP_MAX_ROWS_PER_RUN,
        runLimit: STAGING_CLEANUP_MAX_ROWS_PER_RUN,
      },
      rawJson: {
        // SAFETY: STAGING_EVIDENCE_ENVELOPE_SQL is a module-level constant SQL expression.
        sql: `UPDATE dex_pool_registry
              SET raw_json = ${STAGING_EVIDENCE_ENVELOPE_SQL}
            WHERE rowid IN (
              SELECT rowid
                FROM dex_pool_registry
               WHERE raw_json IS NOT NULL
                 AND raw_json IS NOT (${STAGING_EVIDENCE_ENVELOPE_SQL})
                 AND refreshed_at < ?
               ORDER BY refreshed_at ASC, rowid ASC
               LIMIT ?
            )`,
        bindsForLimit: (limit) => [rawJsonCutoff, limit],
        batchLimit: STAGING_CLEANUP_MAX_ROWS_PER_RUN,
        runLimit: STAGING_CLEANUP_MAX_ROWS_PER_RUN,
      },
    },
    probes: {
      oldest: {
        sql: `SELECT MIN(refreshed_at) AS oldest_remaining_at,
                  MIN(CASE WHEN raw_json IS NOT (${STAGING_EVIDENCE_ENVELOPE_SQL}) THEN refreshed_at END) AS oldest_raw_json_remaining_at
             FROM dex_pool_registry`,
      },
    },
  });
  return {
    rowCutoff,
    rawJsonCutoff,
    deletedRows: family.changed.rows,
    rawJsonClearedRows: family.changed.rawJson,
    oldestRemainingAt: family.probes.oldest.oldest_remaining_at ?? null,
    oldestRawJsonRemainingAt: family.probes.oldest.oldest_raw_json_remaining_at ?? null,
    durationMs: family.durationMs,
    error: family.error,
  };
}

/**
 * Per-coin shape of the current deployment census, read only to decide crawl
 * cadence.
 *
 * `providerSupportedInaccessibleCount` deliberately excludes rows whose provider
 * set is empty: a chain with no registered discovery provider is a standing
 * scope limit that `classifyDexPlaceholderCoverage` already carries as an
 * explicit unsupported remainder (owner ruling R1-D), not an unanswered
 * deployment.
 */
export interface DiscoveryCensusSummary {
  verifiedNoPoolsCount: number;
  observedPoolsCount: number;
  providerSupportedInaccessibleCount: number;
  /** Unsupported-scope rows for chains the registry now serves: due for re-attempt. */
  remappedUnsupportedCount: number;
}

/**
 * Aggregate the deployment census per stablecoin. Aggregation runs in SQL so a
 * run pays one bounded read instead of materializing every outcome row.
 */
export async function readDiscoveryCensusSummaries(
  db: D1Database,
  signal?: AbortSignal,
): Promise<Map<string, DiscoveryCensusSummary>> {
  throwIfAborted(signal);
  const rows = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT stablecoin_id,
                  SUM(CASE WHEN outcome = 'verified_no_pools' THEN 1 ELSE 0 END) AS verified_no_pools,
                  SUM(CASE WHEN outcome = 'observed_pools' THEN 1 ELSE 0 END) AS observed_pools,
                  SUM(CASE WHEN outcome = 'provider_inaccessible' AND provider_set_json <> '[]' THEN 1 ELSE 0 END)
                    AS provider_supported_inaccessible,
                  SUM(CASE WHEN outcome = 'provider_inaccessible' AND provider_set_json = '[]'
                            AND chain IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END)
                    AS remapped_unsupported
             FROM dex_deployment_outcomes
            GROUP BY stablecoin_id`,
        )
        .bind(REMAPPABLE_UNSUPPORTED_CHAIN_IDS)
        .all<{
          stablecoin_id: string;
          verified_no_pools: number | null;
          observed_pools: number | null;
          provider_supported_inaccessible: number | null;
          remapped_unsupported: number | null;
        }>(),
    3,
    signal,
  );
  throwIfAborted(signal);

  const summaries = new Map<string, DiscoveryCensusSummary>();
  for (const row of rows.results ?? []) {
    summaries.set(row.stablecoin_id, {
      verifiedNoPoolsCount: row.verified_no_pools ?? 0,
      observedPoolsCount: row.observed_pools ?? 0,
      providerSupportedInaccessibleCount: row.provider_supported_inaccessible ?? 0,
      remappedUnsupportedCount: row.remapped_unsupported ?? 0,
    });
  }
  return summaries;
}

/**
 * Read the complete stored outcomes that could still certify a deployment for
 * this run, in one bounded indexed pass. An older row is due by construction,
 * so callers treat its absence as due instead of reading the whole census;
 * `minObservedAtSec` is the caller's revisit bound, not a second freshness
 * authority. Rows already superseded by a later attempt are returned with their
 * fence so the caller can classify them rather than assume they are current.
 */
export async function readDiscoveryDeploymentOutcomes(
  db: D1Database,
  minObservedAtSec: number,
  signal?: AbortSignal,
): Promise<DexDeploymentCensusRow[]> {
  throwIfAborted(signal);
  const rows = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT o.stablecoin_id, o.chain, o.contract_address, o.outcome,
                  o.provider_set_json, o.reason, o.observed_pool_count, o.observed_at,
                  o.last_attempt_at AS deployment_last_attempt_at,
                  m.last_crawl_at AS discovery_last_crawl_at,
                  m.deployment_fence_attribution_at
             FROM dex_deployment_outcomes AS o
             LEFT JOIN dex_discovery_meta AS m ON m.stablecoin_id = o.stablecoin_id
            WHERE o.outcome IN ('observed_pools', 'verified_no_pools')
              AND o.observed_at >= ?`,
        )
        .bind(minObservedAtSec)
        .all<{
          stablecoin_id: string;
          chain: string;
          contract_address: string;
          outcome: DexDeploymentOutcome;
          provider_set_json: string;
          reason: string;
          observed_pool_count: number;
          observed_at: number;
          deployment_last_attempt_at: number | null;
          discovery_last_crawl_at: number | null;
          deployment_fence_attribution_at: number | null;
        }>(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return (rows.results ?? []).map((row) => ({
    stablecoin_id: row.stablecoin_id,
    chain: row.chain,
    contract_address: row.contract_address,
    outcome: row.outcome,
    provider_set_json: row.provider_set_json,
    reason: row.reason,
    observed_pool_count: row.observed_pool_count,
    observed_at: row.observed_at,
    deployment_last_attempt_at: row.deployment_last_attempt_at ?? null,
    discovery_last_crawl_at: row.discovery_last_crawl_at ?? null,
    deployment_fence_attribution_at: row.deployment_fence_attribution_at ?? null,
  }));
}

export async function readDiscoveryMeta(db: D1Database, signal?: AbortSignal): Promise<Map<string, DiscoveryMeta>> {
  throwIfAborted(signal);
  const rows = await runWithOverloadRetry(() =>
    db
      .prepare("SELECT stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at FROM dex_discovery_meta")
      .all<{
        stablecoin_id: string;
        consecutive_misses: number;
        last_crawl_at: number;
        last_hit_at: number | null;
      }>(),
    3,
    signal,
  );
  throwIfAborted(signal);

  const metaById = new Map<string, DiscoveryMeta>();
  for (const row of rows.results ?? []) {
    metaById.set(row.stablecoin_id, {
      stablecoinId: row.stablecoin_id,
      consecutiveMisses: row.consecutive_misses,
      lastCrawlAt: row.last_crawl_at,
      lastHitAt: row.last_hit_at,
    });
  }

  return metaById;
}

/**
 * Read and increment discovery_run_seq from kv_config table.
 * Creates the row if it does not exist (starting at 1).
 * Returns the new sequence number.
 */
export async function incrementRunSeq(db: D1Database, signal?: AbortSignal): Promise<number> {
  throwIfAborted(signal);
  // Do not retry this sequence increment after an ambiguous D1 timeout. A
  // committed first attempt plus retry would skip a discovery cohort.
  const [, readResult] = await db.batch([
    db
      .prepare(
        `INSERT INTO kv_config (key, value)
         VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(kv_config.value AS INTEGER) + 1 AS TEXT)`,
      )
      .bind(RUN_SEQ_KEY),
    db
      .prepare("SELECT value FROM kv_config WHERE key = ?")
      .bind(RUN_SEQ_KEY),
  ]);
  throwIfAborted(signal);

  const value = (readResult.results?.[0] as { value?: string } | undefined)?.value;
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid kv_config value for ${RUN_SEQ_KEY}: ${String(value)}`);
  }
  return parsed;
}

/**
 * Read the per-coin deployment-window resume markers. One kv_config row holds the
 * whole map so a run pays a single read and a single write instead of one per
 * coin. A malformed payload degrades to "no cursor", which restarts every
 * rotation from the first deployment rather than stalling the crawl.
 */
export async function readDiscoveryTargetCursors(
  db: D1Database,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  throwIfAborted(signal);
  const row = await runWithOverloadRetry(
    () =>
      db
        .prepare("SELECT value FROM kv_config WHERE key = ?")
        .bind(TARGET_CURSOR_KEY)
        .first<{ value?: string }>(),
    3,
    signal,
  );
  throwIfAborted(signal);

  const cursors = new Map<string, string>();
  const parsed = tryParseJson(row?.value, "dex discovery target cursors");
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return cursors;
  for (const [stablecoinId, cursor] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof cursor === "string" && cursor.length > 0) {
      cursors.set(stablecoinId, cursor);
    }
  }
  return cursors;
}

/** A failed/malformed checkpoint read must not silently advance the cohort. */
export async function readDiscoveryRunCheckpoint(
  db: D1Database,
  signal?: AbortSignal,
): Promise<DiscoveryRunCheckpoint | null> {
  throwIfAborted(signal);
  const row = await runWithOverloadRetry(
    () => db.prepare("SELECT value FROM kv_config WHERE key = ?")
      .bind(RUN_CHECKPOINT_KEY).first<{ value: string }>(),
    3,
    signal,
  );
  throwIfAborted(signal);
  if (row == null) return null;
  const parsed: unknown = JSON.parse(row.value);
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid DEX discovery run checkpoint");
  }
  const checkpoint = parsed as Record<string, unknown>;
  if (typeof checkpoint.runSeq !== "number" || !Number.isSafeInteger(checkpoint.runSeq) || checkpoint.runSeq < 1 ||
      typeof checkpoint.refreshPending !== "boolean" || !Array.isArray(checkpoint.pendingCandidates)) {
    throw new Error("Invalid DEX discovery run checkpoint");
  }
  const pendingCandidates: DiscoveryRunCheckpoint["pendingCandidates"] = [];
  const seen = new Set<string>();
  for (const value of checkpoint.pendingCandidates) {
    if (value == null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid DEX discovery checkpoint candidate");
    }
    const candidate = value as Record<string, unknown>;
    const tier = candidate.tier;
    if (typeof candidate.stablecoinId !== "string" || !candidate.stablecoinId ||
        seen.has(candidate.stablecoinId) ||
        (tier !== "refresh" && tier !== "t1" && tier !== "t2" && tier !== "t3" && tier !== "dormant")) {
      throw new Error("Invalid DEX discovery checkpoint candidate");
    }
    seen.add(candidate.stablecoinId);
    pendingCandidates.push({ stablecoinId: candidate.stablecoinId, tier });
  }
  return { runSeq: checkpoint.runSeq, refreshPending: checkpoint.refreshPending, pendingCandidates };
}

/** Commit the cohort frontier and deployment-window cursors together. Replays
 * may repeat observations, but must never skip an uncommitted target window. */
export async function writeDiscoveryRunCheckpoint(
  db: D1Database,
  checkpoint: DiscoveryRunCheckpoint | null,
  cursors: ReadonlyMap<string, string> | null,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const statements = [
    checkpoint == null
      ? db.prepare("DELETE FROM kv_config WHERE key = ?").bind(RUN_CHECKPOINT_KEY)
      : db.prepare(`INSERT INTO kv_config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(RUN_CHECKPOINT_KEY, JSON.stringify(checkpoint)),
  ];
  if (cursors != null) {
    statements.push(db.prepare(`INSERT INTO kv_config (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(TARGET_CURSOR_KEY, JSON.stringify(Object.fromEntries(cursors))));
  }
  await runWithOverloadRetry(() => db.batch(statements), 3, signal);
  throwIfAborted(signal);
}
