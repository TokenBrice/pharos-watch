import { toErrorMessage } from "@shared/lib/error-utils";

import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { mintBurnHourlyBucketAggregatesSql } from "../../lib/mint-burn-pipeline/materialization-debt";
import { MINT_BURN_HOURLY_BUCKET_COLUMNS_SQL } from "../../lib/mint-burn-hourly-valuation";
import { runCappedPruneFamily } from "../shared/capped-delete";
import { tapeProjectorCursorKey } from "../../lib/tape-event-store";
import { mintBurnTapeClaimSourceMismatchSql } from "../../lib/mint-burn-tape-claim";
import { MINT_BURN_CONFIGS, type MintBurnContractConfig } from "../../lib/mint-burn-contracts";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { mintBurnScanFingerprint } from "../../lib/mint-burn-pipeline/scan-coverage";
import { includeActiveTrackedIds } from "../shared/exclude-frozen";
import { D1_HEAVY_STATEMENT_IDLE_RATIO, D1_RESOURCE_WINDOW_MS, isD1ResourceWindowError, runWithOverloadRetry, type OverloadRetryOptions } from "../../lib/d1-overload-retry";
import {
  mintBurnSupplyProofAcceptedSql,
  mintBurnSupplyProofExplicitAcceptedSql,
} from "../../lib/mint-burn-supply-proofs";
import { MINT_BURN_EVENT_RETENTION_SEC, MINT_BURN_HOURLY_RETENTION_SEC } from "../../lib/mint-burn-retention-config";

export { MINT_BURN_EVENT_RETENTION_SEC, MINT_BURN_HOURLY_RETENTION_SEC };

const MINT_BURN_TAPE_CURSOR_KEY = tapeProjectorCursorKey("mint_burn.large_flow");
const DEFAULT_DELETE_BATCH_LIMIT = 10_000;
const DEFAULT_EVENT_DELETE_RUN_LIMIT = 50_000;
const DEFAULT_HOURLY_DELETE_RUN_LIMIT = 25_000;
const PROOF_DELETE_BATCH_LIMIT = 1_000;
const PROOF_DELETE_RUN_LIMIT = 5_000;
const DEFAULT_REPAIR_CANDIDATE_EVENT_LIMIT = 50_000;
const DEFAULT_HOURLY_REPAIR_RUN_LIMIT = 5_000;

// Registry-owned identities only, not provider input. Use the same active,
// enabled config scope as ingestion, across both lanes.
function mintBurnConfigFrontiersSql(configs: readonly MintBurnContractConfig[]): string {
  if (configs.length === 0) {
    return "SELECT NULL AS column1, NULL AS column2, NULL AS column3 WHERE 0";
  }
  return `VALUES ${configs.map((config) =>
    `('${config.stablecoinId}', '${config.chain.chainId}', '${mintBurnConfigKey(config)}')`,
  ).join(", ")}`;
}

/**
 * Retention-eligibility predicate shared by all four retention statements
 * (repair candidates, oldest-repairable, event delete, oldest-eligible).
 * An event row may only leave `mint_burn_events` once its price is final
 * (`amount_usd` present or repair settled as recovered/irreducible), it is
 * not awaiting aggregation, and the mint-burn tape projector has consumed
 * past it and any unsuppressed Tape claim still matches the source (a corrected
 * source is kept until the claim is republished or retracted). Bind order at every consumer: cutoff first, then
 * MINT_BURN_TAPE_CURSOR_KEY. A missing cursor cache row fails closed via
 * COALESCE 0 — nothing is eligible for deletion or repair.
 */
const MINT_BURN_TAPE_ELIGIBLE_EVENT_SQL = `event.timestamp < ?
  AND (
    event.amount_usd IS NOT NULL
    OR event.price_repair_status IN ('recovered', 'irreducible')
  )
  AND COALESCE(event.price_repair_status, '') <> 'pending_aggregate'
  AND event.timestamp <= COALESCE((
    SELECT CAST(value AS INTEGER)
      FROM cache
     WHERE key = ?
  ), 0)
  AND NOT EXISTS (
    SELECT 1 FROM tape_events AS claim INDEXED BY idx_tape_source_key
     WHERE claim.source_table = 'mint_burn_events'
       AND claim.source_row_id = event.id
       AND claim.transition = 'updated'
       AND claim.suppressed_at IS NULL
       AND ${mintBurnTapeClaimSourceMismatchSql("claim", "event")}
  )`;

