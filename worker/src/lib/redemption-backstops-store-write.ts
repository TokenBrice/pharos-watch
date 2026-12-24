import {
  RedemptionBackstopDetailsSchema,
  RedemptionBackstopSnapshotEntrySchema,
  type RedemptionBackstopSnapshotEntry,
} from "@shared/types/redemption";
import { RedemptionReserveRunMetadataSchema } from "@shared/types/reserve-input";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixMillisecondsToUtcDay } from "@shared/lib/time-buckets";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { chunkArray, executeAtomicBatch } from "./db";
import { publishFencedAtomicBatch } from "./fenced-atomic-publish";
import { toErrorMessage } from "@shared/lib/error-utils";
import { mentoFpmmIds, withholdMentoMarketPhase } from "./redemption-backstop-capacity/mento-phase";

interface WriteBudget {
  signal?: AbortSignal;
  deadlineMs?: number;
}

export type RedemptionBackstopSnapshotRecord = RedemptionBackstopSnapshotEntry;

export interface RedemptionBackstopRunRetentionResult {
  cutoff: number;
  runRowsDeletedCount: number;
  runsDeletedCount: number;
  historyCutoff: number;
  historyRowsDeletedCount: number;
  truncated: boolean;
  warnings: string[];
}

const REDEMPTION_BACKSTOP_RUN_RETENTION_SEC = 14 * DAY_SECONDS;
const REDEMPTION_BACKSTOP_RUN_RETENTION_BATCH_SIZE = 100;
const REDEMPTION_BACKSTOP_ORPHAN_ROW_BATCH_SIZE = 500;
/** Daily history has no current reader; retained 90 days for future track-record use (owner ruling 2026-07-22). */
const REDEMPTION_BACKSTOP_HISTORY_RETENTION_SEC = 90 * DAY_SECONDS;
const REDEMPTION_BACKSTOP_HISTORY_RETENTION_BATCH_SIZE = 500;
const REDEMPTION_BACKSTOP_RETENTION_MAX_BATCHES = 12;

export const SNAPSHOT_ROW_COLUMNS = [
  "stablecoin_id",
  "score",
  "dex_liquidity_score",
  "access_score",
  "settlement_score",
  "execution_certainty_score",
  "capacity_score",
  "output_asset_quality_score",
  "cost_score",
  "route_family",
  "access_model",
  "settlement_model",
  "execution_model",
  "output_asset_type",
  "provider",
  "source_mode",
  "immediate_capacity_usd",
  "immediate_capacity_ratio",
  "fee_bps",
  "queue_enabled",
  "updated_at",
  "methodology_version",
  "details_json",
] as const;

const SNAPSHOT_ROW_UPDATE_COLUMNS = SNAPSHOT_ROW_COLUMNS.filter((column) => column !== "stablecoin_id");
const SNAPSHOT_RUN_ROW_COLUMNS = ["snapshot_run_id", ...SNAPSHOT_ROW_COLUMNS];
const SNAPSHOT_RUN_ROW_INSERT_COLUMNS = SNAPSHOT_RUN_ROW_COLUMNS.map((column) => `         ${column}`).join(",\n");
const SNAPSHOT_RUN_ROW_PLACEHOLDERS = SNAPSHOT_RUN_ROW_COLUMNS.map(() => "?").join(", ");
const SNAPSHOT_RUN_ROW_UPDATE_ASSIGNMENTS = SNAPSHOT_ROW_UPDATE_COLUMNS
  .map((column) => `         ${column} = excluded.${column}`)
  .join(",\n");
const SNAPSHOT_RUN_ROW_UPSERT_SQL = `INSERT INTO redemption_backstop_run_rows (
${SNAPSHOT_RUN_ROW_INSERT_COLUMNS}
       ) VALUES (${SNAPSHOT_RUN_ROW_PLACEHOLDERS})
       ON CONFLICT(snapshot_run_id, stablecoin_id) DO UPDATE SET
${SNAPSHOT_RUN_ROW_UPDATE_ASSIGNMENTS}`;


