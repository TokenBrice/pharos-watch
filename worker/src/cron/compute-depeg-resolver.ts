import { createCronResult } from "../lib/cron-result";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { DdrResponse, DdrRow } from "@shared/types/depeg-resolver";
import { logCronEvent, type CronResult } from "../lib/cron-logger";
import { getCache, setCache } from "../lib/db-cache";
import { syncDdrRepairDebtTasks } from "../lib/repair-tasks";
import { loadDepegResolverSnapshot, writeDepegResolverSnapshot } from "../lib/depeg-resolver-snapshot-cache";
import {
  loadActiveConfirmedEvents,
  loadDdrContext,
  loadPolicyUniverseEvents,
} from "./depeg-resolver/context";
import {
  applyConfirmationTimes,
  ensureCanonicalIncidentsForEvents,
  loadPendingPromotionConfirmationTimes,
  maybePendingPromotedEvent,
  recordConfirmedSeenOpportunities,
  recordSystemHealthDeferrals,
  type QuarantinedIncidentEvent,
} from "./depeg-resolver/incident-state";
import { resolveDdrIncidents } from "./depeg-resolver/incident-resolution";
import { normalizeComputeOptions } from "./depeg-resolver/options";
import { persistDepegResolverReviewArtifacts, type DepegResolverReviewArtifacts } from "./depeg-resolver/persistence";
import {
  loadErrataForSealedPredictions,
  loadSealedAndPublicationState,
  sealEligibleLocks,
  writePublicationBeforeCache,
} from "./depeg-resolver/publication";
import {
  buildDdrResponse,
  buildDiagnosticSnapshot,
} from "./depeg-resolver/public-projection";
import { DDR_SNAPSHOT_TTL_SEC } from "./depeg-resolver/constants";
import type { ComputeDepegResolverV2Options, DdrLineage } from "./depeg-resolver/types";
import { throwIfAborted } from "../lib/abort";

export type { DdrV2StoreContracts } from "./depeg-resolver-v2-contracts";
export type { ComputeDepegResolverV2Options } from "./depeg-resolver/types";

function emptyDegradedPublicSnapshot(input: {
  nowSec: number;
  reason: string;
  lineage: DdrLineage | null;
}): DdrResponse {
  const snapshot = buildDdrResponse({
    candidateRows: [],
    incidentsByEventId: new Map(),
    sealed: [],
    firstPublication: [],
    manifest: null,
    errata: [],
    lineage: input.lineage,
    nowSec: input.nowSec,
  });
  snapshot._meta.degraded = true;
  snapshot._meta.degradedReason = input.reason;
  return snapshot;
}

async function degradedPublicSnapshotFromCache(input: {
  db: D1Database;
  nowSec: number;
  reason: string;
  lineage: DdrLineage | null;
}): Promise<DdrResponse> {
  let cached: Awaited<ReturnType<typeof loadDepegResolverSnapshot>>;
  try {
    cached = await loadDepegResolverSnapshot(input.db);
  } catch {
    return emptyDegradedPublicSnapshot(input);
  }
  if (cached.kind !== "ok") {
    return emptyDegradedPublicSnapshot(input);
  }

  return {
    ...cached.payload,
    _meta: {
      ...cached.payload._meta,
      expiresAt: input.nowSec + DDR_SNAPSHOT_TTL_SEC,
      degraded: true,
      degradedReason: "stale-cache",
      degradedReasonDetail: input.reason,
      lastRefreshAttemptAt: input.nowSec,
    },
    rows: cached.payload.rows.map((row) => ({
      ...row,
      live: {
        ...row.live,
        stale: true,
        degradedReason: input.reason,
      },
    })),
  };
}

const QUARANTINE_ALERTED_CACHE_KEY = "ddr:quarantine-alerted-event-ids";

/**
 * One-shot operator alert when a NEW event id enters repair-required
 * quarantine: the run only degrades (no error alert), and the
 * repairRequiredEvents metadata has no other consumer, so without this a
 * repair-migration obligation could sit unnoticed indefinitely. Already-
 * alerted ids persist in a cache marker so the same id never re-alerts.
 */
async function alertNewQuarantinedEvents(
  db: D1Database,
  quarantined: QuarantinedIncidentEvent[],
): Promise<void> {
  if (quarantined.length === 0) return;
  try {
    const marker = await getCache(db, QUARANTINE_ALERTED_CACHE_KEY);
    const parsed: unknown = marker ? JSON.parse(marker.value) : [];
    const alertedIds = new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is number => typeof id === "number") : [],
    );
    const newEvents = quarantined.filter((entry) => !alertedIds.has(entry.eventId));
    if (newEvents.length === 0) return;
    await logCronEvent(db, {
      job: "compute-depeg-resolver",
      eventType: "quarantine-repair-required",
      severity: "warning",
      message:
        "DDR event(s) quarantined pending an explicit repair migration: " +
        newEvents.map((entry) => `#${entry.eventId} (${entry.reason})`).join(", "),
      metadata: { events: newEvents },
    });
    for (const entry of newEvents) alertedIds.add(entry.eventId);
    await setCache(db, QUARANTINE_ALERTED_CACHE_KEY, JSON.stringify([...alertedIds]));
  } catch {
    // Best-effort: alerting must never fail the run; a broken marker read
    // just means the next run re-attempts the alert.
  }
}

