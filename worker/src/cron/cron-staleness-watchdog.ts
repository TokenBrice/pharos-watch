import {
  CACHE_FRESHNESS_LANES,
  type CacheFreshnessLaneKey,
  type CacheFreshnessLaneConfig,
} from "@shared/lib/api-freshness";
import { CRON_JOB_DEFINITIONS, type CronJobMeta } from "@shared/lib/cron-jobs";
import { CRON_RUNS_RETENTION_SEC } from "@shared/lib/retention-policy";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { CacheStatus } from "@shared/types/status";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { runBoundedPrune } from "../lib/bounded-prune";
import { createBudgetedD1Retry, type OverloadRetryOptions } from "../lib/d1-overload-retry";
import { DETAIL_WRITE_FAILURE_KEY_PREFIX } from "../lib/detail-cache-generation";
import type { CronResult } from "../lib/cron-logger";
import { buildInClause, chunkArray, D1_MAX_BOUND_PARAMETERS, keyPrefixRange, runChunkedInFilter } from "../lib/db";
import { buildCacheStatuses } from "../lib/status/cache-freshness";
import { getCacheJson, getCaches, setCache } from "../lib/db-cache";
import { parseJsonObject } from "../lib/json-parse";
import type { TelegramCreds } from "../telegram/delivery/telegram";
import {
  classifyFreshness,
  loadProducerFreshnessFacts,
  type ProducerFreshnessFact,
} from "../lib/status/freshness-oracle";
import { rethrowIfAborted } from "../lib/abort";
import { loadSafetyScoreV9PublicationHealth } from "../lib/safety-score-v9/publication-health";
import type { WorkerCanaryMode } from "../lib/worker-canary-mode";
import { recordOperatorAlertReceipt } from "../lib/status/operator-alert-health";
import {
  buildSupplyIntegrityConditions,
  compactSupplyIntegrityReport,
  confirmSupplyIntegrityConditions,
  loadSupplyIntegrityReport,
} from "../lib/supply-integrity";
import type { CronSentinelFreshnessRuleId } from "./cron-sentinel-rules";
import {
  classifyFreshnessConditionTier,
  dispatchOperatorAlertPlan,
  flushOperatorDailyDigest,
  flushOperatorP2Queue,
  formatOperatorAlertCard,
  isEntryOnlyWatchCondition,
  isOperatorQuietHours,
  OPERATOR_ADMIN_URLS,
  OPERATOR_STANDING_MIN_AGE_SEC,
  OPERATOR_WATCH_SECTIONS,
  OPERATOR_WATCHES,
  operatorWatchConditionKey,
  operatorWatchIdOfKey,
  operatorWatchSectionOfKey,
  readWriteWatchdogState,
  type OperatorAlertTier,
  type OperatorStandingItem,
} from "./operator-alert-policy";
import { loadCanaryOperatorWatch } from "./operator-watch-canary";
import { loadProbeOperatorWatch } from "./operator-watch-probe";
import {
  buildPricingOperatorConditions,
  pricingOperatorRuleIds,
  pricingOperatorUnknownSections,
} from "./operator-watch-pricing";
import { loadBlacklistConfigWatchConditions } from "./operator-watch-blacklist";
import { loadApiKeyExpiryWatchConditions } from "./operator-watch-api-keys";
import { loadMintBurnStuckConfigWatchConditions } from "./operator-watch-mintburn";
import { loadDexYieldWatchConditions } from "./operator-watch-dex-yield";
import { loadPsiDailyCoverage } from "./operator-watch-psi-daily";
import type { OperatorWatchCondition, OperatorWatchSection } from "./operator-watch-types";

// Registry-derived lanes prove freshness from cron_runs MAX(started_at), and
// prune-cron-history deletes cron_runs rows older than one week. A producer
// whose 3x-interval staleness threshold exceeds that retention (e.g. the
// monthly yield-coverage-audit) can never be observed fresh here and would
// alert forever; such cadences need their own audit trail, not this watchdog.

const WATCHDOG_STATE_KEY = "cron-staleness-watchdog:producer-state:v1";
const WATCHDOG_ALERT_KEY = "cron-staleness-watchdog:alert:direct:v1";
const WATCHDOG_P2_ALERT_KEY = "cron-staleness-watchdog:alert:p2:v1";
/**
 * Two 15-minute ticks less a start-jitter margin. At exactly 30 minutes a tick
 * that starts a few seconds early stays in cooldown and delays the page by 15.
 */
export const CRON_STALENESS_ALERT_COOLDOWN_SEC = 28 * 60;

/** Keys split into `-expired` / `-expiring`: drop them silently, since their disappearance is not a recovery. */
const RETIRED_WATCH_KEYS: ReadonlySet<string> = new Set([
  "fx-rates:pricing-review-expiry:gap-reviews",
  "fx-rates:pricing-review-expiry:market-hours-calendars",
]);

export interface ProducerFreshnessLane {
  producerJob: string;
  laneKey: CacheFreshnessLaneKey | null;
  cacheKey: string | null;
  producerIntervalSec: number;
  thresholdSec: number;
  /**
   * A control-plane job excluded from consumer-publication lanes whose newest
   * completed run (rather than a consumer output clock) proves liveness.
   */
  livenessOnly?: boolean;
}

export function deriveCronFreshnessProducers(
  definitions: readonly CronJobMeta[] = CRON_JOB_DEFINITIONS,
): ProducerFreshnessLane[] {
  const cacheLaneByProducer = new Map(
    (Object.entries(CACHE_FRESHNESS_LANES) as Array<[CacheFreshnessLaneKey, CacheFreshnessLaneConfig]>).map(
      ([laneKey, lane]) => [lane.producerJob, { laneKey, lane }],
    ),
  );

  return definitions.flatMap((definition): ProducerFreshnessLane[] => {
    const livenessOnly = definition.operatorFreshness?.observation === "completed-run";
    if (definition.freshnessSurface === "none" && !livenessOnly) return [];
    const cacheLane = cacheLaneByProducer.get(definition.job);
    if (cacheLane) {
      return [{
        producerJob: definition.job,
        laneKey: cacheLane.laneKey,
        cacheKey: cacheLane.lane.cacheKey,
        producerIntervalSec: cacheLane.lane.producerIntervalSec,
        thresholdSec: cacheLane.lane.producerIntervalSec * 2,
      }];
    }
    if (definition.intervalSec * 3 > CRON_RUNS_RETENTION_SEC) return [];
    // Registry producers without an existing lane budget tolerate two missed
    // runs and become stale at 3x their canonical producer interval. A
    // liveness-only control-plane job publishes no consumer output, so one
    // missed invocation is the reviewed budget and the alert names it.
    const thresholdSec = definition.intervalSec * (definition.operatorFreshness?.staleAfterIntervals ?? 3);
    if (thresholdSec > CRON_RUNS_RETENTION_SEC) return [];
    return [{
      producerJob: definition.job,
      laneKey: null,
      cacheKey: null,
      producerIntervalSec: definition.intervalSec,
      thresholdSec,
      ...(livenessOnly ? { livenessOnly } : {}),
    }];
  });
}

// Markers written by the detail handler when a per-coin cache write fails or
// exceeds the D1 value cap (see stablecoin-detail/shared.ts). Demand-refreshed
// detail rows can't be age-monitored like cron lanes (an old row may just be
// an unvisited coin), so the write failure itself is the staleness signal. An
// unresolved active-coin marker stays a failure until the recovery fence deletes it, not
// until it merely ages out of a freshness window.
const DETAIL_WRITE_FAILURE_RETENTION_SEC = 7 * 24 * 3600;
/** Per-invocation delete budget for expired non-active/orphan markers (hourly sentinel lane). */
const DETAIL_WRITE_FAILURE_PRUNE_BUDGET = 500;

export interface DetailWriteFailureObservation {
  stablecoinId: string;
  reason: string;
  bytes: number | null;
  ageSeconds: number | null;
}