function parseSnapshotDetails(record: RedemptionBackstopSnapshotRecord, mentoPhaseEntry?: RedemptionBackstopSnapshotEntry) {
  return RedemptionBackstopDetailsSchema.parse({
    ...(record.reserveInput ? { reserveInput: record.reserveInput } : {}),
    resolutionState: record.resolutionState,
    ...(record.outputDependencyResolution ? { outputDependencyResolution: record.outputDependencyResolution } : {}),
    capacityConfidence: record.capacityConfidence,
    ...(record.capacityRejectionReason ? { capacityRejectionReason: record.capacityRejectionReason } : {}),
    ...(record.capacityBasis ? { capacityBasis: record.capacityBasis } : {}),
    capacitySemantics: record.capacitySemantics,
    ...(record.capacityProfile ? { capacityProfile: record.capacityProfile } : {}),
    ...(record.executionRouteFailures ? { executionRouteFailures: record.executionRouteFailures } : {}),
    ...(record.exitRouteObservationCoverage ? { exitRouteObservationCoverage: record.exitRouteObservationCoverage } : {}),
    feeConfidence: record.feeConfidence,
    feeModelKind: record.feeModelKind,
    modelConfidence: record.modelConfidence,
    ...(record.confidenceDetails ? { confidenceDetails: record.confidenceDetails } : {}),
    routeStatus: record.routeStatus,
    routeStatusSource: record.routeStatusSource,
    ...(record.routeStatusReason ? { routeStatusReason: record.routeStatusReason } : {}),
    ...(record.routeStatusReviewedAt ? { routeStatusReviewedAt: record.routeStatusReviewedAt } : {}),
    holderEligibility: record.holderEligibility,
    routeFamily: record.routeFamily,
    provider: record.provider,
    sourceMode: record.sourceMode,
    immediateCapacityUsd: record.immediateCapacityUsd,
    immediateCapacityRatio: record.immediateCapacityRatio,
    ...(record.eventualRedeemabilityScore != null
      ? { eventualRedeemabilityScore: record.eventualRedeemabilityScore }
      : {}),
    ...(record.capacityKind ? { capacityKind: record.capacityKind } : {}),
    ...(record.freshnessKind ? { freshnessKind: record.freshnessKind } : {}),
    ...(record.sourceTimestamp != null ? { sourceTimestamp: record.sourceTimestamp } : {}),
    ...(record.sourceUrls ? { sourceUrls: record.sourceUrls } : {}),
    ...(record.settlementDelaySec != null ? { settlementDelaySec: record.settlementDelaySec } : {}),
    ...(record.queueDepthUsd != null ? { queueDepthUsd: record.queueDepthUsd } : {}),
    ...(record.dailyLimitUsd != null ? { dailyLimitUsd: record.dailyLimitUsd } : {}),
    ...(record.minRedeemUsd != null ? { minRedeemUsd: record.minRedeemUsd } : {}),
    ...(record.liveHolderEligibility ? { liveHolderEligibility: record.liveHolderEligibility } : {}),
    feeBps: record.feeBps,
    ...(record.costScenarioScores ? { costScenarioScores: record.costScenarioScores } : {}),
    ...(record.routeExitCorrelation ? { routeExitCorrelation: record.routeExitCorrelation } : {}),
    ...(record.docs ? { docs: record.docs } : {}),
    ...(record.notes ? { notes: record.notes } : {}),
    ...(record.capsApplied ? { capsApplied: record.capsApplied } : {}),
    ...(record.feeDescription ? { feeDescription: record.feeDescription } : {}),
    ...(mentoPhaseEntry ? { mentoPhaseEntry } : {}),
  });
}

/** Admit both the public row and its deliberately selected persisted details. */
export function validateRedemptionBackstopSnapshot(record: RedemptionBackstopSnapshotRecord): void {
  RedemptionBackstopSnapshotEntrySchema.parse(record);
  parseSnapshotDetails(record);
}

