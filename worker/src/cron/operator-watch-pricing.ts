import { CACHE_FRESHNESS_LANES, type CacheFreshnessLaneConfig } from "@shared/lib/api-freshness";
import { CRON_INTERVALS, CRON_JOB_DEFINITIONS, getCronSlotStartedAtForSchedule } from "@shared/lib/cron-jobs";
import { formatIsoDate } from "@shared/lib/format";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC } from "@shared/lib/status-thresholds";
import type { CacheStatus } from "@shared/types/status";
import { HOUR_SECONDS } from "@shared/lib/time-constants";
import { getReferenceSessionState, type ReferenceMarket } from "@shared/lib/reference-market-hours";
import { getCircuitRecordsForSources } from "../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { getCaches } from "../lib/db-cache";
import { cronEventCacheKey } from "../lib/cron-logger";
import { loadFxAdmissionCoverage } from "../lib/fx-admission-coverage";
import { OXR_LAST_SUCCESS_KEY, REALTIME_FX_CURRENCY_TO_PEG } from "../lib/fx-config";
import { parseJsonObject } from "../lib/json-parse";
import {
  STABLECOIN_MARKET_HOURS_CALENDARS,
  STABLECOIN_PRICE_GAP_REVIEWS,
} from "../lib/stablecoin-publication-reviews";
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

const ACTIVE_NON_NAV_CURRENCIES: ReadonlySet<string> = new Set(
  WORKER_ACTIVE_STABLECOINS
    .filter((coin) => !coin.flags.navToken)
    .map((coin) => coin.flags.pegCurrency),
);

const WATCHED_REFERENCE_CURRENCIES: readonly { currency: string; market: ReferenceMarket }[] = [
  ...Object.keys(REALTIME_FX_CURRENCY_TO_PEG).map((currency) => ({ currency, market: "fx" as const })),
  { currency: "GOLD", market: "metal" as const },
  { currency: "SILVER", market: "metal" as const },
].filter((entry) => ACTIVE_NON_NAV_CURRENCIES.has(entry.currency));

const FX_CIRCUIT_KEYS: ReadonlySet<string> = new Set([
  CIRCUIT_SOURCE.FX_FRANKFURTER,
  CIRCUIT_SOURCE.FX_REALTIME,
  CIRCUIT_SOURCE.CHAINLINK_FEEDS,
]);

/**
 * Tier-1 pricing circuits watched by the ops-only sentinel (>=2 consecutive
 * cycles open). Public `/health` retains `PUBLIC_CIRCUIT_IMPACT_QUORUM = 3`.
 */
const TIER1_PRICING_CIRCUIT_SOURCES = [
  CIRCUIT_SOURCE.DL_STABLECOINS,
  CIRCUIT_SOURCE.DL_COINS,
  CIRCUIT_SOURCE.CG_PRICES,
  CIRCUIT_SOURCE.BINANCE_PRICES,
  CIRCUIT_SOURCE.KRAKEN_PRICES,
  CIRCUIT_SOURCE.BITSTAMP_PRICES,
  CIRCUIT_SOURCE.COINBASE_PRICES,
  CIRCUIT_SOURCE.CURVE_ONCHAIN,
  CIRCUIT_SOURCE.CURVE_ORACLE,
  CIRCUIT_SOURCE.FX_FRANKFURTER,
  CIRCUIT_SOURCE.FX_REALTIME,
  CIRCUIT_SOURCE.CHAINLINK_FEEDS,
] as const;

const REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD = 5;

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

