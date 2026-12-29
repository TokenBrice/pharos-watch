import {
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
  getNonUsdBlacklistStablecoins,
  isBlacklistStablecoin,
} from "@shared/lib/blacklist";
import type { BlacklistStablecoin } from "@shared/types/blacklist";
import { throwIfAborted } from "../abort";
import {
  invalidateBlacklistDerivedCaches,
  type BlacklistSummaryFence,
} from "../blacklist-cache-invalidation";
import { D1_BATCH_SIZE } from "../constants";
import { buildInClause, executeAtomicBatch } from "../db";
import {
  loadEventTimePriceContextBatch,
  resolveEventTimePrice,
  type EventTimePriceContext,
  type EventTimePriceLoadOptions,
} from "../event-time-price";
import { logWorkerEventArgs } from "../structured-log";
import { blacklistRuntimeBudgetReached, type BlacklistRunBudget } from "./run-budget";

const DEFAULT_BLACKLIST_D1_USD_BACKFILL_PAGE_SIZE = 200;
const MAX_BLACKLIST_D1_USD_BACKFILL_PAGE_SIZE = 500;

interface BlacklistHistoricalUsdCandidateRow {
  id: string;
  stablecoin: string;
  chain_id: string;
  amount_native: number;
  timestamp: number;
}

export interface BlacklistD1HistoricalUsdBackfillResult {
  scanned: number;
  updated: number;
  unpriced: number;
  runtimeBudgetReached: boolean;
}

/** Pages can mix assets and arrive in either order. USD rows need no historical price. */
export async function loadBlacklistPagePriceContext(
  db: D1Database,
  rows: readonly { stablecoin: string; timestamp: number }[],
  options?: EventTimePriceLoadOptions,
): Promise<EventTimePriceContext | undefined> {
  const assetIds = new Set<string>();
  let earliest = Infinity;
  let latest = -Infinity;
  for (const row of rows) {
    if (!isBlacklistStablecoin(row.stablecoin) || !Number.isFinite(row.timestamp)) continue;
    const assetId = getBlacklistPriceAssetId(row.stablecoin);
    if (!assetId) continue;
    assetIds.add(assetId);
    earliest = Math.min(earliest, row.timestamp);
    latest = Math.max(latest, row.timestamp);
  }
  if (!assetIds.size) return undefined;
  return loadEventTimePriceContextBatch(db, [...assetIds], undefined, earliest, latest, options);
}

export function resolveBlacklistEventTimePrice(
  stablecoin: BlacklistStablecoin,
  eventTimestamp: number,
  context?: EventTimePriceContext | null,
): number | null {
  if (!context) return null;
  const assetId = getBlacklistPriceAssetId(stablecoin);
  if (!assetId) return null;
  return resolveEventTimePrice(assetId, eventTimestamp, context)?.price ?? null;
}

/**
 * Bounded D1-only maintenance pass (0 external HTTP subrequests).
 *
 * Values historical `blacklist_events` rows for non-USD/gold/NAV coins that
 * have `amount_native IS NOT NULL` and `amount_usd_at_event IS NULL` using the
 * shared DEC-08 event-time resolver (`supply_history` + `price_cache` within
 * `±86,400s`, fail-closed). Pages newest-first through every candidate, so rows
 * without event-time price evidence cannot hide older rows that have it. Each
 * write is CAS-guarded on the selected native amount and NULL USD column.
 * Derived caches are invalidated at most once per run and ONLY when at least one
 * row actually changed, so coverage progress is never rotated unnecessarily.
 */
