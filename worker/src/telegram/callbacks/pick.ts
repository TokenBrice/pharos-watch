import { coinIdHash, PICK_TICKER_PATTERN } from "../presentation/pick";
import { decodeSubscribeTypes } from "../common/button-data";
import { formatCoinPayload } from "@shared/lib/telegram-mini-app-payloads";
import { editMessage } from "../delivery/telegram";
import { escapeHtml } from "../common/html";
import { resolveTicker, type ResolvedCoin } from "../common/alerts-parser";
import { recordTelegramUsageEvent } from "../store/usage-analytics";
import { applySubscribeIntent, applyUnsubscribeIntent } from "../store/presets";
import { loadSubscriptionsByIds } from "../store/subscriptions";
import { isGroupChatType } from "../common/chat";
import {
  buildCoinStatusKeyboard,
  buildMiniAppOnlyKeyboard,
  buildStatusMessage,
  buildSubscriptionSummaryMessage,
  buildUnsubscribeNoopKeyboard,
  buildUnsubscribeNoopMessage,
  buildUnsubscribeSuccessMessage,
} from "../presentation/messages";
import { loadCoinDirectFollowState, loadStatusForCoin } from "../presentation/status";
import { sendAuditedTelegramReply } from "../delivery/replies";
import {
  callbackChatType,
  callbackUsername,
  requireAdminForMutatingCallback,
  type CallbackHandler,
} from "./_shared";

function resolvePickedCoin(ticker: string | undefined, hash: string | undefined, scope: "tracked" | "subscribable"): ResolvedCoin | null {
  if (!ticker || !PICK_TICKER_PATTERN.test(ticker) || !hash || !/^[0-9a-f]{8}$/.test(hash)) return null;
  const resolution = resolveTicker(ticker, scope);
  if (resolution.status === "not_found") return null;
  const matches = resolution.matches.filter((coin) => coinIdHash(coin.id) === hash);
  return matches.length === 1 ? matches[0]! : null;
}

export const handlePickCallback: CallbackHandler = async (ctx) => {
  const { db, botToken, cb, chatId, parsed, answerCallback } = ctx;
  const [, op, ...rest] = parsed.parts;
  const subscribe = op === "su" ? decodeSubscribeTypes(rest.shift()) : null;
  const coin = (op === "st" || op === "un" || subscribe) && rest.length === 2
    ? resolvePickedCoin(rest[0], rest[1], op === "su" ? "subscribable" : "tracked")
    : null;
  if (!coin) {
    await answerCallback({ text: "This button is out of date. Send the command again." });
    return;
  }
  const chatType = callbackChatType(cb);
  const isPrivate = chatType === "private";

  if (op === "st") {
    // Keep `pick:st` buttons intact so the user can inspect multiple ambiguous candidates.
    const [status, directFollow] = await Promise.all([
      loadStatusForCoin(db, coin.id),
      loadCoinDirectFollowState(db, chatId, coin.id),
    ]);
    const replyMarkup = buildCoinStatusKeyboard(coin.id, coin.symbol, {
      includeMiniAppButton: isPrivate,
      isGroup: isGroupChatType(chatType),
      alreadyFollowed: directFollow.available && directFollow.followed,
    });
    await sendAuditedTelegramReply(db, chatId, buildStatusMessage(coin.symbol, status), botToken, {
      ...(replyMarkup ? { replyMarkup } : {}),
      actionDetail: "callback_pick",
    });
    await answerCallback({ text: coin.symbol });
    return;
  }

  if (!(await requireAdminForMutatingCallback(db, botToken, cb, chatId))) return;

  const stripPickButtons = async (): Promise<void> => {
    const messageId = cb.message?.message_id;
    if (messageId == null) return;
    await editMessage(chatId, messageId, escapeHtml(`Selected ${coin.symbol}.`), botToken, {
      disableWebPagePreview: true,
      replyMarkup: { inline_keyboard: [] },
    });
  };

  if (subscribe) {
    await applySubscribeIntent(db, {
      chatId,
      username: callbackUsername(cb),
      alertTypes: subscribe.alertTypes,
      directStablecoinIds: [coin.id],
      depegWorseningBpsStep: subscribe.depegStep,
    });
    await recordTelegramUsageEvent(db, {
      eventType: "subscribe",
      actionDetail: "coin",
      outcome: "success",
    });
    await stripPickButtons();
    const message = buildSubscriptionSummaryMessage(
      "Updated subscriptions.",
      await loadSubscriptionsByIds(db, chatId, [coin.id]),
    );
    await sendAuditedTelegramReply(db, chatId, message, botToken, {
      actionDetail: "callback_pick",
      ...(isPrivate
        ? { replyMarkup: buildMiniAppOnlyKeyboard(`Manage ${coin.symbol}`, formatCoinPayload(coin.id)) }
        : {}),
    });
    await answerCallback({ text: "Followed." });
    return;
  }

  // `pick:un`: verify a direct row actually exists before claiming removal.
  const existing = await loadSubscriptionsByIds(db, chatId, [coin.id]);
  if (existing.length > 0) {
    await applyUnsubscribeIntent(db, { chatId, directStablecoinIds: [coin.id] });
    await recordTelegramUsageEvent(db, {
      eventType: "unsubscribe",
      actionDetail: "coin",
      outcome: "success",
    });
    await stripPickButtons();
    await sendAuditedTelegramReply(db, chatId, buildUnsubscribeSuccessMessage([coin]), botToken, {
      actionDetail: "callback_pick",
    });
    await answerCallback({ text: "Removed." });
    return;
  }

  await stripPickButtons();
  const noopMarkup = buildUnsubscribeNoopKeyboard([coin], chatType);
  await sendAuditedTelegramReply(db, chatId, buildUnsubscribeNoopMessage([coin], chatType), botToken, {
    actionDetail: "callback_pick",
    ...(noopMarkup ? { replyMarkup: noopMarkup } : {}),
  });
  await answerCallback({ text: "Not followed directly." });
};
