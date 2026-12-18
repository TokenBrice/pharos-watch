import { z } from "zod";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { formatIsoDate } from "@shared/lib/format";
import { runWithOverloadRetry } from "../lib/d1-overload-retry";
import { throwIfAborted } from "../lib/abort";
import { getCache, setCache } from "../lib/db-cache";
import { isSafetyMapManifestDataCurrent, readSafetyMapManifestDate, type SafetyMapManifestDateObservation } from "../lib/digest-safety-map";
import { escapeHtml, type TelegramCreds } from "../telegram/delivery/telegram";
import type { CronResult } from "../lib/cron-logger";
import {
  DIGEST_META_TYPE_SQL,
  NON_BLOCKED_DIGEST_SQL_FILTER,
  NON_INTERNAL_DIGEST_SQL_FILTER,
  NON_WEEKLY_DIGEST_SQL_FILTER,
} from "../lib/digest-sql-filters";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import { recordOperatorAlertReceipt } from "../lib/status/operator-alert-health";
import { deliverOperatorAlert } from "./cron-sentinel-rules";
import { REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES } from "./digest-input-quality";
import { SAFETY_MAP_READY_AFTER_SEC } from "./safety-map-producer-kick";

const DIGEST_WATCHDOG_STATE_KEY = "digest-publication-watchdog:state:v1";
const DIGEST_WATCHDOG_ALERT_KEY = "digest-publication-watchdog:alert:v1";
const DIGEST_PUBLICATION_ALERT_COOLDOWN_SEC = 30 * 60;

// A missing edition is late this long after its own slot starts.
const DIGEST_DUE_GRACE_SEC = 25 * 60;
const DAILY_DIGEST_DUE_AFTER_SEC = CRON_SCHEDULE_CADENCES.daily0805Utc.offsetSec + DIGEST_DUE_GRACE_SEC;
const WEEKLY_DIGEST_DUE_AFTER_SEC = CRON_SCHEDULE_CADENCES.daily0810Utc.offsetSec + DIGEST_DUE_GRACE_SEC;

/**
 * Single source for the condition set. The union is derived from it and every
 * persisted-state validator reads it, so adding a condition cannot silently
 * miss one of the checks.
 */
const DIGEST_PUBLICATION_CONDITIONS = [
  "daily-row",
  "daily-telegram",
  "daily-twitter",
  "daily-inputs",
  "weekly-row",
  "weekly-telegram",
  "weekly-twitter",
  "weekly-inputs",
  "map-producer-lag",
] as const;

type DigestPublicationCondition = typeof DIGEST_PUBLICATION_CONDITIONS[number];

function isDigestPublicationCondition(value: unknown): value is DigestPublicationCondition {
  return typeof value === "string"
    && (DIGEST_PUBLICATION_CONDITIONS as readonly string[]).includes(value);
}

type ConditionState = "ok" | "stale";

interface DigestPublicationWatchdogState {
  date: string;
  weekDate: string;
  statuses: Partial<Record<DigestPublicationCondition, ConditionState>>;
  alerted: DigestPublicationCondition[];
  recovered: DigestPublicationCondition[];
}

/**
 * Persisted state envelope. `statuses`, `alerted` and `recovered` entries are
 * narrowed to known conditions by the reader; `weekDate` is optional on states
 * written before the weekly scope existed.
 */
const DigestPublicationWatchdogStateSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  weekDate: z.unknown().optional(),
  statuses: z.record(z.string(), z.unknown()),
  alerted: z.array(z.unknown()),
  recovered: z.unknown().optional(),
});

/** Pre-ledger same-day Twitter marker: a delivery claim is read only from these two keys. */
const TwitterLedgerMarkerSchema = z.object({
  state: z.unknown().optional(),
  sentAt: z.unknown().optional(),
});

interface DigestPublicationObservation {
  condition: DigestPublicationCondition;
  state: ConditionState;
  detail: string;
  advisory: boolean;
}