function buildSnapshotRowValues(record: RedemptionBackstopSnapshotRecord): unknown[] {
  const validated = RedemptionBackstopSnapshotEntrySchema.parse(record);
  // Rollback readers see only the unavailable projection. The dated entry stays in this immutable run row.
  const measuredPause = record.routeStatus === "paused" && record.immediateCapacityUsd === 0;
  const poolBehindPayoutWarning = record.routeStatusSource === "market-implied" && record.mentoPoolStatus != null;
  const mentoPhaseEntry = mentoFpmmIds.has(record.stablecoinId) &&
    ((record.resolutionState === "resolved" && record.routeStatus === "open") || measuredPause || poolBehindPayoutWarning)
    ? validated : undefined;
  if (mentoPhaseEntry) record = withholdMentoMarketPhase(mentoPhaseEntry);
  return [
    record.stablecoinId,
    record.score,
    record.dexLiquidityScore,
    record.accessScore,
    record.settlementScore,
    record.executionCertaintyScore,
    record.capacityScore,
    record.outputAssetQualityScore,
    record.costScore,
    record.routeFamily,
    record.accessModel,
    record.settlementModel,
    record.executionModel,
    record.outputAssetType,
    record.provider,
    record.sourceMode,
    record.immediateCapacityUsd,
    record.immediateCapacityRatio,
    record.feeBps,
    record.queueEnabled ? 1 : 0,
    record.updatedAt,
    record.methodologyVersion,
    // Only serialize the final projection. History copies these exact run-row bytes.
    JSON.stringify(parseSnapshotDetails(record, mentoPhaseEntry)),
  ];
}

function buildRunRowUpsert(
  db: D1Database,
  record: RedemptionBackstopSnapshotRecord,
  runId: string,
): D1PreparedStatement {
  return db
    .prepare(SNAPSHOT_RUN_ROW_UPSERT_SQL)
    .bind(runId, ...buildSnapshotRowValues(record));
}

function buildHistoryUpsert(
  db: D1Database,
  snapshotDate: number,
  runId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO redemption_backstop_history (
         stablecoin_id,
         snapshot_date,
         score,
         dex_liquidity_score,
         updated_at,
         methodology_version,
         details_json,
         snapshot_run_id
       ) SELECT stablecoin_id, ?, score, dex_liquidity_score, updated_at,
                methodology_version, details_json, snapshot_run_id
           FROM redemption_backstop_run_rows
          WHERE snapshot_run_id = ?
            AND EXISTS (
              SELECT 1 FROM redemption_backstop_runs
               WHERE run_id = ? AND status = 'running'
            )`,
    )
    .bind(snapshotDate, runId, runId);
}

function createRedemptionBackstopRunId(): string {
  return `redemption:${crypto.randomUUID()}`;
}

function buildRunStartInsert(
  db: D1Database,
  args: {
    runId: string;
    startedAt: number;
    expectedCount: number;
    methodologyVersion: string;
    metadata?: Record<string, unknown>;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO redemption_backstop_runs (
         run_id,
         started_at,
         completed_at,
         status,
         expected_count,
         written_count,
         methodology_version,
         min_updated_at,
         max_updated_at,
         metadata_json
       ) VALUES (?, ?, NULL, 'running', ?, 0, ?, NULL, NULL, ?)`,
    )
    .bind(
      args.runId,
      args.startedAt,
      args.expectedCount,
      args.methodologyVersion,
      args.metadata ? JSON.stringify(args.metadata) : null,
    );
}

