import { CACHE_FRESHNESS_LANES, type CacheFreshnessLaneConfig } from "@shared/lib/api-freshness";
import { CRON_JOB_DEFINITIONS, getCronSlotStartedAtForSchedule } from "@shared/lib/cron-jobs";
import { formatIsoDate } from "@shared/lib/format";
import type { CacheStatus } from "@shared/types/status";
import { HOUR_SECONDS } from "@shared/lib/time-constants";
import { getReferenceSessionState } from "@shared/lib/reference-market-hours";
import { getCaches } from "../lib/db-cache";
import { cronEventCacheKey } from "../lib/cron-logger";
import { loadFxAdmissionCoverage } from "../lib/fx-admission-coverage";
import { OXR_LAST_SUCCESS_KEY, REALTIME_FX_CURRENCY_TO_PEG } from "../lib/fx-config";
import { parseJsonObject } from "../lib/json-parse";
import type { CronSentinelFreshnessRuleId } from "./cron-sentinel-rules";
import type { OperatorWatchCondition } from "./operator-watch-types";

/**
 * Pricing and FX operator conditions for the freshness sentinel.
 *
 * FX alerts use committed producer events and the admission coverage of the
 * served stablecoins generation. An unreadable coverage row remains unknown.
 */

type CachedStatus = Pick<CacheStatus, "publishedAt"> & Partial<Pick<
  CacheStatus,
  "sourceStatus" | "mode" | "consecutiveFallbackRuns" | "warning"
>>;

export interface PricingOperatorWatchInput {
  caches: Record<string, CachedStatus | undefined>;
  nowSec: number;
}

function fxConditions(fx: CachedStatus | undefined): OperatorWatchCondition[] {
  if (!fx) return [];
  const details = fx.warning ? `: ${fx.warning}` : "";
  // Only a parsed FX generation carries a source status and sync mode. Without
  // both, the cache row or its metadata is absent or unreadable: hold the prior
  // state rather than reporting a recovery nothing measured (R2).
  const unknown = fx.mode == null && fx.sourceStatus == null;
  return [
    {
      section: "fx-rates",
      id: "source-stale",
      label: `source stale${details}`,
      active: fx.sourceStatus === "stale",
      unknown,
    },
    {
      section: "fx-rates",
      id: "cached-fallback",
      label: `cached fallback (${fx.consecutiveFallbackRuns ?? 0} consecutive runs)${details}`,
      active: fx.mode === "cached-fallback",
      unknown,
    },
  ];
}

const publicationAlerts = ["fx-regime-shift-confirmed", "fx-reference-regression"] as const;
const quotaAlert = "openexchange-rates-quota-limited";

/**
 * Marker condition for an unreadable FX event/success read. It is unknown (so
 * it never transitions) and tells the sentinel to hold every prior `fx-rates`
 * key it could not re-evaluate instead of reporting them recovered (R2).
 */
export const FX_EVIDENCE_UNAVAILABLE_ID = "evidence-unavailable";

/** Sections whose pricing evidence could not be read this run. */
export function pricingOperatorUnknownSections(
  conditions: readonly OperatorWatchCondition[],
): Array<"fx-rates"> {
  return conditions.some((condition) => condition.section === "fx-rates" && condition.id === FX_EVIDENCE_UNAVAILABLE_ID)
    ? ["fx-rates"]
    : [];
}

