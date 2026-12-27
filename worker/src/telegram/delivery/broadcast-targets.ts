import {
  ACTIVE_PRESET_FLAGS_SQL,
  ACTIVE_SUBSCRIPTION_FLAGS_SQL,
  TELEGRAM_ALERT_PERSISTENCE,
} from "@shared/lib/telegram-alert-families";
import type { TelegramBroadcastScope } from "@shared/lib/telegram-broadcast-contract";
import { splitMessage } from "../common/alerts-formatting";
import type { TelegramDeliveryInput } from "./jobs";

function broadcastTargetsSql(scope: TelegramBroadcastScope): string {
  const globalPredicate = Object.values(TELEGRAM_ALERT_PERSISTENCE)
    .map((spec) => `s.${spec.globalColumn} = 1`)
    .join(" OR ");
  const globalSubscriberPredicate = Object.values(TELEGRAM_ALERT_PERSISTENCE)
    .map((spec) => `${spec.globalColumn} = 1`)
    .join(" OR ");

  return scope === "global-subscribers"
    ? `SELECT chat_id FROM telegram_subscribers
        WHERE ${globalSubscriberPredicate}
        ORDER BY chat_id`
    : scope === "deliverable-watchers"
      ? `SELECT s.chat_id
           FROM telegram_subscribers s
          WHERE ${globalPredicate}
             OR EXISTS (
               SELECT 1 FROM telegram_subscriptions
                WHERE chat_id = s.chat_id
                  AND (${ACTIVE_SUBSCRIPTION_FLAGS_SQL})
             )
             OR EXISTS (
               SELECT 1 FROM telegram_preset_subscriptions
                WHERE chat_id = s.chat_id
                  AND (${ACTIVE_PRESET_FLAGS_SQL})
             )
          ORDER BY s.chat_id`
      : `SELECT chat_id FROM telegram_subscribers ORDER BY chat_id`;
}

/** Count the whole audience, returning only a bounded ordered sample to the Worker. */
export async function summarizeBroadcastTargets(
  db: D1Database,
  scope: TelegramBroadcastScope,
  canaryChatId: string | null,
  sampleSize: number,
) {
  const { results } = await db.prepare(`
    WITH targets AS (${broadcastTargetsSql(scope)}),
    counts AS (SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE chat_id IS NOT ?) AS fleet FROM targets)
    SELECT total, fleet, chat_id FROM counts
      LEFT JOIN (SELECT chat_id FROM targets ORDER BY chat_id LIMIT ?) ON TRUE
     ORDER BY chat_id
  `).bind(canaryChatId, sampleSize).all<{ total: number; fleet: number; chat_id: string | null }>();
  const counts = results[0];
  if (!counts) throw new Error("Broadcast target counts unavailable");
  return {
    total: counts.total,
    fleet: counts.fleet,
    sample: results.flatMap(({ chat_id }) => chat_id == null ? [] : [chat_id]),
  };
}

export interface TelegramBroadcastJobPayload {
  messageHtml: string;
  scope: TelegramBroadcastScope;
  /** The canary chat already received the message synchronously. */
  excludeChatId?: string;
}

/**
 * One fan-out page of an admin broadcast job: the scope's chats after the
 * cursor, every chunk of the message, notice audience (no snooze/quiet-hours
 * gate, no duplicate suppression).
 */
export async function buildBroadcastJobPage(ctx: {
  db: D1Database;
  payload: TelegramBroadcastJobPayload;
  cursor: string | null;
  limit: number;
}): Promise<{ deliveries: TelegramDeliveryInput[]; nextCursor: string | null }> {
  // One extra row tells whether another page follows.
  const rows = await ctx.db.prepare(`SELECT chat_id FROM (${broadcastTargetsSql(ctx.payload.scope)})
    WHERE chat_id > ? ORDER BY chat_id LIMIT ?`)
    .bind(ctx.cursor ?? "", ctx.limit + 1).all<{ chat_id: string }>();
  const after = rows.results.map((row) => row.chat_id);
  const page = after.slice(0, ctx.limit);
  const chunks = splitMessage(ctx.payload.messageHtml);
  const deliveries = page
    .filter((chatId) => chatId !== ctx.payload.excludeChatId)
    .flatMap((chatId) => chunks.map((chunk, seq): TelegramDeliveryInput => ({
      chatId,
      seq,
      body: chunk,
      disableWebPagePreview: true,
      audience: "notice",
      families: ["adminBroadcast"],
    })));
  return {
    deliveries,
    nextCursor: after.length > ctx.limit ? page[page.length - 1]! : null,
  };
}