function buildRunCompleteUpdate(
  db: D1Database,
  args: {
    runId: string;
    completedAt: number;
    writtenCount: number;
    minUpdatedAt: number | null;
    maxUpdatedAt: number | null;
    metadata?: Record<string, unknown>;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE redemption_backstop_runs
          SET completed_at = ?,
              status = 'completed',
              written_count = ?,
              min_updated_at = ?,
              max_updated_at = ?,
              metadata_json = COALESCE(?, metadata_json)
        WHERE run_id = ?
          AND status = 'running'
          AND expected_count = ?`,
    )
    .bind(
      args.completedAt,
      args.writtenCount,
      args.minUpdatedAt,
      args.maxUpdatedAt,
      args.metadata ? JSON.stringify(args.metadata) : null,
      args.runId,
      args.writtenCount,
    );
}

async function updateRedemptionBackstopRunMetadata(
  db: D1Database,
  runId: string,
  metadata: Record<string, unknown>,
  budget: WriteBudget,
): Promise<void> {
  await runWithOverloadRetry(() =>
    db
      .prepare(
        `UPDATE redemption_backstop_runs
            SET metadata_json = ?
          WHERE run_id = ?`,
      )
      .bind(JSON.stringify(metadata), runId)
      .run(), 3, budget.signal, budget,
  );
}

function buildRunFailedUpdate(
  db: D1Database,
  args: {
    runId: string;
    completedAt: number;
    writtenCount: number;
    metadata: Record<string, unknown>;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE redemption_backstop_runs
          SET completed_at = ?,
              status = 'failed',
              written_count = ?,
              metadata_json = ?
        WHERE run_id = ?
          AND status = 'running'`,
    )
    .bind(args.completedAt, args.writtenCount, JSON.stringify(args.metadata), args.runId);
}

function resolveRunBounds(records: RedemptionBackstopSnapshotRecord[]): {
  minUpdatedAt: number | null;
  maxUpdatedAt: number | null;
} {
  if (records.length === 0) return { minUpdatedAt: null, maxUpdatedAt: null };
  let minUpdatedAt = records[0].updatedAt;
  let maxUpdatedAt = records[0].updatedAt;
  for (const record of records) {
    minUpdatedAt = Math.min(minUpdatedAt, record.updatedAt);
    maxUpdatedAt = Math.max(maxUpdatedAt, record.updatedAt);
  }
  return { minUpdatedAt, maxUpdatedAt };
}

function buildWriteMetadata(
  baseMetadata: Record<string, unknown> | undefined,
  facts: {
    runId: string;
    attemptedCount: number;
    expectedCount: number;
    runRowsWrittenCount: number;
    historyWrittenCount: number;
    retentionCutoff?: number | null;
    retentionRunRowsDeletedCount?: number;
    retentionRunsDeletedCount?: number;
    retentionTruncated?: boolean;
    warnings?: string[];
    writeStatus?: string;
    writePhase?: string;
    failure?: Record<string, unknown>;
  },
): Record<string, unknown> {
  return {
    ...(baseMetadata ?? {}),
    snapshotRunId: facts.runId,
    attemptedCount: facts.attemptedCount,
    expectedCount: facts.expectedCount,
    runRowsWrittenCount: facts.runRowsWrittenCount,
    historyWrittenCount: facts.historyWrittenCount,
    failedWriteCount: Math.max(0, facts.attemptedCount - facts.runRowsWrittenCount),
    ...(facts.retentionCutoff != null ? { retentionCutoff: facts.retentionCutoff } : {}),
    ...(facts.retentionRunRowsDeletedCount != null
      ? { retentionRunRowsDeletedCount: facts.retentionRunRowsDeletedCount }
      : {}),
    ...(facts.retentionRunsDeletedCount != null ? { retentionRunsDeletedCount: facts.retentionRunsDeletedCount } : {}),
    ...(facts.retentionTruncated != null ? { retentionTruncated: facts.retentionTruncated } : {}),
    ...(facts.writeStatus ? { writeStatus: facts.writeStatus } : {}),
    ...(facts.writePhase ? { writePhase: facts.writePhase } : {}),
    ...(facts.warnings && facts.warnings.length > 0 ? { writeWarnings: facts.warnings } : {}),
    ...(facts.failure ? { failure: facts.failure } : {}),
  };
}