/**
 * Bind order: event cutoff, Tape cursor key, hourly cutoff, event limit.
 * Group the COMPLETE cutoff-straddling hour, including newer siblings. Tape
 * eligibility remains per event; repair does not require settled classification.
 * Seek each stored coin/chain's expired range; skip-scan discovery includes retired
 * identities without reading their event populations or requiring a registry.
 * Materialization keeps every sibling/proof/frontier visit in this one pass.
 * Limit eligible hours AFTER protections, ordered by their first eligible event:
 * N oldest events need at most N such hours, so protected hours cannot starve
 * newer eligible ones. Examining protected hours is still linear, not hard-capped.
 */
function mintBurnCandidateEventsSql(frontiersSql: string, pendingProtectionSql: string, repair = false): string {
  const tapeEligible = MINT_BURN_TAPE_ELIGIBLE_EVENT_SQL
    .replace("event.timestamp < ?", "event.timestamp < (SELECT cutoff FROM retention_limits)")
    .replace("key = ?", "key = (SELECT tape_key FROM retention_limits)");
  return `WITH RECURSIVE retention_limits AS MATERIALIZED (
    SELECT ? AS cutoff, ? AS tape_key, ? AS hourly_cutoff, ? AS event_limit
  ), retention_coins(stablecoin_id) AS (
    SELECT MIN(stablecoin_id) FROM mint_burn_events INDEXED BY idx_mbe2_coin
    UNION ALL
    SELECT (SELECT MIN(stablecoin_id) FROM mint_burn_events INDEXED BY idx_mbe2_coin
             WHERE stablecoin_id > retention_coins.stablecoin_id)
      FROM retention_coins WHERE stablecoin_id IS NOT NULL
  ), retention_pairs(stablecoin_id, chain_id) AS (
    SELECT stablecoin_id,
           (SELECT MIN(chain_id) FROM mint_burn_events INDEXED BY idx_mbe_coin_chain_ts
             WHERE stablecoin_id = coin.stablecoin_id)
      FROM retention_coins coin WHERE stablecoin_id IS NOT NULL
    UNION ALL
    SELECT stablecoin_id,
           (SELECT MIN(chain_id) FROM mint_burn_events INDEXED BY idx_mbe_coin_chain_ts
             WHERE stablecoin_id = previous.stablecoin_id AND chain_id > previous.chain_id)
      FROM retention_pairs previous WHERE chain_id IS NOT NULL
  ), frontiers AS MATERIALIZED (
    SELECT frontier.column1 AS stablecoin_id, frontier.column2 AS chain_id,
           MIN(COALESCE(state.last_block, -1)) AS last_block
      FROM (${frontiersSql}) frontier
      LEFT JOIN mint_burn_sync_state state ON state.config_key = frontier.column3
     GROUP BY frontier.column1, frontier.column2
  ), hour_status AS MATERIALIZED (
    SELECT event.stablecoin_id, event.chain_id,
           (event.timestamp / 3600) * 3600 AS timestamp,
           MIN(CASE WHEN ${tapeEligible} THEN event.timestamp END) AS oldest_at,
           MAX(CASE WHEN (
             (event.amount_usd IS NULL
               AND COALESCE(event.price_repair_status, '') NOT IN ('recovered', 'irreducible'))
             OR event.price_repair_status = 'pending_aggregate'
             OR event.block_number > frontiers.last_block
           ) THEN 1 ELSE 0 END) AS nonfinal
           ${repair ? "" : `, MAX(CASE WHEN event.flow_type = 'standard'
             AND NOT (event.direction = 'burn'
               AND event.burn_type = 'review_required'
               AND event.burn_review_reason = 'range-proven-false-zero-transfer'
               AND ${mintBurnSupplyProofExplicitAcceptedSql("event")})
             AND (
               NOT ${mintBurnSupplyProofAcceptedSql("event")}
               OR (event.direction = 'mint' AND event.burn_type = 'review_required')
               OR (event.direction = 'burn'
                 AND (event.burn_type IS NULL OR event.burn_type NOT IN ('effective_burn', 'bridge_burn')))
             ) THEN 1 ELSE 0 END) AS unresolved`}
      FROM retention_pairs pair
      LEFT JOIN frontiers ON frontiers.stablecoin_id = pair.stablecoin_id
                         AND frontiers.chain_id = pair.chain_id
      CROSS JOIN mint_burn_events event INDEXED BY idx_mbe_coin_chain_ts
     WHERE pair.chain_id IS NOT NULL
       AND event.stablecoin_id = pair.stablecoin_id AND event.chain_id = pair.chain_id
       AND event.timestamp < ((SELECT cutoff FROM retention_limits) / 3600 + 1) * 3600
     GROUP BY event.stablecoin_id, event.chain_id, (event.timestamp / 3600) * 3600
  ), eligible_hours AS MATERIALIZED (
    SELECT event.* FROM hour_status event
     WHERE event.oldest_at IS NOT NULL AND event.nonfinal = 0
       AND NOT EXISTS (
         SELECT 1 FROM mint_burn_dirty_hours dirty
          WHERE dirty.stablecoin_id = event.stablecoin_id AND dirty.chain_id = event.chain_id
            AND dirty.hour_ts = event.timestamp
       )${pendingProtectionSql}
       ${repair ? "" : "AND (event.timestamp < (SELECT hourly_cutoff FROM retention_limits) OR event.unresolved = 0)"}
       AND ${repair ? "NOT" : ""} EXISTS (
         SELECT 1 FROM mint_burn_hourly hourly
          WHERE hourly.stablecoin_id = event.stablecoin_id AND hourly.chain_id = event.chain_id
            AND hourly.hour_ts = event.timestamp
       )
     ORDER BY event.oldest_at ASC
     LIMIT (SELECT event_limit FROM retention_limits)
  )
  SELECT event.id, event.stablecoin_id, event.chain_id, event.timestamp
    FROM eligible_hours candidate
    CROSS JOIN mint_burn_events event INDEXED BY idx_mbe_coin_chain_ts
   WHERE event.stablecoin_id = candidate.stablecoin_id AND event.chain_id = candidate.chain_id
     AND event.timestamp >= candidate.timestamp AND event.timestamp < candidate.timestamp + 3600
     AND ${tapeEligible}
   ORDER BY event.timestamp ASC
   LIMIT (SELECT event_limit FROM retention_limits)`;
}

