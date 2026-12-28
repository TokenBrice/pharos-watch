/**
 * Scheduled begin atomically orders checkpoint CAS -> pending domain attempt.
 * Authority and histories remain a separate transaction after adapter I/O:
 * never batch begin with success, which would make the pending fence tautological.
 */
import { WORKER_FROZEN_IDS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { lenderBookAdmissionReason } from "@shared/lib/safety-score-v9/lender-book-registry";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { LenderBookObservationSchema } from "@shared/types/safety-score-v9-lender-book";
import { executeAtomicBatch, runChunkedInFilter } from "../db";
import { boundedWindowWait, runWithOverloadRetry } from "../d1-overload-retry";
import { throwIfAborted } from "../abort";
import { sha256Hex } from "../hash";
import {
  buildLiveReserveCheckpointItemStartedStatement,
  ScheduledCheckpointOwnershipLostError,
} from "../scheduled-checkpoint-primitives";
import {
  LIVE_RESERVE_HISTORY_RETENTION_SEC,
  type LiveReserveHistoryPruneResult,
  type ReserveCompositionRecord,
  type ReserveSyncAttemptStartRecord,
  type ReserveSyncStateRecord,
} from "./store-shared";
import {
  type ReserveCompositionPayloadRow,
  buildReserveAttemptAuthoritativeReadbackStatement,
  buildReserveCompositionHistoryInsertStatement,
  buildReserveCompositionFinalizeSuccessStatement,
  buildReserveSuccessAuthoritativeReadbackStatement,
  buildReserveSyncAttemptFinalizationReadbackStatement,
  buildReserveSyncAttemptHistoryInsertStatement,
  buildReserveSyncAttemptStartStatement,
  buildReserveSyncFinalizeAttemptStatement,
  buildReserveSyncFinalizeSuccessStatement,
} from "./store-statements";

function reserveCompositionPayloadJson(payload: ReserveCompositionPayloadRow): string {
  return JSON.stringify(payload);
}

function reserveCompositionPayloadFromRecord(record: ReserveCompositionRecord): ReserveCompositionPayloadRow {
  const { diag: _diag, ...metadata } = record.metadata;
  return {
    slices: JSON.stringify(record.slices),
    metadata: JSON.stringify(metadata),
    warnings: record.warnings.length > 0 ? JSON.stringify(record.warnings) : null,
  };
}


export interface LiveReserveArtifactCleanupResult {
  syncStateDeleted: number;
  compositionDeleted: number;
  breakerCacheDeleted: number;
}

export async function beginReserveSyncAttempt(
  db: D1Database,
  record: ReserveSyncAttemptStartRecord,
  signal?: AbortSignal,
): Promise<void> {
  const config = WORKER_TRACKED_META_BY_ID.get(record.stablecoinId)?.liveReservesConfig;
  const persisted = { ...record, configFingerprint: record.configFingerprint ?? (config ? computeLiveReserveConfigFingerprint(config) : null) };
  if (record.checkpointProgress && !record.checkpoint) throw new Error("Reserve checkpoint progress requires an owner");
  const retry = record.checkpoint && record.checkpointProgress ? boundedWindowWait(record.deadlineMs) : undefined;
  await runWithOverloadRetry(async () => {
    if (record.deadlineMs != null && Date.now() >= record.deadlineMs) throw new Error("Reserve attempt start deadline expired");
    if (record.checkpoint && record.checkpointProgress) {
      const [checkpointResult, beginResult] = await db.batch([
        buildLiveReserveCheckpointItemStartedStatement(db, record.checkpoint, {
          ...record.checkpointProgress,
          itemKey: record.stablecoinId,
          domainAttemptId: record.attemptId,
          nowSec: record.attemptedAt,
          deadlineMs: record.deadlineMs,
        }),
        buildReserveSyncAttemptStartStatement(db, persisted),
      ]);
      if ((checkpointResult.meta.changes ?? 0) !== 1) {
        throw new ScheduledCheckpointOwnershipLostError(record.checkpoint);
      }
      if ((beginResult.meta.changes ?? 0) !== 1) throw new Error("Reserve attempt start lost checkpoint ownership or deadline");
    } else {
      const result = await buildReserveSyncAttemptStartStatement(db, persisted).run();
      if ((result.meta.changes ?? 0) === 0) throw new Error("Reserve attempt start lost checkpoint ownership or deadline");
    }
  }, 3, signal, retry);
}

export async function didReserveSyncSuccessBecomeAuthoritative(
  db: D1Database,
  stablecoinId: string,
  fetchedAt: number,
  attemptId: string | null | undefined,
): Promise<boolean> {
  if (!attemptId) return false;
  const row = await runWithOverloadRetry(() =>
    buildReserveSuccessAuthoritativeReadbackStatement(db, stablecoinId, fetchedAt, attemptId)
      .first<{ finalized: number }>(),
  );
  return row?.finalized === 1;
}

export async function didReserveSyncAttemptBecomeAuthoritative(
  db: D1Database,
  stablecoinId: string,
  attemptId: string,
): Promise<boolean> {
  const row = await runWithOverloadRetry(() =>
    buildReserveAttemptAuthoritativeReadbackStatement(db, stablecoinId, attemptId)
      .first<{ finalized: number }>(),
  );
  return row?.finalized === 1;
}

/** Retain measured book bytes, never re-date them to the successful reserve fetch. */
async function retainFreshLenderBook(
  db: D1Database,
  composition: ReserveCompositionRecord,
  configFingerprint: string | null,
): Promise<ReserveCompositionRecord> {
  const incoming = LenderBookObservationSchema.safeParse(composition.metadata.lenderBookObservation);
  if (!incoming.success || incoming.data.status !== "unavailable" ||
      incoming.data.reason === "missing-observation" || incoming.data.reason === "legacy-unobserved") return composition;
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.lenderCollateralBook;
  const clockSec = Math.max(composition.fetchedAt, incoming.data.acquiredAtSec);
  if (lenderBookAdmissionReason(incoming.data, composition.stablecoinId, clockSec, policy) !== incoming.data.reason) return composition;
  // A failed persistence read must fail the write, not erase an unknown prior good book.
  const previous = await runWithOverloadRetry(() => db.prepare(
    "SELECT metadata, config_fingerprint FROM reserve_composition WHERE stablecoin_id = ?",
  ).bind(composition.stablecoinId).first<{ metadata: string | null; config_fingerprint: string | null }>());
  if (!previous?.metadata || !configFingerprint || previous.config_fingerprint !== configFingerprint) return composition;
  let metadata: unknown;
  try {
    metadata = JSON.parse(previous.metadata);
  } catch {
    return composition;
  }
  const prior = LenderBookObservationSchema.safeParse(
    metadata && typeof metadata === "object" ? Reflect.get(metadata, "lenderBookObservation") : undefined,
  );
  if (!prior.success || prior.data.status !== "ok") return composition;
  const priorReason = lenderBookAdmissionReason(prior.data, composition.stablecoinId, clockSec, policy);
  // DEC-20261225-5 D18 3b: retain age-expired (>8h) valid books past budget as ceiling-only, never re-dating clocks.
  if ((priorReason !== null && priorReason !== "stale") || incoming.data.acquiredAtSec < prior.data.acquiredAtSec) {
    return composition;
  }
  const contracts = WORKER_TRACKED_META_BY_ID.get(composition.stablecoinId)?.contracts ?? [];
  if (prior.data.deployments.some(deployment => !contracts.some(contract =>
    contract.chain === deployment.chain && canonicalEvmAddress(contract.address) === deployment.vault))) return composition;
  return { ...composition, metadata: {
    ...composition.metadata,
    lenderBookObservation: prior.data,
    lenderBookLatestAttemptFailure: incoming.data,
  } };
}


export async function finalizeReserveSyncSuccess(
  db: D1Database,
  composition: ReserveCompositionRecord,
  syncState: ReserveSyncStateRecord,
  finalizeDeadlineMs: number,
  onAuthoritativeWrite?: () => Promise<void>,
): Promise<{ finalized: boolean }> {
  const config = WORKER_TRACKED_META_BY_ID.get(composition.stablecoinId)?.liveReservesConfig;
  const configFingerprint = composition.configFingerprint ?? (config ? computeLiveReserveConfigFingerprint(config) : null);
  composition = await retainFreshLenderBook(db, composition, configFingerprint);
  const payload = reserveCompositionPayloadFromRecord(composition);
  const payloadSha256 = await sha256Hex(reserveCompositionPayloadJson(payload));
  let compositionApplied = false;
  let finalized = false;

  try {
    // One clock decision for both success statements: composition can never
    // commit while its sync linkage is gated off by a later per-statement read.
    const [compositionRes, finalizeRes] = await executeAtomicBatch(db, () => {
      const finalizeNowMs = Date.now();
      return [
        buildReserveCompositionFinalizeSuccessStatement(db, { ...composition, configFingerprint }, finalizeDeadlineMs, finalizeNowMs),
        buildReserveSyncFinalizeSuccessStatement(db, { ...syncState, configFingerprint }, finalizeDeadlineMs, finalizeNowMs),
        buildReserveCompositionHistoryInsertStatement(db, composition, payloadSha256, payload),
        buildReserveSyncAttemptHistoryInsertStatement(db, {
          stablecoinId: syncState.stablecoinId,
          attemptedAt: syncState.lastAttemptedAt ?? composition.fetchedAt,
          adapterKey: syncState.adapterKey,
          breakerKey: syncState.breakerKey,
          status: syncState.lastStatus,
          warningCount: syncState.warningCount,
          warnings: syncState.warnings,
          lastError: syncState.lastError,
          metadata: syncState.metadata,
          attemptId: syncState.lastAttemptId ?? null,
        }, "success"),
      ];
    }, { returnResults: true });
    compositionApplied = ((compositionRes as D1Result).meta.changes ?? 0) > 0;
    finalized = ((finalizeRes as D1Result).meta.changes ?? 0) > 0;
  } catch (error) {
    if (
      await didReserveSyncSuccessBecomeAuthoritative(
        db,
        composition.stablecoinId,
        composition.fetchedAt,
        composition.attemptId,
      )
    ) {
      compositionApplied = true;
      finalized = true;
    } else {
      throw error;
    }
  }

  if (!finalized || !compositionApplied) {
    const authoritative = await didReserveSyncSuccessBecomeAuthoritative(
      db,
      composition.stablecoinId,
      composition.fetchedAt,
      composition.attemptId,
    );
    if (!authoritative) {
      return { finalized: false };
    }
  }

  await onAuthoritativeWrite?.();
  return { finalized: true };
}

export async function finalizeReserveSyncAttempt(
  db: D1Database,
  syncState: ReserveSyncStateRecord,
  deadlineMs = Number.MAX_SAFE_INTEGER,
): Promise<{ finalized: boolean }> {
  if (Date.now() > deadlineMs) throw new Error("Reserve attempt finalization deadline expired");
  const config = WORKER_TRACKED_META_BY_ID.get(syncState.stablecoinId)?.liveReservesConfig;
  const configFingerprint = syncState.configFingerprint ?? (config ? computeLiveReserveConfigFingerprint(config) : null);
  const authoritativeReadback = () => runWithOverloadRetry(() =>
    buildReserveSyncAttemptFinalizationReadbackStatement(db, syncState).first<{ finalized: number }>(),
  );
  let finalized = false;
  try {
    const [finalizeResult] = await executeAtomicBatch(db, [
      buildReserveSyncFinalizeAttemptStatement(db, { ...syncState, configFingerprint }, deadlineMs),
      buildReserveSyncAttemptHistoryInsertStatement(db, {
        stablecoinId: syncState.stablecoinId,
        attemptedAt: syncState.lastAttemptedAt ?? Math.floor(Date.now() / 1000),
        adapterKey: syncState.adapterKey,
        breakerKey: syncState.breakerKey,
        status: syncState.lastStatus,
        warningCount: syncState.warningCount,
        warnings: syncState.warnings,
        lastError: syncState.lastError,
        metadata: syncState.metadata,
        attemptId: syncState.lastAttemptId ?? null,
      }),
    ], { returnResults: true });
    finalized = (finalizeResult.meta.changes ?? 0) > 0;
  } catch (error) {
    if ((await authoritativeReadback().catch(() => null))?.finalized === 1) return { finalized: true };
    throw error;
  }
  if (!finalized && (await authoritativeReadback())?.finalized === 1) finalized = true;
  return { finalized };
}

async function loadStringColumn(
  db: D1Database,
  sql: string,
  column: string,
): Promise<string[]> {
  const rows = await runWithOverloadRetry(() => db.prepare(sql).all<Record<string, unknown>>());
  return Array.from(new Set(
    (rows.results ?? [])
      .map((row) => row[column])
      .filter((value): value is string => typeof value === "string"),
  ));
}

export async function cleanupStaleLiveReserveArtifacts(
  db: D1Database,
  retainedCoinIds: readonly string[],
  activeBreakerKeys: ReadonlySet<string>,
): Promise<LiveReserveArtifactCleanupResult> {
  const retainedCoinIdSet = new Set(retainedCoinIds);
  const activeCacheKeySet = new Set(
    Array.from(activeBreakerKeys, (breakerKey) => `circuit:${breakerKey}`),
  );

  const [
    existingSyncStateIds,
    existingCompositionIds,
    existingBreakerCacheKeys,
  ] = await Promise.all([
    loadStringColumn(db, "SELECT stablecoin_id FROM reserve_sync_state", "stablecoin_id"),
    loadStringColumn(db, "SELECT stablecoin_id FROM reserve_composition", "stablecoin_id"),
    loadStringColumn(
      db,
      "SELECT key FROM cache WHERE key >= 'circuit:live-reserves:' AND key < 'circuit:live-reserves;'",
      "key",
    ),
  ]);

  const staleSyncStateIds = existingSyncStateIds.filter((stablecoinId) => !retainedCoinIdSet.has(stablecoinId));
  const staleCompositionIds = existingCompositionIds.filter((stablecoinId) => !retainedCoinIdSet.has(stablecoinId));
  const staleBreakerCacheKeys = existingBreakerCacheKeys.filter((cacheKey) => !activeCacheKeySet.has(cacheKey));

  const runDelete = async (sql: string, binds: unknown[]): Promise<number> => {
    const result = await runWithOverloadRetry(() => db.prepare(sql).bind(...binds).run(), 3);
    return Number(result.meta?.changes ?? 0);
  };
  let syncStateDeleted = 0;
  await runChunkedInFilter(
    staleSyncStateIds,
    (clause) => `DELETE FROM reserve_sync_state WHERE stablecoin_id IN (${clause})`,
    async (sql, binds) => {
      syncStateDeleted += await runDelete(sql, binds);
    },
  );
  let compositionDeleted = 0;
  await runChunkedInFilter(
    staleCompositionIds,
    (clause) => `DELETE FROM reserve_composition WHERE stablecoin_id IN (${clause})`,
    async (sql, binds) => {
      compositionDeleted += await runDelete(sql, binds);
    },
  );
  let breakerCacheDeleted = 0;
  await runChunkedInFilter(
    staleBreakerCacheKeys,
    (clause) => `DELETE FROM cache WHERE key IN (${clause})`,
    async (sql, binds) => {
      breakerCacheDeleted += await runDelete(sql, binds);
    },
  );

  return {
    syncStateDeleted,
    compositionDeleted,
    breakerCacheDeleted,
  };
}

const DEFAULT_PRUNE_BATCH_SIZE = 5000;

async function deleteHistoryInBatches(
  db: D1Database,
  table: "reserve_composition_history" | "reserve_sync_attempt_history",
  column: "fetched_at" | "attempted_at",
  cutoff: number,
  options: {
    batchSize: number;
    maxBatches: number;
    signal?: AbortSignal;
    deadlineMs?: number;
  },
): Promise<{ deleted: number; truncated: boolean }> {
  // One JSON bind keeps a growing frozen roster clear of D1's 100-bind ceiling.
  const frozenIdsJson = JSON.stringify([...WORKER_FROZEN_IDS]);
  // SAFETY: table and column are TypeScript string literal union types; every call site passes a hardcoded allowlisted literal, not user input.
  // The status/admin gap checks and recovery fencing join history rows on the current
  // attempt_id regardless of age, so rows referenced by reserve_composition or
  // reserve_sync_state must survive the age cutoff (e.g. long-suspended feeds).
  const sql = `DELETE FROM ${table} WHERE rowid IN (
    SELECT t.rowid FROM ${table} t
     WHERE t.${column} < ? AND t.stablecoin_id NOT IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (
         SELECT 1 FROM reserve_composition c
          WHERE c.stablecoin_id = t.stablecoin_id AND c.attempt_id = t.attempt_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM reserve_sync_state s
          WHERE s.stablecoin_id = t.stablecoin_id
            AND t.attempt_id IN (s.last_attempt_id, s.last_success_attempt_id, s.pending_attempt_id)
       )
     LIMIT ?
  )`;
  let totalDeleted = 0;
  for (let batch = 0; batch < options.maxBatches; batch += 1) {
    throwIfAborted(options.signal);
    if (options.deadlineMs != null && Date.now() >= options.deadlineMs) {
      return { deleted: totalDeleted, truncated: true };
    }
    const result = await runWithOverloadRetry(
      () => db
        .prepare(sql)
        .bind(cutoff, frozenIdsJson, options.batchSize)
        .run(),
      3,
      options.signal,
    );
    const deleted = result.meta.changes ?? 0;
    totalDeleted += deleted;
    if (deleted < options.batchSize) return { deleted: totalDeleted, truncated: false };
  }
  return { deleted: totalDeleted, truncated: true };
}

export async function pruneLiveReserveHistory(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
  options: {
    retentionSec?: number;
    batchSize?: number;
    maxBatches?: number;
    signal?: AbortSignal;
    deadlineMs?: number;
  } = {},
): Promise<LiveReserveHistoryPruneResult> {
  const retentionSec = options.retentionSec ?? LIVE_RESERVE_HISTORY_RETENTION_SEC;
  const batchSize = options.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? 4;
  const cutoff = now - retentionSec;
  const compositionHistory = await deleteHistoryInBatches(
    db,
    "reserve_composition_history",
    "fetched_at",
    cutoff,
    { ...options, batchSize, maxBatches },
  );
  const attemptHistory = await deleteHistoryInBatches(
    db,
    "reserve_sync_attempt_history",
    "attempted_at",
    cutoff,
    { ...options, batchSize, maxBatches },
  );

  return {
    cutoff,
    compositionHistoryDeleted: compositionHistory.deleted,
    attemptHistoryDeleted: attemptHistory.deleted,
    truncated: compositionHistory.truncated || attemptHistory.truncated,
  };
}
