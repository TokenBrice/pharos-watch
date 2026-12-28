import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { createPacedBlacklistStatementRunner } from "../blacklist-gaps";
import { CONTRACT_CONFIGS, getBlacklistConfigByContract } from "../blacklist-contracts";
import { blacklistEventOrderSql } from "@shared/lib/blacklist-event-order";
import { computeBlacklistAmountUsdAtEvent } from "@shared/lib/blacklist";
import { createTimeoutSignal, type TimeoutSignalHandle } from "@shared/lib/timeout-signal";
import { BLACKLIST_POST_WIPE_CONTRACT } from "@shared/lib/blacklist-active-records";
import { BLACKLIST_POST_WIPE_BALANCE_PREFIX, BLACKLIST_POST_WIPE_MAX_AGE_SEC } from "../blacklist-cache-keys";
import { fetchEvmBlockHeader } from "../evm-rpc";
import { rethrowIfAborted } from "../abort";
import { logWorkerEventArgs } from "../structured-log";
import { boundedWindowWait, runWithOverloadRetry } from "../d1-overload-retry";
import { fetchEvmTokenBalance } from "./balance-providers";
import {
  CURRENT_BALANCE_DEBT_PREFIX,
  MAX_SCAN_PHASE_BALANCE_CAPTURES,
  syncCurrentBalanceCacheForRows,
  type CurrentBalanceFetchContext,
} from "./current-balance-cache";
import { blacklistRuntimeBudgetReached, blacklistSubrequestBudgetReached } from "./run-budget";
import { BLACKLIST_PUBLIC_EVENT_SQL, type BlacklistRow } from "./shared";
import { canonicalBlacklistAddress } from "@shared/lib/tron-address";
import { blacklistAddressSpellings } from "../tron-address";

const RESERVED_POST_WIPE_CAPTURES = 4;
/** Debt rows one maintenance run may retry: every config of a shard can defer its own scan overflow,
 * so the drain has to outpace one scan phase. The run's request and time budgets still bind first. */
export const MAX_DEBT_DRAIN_CAPTURES = 3 * MAX_SCAN_PHASE_BALANCE_CAPTURES;
/** Every row should be retried within one full roster cycle. */
const DEBT_BACKLOG_STALE_AGE_SEC = CRON_INTERVALS["sync-blacklist"];

/** Retry time a flush of completed work may borrow from the next stage once the debt deadline has passed. */
const COMPLETED_WORK_FLUSH_GRACE_MS = 250;

/** The debt phase ran out of time: a planned stop like a spent budget, unlike a caller abort or a D1 failure. */
function isDebtDeadlineStop(error: unknown, deadline: TimeoutSignalHandle): boolean {
  return deadline.isTimedOut() && error === deadline.signal.reason;
}

/** Persist finished work past a stop. Statements stay within one batch because both callers cap their captures. */
async function flushCompletedWork(
  db: D1Database,
  statements: D1PreparedStatement[],
  deadlineMs: number,
  callerSignal: AbortSignal | undefined,
): Promise<void> {
  // An aborted or already-past-grace run still gets its one best-effort flush, never a retry.
  const flushDeadlineMs = deadlineMs + COMPLETED_WORK_FLUSH_GRACE_MS;
  if (callerSignal?.aborted === true || Date.now() >= flushDeadlineMs) {
    await db.batch(statements);
    return;
  }
  await runWithOverloadRetry(() => db.batch(statements), 3, callerSignal, {
    ...boundedWindowWait(deadlineMs),
    deadlineMs: flushDeadlineMs,
  });
}

