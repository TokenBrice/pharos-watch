import { OPS_UI_ORIGIN } from "@shared/lib/runtime-origins";
import { TELEGRAM_MESSAGE_CHUNK_LIMIT } from "@shared/lib/telegram-delivery-policy";
import { z } from "zod";
import type { OverloadRetryOptions } from "../lib/d1-overload-retry";
import { getCache, setCache } from "../lib/db-cache";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import {
  deliverOperatorAlert,
  escapeOperatorAlertHtml as escapeHtml,
  type OperatorTelegramCreds as TelegramCreds,
} from "./cron-sentinel-rules";
import type { OperatorWatchCondition, OperatorWatchSection } from "./operator-watch-types";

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

export interface OperatorSectionGuidance {
  area: string;
  title: string;
  publicImpact: string;
  owner: string;
  adminUrl: string;
}

export interface OperatorWatchDescriptor extends OperatorSectionGuidance {
  raisedTitle: string;
  recoveredTitle: string;
  /** Producer keys are bare job names; every other section prefixes `<section>:`. */
  keyStyle: "bare" | "prefixed";
  classifyTier: (id: string, condition?: Pick<OperatorWatchCondition, "severity">) => OperatorAlertTier;
  /** True for generation-keyed entry-only events whose disappearance is not recovery. */
  isEntryOnlyId?: (id: string) => boolean;
}

/**
 * Single typed descriptor table for every freshness-watchdog watch section:
 * alert tiering, card guidance, raised/recovered section headings, key style,
 * and entry-only event semantics. Key order defines rendered alert card order.
 */
