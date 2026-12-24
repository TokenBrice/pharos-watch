import { OPS_UI_ORIGIN } from "@shared/lib/runtime-origins";
import { TELEGRAM_MESSAGE_CHUNK_LIMIT } from "@shared/lib/telegram-delivery-policy";
import { z } from "zod";
import { getCache, setCache } from "../lib/db-cache";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import {
  deliverOperatorAlert,
  escapeOperatorAlertHtml as escapeHtml,
  type OperatorTelegramCreds as TelegramCreds,
} from "./cron-sentinel-rules";
import type { OperatorWatchSection } from "./operator-watch-types";

/**
 * Single authority for operator Telegram alerting policy (ADR-32 / R5):
 * - Severity tiering (P1 24/7 page, P2 daytime action card, P3 09:00 silent digest)
 * - Europe/Paris quiet hours (22:00-07:30 local) with morning flush
 * - Plain-language non-developer Operator message cards and /admin/ deep links
 * - Shared D1 queues for overnight P2 deferral and P3 daily digest batching
 */
export type OperatorAlertTier = "P1" | "P2" | "P3";

const OPERATOR_ALERT_TIMEZONE = "Europe/Paris";
const OPERATOR_QUIET_START_MINUTE = 22 * 60;
const OPERATOR_QUIET_END_MINUTE = 7 * 60 + 30;
const OPERATOR_DIGEST_MINUTE = 9 * 60;
const OPERATOR_DIGEST_WINDOW_END_MINUTE = 11 * 60;
export const OPERATOR_STANDING_MIN_AGE_SEC = 6 * 3600;

export const OPERATOR_P2_QUEUE_KEY = "operator-alert:p2-queue:v1";
export const OPERATOR_DIGEST_QUEUE_KEY = "operator-alert:digest-queue:v1";
const OPERATOR_DIGEST_LAST_DAY_KEY = "operator-alert:digest-last-day:v1";
const OPERATOR_DIGEST_RETRY_KEY = "operator-alert:digest-retry:v1";
const DIGEST_OVERFLOW_KEY = "digest:overflow";

const MAX_QUEUED_ITEMS = 40;
const MAX_DIGEST_LINES = 14;

export const OPERATOR_ADMIN_URLS = {
  triage: `${OPS_UI_ORIGIN}/admin/`,
  crons: `${OPS_UI_ORIGIN}/admin/crons/`,
  pipeline: `${OPS_UI_ORIGIN}/admin/pipeline/`,
  comms: `${OPS_UI_ORIGIN}/admin/comms/`,
  apiKeys: `${OPS_UI_ORIGIN}/admin-api/`,
} as const;

export interface OperatorLocalClock {
  date: string;
  hour: number;
  minute: number;
  minutesOfDay: number;
}

const parisFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: OPERATOR_ALERT_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function getOperatorLocalClock(nowSec: number): OperatorLocalClock {
  const parts = parisFormatter.formatToParts(new Date(nowSec * 1000));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "00";
  const year = value("year");
  const month = value("month");
  const day = value("day");
  const rawHour = Number(value("hour"));
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const rawMinute = Number(value("minute"));
  const minute = Number.isFinite(rawMinute) ? rawMinute : 0;
  return {
    date: `${year}-${month}-${day}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
  };
}

/** True during 22:00-07:29 Europe/Paris; P2 alerts hold until 07:30 local. */
export function isOperatorQuietHours(nowSec: number): boolean {
  const { minutesOfDay } = getOperatorLocalClock(nowSec);
  return minutesOfDay >= OPERATOR_QUIET_START_MINUTE || minutesOfDay < OPERATOR_QUIET_END_MINUTE;
}

function isOperatorDigestDue(nowSec: number, lastSentDay: string | null): boolean {
  const clock = getOperatorLocalClock(nowSec);
  return clock.minutesOfDay >= OPERATOR_DIGEST_MINUTE
    && clock.minutesOfDay < OPERATOR_DIGEST_WINDOW_END_MINUTE
    && lastSentDay !== clock.date;
}

/** Single mapping from freshness-watchdog (section, id) to operator alert tier. */
export function classifyFreshnessConditionTier(
  section: OperatorWatchSection,
  id: string,
): OperatorAlertTier {
  switch (section) {
    case "producer":
    case "dependency":
    case "probe":
    case "daily-lane":
    case "canary":
      return "P1";
    case "supply":
      return id === "availability" || id === "snapshot-overdue" || id === "charts-history" ? "P1" : "P2";
    case "fx-rates":
      return id.startsWith("fx-regime-shift-confirmed") ? "P2" : "P1";
    case "producer-quality":
      return id === "yield-supplemental-family-degraded" ? "P3" : "P2";
    case "safety-publication":
    case "detail-write":
    case "blacklist-config":
    case "mint-burn-config":
    case "api-key-expiry":
    case "psi-daily-coverage":
      return "P2";
  }
}

export interface OperatorSectionGuidance {
  area: string;
  title: string;
  publicImpact: string;
  owner: string;
  adminUrl: string;
}

export const OPERATOR_SECTION_GUIDANCE: Record<OperatorWatchSection, OperatorSectionGuidance> = {
  producer: {
    area: "Pipeline",
    title: "Stale data producers",
    publicImpact: "Public pages or API caches are behind schedule.",
    owner: "Engineering / coding agent (check failing cron runs).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
  },
  dependency: {
    area: "Pipeline",
    title: "Downstream feed still stale",
    publicImpact: "Dependent signal (e.g. DEWS) has not caught up after upstream recovered.",
    owner: "Engineering / coding agent (inspect cron dependency chain).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
  },
  probe: {
    area: "API Outage",
    title: "Public API endpoints failing",
    publicImpact: "Users or integrators may see failing API responses.",
    owner: "Engineering / coding agent (inspect failing probe paths now).",
    adminUrl: OPERATOR_ADMIN_URLS.triage,
  },
  "daily-lane": {
    area: "Pricing",
    title: "Daily pricing lane missed slot",
    publicImpact: "Daily benchmark or FX reference did not publish on schedule.",
    owner: "Engineering / coding agent (check daily pricing cron).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
  },
  canary: {
    area: "Integrity",
    title: "Data integrity canary failed",
    publicImpact: "Core published data failed an invariant check.",
    owner: "Engineering / coding agent (inspect canary failure details).",
    adminUrl: OPERATOR_ADMIN_URLS.triage,
  },
  "fx-rates": {
    area: "FX Rates",
    title: "FX reference feed degraded",
    publicImpact: "Non-USD peg prices may be stale or running on cached fallback.",
    owner: "Engineering / coding agent (check FX provider quota or fallback).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "safety-publication": {
    area: "Safety Scores",
    title: "Safety Score publication held",
    publicImpact: "Public scores stay live on last accepted run; subscriber grade alerts pause.",
    owner: "Engineering / coding agent (inspect V9 hold reason codes).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "detail-write": {
    area: "Cache",
    title: "Coin detail cache write failed",
    publicImpact: "Affected coin detail page may serve an older cached snapshot.",
    owner: "Engineering / coding agent (check detail cache write reason).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
  },
  supply: {
    area: "Supply",
    title: "Supply integrity finding",
    publicImpact: "Published supply is held/carried or drifted on named coins; check breadth.",
    owner: "Coding agent to verify feed; Operator call if coin needs waiver/delist.",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "producer-quality": {
    area: "Feed Quality",
    title: "Producer coverage regression",
    publicImpact: "Partial coverage drop on yield or measured execution; core site stays live.",
    owner: "Engineering / coding agent (inspect upstream adapter coverage).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "psi-daily-coverage": {
    area: "PSI",
    title: "Daily PSI sample coverage low",
    publicImpact: "Yesterday's daily Stability Index had fewer samples than expected.",
    owner: "Engineering / coding agent (check stability-index cron gaps).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
  },
  "blacklist-config": {
    area: "Blacklist",
    title: "Blacklist tracker stalled",
    publicImpact: "Freeze/blacklist events for named chain/token are behind safe head.",
    owner: "Engineering / coding agent (check chain RPC / sync-blacklist).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "mint-burn-config": {
    area: "Mint/Burn",
    title: "Mint/Burn tracker stuck",
    publicImpact: "Extended-lane mint/burn flows for named token are not advancing.",
    owner: "Engineering / coding agent (check sync-mint-burn-extended cursor).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
  },
  "api-key-expiry": {
    area: "API keys",
    title: "Partner API key expires within 14 days",
    publicImpact: "The holder loses API access on the expiry date.",
    owner: "Operator: agree with the holder on renewal or wind-down, then extend the key or let it lapse.",
    adminUrl: OPERATOR_ADMIN_URLS.apiKeys,
  },
};

export function formatCompactAge(ageSec: number | null | undefined): string {
  if (ageSec == null || !Number.isFinite(ageSec) || ageSec < 0) return "unknown";
  const rounded = Math.round(ageSec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.round(rounded / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours >= 48) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
  }
  return remMins > 0 ? `${hours}h ${String(remMins).padStart(2, "0")}m` : `${hours}h`;
}

export function formatCompactUsd(amount: number | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "n/a";
  const abs = Math.abs(amount);
  const sign = amount < 0 ? "-" : "";
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${Math.round(abs / 1_000)}K`;
  return `${sign}$${Math.round(abs)}`;
}

export function formatCompactTokens(amount: number | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "n/a";
  const abs = Math.abs(amount);
  if (abs >= 1_000_000_000) return `${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(abs / 1_000).toFixed(1)}K`;
  return abs.toFixed(0);
}

function truncatePlainText(text: string, maxChars: number): string {
  if (maxChars <= 1) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end -= 1;
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`;
}

export interface OperatorCardInput {
  tier: "P1" | "P2" | "resolved";
  area: string;
  headline: string;
  details: readonly string[];
  publicImpact?: string;
  owner?: string;
  adminUrl: string;
}

export function formatOperatorAlertCard(input: OperatorCardInput): string {
  const badge = input.tier === "P1"
    ? `🔴 <b>[P1 · ${escapeHtml(input.area)}] ${escapeHtml(input.headline)}</b>`
    : input.tier === "P2"
      ? `🟠 <b>[P2 · ${escapeHtml(input.area)}] ${escapeHtml(input.headline)}</b>`
      : `✅ <b>[Resolved · ${escapeHtml(input.area)}] ${escapeHtml(input.headline)}</b>`;

  const footerLines = [
    ...(input.publicImpact ? [`• <b>Public impact:</b> ${escapeHtml(input.publicImpact)}`] : []),
    ...(input.owner ? [`• <b>Owner:</b> ${escapeHtml(input.owner)}`] : []),
    `• <b>Open:</b> ${escapeHtml(input.adminUrl)}`,
  ];
  const headerAndFooterLen = badge.length + footerLines.reduce((sum, line) => sum + line.length + 1, 0) + 16;
  const detailBudget = Math.max(120, TELEGRAM_MESSAGE_CHUNK_LIMIT - headerAndFooterLen);
  const detailLines: string[] = [];
  let used = 0;
  for (let i = 0; i < input.details.length; i += 1) {
    const raw = input.details[i]!;
    const remaining = input.details.length - i - 1;
    const moreSuffix = remaining > 0 ? `\n• +${remaining} more` : "";
    const prefix = "• ";
    const escaped = `${prefix}${escapeHtml(raw)}`;
    if (used + escaped.length + 1 + moreSuffix.length <= detailBudget) {
      detailLines.push(escaped);
      used += escaped.length + 1;
      continue;
    }
    if (detailLines.length === 0) {
      const trimmed = truncatePlainText(raw, Math.max(32, detailBudget - prefix.length - moreSuffix.length - 8));
      detailLines.push(`${prefix}${escapeHtml(trimmed)}`);
    }
    const hidden = input.details.length - detailLines.length;
    if (hidden > 0) detailLines.push(`• +${hidden} more`);
    break;
  }

  return [badge, ...detailLines, ...footerLines].join("\n");
}

const OperatorQueuedItemSchema = z.object({
  key: z.string().min(1),
  source: z.string().min(1),
  area: z.string().min(1),
  headline: z.string().min(1),
  details: z.array(z.string()).max(12),
  publicImpact: z.string().optional(),
  owner: z.string().optional(),
  adminUrl: z.string().min(1),
  queuedAtSec: z.number().int().nonnegative(),
  freshnessKey: z.string().min(1).optional(),
}).strict();

const OperatorQueuePayloadSchema = z.object({
  version: z.literal(1),
  items: z.array(OperatorQueuedItemSchema).max(MAX_QUEUED_ITEMS),
}).strict();

export type OperatorQueuedItem = z.infer<typeof OperatorQueuedItemSchema>;

export interface OperatorStandingItem {
  label: string;
  ageSec: number;
}

type ReadQueueResult =
  | { ok: true; items: OperatorQueuedItem[] }
  | { ok: false; reason: "operator-alert-queue-invalid" };

async function readQueue(db: D1Database, key: string, signal?: AbortSignal): Promise<ReadQueueResult> {
  const row = await getCache(db, key, signal, undefined, { waitOutResourceWindow: true });
  if (row == null) return { ok: true, items: [] };
  const parsed = parseJsonObjectWithSchema(row.value, OperatorQueuePayloadSchema);
  if (!parsed) return { ok: false, reason: "operator-alert-queue-invalid" };
  return { ok: true, items: parsed.items };
}

async function writeQueue(
  db: D1Database,
  key: string,
  items: readonly OperatorQueuedItem[],
  signal?: AbortSignal,
): Promise<void> {
  const bounded = items.slice(0, MAX_QUEUED_ITEMS);
  await setCache(db, key, JSON.stringify({ version: 1, items: bounded }), signal, { waitOutResourceWindow: true });
}

export async function enqueueOperatorQueueItem(
  db: D1Database,
  queueKey: typeof OPERATOR_P2_QUEUE_KEY | typeof OPERATOR_DIGEST_QUEUE_KEY,
  item: OperatorQueuedItem,
  signal?: AbortSignal,
): Promise<{ enqueued: boolean; overflow: boolean; queueInvalid: boolean }> {
  const read = await readQueue(db, queueKey, signal);
  if (!read.ok) return { enqueued: false, overflow: false, queueInvalid: true };
  const filtered = read.items.filter((entry) => entry.key !== item.key);
  if (filtered.length < MAX_QUEUED_ITEMS) {
    filtered.push(item);
    await writeQueue(db, queueKey, filtered, signal);
    return { enqueued: true, overflow: false, queueInvalid: false };
  }
  if (queueKey === OPERATOR_P2_QUEUE_KEY) {
    // Never silently drop older P2 raises: leave the overflow item uncommitted so it retries after flush.
    return { enqueued: false, overflow: true, queueInvalid: false };
  }
  // For P3 daily digest notices, preserve existing items and fold overflow into a single rollup line.
  const withoutOverflow = filtered.filter((entry) => entry.key !== DIGEST_OVERFLOW_KEY);
  const existingOverflow = filtered.find((entry) => entry.key === DIGEST_OVERFLOW_KEY);
  const prevMatch = existingOverflow?.details[0]?.match(/^(\d+) additional/);
  const priorCount = prevMatch ? Number(prevMatch[1]) : 0;
  const kept = withoutOverflow.slice(0, MAX_QUEUED_ITEMS - 1);
  const droppedNow = Math.max(1, (withoutOverflow.length - kept.length) + 1);
  const totalDropped = priorCount + droppedNow;
  kept.push({
    key: DIGEST_OVERFLOW_KEY,
    source: "digest-overflow",
    area: "Ops Digest",
    headline: "Additional P3 notices truncated",
    details: [`${totalDropped} additional P3 notice(s) occurred after the daily digest queue reached capacity.`],
    adminUrl: OPERATOR_ADMIN_URLS.triage,
    queuedAtSec: item.queuedAtSec,
  });
  await writeQueue(db, queueKey, kept, signal);
  return { enqueued: true, overflow: true, queueInvalid: false };
}

export async function flushOperatorP2Queue(params: {
  db: D1Database;
  nowSec: number;
  creds: TelegramCreds | null;
  /** Currently active freshness keys; stale-overnight freshness items that already recovered are pruned. */
  activeFreshnessKeys?: ReadonlySet<string>;
  signal?: AbortSignal;
}): Promise<{
  sent: number;
  pruned: number;
  pending: number;
  deliveryFailed: boolean;
  credentialsMissing: boolean;
  queueInvalid: boolean;
  sentFreshnessKeys: string[];
}> {
  const read = await readQueue(params.db, OPERATOR_P2_QUEUE_KEY, params.signal);
  if (!read.ok) {
    return { sent: 0, pruned: 0, pending: 0, deliveryFailed: false, credentialsMissing: false, queueInvalid: true, sentFreshnessKeys: [] };
  }
  const items = read.items;
  if (items.length === 0) {
    return { sent: 0, pruned: 0, pending: 0, deliveryFailed: false, credentialsMissing: false, queueInvalid: false, sentFreshnessKeys: [] };
  }

  const active = params.activeFreshnessKeys;
  const liveItems = active
    ? items.filter((item) => item.freshnessKey == null || active.has(item.freshnessKey))
    : items;
  const pruned = items.length - liveItems.length;
  if (pruned > 0) {
    await writeQueue(params.db, OPERATOR_P2_QUEUE_KEY, liveItems, params.signal);
  }
  if (liveItems.length === 0) {
    return { sent: 0, pruned, pending: 0, deliveryFailed: false, credentialsMissing: false, queueInvalid: false, sentFreshnessKeys: [] };
  }
  if (isOperatorQuietHours(params.nowSec)) {
    return { sent: 0, pruned, pending: liveItems.length, deliveryFailed: false, credentialsMissing: false, queueInvalid: false, sentFreshnessKeys: [] };
  }
  if (!params.creds) {
    return { sent: 0, pruned, pending: liveItems.length, deliveryFailed: false, credentialsMissing: true, queueInvalid: false, sentFreshnessKeys: [] };
  }

  let sent = 0;
  const remaining: OperatorQueuedItem[] = [];
  const sentFreshnessKeys: string[] = [];
  let deliveryFailed = false;
  for (let i = 0; i < liveItems.length; i += 1) {
    const item = liveItems[i]!;
    const text = formatOperatorAlertCard({
      tier: "P2",
      area: item.area,
      headline: item.headline,
      details: item.details,
      publicImpact: item.publicImpact,
      owner: item.owner,
      adminUrl: item.adminUrl,
    });
    const delivery = await deliverOperatorAlert(params.creds, text, params.signal);
    if (!delivery.ok) {
      deliveryFailed = true;
      remaining.push(...liveItems.slice(i));
      break;
    }
    sent += 1;
    if (item.freshnessKey) sentFreshnessKeys.push(item.freshnessKey);
  }
  if (sent > 0) {
    await writeQueue(params.db, OPERATOR_P2_QUEUE_KEY, remaining, params.signal);
  }
  return { sent, pruned, pending: remaining.length, deliveryFailed, credentialsMissing: false, queueInvalid: false, sentFreshnessKeys };
}

function formatOperatorDailyDigest(params: {
  date: string;
  queuedItems: readonly OperatorQueuedItem[];
  standingItems: readonly OperatorStandingItem[];
}): string {
  const header = `📋 <b>[Daily Ops Digest · ${escapeHtml(params.date)}]</b>`;
  const footer = `• <b>Open:</b> ${escapeHtml(OPERATOR_ADMIN_URLS.triage)}`;
  const blocks: string[] = [header];
  let remainingChars = TELEGRAM_MESSAGE_CHUNK_LIMIT - header.length - footer.length - 16;

  const appendSection = (heading: string, lines: string[], moreLabel: string, extraHidden = 0) => {
    if (lines.length === 0 && extraHidden === 0) return;
    if (remainingChars <= heading.length + 40) return;
    const kept: string[] = [];
    let used = heading.length + 1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const hidden = (lines.length - i - 1) + extraHidden;
      const moreLine = hidden > 0 ? `\n• +${hidden} more ${moreLabel}` : "";
      if (used + line.length + 1 + moreLine.length > remainingChars) {
        break;
      }
      kept.push(line);
      used += line.length + 1;
    }
    const rest = (lines.length - kept.length) + extraHidden;
    if (rest > 0) kept.push(`• +${rest} more ${moreLabel}`);
    if (kept.length > 0) {
      const block = `${heading}\n${kept.join("\n")}`;
      blocks.push(block);
      remainingChars -= block.length + 2;
    }
  };

  if (params.queuedItems.length > 0) {
    const overflowEntry = params.queuedItems.find((item) => item.key === DIGEST_OVERFLOW_KEY);
    const overflowMatch = overflowEntry?.details[0]?.match(/^(\d+) additional/);
    const overflowCount = overflowMatch ? Number(overflowMatch[1]) : 0;
    const normalItems = params.queuedItems.filter((item) => item.key !== DIGEST_OVERFLOW_KEY);
    const rendered = normalItems.slice(0, MAX_DIGEST_LINES).map((item) => {
      const detail = item.details[0] ? ` — ${truncatePlainText(item.details[0], 140)}` : "";
      return `• <b>${escapeHtml(item.area)}:</b> ${escapeHtml(truncatePlainText(item.headline, 80))}${escapeHtml(detail)}`;
    });
    const extraHidden = Math.max(0, normalItems.length - rendered.length) + overflowCount;
    appendSection("<b>Notices (past 24h)</b>", rendered, "queued notices", extraHidden);
  }
  if (params.standingItems.length > 0) {
    const rendered = params.standingItems.slice(0, MAX_DIGEST_LINES).map((item) =>
      `• ${escapeHtml(truncatePlainText(item.label, 140))} <i>(open ${formatCompactAge(item.ageSec)})</i>`);
    const extraHidden = Math.max(0, params.standingItems.length - rendered.length);
    appendSection("<b>Still open (&gt;6h)</b>", rendered, "open conditions", extraHidden);
  }
  blocks.push(footer);
  return blocks.join("\n\n");
}

export async function flushOperatorDailyDigest(params: {
  db: D1Database;
  nowSec: number;
  creds: TelegramCreds | null;
  standingItems: readonly OperatorStandingItem[];
  signal?: AbortSignal;
}): Promise<{
  sent: boolean;
  skippedEmpty: boolean;
  itemCount: number;
  deliveryFailed: boolean;
  pending: boolean;
  credentialsMissing: boolean;
  queueInvalid: boolean;
}> {
  const [lastDayRow, retryDayRow] = await Promise.all([
    getCache(params.db, OPERATOR_DIGEST_LAST_DAY_KEY, params.signal, undefined, { waitOutResourceWindow: true }),
    getCache(params.db, OPERATOR_DIGEST_RETRY_KEY, params.signal, undefined, { waitOutResourceWindow: true }),
  ]);
  const lastSentDay = lastDayRow?.value?.trim() || null;
  const retryDay = retryDayRow?.value?.trim() || null;
  const clock = getOperatorLocalClock(params.nowSec);
  const today = clock.date;
  const hasUnresolvedRetry = retryDay !== null && retryDay !== lastSentDay;
  const windowDue = isOperatorDigestDue(params.nowSec, lastSentDay);
  if (!windowDue && !hasUnresolvedRetry) {
    return { sent: false, skippedEmpty: false, itemCount: 0, deliveryFailed: false, pending: false, credentialsMissing: false, queueInvalid: false };
  }
  const read = await readQueue(params.db, OPERATOR_DIGEST_QUEUE_KEY, params.signal);
  if (!read.ok) {
    return { sent: false, skippedEmpty: false, itemCount: 0, deliveryFailed: false, pending: true, credentialsMissing: false, queueInvalid: true };
  }
  const queuedItems = read.items;
  const totalCount = queuedItems.length + params.standingItems.length;
  const markDaySent = windowDue || clock.minutesOfDay >= OPERATOR_DIGEST_MINUTE;
  if (totalCount === 0) {
    await Promise.all([
      ...(markDaySent ? [setCache(params.db, OPERATOR_DIGEST_LAST_DAY_KEY, today, params.signal, { waitOutResourceWindow: true })] : []),
      ...(retryDay ? [setCache(params.db, OPERATOR_DIGEST_RETRY_KEY, "", params.signal, { waitOutResourceWindow: true })] : []),
    ]);
    return { sent: false, skippedEmpty: true, itemCount: 0, deliveryFailed: false, pending: false, credentialsMissing: false, queueInvalid: false };
  }
  // Carry failed retry debt across Paris midnight without waking overnight; preserve pending=true.
  if (hasUnresolvedRetry && !windowDue && isOperatorQuietHours(params.nowSec)) {
    return { sent: false, skippedEmpty: false, itemCount: totalCount, deliveryFailed: false, pending: true, credentialsMissing: !params.creds, queueInvalid: false };
  }
  if (!params.creds) {
    if (!retryDay) {
      await setCache(params.db, OPERATOR_DIGEST_RETRY_KEY, today, params.signal, { waitOutResourceWindow: true });
    }
    return { sent: false, skippedEmpty: false, itemCount: totalCount, deliveryFailed: false, pending: true, credentialsMissing: true, queueInvalid: false };
  }
  const text = formatOperatorDailyDigest({
    date: today,
    queuedItems,
    standingItems: params.standingItems,
  });
  const delivery = await deliverOperatorAlert(params.creds, text, params.signal, { disableNotification: true });
  if (!delivery.ok) {
    if (!retryDay) {
      await setCache(params.db, OPERATOR_DIGEST_RETRY_KEY, today, params.signal, { waitOutResourceWindow: true });
    }
    return { sent: false, skippedEmpty: false, itemCount: totalCount, deliveryFailed: true, pending: true, credentialsMissing: false, queueInvalid: false };
  }
  await Promise.all([
    writeQueue(params.db, OPERATOR_DIGEST_QUEUE_KEY, [], params.signal),
    ...(markDaySent ? [setCache(params.db, OPERATOR_DIGEST_LAST_DAY_KEY, today, params.signal, { waitOutResourceWindow: true })] : []),
    ...(retryDay ? [setCache(params.db, OPERATOR_DIGEST_RETRY_KEY, "", params.signal, { waitOutResourceWindow: true })] : []),
  ]);
  return { sent: true, skippedEmpty: false, itemCount: totalCount, deliveryFailed: false, pending: false, credentialsMissing: false, queueInvalid: false };
}