export interface DigestPublicationWatchdogOptions {
  /** Operator-only destination. Null suppresses delivery and leaves transitions pending. */
  operatorTelegramCreds?: TelegramCreds | null;
}

function parseState(value: string | null | undefined): DigestPublicationWatchdogState | null {
  const parsed = parseJsonObjectWithSchema(value, DigestPublicationWatchdogStateSchema);
  if (!parsed) return null;
  const statuses: DigestPublicationWatchdogState["statuses"] = {};
  for (const [condition, state] of Object.entries(parsed.statuses)) {
    if (isDigestPublicationCondition(condition) && (state === "ok" || state === "stale")) {
      statuses[condition] = state;
    }
  }
  const alerted = parsed.alerted.filter(isDigestPublicationCondition);
  const recovered = Array.isArray(parsed.recovered)
    ? parsed.recovered.filter(isDigestPublicationCondition)
    : [];
  const weekDate = typeof parsed.weekDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.weekDate)
    ? parsed.weekDate
    : parsed.date;
  return { date: parsed.date, weekDate, statuses, alerted, recovered };
}

function isWeeklyCondition(condition: DigestPublicationCondition): boolean {
  return condition.startsWith("weekly-");
}

async function readFirst<T>(
  db: D1Database,
  sql: string,
  binds: readonly unknown[],
  signal?: AbortSignal,
): Promise<T | null> {
  throwIfAborted(signal);
  const row = await runWithOverloadRetry(
    () => db.prepare(sql).bind(...binds).first<T>(),
    3,
    signal,
    { waitOutResourceWindow: true },
  );
  throwIfAborted(signal);
  return row ?? null;
}

function conditionLabel(condition: DigestPublicationCondition): string {
  switch (condition) {
    case "daily-row": return "daily digest row";
    case "daily-telegram": return "daily Telegram edition";
    case "daily-twitter": return "daily Twitter edition";
    case "daily-inputs": return "daily input completeness";
    case "weekly-row": return "weekly recap row";
    case "weekly-telegram": return "weekly Telegram edition";
    case "weekly-twitter": return "weekly Twitter edition";
    case "weekly-inputs": return "weekly input completeness";
    case "map-producer-lag": return "Safety Score map producer";
  }
}

function buildAlertText(
  date: string,
  stale: readonly DigestPublicationObservation[],
  recovered: readonly DigestPublicationObservation[],
): string {
  const sections: string[] = [];
  const stalePublication = stale.filter((observation) => !observation.advisory);
  const staleAdvisories = stale.filter((observation) => observation.advisory);
  if (stalePublication.length > 0) {
    sections.push(
      `<b>Late digest conditions</b>: ${stalePublication.map((observation) => `${escapeHtml(conditionLabel(observation.condition))} (${escapeHtml(observation.detail)})`).join(", ")}`,
    );
  }
  if (staleAdvisories.length > 0) {
    sections.push(
      `<b>Producer-lag notice</b>: ${staleAdvisories.map((observation) => `${escapeHtml(observation.detail)}`).join(", ")}. Digest publication remains unblocked.`,
    );
  }
  if (recovered.length > 0) {
    sections.push(
      `<b>Recovered conditions</b>: ${recovered.map((observation) => escapeHtml(conditionLabel(observation.condition))).join(", ")}`,
    );
  }
  return `<b>Digest publication watchdog</b>\n\nUTC ${escapeHtml(date)}\n${sections.join("\n")}`;
}

/**
 * Whether a Twitter digest ledger marker records an actual delivery. Marker
 * presence alone never proves a tweet: the ledger inserts `queued`, advances
 * to `sending`, and only then attempts the post. Both editions carry their own
 * marker key, so daily and weekly are asserted independently.
 */
