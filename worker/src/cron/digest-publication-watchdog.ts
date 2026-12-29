import { z } from "zod";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { formatIsoDate } from "@shared/lib/format";
import { d1First } from "../lib/d1-overload-retry";
import { throwIfAborted } from "../lib/abort";
import { getCache, setCache } from "../lib/db-cache";
import { isSafetyMapManifestDataCurrent, readSafetyMapManifestDate, type SafetyMapManifestDateObservation } from "../lib/digest-safety-map";
import type { TelegramCreds } from "../telegram/delivery/telegram";
import type { CronResult } from "../lib/cron-logger";
import {
  DIGEST_META_TYPE_SQL,
  NON_BLOCKED_DIGEST_SQL_FILTER,
  NON_INTERNAL_DIGEST_SQL_FILTER,
  NON_WEEKLY_DIGEST_SQL_FILTER,
} from "../lib/digest-sql-filters";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import { recordOperatorAlertReceipt } from "../lib/status/operator-alert-health";
import { DIGEST_PUBLICATION_CONDITIONS } from "./cron-sentinel-rules";
import {
  dispatchOperatorAlertPlan,
  formatOperatorAlertCard,
  OPERATOR_ADMIN_URLS,
  readWriteWatchdogState,
} from "./operator-alert-policy";
import { dailyTwitterMarkerKey, readTwitterLedgerDelivered, weeklyTwitterMarkerKey } from "../lib/twitter-digest-ledger";
import { isWatchdogCriticalDigestDegradedSource } from "./digest/editorial/digest-input-quality";
import { SAFETY_MAP_READY_AFTER_SEC } from "./safety-map-producer-kick";

const DIGEST_WATCHDOG_STATE_KEY = "digest-publication-watchdog:state:v1";
const DIGEST_WATCHDOG_ALERT_KEY = "digest-publication-watchdog:alert:v1";
const DIGEST_PUBLICATION_ALERT_COOLDOWN_SEC = 30 * 60;

// A missing edition is late this long after its own slot starts.
const DIGEST_DUE_GRACE_SEC = 25 * 60;
const DAILY_DIGEST_DUE_AFTER_SEC = CRON_SCHEDULE_CADENCES.daily0805Utc.offsetSec + DIGEST_DUE_GRACE_SEC;
const WEEKLY_DIGEST_DUE_AFTER_SEC = CRON_SCHEDULE_CADENCES.daily0810Utc.offsetSec + DIGEST_DUE_GRACE_SEC;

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

