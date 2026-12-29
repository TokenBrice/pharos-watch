import { computeAndStoreDepegResolverReview } from "../compute-depeg-resolver-review";
import { writeDepegResolverAssessments } from "../../lib/depeg-resolver-assessment-store";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import {
  DDR_PREDICTION_POLICY_VERSION,
  DDR_SNAPSHOT_CACHE_GENERATION,
  DDR_VERSION_STAMP,
} from "@shared/lib/methodology-versions/depeg-resolver-constants";
import type {
  DdrPredictionErratum,
  DdrRow,
} from "@shared/types/depeg-resolver";
import type { DdrResolverIncident } from "../../lib/depeg-resolver-incident-store";
import type { DdrFirstPublication, DdrPublicationManifest, DdrSealedPublicPrediction } from "../../lib/depeg-resolver-publication-store";
import type { DdrSealInput, DdrStoreOverrides } from "./storage-adapters";
import type { DdrDiagnosticResponse, DdrEventDbRow } from "./types";
import {
  DDR_LOCK_ACCOUNTING_START_AT,
  DDR_LOCK_RECONCILIATION_LIMIT,
  loadUnfinishedSealedLocks,
  type RecordLockDeferralInput,
} from "../../lib/depeg-resolver-lock-opportunity-store";
import { computeLockTiming, recordIncidentDeferral, type IncidentWriteContext } from "./incident-state";
import { buildPendingReadinessMeta, buildSealPayload, buildV2PublicationBasePayload } from "./public-projection";
import {
  firstPublicationByPredictionId,
  sealedByIncident,
} from "./storage-adapters";
import { formatDdrrFailure, publicationSnapshotToken } from "./utils";

export async function loadSealedAndPublicationState(input: {
  stores: DdrStoreOverrides;
  db: D1Database;
  incidentKeys: string[];
}): Promise<{
  sealed: DdrSealedPublicPrediction[];
  firstPublication: DdrFirstPublication[];
}> {
  if (input.incidentKeys.length === 0) {
    return { sealed: [], firstPublication: [] };
  }
  const sealed = await input.stores.loadSealedPublicPredictions(input.db, {
    incidentKeys: input.incidentKeys,
  });
  const firstPublication = await input.stores.loadFirstPublicationMembership(input.db, {
    incidentKeys: input.incidentKeys,
  });
  return { sealed, firstPublication };
}

