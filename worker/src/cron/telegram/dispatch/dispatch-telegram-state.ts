import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import {
  ReserveAlertObservationsSchema,
  type AlertSafetySnapshotEnvelope,
  type AlertSafetySourceSnapshot,
} from "@shared/types/status/telegram";
import {
  alertSafetyIdentitiesAreComparable,
  buildAlertSafetySnapshotEnvelope,
  loadActiveAlertSafetySourceAssessment,
  parseAlertSafetySnapshotEnvelope,
  type AlertSafetySourceAssessment,
} from "../../../lib/alert-safety-source-cache";
import { D1_RESOURCE_WINDOW_MS, runWithOverloadRetry, type OverloadRetryOptions } from "../../../lib/d1-overload-retry";
import { getCache, getCaches, setCache } from "../../../lib/db-cache";
import { EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL } from "../../../lib/depeg-event-projection";
import { loadPresetQueryFailureCount, PRESET_QUERY_FAILURE_CACHE_KEY } from "../../../lib/status/telegram-preset-failure-count";
import { loadSafetyScoreV9PublicationAttempt, type V9PublicationAttempt } from "../../../lib/safety-score-v9/publication-attempts";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../../../lib/safety-score-v9/consumer-freshness";
import { logTelegramEvent } from "../../../telegram/common/log";
import { loadTelegramDewsCurrentRows } from "../../../lib/stress-signals-current-rows";
import type { PendingCapacitySnapshot } from "../delivery/types";
import {
  ALERT_RESERVE_SOURCE_GENERATION,
  assessAlertReserveSourceCache,
  type AlertReserveSourceAssessment,
} from "../../../lib/alert-reserve-source-cache";
import {
  SNAPSHOT_KEYS,
  buildDepegSnapshot,
  filterAlertableBands,
  isSnapshotMissingOrStale,
  parseReserveDriftScores,
  parseSnapshotMap,
  type ActiveDepegRow,
  type DepegSnapshot,
  type DewsCandidateSnapshot,
  type DewsRow,
  type DewsSnapshot,
  type ReserveDriftScores,
  type SafetySnapshot,
} from "../sources/telegram-alert-snapshots";
import { isDewsAlertable } from "../../../telegram/common/alerts-formatting";
import { holdSuppressedSafetyBaselines, planDewsAlerts, reseedSafetyBaseline } from "../sources/telegram-alert-changes";

type CachedValue = { value: string; updatedAt: number } | null;

const TELEGRAM_DEWS_LATEST_FALLBACK_AGE_SEC = 2 * 3600;

export interface TelegramPlanningOptions extends OverloadRetryOptions {
  signal?: AbortSignal;
}

export function telegramPlanningOptions(softDeadlineAtMs: number, signal?: AbortSignal): TelegramPlanningOptions {
  return {
    signal,
    // Recheck headroom when the retry helper observes a refusal, even for
    // later pages and reads that were already in flight.
    get waitOutResourceWindow() {
      return softDeadlineAtMs - Date.now() > D1_RESOURCE_WINDOW_MS + 1_500;
    },
  };
}

export interface TelegramDispatchSharedState {
  pendingCapacitySnapshot?: PendingCapacitySnapshot;
  safetySourceAssessment?: AlertSafetySourceAssessment;
}

export function assignSharedDispatchState(
  sharedState: TelegramDispatchSharedState | undefined,
  updates: Partial<TelegramDispatchSharedState>,
): void {
  if (!sharedState) return;
  Object.assign(sharedState, updates);
}

/** `null` when the persisted count is malformed or unreadable: unavailable is not zero. */
export async function readPresetFailureCount(db: D1Database, options: TelegramPlanningOptions = {}): Promise<number | null> {
  try {
    return await runWithOverloadRetry(() => loadPresetQueryFailureCount(db), 1, options.signal, options);
  } catch {
    return null;
  }
}

export async function writePresetFailureCount(db: D1Database, value: number, options: TelegramPlanningOptions = {}): Promise<void> {
  try {
    await setCache(db, PRESET_QUERY_FAILURE_CACHE_KEY, String(Math.max(0, Math.floor(value))), options.signal, options);
  } catch {
    logTelegramEvent({
      level: "warn",
      message: "failed to persist preset failure count",
      action: "write-preset-failure-count",
      module: "dispatch-telegram-alerts",
    });
  }
}

export async function loadDewsRows(db: D1Database, nowSec: number): Promise<DewsRow[]> {
  return loadTelegramDewsCurrentRows(db, nowSec, {
    staleAfterSec: TELEGRAM_DEWS_LATEST_FALLBACK_AGE_SEC,
  });
}

