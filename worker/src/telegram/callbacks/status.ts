import { WORKER_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isGroupChatType } from "../common/chat";
import { sendAuditedTelegramReply } from "../delivery/replies";
import { buildCoinStatusKeyboard, buildStatusMessage } from "../presentation/messages";
import { loadCoinDirectFollowState, loadStatusForCoin } from "../presentation/status";
import { callbackChatType, runReadOnlyCoinCallback, type CallbackHandler } from "./_shared";

/** `status:<id>` (and the retired `why:`/`coverage:` buttons) send the coin's status card. */
export const handleStatusCallback: CallbackHandler = async ({ db, botToken, cb, chatId, parsed, answerCallback }) => {
  const chatType = callbackChatType(cb);
  await runReadOnlyCoinCallback({
    botToken,
    cb,
    parsed,
    ackText: "Status sent.",
    answerCallback,
    send: async (id, isPrivateChat) => {
      const symbol = TRACKED_META_BY_ID.get(id)?.symbol ?? id;
      const [status, directFollow] = await Promise.all([
        loadStatusForCoin(db, id),
        loadCoinDirectFollowState(db, chatId, id),
      ]);
      const replyMarkup = buildCoinStatusKeyboard(id, symbol, {
        includeMiniAppButton: isPrivateChat,
        isGroup: isGroupChatType(chatType),
        alreadyFollowed: directFollow.available && directFollow.followed,
      });
      return sendAuditedTelegramReply(db, chatId, buildStatusMessage(symbol, status), botToken, {
        ...(replyMarkup ? { replyMarkup } : {}),
        actionDetail: "callback_status",
      });
    },
  });
};