export async function loadDetailWriteFailures(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DetailWriteFailureObservation[]> {
  const { retry, options: retryOptions } = createBudgetedD1Retry(60_000, signal);
  const markerRange = keyPrefixRange(DETAIL_WRITE_FAILURE_KEY_PREFIX);
  // Retain unresolved evidence for active coins, bounded to one row per ID.
  // Non-active and orphan markers expire; cap that cleanup via runBoundedPrune
  // so ambiguous commits never replay DELETE LIMIT past the per-run ceiling.
  const activeIdsJson = JSON.stringify([...WORKER_ACTIVE_IDS]);
  await runBoundedPrune({
    batchLimit: DETAIL_WRITE_FAILURE_PRUNE_BUDGET,
    runLimit: DETAIL_WRITE_FAILURE_PRUNE_BUDGET,
    signal,
    retry: retryOptions,
    deleteBatch: async (limit) => {
      const result = await db
        .prepare(
          `DELETE FROM cache WHERE rowid IN (
             SELECT rowid FROM cache WHERE key >= ? AND key < ? AND updated_at < ?
               AND key NOT IN (SELECT ? || value FROM json_each(?)) LIMIT ?
           )`,
        )
        .bind(
          ...markerRange,
          nowSec - DETAIL_WRITE_FAILURE_RETENTION_SEC,
          DETAIL_WRITE_FAILURE_KEY_PREFIX,
          activeIdsJson,
          limit,
        )
        .run();
      return result.meta?.changes;
    },
  });

  const rows = await retry(() =>
    db
      .prepare("SELECT key, value, updated_at FROM cache WHERE key >= ? AND key < ?")
      .bind(...markerRange)
      .all<{ key: string; value: string; updated_at: number }>(),
  );

  const markerRows = rows.results ?? [];

  // Batch-read the corresponding detail rows' updated_at in a single IN query
  // instead of one getCacheUpdatedAt round-trip per marker.
  const detailKeyByMarkerKey = new Map(
    markerRows.map((row) => [row.key, `detail:${row.key.slice(DETAIL_WRITE_FAILURE_KEY_PREFIX.length)}`]),
  );
  const detailUpdatedAtByKey = new Map<string, number>();
  if (detailKeyByMarkerKey.size > 0) {
    await runChunkedInFilter(
      [...new Set(detailKeyByMarkerKey.values())],
      (inClauseSql) => `SELECT key, updated_at FROM cache WHERE key IN (${inClauseSql})`,
      async (sql, binds) => {
        const detailRows = await retry(() =>
          db
            .prepare(sql)
            .bind(...binds)
            .all<{ key: string; updated_at: number }>(),
        );
        for (const detailRow of detailRows.results ?? []) {
          detailUpdatedAtByKey.set(detailRow.key, detailRow.updated_at);
        }
      },
    );
  }

  const unresolvedMarkers: typeof markerRows = [];
  const recoveredMarkers: typeof markerRows = [];
  for (const row of markerRows) {
    // A later detail write is only a recovery candidate until fenced cleanup confirms it.
    const detailUpdatedAt = detailUpdatedAtByKey.get(detailKeyByMarkerKey.get(row.key) ?? "");
    if (detailUpdatedAt != null && detailUpdatedAt > row.updated_at) {
      recoveredMarkers.push(row);
      continue;
    }

    unresolvedMarkers.push(row);
  }

  // Fence cleanup to the scanned marker, including same-second replacements,
  // and recheck recovery in the DELETE rather than trusting the earlier read.
  for (const chunk of chunkArray(recoveredMarkers, Math.floor(D1_MAX_BOUND_PARAMETERS / 4))) {
    const deleted = await retry(() =>
      db
        .prepare(
          `WITH recovered(marker_key, marker_updated_at, marker_value, detail_key) AS (
             VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}
           )
           DELETE FROM cache WHERE EXISTS (
             SELECT 1 FROM recovered JOIN cache AS detail ON detail.key = recovered.detail_key
             WHERE cache.key = recovered.marker_key
               AND cache.updated_at = recovered.marker_updated_at
               AND cache.value = recovered.marker_value
               AND detail.updated_at > cache.updated_at
           )`,
        )
        .bind(...chunk.flatMap((row) => [
          row.key, row.updated_at, row.value, detailKeyByMarkerKey.get(row.key)!,
        ]))
        .run(),
    );
    if (deleted.meta.changes !== chunk.length) {
      const inClause = buildInClause(chunk.map((row) => row.key));
      const retained = await retry(() => db
        .prepare(`SELECT key, value, updated_at FROM cache WHERE key IN (${inClause.sql})`)
        .bind(...inClause.binds)
        .all<(typeof markerRows)[number]>());
      unresolvedMarkers.push(...(retained.results ?? []));
    }
  }
  return unresolvedMarkers.map((row) => {
    let reason = "unknown";
    let bytes: number | null = null;
    const parsed = parseJsonObject(row.value);
    if (typeof parsed?.reason === "string") reason = parsed.reason;
    if (typeof parsed?.bytes === "number") bytes = parsed.bytes;
    return {
      stablecoinId: row.key.slice(DETAIL_WRITE_FAILURE_KEY_PREFIX.length),
      reason,
      bytes,
      ageSeconds: assessFreshnessTimestamp(nowSec, row.updated_at).ageSeconds,
    };
  });
}

export interface CronStalenessObservation {
  laneKey: CacheFreshnessLaneKey | null;
  cacheKey: string | null;
  producerJob: string;
  ageSeconds: number | null;
  publishedAt: number | null;
  generationId: string | null;
  assessedAt: number;
  thresholdSec: number;
  producerThresholdSec: number;
  endpointThresholdSec: number;
  availabilityThresholdSec: number;
  availabilityImpacting: boolean;
  livenessOnly?: boolean;
}

function isAgeStale(ageSeconds: number | null, thresholdSec: number): boolean {
  return ageSeconds == null || Number.isNaN(ageSeconds) || Math.max(0, ageSeconds) > thresholdSec;
}

function buildFullObservation(
  laneKey: CacheFreshnessLaneKey,
  lane: CacheFreshnessLaneConfig,
  cache: Pick<CacheStatus, "ageSeconds" | "publishedAt" | "generationId"> | undefined,
  assessedAt: number,
): CronStalenessObservation {
  const thresholdSec = lane.producerIntervalSec * 2;
  const ageSeconds = cache?.ageSeconds ?? null;
  return {
    laneKey,
    cacheKey: lane.cacheKey,
    producerJob: lane.producerJob,
    ageSeconds,
    publishedAt: cache?.publishedAt ?? null,
    generationId: cache?.generationId ?? null,
    assessedAt,
    thresholdSec,
    producerThresholdSec: thresholdSec,
    endpointThresholdSec: lane.endpointMaxAgeSec,
    availabilityThresholdSec: lane.availabilityMaxAgeSec,
    availabilityImpacting: isAgeStale(ageSeconds, lane.availabilityMaxAgeSec),
  };
}

function buildCronObservation(
  producer: ProducerFreshnessLane,
  fact: ProducerFreshnessFact | undefined,
  nowSec: number,
): CronStalenessObservation {
  const lastSuccessAt = producer.livenessOnly
    ? fact?.lastLivenessAt ?? null
    : fact?.lastSuccessAt ?? null;
  const classification = classifyFreshness(
    {
      job: producer.producerJob,
      lastSuccessAt,
      lastLivenessAt: lastSuccessAt,
      lastRunAt: fact?.lastRunAt ?? null,
      expectedIntervalSec: producer.producerIntervalSec,
      lastStatus: fact?.lastStatus ?? null,
    },
    producer.livenessOnly
      ? {
          watchAt: { absoluteSec: producer.producerIntervalSec },
          staleAt: { absoluteSec: producer.thresholdSec },
        }
      : {
          watchAt: { multiplier: 2 },
          staleAt: { multiplier: 3 },
        },
    nowSec,
  );
  const ageSeconds = classification.ageSec;
  return {
    laneKey: producer.laneKey,
    cacheKey: producer.cacheKey,
    producerJob: producer.producerJob,
    ageSeconds,
    publishedAt: lastSuccessAt,
    generationId: null,
    assessedAt: nowSec,
    thresholdSec: producer.thresholdSec,
    producerThresholdSec: producer.thresholdSec,
    endpointThresholdSec: producer.thresholdSec,
    availabilityThresholdSec: producer.thresholdSec,
    availabilityImpacting: classification.state === "stale",
    ...(producer.livenessOnly ? { livenessOnly: true } : {}),
  };
}

function isStale(observation: CronStalenessObservation): boolean {
  return isAgeStale(observation.ageSeconds, observation.thresholdSec);
}

interface DependencyRecoveryCheck {
  root: string;
  dependent: string;
  state: "both-stale" | "root-recovered-dependent-stale" | "healthy" | "unknown";
  rootAgeSeconds: number | null;
  dependentAgeSeconds: number | null;
}

function buildDependencyRecoveryChecks(observations: readonly CronStalenessObservation[]): DependencyRecoveryCheck[] {
  const byCacheKey = new Map(
    observations.flatMap((observation) => observation.cacheKey == null ? [] : [[observation.cacheKey, observation] as const]),
  );
  return CRON_JOB_DEFINITIONS.flatMap((definition) =>
    (definition.operatorRecoveryDependencies ?? []).flatMap(({ rootCacheKey, dependentCacheKey }): DependencyRecoveryCheck[] => {
      const dexLiquidity = byCacheKey.get(rootCacheKey);
      const dews = byCacheKey.get(dependentCacheKey);
      if (!dexLiquidity || !dews) {
        return [
          {
            root: rootCacheKey,
            dependent: dependentCacheKey,
            state: "unknown",
            rootAgeSeconds: dexLiquidity?.ageSeconds ?? null,
            dependentAgeSeconds: dews?.ageSeconds ?? null,
          },
        ];
      }

      const rootStale = isStale(dexLiquidity);
      const dependentStale = isStale(dews);
      const state =
        rootStale && dependentStale
          ? "both-stale"
          : !rootStale && dependentStale
            ? "root-recovered-dependent-stale"
            : "healthy";
      return [
        {
          root: rootCacheKey,
          dependent: dependentCacheKey,
          state,
          rootAgeSeconds: dexLiquidity.ageSeconds,
          dependentAgeSeconds: dews.ageSeconds,
        },
      ];
    }),
  );
}

interface StoredConditionState {
  state: "ok" | "stale";
  label?: string;
  /** Current severity of the open condition. */
  tier?: OperatorAlertTier;
  paged?: boolean;
  /** Loudest tier delivered this episode: escalation re-pages once, and the recovery matches it. */
  pagedTier?: OperatorAlertTier;
  raisedAt?: number;
  entryOnly?: boolean;
}

function isOperatorAlertTier(value: unknown): value is OperatorAlertTier {
  return value === "P1" || value === "P2" || value === "P3";
}

/** Entries written before `pagedTier` existed were paged at their stored tier. */
function deliveredTier(entry: StoredConditionState | undefined): OperatorAlertTier | undefined {
  if (!entry?.paged) return undefined;
  return entry.pagedTier ?? entry.tier;
}

type ProducerFreshnessState = Record<string, StoredConditionState>;

const WAIT_OUT_WINDOW: OverloadRetryOptions = { waitOutResourceWindow: true };

type ParsedProducerFreshnessState =
  | { status: "missing"; state: ProducerFreshnessState }
  | { status: "ok"; state: ProducerFreshnessState }
  | { status: "invalid"; state: null };

/**
 * Backward-compatible reader: supports both legacy `"ok" | "stale"` and
 * structured entries, while strictly distinguishing absent state from corrupt
 * JSON or malformed individual entries (ADR-28).
 */
function parseProducerFreshnessStateStrict(value: string | null | undefined): ParsedProducerFreshnessState {
  if (value == null) return { status: "missing", state: {} };
  const parsed = parseJsonObject(value);
  if (!parsed) return { status: "invalid", state: null };
  const result: ProducerFreshnessState = {};
  for (const [key, raw] of Object.entries(parsed)) {
    if (raw === "ok" || raw === "stale") {
      const section = operatorWatchSectionOfKey(key);
      const id = operatorWatchIdOfKey(key, section);
      result[key] = {
        state: raw,
        ...(raw === "stale" ? { tier: classifyFreshnessConditionTier(section, id), paged: true } : {}),
      };
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "invalid", state: null };
    }
    const record = raw as Record<string, unknown>;
    if (record.state !== "ok" && record.state !== "stale") {
      return { status: "invalid", state: null };
    }
    if (record.label !== undefined && typeof record.label !== "string") {
      return { status: "invalid", state: null };
    }
    if (record.tier !== undefined && !isOperatorAlertTier(record.tier)) {
      return { status: "invalid", state: null };
    }
    if (record.pagedTier !== undefined && !isOperatorAlertTier(record.pagedTier)) {
      return { status: "invalid", state: null };
    }
    if (record.paged !== undefined && typeof record.paged !== "boolean") {
      return { status: "invalid", state: null };
    }
    if (record.raisedAt !== undefined && (typeof record.raisedAt !== "number" || !Number.isFinite(record.raisedAt))) {
      return { status: "invalid", state: null };
    }
    if (record.entryOnly !== undefined && typeof record.entryOnly !== "boolean") {
      return { status: "invalid", state: null };
    }
    result[key] = {
      state: record.state,
      ...(record.label !== undefined ? { label: record.label } : {}),
      ...(record.tier !== undefined ? { tier: record.tier } : {}),
      ...(record.paged !== undefined ? { paged: record.paged } : {}),
      ...(record.pagedTier !== undefined ? { pagedTier: record.pagedTier } : {}),
      ...(record.raisedAt !== undefined ? { raisedAt: record.raisedAt } : {}),
      ...(record.entryOnly !== undefined ? { entryOnly: record.entryOnly } : {}),
    };
  }
  return { status: "ok", state: result };
}