function parseSnapshotIds(cached: CachedValue): string[] | null {
  if (!cached) return null;
  try {
    const parsed: unknown = JSON.parse(cached.value);
    if (!Array.isArray(parsed)) return null;
    return (parsed as unknown[]).filter((id): id is string => typeof id === "string");
  } catch {
    /* expected: corrupted snapshot json */
    return null;
  }
}

export interface ActiveDepegRowWithEventId extends ActiveDepegRow {
  event_id: number;
}

export interface DispatchSourceData {
  chatsWithActiveSnooze: number;
  dewsRows: DewsRow[];
  activeDepegRows: ActiveDepegRowWithEventId[];
  dewsCache: CachedValue;
  dewsAlertableCache: CachedValue;
  dewsCandidatesCache?: CachedValue;
  depegCache: CachedValue;
  depegRecoveriesCache?: CachedValue;
  safetyCache: CachedValue;
  safetySourceAssessment?: AlertSafetySourceAssessment;
  publicationAttempt?: V9PublicationAttempt | null;
  /** Producer-written current drift id-set (four-hourly reserve slot). */
  reserveCache: CachedValue;
  /** Dispatch-owned baseline: the drift id-set the dispatcher last acted on. */
  reserveDispatchedCache: CachedValue;
  reserveObservedCache?: CachedValue;
}

export interface DispatchSnapshotState {
  nowSec: number;
  previousDewsSnapshot: DewsSnapshot | null;
  previousDewsAlertableSnapshot: DewsSnapshot;
  previousDepegSnapshot: DepegSnapshot | null;
  previousSafetySnapshot: SafetySnapshot | null;
  safetySourceAssessment: AlertSafetySourceAssessment;
  reserveSourceAssessment: AlertReserveSourceAssessment;
  currentSafetySnapshot: AlertSafetySourceSnapshot | null;
  safetySnapshotNeedsSeed: boolean;
  currentSnapshots: {
    dews: DewsSnapshot;
    dewsAlertable: DewsSnapshot;
    dewsCandidates: DewsCandidateSnapshot;
    dewsUnavailable: boolean;
    depeg: DepegSnapshot;
    safety: AlertSafetySnapshotEnvelope | null;
    /**
     * Dispatch baseline written back: the producer's current drift id-set.
     * `null` means the producer snapshot was unavailable and there was no
     * prior baseline to preserve.
     */
    reserveDispatched: string[] | null;
    reserveObserved?: Record<string, number> | null;
  };
  /** Drift id-set the dispatcher last acted on (prior baseline). */
  previousReserveDriftIds: string[];
  /** Producer's current drift id-set (read-only in dispatch). */
  currentReserveDriftIds: string[];
  /** Optional per-coin `{ liveScore, curatedScore }` from enriched producer envelopes. */
  currentReserveDriftScores?: Readonly<Record<string, ReserveDriftScores>>;
  reserveSourceUnavailable: boolean;
  mustSeedSnapshots: boolean;
  safeDewsSnapshot: DewsSnapshot;
  safeDewsAlertable: DewsSnapshot;
  safeDewsCandidates: DewsCandidateSnapshot;
  safeDepegSnapshot: DepegSnapshot;
  safeSafetySnapshot: SafetySnapshot;
}