/**
 * Deletable hourly row: past its own retention window with no surviving source
 * event in the hour. Bind order: cutoff. Shared by the delete and the
 * oldest-eligible backlog probe.
 */
const MINT_BURN_DRAINED_HOURLY_SQL = `hourly.hour_ts < ?
  AND NOT EXISTS (
    SELECT 1
      FROM mint_burn_events event
     WHERE event.stablecoin_id = hourly.stablecoin_id
       AND event.chain_id = hourly.chain_id
       AND event.timestamp >= hourly.hour_ts
       AND event.timestamp < hourly.hour_ts + 3600
  )`;

/**
 * Writer receipt with no remaining hourly, raw or debt sibling: deleting a
 * hourly row re-inserts its receipt through trigger, so these accrue forever
 * otherwise. A later sibling write recreates an unverified receipt. Bind: cutoff.
 */
const MINT_BURN_ORPHAN_EPOCH_HOUR_SQL = `epoch.hour_ts < ?
  AND NOT EXISTS (
    SELECT 1 FROM mint_burn_hourly hourly
     WHERE hourly.stablecoin_id = epoch.stablecoin_id AND hourly.chain_id = epoch.chain_id
       AND hourly.hour_ts = epoch.hour_ts
  )
  AND NOT EXISTS (
    SELECT 1 FROM mint_burn_dirty_hours dirty
     WHERE dirty.stablecoin_id = epoch.stablecoin_id AND dirty.chain_id = epoch.chain_id
       AND dirty.hour_ts = epoch.hour_ts
  )
  AND NOT EXISTS (
    SELECT 1 FROM mint_burn_events event
     WHERE event.stablecoin_id = epoch.stablecoin_id AND event.chain_id = epoch.chain_id
       AND event.timestamp >= epoch.hour_ts AND event.timestamp < epoch.hour_ts + 3600
  )`;

export interface MintBurnRetentionFamilyResult {
  cutoff: number;
  deletedRows: number;
  oldestRemainingAt: number | null;
  oldestEligibleAt: number | null;
  cappedAtLimit: boolean;
  durationMs: number;
  error: string | null;
}