function reviewArtifactMetadata(
  artifacts: DepegResolverReviewArtifacts,
) {
  const ddrrDegraded = artifacts.reviewError != null || artifacts.reviewDegraded;
  return {
    ddrrDegraded,
    ddrrDegradedReason: artifacts.reviewError ?? artifacts.reviewDegradedReason,
    ...(ddrrDegraded ? {
      quality: {
        reason: artifacts.reviewError != null ? "ddrr-review-failed" : "ddrr-review-degraded",
      },
    } : {}),
  };
}

async function persistDegradedArtifacts(input: {
  db: D1Database;
  nowSec: number;
  reason: string;
  lineage: DdrLineage | null;
  signal?: AbortSignal;
  storeContracts: NonNullable<ComputeDepegResolverV2Options["storeContracts"]>;
}): Promise<DepegResolverReviewArtifacts> {
  const publicSnapshot = await degradedPublicSnapshotFromCache({
    db: input.db,
    nowSec: input.nowSec,
    reason: input.reason,
    lineage: input.lineage,
  });
  await writeDepegResolverSnapshot(input.db, publicSnapshot);

  const diagnosticSnapshot = buildDiagnosticSnapshot({ rows: [], lineage: input.lineage, nowSec: input.nowSec });
  return persistDepegResolverReviewArtifacts(
    input.db,
    diagnosticSnapshot,
    input.storeContracts,
    input.signal,
  );
}