interface DigestPublicationObservation {
  condition: DigestPublicationCondition;
  state: ConditionState | "unknown";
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

const WAIT_OUT_WINDOW = { waitOutResourceWindow: true } as const;

function readFirst<T>(
  db: D1Database,
  sql: string,
  binds: readonly unknown[],
  signal?: AbortSignal,
): Promise<T | null> {
  return d1First<T>(db, sql, binds, { signal, retry: WAIT_OUT_WINDOW });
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
  const stalePublication = stale.filter((observation) => !observation.advisory);
  const details: string[] = [];
  if (stalePublication.length > 0) {
    for (const observation of stalePublication) {
      details.push(`Late ${conditionLabel(observation.condition)}: ${observation.detail}`);
    }
  }
  if (recovered.length > 0) {
    details.push(`Recovered: ${recovered.map((observation) => conditionLabel(observation.condition)).join(", ")}`);
  }
  const hasLate = stalePublication.length > 0;
  return formatOperatorAlertCard({
    tier: hasLate ? "P1" : "resolved",
    area: "Digest",
    headline: hasLate
      ? `Digest publication late (${date} UTC)`
      : `Digest publication recovered (${date} UTC)`,
    details,
    ...(hasLate ? {
      publicImpact: "Daily/weekly editorial digest is missing or incomplete on public channels.",
      owner: "Engineering / coding agent (check digest outbox and daily-digest cron).",
    } : {}),
    adminUrl: OPERATOR_ADMIN_URLS.comms,
  });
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
      sources: parsed.filter(isWatchdogCriticalDigestDegradedSource),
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

  for (const [kind, due, scopeDate, startSec] of [
    ["daily", options.dailyDue, date, dayStartSec],
    ["weekly", options.weeklyDue, weeklyDate, weekStartSec],
  ] as const) {
    if (!due) continue;
    const weekly = kind === "weekly";
    const kindFilter = weekly ? `${DIGEST_META_TYPE_SQL} = 'weekly'` : NON_WEEKLY_DIGEST_SQL_FILTER;
    const criticalInputs = await readCriticalDegradedSources(
      db,
      weekly ? "$.degradedSourcesThisWeek" : "$.dataQuality.degradedSources",
      `(${kindFilter}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})`,
      startSec,
      nowSec,
      signal,
    );
    const present = criticalInputs.state !== "missing";
    const telegram = await readFirst<{ state: string }>(
      db,
      "SELECT state FROM telegram_digest_outbox WHERE edition_key = ?",
      [`${kind}:${scopeDate}`],
      signal,
    );
    const twitterSent = await readTwitterLedgerDelivered(db,
      weekly ? weeklyTwitterMarkerKey(scopeDate) : dailyTwitterMarkerKey(scopeDate), signal);
    observations.push(
      {
        condition: `${kind}-row`,
        state: present ? "ok" : "stale",
        detail: present ? "present" : `no non-blocked row for ${scopeDate}`,
        advisory: false,
      },
      {
        condition: `${kind}-telegram`,
        state: telegram?.state === "sent" ? "ok" : "stale",
        detail: telegram?.state === "sent" ? "sent" : `outbox ${telegram?.state ?? "missing"}`,
        advisory: false,
      },
      {
        condition: `${kind}-twitter`,
        state: twitterSent ? "ok" : "stale",
        detail: twitterSent ? "sent" : "ledger not delivered",
        advisory: false,
      },
      {
        condition: `${kind}-inputs`,
        state: criticalInputs.state === "missing" ? "unknown"
          : criticalInputs.state === "unreadable" || criticalInputs.sources.length > 0 ? "stale" : "ok",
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

  const [stateHandle, alertCache] = await Promise.all([
    readWriteWatchdogState(db, {
      key: DIGEST_WATCHDOG_STATE_KEY,
      parse: parseState,
      retry: WAIT_OUT_WINDOW,
      signal,
    }),
    getCache(db, DIGEST_WATCHDOG_ALERT_KEY, signal, undefined, WAIT_OUT_WINDOW),
  ]);
  const previous = stateHandle.state;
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
    const prior = sameScope ? previous?.statuses[observation.condition] : undefined;
    if (observation.state === "unknown") {
      if (prior) nextStatuses[observation.condition] = prior;
      continue;
    }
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

  const blockingStaleTransitions = stale.filter((observation) => !observation.advisory);
  const advisoryStaleTransitions = stale.filter((observation) => observation.advisory);
  const blockingRecoveredTransitions = recovered.filter((observation) => !observation.advisory);

  const transitions = {
    stale: stale.map((observation) => observation.condition),
    recovered: recovered.map((observation) => observation.condition),
    sent: false,
    queuedDigest: false,
    cooldown: false,
  };
  let alertDeliveryFailed = false;
  let queueInvalid = false;
  const hasBlockingTransition = blockingStaleTransitions.length > 0 || blockingRecoveredTransitions.length > 0;

  if (advisoryStaleTransitions.length > 0) {
    // Advisory map-producer-lag routes to P3 Daily Ops Digest (09:00 CET silent);
    // digest publication itself remains unblocked.
    const outcome = await dispatchOperatorAlertPlan({
      db,
      nowSec,
      creds: null,
      signal,
      item: {
        tier: "P3",
        queueItem: {
          key: `digest-advisory:${date}:map-producer-lag`,
          source: "digest-publication",
          area: "Digest",
          headline: `Safety Score map producer lagging (${date} UTC)`,
          details: advisoryStaleTransitions.map((observation) => `${observation.detail} (digest publication unblocked)`),
          adminUrl: OPERATOR_ADMIN_URLS.comms,
          queuedAtSec: nowSec,
        },
      },
    });
    if (outcome.status === "queued-digest") {
      transitions.queuedDigest = true;
    } else {
      queueInvalid = true;
      for (const observation of advisoryStaleTransitions) {
        alerted.delete(observation.condition);
        delete nextStatuses[observation.condition];
      }
    }
  }

  const nextState: DigestPublicationWatchdogState = {
    date,
    weekDate,
    statuses: nextStatuses,
    alerted: [...alerted],
    recovered: [...recoveredToday],
  };

  if (hasBlockingTransition) {
    const lastAlertAt = alertCache ? Number(alertCache.value) : null;
    const outcome = await dispatchOperatorAlertPlan({
      db,
      nowSec,
      creds: options.operatorTelegramCreds ?? null,
      signal,
      item: {
        tier: "P1",
        renderCard: () => buildAlertText(date, blockingStaleTransitions, blockingRecoveredTransitions),
        cooldown: {
          lastSentAtSec: lastAlertAt,
          cooldownSec: DIGEST_PUBLICATION_ALERT_COOLDOWN_SEC,
        },
      },
    });
    transitions.cooldown = outcome.status === "cooldown";
    if (outcome.status === "sent") {
      transitions.sent = true;
      await setCache(db, DIGEST_WATCHDOG_STATE_KEY, JSON.stringify(nextState), signal, WAIT_OUT_WINDOW);
      await setCache(db, DIGEST_WATCHDOG_ALERT_KEY, String(nowSec), signal, WAIT_OUT_WINDOW);
    } else if (outcome.status === "delivery-failed") {
      alertDeliveryFailed = true;
    }
  } else if (!queueInvalid) {
    await setCache(db, DIGEST_WATCHDOG_STATE_KEY, JSON.stringify(nextState), signal, WAIT_OUT_WINDOW);
  }

  const pendingTransition = (hasBlockingTransition && !transitions.sent) || queueInvalid;
  const credentialsMissing = hasBlockingTransition && !transitions.sent && options.operatorTelegramCreds == null;
  await recordOperatorAlertReceipt(db, "digest", {
    nowSec,
    operatorConfigured: options.operatorTelegramCreds != null,
    pending: pendingTransition,
    delivered: transitions.sent,
    reason: queueInvalid ? "operator-alert-queue-invalid"
      : transitions.sent ? null
        : alertDeliveryFailed ? "operator-alert-delivery-failed"
          : credentialsMissing ? "operator-alert-credentials-missing"
            : transitions.cooldown ? "operator-alert-cooldown" : null,
  }, signal);

  const blockingStale = observations.filter((observation) => (
    !observation.advisory && observation.state === "stale"
  ));
  return {
    status: alertDeliveryFailed || credentialsMissing || queueInvalid ? "degraded" : "ok",
    itemCount: blockingStale.length,
    metadata: JSON.stringify({
      ...(queueInvalid ? { reason: "operator-alert-queue-invalid" }
        : alertDeliveryFailed ? { reason: "operator-alert-delivery-failed" }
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