export async function backfillBlacklistHistoricalUsdFromD1(
  db: D1Database,
  runBudget: Pick<BlacklistRunBudget, "deadlineMs">,
  signal?: AbortSignal,
  ownRepairFence?: BlacklistSummaryFence,
  options: { pageSize?: number } = {},
): Promise<BlacklistD1HistoricalUsdBackfillResult> {
  const pageSize = Math.max(
    1,
    Math.min(MAX_BLACKLIST_D1_USD_BACKFILL_PAGE_SIZE,
      Math.floor(options.pageSize ?? DEFAULT_BLACKLIST_D1_USD_BACKFILL_PAGE_SIZE)),
  );
  const totals: BlacklistD1HistoricalUsdBackfillResult = {
    scanned: 0, updated: 0, unpriced: 0, runtimeBudgetReached: false,
  };
  const nonUsdSymbols = getNonUsdBlacklistStablecoins();
  if (nonUsdSymbols.length === 0) return totals;

  const symbolIn = buildInClause(nonUsdSymbols);
  let cursor: Pick<BlacklistHistoricalUsdCandidateRow, "timestamp" | "id"> | null = null;
  try {
    for (;;) {
      throwIfAborted(signal);
      if (blacklistRuntimeBudgetReached(runBudget)) {
        totals.runtimeBudgetReached = true;
        break;
      }
      const query: D1Result<BlacklistHistoricalUsdCandidateRow> = await db
        .prepare(
          `/* blacklist-d1-historical-usd-candidates */
           SELECT id, stablecoin, chain_id, amount_native, timestamp
           FROM blacklist_events
           WHERE amount_native IS NOT NULL
             AND amount_usd_at_event IS NULL
             AND suppression_reason IS NULL
             AND stablecoin IN (${symbolIn.sql})
             ${cursor ? "AND (timestamp < ? OR (timestamp = ? AND id > ?))" : ""}
           ORDER BY timestamp DESC, id ASC
           LIMIT ?`,
        )
        .bind(...symbolIn.binds, ...(cursor ? [cursor.timestamp, cursor.timestamp, cursor.id] : []), pageSize)
        .all<BlacklistHistoricalUsdCandidateRow>();
      const rows = query.results ?? [];
      totals.scanned += rows.length;
      if (rows.length > 0) await valueHistoricalUsdPage(db, rows, runBudget, totals, signal);
      if (totals.runtimeBudgetReached || rows.length < pageSize) break;
      cursor = rows[rows.length - 1]!;
    }
  } finally {
    // Pages commit independently, so an abort or a later failed page still retires the derived caches.
    if (totals.updated > 0) {
      await invalidateBlacklistDerivedCaches(db, ownRepairFence);
      logWorkerEventArgs("lib", "info",
        `[sync-blacklist] Backfilled D1 event-time USD for ${totals.updated}/${totals.scanned} non-USD event(s)`);
    }
  }
  return totals;
}

async function valueHistoricalUsdPage(
  db: D1Database,
  rows: readonly BlacklistHistoricalUsdCandidateRow[],
  runBudget: Pick<BlacklistRunBudget, "deadlineMs">,
  totals: BlacklistD1HistoricalUsdBackfillResult,
  signal: AbortSignal | undefined,
): Promise<void> {
  const priceContext = await loadBlacklistPagePriceContext(db, rows, { signal, windowWaitLimitMs: runBudget.deadlineMs });
  throwIfAborted(signal);

  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    const amountUsd = isBlacklistStablecoin(row.stablecoin)
      ? computeBlacklistAmountUsdAtEvent(row.stablecoin, row.amount_native,
        resolveBlacklistEventTimePrice(row.stablecoin, row.timestamp, priceContext))
      : null;
    if (amountUsd == null) {
      totals.unpriced++;
      continue;
    }
    statements.push(
      db
        .prepare(
          `UPDATE blacklist_events
           SET amount_usd_at_event = ?
           WHERE id = ?
             AND amount_native IS ?
             AND amount_usd_at_event IS NULL
             AND suppression_reason IS NULL`,
        )
        .bind(amountUsd, row.id, row.amount_native),
    );
  }

  for (let offset = 0; offset < statements.length; offset += D1_BATCH_SIZE) {
    throwIfAborted(signal);
    if (blacklistRuntimeBudgetReached(runBudget)) {
      totals.runtimeBudgetReached = true;
      return;
    }
    const results = await executeAtomicBatch(db, statements.slice(offset, offset + D1_BATCH_SIZE), {
      signal,
      returnResults: true,
    });
    for (const entry of results) {
      if (Number(entry?.meta?.changes ?? 0) > 0) totals.updated++;
    }
  }
}