export interface MintBurnRetentionResult {
  aggregationRepair: MintBurnAggregationRepairResult;
  eventRows: MintBurnRetentionFamilyResult;
  hourlyRows: MintBurnRetentionFamilyResult;
  proofRows: MintBurnRetentionFamilyResult;
  epochHourRows: MintBurnRetentionFamilyResult;
  frontierProtection: MintBurnFrontierProtectionResult;
  durationMs: number;
  error: string | null;
}

export interface MintBurnAggregationRepairResult {
  cutoff: number;
  repairedRows: number;
  oldestRepairableAt: number | null;
  cappedAtLimit: boolean;
  durationMs: number;
  error: string | null;
}

export interface MintBurnFrontierProtectionResult {
  configs: Array<{
    configKey: string;
    stablecoinId: string;
    chainId: string;
    lastBlock: number | null;
    highestProtectedBlock: number;
    lagBlocks: number | null;
    oldestProtectedHour: number;
    oldestProtectedAgeSeconds: number;
  }> | null;
  error: string | null;
}

/**
 * Production supplies its all-lane enabled registry scope. Tests can also
 * override scale limits to exercise bounded repair and deletion loops.
 */
interface MintBurnRetentionOptions {
  /** The run's deadline: a statement refused by a spent D1 resource window waits it out only before then. */
  deadlineMs?: number;
  enabledConfigs?: readonly MintBurnContractConfig[];
  pendingAdmissionKeys?: ReadonlySet<string>;
  repairCandidateEventLimit?: number;
  repairRunLimit?: number;
  eventBatchLimit?: number;
  eventRunLimit?: number;
  hourlyBatchLimit?: number;
  hourlyRunLimit?: number;
  proofBatchLimit?: number;
  proofRunLimit?: number;
}

async function repairMissingHourlyRows(
  db: D1Database,
  nowSec: number,
  frontiersSql: string,
  pendingProtectionSql: string,
  candidateEventLimit: number,
  runLimit: number,
  signal: AbortSignal | undefined,
  retry: OverloadRetryOptions,
): Promise<MintBurnAggregationRepairResult> {
  const cutoff = nowSec - MINT_BURN_EVENT_RETENTION_SEC;
  const family = await runCappedPruneFamily({
    db,
    signal,
    retry,
    statements: {
      repair: {
        sql: `/* pharos:mint-burn:aggregation-evidence-repair */
           WITH oldest_candidates AS MATERIALIZED (
             SELECT stablecoin_id, chain_id, (timestamp / 3600) * 3600 AS hour_ts, timestamp FROM (
               ${mintBurnCandidateEventsSql(frontiersSql, pendingProtectionSql, true)}
             )
           ), candidate_hours AS MATERIALIZED (
             SELECT stablecoin_id, chain_id, hour_ts, MIN(timestamp) AS oldest_at
               FROM oldest_candidates
              GROUP BY stablecoin_id, chain_id, hour_ts
              ORDER BY oldest_at ASC
              LIMIT ?
           )
           INSERT OR IGNORE INTO mint_burn_hourly
             (stablecoin_id, chain_id, hour_ts, ${MINT_BURN_HOURLY_BUCKET_COLUMNS_SQL})
           SELECT
             event.stablecoin_id,
             event.chain_id,
             candidate.hour_ts,
             ${mintBurnHourlyBucketAggregatesSql("event.")}
             FROM candidate_hours candidate
             JOIN mint_burn_events event
               ON event.stablecoin_id = candidate.stablecoin_id
              AND event.chain_id = candidate.chain_id
              AND event.timestamp >= candidate.hour_ts
              AND event.timestamp < candidate.hour_ts + 3600
            GROUP BY event.stablecoin_id, event.chain_id, candidate.hour_ts`,
        bindsForLimit: (limit) => [cutoff, MINT_BURN_TAPE_CURSOR_KEY, nowSec - MINT_BURN_HOURLY_RETENTION_SEC, candidateEventLimit, limit],
        batchLimit: runLimit,
        runLimit,
      },
    },
    probes: {
      oldestRepairable: {
        sql: `/* pharos:mint-burn:aggregation-evidence-oldest-repairable */
           SELECT timestamp AS oldest_repairable_at FROM (
             ${mintBurnCandidateEventsSql(frontiersSql, pendingProtectionSql, true)}
           )`,
        binds: [cutoff, MINT_BURN_TAPE_CURSOR_KEY, nowSec - MINT_BURN_HOURLY_RETENTION_SEC, 1],
      },
    },
  });
  const oldestRepairableAt = family.probes.oldestRepairable.oldest_repairable_at ?? null;
  return {
    cutoff,
    repairedRows: family.changedRows,
    oldestRepairableAt,
    // A remaining repairable event means this run stopped at its own budget.
    cappedAtLimit: oldestRepairableAt !== null,
    durationMs: family.durationMs,
    error: family.error,
  };
}

