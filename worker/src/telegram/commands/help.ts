import { helpMessageForChat } from "../presentation/help";
import { buildManageAlertsKeyboard } from "../presentation/messages";
import { replyWithOptionalMiniApp, type WebhookCommandHandler } from "./context";

export const handleHelp: WebhookCommandHandler = async (ctx) => {
  await replyWithOptionalMiniApp(ctx, helpMessageForChat(ctx.chatType), buildManageAlertsKeyboard());
};
