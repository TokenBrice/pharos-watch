import {
  formatConsolidatedMessage,
  buildAlertReplyMarkup,
  resolveAlertLinkPreviewOptions,
  splitMessage,
  type AlertVia,
  type ConsolidatedAlerts,
  type FewerBaseSettings,
} from "../../../telegram/common/alerts-formatting";
import type { TelegramDeliveryInput } from "../../../telegram/delivery/jobs";
import type { TelegramAlertType } from "@shared/lib/telegram-alert-vocabulary";

type AlertAppender<T> = (alerts: ConsolidatedAlerts) => T[];

function alertTypesForConsolidated(alerts: ConsolidatedAlerts): TelegramAlertType[] {
  const types: TelegramAlertType[] = [];
  if (alerts.depegTriggered.length + alerts.depegResolved.length + alerts.depegWorsening.length > 0)
    types.push("depeg");
  if (alerts.dews.length > 0) types.push("dews");
  if (alerts.safety.length > 0) types.push("safety");
  if (alerts.reserve.length > 0) types.push("reserve");
  if ((alerts.freeze?.length ?? 0) > 0) types.push("freeze");
  return types;
}

export interface SubscriberRow {
  chat_id: string;
  last_active_at: number;
  dews_min_band: string | null;
  safety_mode: string | null;
  depeg_worsening_bps_step: number | null;
  global_depeg_worsening_bps_step?: number | null;
  quiet_hours_enabled: number | null;
  quiet_hours_start_utc: number | null;
  quiet_hours_end_utc: number | null;
  timezone: string | null;
  /** Persisted chat preference generation. Optional only for older fixtures/cache payloads. */
  preference_generation?: number;
  isGlobal: boolean;
  /** A settings/direct write explicitly owns this alert family's local policy. */
  hasLocalOverride?: boolean;
  /** Preset follows that routed this row (preset rows only), for the "Via" footer. */
  presetIds?: readonly string[];
}

export interface AlertsByChatEntry {
  lastActiveAt: number;
  alerts: ConsolidatedAlerts;
  quietHoursEnabled: boolean;
  quietHoursStartUtc: number | null;
  quietHoursEndUtc: number | null;
  timezone: string | null;
  /** Union of the follow sources that routed this chat's events. */
  via?: AlertVia;
  /** Routed depeg step / DEWS floor per `<family>:<coin>` for the Fewer button. */
  fewerBase?: Record<string, number | string | null>;
}

export interface RoutedSubscriberAlert {
  chatId: string;
  alerts: ConsolidatedAlerts;
  /** Pre-split message body; chunks below are derived from this. */
  canonicalHtml: string;
  chunks: string[];
  disableNotification: boolean;
  fewerBase?: FewerBaseSettings;
}

export function emptyAlerts(): ConsolidatedAlerts {
  return {
    dews: [],
    depegTriggered: [],
    depegResolved: [],
    depegWorsening: [],
    safety: [],
    reserve: [],
    freeze: [],
  };
}

function addAlertToChat<T extends { stablecoinId: string }>(
  alertsByChat: Map<string, AlertsByChatEntry>,
  sub: SubscriberRow,
  append: AlertAppender<T>,
  event: T,
  family?: TelegramAlertType,
): void {
  const fewerBase = family === "depeg"
    ? sub.depeg_worsening_bps_step
    : family === "dews" ? sub.dews_min_band : undefined;
  const existing = alertsByChat.get(sub.chat_id);
  if (existing) {
    existing.lastActiveAt = Math.max(existing.lastActiveAt, sub.last_active_at);
    existing.via = mergeAlertVia(existing.via, sub);
    if (fewerBase !== undefined) {
      existing.fewerBase ??= {};
      existing.fewerBase[`${family}:${event.stablecoinId}`] ??= fewerBase;
    }
    append(existing.alerts).push(event);
    return;
  }

  const alerts = emptyAlerts();
  append(alerts).push(event);
  alertsByChat.set(sub.chat_id, {
    lastActiveAt: sub.last_active_at,
    alerts,
    quietHoursEnabled: Boolean(sub.quiet_hours_enabled),
    quietHoursStartUtc: sub.quiet_hours_start_utc ?? null,
    quietHoursEndUtc: sub.quiet_hours_end_utc ?? null,
    timezone: sub.timezone ?? null,
    via: mergeAlertVia(undefined, sub),
    ...(fewerBase !== undefined ? { fewerBase: { [`${family}:${event.stablecoinId}`]: fewerBase } } : {}),
  });
}

function mergeAlertVia(via: AlertVia | undefined, sub: SubscriberRow): AlertVia {
  const presetIds = new Set(via?.presetIds ?? []);
  for (const presetId of sub.presetIds ?? []) presetIds.add(presetId);
  return {
    presetIds: [...presetIds].sort(),
    watchlist: (via?.watchlist ?? false) || (!sub.isGlobal && (sub.presetIds?.length ?? 0) === 0),
    allStablecoins: (via?.allStablecoins ?? false) || sub.isGlobal,
  };
}