function prunableRedemptionBackstopRunsSubquery(): string {
  return `SELECT run_id
            FROM redemption_backstop_runs
           WHERE COALESCE(completed_at, started_at) < ?
             AND run_id <> ?
             AND run_id NOT IN (
               SELECT run_id
                 FROM redemption_backstop_runs
                WHERE status = 'completed'
                ORDER BY completed_at DESC, started_at DESC, run_id DESC
                LIMIT 1
             )
           ORDER BY COALESCE(completed_at, started_at) ASC, run_id ASC
           LIMIT ?`;
}

/** Find orphan ids via covering-index DISTINCT, then seek just the bounded
 * rowids. The composite primary key also covers both reads if the redundant
 * run-id index is dropped. An empty pass never probes a manifest per row. */
async function deleteOrphanRedemptionBackstopRunRowsBatch(
  db: D1Database,
  args: { batchSize: number } & WriteBudget,
): Promise<number> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `DELETE FROM redemption_backstop_run_rows
          WHERE rowid IN (
            SELECT rowid FROM redemption_backstop_run_rows
             WHERE snapshot_run_id IN (
               SELECT rr.snapshot_run_id
                 FROM (SELECT DISTINCT snapshot_run_id FROM redemption_backstop_run_rows) AS rr
                WHERE NOT EXISTS (
                  SELECT 1 FROM redemption_backstop_runs AS manifest
                   WHERE manifest.run_id = rr.snapshot_run_id
                )
                LIMIT ?
             )
             LIMIT ?
          )`,
      )
      .bind(args.batchSize, args.batchSize)
      .run(), 3, args.signal, args,
  );
  return Number(result.meta?.changes ?? 0);
}

async function deleteRedemptionBackstopHistoryBatch(
  db: D1Database,
  args: { cutoffDate: number; batchSize: number } & WriteBudget,
): Promise<number> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `DELETE FROM redemption_backstop_history
          WHERE rowid IN (
            SELECT rowid
              FROM redemption_backstop_history
             WHERE snapshot_date < ?
             ORDER BY snapshot_date ASC, rowid ASC
             LIMIT ?
          )`,
      )
      .bind(args.cutoffDate, args.batchSize)
      .run(), 3, args.signal, args,
  );
  return Number(result.meta?.changes ?? 0);
}

async function deleteRedemptionBackstopRunsBatch(
  db: D1Database,
  args: { cutoff: number; preserveRunId: string; batchSize: number } & WriteBudget,
): Promise<number> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `DELETE FROM redemption_backstop_runs
          WHERE run_id IN (${prunableRedemptionBackstopRunsSubquery()})`,
      )
      .bind(args.cutoff, args.preserveRunId, args.batchSize)
      .run(), 3, args.signal, args,
  );
  return Number(result.meta?.changes ?? 0);
}