export async function loadDispatchSourceData(db: D1Database, options: TelegramPlanningOptions = {}): Promise<DispatchSourceData> {
  const { signal } = options;
  const snoozeNowSec = Math.floor(Date.now() / 1000);
  const snoozedRows = await runWithOverloadRetry(() => db
    .prepare(
      `SELECT /* pharos:telegram-dispatch:active-snoozes */
         chat_id
       FROM telegram_subscribers
       WHERE alert_snooze_until_ts IS NOT NULL AND alert_snooze_until_ts > ?`,
    )
    .bind(snoozeNowSec)
    .all<{ chat_id: string }>(), 3, signal, options);

  const [
    dewsRows,
    activeDepegRows,
    dewsCache,
    dewsAlertableCache,
    dewsCandidatesCache,
    depegCaches,
    safetyCache,
    safetySourceAssessment,
    publicationAttempt,
    reserveCache,
    reserveDispatchedCache,
    reserveObservedCache,
  ] = await Promise.all([
    loadDewsRows(db, snoozeNowSec),
    runWithOverloadRetry(() => db
      .prepare(
        // The active rows are bounded by the open incident set. Alerts follow the
        // public projection: one effective fragment per incident, and a reviewed
        // false positive retires its baseline without a recovery notice.
        `SELECT /* pharos:telegram-dispatch:active-depegs */
           e.*, e.id AS event_id, provenance.quote_mode
         FROM depeg_events e LEFT JOIN depeg_event_provenance provenance ON provenance.event_id = e.id
         WHERE e.ended_at IS NULL
           AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}
           AND NOT ${reviewedDepegDisputeSql("e")}`,
      )
      .all<ActiveDepegRowWithEventId>(), 3, signal, options)
      .then((result) => result.results ?? []),
    getCache(db, SNAPSHOT_KEYS.dews, signal, undefined, options),
    getCache(db, SNAPSHOT_KEYS.dewsAlertable, signal, undefined, options),
    getCache(db, SNAPSHOT_KEYS.dewsCandidates, signal, undefined, options),
    getCaches(db, [SNAPSHOT_KEYS.depeg, SNAPSHOT_KEYS.depegRecoveries], signal, options),
    getCache(db, SNAPSHOT_KEYS.safety, signal, undefined, options),
    // Envelope-first: the publication writer persists a thin projection, so
    // the five-minute alert lane never decodes the full V9 publication when
    // the persisted envelope matches the active identity.
    loadActiveAlertSafetySourceAssessment(db, snoozeNowSec, signal, options),
    runWithOverloadRetry(() => loadSafetyScoreV9PublicationAttempt(db, signal), 1, signal, options),
    getCache(db, SNAPSHOT_KEYS.reserve, signal, undefined, options),
    getCache(db, SNAPSHOT_KEYS.reserveDispatched, signal, undefined, options),
    getCache(db, SNAPSHOT_KEYS.reserveObserved, signal, undefined, options),
  ]);

  return {
    chatsWithActiveSnooze: (snoozedRows.results ?? []).length,
    dewsRows,
    activeDepegRows,
    dewsCache,
    dewsAlertableCache,
    dewsCandidatesCache,
    depegCache: depegCaches.get(SNAPSHOT_KEYS.depeg) ?? null,
    depegRecoveriesCache: depegCaches.get(SNAPSHOT_KEYS.depegRecoveries) ?? null,
    safetyCache,
    safetySourceAssessment,
    publicationAttempt,
    reserveCache,
    reserveDispatchedCache,
    reserveObservedCache,
  };
}