async function refreshPostWipeBalances(
  db: D1Database,
  context: CurrentBalanceFetchContext,
  limit: number,
  deadline: TimeoutSignalHandle,
  callerSignal: AbortSignal | undefined,
): Promise<number> {
  const config = getBlacklistConfigByContract("ethereum", BLACKLIST_POST_WIPE_CONTRACT);
  if (!config || blacklistRuntimeBudgetReached(context.runBudget) || blacklistSubrequestBudgetReached(context.runBudget)) {
    return 0;
  }
  const candidates = await db.prepare(`SELECT blacklist_events.id, blacklist_events.address,
      blacklist_events.block_number, blacklist_events.timestamp
    FROM blacklist_events
    LEFT JOIN cache AS snapshot ON snapshot.key = ? || blacklist_events.id
    WHERE blacklist_events.event_type = 'destroy'
      AND blacklist_events.stablecoin = 'USDT' AND blacklist_events.chain_id = 'ethereum'
      AND COALESCE(LOWER(blacklist_events.contract_address), '') = ?
      AND ${BLACKLIST_PUBLIC_EVENT_SQL}
      AND blacklist_events.id = (
        SELECT current_event.id FROM blacklist_events AS current_event
        WHERE current_event.stablecoin = 'USDT' AND current_event.chain_id = 'ethereum'
          AND LOWER(current_event.address) = LOWER(blacklist_events.address)
          AND COALESCE(LOWER(current_event.contract_address), '') = ?
          AND current_event.suppression_reason IS NULL
          AND current_event.event_type IN ('destroy', 'unblacklist')
        ORDER BY ${blacklistEventOrderSql("DESC")}, id ASC LIMIT 1
      )
    ORDER BY snapshot.updated_at, blacklist_events.timestamp, blacklist_events.id LIMIT ?`)
    .bind(BLACKLIST_POST_WIPE_BALANCE_PREFIX, BLACKLIST_POST_WIPE_CONTRACT, BLACKLIST_POST_WIPE_CONTRACT, limit)
    .all<Pick<BlacklistRow, "id" | "address" | "block_number" | "timestamp">>();
  if (!candidates.results.length) return 0;

  const cursor = await db.prepare(`SELECT MAX(last_block, COALESCE(cursor_value, 0)) AS committed_block
    FROM blacklist_sync_state WHERE config_key = ? AND (cursor_kind IS NULL OR cursor_kind = 'evm_block')`)
    .bind(config.configKey).first<number>("committed_block");
  if (cursor == null || !Number.isSafeInteger(cursor) || cursor <= 0) return 0;

  const { deadlineMs, subrequestBudget } = context.runBudget;
  const headerOptions = {
    chainRpcs: context.chainRpcs, signal: context.signal, deadlineMs, maxRetries: 0, excludeSupplementalRpc: true,
    minTimestampSec: Math.floor(Date.now() / 1000) - BLACKLIST_POST_WIPE_MAX_AGE_SEC,
    minBlockNumber: Math.min(...candidates.results.map((row) => row.block_number)),
    beforeRequest: () => {
      if (blacklistSubrequestBudgetReached(context.runBudget)) return false;
      subrequestBudget.count++;
      return true;
    },
  };
  const finalized = cursor >= headerOptions.minBlockNumber
    ? await fetchEvmBlockHeader(config.chain.chainId, "finalized", headerOptions) : null;
  const header = finalized && finalized.number > cursor
    ? await fetchEvmBlockHeader(config.chain.chainId, cursor, headerOptions) : finalized;
  const observedAtSec = Math.floor(Date.now() / 1000);
  const pin = finalized && header && header.number === Math.min(cursor, finalized.number) &&
    finalized.timestamp <= observedAtSec && header.timestamp <= finalized.timestamp &&
    observedAtSec - header.timestamp <= BLACKLIST_POST_WIPE_MAX_AGE_SEC ? {
    chainId: config.chain.chainId, header, finalized, observedAtSec, maxAgeSec: BLACKLIST_POST_WIPE_MAX_AGE_SEC,
  } : null;

  let attempted = 0;
  const writes: D1PreparedStatement[] = [];
  let threw = false;
  try {
    for (const row of candidates.results) {
      if (blacklistRuntimeBudgetReached(context.runBudget) || blacklistSubrequestBudgetReached(context.runBudget)) break;
      let amount: number | null = null;
      if (pin && pin.header.number >= row.block_number && pin.header.timestamp >= row.timestamp) {
        attempted++;
        amount = await fetchEvmTokenBalance(config, row.address, pin.header.number, context.etherscanApiKey,
          context.drpcApiKey, context.etherscanLimiter, subrequestBudget, context.signal, context.chainRpcs,
          { finalizedPin: pin, deadlineMs });
      }
      const attemptedAt = Math.floor(Date.now() / 1000);
      const amountUsd = amount != null && Number.isFinite(amount) && amount >= 0
        ? computeBlacklistAmountUsdAtEvent(config.stablecoin, amount) : null;
      const value = amountUsd == null || !pin ? "null" : JSON.stringify({ amountUsd,
        blockNumber: pin.header.number, blockHash: pin.header.hash, observedAt: pin.header.timestamp });
      writes.push(db.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = CASE
          WHEN json_extract(excluded.value, '$.blockNumber') >= COALESCE(
            json_extract(CASE WHEN json_valid(cache.value) THEN cache.value END, '$.blockNumber'), 0)
            OR json_extract(CASE WHEN json_valid(cache.value) THEN cache.value END, '$.blockNumber') > ?
          THEN excluded.value ELSE cache.value END,
          updated_at = MAX(cache.updated_at, excluded.updated_at)`)
        .bind(`${BLACKLIST_POST_WIPE_BALANCE_PREFIX}${row.id}`, value, attemptedAt, cursor));
    }
  } catch (error) {
    if (!isDebtDeadlineStop(error, deadline)) {
      threw = true;
      throw error;
    }
  } finally {
    // Persist completed captures even on abort or later balance failure without
    // letting a secondary flush error mask the primary exception.
    if (writes.length > 0) {
      if (threw) {
        try {
          await flushCompletedWork(db, writes, deadlineMs, callerSignal);
        } catch {
          // Preserve the primary exception from the try block.
        }
      } else {
        await flushCompletedWork(db, writes, deadlineMs, callerSignal);
      }
    }
  }
  return attempted;
}

export interface CurrentBalanceDebtProgress {
  /** Debt rows left after the pass, including provider-gated rows. */
  pending: number;
  /** Debt rows retired by the pass. */
  drained: number;
  /** Longest wait since a remaining row was queued or last retried; null when none remain. */
  oldestAgeSec: number | null;
  /** Why the remaining backlog needs attention; null while the next run can retry all of it. */
  warning: "backlog-stale" | "backlog-exceeds-drain-cap" | null;
}

/** Telemetry only: an unreadable backlog reports null and never fails the repair stage. */
async function readDebtBacklog(db: D1Database, signal?: AbortSignal) {
  try {
    return await db.prepare(`SELECT COUNT(*) AS pending, MIN(updated_at) AS oldest FROM cache
      WHERE key GLOB '${CURRENT_BALANCE_DEBT_PREFIX}*'`).first<{ pending: number; oldest: number | null }>();
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", "[sync-blacklist] Current-balance debt backlog read failed:", error);
    return null;
  }
}

export async function reconcileCurrentBalanceDebt(
  db: D1Database,
  context: CurrentBalanceFetchContext,
  circuits: { tronGridAllowed: boolean },
): Promise<CurrentBalanceDebtProgress | null> {
  const before = await readDebtBacklog(db, context.signal);
  await drainCurrentBalanceDebt(db, context, circuits);
  const after = await readDebtBacklog(db, context.signal);
  if (!before || !after) return null;
  const oldestAgeSec = after.oldest == null ? null : Math.max(0, Math.floor(Date.now() / 1000) - after.oldest);
  const warning = oldestAgeSec != null && oldestAgeSec > DEBT_BACKLOG_STALE_AGE_SEC ? "backlog-stale"
    : after.pending > MAX_DEBT_DRAIN_CAPTURES ? "backlog-exceeds-drain-cap" : null;
  if (warning) {
    logWorkerEventArgs("lib", "warn",
      `[sync-blacklist] Current-balance debt ${warning}: ${after.pending} row(s) pending, oldest ${oldestAgeSec}s`);
  }
  return { pending: after.pending, drained: Math.max(0, before.pending - after.pending), oldestAgeSec, warning };
}

async function drainCurrentBalanceDebt(
  db: D1Database,
  callerContext: CurrentBalanceFetchContext,
  circuits: { tronGridAllowed: boolean },
): Promise<void> {
  // The next maintenance stages own the time past this deadline, so no D1 wait or retry here may cross it.
  const { deadlineMs } = callerContext.runBudget;
  const deadline = createTimeoutSignal({
    timeoutMs: Math.max(0, deadlineMs - Date.now()),
    timeoutReason: new DOMException("Current-balance debt deadline reached", "TimeoutError"),
    parentSignal: callerContext.signal,
  });
  try {
    await drainCurrentBalanceDebtUntil(db, callerContext, circuits, deadline);
  } catch (error) {
    if (!isDebtDeadlineStop(error, deadline)) throw error;
  } finally {
    deadline.dispose();
  }
}

async function drainCurrentBalanceDebtUntil(
  db: D1Database,
  callerContext: CurrentBalanceFetchContext,
  circuits: { tronGridAllowed: boolean },
  deadline: TimeoutSignalHandle,
): Promise<void> {
  const { deadlineMs } = callerContext.runBudget;
  const callerSignal = callerContext.signal;
  const context = {
    ...callerContext,
    signal: deadline.signal,
    runBudget: { ...callerContext.runBudget, windowWaitLimitMs: deadlineMs },
  };
  const windowWait = boundedWindowWait(deadlineMs);
  const eligibleConfigKeys = CONTRACT_CONFIGS
    .filter((config) => config.chain.type !== "tron" || circuits.tronGridAllowed)
    .map((config) => config.configKey);
  if (eligibleConfigKeys.length === 0) return;
  // Apply provider gates before the limit so blocked debt cannot starve eligible work.
  // One JSON bind avoids D1's parameter cap as the registry grows.
  const candidates = await runWithOverloadRetry(
    () => db.prepare(`SELECT events.* FROM cache AS debt
    JOIN blacklist_events AS events ON events.id = debt.value
    WHERE debt.key GLOB '${CURRENT_BALANCE_DEBT_PREFIX}*'
      AND events.config_key IN (SELECT value FROM json_each(?))
    ORDER BY debt.updated_at, debt.key LIMIT ?`)
      .bind(JSON.stringify(eligibleConfigKeys), MAX_DEBT_DRAIN_CAPTURES).all<BlacklistRow>(),
    3,
    context.signal,
    windowWait,
  );
  // Post-wipe refreshes use the slots a scan-sized debt batch leaves spare, plus a small reserve.
  const debt = candidates.results ?? [];
  const postWipeLimit = Math.max(RESERVED_POST_WIPE_CAPTURES, MAX_SCAN_PHASE_BALANCE_CAPTURES - debt.length);
  const postWipeAttempts = await refreshPostWipeBalances(db, context, postWipeLimit, deadline, callerSignal);
  // Each history read scans its config's events, so space them out; the provider call between two reads counts.
  const runHistoryRead = createPacedBlacklistStatementRunner({
    idleUntilMs: deadlineMs, signal: context.signal,
  });
  const seen = new Set<string>();
  const rotations: D1PreparedStatement[] = [];
  let threw = false;
  try {
    for (const row of debt.slice(0, MAX_DEBT_DRAIN_CAPTURES - postWipeAttempts)) {
      if (blacklistRuntimeBudgetReached(context.runBudget) || blacklistSubrequestBudgetReached(context.runBudget)) break;
      const identity = `${row.config_key}:${canonicalBlacklistAddress(row.chain_id, row.address)}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const config = CONTRACT_CONFIGS.find((candidate) => candidate.configKey === row.config_key);
      if (!config) continue;
      const addressSpellings = await blacklistAddressSpellings(row.chain_id, row.address);
      const history = await runHistoryRead(() => runWithOverloadRetry(
        // Pacing and retry waits may end on the deadline, where a read could no longer lead to a capture.
        async () => blacklistRuntimeBudgetReached(context.runBudget) ? null : db.prepare(`SELECT * FROM blacklist_events
        WHERE config_key = ? AND (LOWER(address) IN (?, ?) OR address = ?) AND suppression_reason IS NULL
        ORDER BY ${blacklistEventOrderSql("ASC")}`)
          .bind(config.configKey, ...addressSpellings).all<BlacklistRow>(),
        3,
        context.signal,
        windowWait,
      ));
      if (!history) break;
      const capture = await syncCurrentBalanceCacheForRows(db, config, history.results ?? [],
        { ...context, reconcilingDebt: true });
      // Rows the budget cut off were never tried: keep their age and their place at the head.
      if (capture.budgetExhausted || capture.skippedDueBudget > 0) break;
      // Rotate unresolved/provider-failed work behind untouched debt. No TTL.
      // One read covers the address, so its sibling rows must not fill the next run's slots.
      const siblings = new Set([row.id, ...(history.results ?? []).map((event) => event.id)]);
      rotations.push(db.prepare(`UPDATE cache SET updated_at = ? WHERE key IN (
          SELECT '${CURRENT_BALANCE_DEBT_PREFIX}' || value FROM json_each(?))`)
        .bind(Math.floor(Date.now() / 1000), JSON.stringify([...siblings])));
    }
  } catch (error) {
    if (!isDebtDeadlineStop(error, deadline)) {
      threw = true;
      throw error;
    }
  } finally {
    // Persist completed rotations even on abort or later failure so head rows
    // do not starve the debt tail; never mask the primary exception.
    if (rotations.length > 0) {
      if (threw) {
        try {
          await flushCompletedWork(db, rotations, deadlineMs, callerSignal);
        } catch {
          // Preserve the primary exception from the try block.
        }
      } else {
        await flushCompletedWork(db, rotations, deadlineMs, callerSignal);
      }
    }
  }
}