export async function pruneRedemptionBackstopRunRetention(
  db: D1Database,
  input: {
    nowSec?: number;
    retentionSec?: number;
    historyRetentionSec?: number;
    preserveRunId: string;
    batchSize?: number;
    maxBatches?: number;
  } & WriteBudget,
): Promise<RedemptionBackstopRunRetentionResult> {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const retentionSec = input.retentionSec ?? REDEMPTION_BACKSTOP_RUN_RETENTION_SEC;
  const batchSize = input.batchSize ?? REDEMPTION_BACKSTOP_RUN_RETENTION_BATCH_SIZE;
  const maxBatches = input.maxBatches ?? REDEMPTION_BACKSTOP_RETENTION_MAX_BATCHES;
  const cutoff = nowSec - retentionSec;
  let runRowsDeletedCount = 0;
  let runsDeletedCount = 0;
  let batchesProcessed = 0;
  let truncated = false;
  const warnings: string[] = [];
  const budget = { signal: input.signal, deadlineMs: input.deadlineMs };
  const stopBeforeNextBatch = () => {
    const shouldStop =
      batchesProcessed >= maxBatches ||
      input.signal?.aborted === true ||
      (input.deadlineMs != null && Date.now() >= input.deadlineMs);
    if (shouldStop) truncated = true;
    return shouldStop;
  };

  try {
    for (;;) {
      if (stopBeforeNextBatch()) break;
      const deletedRuns = await deleteRedemptionBackstopRunsBatch(db, {
        ...budget,
        cutoff,
        preserveRunId: input.preserveRunId,
        batchSize,
      });
      batchesProcessed += 1;
      runsDeletedCount += deletedRuns;
      if (deletedRuns < batchSize) break;
    }
  } catch (error) {
    const message = toErrorMessage(error);
    warnings.push(`Run manifest retention prune failed: ${message}`);
  }

  try {
    const orphanBatchSize = input.batchSize ?? REDEMPTION_BACKSTOP_ORPHAN_ROW_BATCH_SIZE;
    for (;;) {
      if (stopBeforeNextBatch()) break;
      const deletedRows = await deleteOrphanRedemptionBackstopRunRowsBatch(db, { ...budget, batchSize: orphanBatchSize });
      batchesProcessed += 1;
      runRowsDeletedCount += deletedRows;
      if (deletedRows < orphanBatchSize) break;
    }
  } catch (error) {
    const message = toErrorMessage(error);
    warnings.push(`Run-row retention prune failed: ${message}`);
  }

  const historyCutoff = nowSec - (input.historyRetentionSec ?? REDEMPTION_BACKSTOP_HISTORY_RETENTION_SEC);
  let historyRowsDeletedCount = 0;
  try {
    for (;;) {
      if (stopBeforeNextBatch()) break;
      const deletedHistory = await deleteRedemptionBackstopHistoryBatch(db, {
        ...budget,
        cutoffDate: historyCutoff,
        batchSize: REDEMPTION_BACKSTOP_HISTORY_RETENTION_BATCH_SIZE,
      });
      batchesProcessed += 1;
      historyRowsDeletedCount += deletedHistory;
      if (deletedHistory < REDEMPTION_BACKSTOP_HISTORY_RETENTION_BATCH_SIZE) break;
    }
  } catch (error) {
    const message = toErrorMessage(error);
    warnings.push(`Daily-history retention prune failed: ${message}`);
  }

  if (input.signal?.aborted || (input.deadlineMs != null && Date.now() >= input.deadlineMs)) truncated = true;
  if (truncated) {
    warnings.push("Retention prune truncated by its per-invocation work budget; stale rows remain eligible");
  }

  return {
    cutoff,
    runRowsDeletedCount,
    runsDeletedCount,
    historyCutoff,
    historyRowsDeletedCount,
    truncated,
    warnings,
  };
}