async function pruneEventRows(
  db: D1Database,
  nowSec: number,
  frontiersSql: string,
  pendingProtectionSql: string,
  batchLimit: number,
  runLimit: number,
  signal: AbortSignal | undefined,
  retry: OverloadRetryOptions,
): Promise<MintBurnRetentionFamilyResult> {
  const cutoff = nowSec - MINT_BURN_EVENT_RETENTION_SEC;
  const family = await runCappedPruneFamily({
    db,
    signal,
    retry,
    statements: {
      events: {
        sql: `/* pharos:mint-burn:event-retention-delete */
       DELETE FROM mint_burn_events
        WHERE id IN (
          SELECT id FROM (
            ${mintBurnCandidateEventsSql(frontiersSql, pendingProtectionSql)}
          )
        )`,
        bindsForLimit: (limit) => [cutoff, MINT_BURN_TAPE_CURSOR_KEY, nowSec - MINT_BURN_HOURLY_RETENTION_SEC, limit],
        batchLimit,
        runLimit,
      },
    },
    probes: {
      oldestRemaining: { sql: "SELECT MIN(timestamp) AS oldest_remaining_at FROM mint_burn_events" },
      oldestEligible: {
        sql: `/* pharos:mint-burn:event-retention-oldest-eligible */
           SELECT timestamp AS oldest_eligible_at FROM (
             ${mintBurnCandidateEventsSql(frontiersSql, pendingProtectionSql)}
           )`,
        binds: [cutoff, MINT_BURN_TAPE_CURSOR_KEY, nowSec - MINT_BURN_HOURLY_RETENTION_SEC, 1],
      },
    },
  });
  return {
    cutoff,
    deletedRows: family.changedRows,
    oldestRemainingAt: family.probes.oldestRemaining.oldest_remaining_at ?? null,
    oldestEligibleAt: family.probes.oldestEligible.oldest_eligible_at ?? null,
    cappedAtLimit: family.cappedAtLimit,
    durationMs: family.durationMs,
    error: family.error,
  };
}

async function pruneHourlyRows(
  db: D1Database,
  nowSec: number,
  batchLimit: number,
  runLimit: number,
  signal: AbortSignal | undefined,
  retry: OverloadRetryOptions,
): Promise<MintBurnRetentionFamilyResult> {
  const cutoff = nowSec - MINT_BURN_HOURLY_RETENTION_SEC;
  const family = await runCappedPruneFamily({
    db,
    signal,
    retry,
    statements: {
      hourly: {
        sql: `/* pharos:mint-burn:hourly-retention-delete */
       DELETE FROM mint_burn_hourly
        WHERE rowid IN (
          SELECT hourly.rowid
            FROM mint_burn_hourly hourly
           WHERE ${MINT_BURN_DRAINED_HOURLY_SQL}
           ORDER BY hourly.hour_ts ASC
           LIMIT ?
        )`,
        bindsForLimit: (limit) => [cutoff, limit],
        batchLimit,
        runLimit,
      },
    },
    probes: {
      oldestRemaining: { sql: "SELECT MIN(hour_ts) AS oldest_remaining_at FROM mint_burn_hourly" },
      oldestEligible: {
        sql: `SELECT hourly.hour_ts AS oldest_eligible_at
             FROM mint_burn_hourly hourly
            WHERE ${MINT_BURN_DRAINED_HOURLY_SQL}
            ORDER BY hourly.hour_ts ASC
            LIMIT 1`,
        binds: [cutoff],
      },
    },
  });
  return {
    cutoff,
    deletedRows: family.changedRows,
    oldestRemainingAt: family.probes.oldestRemaining.oldest_remaining_at ?? null,
    oldestEligibleAt: family.probes.oldestEligible.oldest_eligible_at ?? null,
    cappedAtLimit: family.cappedAtLimit,
    durationMs: family.durationMs,
    error: family.error,
  };
}