export function buildDispatchSnapshotState(sourceData: DispatchSourceData, nowSec: number): DispatchSnapshotState {
  const previousDewsSnapshot = parseSnapshotMap<DewsSnapshot>(sourceData.dewsCache);
  const previousDewsAlertableSnapshot =
    parseSnapshotMap<DewsSnapshot>(sourceData.dewsAlertableCache) ?? filterAlertableBands(previousDewsSnapshot);
  const previousDewsCandidates =
    parseSnapshotMap<DewsCandidateSnapshot>(sourceData.dewsCandidatesCache ?? null) ?? {};
  // No DEWS rows means the read was unavailable (stale or failed), never a
  // genuine empty set: keep the DEWS baselines and skip their write (R2).
  const dewsAvailable = sourceData.dewsRows.length > 0;
  // Snapshot-side replay of the event planner; identity symbols are never rendered.
  const dewsPlan = planDewsAlerts(
    sourceData.dewsRows,
    previousDewsAlertableSnapshot,
    previousDewsSnapshot ?? {},
    previousDewsCandidates,
    (id) => id,
    nowSec,
  );
  const activeBaseline = parseSnapshotMap<DepegSnapshot>(sourceData.depegCache);
  const retries = sourceData.depegRecoveriesCache;
  const previousDepegSnapshot = activeBaseline && retries && retries.updatedAt === sourceData.depegCache?.updatedAt
    ? { ...parseSnapshotMap<DepegSnapshot>(retries), ...activeBaseline }
    : activeBaseline;
  const safetySourceAssessment: AlertSafetySourceAssessment =
    sourceData.safetySourceAssessment ?? {
      state: "missing",
      ageSeconds: null,
      generation: null,
      envelope: null,
      failureReason: "v9-snapshot-unavailable",
      sourcePublicationGenerationId: null,
      acceptedPublicationGenerationId: null,
      freshnessMaxAgeSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
      assessedAtSec: nowSec,
    };
  const affectedAssetIds = new Set(
    sourceData.publicationAttempt?.outcome ===
        "published-partial" &&
      sourceData.publicationAttempt.publicationGenerationId ===
        safetySourceAssessment.envelope?.publicationGenerationId
      ? sourceData.publicationAttempt.affectedAssetIds
      : [],
  );
  const currentSafetySnapshot =
    safetySourceAssessment.state === "ok" &&
    safetySourceAssessment.envelope
      ? Object.fromEntries(
          Object.entries(
            safetySourceAssessment.envelope.snapshot,
          ).map(([assetId, row]) => [
            assetId,
            {
              ...row,
              operationallyAffected:
                affectedAssetIds.has(assetId),
            },
          ]),
        )
      : null;
  const previousSafetyEnvelope = parseAlertSafetySnapshotEnvelope(sourceData.safetyCache);
  const previousSafetySnapshot = previousSafetyEnvelope?.snapshot ?? null;
  const safetyBaselineContinuityLost =
    sourceData.safetyCache != null &&
    nowSec - sourceData.safetyCache.updatedAt >=
      CRON_INTERVALS["dispatch-telegram-alerts"] * 2;
  const safetyIdentitiesComparable =
    previousSafetyEnvelope?.safetyScoreIdentity != null &&
    safetySourceAssessment.envelope?.safetyScoreIdentity != null &&
    alertSafetyIdentitiesAreComparable(
      previousSafetyEnvelope.safetyScoreIdentity,
      safetySourceAssessment.envelope.safetyScoreIdentity,
    );
  const safetySnapshotNeedsSeed =
    currentSafetySnapshot != null &&
    (previousSafetyEnvelope == null ||
      safetyBaselineContinuityLost ||
      isSnapshotMissingOrStale(sourceData.safetyCache, nowSec) ||
      previousSafetyEnvelope.generation !== (safetySourceAssessment.generation ?? "") ||
      !safetyIdentitiesComparable);

  // The canonical builder persists event identity. Legacy snapshots without
  // eventId retain the stablecoin-only diff until the next baseline write.


  // Reserve-drift (C123): the four-hourly producer owns a versioned source
  // envelope. A missing, corrupt, stale, or wrong-generation source is never
  // alertable. The first fresh publish after a gap is marked `recovering`; it
  // cold-seeds the dispatch baseline so changes accumulated during the blind
  // interval cannot be misreported as fresh transitions.
  const reserveSourceAssessment = assessAlertReserveSourceCache(sourceData.reserveCache, {
    expectedGeneration: ALERT_RESERVE_SOURCE_GENERATION,
    nowSec,
    producerIntervalSec: CRON_INTERVALS["sync-live-reserves"],
  });
  const reserveSourceUnavailable = reserveSourceAssessment.state !== "ok";
  const parsedCurrentReserveDriftIds =
    reserveSourceAssessment.state === "ok" || reserveSourceAssessment.state === "recovering"
      ? (reserveSourceAssessment.envelope?.driftIds ?? null)
      : null;
  const previousReserveDispatchedIds = parseSnapshotIds(sourceData.reserveDispatchedCache);
  const parsedObservedBaseline = ReserveAlertObservationsSchema.safeParse(
    parseSnapshotMap<Record<string, number>>(sourceData.reserveObservedCache ?? null),
  );
  const previousObserved = parsedObservedBaseline.success ? parsedObservedBaseline.data : {};
  const currentObserved = reserveSourceAssessment.envelope?.observedSince ?? {};

  // An unavailable DEWS read keeps its stale clock instead of blocking depeg;
  // the first available read after a long gap still reseeds silently.
  const mustSeedSnapshots =
    (dewsAvailable && (
      isSnapshotMissingOrStale(sourceData.dewsCache, nowSec) ||
      (sourceData.dewsAlertableCache != null && isSnapshotMissingOrStale(sourceData.dewsAlertableCache, nowSec)) ||
      previousDewsSnapshot == null
    )) ||
    isSnapshotMissingOrStale(sourceData.depegCache, nowSec) ||
    previousDepegSnapshot == null;
  // A seed run adopts current bands as already alerted and drops pending
  // escalations, so conditions present at the seed never alert afterwards.
  const seededDews = { observed: {} as DewsSnapshot, alertable: { ...previousDewsAlertableSnapshot } };
  for (const row of sourceData.dewsRows) {
    seededDews.observed[row.stablecoin_id] = row.band;
    if (isDewsAlertable(row.band)) seededDews.alertable[row.stablecoin_id] = row.band;
  }
  const reserveNeedsColdSeed = reserveSourceAssessment.state === "recovering" && parsedCurrentReserveDriftIds != null;
  const reserveDispatched = reserveNeedsColdSeed
    ? parsedCurrentReserveDriftIds
    : parsedCurrentReserveDriftIds == null
      ? (previousReserveDispatchedIds ?? null)
      : mustSeedSnapshots && previousReserveDispatchedIds != null
        ? previousReserveDispatchedIds
        : parsedCurrentReserveDriftIds;

  const depeg = buildDepegSnapshot(sourceData.activeDepegRows);
  // Fresh baselines survive a silent seed. A previously withheld resolution also survives a stale seed.
  if (mustSeedSnapshots && previousDepegSnapshot && isSnapshotMissingOrStale(sourceData.depegCache, nowSec)) {
    for (const [coinId, previous] of Object.entries(previousDepegSnapshot)) {
      if (previous.recoveryPending && !depeg[coinId]) depeg[coinId] = previous;
    }
  }
  const currentSnapshots = {
    dews: !dewsAvailable ? (previousDewsSnapshot ?? {}) : mustSeedSnapshots ? seededDews.observed : dewsPlan.nextObserved,
    dewsAlertable: !dewsAvailable ? previousDewsAlertableSnapshot : mustSeedSnapshots ? seededDews.alertable : dewsPlan.nextAlertable,
    dewsCandidates: !dewsAvailable ? previousDewsCandidates : mustSeedSnapshots ? {} : dewsPlan.nextCandidates,
    dewsUnavailable: !dewsAvailable,
    // A seed run sends nothing, so a fresh depeg baseline stays put and a depeg
    // that opened in this run is still detected on the next normal run.
    depeg: mustSeedSnapshots && previousDepegSnapshot != null && !isSnapshotMissingOrStale(sourceData.depegCache, nowSec)
      ? previousDepegSnapshot
      : depeg,
    safety:
      currentSafetySnapshot != null && safetySourceAssessment.generation != null
        ? buildAlertSafetySnapshotEnvelope(
            !safetySnapshotNeedsSeed && previousSafetySnapshot != null
              ? holdSuppressedSafetyBaselines(currentSafetySnapshot, previousSafetySnapshot, nowSec, {
                // Seed runs send nothing: a due alert must survive to the next run.
                deferAlerts: mustSeedSnapshots,
              })
              : reseedSafetyBaseline(currentSafetySnapshot, previousSafetySnapshot, safetyIdentitiesComparable),
            safetySourceAssessment.generation,
            safetySourceAssessment.envelope!.safetyScoreIdentity,
          )
        : null,
    reserveDispatched,
    reserveObserved: parsedCurrentReserveDriftIds == null ||
      (mustSeedSnapshots && !reserveNeedsColdSeed && previousReserveDispatchedIds != null)
      ? (parsedObservedBaseline.success ? previousObserved : null)
      : currentObserved,
  };
  const currentReserveDriftIds =
    parsedCurrentReserveDriftIds == null ? (previousReserveDispatchedIds ?? []) : parsedCurrentReserveDriftIds;
  const currentReserveDriftScores =
    parsedCurrentReserveDriftIds == null ? {} : parseReserveDriftScores(sourceData.reserveCache);
  // An unavailable member has no comparable observation. Returning members are
  // cold-seeded by their continuity epoch, including gaps dispatch never saw.
  const previousReserveDriftIds = parsedCurrentReserveDriftIds == null
    ? (previousReserveDispatchedIds ?? [])
    : currentReserveDriftIds.filter((id) => reserveNeedsColdSeed ||
      previousReserveDispatchedIds == null ||
      previousObserved[id] !== currentObserved[id] ||
      previousReserveDispatchedIds.includes(id));

  return {
    nowSec,
    previousDewsSnapshot,
    previousDewsAlertableSnapshot,
    previousDepegSnapshot,
    previousSafetySnapshot,
    safetySourceAssessment,
    reserveSourceAssessment,
    currentSafetySnapshot,
    safetySnapshotNeedsSeed,
    currentSnapshots,
    // No prior baseline ⇒ this is a reserve seed: treat the current producer
    // set as the baseline so already-drifting coins produce no alert (the
    // transition gate). If the producer snapshot is unavailable, preserve the
    // prior baseline and suppress reserve transitions for this run.
    previousReserveDriftIds,
    currentReserveDriftIds,
    currentReserveDriftScores,
    reserveSourceUnavailable,
    mustSeedSnapshots,
    safeDewsSnapshot: previousDewsSnapshot ?? {},
    safeDewsAlertable: previousDewsAlertableSnapshot ?? {},
    safeDewsCandidates: previousDewsCandidates,
    safeDepegSnapshot: previousDepegSnapshot ?? {},
    safeSafetySnapshot: currentSafetySnapshot != null && !safetySnapshotNeedsSeed ? (previousSafetySnapshot ?? {}) : {},
  };
}