async function readTwitterLedgerDelivered(
  db: D1Database,
  markerKey: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const marker = await getCache(db, markerKey, signal, undefined, { waitOutResourceWindow: true });
  if (!marker) return false;
  const parsed = parseJsonObjectWithSchema(marker.value, TwitterLedgerMarkerSchema);
  if (!parsed) {
    // A legacy plain marker is not JSON, but the ledger's pre-ledger contract
    // treated its presence as already delivered.
    return marker.value === "sent";
  }
  // Older same-day markers predate the durable ledger and are still
  // treated as duplicate-safe by the publisher.
  return parsed.state === "sent"
    || (parsed.state == null && typeof parsed.sentAt === "number");
}

/**
 * Read the regime-critical degraded sources recorded on the newest published
 * edition of one kind. Missing rows remain distinct from unreadable inputs, so the
 * row-presence condition keeps ownership of that failure.
 */
async function readCriticalDegradedSources(
  db: D1Database,
  jsonPath: "$.dataQuality.degradedSources" | "$.degradedSourcesThisWeek",
  editionFilterSql: string,
  startSec: number,
  nowSec: number,
  signal?: AbortSignal,
): Promise<
  | { state: "missing" }
  | { state: "readable"; sources: string[] }
  | { state: "unreadable"; reason: "digest-input-data-unreadable" }
> {
  const parentPath = jsonPath === "$.dataQuality.degradedSources" ? "$.dataQuality" : "$";
  const row = await readFirst<{
    input_type: string | null;
    parent_type: string | null;
    sources_type: string | null;
    sources_json: string | null;
  }>(
    db,
    `SELECT
       CASE WHEN json_valid(input_data) THEN json_type(input_data) END AS input_type,
       CASE WHEN json_valid(input_data) THEN json_type(input_data, '${parentPath}') END AS parent_type,
       CASE WHEN json_valid(input_data)
         THEN json_type(input_data, '${jsonPath}')
       END AS sources_type,
       CASE WHEN json_valid(input_data) AND json_type(input_data, '${jsonPath}') = 'array'
         THEN json_extract(input_data, '${jsonPath}')
       END AS sources_json
       FROM daily_digest
      WHERE generated_at >= ? AND generated_at <= ?
        AND (${editionFilterSql})
      ORDER BY generated_at DESC, id DESC
      LIMIT 1`,
    [startSec, nowSec],
    signal,
  );
  if (!row) return { state: "missing" };
  const unreadable = { state: "unreadable", reason: "digest-input-data-unreadable" } as const;
  if (row.input_type !== "object" || (row.parent_type != null && row.parent_type !== "object")) return unreadable;
  if (row.sources_type == null) return { state: "readable", sources: [] };
  if (row.sources_type !== "array" || row.sources_json == null) return unreadable;
  try {
    const parsed = JSON.parse(row.sources_json) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((source) => typeof source === "string")) return unreadable;
    return {
      state: "readable",
      sources: parsed.filter((source) => (REGIME_CRITICAL_DIGEST_DEGRADED_SOURCES as readonly string[]).includes(source)),
    };
  } catch {
    return unreadable;
  }
}