async function fxEvidenceConditions(db: D1Database, now: number): Promise<OperatorWatchCondition[]> {
  const eventKey = (type: string) => cronEventCacheKey("sync-fx-rates", type);
  let rows: Awaited<ReturnType<typeof getCaches>>;
  try {
    rows = await getCaches(db, [OXR_LAST_SUCCESS_KEY, eventKey(quotaAlert), ...publicationAlerts.map(eventKey)]);
  } catch {
    return [{
      section: "fx-rates", id: FX_EVIDENCE_UNAVAILABLE_ID, active: false, unknown: true,
      label: "FX operator evidence unavailable",
    }];
  }
  const metadata = (type: string) => {
    const event = parseJsonObject(rows.get(eventKey(type))?.value);
    return event?.job === "sync-fx-rates" && event.eventType === type &&
      event.metadata && typeof event.metadata === "object" ? event.metadata as Record<string, unknown> : null;
  };
  const quota = metadata(quotaAlert);
  const attemptedAt = quota?.attemptedAt;
  const restricted = (quota?.statusCode === 429 || quota?.statusCode === 403) &&
    typeof attemptedAt === "number" && Number.isSafeInteger(attemptedAt) && attemptedAt > 0 && attemptedAt <= now;
  const successAt = Number(rows.get(OXR_LAST_SUCCESS_KEY)?.value);
  const recovered = Number.isSafeInteger(successAt) && successAt > 0 && successAt <= now;
  const conditions: OperatorWatchCondition[] = [{
    section: "fx-rates", id: quotaAlert, active: restricted && !(recovered && successAt > attemptedAt),
    // No event row means no restriction was recorded; only an event that cannot be read stays unknown.
    unknown: !restricted && rows.has(eventKey(quotaAlert)),
    label: restricted
      ? `Open Exchange Rates HTTP ${quota?.statusCode} access restriction (${attemptedAt})`
      : "Open Exchange Rates access restriction",
  }];
  for (const type of publicationAlerts) {
    const event = metadata(type);
    const generation = event?.publishedGeneration;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation <= 0 ||
        generation > now || generation !== event?.generation) continue;
    conditions.push({
      section: "fx-rates", id: `${type}:${generation}`, active: true, entryOnly: true,
      label: type === "fx-reference-regression"
        ? `T1 FX reference regression for ${event.pegKey} (rollback decision for both Workers)`
        : `Confirmed FX regime change for ${event.pegKey}`,
    });
  }
  const coverage = await loadFxAdmissionCoverage(db, now).catch(() => null);
  const session = getReferenceSessionState("fx", now);
  for (const currency of Object.keys(REALTIME_FX_CURRENCY_TO_PEG)) {
    const row = coverage?.currencies[currency];
    const measured = row != null && row.decisionAt <= now && row.sessionOpenedAt === session.sessionOpenedAtSec;
    const age = measured && row.missingSince != null ? row.decisionAt - row.missingSince : 0;
    conditions.push({
      section: "fx-rates", id: `reference-admission-outage:${currency}`,
      active: session.open && measured && age >= 2 * HOUR_SECONDS, unknown: session.open && !measured,
      label: `${currency} without an admitted reference for ${Math.floor(age / 60)} open-session minutes`,
    });
  }
  return conditions;
}

function dailyLaneConditions(input: PricingOperatorWatchInput): OperatorWatchCondition[] {
  const laneByProducer = new Map<string, CacheFreshnessLaneConfig>(
    Object.values(CACHE_FRESHNESS_LANES).map((lane) => [lane.producerJob, lane] as const),
  );
  const conditions: OperatorWatchCondition[] = [];
  for (const definition of CRON_JOB_DEFINITIONS) {
    if (definition.operatorCompletionGraceSec == null) continue;
    const lane = laneByProducer.get(definition.job);
    if (!lane) continue;
    const slotStartedAtSec = getCronSlotStartedAtForSchedule(definition.scheduleKey, input.nowSec * 1000);
    const publishedAt = input.caches[lane.cacheKey]?.publishedAt ?? null;
    conditions.push({
      section: "daily-lane",
      id: `${definition.job}-slot`,
      label: `${lane.cacheKey} (${definition.job} last published ${publishedAt == null
        ? "unknown"
        : formatIsoDate(publishedAt)}, slot ${formatIsoDate(slotStartedAtSec)} missing)`,
      active: publishedAt != null
        && input.nowSec > slotStartedAtSec + definition.operatorCompletionGraceSec
        && publishedAt < slotStartedAtSec,
      unknown: publishedAt == null,
    });
  }
  return conditions;
}

/** Sentinel rule raised by each `fx-rates` condition id prefix (before any `:`). */
export const FX_OPERATOR_RULE_BY_CONDITION = {
  "source-stale": "fx-source-stale",
  "cached-fallback": "fx-cached-fallback",
  [quotaAlert]: quotaAlert,
  "fx-regime-shift-confirmed": "fx-regime-shift-confirmed",
  "fx-reference-regression": "fx-reference-regression",
  "reference-admission-outage": "reference-admission-outage",
} as const satisfies Record<string, CronSentinelFreshnessRuleId>;

/** Freshness rule ids this module can raise, for the sentinel's `firedRuleIds`. */
export function pricingOperatorRuleIds(conditions: readonly OperatorWatchCondition[]): CronSentinelFreshnessRuleId[] {
  const fired = new Set<CronSentinelFreshnessRuleId>();
  for (const condition of conditions) {
    if (!condition.active || condition.unknown) continue;
    if (condition.section === "fx-rates") {
      const [prefix] = condition.id.split(":");
      if (Object.prototype.hasOwnProperty.call(FX_OPERATOR_RULE_BY_CONDITION, prefix)) {
        fired.add(FX_OPERATOR_RULE_BY_CONDITION[prefix as keyof typeof FX_OPERATOR_RULE_BY_CONDITION]);
      }
    } else if (condition.section === "daily-lane") {
      fired.add("daily-lane-completion");
    }
  }
  return [...fired];
}

export async function buildPricingOperatorConditions(
  db: D1Database,
  input: PricingOperatorWatchInput,
): Promise<OperatorWatchCondition[]> {
  return [
    ...fxConditions(input.caches[CACHE_FRESHNESS_LANES.fxRates.cacheKey]),
    ...await fxEvidenceConditions(db, input.nowSec),
    ...dailyLaneConditions(input),
  ];
}
