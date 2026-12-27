import type { D1Database } from "@cloudflare/workers-types";
import type { DepegAuditVerdict } from "@shared/types/depeg-audit";
import { isPegScoreExcludedAuditVerdict } from "@shared/lib/depeg-audit";
import type { BackfillEvent } from "../../../src/lib/historical-depeg-extraction";
import type { BackfillReplayWindow } from "../../../src/lib/backfill-day-window";
import { fnv1aHash } from "../../../src/lib/hash";

export type BackfillConfidenceTier = "high" | "medium" | "low";

export interface BackfillEventProvenanceInput {
  replayRunId: string;
  replayVersion: string;
  sourceKind: "market" | "authoritative";
  sourcePriceProviders: string[];
  quoteMode: string | null;
  pegReferenceSource: string;
  supplySource: string;
  confirmationPolicy: string;
  confirmationPointCount: number;
  marketDiagnostics: Record<string, unknown> | null;
  policyAdjustments: unknown[];
  confidenceTier: BackfillConfidenceTier;
  auditVerdict: DepegAuditVerdict | null;
}

export interface BackfillRunInput {
  runId: string;
  sourceType: "market" | "authoritative";
  expectedFingerprint: string;
  expectedEventCount: number;
  removedCount: number;
  addedCount: number;
  replayWindow: BackfillReplayWindow | null;
  replacePreimages: { id: number; preimage: string }[];
}

export type PersistedBackfillEvent = BackfillEvent & {
  provenance?: BackfillEventProvenanceInput;
};

export interface BackfillApplyResult {
  provenanceMismatchCount: number;
}

export function buildBackfillEventsFingerprint(events: BackfillEvent[]): string {
  return fnv1aHash(JSON.stringify(events.map((event) => ({
    direction: event.direction,
    peakDeviationBps: event.peakDeviationBps,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    startPrice: event.startPrice,
    peakPrice: event.peakPrice,
    recoveryPrice: event.recoveryPrice,
    pegRef: event.pegRef,
    peakPegReference: event.peakPegReference,
    peakQuoteDomain: event.peakQuoteDomain,
    recoveryPegReference: event.recoveryPegReference,
    admittedCoverage: event.admittedCoverage,
  }))));
}

export function buildReplayRunId(stablecoinId: string): string {
  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${stablecoinId}:${now}:${suffix}`;
}

export function resolveHistoricalMarketSourceFamily(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "coingecko" || normalized === "coingecko-native" || normalized === "defillama") {
    return "coingecko";
  }
  return normalized;
}

export function countIndependentBackfillSources(providers: readonly string[]): number {
  const families = new Set<string>();
  for (const provider of providers) {
    const family = resolveHistoricalMarketSourceFamily(provider);
    if (family.length > 0) families.add(family);
  }
  return families.size;
}

export function inferBackfillConfidence(input: {
  sourceKind: "market" | "authoritative";
  quoteMode: string | null;
  sourceCount: number;
  sourcePriceProviders?: readonly string[];
  policyAdjustmentCount: number;
}): BackfillConfidenceTier {
  if (input.sourceKind === "authoritative") return "high";
  const effectiveSourceCount = input.sourcePriceProviders
    ? countIndependentBackfillSources(input.sourcePriceProviders)
    : input.sourceCount;
  if (input.quoteMode === "native-peg" && effectiveSourceCount > 0 && input.policyAdjustmentCount === 0) return "high";
  if (effectiveSourceCount >= 2 && input.policyAdjustmentCount <= 1) return "medium";
  return "low";
}

function normalizePersistedConfidenceTier(input: BackfillEventProvenanceInput): BackfillConfidenceTier {
  if (input.sourceKind !== "market") return input.confidenceTier;
  const maxTier = inferBackfillConfidence({
    sourceKind: input.sourceKind,
    quoteMode: input.quoteMode,
    sourceCount: input.sourcePriceProviders.length,
    sourcePriceProviders: input.sourcePriceProviders,
    policyAdjustmentCount: input.policyAdjustments.length,
  });
  const rank: Record<BackfillConfidenceTier, number> = { low: 0, medium: 1, high: 2 };
  return rank[input.confidenceTier] > rank[maxTier] ? maxTier : input.confidenceTier;
}

function buildPublicProvenance(
  input: BackfillEventProvenanceInput,
  confidenceTier: BackfillConfidenceTier,
  updatedAt: number,
): Record<string, unknown> {
  return {
    sourceKind: input.sourceKind,
    replayRunId: input.replayRunId,
    replayVersion: input.replayVersion,
    sourcePriceProviders: input.sourcePriceProviders,
    quoteMode: input.quoteMode,
    pegReferenceSource: input.pegReferenceSource,
    supplySource: input.supplySource,
    confirmationPolicy: input.confirmationPolicy,
    confirmationPointCount: input.confirmationPointCount,
    confidenceTier,
    auditVerdict: input.auditVerdict,
    pegScoreEligible: !isPegScoreExcludedAuditVerdict(input.auditVerdict),
    updatedAt,
  };
}

export function buildUpsertBackfillRunStmt(
  db: D1Database,
  meta: { id: string },
  run: BackfillRunInput,
  status: "started" | "complete" | "incomplete",
  nowSec: number,
  insertedCount: number,
  error: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO depeg_backfill_runs (
         run_id, stablecoin_id, start_day, end_day, context_days, source_type,
         expected_event_count, expected_fingerprint, removed_count, added_count,
         inserted_count, status, error, started_at, finished_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         inserted_count = excluded.inserted_count,
         status = excluded.status,
         error = excluded.error,
         finished_at = excluded.finished_at`,
    )
    .bind(
      run.runId,
      meta.id,
      run.replayWindow?.startDay ?? null,
      run.replayWindow?.endDay ?? null,
      run.replayWindow?.contextDays ?? null,
      run.sourceType,
      run.expectedEventCount,
      run.expectedFingerprint,
      run.removedCount,
      run.addedCount,
      insertedCount,
      status,
      error,
      nowSec,
      status === "started" ? null : nowSec,
    );
}

export function buildInsertProvenanceStmt(
  db: D1Database,
  meta: { id: string },
  event: { startedAt: number },
  provenance: BackfillEventProvenanceInput,
  nowSec: number,
): D1PreparedStatement {
  const confidenceTier = normalizePersistedConfidenceTier(provenance);
  const publicJson = JSON.stringify(buildPublicProvenance(provenance, confidenceTier, nowSec));
  return db
    .prepare(
      `INSERT OR REPLACE INTO depeg_event_provenance (
         event_id, source_kind, replay_run_id, replay_version, source_price_providers,
         quote_mode, peg_reference_source, supply_source, confirmation_policy,
         confirmation_point_count, market_diagnostics_json, policy_adjustments_json,
         confidence_tier, audit_verdict, public_json, created_at, updated_at
       )
       SELECT
         id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       FROM depeg_events
       WHERE stablecoin_id = ? AND source = 'backfill' AND started_at = ?`,
    )
    .bind(
      provenance.sourceKind,
      provenance.replayRunId,
      provenance.replayVersion,
      JSON.stringify(provenance.sourcePriceProviders),
      provenance.quoteMode,
      provenance.pegReferenceSource,
      provenance.supplySource,
      provenance.confirmationPolicy,
      provenance.confirmationPointCount,
      JSON.stringify(provenance.marketDiagnostics),
      JSON.stringify(provenance.policyAdjustments),
      confidenceTier,
      provenance.auditVerdict,
      publicJson,
      nowSec,
      nowSec,
      meta.id,
      event.startedAt,
    );
}
