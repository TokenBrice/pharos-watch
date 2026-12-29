import { loadFollowState } from "../store/follow-state";
import { isGroupChatType } from "../common/chat";
import { buildManageAlertsKeyboard, followsNothing } from "../presentation/messages";
import { buildOnboardingKeyboard, buildSampleAlertMessage } from "../settings/setup";
import type { WebhookCommandHandler } from "./context";

/**
 * `/sample` and `?start=sample`: one example alert, taken from the public
 * samples that the formatter contract test keeps identical to real output.
 * It never reads live risk data or changes subscriptions.
 */
export const handleSample: WebhookCommandHandler = async (ctx) => {
  if (isGroupChatType(ctx.chatType) || ctx.chatType === "channel") {
    await ctx.replyToChat("Only available in private chats.");
    return;
  }
  const [subscriber, subscriptions, presetSubscriptions] = await loadFollowState(ctx.db, ctx.chatId);
  const replyMarkup = followsNothing({ subscriber, subscriptions, presetSubscriptions })
    ? buildOnboardingKeyboard({ includeSample: false, includeManageAlerts: true })
    : buildManageAlertsKeyboard("home");
  await ctx.replyToChatWithMarkup(buildSampleAlertMessage(), { replyMarkup });
};