function parseProducerFreshnessStateOrThrow(value: string | null | undefined): ProducerFreshnessState {
  const parsed = parseProducerFreshnessStateStrict(value);
  if (parsed.status === "invalid") {
    throw new Error("producer freshness watchdog state invalid");
  }
  return parsed.state;
}

function serializeProducerFreshnessState(state: ProducerFreshnessState): string {
  const compact: Record<string, "ok" | StoredConditionState> = {};
  for (const [key, entry] of Object.entries(state)) {
    compact[key] = entry.state === "ok" ? "ok" : entry;
  }
  return JSON.stringify(compact);
}

interface TieredTransitionItem {
  key: string;
  section: OperatorWatchSection;
  id: string;
  label: string;
  tier: OperatorAlertTier;
  direction: "raised" | "recovered";
}

function formatBoundedGroupLabels(labels: readonly string[], budgetChars: number): string {
  const full = labels.join(", ");
  if (full.length <= budgetChars) return full;
  const shown: string[] = [];
  let len = 0;
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i]!;
    const sep = shown.length > 0 ? ", " : "";
    const remaining = labels.length - shown.length - 1;
    const suffix = remaining > 0 ? `, +${remaining} more` : "";
    const available = budgetChars - len - sep.length - suffix.length;
    if (available <= 0) break;
    if (label.length > available) {
      if (shown.length > 0) break;
      const trimmed = `${label.slice(0, Math.max(1, available - 1)).trimEnd()}…`;
      shown.push(trimmed);
      len += sep.length + trimmed.length;
      continue;
    }
    shown.push(label);
    len += sep.length + label.length;
  }
  const hidden = labels.length - shown.length;
  const body = shown.join(", ");
  return hidden > 0 ? `${body}${body ? ", " : ""}+${hidden} more` : body;
}