export async function sealEligibleLocks(input: IncidentWriteContext & {
  rows: DdrRow[];
  activeEventById: Map<number, DdrEventDbRow>;
  incidentsByEventId: Map<number, DdrResolverIncident>;
  existingSealed: DdrSealedPublicPrediction[];
  /** Promoted events whose `depeg_pending_outcomes` clock could not be read this run. */
  confirmationTimingUnknownEventIds: ReadonlySet<number>;
  nowSec: number;
  ddrRunId: string;
  runAt: number;
}): Promise<{
  sealed: DdrSealedPublicPrediction[];
  lockedCount: number;
  noCallCount: number;
  pendingCount: number;
  confirmationSealSkippedCount: number;
  failedIncidentKeys: Set<string>;
}> {
  const failedIncidentKeys = input.failedIncidentKeys ?? new Set<string>();
  const sealed = [...input.existingSealed];
  const sealedByKey = sealedByIncident(sealed);
  let lockedCount = 0;
  let noCallCount = 0;
  let pendingCount = 0;
  let confirmationSealSkippedCount = 0;

  for (const row of input.rows) {
    throwIfAborted(input.signal);
    const sourceEvent = input.activeEventById.get(row.eventId);
    if (!sourceEvent) continue;
    const incident = input.incidentsByEventId.get(row.eventId);
    if (!incident?.policyUniverseIncluded) continue;

    if (sealedByKey.has(incident.incidentKey) || failedIncidentKeys.has(incident.incidentKey)) continue;

    try {
      const lock = buildPendingReadinessMeta(row, input.nowSec);
      if (!lock.eligible) {
        await input.stores.recordLockDeferral(input.db, {
          incidentKey: incident.incidentKey,
          eventId: row.eventId,
          runId: input.ddrRunId,
          runAt: input.runAt,
          eligibleAt: lock.eligibleAt,
          predictionPolicyVersion: DDR_PREDICTION_POLICY_VERSION,
          healthStatus: "healthy",
          action: "pending",
          reason: null,
          lockTrigger: null,
          forecastReadinessScore: lock.readiness.score,
          forecastReadinessVersion: lock.readiness.version,
          readinessThreshold: lock.readiness.threshold,
          backstopAt: lock.backstop.backstopAt ?? null,
          backstopDelaySec: lock.backstop.delaySec,
        });
        pendingCount += 1;
        continue;
      }

      // The promoted event's confirmation clock decides `late_confirmation`, and
      // a sealed prediction is immutable. When that read failed, leave the
      // incident unfrozen instead of sealing a default timeliness verdict; the
      // next run with a readable clock seals it.
      if (input.confirmationTimingUnknownEventIds.has(row.eventId)) {
        confirmationSealSkippedCount += 1;
        continue;
      }

      const lockTiming = computeLockTiming(incident, input.nowSec, lock.eligibleAt);
      const sealedPayload = buildSealPayload(row, incident, input.nowSec, lockTiming, lock);
      const eventAgeAtLockSec = input.nowSec - incident.startedAt;
      const sealInput: DdrSealInput = {
        incidentKey: incident.incidentKey,
        eventId: row.eventId,
        identity: {
          stablecoinId: incident.stablecoinId,
          pegCurrency: incident.pegCurrency,
          direction: incident.direction,
          startedAt: incident.startedAt,
        },
        runId: input.ddrRunId,
        lockedAt: input.nowSec,
        eligibleAt: lock.eligibleAt,
        eventAgeAtLockSec,
        lockTiming,
        policyDelaySec: lock.policyDelaySec,
        lockTrigger: lock.lockTrigger,
        forecastReadinessScore: lock.readiness.score,
        forecastReadinessVersion: lock.readiness.version,
        readinessThreshold: lock.readiness.threshold,
        backstopAt: lock.backstop.backstopAt ?? null,
        backstopDelaySec: lock.backstop.delaySec,
        ...DDR_VERSION_STAMP,
        row,
        sealedPayload,
      };
      const created = row.resolution.tier === "insufficient_signal"
        ? await input.stores.sealPublicNoCall(input.db, sealInput)
        : await input.stores.sealPublicPrediction(input.db, sealInput);
      sealed.push(created);
      sealedByKey.set(created.incidentKey, created);
      if (created.outcomeKind === "no_call") noCallCount += 1;
      else lockedCount += 1;
    } catch (error) {
      rethrowIfAborted(error, input.signal);
      failedIncidentKeys.add(incident.incidentKey);
      console.warn(`[ddr] lock-write-failed:${incident.incidentKey}:${formatDdrrFailure(error)}`);
    }
  }

  return { sealed, lockedCount, noCallCount, pendingCount, confirmationSealSkippedCount, failedIncidentKeys };
}

export async function loadErrataForSealedPredictions(input: {
  stores: DdrStoreOverrides;
  db: D1Database;
  sealed: DdrSealedPublicPrediction[];
}): Promise<{ errata: DdrPredictionErratum[]; error: string | null }> {
  if (input.sealed.length === 0) return { errata: [], error: null };
  try {
    const rows = await input.stores.loadPredictionErrata(input.db, {
      publicPredictionIds: input.sealed.map((sealed) => sealed.id),
      incidentKeys: input.sealed.map((sealed) => sealed.incidentKey),
    });
    return {
      errata: rows,
      error: null,
    };
  } catch (error) {
    return { errata: [], error: formatDdrrFailure(error) };
  }
}