/** Raw references own proof lifetime; pruned financial hours depend on scan coverage. */
async function pruneProofRows(db: D1Database, nowSec: number, signal: AbortSignal | undefined,
  batchLimit: number, runLimit: number, retry: OverloadRetryOptions): Promise<MintBurnRetentionFamilyResult> {
  const cutoff = nowSec - MINT_BURN_EVENT_RETENTION_SEC;
  const rangeEnd = `COALESCE(json_extract(CASE WHEN json_valid(proof.evidence_json)
    THEN proof.evidence_json ELSE '{}' END, '$.closingTimestamp'), proof.checked_at)`;
  const eligible = `${rangeEnd} < ? AND NOT EXISTS (
    SELECT 1 FROM mint_burn_events event WHERE event.supply_proof_id = proof.proof_id)`;
  const family = await runCappedPruneFamily({
    db, signal, retry,
    statements: { proofs: {
      sql: `/* pharos:mint-burn:proof-retention-delete */ DELETE FROM mint_burn_supply_proofs WHERE proof_id IN (
        SELECT proof.proof_id FROM mint_burn_supply_proofs proof WHERE ${eligible}
        ORDER BY proof.checked_at, proof.proof_id LIMIT ?)`,
      bindsForLimit: (limit) => [cutoff, limit], batchLimit, runLimit,
    } },
    probes: {
      oldestRemaining: { sql: `SELECT MIN(${rangeEnd}) AS oldest_remaining_at FROM mint_burn_supply_proofs proof` },
      oldestEligible: { sql: `SELECT MIN(${rangeEnd}) AS oldest_eligible_at FROM mint_burn_supply_proofs proof WHERE ${eligible}`, binds: [cutoff] },
    },
  });
  return { cutoff, deletedRows: family.changedRows,
    oldestRemainingAt: family.probes.oldestRemaining.oldest_remaining_at ?? null,
    oldestEligibleAt: family.probes.oldestEligible.oldest_eligible_at ?? null,
    cappedAtLimit: family.cappedAtLimit, durationMs: family.durationMs, error: family.error };
}

/** WITHOUT ROWID table: the composite primary key identifies each batch row. */
async function pruneEpochHourRows(db: D1Database, nowSec: number, signal: AbortSignal | undefined,
  batchLimit: number, runLimit: number, retry: OverloadRetryOptions): Promise<MintBurnRetentionFamilyResult> {
  const cutoff = nowSec - MINT_BURN_HOURLY_RETENTION_SEC;
  const family = await runCappedPruneFamily({
    db, signal, retry,
    statements: { epochHours: {
      sql: `/* pharos:mint-burn:epoch-hour-retention-delete */ DELETE FROM mint_burn_writer_epoch_hours
        WHERE (stablecoin_id, chain_id, hour_ts) IN (
          SELECT epoch.stablecoin_id, epoch.chain_id, epoch.hour_ts FROM mint_burn_writer_epoch_hours epoch
           WHERE ${MINT_BURN_ORPHAN_EPOCH_HOUR_SQL} ORDER BY epoch.hour_ts ASC LIMIT ?)`,
      bindsForLimit: (limit) => [cutoff, limit], batchLimit, runLimit,
    } },
    probes: {
      oldestRemaining: { sql: "SELECT MIN(hour_ts) AS oldest_remaining_at FROM mint_burn_writer_epoch_hours" },
      oldestEligible: {
        sql: `SELECT MIN(epoch.hour_ts) AS oldest_eligible_at FROM mint_burn_writer_epoch_hours epoch
          WHERE ${MINT_BURN_ORPHAN_EPOCH_HOUR_SQL}`,
        binds: [cutoff],
      },
    },
  });
  return { cutoff, deletedRows: family.changedRows,
    oldestRemainingAt: family.probes.oldestRemaining.oldest_remaining_at ?? null,
    oldestEligibleAt: family.probes.oldestEligible.oldest_eligible_at ?? null,
    cappedAtLimit: family.cappedAtLimit, durationMs: family.durationMs, error: family.error };
}