async function readPublicationObservations(
  db: D1Database,
  date: string,
  dayStartSec: number,
  weeklyDate: string,
  weekStartSec: number,
  nowSec: number,
  options: {
    dailyDue: boolean;
    weeklyDue: boolean;
    mapDue: boolean;
  },
  signal?: AbortSignal,
): Promise<{ observations: DigestPublicationObservation[]; map: SafetyMapManifestDateObservation | null }> {
  const observations: DigestPublicationObservation[] = [];
  let map: SafetyMapManifestDateObservation | null = null;

  if (options.dailyDue) {
    const dailyRow = await readFirst<{ present: number }>(
      db,
      `SELECT 1 AS present
         FROM daily_digest
        WHERE generated_at >= ? AND generated_at <= ?
          AND (${NON_WEEKLY_DIGEST_SQL_FILTER})
          AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
          AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
        LIMIT 1`,
      [dayStartSec, nowSec],
      signal,
    );
    const telegram = await readFirst<{ state: string }>(
      db,
      "SELECT state FROM telegram_digest_outbox WHERE edition_key = ?",
      [`daily:${date}`],
      signal,
    );
    const twitterSent = await readTwitterLedgerDelivered(db, `daily-digest:twitter-sent:${date}`, signal);
    const criticalInputs = await readCriticalDegradedSources(
      db,
      "$.dataQuality.degradedSources",
      // Each filter is an OR chain; parenthesise them so AND cannot rebind across them.
      `(${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})`,
      dayStartSec,
      nowSec,
      signal,
    );
    observations.push(
      {
        condition: "daily-row",
        state: dailyRow ? "ok" : "stale",
        detail: dailyRow ? "present" : "no non-blocked row for today",
        advisory: false,
      },
      {
        condition: "daily-telegram",
        state: telegram?.state === "sent" ? "ok" : "stale",
        detail: telegram?.state === "sent" ? "sent" : `outbox ${telegram?.state ?? "missing"}`,
        advisory: false,
      },
      {
        condition: "daily-twitter",
        state: twitterSent ? "ok" : "stale",
        detail: twitterSent ? "sent" : "ledger not delivered",
        advisory: false,
      },
      {
        condition: "daily-inputs",
        state: criticalInputs.state === "unreadable"
          || (criticalInputs.state === "readable" && criticalInputs.sources.length > 0) ? "stale" : "ok",
        detail: criticalInputs.state === "missing"
          ? "no published row to inspect"
          : criticalInputs.state === "unreadable"
            ? criticalInputs.reason
            : criticalInputs.sources.length > 0
              ? `degraded: ${criticalInputs.sources.join(", ")}`
              : "no regime-critical degraded source",
        advisory: false,
      },
    );
  }

  if (options.weeklyDue) {
    const weeklyRow = await readFirst<{ present: number }>(
      db,
      `SELECT 1 AS present
         FROM daily_digest
        WHERE generated_at >= ? AND generated_at <= ?
          AND ${DIGEST_META_TYPE_SQL} = 'weekly'
          AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
          AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
        LIMIT 1`,
      [weekStartSec, nowSec],
      signal,
    );
    const weeklyTelegram = await readFirst<{ state: string }>(
      db,
      "SELECT state FROM telegram_digest_outbox WHERE edition_key = ?",
      [`weekly:${weeklyDate}`],
      signal,
    );
    const weeklyTwitterSent = await readTwitterLedgerDelivered(
      db,
      `weekly-recap:twitter-sent:${weeklyDate}`,
      signal,
    );
    const weeklyCriticalInputs = await readCriticalDegradedSources(
      db,
      "$.degradedSourcesThisWeek",
      `${DIGEST_META_TYPE_SQL} = 'weekly' AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})`,
      weekStartSec,
      nowSec,
      signal,
    );
    observations.push(
      {
        condition: "weekly-row",
        state: weeklyRow ? "ok" : "stale",
        detail: weeklyRow ? "present" : "no non-blocked row for today",
        advisory: false,
      },
      {
        condition: "weekly-telegram",
        state: weeklyTelegram?.state === "sent" ? "ok" : "stale",
        detail: weeklyTelegram?.state === "sent" ? "sent" : `outbox ${weeklyTelegram?.state ?? "missing"}`,
        advisory: false,
      },
      {
        condition: "weekly-twitter",
        state: weeklyTwitterSent ? "ok" : "stale",
        detail: weeklyTwitterSent ? "sent" : "ledger not delivered",
        advisory: false,
      },
      {
        condition: "weekly-inputs",
        state: weeklyCriticalInputs.state === "unreadable"
          || (weeklyCriticalInputs.state === "readable" && weeklyCriticalInputs.sources.length > 0) ? "stale" : "ok",
        detail: weeklyCriticalInputs.state === "missing"
          ? "no published row to inspect"
          : weeklyCriticalInputs.state === "unreadable"
            ? weeklyCriticalInputs.reason
            : weeklyCriticalInputs.sources.length > 0
              ? `degraded: ${weeklyCriticalInputs.sources.join(", ")}`
              : "no regime-critical degraded source",
        advisory: false,
      },
    );
  }

  if (options.mapDue) {
    map = await readSafetyMapManifestDate(signal);
    // The digest resolver refuses an invalid manifest and any data clock at or
    // beyond the 72h budget; a date-only match must not certify more than that.
    const mapCurrent = map.date === date
      && map.manifestValid
      && isSafetyMapManifestDataCurrent(map.asOfSec, nowSec);
    observations.push({
      condition: "map-producer-lag",
      state: mapCurrent ? "ok" : "stale",
      detail: mapCurrent
        ? "manifest is current"
        : map.date === date
          ? map.manifestValid
            ? `manifest is dated today but its data clock ${map.asOfSec} is beyond the 72h budget`
            : `manifest is dated today but rejected by the digest (${map.reason ?? "manifest-invalid"})`
          : `map manifest for ${date} is unavailable${map.reason ? ` (${map.reason})` : ` (published ${map.date ?? "no date"})`}`,
      advisory: true,
    });
  }

  return { observations, map };
}