export async function writePublicationBeforeCache(input: IncidentWriteContext & {
  snapshot: DdrDiagnosticResponse;
  incidentsByEventId: Map<number, DdrResolverIncident>;
  sealed: DdrSealedPublicPrediction[];
  firstPublication: DdrFirstPublication[];
  errata: DdrPredictionErratum[];
  ddrRunId: string;
  nowSec: number;
}): Promise<{
  attempted: boolean;
  ok: boolean;
  manifest: DdrPublicationManifest | null;
  firstPublication: DdrFirstPublication[];
  error: string | null;
}> {
  throwIfAborted(input.signal);
  const snapshotToken = publicationSnapshotToken(input.ddrRunId, input.nowSec);
  const existingFirstPublication = firstPublicationByPredictionId(input.firstPublication);
  const retryPendingSealed = input.sealed.filter((sealed) => !existingFirstPublication.has(sealed.id));
  const firstPublication = [
    ...input.firstPublication,
    ...retryPendingSealed.map((sealed): DdrFirstPublication => ({
      publicPredictionId: sealed.id,
      incidentKey: sealed.incidentKey,
      snapshotToken,
      snapshotGeneration: DDR_SNAPSHOT_CACHE_GENERATION,
      publishedAt: input.nowSec,
    })),
  ];
  const basePayload = buildV2PublicationBasePayload({
    snapshot: input.snapshot,
    incidentsByEventId: input.incidentsByEventId,
    sealed: input.sealed,
    firstPublication,
    errata: input.errata,
    snapshotToken,
    nowSec: input.nowSec,
  });
  const publicPredictionIds = input.sealed.map((sealed) => sealed.id).sort((a, b) => a - b);
  const publicPredictionRowHashes = Object.fromEntries(
    input.sealed.map((sealed): [string, string] => [String(sealed.id), sealed.rowHash]).sort(([a], [b]) => a.localeCompare(b)),
  );
  try {
    const manifest = await input.stores.writePublicationManifest(input.db, {
      snapshotToken,
      publishedAt: input.nowSec,
      snapshotGeneration: DDR_SNAPSHOT_CACHE_GENERATION,
      basePayload,
      publicPredictionIds,
      publicPredictionRowHashes,
    });
    // Retry accounting even when an earlier manifest committed before its lock update failed.
    const lockStateByIncident = new Map([...input.incidentsByEventId.values()]
      .map((incident) => [incident.incidentKey, incident.lockState?.lastState]));
    const publicationLocks = new Map<string, Omit<RecordLockDeferralInput, "runAt"> & { publishedAt: number }>();
    for (const sealed of input.sealed) {
      const publishedAt = existingFirstPublication.get(sealed.id)?.publishedAt ?? input.nowSec;
      if (existingFirstPublication.has(sealed.id) && publishedAt < DDR_LOCK_ACCOUNTING_START_AT) continue;
      const lastState = lockStateByIncident.get(sealed.incidentKey);
      if (lastState === "publication_failed" || lastState === "published") continue;
      if (
        existingFirstPublication.has(sealed.id)
        && lastState !== "frozen"
        && lastState !== "no_call"
        && lastState !== "publication_retry_pending"
      ) continue;
      publicationLocks.set(sealed.incidentKey, { ...sealed, publishedAt });
    }
    try {
      const unfinished = await loadUnfinishedSealedLocks(input.db);
      if (unfinished.length > 0) {
        const published = firstPublicationByPredictionId(await input.stores.loadFirstPublicationMembership(input.db, {
          publicPredictionIds: unfinished.map((lock) => lock.publicPredictionId),
        }));
        for (const lock of unfinished) {
          const publication = published.get(lock.publicPredictionId);
          if (publication?.incidentKey === lock.incidentKey && publication.publishedAt >= DDR_LOCK_ACCOUNTING_START_AT) {
            publicationLocks.set(lock.incidentKey, { ...lock, publishedAt: publication.publishedAt });
          }
        }
      }
    } catch (error) {
      rethrowIfAborted(error, input.signal);
      console.warn(`[ddr] publication-lock-state-unrecorded:${formatDdrrFailure(error)}`);
    }
    const accountingLocks = [...publicationLocks.values()]
      .sort((a, b) => a.publishedAt - b.publishedAt || a.incidentKey.localeCompare(b.incidentKey))
      .slice(0, DDR_LOCK_RECONCILIATION_LIMIT);
    for (const sealed of accountingLocks) {
      // A failed accounting write degrades the run but cannot undo the committed manifest.
      await recordIncidentDeferral(input, {
        incidentKey: sealed.incidentKey,
        eventId: sealed.eventId,
        runId: input.ddrRunId,
        runAt: input.nowSec,
        eligibleAt: sealed.eligibleAt,
        predictionPolicyVersion: sealed.predictionPolicyVersion,
        healthStatus: "healthy",
        action: "published",
        reason: null,
        lockTrigger: sealed.lockTrigger ?? null,
        forecastReadinessScore: sealed.forecastReadinessScore ?? null,
        forecastReadinessVersion: sealed.forecastReadinessVersion ?? null,
        readinessThreshold: sealed.readinessThreshold ?? null,
        backstopAt: sealed.backstopAt ?? null,
        backstopDelaySec: sealed.backstopDelaySec ?? null,
      });
    }
    return { attempted: true, ok: true, manifest, firstPublication, error: null };
  } catch (error) {
    rethrowIfAborted(error, input.signal);
    for (const sealed of retryPendingSealed) {
      await recordIncidentDeferral(input, {
        incidentKey: sealed.incidentKey,
        eventId: sealed.eventId,
        runId: input.ddrRunId,
        runAt: input.nowSec,
        eligibleAt: sealed.eligibleAt,
        predictionPolicyVersion: DDR_PREDICTION_POLICY_VERSION,
        healthStatus: "healthy",
        action: "publication_retry_pending",
        reason: formatDdrrFailure(error),
        lockTrigger: sealed.lockTrigger ?? null,
        forecastReadinessScore: sealed.forecastReadinessScore ?? null,
        forecastReadinessVersion: sealed.forecastReadinessVersion ?? null,
        readinessThreshold: sealed.readinessThreshold ?? null,
        backstopAt: sealed.backstopAt ?? null,
        backstopDelaySec: sealed.backstopDelaySec ?? null,
      });
    }
    return { attempted: true, ok: false, manifest: null, firstPublication: input.firstPublication, error: formatDdrrFailure(error) };
  }
}