/**
 * A recovery repeats the evidence that raised it, so frame that evidence as
 * past: the bare label ("resolved 0/2 (errors: ...)") reads as a live failure.
 */
function formatRecoveredLabel(id: string, label: string | undefined): string {
  if (!label || label === id) return id;
  const evidence = label.startsWith(id) && /^[:\s]/.test(label.slice(id.length))
    ? label.slice(id.length).replace(/^[:\s]+/, "")
    : label.replace(` (${id})`, "");
  return `${id} (was: ${evidence.replace(/^\(([^()]*)\)$/, "$1")})`;
}

function buildTieredFreshnessCard(
  tier: "P1" | "P2",
  items: readonly TieredTransitionItem[],
): string {
  const raised = items.filter((item) => item.direction === "raised");
  const recovered = items.filter((item) => item.direction === "recovered");
  const primarySection = (raised[0] ?? recovered[0])!.section;
  const watch = OPERATOR_WATCHES[primarySection];
  const uniqueSections = new Set(items.map((item) => item.section));
  const area = uniqueSections.size === 1 ? watch.area : "Operations";
  const headline = raised.length > 0
    ? uniqueSections.size === 1
      ? watch.title
      : `${raised.length} ${tier} operational alert${raised.length === 1 ? "" : "s"}`
    : uniqueSections.size === 1
      ? watch.recoveredTitle
      : `${recovered.length} operational condition${recovered.length === 1 ? "" : "s"} recovered`;

  // Group by (section, direction) with per-group char budget so a systemic
  // 200-coin cohort cannot crowd out sibling sections in the same card.
  const groups: Array<{ title: string; labels: string[] }> = [];
  for (const section of OPERATOR_WATCH_SECTIONS) {
    const descriptor = OPERATOR_WATCHES[section];
    const sectionRaised = raised.filter((item) => item.section === section).map((item) => item.label);
    if (sectionRaised.length > 0) {
      groups.push({ title: descriptor.raisedTitle, labels: sectionRaised });
    }
    const sectionRecovered = recovered.filter((item) => item.section === section).map((item) => item.label);
    if (sectionRecovered.length > 0) {
      groups.push({ title: descriptor.recoveredTitle, labels: sectionRecovered });
    }
  }
  const perGroupBudget = Math.max(120, Math.floor(2_800 / Math.max(1, groups.length)));
  const details = groups.map((group) => `${group.title}: ${formatBoundedGroupLabels(group.labels, perGroupBudget)}`);

  return formatOperatorAlertCard({
    tier: raised.length > 0 ? tier : "resolved",
    area,
    headline,
    details,
    ...(raised.length > 0 ? {
      publicImpact: uniqueSections.size === 1
        ? watch.publicImpact
        : "Multiple subsystems reported issues; check impacted lanes in admin triage.",
      owner: uniqueSections.size === 1
        ? watch.owner
        : "Engineering / coding agent (open admin triage to prioritize).",
    } : {}),
    adminUrl: uniqueSections.size === 1 ? watch.adminUrl : OPERATOR_ADMIN_URLS.triage,
  });
}

export interface CronStalenessWatchdogOptions {
  /**
   * Private operator chat credentials. Freshness transitions are ops signal,
   * not audience content: they must never be sent with the public digest
   * channel creds. Null suppresses delivery and leaves transitions pending.
   */
  operatorTelegramCreds?: TelegramCreds | null;
  /** Selects the active canary cohort for the operator transition set. */
  workerCanaryMode?: WorkerCanaryMode;
}

interface ComputedFreshnessTransitions {
  next: ProducerFreshnessState;
  stale: string[];
  recovered: string[];
  p1Items: TieredTransitionItem[];
  p2Items: TieredTransitionItem[];
  p3Items: TieredTransitionItem[];
  activeFreshnessKeys: Set<string>;
  standingItems: OperatorStandingItem[];
}

/**
 * Pure transition calculator: computes next persisted state, tiered raises /
 * recoveries, active freshness keys, and >6h standing items without touching D1
 * or Telegram. ADR-31 unknown conditions and unknown sections retain prior state.
 */
function computeFreshnessTransitions(params: {
  previous: ProducerFreshnessState;
  conditions: readonly OperatorWatchCondition[];
  unknownSections?: readonly OperatorWatchSection[];
  nowSec: number;
}): ComputedFreshnessTransitions {
  const { previous, nowSec } = params;
  const next: ProducerFreshnessState = {};
  const seen = new Set<string>();
  const stale: string[] = [];
  const recovered: string[] = [];
  const p1Items: TieredTransitionItem[] = [];
  const p2Items: TieredTransitionItem[] = [];
  const p3Items: TieredTransitionItem[] = [];
  const activeFreshnessKeys = new Set<string>();

  for (const condition of params.conditions) {
    const key = operatorWatchConditionKey(condition);
    seen.add(key);
    const current: "ok" | "stale" = condition.active ? "stale" : "ok";
    const priorEntry = previous[key];
    const prior = priorEntry?.state ?? "ok";
    const tier = classifyFreshnessConditionTier(condition.section, condition.id, condition);
    const label = condition.label ?? condition.id;

    if (condition.unknown) {
      if (prior === "stale" && priorEntry) {
        next[key] = priorEntry;
        activeFreshnessKeys.add(key);
      }
      continue;
    }

    if (current === "stale") {
      activeFreshnessKeys.add(key);
      if (prior === "stale") {
        // Refresh label and severity while preserving original raisedAt and delivery history.
        const pagedTier = deliveredTier(priorEntry);
        next[key] = {
          state: "stale",
          label,
          tier,
          paged: priorEntry?.paged ?? false,
          ...(pagedTier ? { pagedTier } : {}),
          raisedAt: priorEntry?.raisedAt ?? nowSec,
          ...(condition.entryOnly ? { entryOnly: true } : {}),
        };
        // An open warning that worsens to P1 must page: only its P2 card was sent, or it is still queued overnight.
        if (tier === "P1" && priorEntry?.tier !== "P1" && pagedTier !== "P1") {
          stale.push(key);
          p1Items.push({ key, section: condition.section, id: condition.id, label, tier, direction: "raised" });
        }
        continue;
      }
      stale.push(key);
      next[key] = {
        state: "stale",
        label,
        tier,
        paged: false,
        raisedAt: nowSec,
        ...(condition.entryOnly ? { entryOnly: true } : {}),
      };
      const item: TieredTransitionItem = { key, section: condition.section, id: condition.id, label, tier, direction: "raised" };
      if (tier === "P1") p1Items.push(item);
      else if (tier === "P2") p2Items.push(item);
      else p3Items.push(item);
    } else {
      if (OPERATOR_WATCHES[condition.section].keyStyle === "bare") next[key] = { state: "ok" };
      if (prior !== "stale") continue;
      if (condition.entryOnly || priorEntry?.entryOnly) continue;
      recovered.push(key);
      // Only send a recovery ping for conditions that actually paged P1/P2.
      if (priorEntry?.paged === true) {
        const recoveryTier = deliveredTier(priorEntry) === "P1" ? "P1" : "P2";
        const item: TieredTransitionItem = {
          key,
          section: condition.section,
          id: condition.id,
          label: formatRecoveredLabel(condition.id, priorEntry.label),
          tier: recoveryTier,
          direction: "recovered",
        };
        if (recoveryTier === "P1") p1Items.push(item);
        else p2Items.push(item);
      }
    }
  }

  const unknown = new Set(params.unknownSections ?? []);
  for (const [key, priorEntry] of Object.entries(previous)) {
    const section = operatorWatchSectionOfKey(key);
    if (OPERATOR_WATCHES[section].keyStyle === "bare" || seen.has(key)) continue;
    if (unknown.has(section)) {
      if (priorEntry.state === "stale") {
        next[key] = priorEntry;
        activeFreshnessKeys.add(key);
      }
      continue;
    }
    if (priorEntry.state !== "stale" || RETIRED_WATCH_KEYS.has(key)) continue;
    const id = operatorWatchIdOfKey(key, section);
    if (priorEntry.entryOnly || isEntryOnlyWatchCondition(section, id)) continue;
    recovered.push(key);
    if (priorEntry.paged === true) {
      const recoveryTier = deliveredTier(priorEntry) === "P1" ? "P1" : "P2";
      const item: TieredTransitionItem = {
        key,
        section,
        id,
        label: formatRecoveredLabel(id, priorEntry.label),
        tier: recoveryTier,
        direction: "recovered",
      };
      if (recoveryTier === "P1") p1Items.push(item);
      else p2Items.push(item);
    }
  }

  const standingItems: OperatorStandingItem[] = Object.entries(next)
    .flatMap(([key, entry]) => {
      if (entry.state !== "stale") return [];
      const raisedAt = entry.raisedAt ?? null;
      if (raisedAt == null) return [];
      const ageSec = nowSec - raisedAt;
      if (ageSec < OPERATOR_STANDING_MIN_AGE_SEC) return [];
      const section = operatorWatchSectionOfKey(key);
      const id = operatorWatchIdOfKey(key, section);
      return [{
        label: `${OPERATOR_WATCHES[section].raisedTitle}: ${entry.label ?? id}`,
        ageSec,
        tier: entry.tier ?? classifyFreshnessConditionTier(section, id),
      }];
    });

  return { next, stale, recovered, p1Items, p2Items, p3Items, activeFreshnessKeys, standingItems };
}

