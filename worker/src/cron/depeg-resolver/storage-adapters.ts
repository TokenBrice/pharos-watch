import type { ComputeDepegResolverV2Options, NormalizedComputeDepegResolverOptions } from "./types";
import { allocateDdrRunId } from "./utils";
import {
  attachDdrPublicRowHash,
  computeDdrPublicRowHash,
} from "@shared/lib/depeg-resolver/public-contract";
import { DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import type { DdrRow } from "@shared/types/depeg-resolver";
import type {
  DdrCanonicalIncidentEventInput, DdrResolverIncident, EnsureCanonicalIncidentsOptions,
  LoadCanonicalIncidentsFilters, DdrIncidentDirection,
} from "../../lib/depeg-resolver-incident-store";
import type { DdrLockAuditAction, RecordLockDeferralInput } from "../../lib/depeg-resolver-lock-opportunity-store";
import type {
  DdrFirstPublication, DdrSealedPublicPrediction, DdrSealedPayload, DdrSealMetadata,
  WritePublicationManifestInput, LoadSealedPublicPredictionsFilters,
} from "../../lib/depeg-resolver-publication-store";
import {
  closeRecoveredPreLockIncidents as closeRecoveredPreLockIncidentsStore,
  ensureCanonicalIncidents as ensureCanonicalIncidentsStore,
  loadCanonicalIncidents as loadCanonicalIncidentsStore,
  recordLockDeferral as recordLockDeferralStore,
  recordLockOpportunity as recordLockOpportunityStore,
} from "../../lib/depeg-resolver-incident-store";
import {
  loadFirstPublicationMembership as loadFirstPublicationMembershipStore,
  loadSealedPublicPredictions as loadSealedPublicPredictionsStore,
  sealPublicNoCall as sealPublicNoCallStore,
  sealPublicPrediction as sealPublicPredictionStore,
  writePublicationManifest as writePublicationManifestStore,
  type DdrPublicAssessmentSealInput as StoreDdrPublicAssessmentSealInput,
} from "../../lib/depeg-resolver-publication-store";
import {
  loadPredictionErrata as loadPredictionErrataStore,
} from "../../lib/depeg-resolver-errata-store";

export interface DdrSealInput extends DdrSealMetadata {
  identity: { stablecoinId: string; pegCurrency: string; direction: DdrIncidentDirection; startedAt: number };
  runId: string;
  row: DdrRow;
  sealedPayload: DdrSealedPayload;
}

export type DdrLockOpportunityInput = RecordLockDeferralInput & { action: DdrLockAuditAction };

export function sealedByIncident(rows: readonly DdrSealedPublicPrediction[]): Map<string, DdrSealedPublicPrediction> {
  const out = new Map<string, DdrSealedPublicPrediction>();
  for (const row of rows) out.set(row.incidentKey, row);
  return out;
}

export function firstPublicationByPredictionId(
  rows: readonly DdrFirstPublication[],
): Map<number, DdrFirstPublication> {
  return new Map(rows.map((row) => [row.publicPredictionId, row]));
}

function normalizeIncidentSourceFingerprint(input: DdrCanonicalIncidentEventInput): DdrCanonicalIncidentEventInput {
  const sourceFingerprint = input.sourceFingerprint?.trim().toLowerCase();
  return {
    ...input,
    sourceFingerprint: sourceFingerprint && /^[0-9a-f]{64}$/.test(sourceFingerprint) ? sourceFingerprint : null,
  };
}

function toStoreSealInput(input: DdrSealInput): StoreDdrPublicAssessmentSealInput {
  const { identity, row, sealedPayload, ...metadata } = input;
  const rowHash = computeDdrPublicRowHash(sealedPayload);
  return {
    ...metadata,
    ...identity,
    ...lockMetadata(input),
    symbol: row.symbol,
    name: row.name,
    governance: row.governance,
    assessedAt: input.lockedAt,
    eventAgeSec: input.eventAgeAtLockSec,
    resolutionTier: row.resolution.tier,
    durationSuppressed: row.duration.suppressed,
    durationSuppressedReason: row.duration.suppressedReason ?? null,
    medianRemainingSec: row.duration.medianSec ?? null,
    iqrLowRemainingSec: row.duration.iqrSec?.[0] ?? null,
    iqrHighRemainingSec: row.duration.iqrSec?.[1] ?? null,
    stratum: row.duration.stratum ?? null,
    horizons: row.duration.horizons,
    factors: row.resolution.factors,
    sealedPayload: attachDdrPublicRowHash(sealedPayload, rowHash),
    rowHash,
    createdAt: input.lockedAt,
    healthStatus: "healthy",
  };
}

function lockMetadata(input: DdrSealInput | DdrLockOpportunityInput) {
  return {
    lockTrigger: input.lockTrigger ?? null,
    forecastReadinessScore: input.forecastReadinessScore ?? null,
    forecastReadinessVersion: input.forecastReadinessVersion ?? null,
    readinessThreshold: input.readinessThreshold ?? null,
    backstopAt: input.backstopAt ?? null,
    backstopDelaySec: input.backstopDelaySec ?? null,
  };
}

export const DEFAULT_DDR_V2_STORE_CONTRACTS = {
  closeRecoveredPreLockIncidents(db: D1Database, input: { nowSec: number }) {
    return closeRecoveredPreLockIncidentsStore(db, input.nowSec);
  },
  ensureCanonicalIncidents(
    db: D1Database, events: DdrCanonicalIncidentEventInput[], options: EnsureCanonicalIncidentsOptions,
  ): Promise<DdrResolverIncident[]> {
    return ensureCanonicalIncidentsStore(db, events.map(normalizeIncidentSourceFingerprint), {
      ...options,
      createdBy: "ddr-worker",
    });
  },
  loadCanonicalIncidents(db: D1Database, filters: LoadCanonicalIncidentsFilters): Promise<DdrResolverIncident[]> {
    return loadCanonicalIncidentsStore(db, {
      ...filters,
      policyDelaySec: filters.policyDelaySec ?? DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC,
    });
  },
  recordLockDeferral(db: D1Database, input: DdrLockOpportunityInput) {
    const record = { ...input, createdAt: input.runAt, ...lockMetadata(input) };
    return input.action === "deferred"
      ? recordLockDeferralStore(db, record)
      : recordLockOpportunityStore(db, record);
  },
  sealPublicPrediction(db: D1Database, input: DdrSealInput) {
    return sealPublicPredictionStore(db, toStoreSealInput(input));
  },
  sealPublicNoCall(db: D1Database, input: DdrSealInput) {
    return sealPublicNoCallStore(db, {
      ...toStoreSealInput(input),
      resolutionTier: "insufficient_signal",
    });
  },
  loadSealedPublicPredictions: loadSealedPublicPredictionsStore,
  loadFirstPublicationMembership(db: D1Database, filters: LoadSealedPublicPredictionsFilters): Promise<DdrFirstPublication[]> {
    return loadFirstPublicationMembershipStore(db, filters);
  },
  writePublicationManifest(db: D1Database, input: WritePublicationManifestInput) {
    return writePublicationManifestStore(db, {
      ...input,
      createdAt: input.publishedAt,
      validatorVersion: "ddr-worker-v2",
    });
  },
  loadPredictionErrata: loadPredictionErrataStore,
};

export type DdrStoreOverrides = typeof DEFAULT_DDR_V2_STORE_CONTRACTS;

export function normalizeComputeOptions(
  input: D1Database | ComputeDepegResolverV2Options,
  signal?: AbortSignal,
): NormalizedComputeDepegResolverOptions {
  const options: ComputeDepegResolverV2Options = "db" in input ? input : { db: input };
  const runAt = options.runAt ?? Math.floor(Date.now() / 1000);
  const slot = options.slot ?? "quarter-hour";
  return {
    db: options.db,
    signal: options.signal ?? signal,
    ddrRunId: options.ddrRunId ?? allocateDdrRunId(slot, runAt),
    runAt,
    slot,
    stablecoinsCacheSafe: options.stablecoinsCacheSafe ?? true,
    depegPipelineHealthy: options.depegPipelineHealthy ?? true,
    storeContracts: options.storeContracts
      ? { ...DEFAULT_DDR_V2_STORE_CONTRACTS, ...options.storeContracts }
      : DEFAULT_DDR_V2_STORE_CONTRACTS,
  };
}
