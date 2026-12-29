import type { TelegramCallbackQuery } from "../common/types";
import type { TelegramChatMemberUpdated } from "./telegram-webhook-group-welcome";

export interface TelegramWebhookUpdate {
  update_id?: number;
  message?: {
    chat?: {
      id?: number;
      username?: string;
      type?: "private" | "group" | "supergroup" | "channel" | string;
    };
    from?: {
      id?: number;
      username?: string;
    };
    /** Set when an anonymous group admin (or a linked channel) posts as a chat. */
    sender_chat?: { id?: number };
    text?: string;
    migrate_to_chat_id?: number;
    migrate_from_chat_id?: number;
  };
  callback_query?: TelegramCallbackQuery;
}

export type TelegramWebhookUpdateWithChatMember = TelegramWebhookUpdate & {
  my_chat_member?: TelegramChatMemberUpdated;
};