async function alertOnFreshnessTransitions(params: {
  db: D1Database;
  conditions: readonly OperatorWatchCondition[];
  /** Sections whose evidence could not be read this run keep their prior state. */
  unknownSections?: readonly OperatorWatchSection[];
  nowSec: number;
  operatorTelegramCreds: TelegramCreds | null;
  signal?: AbortSignal;
}): Promise<{
  stale: string[];
  recovered: string[];
  sent: boolean;
  cooldown: boolean;
  deferredQuietHours?: boolean;
  queuedDigest?: boolean;
  deliveryFailed?: boolean;
  queueFull?: boolean;
  queueInvalid?: boolean;
  stateInvalid?: boolean;
  /** A transition exists but no operator chat is configured; nothing was sent. */
  credentialsMissing?: boolean;
  activeFreshnessKeys: Set<string>;
  standingItems: OperatorStandingItem[];
}> {
  // Batch the 3 initial watchdog cache reads into one D1 query (3→1 read).
  const initialCaches = await getCaches(
    params.db,
    [WATCHDOG_STATE_KEY, WATCHDOG_ALERT_KEY, WATCHDOG_P2_ALERT_KEY],
    params.signal,
    WAIT_OUT_WINDOW,
  );
  const stateCache = initialCaches.get(WATCHDOG_STATE_KEY);
  const p1AlertCache = initialCaches.get(WATCHDOG_ALERT_KEY);
  const p2AlertCache = initialCaches.get(WATCHDOG_P2_ALERT_KEY);
  const parsedPrevious = parseProducerFreshnessStateStrict(stateCache?.value);
  if (parsedPrevious.status === "invalid") {
    // Fail closed: preserve the existing state row and queued alerts rather than
    // treating corrupt history as empty and pruning unrecovered items.
    return {
      stale: [],
      recovered: [],
      sent: false,
      cooldown: false,
      stateInvalid: true,
      activeFreshnessKeys: new Set(),
      standingItems: [],
    };
  }
  const previous = parsedPrevious.state;
  const {
    next,
    stale,
    recovered,
    p1Items,
    p2Items,
    p3Items,
    activeFreshnessKeys,
    standingItems,
  } = computeFreshnessTransitions({
    previous,
    conditions: params.conditions,
    unknownSections: params.unknownSections,
    nowSec: params.nowSec,
  });

  const commitState: ProducerFreshnessState = { ...next };
  const restoreBlocked = (items: readonly TieredTransitionItem[]) => {
    for (const item of items) {
      if (previous[item.key]) commitState[item.key] = previous[item.key]!;
      else delete commitState[item.key];
    }
  };
  const markPaged = (items: readonly TieredTransitionItem[]) => {
    for (const item of items) {
      if (item.direction === "raised" && commitState[item.key]?.state === "stale") {
        commitState[item.key] = { ...commitState[item.key]!, paged: true, pagedTier: item.tier };
      }
    }
  };

  let sent = false;
  let cooldown = false;
  let deliveryFailed = false;
  let credentialsMissing = false;
  let deferredQuietHours = false;
  let queuedDigest = false;
  let queueFull = false;
  let queueInvalid = false;

  // P3 transitions always batch into the 09:00 Europe/Paris silent Daily Ops Digest.
  for (const item of p3Items) {
    const watch = OPERATOR_WATCHES[item.section];
    const outcome = await dispatchOperatorAlertPlan({
      db: params.db,
      nowSec: params.nowSec,
      creds: params.operatorTelegramCreds,
      signal: params.signal,
      item: {
        tier: "P3",
        queueItem: {
          key: `freshness:${item.key}`,
          source: "freshness",
          area: watch.area,
          headline: watch.raisedTitle,
          details: [item.label],
          adminUrl: watch.adminUrl,
          queuedAtSec: params.nowSec,
          freshnessKey: item.key,
        },
      },
    });
    if (outcome.status === "queued-digest") {
      queuedDigest = true;
    } else {
      if (outcome.status === "queue-invalid") queueInvalid = true;
      restoreBlocked([item]);
    }
  }

  // P1 transitions page immediately 24/7 with their own dedicated cooldown clock.
  if (p1Items.length > 0) {
    const lastP1At = p1AlertCache ? Number(p1AlertCache.value) : null;
    const outcome = await dispatchOperatorAlertPlan({
      db: params.db,
      nowSec: params.nowSec,
      creds: params.operatorTelegramCreds,
      signal: params.signal,
      item: {
        tier: "P1",
        renderCard: () => buildTieredFreshnessCard("P1", p1Items),
        cooldown: {
          lastSentAtSec: lastP1At,
          cooldownSec: CRON_STALENESS_ALERT_COOLDOWN_SEC,
          cacheKey: WATCHDOG_ALERT_KEY,
          retry: WAIT_OUT_WINDOW,
        },
      },
    });
    if (outcome.status === "sent") {
      sent = true;
      markPaged(p1Items);
    } else {
      if (outcome.status === "cooldown") cooldown = true;
      else if (outcome.status === "credentials-missing") credentialsMissing = true;
      else deliveryFailed = true;
      restoreBlocked(p1Items);
    }
  }

  // P2 transitions respect 22:00-07:30 Europe/Paris quiet hours and use a separate cooldown clock.
  if (p2Items.length > 0) {
    if (isOperatorQuietHours(params.nowSec)) {
      const p2Raises = p2Items.filter((item) => item.direction === "raised");
      for (const item of p2Raises) {
        const watch = OPERATOR_WATCHES[item.section];
        const outcome = await dispatchOperatorAlertPlan({
          db: params.db,
          nowSec: params.nowSec,
          creds: params.operatorTelegramCreds,
          signal: params.signal,
          item: {
            tier: "P2",
            queueItem: {
              key: `freshness:${item.key}`,
              source: "freshness",
              area: watch.area,
              headline: watch.title,
              details: [`${watch.raisedTitle}: ${item.label}`],
              publicImpact: watch.publicImpact,
              owner: watch.owner,
              adminUrl: watch.adminUrl,
              queuedAtSec: params.nowSec,
              freshnessKey: item.key,
            },
          },
        });
        if (outcome.status === "deferred-quiet-hours") {
          deferredQuietHours = true;
        } else {
          if (outcome.status === "queue-full") queueFull = true;
          if (outcome.status === "queue-invalid") queueInvalid = true;
          restoreBlocked([item]);
        }
      }
      // P2 recoveries during quiet hours do not wake the operator; state commits cleanly.
    } else {
      const lastP2At = p2AlertCache ? Number(p2AlertCache.value) : null;
      const outcome = await dispatchOperatorAlertPlan({
        db: params.db,
        nowSec: params.nowSec,
        creds: params.operatorTelegramCreds,
        signal: params.signal,
        item: {
          tier: "P2",
          renderCard: () => buildTieredFreshnessCard("P2", p2Items),
          cooldown: {
            lastSentAtSec: lastP2At,
            cooldownSec: CRON_STALENESS_ALERT_COOLDOWN_SEC,
            cacheKey: WATCHDOG_P2_ALERT_KEY,
            retry: WAIT_OUT_WINDOW,
          },
        },
      });
      if (outcome.status === "sent") {
        sent = true;
        markPaged(p2Items);
      } else {
        if (outcome.status === "cooldown") cooldown = true;
        else if (outcome.status === "credentials-missing") credentialsMissing = true;
        else deliveryFailed = true;
        restoreBlocked(p2Items);
      }
    }
  }

  const serialized = serializeProducerFreshnessState(commitState);
  if (serialized !== stateCache?.value) {
    await setCache(params.db, WATCHDOG_STATE_KEY, serialized, params.signal, WAIT_OUT_WINDOW);
  }

  // A P1 page supersedes the overnight P2 card for the same condition: let the flush prune it.
  for (const key of activeFreshnessKeys) {
    if (deliveredTier(commitState[key]) === "P1") activeFreshnessKeys.delete(key);
  }

  return {
    stale,
    recovered,
    sent,
    cooldown,
    ...(deferredQuietHours ? { deferredQuietHours } : {}),
    ...(queuedDigest ? { queuedDigest } : {}),
    ...(deliveryFailed ? { deliveryFailed } : {}),
    ...(queueFull ? { queueFull } : {}),
    ...(queueInvalid ? { queueInvalid } : {}),
    ...(credentialsMissing ? { credentialsMissing } : {}),
    activeFreshnessKeys,
    standingItems,
  };
}