export interface DepegResolverReviewArtifacts {
  assessmentWriteCount: number;
  reviewRows: number;
  reviewError: string | null;
  reviewDegraded: boolean;
  reviewDegradedReason: string | null;
}

export async function persistDepegResolverReviewArtifacts(
  db: D1Database,
  snapshot: DdrDiagnosticResponse,
  storeContracts: DdrStoreOverrides,
  signal?: AbortSignal,
): Promise<DepegResolverReviewArtifacts> {
  let assessmentWriteCount = 0;
  let reviewRows = 0;
  let reviewDegraded = false;
  let reviewDegradedReason: string | null = null;

  try {
    assessmentWriteCount = await writeDepegResolverAssessments(db, snapshot);
    const reviewResult = await computeAndStoreDepegResolverReview(db, signal, { storeContracts });
    reviewRows = reviewResult.reviewedEventCount;
    if (typeof reviewResult.degraded !== "boolean") {
      throw new Error("ddrr-review-metadata-unavailable");
    }
    reviewDegraded = reviewResult.degraded;
    reviewDegradedReason = reviewDegraded
      ? typeof reviewResult.degradedReason === "string" && reviewResult.degradedReason.trim()
        ? reviewResult.degradedReason
        : "ddrr-review-degraded"
      : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      assessmentWriteCount,
      reviewRows,
      reviewError: formatDdrrFailure(error),
      reviewDegraded,
      reviewDegradedReason,
    };
  }

  return { assessmentWriteCount, reviewRows, reviewError: null, reviewDegraded, reviewDegradedReason };
}