export async function computeDepegResolver(
  input: D1Database | ComputeDepegResolverV2Options,
  signal?: AbortSignal,
): Promise<CronResult> {
  const options = normalizeComputeOptions(input, signal);
  const { db, storeContracts } = options;
  throwIfAborted(options.signal);
  const nowSec = options.runAt;

  const v2PreLockIncidentsClosed = await (
    storeContracts.closeRecoveredPreLockIncidents?.(db, { nowSec }) ?? 0
  );
  const policyUniverseRows = await loadPolicyUniverseEvents(db);
  const loadedActiveRows = await loadActiveConfirmedEvents(db);
  const incidentRows = policyUniverseRows.length > 0 ? policyUniverseRows : loadedActiveRows;
  const { byEventId: incidentsByEventId, quarantined: quarantinedEvents } =
    await ensureCanonicalIncidentsForEvents(storeContracts, db, incidentRows, {
      ddrRunId: options.ddrRunId,
      runAt: options.runAt,
    });
  // The universe rows are read once (into the canonical-incident ensure above)
  // and only their count is reported later, so release them here instead of
  // holding the whole policy universe through resolution and publication.
  const policyUniverseEventCount = policyUniverseRows.length;
  policyUniverseRows.length = 0;
  // Repair-required events are excluded from the run entirely so the rest of
  // the universe keeps resolving and publishing; each still needs its explicit
  // repair migration and is surfaced via repair-debt metadata below.
  const quarantinedEventIds = new Set(quarantinedEvents.map((entry) => entry.eventId));
  // An event can appear between the policy-universe and active reads.
  const activeRows = loadedActiveRows.filter((row) => {
    if (quarantinedEventIds.has(row.id)) return false;
    if (incidentsByEventId.has(row.id)) return true;
    quarantinedEvents.push({ eventId: row.id, reason: "canonical-incident-missing" });
    return false;
  });
  await alertNewQuarantinedEvents(db, quarantinedEvents);

  let rows: DdrRow[] = [];
  // Null until `loadDdrContext` actually reads the training corpus: the empty
  // board and degraded paths never read it, so its size is unavailable (R1).
  let lineage: DdrLineage | null = null;
  let activeEventById = new Map(activeRows.map((row) => [row.id, row]));
  const failedIncidentKeys = new Set<string>();
  const writeContext = { stores: storeContracts, db, signal: options.signal, failedIncidentKeys };
  let v2LockDeferrals = 0;
  let v2PendingLocks = 0;
  let v2LockedPredictions = 0;
  let v2LockedNoCalls = 0;
  let v2ConfirmedSeen = 0;
  let v2ConfirmationTimingError: string | null = null;
  let v2ConfirmationSealSkipped = 0;
  let v2ErrataLoadError: string | null = null;
  let v2PublicationAttempted = false;
  let v2PublicationSucceeded = false;
  let v2PublicationError: string | null = null;
  let repairTaskPersistError: string | null = null;
  try {
    await syncDdrRepairDebtTasks(db, quarantinedEvents, nowSec, options.signal);
  } catch (error) {
    repairTaskPersistError = toErrorMessage(error);
  }

  const degradedResult = async (degradedReason: string): Promise<CronResult> => {
    v2LockDeferrals = await recordSystemHealthDeferrals({
      ...writeContext,
      incidentsByEventId,
      activeRows,
      nowSec,
      ddrRunId: options.ddrRunId,
      runAt: options.runAt,
      reason: degradedReason,
    });
    const degradedArtifacts = await persistDegradedArtifacts({
      db,
      nowSec,
      reason: degradedReason,
      lineage,
      signal: options.signal,
      storeContracts,
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: degradedReason,
        ddrRunId: options.ddrRunId,
        activeEvents: activeRows.length,
        repairRequiredEvents: quarantinedEvents.map((event) => ({ ...event })),
        repairRequiredEventCount: quarantinedEvents.length,
        repairTaskPersistError,
        v2PreLockIncidentsClosed,
        degraded: true,
        degradedReason,
        v2LockDeferrals,
        v2LockFailures: failedIncidentKeys.size,
        v2FreezeSkipped: true,
        v2PublicationAttempted: false,
        ...reviewArtifactMetadata(degradedArtifacts),
        reviewRows: degradedArtifacts.reviewRows,
      },
    });
  };

  const schedulerHealthFailures = [
    options.stablecoinsCacheSafe ? null : "stablecoins-cache-unsafe",
    options.depegPipelineHealthy ? null : "depeg-pipeline-unhealthy",
  ].filter((reason): reason is string => reason != null);
  if (schedulerHealthFailures.length > 0) {
    return degradedResult(schedulerHealthFailures.join(","));
  }

  const confirmationTiming = await loadPendingPromotionConfirmationTimes(db, activeRows);
  v2ConfirmationTimingError = confirmationTiming.error;
  applyConfirmationTimes(incidentsByEventId, confirmationTiming.byEventId);
  // A failed promotion-clock read leaves those incidents' confirmation time
  // unknown, not absent: they stay unsealed this run (R2).
  const confirmationTimingUnknownEventIds = confirmationTiming.error == null
    ? new Set<number>()
    : new Set(activeRows.filter(maybePendingPromotedEvent).map((row) => row.id));

  if (activeRows.length > 0) {
    throwIfAborted(options.signal);
    const contextResult = await loadDdrContext(db, activeRows, nowSec);
    if (contextResult.kind === "degraded") {
      return degradedResult(contextResult.reason);
    }

    throwIfAborted(options.signal);
    activeEventById = contextResult.context.activeEventById;
    lineage = contextResult.context.lineage;
    v2ConfirmedSeen = await recordConfirmedSeenOpportunities({
      ...writeContext,
      activeRows,
      incidentsByEventId,
      confirmedAtByEventId: confirmationTiming.byEventId,
      ddrRunId: options.ddrRunId,
      runAt: options.runAt,
    });
    rows = resolveDdrIncidents(contextResult.context, nowSec);
  }

  const activeIncidentKeys = [...new Set(activeRows.map((row) => incidentsByEventId.get(row.id)?.incidentKey).filter((key): key is string => key != null))];
  const publicationState = await loadSealedAndPublicationState({
    stores: storeContracts,
    db,
    incidentKeys: activeIncidentKeys,
  });
  const lockResult = await sealEligibleLocks({
    ...writeContext,
    rows,
    activeEventById,
    incidentsByEventId,
    existingSealed: publicationState.sealed,
    confirmationTimingUnknownEventIds,
    nowSec,
    ddrRunId: options.ddrRunId,
    runAt: options.runAt,
  });
  v2LockedPredictions = lockResult.lockedCount;
  v2LockedNoCalls = lockResult.noCallCount;
  v2PendingLocks = lockResult.pendingCount;
  v2ConfirmationSealSkipped = lockResult.confirmationSealSkippedCount;

  throwIfAborted(options.signal);
  // A timed-out seal may have committed. Keep even a positive readback out of
  // this run's manifest, cache and assessment rows until a clean retry.
  const publishableRows = rows.filter((row) => {
    const incident = incidentsByEventId.get(row.eventId);
    return incident != null && !failedIncidentKeys.has(incident.incidentKey);
  });
  const diagnosticSnapshot = buildDiagnosticSnapshot({ rows: publishableRows, lineage, nowSec });
  const publishableKeys = activeIncidentKeys.filter((key) => !failedIncidentKeys.has(key));
  const refreshedPublicationState = await loadSealedAndPublicationState({
    stores: storeContracts, db, incidentKeys: publishableKeys,
  });
  const publishableSeals = refreshedPublicationState.sealed.filter((seal) => !failedIncidentKeys.has(seal.incidentKey));
  const errataState = await loadErrataForSealedPredictions({
    stores: storeContracts,
    db,
    sealed: publishableSeals,
  });
  v2ErrataLoadError = errataState.error;

  // An unreadable errata overlay cannot attest that no corrections exist, so
  // no manifest may be finalized from the errata-free projection (R2).
  const errataOverlayUnavailable = errataState.error != null;
  const noSurvivors = loadedActiveRows.length > 0 && publishableRows.length === 0;
  const publication = errataOverlayUnavailable || noSurvivors
    ? {
        attempted: false,
        ok: false,
        manifest: null,
        firstPublication: refreshedPublicationState.firstPublication,
        error: null,
      }
    : await writePublicationBeforeCache({
        ...writeContext,
        snapshot: diagnosticSnapshot,
        incidentsByEventId,
        sealed: publishableSeals,
        firstPublication: refreshedPublicationState.firstPublication,
        errata: errataState.errata,
        ddrRunId: options.ddrRunId,
        nowSec,
      });
  v2PublicationAttempted = publication.attempted;
  v2PublicationSucceeded = publication.ok;
  v2PublicationError = publication.error;

  const publicSnapshot = buildDdrResponse({
    candidateRows: publishableRows,
    incidentsByEventId,
    sealed: publishableSeals,
    firstPublication: publication.firstPublication,
    manifest: publication.manifest,
    errata: errataState.errata,
    lineage,
    nowSec,
  });
  const publicationFailed = publication.attempted && !publication.ok;
  const degradedReason = publicationFailed ? "ddr-publication-failed"
    : errataOverlayUnavailable ? "ddr-errata-overlay-unavailable"
    : failedIncidentKeys.size ? "ddr-lock-write-failed"
    : noSurvivors ? "ddr-no-publishable-events" : null;
  const outputDegraded = degradedReason != null;
  if (outputDegraded) {
    publicSnapshot._meta.degraded = true;
    publicSnapshot._meta.degradedReason = publicationFailed
      ? `publication-retry-pending:${publication.error ?? "manifest-write-failed"}`
      : errataOverlayUnavailable ? `errata-overlay-unavailable:${errataState.error}` : degradedReason;
  }
  throwIfAborted(options.signal);
  if (!noSurvivors) await writeDepegResolverSnapshot(db, publicSnapshot);
  const reviewArtifacts = await persistDepegResolverReviewArtifacts(db, diagnosticSnapshot, storeContracts, options.signal);
  const reviewMetadata = reviewArtifactMetadata(reviewArtifacts);

  return {
    ...(outputDegraded ? { status: "degraded" as const } : {}),
    itemCount: publishableRows.length,
    metadata: JSON.stringify({
      ddrRunId: options.ddrRunId,
      activeEvents: rows.length,
      repairRequiredEvents: quarantinedEvents,
      repairRequiredEventCount: quarantinedEvents.length,
      repairTaskPersistError,
      v2PreLockIncidentsClosed,
      assessmentWriteCount: reviewArtifacts.assessmentWriteCount,
      reviewRows: reviewArtifacts.reviewRows,
      ...reviewMetadata,
      incidentCount: lineage?.incidentCount ?? null,
      quarantinedCoins: lineage?.quarantinedCoins ?? null,
      v2PolicyUniverseEvents: policyUniverseEventCount,
      v2CanonicalIncidents: new Set([...incidentsByEventId.values()].map((incident) => incident.incidentKey)).size,
      v2LockFailures: failedIncidentKeys.size,
      v2PendingLocks,
      v2LockedPredictions,
      v2LockedNoCalls,
      v2ConfirmedSeen,
      v2ConfirmationTimingError,
      v2ConfirmationSealSkipped,
      v2PublicationAttempted,
      v2PublicationSucceeded,
      v2PublicationError,
      v2ErrataLoadError,
      // A published snapshot (even an empty board) confirms this run's output;
      // a failed manifest write or an unreadable errata overlay does not.
      outputPublishedAt: publication.ok ? nowSec : null,
      // A degraded run can still have a committed manifest for its healthy peers.
      ...(outputDegraded ? {
        reason: degradedReason,
        quality: {
          reason: degradedReason,
          ...(reviewMetadata.quality ? { reasons: [reviewMetadata.quality.reason] } : {}),
          detail: publicationFailed ? publication.error : errataState.error ?? (failedIncidentKeys.size
            ? [...failedIncidentKeys].slice(0, 5).join(", ")
            : quarantinedEvents.slice(0, 5).map(({ eventId }) => eventId).join(", ")),
        },
      } : {}),
    }),
  };
}