export async function runDigestPublicationWatchdog(
  db: D1Database,
  nowSec: number,
  options: DigestPublicationWatchdogOptions = {},
  signal?: AbortSignal,
): Promise<CronResult> {
  throwIfAborted(signal);
  const date = formatIsoDate(nowSec);
  const dayStartSec = Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
  const utcDay = new Date(nowSec * 1000).getUTCDay();
  const daysSinceMonday = (utcDay + 6) % 7;
  const weekStartSec = dayStartSec - daysSinceMonday * 24 * 3600;
  const weekDate = formatIsoDate(weekStartSec);
  const dailyDue = nowSec - dayStartSec >= DAILY_DIGEST_DUE_AFTER_SEC;
  const weeklyDue = nowSec - weekStartSec >= WEEKLY_DIGEST_DUE_AFTER_SEC;
  const mapDue = nowSec - dayStartSec >= SAFETY_MAP_READY_AFTER_SEC;
  const { observations, map } = await readPublicationObservations(
    db,
    date,
    dayStartSec,
    weekDate,
    weekStartSec,
    nowSec,
    { dailyDue, weeklyDue, mapDue },
    signal,
  );

  const stateCache = await getCache(db, DIGEST_WATCHDOG_STATE_KEY, signal, undefined, { waitOutResourceWindow: true });
  const alertCache = await getCache(db, DIGEST_WATCHDOG_ALERT_KEY, signal, undefined, { waitOutResourceWindow: true });
  const previous = parseState(stateCache?.value);
  const sameDay = previous?.date === date;
  const sameWeek = previous?.weekDate === weekDate;
  const alerted = new Set<DigestPublicationCondition>(
    (previous?.alerted ?? []).filter((condition) => isWeeklyCondition(condition) ? sameWeek : sameDay),
  );
  const recoveredToday = new Set<DigestPublicationCondition>(
    (previous?.recovered ?? []).filter((condition) => isWeeklyCondition(condition) ? sameWeek : sameDay),
  );
  const stale: DigestPublicationObservation[] = [];
  const recovered: DigestPublicationObservation[] = [];
  const nextStatuses: DigestPublicationWatchdogState["statuses"] = {};

  for (const observation of observations) {
    const sameScope = isWeeklyCondition(observation.condition) ? sameWeek : sameDay;
    const prior = sameScope ? previous?.statuses[observation.condition] ?? "ok" : "ok";
    nextStatuses[observation.condition] = observation.state;
    if (observation.state === "stale") {
      if (prior !== "stale" && !alerted.has(observation.condition)) {
        stale.push(observation);
        alerted.add(observation.condition);
      }
    } else if (prior === "stale" && !recoveredToday.has(observation.condition)) {
      recovered.push(observation);
      recoveredToday.add(observation.condition);
    }
  }

  const nextState = JSON.stringify({
    date,
    weekDate,
    statuses: nextStatuses,
    alerted: [...alerted],
    recovered: [...recoveredToday],
  } satisfies DigestPublicationWatchdogState);

  const transitions = {
    stale: stale.map((observation) => observation.condition),
    recovered: recovered.map((observation) => observation.condition),
    sent: false,
    cooldown: false,
  };
  let alertDeliveryFailed = false;
  if (stale.length > 0 || recovered.length > 0) {
    // The map check is deliberately advisory. It must not consume the shared
    // publication-alert cooldown, otherwise a 07:45 map notice could hide a
    // genuinely late daily edition at its due time.
    const hasBlockingTransition = [...stale, ...recovered].some((observation) => !observation.advisory);
    const lastAlertAt = Number(alertCache?.value);
    const cooldown = hasBlockingTransition && Number.isFinite(lastAlertAt)
      && nowSec - lastAlertAt < DIGEST_PUBLICATION_ALERT_COOLDOWN_SEC;
    transitions.cooldown = cooldown;
    const creds = options.operatorTelegramCreds ?? null;
    if (!cooldown && creds) {
      const delivery = await deliverOperatorAlert(
        creds,
        buildAlertText(date, stale, recovered),
        signal,
      );
      if (delivery.ok) {
        transitions.sent = true;
        await setCache(db, DIGEST_WATCHDOG_STATE_KEY, nextState, signal, { waitOutResourceWindow: true });
        if (hasBlockingTransition) {
          await setCache(db, DIGEST_WATCHDOG_ALERT_KEY, String(nowSec), signal, { waitOutResourceWindow: true });
        }
      } else {
        alertDeliveryFailed = true;
      }
    }
  } else {
    await setCache(db, DIGEST_WATCHDOG_STATE_KEY, nextState, signal, { waitOutResourceWindow: true });
  }

  const pendingTransition = (stale.length > 0 || recovered.length > 0) && !transitions.sent;
  const credentialsMissing = pendingTransition && options.operatorTelegramCreds == null;
  await recordOperatorAlertReceipt(db, "digest", {
    nowSec,
    operatorConfigured: options.operatorTelegramCreds != null,
    pending: pendingTransition,
    delivered: transitions.sent,
    reason: transitions.sent ? null
      : alertDeliveryFailed ? "operator-alert-delivery-failed"
        : credentialsMissing ? "operator-alert-credentials-missing"
          : transitions.cooldown ? "operator-alert-cooldown" : null,
  }, signal);

  const blockingStale = observations.filter((observation) => (
    !observation.advisory && observation.state === "stale"
  ));
  return {
    status: alertDeliveryFailed || credentialsMissing ? "degraded" : "ok",
    itemCount: blockingStale.length,
    metadata: JSON.stringify({
      ...(alertDeliveryFailed ? { reason: "operator-alert-delivery-failed" }
        : credentialsMissing ? { reason: "operator-alert-credentials-missing" } : {}),
      ...(blockingStale.length > 0 ? { quality: { reason: "digest-publication-findings" } } : {}),
      firedRuleIds: observations.filter((observation) => observation.state === "stale").map((observation) => observation.condition),
      date,
      cutoffs: { mapDue, dailyDue, weeklyDue },
      checked: observations.length,
      // Before the first cutoff nothing has been evaluated: a positive health
      // claim about an empty condition set is indistinguishable from a
      // verified one, so publish absence instead.
      healthy: observations.length === 0 ? null : blockingStale.length === 0,
      conditions: Object.fromEntries(observations.map((observation) => [
        observation.condition,
        { state: observation.state, detail: observation.detail, advisory: observation.advisory },
      ])),
      map,
      alertTransitions: transitions,
    }),
  };
}