async function loadFrontierProtection(
  db: D1Database,
  nowSec: number,
  frontiersSql: string,
  signal: AbortSignal | undefined,
  retry: OverloadRetryOptions,
): Promise<MintBurnFrontierProtectionResult> {
  const cutoff = nowSec - MINT_BURN_EVENT_RETENTION_SEC;
  try {
    throwIfAborted(signal);
    const result = await runWithOverloadRetry(
      () => db.prepare(`/* pharos:mint-burn:retention-frontier-protection */
        SELECT frontier.column3 AS configKey,
               frontier.column1 AS stablecoinId,
               frontier.column2 AS chainId,
               state.last_block AS lastBlock,
               MAX(sibling.block_number) AS highestProtectedBlock,
               MAX(sibling.block_number) - state.last_block AS lagBlocks,
               MIN((sibling.timestamp / 3600) * 3600) AS oldestProtectedHour,
               ? - MIN((sibling.timestamp / 3600) * 3600) AS oldestProtectedAgeSeconds
          FROM (${frontiersSql}) frontier
          LEFT JOIN mint_burn_sync_state state ON state.config_key = frontier.column3
          JOIN mint_burn_events sibling
            ON sibling.stablecoin_id = frontier.column1
           AND sibling.chain_id = frontier.column2
           AND sibling.block_number > COALESCE(state.last_block, -1)
         WHERE sibling.timestamp < ?
           AND EXISTS (
             SELECT 1 FROM mint_burn_events event
              WHERE event.stablecoin_id = sibling.stablecoin_id
                AND event.chain_id = sibling.chain_id
                AND event.timestamp >= (sibling.timestamp / 3600) * 3600
                AND event.timestamp < ((sibling.timestamp / 3600) * 3600) + 3600
                AND event.timestamp < ?
           )
         GROUP BY frontier.column3, frontier.column1, frontier.column2, state.last_block
         ORDER BY frontier.column3`)
        .bind(nowSec, (Math.floor(cutoff / 3600) + 1) * 3600, cutoff)
        .all<NonNullable<MintBurnFrontierProtectionResult["configs"]>[number]>(),
      3,
      signal,
      retry,
    );
    return { configs: result.results, error: null };
  } catch (caught) {
    rethrowIfAborted(caught, signal);
    return { configs: null, error: toErrorMessage(caught).slice(0, 500) };
  }
}

