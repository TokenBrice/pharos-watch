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
} from "../event-time-price";
import { logWorkerEventArgs } from "../structured-log";
import { blacklistRuntimeBudgetReached, type BlacklistRunBudget } from "./run-budget";

export const DEFAULT_BLACKLIST_D1_USD_BACKFILL_LIMIT = 200;
const MAX_BLACKLIST_D1_USD_BACKFILL_LIMIT = 500;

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
 * `±86,400s`, fail-closed). Each write is CAS-guarded on the selected native
 * amount and NULL USD column. Derived caches are invalidated at most once per
 * run and ONLY when at least one row actually changed, so coverage progress is
 * never rotated unnecessarily.
 */
export async function backfillBlacklistHistoricalUsdFromD1(
  db: D1Database,
  runBudget: BlacklistRunBudget,
  signal?: AbortSignal,
  ownRepairFence?: BlacklistSummaryFence,
  options: { limit?: number } = {},
): Promise<BlacklistD1HistoricalUsdBackfillResult> {
  const limit = Math.max(
    1,
    Math.min(MAX_BLACKLIST_D1_USD_BACKFILL_LIMIT, Math.floor(options.limit ?? DEFAULT_BLACKLIST_D1_USD_BACKFILL_LIMIT)),
  );
  if (blacklistRuntimeBudgetReached(runBudget)) {
    return { scanned: 0, updated: 0, unpriced: 0, runtimeBudgetReached: true };
  }
  throwIfAborted(signal);

  const nonUsdSymbols = getNonUsdBlacklistStablecoins();
  if (nonUsdSymbols.length === 0) {
    return { scanned: 0, updated: 0, unpriced: 0, runtimeBudgetReached: false };
  }

  const symbolIn = buildInClause(nonUsdSymbols);
  const query = await db
    .prepare(
      `/* blacklist-d1-historical-usd-candidates */
       SELECT id, stablecoin, chain_id, amount_native, timestamp
       FROM blacklist_events
       WHERE amount_native IS NOT NULL
         AND amount_usd_at_event IS NULL
         AND suppression_reason IS NULL
         AND stablecoin IN (${symbolIn.sql})
       ORDER BY timestamp DESC, id ASC
       LIMIT ?`,
    )
    .bind(...symbolIn.binds, limit)
    .all<BlacklistHistoricalUsdCandidateRow>();

  const rows = query.results ?? [];
  if (rows.length === 0) {
    return { scanned: 0, updated: 0, unpriced: 0, runtimeBudgetReached: false };
  }

  throwIfAborted(signal);
  const assetIds = new Set<string>();
  let earliestTimestamp = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const assetId = getBlacklistPriceAssetId(row.stablecoin);
    if (!assetId) continue;
    assetIds.add(assetId);
    if (row.timestamp < earliestTimestamp) earliestTimestamp = row.timestamp;
  }

  if (assetIds.size === 0) {
    return { scanned: rows.length, updated: 0, unpriced: rows.length, runtimeBudgetReached: false };
  }

  const priceContext = await loadEventTimePriceContextBatch(
    db,
    [...assetIds],
    undefined,
    Number.isFinite(earliestTimestamp) ? earliestTimestamp : undefined,
  );
  throwIfAborted(signal);

  const statements: D1PreparedStatement[] = [];
  let unpriced = 0;
  for (const row of rows) {
    if (!isBlacklistStablecoin(row.stablecoin)) {
      unpriced++;
      continue;
    }
    const eventPrice = resolveBlacklistEventTimePrice(row.stablecoin, row.timestamp, priceContext);
    const amountUsd = computeBlacklistAmountUsdAtEvent(row.stablecoin, row.amount_native, eventPrice);
    if (amountUsd == null) {
      unpriced++;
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

  let updated = 0;
  let runtimeBudgetReached = false;
  for (let offset = 0; offset < statements.length; offset += D1_BATCH_SIZE) {
    throwIfAborted(signal);
    if (blacklistRuntimeBudgetReached(runBudget)) {
      runtimeBudgetReached = true;
      break;
    }
    const results = await executeAtomicBatch(db, statements.slice(offset, offset + D1_BATCH_SIZE), {
      signal,
      returnResults: true,
    });
    for (const entry of results) {
      if (Number(entry?.meta?.changes ?? 0) > 0) updated++;
    }
  }

  if (updated > 0) {
    await invalidateBlacklistDerivedCaches(db, ownRepairFence);
    logWorkerEventArgs("lib", "info", `[sync-blacklist] Backfilled D1 event-time USD for ${updated}/${rows.length} non-USD event(s)`);
  }

  return { scanned: rows.length, updated, unpriced, runtimeBudgetReached };
}