async function tier1PricingCircuitConditions(
  db: D1Database,
  now: number,
): Promise<OperatorWatchCondition[]> {
  let result: Awaited<ReturnType<typeof getCircuitRecordsForSources>>;
  try {
    result = await getCircuitRecordsForSources(db, TIER1_PRICING_CIRCUIT_SOURCES);
  } catch {
    return [{
      section: "fx-rates",
      id: FX_EVIDENCE_UNAVAILABLE_ID,
      active: false,
      unknown: true,
      label: "Tier-1 pricing circuit evidence unavailable",
    }];
  }
  const invalidSet = new Set(result.invalidSources);
  return TIER1_PRICING_CIRCUIT_SOURCES.map((source): OperatorWatchCondition => {
    if (invalidSet.has(source)) {
      return {
        section: "fx-rates",
        id: `tier1-pricing-circuit-open:${source}`,
        active: false,
        unknown: true,
        label: `tier-1 pricing circuit ${source} state unreadable`,
      };
    }
    const record = result.records[source];
    const cycleSec = FX_CIRCUIT_KEYS.has(source)
      ? CRON_INTERVALS["sync-fx-rates"]
      : CRON_INTERVALS["sync-stablecoins"];
    const thresholdSec = 2 * cycleSec;
    const isDownState = record?.state === "open" || record?.state === "half-open";
    const outageSince = isDownState ? (record.firstOpenedAt ?? record.openedAt) : null;
    const isDown = isDownState && outageSince != null && outageSince <= now;
    const openAgeSec = isDown ? now - outageSince : 0;
    return {
      section: "fx-rates",
      id: `tier1-pricing-circuit-open:${source}`,
      active: isDown && openAgeSec >= thresholdSec,
      unknown: false,
      label: `tier-1 pricing circuit ${source} ${record?.state === "half-open" ? "half-open" : "open"} for ${Math.floor(openAgeSec / 60)}m (>=2 cycles / ${Math.floor(thresholdSec / 60)}m; ops-only)`,
    };
  });
}

function reviewRegistryConditions(nowSec: number): OperatorWatchCondition[] {
  const gapExpiring: string[] = [];
  const gapExpired: string[] = [];
  for (const review of STABLECOIN_PRICE_GAP_REVIEWS) {
    if (review.reviewedAt > nowSec) continue;
    const remaining = review.expiresAt - nowSec;
    if (remaining <= 0) gapExpired.push(review.stablecoinId);
    else if (remaining <= STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC) gapExpiring.push(review.stablecoinId);
  }
  const calExpiring: string[] = [];
  const calExpired: string[] = [];
  for (const calendar of STABLECOIN_MARKET_HOURS_CALENDARS) {
    if (calendar.reviewedAt > nowSec) continue;
    const remaining = calendar.reviewDeadline - nowSec;
    if (remaining <= 0) calExpired.push(calendar.calendarId);
    else if (remaining <= STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC) calExpiring.push(calendar.calendarId);
  }
  const gapParts: string[] = [];
  if (gapExpired.length > 0) {
    const sev = gapExpired.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "WARNING batch " : "";
    gapParts.push(`${sev}${gapExpired.length} expired (${gapExpired.slice(0, 6).join(", ")}${gapExpired.length > 6 ? "…" : ""})`);
  }
  if (gapExpiring.length > 0) {
    const sev = gapExpiring.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "WARNING batch " : "";
    gapParts.push(`${sev}${gapExpiring.length} expiring <48h (${gapExpiring.slice(0, 6).join(", ")}${gapExpiring.length > 6 ? "…" : ""})`);
  }
  const calParts: string[] = [];
  if (calExpired.length > 0) calParts.push(`${calExpired.length} expired (${calExpired.join(", ")})`);
  if (calExpiring.length > 0) calParts.push(`${calExpiring.length} expiring <48h (${calExpiring.join(", ")})`);
  return [
    {
      section: "fx-rates",
      id: "pricing-review-expiry:gap-reviews",
      active: gapExpired.length > 0 || gapExpiring.length > 0,
      unknown: false,
      label: gapParts.length > 0
        ? `price-gap reviews: ${gapParts.join("; ")}`
        : "price-gap reviews current",
    },
    {
      section: "fx-rates",
      id: "pricing-review-expiry:market-hours-calendars",
      active: calExpired.length > 0 || calExpiring.length > 0,
      unknown: false,
      label: calParts.length > 0
        ? `market-hours calendars: ${calParts.join("; ")}`
        : "market-hours calendars current",
    },
  ];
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
  const sessions = {
    fx: getReferenceSessionState("fx", now),
    metal: getReferenceSessionState("metal", now),
  } as const;
  for (const { currency, market } of WATCHED_REFERENCE_CURRENCIES) {
    const session = sessions[market];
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
  "tier1-pricing-circuit-open": "tier1-pricing-circuit-open",
  "pricing-review-expiry": "pricing-review-expiry",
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
    ...await tier1PricingCircuitConditions(db, input.nowSec),
    ...reviewRegistryConditions(input.nowSec),
    ...dailyLaneConditions(input),
  ];
}