/** @internal Exported for focused retention tests. */
export async function pruneMintBurnRetention(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
  options: MintBurnRetentionOptions = {},
): Promise<MintBurnRetentionResult> {
  throwIfAborted(signal);
  const startedAtMs = Date.now();
  let retryWaitMs = 0;
  const retry: OverloadRetryOptions = {
    waitOutResourceWindow: true, deadlineMs: options.deadlineMs, onRetryWait: (delayMs) => { retryWaitMs += delayMs; },
  };
  const repairCandidateEventLimit = options.repairCandidateEventLimit ?? DEFAULT_REPAIR_CANDIDATE_EVENT_LIMIT;
  const repairRunLimit = options.repairRunLimit ?? DEFAULT_HOURLY_REPAIR_RUN_LIMIT;
  const eventBatchLimit = options.eventBatchLimit ?? DEFAULT_DELETE_BATCH_LIMIT;
  const eventRunLimit = options.eventRunLimit ?? DEFAULT_EVENT_DELETE_RUN_LIMIT;
  const hourlyBatchLimit = options.hourlyBatchLimit ?? DEFAULT_DELETE_BATCH_LIMIT;
  const hourlyRunLimit = options.hourlyRunLimit ?? DEFAULT_HOURLY_DELETE_RUN_LIMIT;
  const enabledConfigs = includeActiveTrackedIds(
    (options.enabledConfigs ?? MINT_BURN_CONFIGS).filter((config) => config.enabled !== false),
    (config) => config.stablecoinId,
  );
  const frontiersSql = mintBurnConfigFrontiersSql(enabledConfigs);
  const pendingConfigs = [...new Map([...MINT_BURN_CONFIGS, ...(options.enabledConfigs ?? [])]
    .filter((config) => options.pendingAdmissionKeys?.has(mintBurnConfigKey(config)))
    .map((config) => [mintBurnConfigKey(config), config])).values()];
  // Pending cursors can commit mid-hour; only proven closed hours may lose raw siblings.
  const pendingProtectionSql = pendingConfigs.length > 0 ? `
  AND NOT EXISTS (
    SELECT 1 FROM (VALUES ${pendingConfigs.map((config) =>
      `('${config.stablecoinId}', '${config.chain.chainId}', '${mintBurnConfigKey(config)}', '${mintBurnScanFingerprint(config)}')`,
    ).join(", ")}) pending
     WHERE pending.column1 = event.stablecoin_id AND pending.column2 = event.chain_id
       AND NOT EXISTS (
         SELECT 1 FROM mint_burn_sync_state state
         JOIN mint_burn_scan_coverage proof
           ON proof.config_key = state.config_key AND proof.to_block = state.last_block
          AND proof.config_fingerprint = pending.column4 AND proof.chain_id = pending.column2
         WHERE pending.column3 = state.config_key
           AND proof.finality_tag = 'finalized' AND proof.finalized_block >= proof.to_block
           AND proof.accepted_at >= proof.to_timestamp
           AND proof.from_timestamp <= (event.timestamp / 3600) * 3600
           AND event.timestamp < (proof.to_timestamp / 3600) * 3600
       )
  )` : "";

  // Reuse the shared D1 idle-window convention between independent families. Time a family spent backing off
  // was already idle, and an idle wait never outlasts the run's deadline.
  const pace = async (family: { durationMs: number; error: string | null }) => {
    const idleMs = isD1ResourceWindowError(family.error) ? D1_RESOURCE_WINDOW_MS
      : (family.durationMs - retryWaitMs) * D1_HEAVY_STATEMENT_IDLE_RATIO;
    retryWaitMs = 0;
    await sleepWithSignal(Math.max(0, Math.min(idleMs, (options.deadlineMs ?? Infinity) - Date.now())), signal);
  };
  const aggregationRepair = await repairMissingHourlyRows(
    db,
    nowSec,
    frontiersSql,
    pendingProtectionSql,
    repairCandidateEventLimit,
    repairRunLimit,
    signal,
    retry,
  );
  throwIfAborted(signal);
  await pace(aggregationRepair);
  const eventRows = await pruneEventRows(
    db,
    nowSec,
    frontiersSql,
    pendingProtectionSql,
    Math.min(eventBatchLimit, eventRunLimit),
    eventRunLimit,
    signal,
    retry,
  );
  throwIfAborted(signal);
  await pace(eventRows);
  const hourlyRows = await pruneHourlyRows(
    db,
    nowSec,
    Math.min(hourlyBatchLimit, hourlyRunLimit),
    hourlyRunLimit,
    signal,
    retry,
  );
  throwIfAborted(signal);
  await pace(hourlyRows);
  const proofRunLimit = options.proofRunLimit ?? PROOF_DELETE_RUN_LIMIT;
  const proofRows = await pruneProofRows(db, nowSec, signal,
    Math.min(options.proofBatchLimit ?? PROOF_DELETE_BATCH_LIMIT, proofRunLimit), proofRunLimit, retry);
  throwIfAborted(signal);
  await pace(proofRows);
  // Runs after the hourly drain so this pass also clears the receipts its deletes re-inserted.
  const epochHourRows = await pruneEpochHourRows(db, nowSec, signal,
    Math.min(hourlyBatchLimit, hourlyRunLimit), hourlyRunLimit, retry);
  throwIfAborted(signal);
  await pace(epochHourRows);
  const frontierProtection = await loadFrontierProtection(db, nowSec, frontiersSql, signal, retry);

  const errors = [
    aggregationRepair.error ? `aggregationRepair: ${aggregationRepair.error}` : null,
    eventRows.error ? `eventRows: ${eventRows.error}` : null,
    hourlyRows.error ? `hourlyRows: ${hourlyRows.error}` : null,
    proofRows.error ? `proofRows: ${proofRows.error}` : null,
    epochHourRows.error ? `epochHourRows: ${epochHourRows.error}` : null,
    frontierProtection.error ? `frontierProtection: ${frontierProtection.error}` : null,
  ].filter((error): error is string => error !== null);

  return {
    aggregationRepair,
    eventRows,
    hourlyRows,
    proofRows,
    epochHourRows,
    frontierProtection,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    error: errors.length > 0 ? errors.join("; ").slice(0, 500) : null,
  };
}