/** Informational depeg dead-band notices route to the P3 09:00 Europe/Paris Daily Ops Digest. */
async function alertOnDepegNoticeTransitions(params: {
  db: D1Database;
  canaryWatch: Awaited<ReturnType<typeof loadCanaryOperatorWatch>>;
  nowSec: number;
  signal?: AbortSignal;
}) {
  const stateKey = "cron-staleness-watchdog:depeg-notice-state:v1";
  const held = (reason: string) => ({ sent: false, queuedDigest: false, pending: true, reason });
  if (params.canaryWatch.unknown || params.canaryWatch.noticesUnknown) {
    return { sent: false, queuedDigest: false, pending: false, reason: "operator-notice-evidence-unavailable" };
  }
  try {
    const stateRead = await getCacheJson(params.db, stateKey, {
      signal: params.signal,
      retry: WAIT_OUT_WINDOW,
      parse: (parsed) => {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        if (!Object.values(parsed).every((value) => value === true)) return null;
        return parsed as Record<string, boolean>;
      },
    });
    if (stateRead.status === "invalid") return held("operator-notice-state-unavailable");
    const previous = stateRead.status === "ok" ? stateRead.value : {};
    const active = (params.canaryWatch.notices ?? []).filter((notice) => notice.active);
    const ids = new Set(active.map((notice) => notice.id));
    const next = Object.fromEntries(Object.entries(previous).filter(([id]) => ids.has(id)));
    if (Object.keys(next).length !== Object.keys(previous).length || stateRead.status === "missing") {
      await setCache(params.db, stateKey, JSON.stringify(next), params.signal, WAIT_OUT_WINDOW);
    }
    const entered = active.filter((notice) => !next[notice.id]);
    if (entered.length === 0) return { sent: false, queuedDigest: false, pending: false, reason: null };
    let anyQueued = false;
    for (const notice of entered) {
      const outcome = await dispatchOperatorAlertPlan({
        db: params.db,
        nowSec: params.nowSec,
        creds: null,
        signal: params.signal,
        item: {
          tier: "P3",
          queueItem: {
            key: `depeg-notice:${notice.id}`,
            source: "depeg-notice",
            area: "Depeg Notice",
            headline: notice.id,
            details: [notice.label ?? notice.id],
            adminUrl: OPERATOR_ADMIN_URLS.triage,
            queuedAtSec: params.nowSec,
          },
        },
      });
      if (outcome.status !== "queued-digest") return held("operator-alert-queue-invalid");
      next[notice.id] = true;
      anyQueued = true;
    }
    await setCache(params.db, stateKey, JSON.stringify(next), params.signal, WAIT_OUT_WINDOW);
    return { sent: false, queuedDigest: anyQueued, pending: false, reason: null };
  } catch (error) {
    rethrowIfAborted(error, params.signal);
    return held("operator-notice-state-unavailable");
  }
}