export const OPERATOR_WATCHES: Record<OperatorWatchSection, OperatorWatchDescriptor> = {
  producer: {
    area: "Pipeline",
    title: "Stale data producers",
    publicImpact: "Public pages or API caches are behind schedule.",
    owner: "Engineering / coding agent (check failing cron runs).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
    raisedTitle: "Stale producers",
    recoveredTitle: "Recovered producers",
    keyStyle: "bare",
    classifyTier: () => "P1",
  },
  "detail-write": {
    area: "Cache",
    title: "Coin detail cache write failed",
    publicImpact: "Affected coin detail page may serve an older cached snapshot.",
    owner: "Engineering / coding agent (check detail cache write reason).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
    raisedTitle: "Detail cache write failures",
    recoveredTitle: "Detail cache writes recovered",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
  dependency: {
    area: "Pipeline",
    title: "Downstream feed still stale",
    publicImpact: "Dependent signal (e.g. DEWS) has not caught up after upstream recovered.",
    owner: "Engineering / coding agent (inspect cron dependency chain).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
    raisedTitle: "Dependency still stale after root recovery",
    recoveredTitle: "Dependency caught up",
    keyStyle: "prefixed",
    classifyTier: () => "P1",
  },
  "safety-publication": {
    area: "Safety Scores",
    title: "Safety Score publication held",
    publicImpact: "Public scores stay live on last accepted run; subscriber grade alerts pause.",
    owner: "Engineering / coding agent (inspect V9 hold reason codes).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "Safety Score publication held",
    recoveredTitle: "Safety Score publication released",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
  supply: {
    area: "Supply",
    title: "Supply integrity finding",
    publicImpact: "Published supply is held/carried or drifted on named coins; check breadth.",
    owner: "Coding agent to verify feed; Operator call if coin needs waiver/delist.",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "Supply integrity findings",
    recoveredTitle: "Supply integrity recovered",
    keyStyle: "prefixed",
    classifyTier: (id) => (id === "availability" || id === "snapshot-overdue" || id === "charts-history" ? "P1" : "P2"),
  },
  canary: {
    area: "Integrity",
    title: "Data integrity canary failed",
    publicImpact: "Core published data failed an invariant check.",
    owner: "Engineering / coding agent (inspect canary failure details).",
    adminUrl: OPERATOR_ADMIN_URLS.triage,
    raisedTitle: "Canary findings raised",
    recoveredTitle: "Canary findings recovered",
    keyStyle: "prefixed",
    // Only an explicit `degraded` waits for daytime; a missing cohort or absent severity still pages.
    classifyTier: (_id, condition) => (condition?.severity === "degraded" ? "P2" : "P1"),
  },
  probe: {
    area: "API Outage",
    title: "Public API endpoints failing",
    publicImpact: "Users or integrators may see failing API responses.",
    owner: "Engineering / coding agent (inspect failing probe paths now).",
    adminUrl: OPERATOR_ADMIN_URLS.triage,
    raisedTitle: "Probe paths persistently failing",
    recoveredTitle: "Probe paths recovered",
    keyStyle: "prefixed",
    classifyTier: () => "P1",
  },
  "fx-rates": {
    area: "FX Rates",
    title: "FX reference feed degraded",
    publicImpact: "Non-USD peg prices may be stale or running on cached fallback.",
    owner: "Engineering / coding agent (check FX provider quota or fallback).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "FX rate publication degraded",
    recoveredTitle: "FX rate publication recovered",
    keyStyle: "prefixed",
    // Review expiry is a registry chore with 48h notice, never a reason to wake the operator.
    classifyTier: (id) =>
      (id.startsWith("fx-regime-shift-confirmed") || id.startsWith("pricing-review-expiry:") ? "P2" : "P1"),
    isEntryOnlyId: (id) =>
      id.startsWith("fx-regime-shift-confirmed:") || id.startsWith("fx-reference-regression:"),
  },
  "daily-lane": {
    area: "Pricing",
    title: "Daily pricing lane missed slot",
    publicImpact: "Daily benchmark or FX reference did not publish on schedule.",
    owner: "Engineering / coding agent (check daily pricing cron).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
    raisedTitle: "Daily pricing lanes incomplete",
    recoveredTitle: "Daily pricing lanes complete",
    keyStyle: "prefixed",
    classifyTier: () => "P1",
  },
  "producer-quality": {
    area: "Feed Quality",
    title: "Producer coverage regression",
    publicImpact: "Partial coverage drop on yield or measured execution; core site stays live.",
    owner: "Engineering / coding agent (inspect upstream adapter coverage).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "Producer quality regressions",
    recoveredTitle: "Producer quality recovered",
    keyStyle: "prefixed",
    classifyTier: (id) => (id === "yield-supplemental-family-degraded" ? "P3" : "P2"),
  },
  "psi-daily-coverage": {
    area: "PSI",
    title: "Daily PSI sample coverage low",
    publicImpact: "Yesterday's daily Stability Index had fewer samples than expected.",
    owner: "Engineering / coding agent (check stability-index cron gaps).",
    adminUrl: OPERATOR_ADMIN_URLS.crons,
    raisedTitle: "Daily PSI sample coverage low",
    recoveredTitle: "Daily PSI sample coverage restored",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
  "blacklist-config": {
    area: "Blacklist",
    title: "Blacklist tracker stalled",
    publicImpact: "Freeze/blacklist events for named chain/token are behind safe head.",
    owner: "Engineering / coding agent (check chain RPC / sync-blacklist).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "Stale blacklist configs",
    recoveredTitle: "Blacklist configs recovered",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
  "mint-burn-config": {
    area: "Mint/Burn",
    title: "Mint/Burn tracker stuck",
    publicImpact: "Extended-lane mint/burn flows for named token are not advancing.",
    owner: "Engineering / coding agent (check sync-mint-burn-extended cursor).",
    adminUrl: OPERATOR_ADMIN_URLS.pipeline,
    raisedTitle: "Stuck mint/burn configs",
    recoveredTitle: "Mint/burn configs recovered",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
  "api-key-expiry": {
    area: "API keys",
    title: "Partner API key expires within 14 days",
    publicImpact: "The holder loses API access on the expiry date.",
    owner: "Operator: agree with the holder on renewal or wind-down, then extend the key or let it lapse.",
    adminUrl: OPERATOR_ADMIN_URLS.apiKeys,
    raisedTitle: "Partner API keys expiring within 14 days",
    recoveredTitle: "Partner API keys extended, revoked or expired",
    keyStyle: "prefixed",
    classifyTier: () => "P2",
  },
};

export const OPERATOR_WATCH_SECTIONS = Object.keys(OPERATOR_WATCHES) as readonly OperatorWatchSection[];

/** Single mapping from freshness-watchdog (section, id, severity) to operator alert tier. */
export function classifyFreshnessConditionTier(
  section: OperatorWatchSection,
  id: string,
  condition?: Pick<OperatorWatchCondition, "severity">,
): OperatorAlertTier {
  return OPERATOR_WATCHES[section].classifyTier(id, condition);
}

export function operatorWatchConditionKey(condition: Pick<OperatorWatchCondition, "section" | "id">): string {
  return OPERATOR_WATCHES[condition.section].keyStyle === "bare"
    ? condition.id
    : `${condition.section}:${condition.id}`;
}

export function operatorWatchSectionOfKey(key: string): OperatorWatchSection {
  const colonIdx = key.indexOf(":");
  if (colonIdx <= 0) return "producer";
  const prefix = key.slice(0, colonIdx);
  if (Object.prototype.hasOwnProperty.call(OPERATOR_WATCHES, prefix)) {
    const candidate = prefix as OperatorWatchSection;
    if (OPERATOR_WATCHES[candidate].keyStyle === "prefixed") return candidate;
  }
  return "producer";
}

export function operatorWatchIdOfKey(key: string, section: OperatorWatchSection): string {
  return OPERATOR_WATCHES[section].keyStyle === "bare" ? key : key.slice(section.length + 1);
}

export function isEntryOnlyWatchCondition(section: OperatorWatchSection, id: string): boolean {
  return OPERATOR_WATCHES[section].isEntryOnlyId?.(id) === true;
}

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
  tier?: OperatorAlertTier;
}

const STANDING_TIER_RANK: Record<OperatorAlertTier, number> = { P1: 0, P2: 1, P3: 2 };
const UNTIERED_STANDING_RANK = 3;

/** Severity first, then oldest first, so truncation always hides the least urgent conditions. */
function compareStandingItems(left: OperatorStandingItem, right: OperatorStandingItem): number {
  const rank = (item: OperatorStandingItem) =>
    item.tier ? STANDING_TIER_RANK[item.tier] : UNTIERED_STANDING_RANK;
  return rank(left) - rank(right) || right.ageSec - left.ageSec;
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

async function enqueueOperatorQueueItem(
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
  let remainingChars = TELEGRAM_MESSAGE_CHUNK_LIMIT - header.length - footer.length - 16;

  const buildSection = (heading: string, lines: string[], moreLabel: string, extraHidden = 0): string | null => {
    if (lines.length === 0 && extraHidden === 0) return null;
    if (remainingChars <= heading.length + 40) return null;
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
    if (kept.length === 0) return null;
    const block = `${heading}\n${kept.join("\n")}`;
    remainingChars -= block.length + 2;
    return block;
  };

  // Open conditions claim the character budget first: P3 notices must never crowd out an open P1.
  let standingBlock: string | null = null;
  if (params.standingItems.length > 0) {
    const rendered = [...params.standingItems].sort(compareStandingItems).slice(0, MAX_DIGEST_LINES).map((item) =>
      `• ${item.tier ? `[${item.tier}] ` : ""}${escapeHtml(truncatePlainText(item.label, 140))} <i>(open ${formatCompactAge(item.ageSec)})</i>`);
    const extraHidden = Math.max(0, params.standingItems.length - rendered.length);
    standingBlock = buildSection("<b>Still open (&gt;6h)</b>", rendered, "open conditions", extraHidden);
  }
  let noticesBlock: string | null = null;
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
    noticesBlock = buildSection("<b>Notices (past 24h)</b>", rendered, "queued notices", extraHidden);
  }
  return [header, noticesBlock, standingBlock, footer].filter((block) => block != null).join("\n\n");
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

export interface WatchdogStateCodec<T> {
  key: string;
  parse: (raw: string | null | undefined) => T;
  serialize?: (state: T) => string;
  retry?: OverloadRetryOptions;
  signal?: AbortSignal;
}

export interface WatchdogStateHandle<T> {
  readonly state: T;
  readonly raw: string | null;
  readonly updatedAt: number | null;
  write: (next: T) => Promise<boolean>;
}

/**
 * Shared D1 cache-state reader/writer for operator watchdogs. Preserves exact
 * cache keys and skips no-op writes when the serialized payload is unchanged.
 */
export async function readWriteWatchdogState<T>(
  db: D1Database,
  codec: WatchdogStateCodec<T>,
): Promise<WatchdogStateHandle<T>> {
  const row = await getCache(db, codec.key, codec.signal, undefined, codec.retry);
  const raw = row?.value ?? null;
  const state = codec.parse(raw);
  let lastSavedRaw = raw;
  const serialize = codec.serialize ?? ((value: T) => JSON.stringify(value));
  return {
    state,
    raw,
    updatedAt: row?.updatedAt ?? null,
    async write(next: T): Promise<boolean> {
      const serialized = serialize(next);
      if (serialized === lastSavedRaw) return false;
      await setCache(db, codec.key, serialized, codec.signal, codec.retry);
      lastSavedRaw = serialized;
      return true;
    },
  };
}

export interface OperatorAlertPlanItem {
  tier: OperatorAlertTier;
  /** Pre-rendered card or lazy renderer for immediate P1/P2 Telegram delivery. */
  renderCard?: () => string;
  /** Queued item for P3 daily digest batching or P2 quiet-hours deferral. */
  queueItem?: OperatorQueuedItem;
  /** Optional cooldown clock for immediate delivery (P1 or daytime P2). */
  cooldown?: {
    lastSentAtSec: number | null;
    cooldownSec: number;
    /** Optional D1 cache key to update with `String(nowSec)` after successful send. */
    cacheKey?: string;
    retry?: OverloadRetryOptions;
  };
  /** Optional silent delivery flag. */
  disableNotification?: boolean;
  /** When true, P2 quiet-hours deferral also requires operator credentials. */
  requireCredsForQueue?: boolean;
}

export type OperatorAlertPlanOutcome =
  | { status: "sent" }
  | { status: "queued-digest"; overflow: boolean }
  | { status: "deferred-quiet-hours" }
  | { status: "cooldown" }
  | { status: "credentials-missing" }
  | { status: "delivery-failed"; errorClass?: string }
  | { status: "queue-full" }
  | { status: "queue-invalid" };

/**
 * Shared alert router for operator watchdogs: enforces P3 digest queueing,
 * P2 Europe/Paris quiet-hours deferral, per-tier cooldown clocks, and
 * Telegram delivery without mutating caller state on failure.
 */
export async function dispatchOperatorAlertPlan(params: {
  db: D1Database;
  nowSec: number;
  creds: TelegramCreds | null;
  item: OperatorAlertPlanItem;
  signal?: AbortSignal;
}): Promise<OperatorAlertPlanOutcome> {
  const { db, nowSec, creds, item, signal } = params;
  if (item.tier === "P3") {
    if (!item.queueItem) throw new Error("P3 operator alert plan requires queueItem");
    const enqueue = await enqueueOperatorQueueItem(db, OPERATOR_DIGEST_QUEUE_KEY, item.queueItem, signal);
    if (enqueue.enqueued) return { status: "queued-digest", overflow: enqueue.overflow };
    return { status: "queue-invalid" };
  }

  if (item.tier === "P2" && isOperatorQuietHours(nowSec)) {
    if (item.requireCredsForQueue && !creds) return { status: "credentials-missing" };
    if (!item.queueItem) throw new Error("P2 quiet-hours operator alert plan requires queueItem");
    const enqueue = await enqueueOperatorQueueItem(db, OPERATOR_P2_QUEUE_KEY, item.queueItem, signal);
    if (enqueue.enqueued) return { status: "deferred-quiet-hours" };
    return { status: enqueue.queueInvalid ? "queue-invalid" : "queue-full" };
  }

  if (item.cooldown) {
    const lastSentAt = item.cooldown.lastSentAtSec;
    if (lastSentAt != null && Number.isFinite(lastSentAt) && nowSec - lastSentAt < item.cooldown.cooldownSec) {
      return { status: "cooldown" };
    }
  }
  if (!creds) return { status: "credentials-missing" };
  if (!item.renderCard) throw new Error(`${item.tier} operator alert plan requires renderCard`);

  const delivery = await deliverOperatorAlert(
    creds,
    item.renderCard(),
    signal,
    item.disableNotification ? { disableNotification: true } : undefined,
  );
  if (!delivery.ok) {
    return {
      status: "delivery-failed",
      ...(delivery.errorClass ? { errorClass: delivery.errorClass } : {}),
    };
  }
  if (item.cooldown?.cacheKey) {
    await setCache(db, item.cooldown.cacheKey, String(nowSec), signal, item.cooldown.retry);
  }
  return { status: "sent" };
}

export interface TieredFindingsDeliveryState {
  p1: string | null;
  p2: string | null;
}

export interface DeliverTieredFindingsParams {
  db: D1Database;
  stateKey: string;
  nowSec: number;
  creds: TelegramCreds | null;
  signal?: AbortSignal;
  previous: TieredFindingsDeliveryState;
  /** Force writing the state key even if no tier changed (e.g. legacy format migration). */
  forcePersistState?: boolean;
  p1: {
    signature: string;
    hasFindings: boolean;
    changed: boolean;
    renderCard: () => string;
  };
  p2: {
    signature: string;
    hasFindings: boolean;
    changed: boolean;
    renderCard: () => string;
    queueItem: OperatorQueuedItem;
  };
}

export interface DeliverTieredFindingsResult {
  delivered: boolean;
  p1Delivered: boolean;
  p2Delivered: boolean;
  p2DeferredQuietHours: boolean;
  pending: boolean;
  reason: string | null;
  state: TieredFindingsDeliveryState;
}

/**
 * Shared P1/P2 findings delivery engine: always commits P1 acknowledgement
 * before starting P2 queue/delivery work so a thrown P2 error never re-pages P1.
 */
export async function deliverTieredFindings(
  params: DeliverTieredFindingsParams,
): Promise<DeliverTieredFindingsResult> {
  const { db, stateKey, nowSec, creds, signal, p1, p2 } = params;
  const nextDelivered: TieredFindingsDeliveryState = { ...params.previous };
  let p1Delivered = false;
  let p2Delivered = false;
  let p2DeferredQuietHours = false;
  let p1Pending = false;
  let p2Pending = false;
  let deliveryReason: string | null = null;
  let p2Dirty = params.forcePersistState === true;

  if (p1.changed) {
    if (!p1.hasFindings) {
      nextDelivered.p1 = p1.signature;
      await setCache(db, stateKey, JSON.stringify(nextDelivered), signal);
    } else {
      const outcome = await dispatchOperatorAlertPlan({
        db,
        nowSec,
        creds,
        signal,
        item: { tier: "P1", renderCard: p1.renderCard },
      });
      if (outcome.status === "sent") {
        p1Delivered = true;
        nextDelivered.p1 = p1.signature;
        // Persist P1 acknowledgement before P2 work so a thrown P2 queue/delivery error never re-pages P1.
        await setCache(db, stateKey, JSON.stringify(nextDelivered), signal);
      } else {
        p1Pending = true;
        deliveryReason = outcome.status === "credentials-missing"
          ? "operator-alert-credentials-missing"
          : "operator-alert-delivery-failed";
      }
    }
  }

  if (p2.changed) {
    if (!p2.hasFindings) {
      nextDelivered.p2 = p2.signature;
      p2Dirty = true;
    } else {
      const outcome = await dispatchOperatorAlertPlan({
        db,
        nowSec,
        creds,
        signal,
        item: {
          tier: "P2",
          renderCard: p2.renderCard,
          queueItem: p2.queueItem,
          requireCredsForQueue: true,
        },
      });
      if (outcome.status === "sent") {
        p2Delivered = true;
        nextDelivered.p2 = p2.signature;
        p2Dirty = true;
      } else if (outcome.status === "deferred-quiet-hours") {
        p2DeferredQuietHours = true;
        nextDelivered.p2 = p2.signature;
        p2Dirty = true;
      } else {
        p2Pending = true;
        deliveryReason ??= outcome.status === "credentials-missing"
          ? "operator-alert-credentials-missing"
          : outcome.status === "queue-invalid"
            ? "operator-alert-queue-invalid"
            : outcome.status === "queue-full"
              ? "operator-alert-queue-full"
              : "operator-alert-delivery-failed";
      }
    }
  }

  if (p2Dirty) {
    await setCache(db, stateKey, JSON.stringify(nextDelivered), signal);
  }

  return {
    delivered: p1Delivered || p2Delivered,
    p1Delivered,
    p2Delivered,
    p2DeferredQuietHours,
    pending: p1Pending || p2Pending,
    reason: deliveryReason,
    state: nextDelivered,
  };
}
