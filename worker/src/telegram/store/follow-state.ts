import { loadPresetSubscriptions } from "./presets";
import { loadSubscriberByChat } from "./subscribers";
import { loadSubscriptionRowsByChat } from "./subscriptions";

export function loadFollowState(db: D1Database, chatId: string) {
  return Promise.all([
    loadSubscriberByChat(db, chatId),
    loadSubscriptionRowsByChat(db, chatId),
    loadPresetSubscriptions(db, chatId),
  ]);
}
