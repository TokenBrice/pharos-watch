import { buildInClause } from "../db";
import { chunkArray, D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "../collections";
import { runWithOverloadRetry } from "../d1-overload-retry";
import {
  parseSnapshotMetadata,
  parseWarningsStrict,
} from "./store-row-decoding";
import {
  RESERVE_COMPOSITION_SELECT_COLUMNS,
  RESERVE_SYNC_STATE_SELECT_COLUMNS,
  type ReserveCompositionRow,
  type ReserveSyncStateRecord,
  type ReserveSyncStateRow,
} from "./store-shared";

function mapReserveSyncStateRow(row: ReserveSyncStateRow): ReserveSyncStateRecord {
  const parsedWarnings = parseWarningsStrict(row.warnings, row.warning_count);
  return {
    stablecoinId: row.stablecoin_id,
    adapterKey: row.adapter_key,
    breakerKey: row.breaker_key,
    lastAttemptedAt: row.last_attempted_at,
    lastSuccessAt: row.last_success_at,
    lastStatus: row.last_status,
    warningCount: row.warning_count,
    warnings: parsedWarnings.warnings ?? [],
    warningIntegrityIssue: parsedWarnings.issue,
    lastError: row.last_error,
    metadata: parseSnapshotMetadata(row.metadata),
    lastAttemptId: row.last_attempt_id ?? null,
    pendingAttemptId: row.pending_attempt_id ?? null,
    lastSuccessAttemptId: row.last_success_attempt_id ?? null,
    configFingerprint: row.config_fingerprint ?? null,
  };
}

export async function getReserveCompositionRow(
  db: D1Database,
  stablecoinId: string,
): Promise<ReserveCompositionRow | null> {
  return runWithOverloadRetry(() => db
    .prepare(
      `SELECT ${RESERVE_COMPOSITION_SELECT_COLUMNS}
         FROM reserve_composition
        WHERE stablecoin_id = ?`,
    )
    .bind(stablecoinId)
    .first<ReserveCompositionRow>());
}

async function loadMapByStablecoinId<Row extends { stablecoin_id: string }, Value>(
  db: D1Database,
  stablecoinIds: readonly string[] | undefined,
  sql: string,
  mapRow: (row: Row) => Value,
): Promise<Map<string, Value>> {
  if (stablecoinIds?.length === 0) return new Map();

  const result = new Map<string, Value>();

  if (!stablecoinIds) {
    const rows = await runWithOverloadRetry(() => db.prepare(sql).all<Row>());
    for (const row of rows.results ?? []) result.set(row.stablecoin_id, mapRow(row));
    return result;
  }
  for (const batch of chunkArray(stablecoinIds, D1_SAFE_IN_CLAUSE_BIND_LIMIT)) {
    const inClause = buildInClause(batch);
    const rows = await runWithOverloadRetry(() =>
      db
        .prepare(`${sql} WHERE stablecoin_id IN (${inClause.sql})`)
        .bind(...inClause.binds)
        .all<Row>(),
    );

    for (const row of rows.results ?? []) {
      result.set(row.stablecoin_id, mapRow(row));
    }
  }

  return result;
}

export async function getReserveSyncState(
  db: D1Database,
  stablecoinId: string,
): Promise<ReserveSyncStateRecord | null> {
  const row = await runWithOverloadRetry(() => db
    .prepare(
      `SELECT ${RESERVE_SYNC_STATE_SELECT_COLUMNS}
         FROM reserve_sync_state
        WHERE stablecoin_id = ?`,
    )
    .bind(stablecoinId)
    .first<ReserveSyncStateRow>());

  if (!row) return null;
  return mapReserveSyncStateRow(row);
}

export async function loadReserveSyncStateMap(
  db: D1Database,
  stablecoinIds?: readonly string[],
): Promise<Map<string, ReserveSyncStateRecord>> {
  return loadMapByStablecoinId<ReserveSyncStateRow, ReserveSyncStateRecord>(
    db,
    stablecoinIds,
    `SELECT ${RESERVE_SYNC_STATE_SELECT_COLUMNS} FROM reserve_sync_state`,
    mapReserveSyncStateRow,
  );
}

export async function loadReserveCompositionRowMap(
  db: D1Database,
  stablecoinIds?: readonly string[],
): Promise<Map<string, ReserveCompositionRow>> {
  return loadMapByStablecoinId<ReserveCompositionRow, ReserveCompositionRow>(
    db,
    stablecoinIds,
    `SELECT ${RESERVE_COMPOSITION_SELECT_COLUMNS} FROM reserve_composition`,
    (row) => row,
  );
}

export async function getMaxSyncAge(
  db: D1Database,
  now: number,
  stablecoinIds: readonly string[],
  snapshot?: ReadonlyMap<string, ReserveSyncStateRecord>,
): Promise<number> {
  if (stablecoinIds.length === 0) return Infinity;
  const uniqueIds = [...new Set(stablecoinIds)];
  const stateById = snapshot ?? await loadReserveSyncStateMap(db, uniqueIds);

  let oldestAttemptedAt = Infinity;
  for (const id of uniqueIds) {
    const state = stateById.get(id);
    if (state?.lastAttemptedAt == null) return Infinity;
    oldestAttemptedAt = Math.min(oldestAttemptedAt, state.lastAttemptedAt);
  }
  return now - oldestAttemptedAt;
}
