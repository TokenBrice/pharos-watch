import { BLOCK_STRIKE_WINDOW_SEC } from "../common/constants";
import { logTelegramEvent } from "../common/log";
import { buildInClause, chunkArray, executeAtomicBatch } from "../../lib/db";

/**
 * Two-strike gate for blocked or definitively unreachable chats. Increments
 * the per-subscriber block counter and reports whether the disable cascade
 * should run.
 *
 * Rules:
 * - First strike: record `consecutive_block_first_at = nowSec`, count = 1, return false.
 * - Subsequent strike within `BLOCK_STRIKE_WINDOW_SEC` of first strike: count >= 2, return true.
 * - Stale first strike (older than window): reset to fresh first strike, return false.
 *
 * One UPDATE ... RETURNING evaluates the window against the stored row, so two
 * concurrent strikes for one chat cannot both read the same prior count. A
 * missing subscriber returns no row and never disables. On D1 error this
 * returns false so we never call `disableBlockedSubscriber` with stale strike
 * state.
 */
async function registerSubscriberBlockAndShouldDisable(
  db: D1Database,
  chatId: string,
  nowSec: number,
): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `UPDATE telegram_subscribers
            SET consecutive_block_count = CASE
                  WHEN consecutive_block_first_at IS NOT NULL AND ? - consecutive_block_first_at <= ?
                    THEN COALESCE(consecutive_block_count, 0) + 1
                  ELSE 1
                END,
                consecutive_block_first_at = CASE
                  WHEN consecutive_block_first_at IS NOT NULL AND ? - consecutive_block_first_at <= ?
                    THEN consecutive_block_first_at
                  ELSE ?
                END
          WHERE chat_id = ?
          RETURNING consecutive_block_count`,
      )
      .bind(nowSec, BLOCK_STRIKE_WINDOW_SEC, nowSec, BLOCK_STRIKE_WINDOW_SEC, nowSec, chatId)
      .first<{ consecutive_block_count: number }>();
    return (row?.consecutive_block_count ?? 0) >= 2;
  } catch {
    logTelegramEvent({
      message: "Failed to register block strike",
      action: "register-block-strike",
      module: "telegram-pending-lifecycle",
    });
    return false;
  }
}

export interface BlockedSubscriberCascadeResult {
  disabled: boolean;
  failed: boolean;
}

async function registerSubscriberBlockAndMaybeDisable(
  db: D1Database,
  chatId: string,
  nowSec: number,
): Promise<BlockedSubscriberCascadeResult> {
  const shouldDisable = await registerSubscriberBlockAndShouldDisable(db, chatId, nowSec);
  if (!shouldDisable) return { disabled: false, failed: false };

  if (await disableBlockedSubscriber(db, chatId)) {
    return { disabled: true, failed: false };
  }
  return { disabled: false, failed: true };
}

export async function handleBlockedChat(
  db: D1Database,
  chatId: string,
  nowSec: number,
  blockedChatsThisRun: Set<string>,
): Promise<BlockedSubscriberCascadeResult> {
  if (blockedChatsThisRun.has(chatId)) return { disabled: false, failed: false };
  blockedChatsThisRun.add(chatId);
  return registerSubscriberBlockAndMaybeDisable(db, chatId, nowSec);
}

export async function flushChatSuccessResets(
  db: D1Database,
  chatIds: Iterable<string>,
): Promise<void> {
  const unique = Array.from(new Set(chatIds));
  if (unique.length === 0) return;
  for (const chunk of chunkArray(unique)) {
    const inClause = buildInClause(chunk);
    try {
      await db
        .prepare(
          `UPDATE telegram_subscribers
              SET consecutive_block_count = 0,
                  consecutive_block_first_at = NULL
            WHERE chat_id IN (${inClause.sql})
              AND (consecutive_block_count <> 0 OR consecutive_block_first_at IS NOT NULL)`,
        )
        .bind(...inClause.binds)
        .run();
    } catch {
      logTelegramEvent({
        message: "Failed to batch reset block counts",
        action: "reset-block-count-batch",
        module: "telegram-pending-lifecycle",
        affectedChats: chunk.length,
      });
    }
  }
}

async function disableBlockedSubscriber(db: D1Database, chatId: string): Promise<boolean> {
  try {
    await executeAtomicBatch(db, [
      db
        .prepare(
          `UPDATE telegram_subscribers
              SET alert_dews=0,
                  alert_depeg=0,
                  alert_safety=0,
                  alert_launch=0,
                  alert_reserve=0,
                  alert_freeze=0,
                  global_alert_dews=0,
                  global_alert_depeg=0,
                  global_alert_safety=0,
                  global_alert_launch=0,
                  global_alert_reserve=0,
                  global_alert_freeze=0,
                  global_depeg_worsening_bps_step=NULL,
                  preference_generation=preference_generation + 1
            WHERE chat_id=?`,
        )
        .bind(chatId),
      db
        .prepare(
          `UPDATE telegram_subscriptions
              SET alert_dews=0,
                  alert_depeg=0,
                  alert_safety=0,
                  alert_launch=0,
                  alert_reserve=0,
                  alert_freeze=0
            WHERE chat_id=?`,
        )
        .bind(chatId),
      db
        .prepare("DELETE FROM telegram_preset_subscriptions WHERE chat_id=?")
        .bind(chatId),
    ]);
    return true;
  } catch {
    logTelegramEvent({
      message: "Failed to disable blocked subscriber",
      action: "disable-blocked-subscriber",
      module: "telegram-pending-lifecycle",
    });
    return false;
  }
}