async function countRunRows(
  db: D1Database,
  runId: string,
  budget: WriteBudget,
): Promise<{ rowCount: number; minUpdatedAt: number | null; maxUpdatedAt: number | null }> {
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT COUNT(*) AS row_count,
                MIN(updated_at) AS min_updated_at,
                MAX(updated_at) AS max_updated_at
           FROM redemption_backstop_run_rows
          WHERE snapshot_run_id = ?`,
      )
      .bind(runId)
      .first<{ row_count: number | null; min_updated_at: number | null; max_updated_at: number | null }>(), 3, budget.signal, budget,
  );
  return {
    rowCount: Number(row?.row_count ?? 0),
    minUpdatedAt: row?.min_updated_at ?? null,
    maxUpdatedAt: row?.max_updated_at ?? null,
  };
}

export async function upsertRedemptionBackstopSnapshots(
  db: D1Database,
  records: RedemptionBackstopSnapshotRecord[],
  options?: {
    expectedCount?: number;
    metadata?: Record<string, unknown>;
    runId?: string;
    retentionSec?: number;
    nowSec?: number;
  } & WriteBudget,
) {
  if (records.length === 0) {
    return {
      runId: options?.runId ?? "",
      attemptedCount: 0,
      runRowsWrittenCount: 0,
      historyWrittenCount: 0,
      retentionCutoff: null,
      retentionRunRowsDeletedCount: 0,
      retentionRunsDeletedCount: 0,
      retentionTruncated: false,
      warnings: ["No redemption backstop records were supplied"],
    };
  }

  const uniqueStablecoinIds = new Set(records.map((record) => record.stablecoinId));
  if (uniqueStablecoinIds.size !== records.length) {
    throw new Error("Duplicate stablecoin IDs in redemption backstop snapshot records");
  }

  if (options?.metadata?.stablecoinsInput !== undefined) {
    RedemptionReserveRunMetadataSchema.shape.stablecoinsInput.parse(options.metadata.stablecoinsInput);
  }
  const runId = options?.runId ?? createRedemptionBackstopRunId();
  const budget = { signal: options?.signal, deadlineMs: options?.deadlineMs };
  const retry = { ...budget, waitOutResourceWindow: true };
  const startedAt = Math.floor(Date.now() / 1000);
  const snapshotDate = bucketUnixMillisecondsToUtcDay(Date.now()) / 1000;
  const expectedCount = options?.expectedCount ?? records.length;
  if (expectedCount !== records.length) {
    throw new Error(
      `Redemption backstop snapshot count mismatch: expected ${expectedCount}, received ${records.length}`,
    );
  }
  const attemptedCount = records.length;
  let runStarted = false;
  let runRowsWrittenCount = 0;
  let historyWrittenCount = 0;
  let retentionRunRowsDeletedCount = 0;
  let retentionRunsDeletedCount = 0;
  let retentionCutoff: number | null = null;
  let retentionTruncated = false;
  let writePhase = "starting";

  try {
    await runWithOverloadRetry(() =>
      buildRunStartInsert(db, {
        runId,
        startedAt,
        expectedCount,
        methodologyVersion: records[0].methodologyVersion,
        metadata: buildWriteMetadata(options?.metadata, {
          runId,
          attemptedCount,
          expectedCount,
          runRowsWrittenCount,
          historyWrittenCount,
          retentionRunRowsDeletedCount,
          retentionRunsDeletedCount,
          writeStatus: "running",
          writePhase,
        }),
      }).run(), 3, budget.signal, retry,
    );
    runStarted = true;

    writePhase = "run-rows";
    const runRowStatements: D1PreparedStatement[] = [];
    for (const record of records) {
      runRowStatements.push(buildRunRowUpsert(db, record, runId));
    }
    // Run rows are the immutable snapshot source. They must be complete before
    // the run can become readable.
    for (const batch of chunkArray(runRowStatements, 30)) {
      runRowsWrittenCount += await executeAtomicBatch(db, batch, retry);
    }

    const rowCount = await countRunRows(db, runId, retry);
    runRowsWrittenCount = rowCount.rowCount;
    if (rowCount.rowCount !== records.length) {
      throw new Error(`Redemption backstop run ${runId} wrote ${rowCount.rowCount}/${records.length} immutable rows`);
    }

    const recordBounds = resolveRunBounds(records);
    const minUpdatedAt = rowCount.minUpdatedAt ?? recordBounds.minUpdatedAt;
    const maxUpdatedAt = rowCount.maxUpdatedAt ?? recordBounds.maxUpdatedAt;
    writePhase = "complete-manifest";
    // Copy this run's bounded cohort and admit it in one transaction so failed
    // publication cannot destroy previous daily closes or expose an interim run.
    const publishedCount = await publishFencedAtomicBatch(db, {
      ...retry,
      buildStatements: () => [
        buildHistoryUpsert(db, snapshotDate, runId),
        buildRunCompleteUpdate(db, {
          runId,
          completedAt: Math.floor(Date.now() / 1000),
          writtenCount: rowCount.rowCount,
          minUpdatedAt,
          maxUpdatedAt,
          metadata: buildWriteMetadata(options?.metadata, {
            runId,
            attemptedCount,
            expectedCount,
            runRowsWrittenCount: rowCount.rowCount,
            historyWrittenCount: rowCount.rowCount,
            retentionRunRowsDeletedCount,
            retentionRunsDeletedCount,
            writeStatus: "completed",
            writePhase,
          }),
        }),
      ],
      committed: ([history, completion]) => completion.meta.changes === 1 ? history.meta.changes : null,
      verifyCommitted: async () => {
        const readOptions = { ...retry, deadlineMs: undefined, waitOutResourceWindow: false };
        const completed = await runWithOverloadRetry(() => db.prepare(
          `SELECT written_count FROM redemption_backstop_runs
            WHERE run_id = ? AND status = 'completed' AND completed_at IS NOT NULL
              AND expected_count = ? AND written_count = ?`,
        ).bind(runId, expectedCount, rowCount.rowCount).first<{ written_count: number }>(), 1, budget.signal, readOptions);
        return completed?.written_count ?? null;
      },
    });
    if (publishedCount == null) {
      throw new Error(`Failed to mark redemption backstop run ${runId} completed`);
    }
    historyWrittenCount = publishedCount;

    const warnings: string[] = [];
    writePhase = "retention";
    try {
      const retention = await pruneRedemptionBackstopRunRetention(db, {
        ...budget,
        preserveRunId: runId,
        retentionSec: options?.retentionSec,
        nowSec: options?.nowSec,
      });
      retentionCutoff = retention.cutoff;
      retentionRunRowsDeletedCount = retention.runRowsDeletedCount;
      retentionRunsDeletedCount = retention.runsDeletedCount;
      retentionTruncated = retention.truncated;
      warnings.push(...retention.warnings);
    } catch (error) {
      const message = toErrorMessage(error);
      warnings.push(`Run retention prune failed after completed snapshot write: ${message}`);
    }

    try {
      await updateRedemptionBackstopRunMetadata(
        db,
        runId,
        buildWriteMetadata(options?.metadata, {
          runId,
          attemptedCount,
          expectedCount,
          runRowsWrittenCount: rowCount.rowCount,
          historyWrittenCount,
          retentionCutoff,
          retentionRunRowsDeletedCount,
          retentionRunsDeletedCount,
          retentionTruncated,
          warnings,
          writeStatus: warnings.length > 0 ? "completed-with-warnings" : "completed",
          writePhase,
        }),
        budget,
      );
    } catch (error) {
      const message = toErrorMessage(error);
      warnings.push(`Completed run metadata refresh failed after retention prune: ${message}`);
    }

    return {
      runId,
      attemptedCount,
      runRowsWrittenCount: rowCount.rowCount,
      historyWrittenCount,
      retentionCutoff,
      retentionRunRowsDeletedCount,
      retentionRunsDeletedCount,
      retentionTruncated,
      warnings,
    };
  } catch (error) {
    if (runStarted) {
      const message = toErrorMessage(error);
      try {
        await runWithOverloadRetry(() =>
          buildRunFailedUpdate(db, {
            runId,
            completedAt: Math.floor(Date.now() / 1000),
            writtenCount: runRowsWrittenCount,
            metadata: buildWriteMetadata(options?.metadata, {
              runId,
              attemptedCount,
              expectedCount,
              runRowsWrittenCount,
              historyWrittenCount,
              retentionRunRowsDeletedCount,
              retentionRunsDeletedCount,
              retentionTruncated,
              writeStatus: "failed",
              writePhase,
              failure: {
                message,
                name: error instanceof Error ? error.name : "Error",
              },
            }),
          }).run(),
        );
      } catch {
        // Preserve the original write failure; a later sync can supersede the stale running manifest.
      }
    }
    throw error;
  }
}
