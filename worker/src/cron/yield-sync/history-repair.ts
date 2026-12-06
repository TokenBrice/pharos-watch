import {
  YIELD_HISTORY_IDENTITY_TRANSITIONS,
} from "../../lib/yield-config/yield-history-identity-transitions";
import {
  DAY_SECONDS,
} from "@shared/lib/time-constants";
import {
  batchExecute,
  buildInClause,
} from "../../lib/d1-primitives";
import {
  runWithOverloadRetry,
} from "../../lib/d1-overload-retry";
import {
  LEGACY_BEST_YIELD_SOURCE_KEY,
  YIELD_HISTORY_OWNERSHIP_HANDOFFS,
} from "../../lib/yield-history-ownership-handoffs";

const OWNERSHIP_HANDOFF_DELETE_CHUNK_ROWS = 5_000;

const OWNERSHIP_HANDOFF_DELETE_MAX_ROWS_PER_RUN = 250_000;

const REPAIR_RETRY_OPTIONS = { waitOutResourceWindow: true } as const;

export async function purgeYieldHistoryOwnershipHandoffs(
  db: D1Database,
  signal?: AbortSignal,
): Promise<void> {
  let remainingBudget = OWNERSHIP_HANDOFF_DELETE_MAX_ROWS_PER_RUN;
  const dailyTierStmts: D1PreparedStatement[] = [];
  for (const [stablecoinId, sourceKeys] of Object.entries(YIELD_HISTORY_OWNERSHIP_HANDOFFS)) {
    const inClause = buildInClause(sourceKeys);
    while (remainingBudget > 0) {
      const chunkRows = Math.min(OWNERSHIP_HANDOFF_DELETE_CHUNK_ROWS, remainingBudget);
      const candidates = await runWithOverloadRetry(
        () => db
          .prepare(
            `/* pharos:yield-sync:ownership-handoff-delete */
             SELECT rowid
               FROM yield_history
              WHERE stablecoin_id = ?
                AND (source_key IS NULL OR source_key = ? OR source_key IN (${inClause.sql}))
              LIMIT ?`,
          )
          .bind(stablecoinId, LEGACY_BEST_YIELD_SOURCE_KEY, ...inClause.binds, chunkRows)
          .all<{ rowid: number }>(),
        3,
        signal,
        REPAIR_RETRY_OPTIONS,
      );
      const rowids = (candidates.results ?? [])
        .map((row) => Number(row.rowid))
        .filter((rowid) => Number.isFinite(rowid));
      if (rowids.length === 0) break;

      const rowidsJson = JSON.stringify(rowids);
      let attempts = 0;
      const result = await runWithOverloadRetry(
        () => {
          attempts += 1;
          return db
            .prepare(
              `/* pharos:yield-sync:ownership-handoff-delete:batch */
               DELETE FROM yield_history
                WHERE rowid IN (SELECT value FROM json_each(?) LIMIT ?)`,
            )
            .bind(rowidsJson, rowids.length)
            .run();
        },
        3,
        signal,
        REPAIR_RETRY_OPTIONS,
      );
      let changed = Number(result.meta?.changes ?? 0);
      if (attempts > 1 && changed < rowids.length) {
        const remainingRow = await runWithOverloadRetry(
          () => db
            .prepare(
              `/* pharos:yield-sync:ownership-handoff-delete:reconcile */
               SELECT COUNT(*) AS remaining
                 FROM yield_history
                WHERE rowid IN (SELECT value FROM json_each(?))`,
            )
            .bind(rowidsJson)
            .first<{ remaining: number }>(),
          3,
          signal,
          REPAIR_RETRY_OPTIONS,
        );
        const remaining = Number(remainingRow?.remaining ?? rowids.length);
        if (Number.isFinite(remaining)) {
          changed = Math.max(changed, Math.max(0, rowids.length - remaining));
        }
      }
      if (!Number.isFinite(changed) || changed <= 0) break;
      remainingBudget -= changed;
      if (rowids.length < chunkRows) break;
    }
    // materializeYieldHistoryDaily copies handed-off rows into the daily tier
    // before this purge runs, so the same key set must be deleted there too or
    // de-registering a handoff re-exposes a year of suppressed rows.
    dailyTierStmts.push(
      db
        .prepare(
          `/* pharos:yield-sync:ownership-handoff-daily-delete */
           DELETE FROM yield_history_daily
           WHERE stablecoin_id = ?
             AND (source_key = ? OR source_key IN (${inClause.sql}))`,
        )
        .bind(stablecoinId, LEGACY_BEST_YIELD_SOURCE_KEY, ...inClause.binds),
    );
  }
  if (dailyTierStmts.length > 0) await batchExecute(db, dailyTierStmts, { signal, ...REPAIR_RETRY_OPTIONS });
}

/**
 * Reclassify the historical linked-variant false-switch pattern only after the
 * same coin has published the linked identity cleanly in two consecutive
 * generations. This prevents a one-off winner change from rewriting evidence.
 *
 * The decisions CTE is pinned to `idx_yield_source_decisions_created_coin` so
 * the 7-day `created_at >= ?` bound drives a range scan. Without the hint the
 * planner joins from every published generation into its decisions and reads
 * the whole 200k+ row table (~5.5s) on each destructive-cleanup run.
 */
export async function cleanupFalseLinkedVariantSourceSwitches(
  db: D1Database,
  startSec = 0,
  signal?: AbortSignal,
): Promise<number> {
  const result = await runWithOverloadRetry(
    () => db
      .prepare(
        YIELD_HISTORY_IDENTITY_TRANSITIONS.linkedVariantFalseSwitchRepair.sql,
      )
      .bind(startSec - YIELD_HISTORY_IDENTITY_TRANSITIONS.linkedVariantFalseSwitchRepair.lookbackDays * DAY_SECONDS)
      .run(),
    3,
    signal,
    REPAIR_RETRY_OPTIONS,
  );
  return result.meta?.changes ?? 0;
}
