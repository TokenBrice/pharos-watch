import {
  DDR_PREDICTION_POLICY_VERSION,
  DDR_SNAPSHOT_CACHE_GENERATION,
  DDR_VERSION_STAMP,
} from "@shared/lib/methodology-versions/depeg-resolver";
import {
  buildForecastReadinessBackstop,
  evaluateForecastReadinessLock,
  forecastReadinessScore,
} from "@shared/lib/depeg-resolver/forecast-readiness";
import type {
  DdrPredictionErratum,
  DdrRow,
} from "@shared/types/depeg-resolver";
import {
  type DdrCanonicalIncident,
  type DdrFirstPublicationMembership,
  type DdrPublicationManifest,
  type DdrSealedPublicPrediction,
  type DdrSealInput,
  type DdrV2StoreContracts,
} from "../depeg-resolver-v2-contracts";
import type { DdrDiagnosticResponse, DdrEventDbRow } from "./types";
import {
  DDR_LOCK_ACCOUNTING_START_AT,
  DDR_LOCK_RECONCILIATION_LIMIT,
  loadUnfinishedSealedLocks,
  type RecordLockDeferralInput,
} from "../../lib/depeg-resolver-lock-opportunity-store";
import { computeLockTiming } from "./incident-state";
import { buildSealPayload, buildV2PublicationBasePayload } from "./public-projection";
import {
  firstPublicationByPredictionId,
  sealedByIncident,
} from "./storage-adapters";
import { formatDdrrFailure, publicationSnapshotToken } from "./utils";

export async function loadSealedAndPublicationState(input: {
  stores: DdrV2StoreContracts;
  db: D1Database;
  incidentKeys: string[];
}): Promise<{
  sealed: DdrSealedPublicPrediction[];
  firstPublication: DdrFirstPublicationMembership[];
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

export async function sealEligibleLocks(input: {
  stores: DdrV2StoreContracts;
  db: D1Database;
  rows: DdrRow[];
  activeEventById: Map<number, DdrEventDbRow>;
  incidentsByEventId: Map<number, DdrCanonicalIncident>;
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
}> {
  const sealed = [...input.existingSealed];
  const sealedByKey = sealedByIncident(sealed);
  let lockedCount = 0;
  let noCallCount = 0;
  let pendingCount = 0;
  let confirmationSealSkippedCount = 0;

  for (const row of input.rows) {
    const sourceEvent = input.activeEventById.get(row.eventId);
    if (!sourceEvent) continue;
    const incident = input.incidentsByEventId.get(row.eventId);
    if (!incident?.policyUniverseIncluded) continue;

    if (sealedByKey.has(incident.incidentKey)) continue;

    const readiness = forecastReadinessScore(row);
    const backstop = buildForecastReadinessBackstop({ startedAt: row.startedAt, nowSec: input.nowSec });
    const lockDecision = evaluateForecastReadinessLock({
      startedAt: row.startedAt,
      nowSec: input.nowSec,
      readiness,
      backstop,
    });
    if (!lockDecision.eligible) {
      await input.stores.recordLockDeferral(input.db, {
        incidentKey: incident.incidentKey,
        eventId: row.eventId,
        runId: input.ddrRunId,
        runAt: input.runAt,
        eligibleAt: lockDecision.eligibleAt,
        predictionPolicyVersion: DDR_PREDICTION_POLICY_VERSION,
        healthStatus: "healthy",
        action: "pending",
        reason: null,
        lockTrigger: null,
        forecastReadinessScore: readiness.score,
        forecastReadinessVersion: readiness.version,
        readinessThreshold: readiness.threshold,
        backstopAt: backstop.backstopAt ?? null,
        backstopDelaySec: backstop.delaySec,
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

    const lock = { ...lockDecision, readiness, backstop };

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
  }

  return { sealed, lockedCount, noCallCount, pendingCount, confirmationSealSkippedCount };
}

export async function loadErrataForSealedPredictions(input: {
  stores: DdrV2StoreContracts;
  db: D1Database;
  sealed: DdrSealedPublicPrediction[];
}): Promise<{ errata: DdrPredictionErratum[]; error: string | null }> {
  if (!input.stores.loadPredictionErrata || input.sealed.length === 0) return { errata: [], error: null };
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

export async function writePublicationBeforeCache(input: {
  stores: DdrV2StoreContracts;
  db: D1Database;
  snapshot: DdrDiagnosticResponse;
  incidentsByEventId: Map<number, DdrCanonicalIncident>;
  sealed: DdrSealedPublicPrediction[];
  firstPublication: DdrFirstPublicationMembership[];
  errata: DdrPredictionErratum[];
  ddrRunId: string;
  nowSec: number;
}): Promise<{
  attempted: boolean;
  ok: boolean;
  manifest: DdrPublicationManifest | null;
  firstPublication: DdrFirstPublicationMembership[];
  error: string | null;
}> {
  const snapshotToken = publicationSnapshotToken(input.ddrRunId, input.nowSec);
  const existingFirstPublication = firstPublicationByPredictionId(input.firstPublication);
  const retryPendingSealed = input.sealed.filter((sealed) => !existingFirstPublication.has(sealed.id));
  const firstPublication = [
    ...input.firstPublication,
    ...retryPendingSealed.map((sealed): DdrFirstPublicationMembership => ({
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
      console.warn(`[ddr] publication-lock-state-unrecorded:${formatDdrrFailure(error)}`);
    }
    const accountingLocks = [...publicationLocks.values()]
      .sort((a, b) => a.publishedAt - b.publishedAt || a.incidentKey.localeCompare(b.incidentKey))
      .slice(0, DDR_LOCK_RECONCILIATION_LIMIT);
    for (const sealed of accountingLocks) {
      try {
        await input.stores.recordLockDeferral(input.db, {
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
      } catch (error) {
        // Accounting must not relabel a committed publication as failed.
        console.warn(`[ddr] publication-lock-state-unrecorded:${formatDdrrFailure(error)}`);
      }
    }
    return { attempted: true, ok: true, manifest, firstPublication, error: null };
  } catch (error) {
    for (const sealed of retryPendingSealed) {
      await input.stores.recordLockDeferral(input.db, {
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
