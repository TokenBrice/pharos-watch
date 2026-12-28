import { logWorkerEventArgs } from "../../lib/structured-log";
import {
  buildBlacklistContractBalanceKey,
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
} from "@shared/lib/blacklist";
import { loadEventTimePriceContextBatch } from "../../lib/event-time-price";
import { resolveBlacklistEventTimePrice } from "../../lib/blacklist/d1-historical-usd";
import { blacklistEventOrderSql } from "@shared/lib/blacklist-event-order";
import { canonicalBlacklistAddress } from "@shared/lib/tron-address";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { D1_BATCH_SIZE } from "../../lib/constants";
import { buildInClause, D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "../../lib/db";
import { type RateLimitedFetch } from "../../lib/evm-logs";
import { type ChainRpcConfig } from "../../lib/chain-registry";
import {
  enqueueCurrentBalanceDebt,
  MAX_SCAN_PHASE_BALANCE_CAPTURES,
  syncCurrentBalanceCacheForRows,
  type SyncCurrentBalanceCacheResult,
} from "../../lib/blacklist/current-balance-cache";
import { type BlacklistRow, shouldSuppressAsMirrorZero } from "../../lib/blacklist/shared";
import { enrichRowBalances } from "../../lib/blacklist/amount-recovery";
import { insertBlacklistRows } from "./persistence";
import { type BlacklistRunBudget } from "../../lib/blacklist/run-budget";
import { throwIfAborted } from "../../lib/abort";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { blacklistAddressSpellings } from "../../lib/tron-address";
import {
  buildCurrentBalanceSnapshotRows,
  buildLatestBlacklistRows,
  fetchBlacklistAssetPriceFromCache,
} from "../../lib/blacklist/row-preparation";

type BlacklistConfig = (typeof CONTRACT_CONFIGS)[number];

export interface BlacklistPostFetchCounters {
  attempted: number;
  succeeded: number;
  failed: number;
}


interface ProcessFetchedBlacklistRowsOptions {
  db: D1Database;
  config: BlacklistConfig;
  rows: BlacklistRow[];
  chainLabel: "evm" | "tron";
  etherscanApiKey: string | null;
  drpcApiKey: string | null;
  trongridApiKey: string | null;
  etherscanLimiter: RateLimitedFetch;
  tronLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  scanBudget?: BlacklistRunBudget;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  /** False while the Etherscan breaker is open. */
  explorerAllowed?: boolean;
  /** Cursor before this scan; rows at or below it come from the event-index re-read. */
  previousCursor: number;
}

export function isRereadBlacklistRow(row: BlacklistRow, previousCursor: number): boolean {
  // Tron rows keep whole seconds, the cursor milliseconds: the cursor's own second counts as new.
  return (row.chain_id === "tron" ? row.timestamp * 1000 + 999 : row.block_number) <= previousCursor;
}

async function filterNewBlacklistRows(
  db: D1Database,
  rows: BlacklistRow[],
  signal?: AbortSignal,
  windowWaitLimitMs?: number,
): Promise<BlacklistRow[]> {
  if (rows.length === 0) return rows;

  const existingIds = new Set<string>();
  for (let i = 0; i < rows.length; i += D1_SAFE_IN_CLAUSE_BIND_LIMIT) {
    throwIfAborted(signal);
    const ids = rows.slice(i, i + D1_SAFE_IN_CLAUSE_BIND_LIMIT).map((row) => row.id);
    const { sql, binds } = buildInClause(ids);
    const result = await runWithOverloadRetry(() => db
        .prepare(`/* blacklist-post-fetch-existing-id-filter */ SELECT id FROM blacklist_events WHERE id IN (${sql})`)
        .bind(...binds)
        .all<{ id: string }>(),
      3,
      signal,
      { waitOutResourceWindow: true, windowWaitLimitMs },
    );
    throwIfAborted(signal);
    for (const row of result.results ?? []) {
      existingIds.add(row.id);
    }
  }

  return rows.filter((row) => !existingIds.has(row.id));
}

function filterCacheRepairLedgerRows(rows: BlacklistRow[]): BlacklistRow[] {
  return rows.filter(
    (row) =>
      row.suppression_reason == null
      && (row.event_type === "unblacklist"
        || !shouldSuppressAsMirrorZero(row.stablecoin, row.event_type, row.amount_native, row.amount_source)),
  );
}

async function fetchLatestKnownRepairRows(
  db: D1Database,
  rows: BlacklistRow[],
  signal?: AbortSignal,
  windowWaitLimitMs?: number,
): Promise<BlacklistRow[]> {
  if (rows.length === 0) return [];

  const seenKeys = new Set<string>();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    const key = buildBlacklistContractBalanceKey(row.stablecoin, row.chain_id, row.address, row.config_key, row.contract_address);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    statements.push(
      db.prepare(`
        WITH matching AS (SELECT * FROM blacklist_events
        WHERE stablecoin = ?
          AND chain_id = ?
          AND config_key = ?
          AND lower(contract_address) = lower(?)
          AND (lower(address) IN (?, ?) OR address = ?)
        )
        SELECT * FROM matching
        ${row.chain_id === "tron"
          ? "WHERE block_number = (SELECT MAX(block_number) FROM matching)"
          : ""}
        ORDER BY ${blacklistEventOrderSql("DESC")}
        ${row.chain_id === "tron" ? "" : "LIMIT 1"}
      `).bind(
        row.stablecoin,
        row.chain_id,
        row.config_key,
        row.contract_address,
        ...await blacklistAddressSpellings(row.chain_id, row.address),
      ),
    );
  }

  const results: D1Result<BlacklistRow>[] = [];
  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    throwIfAborted(signal);
    results.push(...await runWithOverloadRetry(
      () => db.batch<BlacklistRow>(statements.slice(i, i + D1_BATCH_SIZE)),
      3,
      signal,
      { waitOutResourceWindow: true, windowWaitLimitMs },
    ));
    throwIfAborted(signal);
  }
  return results
    .flatMap((result) => result.results ?? [])
    .filter((row): row is BlacklistRow => row != null && row.suppression_reason == null);
}