export function routeAlertEvents<T extends { stablecoinId: string }>(
  events: readonly T[],
  specificSubsByStablecoin: Map<string, SubscriberRow[]>,
  globalSubscribers: readonly SubscriberRow[],
  alertsByChat: Map<string, AlertsByChatEntry>,
  append: AlertAppender<T>,
  shouldInclude: (sub: SubscriberRow, event: T) => boolean = () => true,
  /**
   * Per-coin snooze map keyed by stablecoinId. Each chat in the inner set has
   * an active `telegram_subscriptions.alert_snooze_until_ts > now` for that
   * stablecoin and must be skipped for both the specific and the global pass
   * (P1-U10). Specific rows with active snooze are already filtered out by
   * the dispatcher's subscriber-row query; this map ensures a parallel global
   * subscription does not bypass the snooze.
   */
  perCoinSnoozedByStablecoin?: ReadonlyMap<string, ReadonlySet<string>>,
  perCoinDisabledByStablecoin?: ReadonlyMap<string, ReadonlySet<string>>,
  family?: TelegramAlertType,
): void {
  for (const event of events) {
    const specificSubscribers = specificSubsByStablecoin.get(event.stablecoinId) ?? [];
    const specificChatIds = new Set(specificSubscribers.map((sub) => sub.chat_id));
    const snoozedForEvent = perCoinSnoozedByStablecoin?.get(event.stablecoinId);
    const disabledForEvent = perCoinDisabledByStablecoin?.get(event.stablecoinId);

    for (const sub of specificSubscribers) {
      if (disabledForEvent?.has(sub.chat_id)) continue;
      if (snoozedForEvent?.has(sub.chat_id)) continue;
      if (!shouldInclude(sub, event)) continue;
      addAlertToChat(alertsByChat, sub, append, event, family);
    }

    for (const sub of globalSubscribers) {
      if (specificChatIds.has(sub.chat_id)) continue;
      if (disabledForEvent?.has(sub.chat_id)) continue;
      if (snoozedForEvent?.has(sub.chat_id)) continue;
      if (!shouldInclude(sub, event)) continue;
      addAlertToChat(alertsByChat, sub, append, event, family);
    }
  }
}

function collectCoinIds(alerts: ConsolidatedAlerts): string[] {
  const ids = new Set<string>();
  for (const list of [
    alerts.dews,
    alerts.depegTriggered,
    alerts.depegResolved,
    alerts.depegWorsening,
    alerts.safety,
    alerts.reserve,
    alerts.freeze ?? [],
  ] as ReadonlyArray<ReadonlyArray<{ stablecoinId: string }>>) {
    for (const item of list) ids.add(item.stablecoinId);
  }
  return [...ids];
}

/** Keep newest-first order while formatting one chat at a time. */
export function formatPlannedSubscribers(
  alertsByChat: ReadonlyMap<string, AlertsByChatEntry>,
  resolveDisableNotification: (entry: AlertsByChatEntry) => boolean,
  blockedChats?: ReadonlySet<string>,
): TelegramDeliveryInput[] {
  const ordered = [...alertsByChat].sort(([, a], [, b]) => b.lastActiveAt - a.lastActiveAt);
  return ordered.flatMap(([chatId, entry]) => {
    if (blockedChats?.has(chatId)) return [];
    const canonicalHtml = formatConsolidatedMessage(entry.alerts, { via: entry.via ?? null });
    return expandSubscriberChunks({
      chatId,
      alerts: entry.alerts,
      canonicalHtml,
      chunks: splitMessage(canonicalHtml),
      disableNotification: resolveDisableNotification(entry),
      fewerBase: entry.fewerBase,
    });
  });
}

/**
 * Telegram chat-id convention: user IDs are positive integers and group/
 * supergroup/channel IDs are negative. Mini App `web_app` inline buttons are
 * rejected by Telegram outside private chats, so we use this heuristic to
 * decide whether `buildAlertReplyMarkup` may append the Mini App row.
 */
function isPrivateChatId(chatId: string): boolean {
  const parsed = Number(chatId);
  return Number.isFinite(parsed) && parsed > 0;
}

export function expandSubscriberChunks(sub: RoutedSubscriberAlert): TelegramDeliveryInput[] {
  const coinIds = collectCoinIds(sub.alerts);
  const families = alertTypesForConsolidated(sub.alerts);
  const privateChat = isPrivateChatId(sub.chatId);
  return sub.chunks.map((chunk, chunkIndex) => {
    const linkPreviewOptions = resolveAlertLinkPreviewOptions(sub.alerts, chunkIndex);
    const replyMarkup = buildAlertReplyMarkup(sub.alerts, chunkIndex, { privateChat, fewerBase: sub.fewerBase });
    return {
      chatId: sub.chatId,
      seq: chunkIndex,
      body: chunk,
      dedupeBody: sub.canonicalHtml,
      disableNotification: sub.disableNotification,
      disableWebPagePreview: true,
      audience: "alert",
      coinIds,
      families,
      ...(replyMarkup != null ? { replyMarkup } : {}),
      ...(linkPreviewOptions ? { linkPreviewOptions } : {}),
    };
  });
}