export async function runCronStalenessWatchdog(
  db: D1Database,
  signal?: AbortSignal,
  options: CronStalenessWatchdogOptions = {},
): Promise<CronResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const status = await buildCacheStatuses(db, nowSec);
  const producers = deriveCronFreshnessProducers(CRON_JOB_DEFINITIONS);
  const cronOnlyProducers = producers.filter((producer) => producer.laneKey == null);
  const producerFacts = await loadProducerFreshnessFacts(
    db,
    nowSec,
    CRON_JOB_DEFINITIONS.filter((definition) =>
      cronOnlyProducers.some((producer) => producer.producerJob === definition.job),
    ),
  );
  const factByJob = new Map(producerFacts.map((fact) => [fact.job, fact]));
  const watchedObservations = producers.map((producer) => producer.laneKey == null
    ? buildCronObservation(
        producer,
        factByJob.get(producer.producerJob),
        nowSec,
      )
    : buildFullObservation(
        producer.laneKey,
        CACHE_FRESHNESS_LANES[producer.laneKey],
        status.caches[CACHE_FRESHNESS_LANES[producer.laneKey].cacheKey],
        nowSec,
      ));
  const stale = watchedObservations.filter(isStale);
  const dependencyRecoveryChecks = buildDependencyRecoveryChecks(watchedObservations);

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("cron staleness watchdog aborted");
  }

  const [detailWriteFailures, safetyPublication, canaryWatch, probeWatch] = await Promise.all([
    loadDetailWriteFailures(db, nowSec, signal),
    loadSafetyScoreV9PublicationHealth(db, signal).then(
      (health) => ({ ok: true as const, health }),
      (error: unknown) => {
        rethrowIfAborted(error, signal);
        return { ok: false as const };
      },
    ),
    loadCanaryOperatorWatch(db, nowSec, options.workerCanaryMode),
    loadProbeOperatorWatch(db, nowSec),
  ]);
  const safetyPublicationHeld = safetyPublication.ok && safetyPublication.health?.status === "held";
  const supplyWatch = await (async () => {
    const report = await loadSupplyIntegrityReport(db, nowSec, { signal });
    const conditions = await confirmSupplyIntegrityConditions(
      db,
      buildSupplyIntegrityConditions(report),
      { signal },
    );
    return { ok: true as const, report, conditions };
  })().then(
    (watch) => watch,
    (error: unknown) => {
      rethrowIfAborted(error, signal);
      return { ok: false as const, report: null, conditions: [] };
    },
  );
  const dexYieldWatch = await loadDexYieldWatchConditions(db, nowSec, signal).catch((error: unknown) => {
    rethrowIfAborted(error, signal);
    return null;
  });
  const psiDailyCoverage = await loadPsiDailyCoverage(db, nowSec, signal);
  const psiDailyCoverageEvaluated =
    psiDailyCoverage.status === "ok" || psiDailyCoverage.status === "shortfall";
  const [blacklistConfigWatch, mintBurnStuckWatch, apiKeyExpiryWatch] = await Promise.all([
    loadBlacklistConfigWatchConditions(db, nowSec, signal),
    loadMintBurnStuckConfigWatchConditions(db, signal),
    loadApiKeyExpiryWatchConditions(db, nowSec),
  ]);
  const unknownSections: OperatorWatchSection[] = [
    ...(safetyPublication.ok ? [] : ["safety-publication" as const]),
    ...(supplyWatch.ok ? [] : ["supply" as const]),
    ...(canaryWatch.unknown ? ["canary" as const] : []),
    ...(probeWatch.unknown ? ["probe" as const] : []),
    ...(dexYieldWatch == null ? ["producer-quality" as const] : []),
    ...(psiDailyCoverageEvaluated ? [] : ["psi-daily-coverage" as const]),
    ...(blacklistConfigWatch.readFailed ? ["blacklist-config" as const] : []),
    ...(mintBurnStuckWatch.readFailed ? ["mint-burn-config" as const] : []),
    ...(apiKeyExpiryWatch.readFailed ? ["api-key-expiry" as const] : []),
  ];
  const pricingConditions = await buildPricingOperatorConditions(
    db,
    { caches: status.caches, nowSec },
  );
  const pricingUnknownSections = pricingOperatorUnknownSections(pricingConditions);
  const blacklistConfigStale = blacklistConfigWatch.conditions.some((condition) => condition.active);
  const mintBurnConfigStuck = mintBurnStuckWatch.conditions.some((condition) => condition.active);
  const producerQualityConditions = dexYieldWatch?.conditions ?? [];
  const producerQualityActive = producerQualityConditions.filter((condition) => condition.active);
  const alertTransitions = await alertOnFreshnessTransitions({
    db,
    conditions: [
      ...watchedObservations.map((observation): OperatorWatchCondition => ({
        section: "producer",
        id: observation.producerJob,
        ...(observation.livenessOnly
          ? {
              label: `${observation.producerJob} (last completed run ` +
                `${observation.ageSeconds == null ? "unavailable" : `${observation.ageSeconds}s`}; ` +
                `budget ${observation.thresholdSec}s)`,
            }
          : {}),
        active: isStale(observation),
      })),
      ...detailWriteFailures.map((failure): OperatorWatchCondition => ({
        section: "detail-write",
        id: failure.stablecoinId,
        label: `${failure.stablecoinId} (${failure.reason})`,
        active: true,
      })),
      ...dependencyRecoveryChecks.map((check): OperatorWatchCondition => ({
        section: "dependency",
        id: `${check.root}->${check.dependent}`,
        active: check.state === "root-recovered-dependent-stale",
        // A dependent still stale while its root regressed (or an unreadable
        // observation pair) is not evidence that it caught up.
        unknown: check.state === "both-stale" || check.state === "unknown",
      })),
      ...(safetyPublication.ok ? [{
        section: "safety-publication" as const,
        id: "v9",
        label: safetyPublicationHeld && safetyPublication.health
          ? `v9 (${safetyPublication.health.reasons.map((reason) => reason.code).join(", ") || "no reason code"})`
          : "v9",
        active: safetyPublicationHeld,
      }] : []),
      ...canaryWatch.conditions.map((condition): OperatorWatchCondition => ({
        section: "canary",
        id: condition.id,
        ...(condition.label ? { label: condition.label } : {}),
        active: condition.active,
        unknown: condition.unknown,
        ...(condition.severity ? { severity: condition.severity } : {}),
      })),
      ...probeWatch.conditions.map((condition): OperatorWatchCondition => ({
        section: "probe",
        id: condition.id,
        ...(condition.label ? { label: condition.label } : {}),
        active: condition.active,
      })),
      ...pricingConditions,
      ...(psiDailyCoverageEvaluated ? [{
        section: "psi-daily-coverage" as const,
        id: "daily",
        label: `daily PSI ${psiDailyCoverage.sampleCount}/${psiDailyCoverage.expectedSampleCount} samples ` +
          `(floor ${psiDailyCoverage.minimumSampleCount})`,
        active: psiDailyCoverage.status === "shortfall",
      }] : []),
      ...supplyWatch.conditions.map((condition): OperatorWatchCondition => ({
        section: "supply",
        id: condition.id,
        label: condition.label,
        active: condition.active,
        unknown: condition.unknown,
      })),
      ...blacklistConfigWatch.conditions,
      ...mintBurnStuckWatch.conditions,
      ...apiKeyExpiryWatch.conditions,
      ...producerQualityConditions,
    ],
    unknownSections: [...unknownSections, ...pricingUnknownSections],
    nowSec,
    operatorTelegramCreds: options.operatorTelegramCreds ?? null,
    signal,
  });
  const activeSupplyConditions = supplyWatch.conditions.filter((condition) => condition.active);
  const apiKeyExpiryActive = apiKeyExpiryWatch.conditions.filter((condition) => condition.active);
  const qualityReasons = [
    ...(stale.length > 0 ? ["producer-output-stale"] : []),
    ...(detailWriteFailures.length > 0 ? ["detail-cache-write-failed"] : []),
    ...(canaryWatch.conditions.some((condition) => condition.active) ? ["canary-finding-active"] : []),
    ...(probeWatch.conditions.some((condition) => condition.active) ? ["probe-path-persistent-failure"] : []),
    ...(activeSupplyConditions.length > 0 ? ["supply-integrity-findings"] : []),
    ...(blacklistConfigStale ? ["blacklist-config-stale"] : []),
    ...(mintBurnConfigStuck ? ["mint-burn-config-stuck"] : []),
    ...(apiKeyExpiryActive.length > 0 ? ["api-key-expiry"] : []),
    ...(blacklistConfigWatch.readFailed ? ["blacklist-config-watch-unavailable"] : []),
    ...(mintBurnStuckWatch.readFailed ? ["mint-burn-config-watch-unavailable"] : []),
    ...(apiKeyExpiryWatch.readFailed ? ["api-key-expiry-watch-unavailable"] : []),
    ...(pricingUnknownSections.length > 0 ? ["fx-evidence-watch-unavailable"] : []),
    ...(producerQualityActive.length > 0 ? ["producer-quality-regression"] : []),
    ...(psiDailyCoverage.status === "shortfall" ? ["psi-daily-sample-coverage"] : []),
  ];
  const noticeTransitions = await alertOnDepegNoticeTransitions({ db, canaryWatch, nowSec, signal });
  const stateInvalid = alertTransitions.stateInvalid === true;
  const p2Flush = stateInvalid
    ? {
        sent: 0,
        pruned: 0,
        pending: null as number | null,
        deliveryFailed: false,
        credentialsMissing: false,
        queueInvalid: false,
        sentFreshnessKeys: [] as string[],
        skippedReason: "producer-freshness-state-invalid" as const,
      }
    : await flushOperatorP2Queue({
        db,
        nowSec,
        creds: options.operatorTelegramCreds ?? null,
        activeFreshnessKeys: alertTransitions.activeFreshnessKeys,
        signal,
      });
  if (p2Flush.sentFreshnessKeys.length > 0) {
    const stateHandle = await readWriteWatchdogState(db, {
      key: WATCHDOG_STATE_KEY,
      parse: parseProducerFreshnessStateOrThrow,
      serialize: serializeProducerFreshnessState,
      retry: WAIT_OUT_WINDOW,
      signal,
    });
    const latestState: ProducerFreshnessState = { ...stateHandle.state };
    let updatedPaged = false;
    for (const key of p2Flush.sentFreshnessKeys) {
      if (latestState[key]?.state === "stale" && !latestState[key]!.paged) {
        latestState[key] = { ...latestState[key]!, paged: true, pagedTier: "P2" };
        updatedPaged = true;
      }
    }
    if (updatedPaged) {
      await stateHandle.write(latestState);
    }
  }
  // Defer daily digest completion while producer state is corrupt so missing
  // standing items never clear retry debt or mark today's digest complete.
  const dailyDigest = stateInvalid
    ? {
        sent: false,
        skippedEmpty: false,
        itemCount: null as number | null,
        deliveryFailed: false,
        pending: true,
        credentialsMissing: false,
        queueInvalid: false,
        skippedReason: "producer-freshness-state-invalid" as const,
      }
    : await flushOperatorDailyDigest({
        db,
        nowSec,
        creds: options.operatorTelegramCreds ?? null,
        standingItems: alertTransitions.standingItems,
        signal,
      });
  const anyDeliveryFailed = alertTransitions.deliveryFailed === true
    || p2Flush.deliveryFailed
    || dailyDigest.deliveryFailed;
  const anyQueueInvalid = alertTransitions.queueInvalid === true
    || p2Flush.queueInvalid
    || dailyDigest.queueInvalid
    || noticeTransitions.reason === "operator-alert-queue-invalid";
  const anyCredentialsMissing = alertTransitions.credentialsMissing === true
    || p2Flush.credentialsMissing
    || dailyDigest.credentialsMissing;
  const pendingTransition = noticeTransitions.pending
    || stateInvalid
    || alertTransitions.cooldown
    || alertTransitions.queueFull === true
    || anyQueueInvalid
    || anyCredentialsMissing
    || anyDeliveryFailed
    || dailyDigest.pending;
  // Only actual Telegram acceptance advances lastDeliveredAt; queueing into D1 does not.
  const anyDelivered = alertTransitions.sent
    || p2Flush.sent > 0
    || dailyDigest.sent;
  const alertReceipt = await recordOperatorAlertReceipt(db, "freshness", {
    nowSec,
    operatorConfigured: options.operatorTelegramCreds != null,
    pending: pendingTransition,
    delivered: anyDelivered,
    reason: noticeTransitions.pending ? noticeTransitions.reason
      : stateInvalid ? "producer-freshness-state-invalid"
        : anyQueueInvalid ? "operator-alert-queue-invalid"
          : anyDeliveryFailed ? "operator-alert-delivery-failed"
            : anyCredentialsMissing ? "operator-alert-credentials-missing"
              : alertTransitions.queueFull ? "operator-alert-queue-full"
                : alertTransitions.cooldown ? "operator-alert-cooldown"
                  : null,
  }, signal);
  const operatorAlertDegraded = anyDeliveryFailed
    || anyQueueInvalid
    || stateInvalid
    || (pendingTransition && anyCredentialsMissing);
  const perConfigActiveCount =
    blacklistConfigWatch.conditions.filter((condition) => condition.active).length
    + mintBurnStuckWatch.conditions.filter((condition) => condition.active).length
    + (apiKeyExpiryWatch.readFailed ? 0 : apiKeyExpiryActive.length);
  const itemCountPartial = status.failures.length > 0
    || !supplyWatch.ok
    || canaryWatch.readFailed === true
    || apiKeyExpiryWatch.readFailed === true
    || stateInvalid;

  const { activeFreshnessKeys: _activeKeys, standingItems: _standing, ...alertTransitionsSummary } = alertTransitions;

  return {
    // Completed observations with confirmed findings are ok + metadata.quality
    // (ADR-31); only failed evidence reads, corrupt state, or alert delivery degrade the run.
    // A disabled canary (`off`/`shadow`) is configuration and stays `ok`; only
    // an enabled canary whose status read failed is missing evidence.
    status: status.failures.length > 0
      || operatorAlertDegraded
      || !supplyWatch.ok
      || canaryWatch.readFailed === true
      || apiKeyExpiryWatch.readFailed === true
      ? "degraded"
      : "ok",
    itemCount: stale.length + detailWriteFailures.length + activeSupplyConditions.length
      + perConfigActiveCount + producerQualityActive.length
      + (psiDailyCoverage.status === "shortfall" ? 1 : 0),
    metadata: JSON.stringify({
      ...(status.failures.length > 0 ? { reason: "freshness-evidence-read-failed" }
        : !supplyWatch.ok ? { reason: "supply-integrity-read-failed" }
          : canaryWatch.readFailed === true ? { reason: "canary-watch-read-failed" }
            : apiKeyExpiryWatch.readFailed === true ? { reason: "api-key-expiry-watch-read-failed" }
              : stateInvalid ? { reason: "producer-freshness-state-invalid" }
                : anyQueueInvalid ? { reason: "operator-alert-queue-invalid" }
                  : anyDeliveryFailed ? { reason: "operator-alert-delivery-failed" }
                    : operatorAlertDegraded ? { reason: "operator-alert-credentials-missing" } : {}),
      ...(itemCountPartial ? { itemCountPartial: true } : {}),
      ...(qualityReasons.length > 0 ? { quality: { reasons: qualityReasons } } : {}),
      firedRuleIds: [
        ...(stale.length > 0 ? ["producer-stale" as const] : []),
        ...(detailWriteFailures.length > 0 ? ["detail-write-failure" as const] : []),
        ...(dependencyRecoveryChecks.some((check) => check.state === "root-recovered-dependent-stale")
          ? ["dependency-recovery-lag" as const] : []),
        ...(safetyPublicationHeld ? ["safety-publication-held" as const] : []),
        ...(canaryWatch.conditions.some((condition) => condition.active) ? ["canary-finding" as const] : []),
        ...(probeWatch.conditions.some((condition) => condition.active) ? ["probe-path-persistent-failure" as const] : []),
        ...pricingOperatorRuleIds(pricingConditions),
        ...activeSupplyConditions.map((condition) => `supply-${condition.id}` as const),
        ...(blacklistConfigStale ? ["blacklist-config-stale" as const] : []),
        ...(mintBurnConfigStuck ? ["mint-burn-config-stuck" as const] : []),
        ...(apiKeyExpiryActive.length > 0 ? ["api-key-expiry" as const] : []),
        ...producerQualityActive.map((condition) => condition.id),
        ...(psiDailyCoverage.status === "shortfall" ? ["psi-daily-coverage" as const] : []),
      ] satisfies CronSentinelFreshnessRuleId[],
      canaryWatch: {
        active: canaryWatch.conditions.filter((condition) => condition.active).length,
        unknown: canaryWatch.unknown,
        ...(canaryWatch.disabled ? { disabled: true } : {}),
        ...(canaryWatch.readFailed ? { readFailed: true } : {}),
      },
      probeWatch: { active: probeWatch.conditions.length, unknown: probeWatch.unknown },
      alerting: alertReceipt,
      depegNoticeTransitions: noticeTransitions,
      p2Flush,
      dailyDigest,
      checkedProducers: watchedObservations.map((observation) => observation.producerJob),
      psiDailyCoverage,
      stale,
      detailWriteFailures,
      supplyIntegrity: supplyWatch.ok && supplyWatch.report
        ? {
            ...compactSupplyIntegrityReport(supplyWatch.report),
            conditions: supplyWatch.conditions.map((condition) => ({
              id: condition.id,
              active: condition.active,
              unknown: condition.unknown,
              signature: condition.signature.slice(0, 200),
            })),
          }
        : { status: "unknown", reason: "supply-integrity-read-failed" },
      blacklistConfigWatch,
      mintBurnStuckWatch,
      apiKeyExpiryWatch: {
        ...apiKeyExpiryWatch,
        activeCount: apiKeyExpiryWatch.readFailed ? null : apiKeyExpiryActive.length,
      },
      producerQuality: producerQualityConditions,
      alertTransitions: alertTransitionsSummary,
      dependencyRecoveryChecks,
      warnings: status.warnings,
      failures: status.failures,
      diagnostics: status.diagnostics,
    }),
  };
}