export async function processFetchedBlacklistRows(
  options: ProcessFetchedBlacklistRowsOptions,
): Promise<{
  insertedRows: number;
  enrichCounters: BlacklistPostFetchCounters;
  currentBalanceCacheCounters: SyncCurrentBalanceCacheResult;
}> {
  const { windowWaitLimitMs } = options.runBudget;
  const newRows = await filterNewBlacklistRows(options.db, options.rows, options.signal, windowWaitLimitMs);
  const newRowIds = new Set(newRows.map((row) => row.id));
  const isReread = (row: BlacklistRow) => isRereadBlacklistRow(row, options.previousCursor);
  // A stored row behind the cursor was already synced; only an unfinished run leaves one ahead of it.
  const duplicateRows = options.rows.filter((row) => !newRowIds.has(row.id) && !isReread(row));
  const duplicateCount = duplicateRows.length;
  if (duplicateCount > 0) {
    logWorkerEventArgs("handler", "info",
      `[sync-blacklist] Skipping ${duplicateCount} previously ingested row(s) before enrichment/cache sync`,
    );
  }

  if (newRows.length === 0) {
    const duplicateLedgerRows = filterCacheRepairLedgerRows(duplicateRows);
    if (duplicateLedgerRows.length > 0) {
      const latestKnownRepairRows = await fetchLatestKnownRepairRows(options.db, duplicateLedgerRows, options.signal, windowWaitLimitMs);
      const assetPriceUsd = getBlacklistPriceAssetId(options.config.stablecoin)
        ? await fetchBlacklistAssetPriceFromCache(options.db, options.config.stablecoin)
        : null;
      const currentBalanceCacheCounters = await syncCurrentBalanceCacheForRows(
        options.db,
        options.config,
        duplicateLedgerRows,
        {
          etherscanApiKey: options.etherscanApiKey,
          drpcApiKey: options.drpcApiKey,
          trongridApiKey: options.trongridApiKey,
          etherscanLimiter: options.etherscanLimiter,
          tronLimiter: options.tronLimiter,
          runBudget: options.runBudget,
          scanBudget: options.scanBudget,
          captureLimit: MAX_SCAN_PHASE_BALANCE_CAPTURES,
          signal: options.signal,
          chainRpcs: options.chainRpcs,
          assetPriceUsd,
          latestRows: buildLatestBlacklistRows([...duplicateLedgerRows, ...latestKnownRepairRows]),
        },
      );
      return {
        insertedRows: 0,
        enrichCounters: { attempted: 0, succeeded: 0, failed: 0 },
        currentBalanceCacheCounters,
      };
    }
    return {
      insertedRows: 0,
      enrichCounters: { attempted: 0, succeeded: 0, failed: 0 },
      currentBalanceCacheCounters: {
        updated: 0,
        failed: 0,
        skippedDueBudget: 0,
        budgetExhausted: false,
        deferredToDebt: 0,
      },
    };
  }

  const priceAssetId = getBlacklistPriceAssetId(options.config.stablecoin);
  const assetPriceUsd = priceAssetId
    ? await fetchBlacklistAssetPriceFromCache(options.db, options.config.stablecoin)
    : null;
  const eventTimePriceContext = priceAssetId
    ? await loadEventTimePriceContextBatch(
        options.db,
        [priceAssetId],
        undefined,
        Math.min(...newRows.map((row) => row.timestamp)),
        undefined,
        { signal: options.signal, windowWaitLimitMs },
      )
    : undefined;

  const enrichCounters = await enrichRowBalances({
    rows: newRows,
    config: options.config,
    etherscanApiKey: options.etherscanApiKey,
    drpcApiKey: options.drpcApiKey,
    chainRpcs: options.chainRpcs,
    etherscanLimiter: options.etherscanLimiter,
    runBudget: options.runBudget,
    signal: options.signal,
    eventTimePriceContext,
    explorerAllowed: options.explorerAllowed,
  });

  for (const row of newRows) {
    if (row.amount_native != null && row.amount_usd_at_event == null) {
      const eventPrice = resolveBlacklistEventTimePrice(options.config.stablecoin, row.timestamp, eventTimePriceContext);
      row.amount_usd_at_event = computeBlacklistAmountUsdAtEvent(options.config.stablecoin, row.amount_native, eventPrice);
    }
    if (shouldSuppressAsMirrorZero(row.stablecoin, row.event_type, row.amount_native, row.amount_source)) {
      row.suppression_reason = "circle_mirror_zero_balance";
      row.amount_status = "permanently_unavailable";
    }
  }
  logWorkerEventArgs("handler", "info",
    `[sync-blacklist] enrichRowBalances (${options.chainLabel}): attempted=${enrichCounters.attempted} succeeded=${enrichCounters.succeeded} failed=${enrichCounters.failed}`,
  );

  // A late row whose address also has an event ahead of the cursor is part of that ordinary sequence.
  const freshAddresses = new Set(newRows.filter((row) => !isReread(row))
    .map((row) => canonicalBlacklistAddress(row.chain_id, row.address)));
  const isLate = (row: BlacklistRow) =>
    isReread(row) && !freshAddresses.has(canonicalBlacklistAddress(row.chain_id, row.address));
  // Any other late row may precede stored ones, so the debt lane settles its address from the full stored
  // history. No later scan retries it: the debt must exist before the row does.
  const lateRows = filterCacheRepairLedgerRows(newRows.filter(isLate));
  if (lateRows.length > 0) await enqueueCurrentBalanceDebt(options.db, lateRows, windowWaitLimitMs, options.signal);
  const insertedRows = await insertBlacklistRows(options.db, newRows, options.signal, windowWaitLimitMs);
  const ledgerRows = newRows.filter((row) => row.suppression_reason == null && !isLate(row));
  const duplicateLedgerRows = filterCacheRepairLedgerRows(duplicateRows);
  const latestKnownRepairRows = await fetchLatestKnownRepairRows(options.db, duplicateLedgerRows, options.signal, windowWaitLimitMs);
  const cacheSyncRows = [...ledgerRows, ...duplicateLedgerRows];
  const latestLedgerRows = [
    ...buildCurrentBalanceSnapshotRows(ledgerRows),
    ...buildLatestBlacklistRows([...duplicateLedgerRows, ...latestKnownRepairRows]),
  ];
  const currentBalanceCacheCounters = await syncCurrentBalanceCacheForRows(
    options.db,
    options.config,
    cacheSyncRows,
    {
      etherscanApiKey: options.etherscanApiKey,
      drpcApiKey: options.drpcApiKey,
      trongridApiKey: options.trongridApiKey,
      etherscanLimiter: options.etherscanLimiter,
      tronLimiter: options.tronLimiter,
      runBudget: options.runBudget,
      scanBudget: options.scanBudget,
      captureLimit: MAX_SCAN_PHASE_BALANCE_CAPTURES,
      signal: options.signal,
      chainRpcs: options.chainRpcs,
      assetPriceUsd,
      latestRows: latestLedgerRows,
    },
  );

  return {
    insertedRows,
    enrichCounters,
    currentBalanceCacheCounters,
  };
}
