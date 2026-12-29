import type { RecordLockDeferralInput } from "./depeg-resolver-lock-opportunity-store";
import { DDR_HASH_DOMAINS, stableJsonHashV1, stableJsonStringifyV1 } from "@shared/lib/depeg-resolver/hash";
import { attachDdrPublicRowHash, computeDdrPublicRowHash } from "@shared/lib/depeg-resolver/public-contract";
import { readRecord } from "@shared/lib/type-guards";
import { executeAtomicBatch, runChunkedInRead } from "./db";
import { gunzipTextBounded, gzipCanonicalJson } from "./canonical-json-gzip";
import {
  bindDdrAssessmentInsert,
  ddrAssessmentInsertSql,
  type DdrAssessmentCheckpoint,
} from "./depeg-resolver-assessment-store";
import type { DdrIncidentDirection, DdrLockHealthStatus } from "./depeg-resolver-incident-store";
import {
  DdrForecastReadinessBackstopSchema,
  DdrForecastReadinessSchema,
  DdrPredictionMetaSchema,
  DdrV2BaseRowSchema,
  DdrV2FrozenPayloadSchema,
  DdrV2NoCallPayloadSchema,
  type DdrLockTrigger,
  type DdrPredictionMeta,
  type DdrV2PredictionRow,
  type DdrV2ResponseRow,
} from "@shared/types/depeg-resolver";
import {
  DDR_LOCK_AUDIT_INSERT_COLUMNS_SQL,
  DDR_LOCK_METADATA_COLUMNS_SQL,
  DDR_LOCK_METADATA_PLACEHOLDERS_SQL,
  DDR_LOCK_STATE_INSERT_COLUMNS_SQL,
  assertHash,
  assertLockMetadata,
  assertNonEmpty,
  assertNonNegativeInteger,
  assertPositiveInteger,
  bindLockMetadata,
  lockAuditInsertValuesSql,
  lockStateOnConflictUpdateSql,
  lockStateInsertValuesSql,
} from "./depeg-resolver-store-validators";

export type DdrPublicPredictionOutcomeKind = "prediction" | "no_call";
const DDR_PUBLICATION_MAX_COMPRESSED_BYTES = 1_350_000;
const DDR_PUBLICATION_MAX_UNCOMPRESSED_BYTES = 8_000_000;
// Historical seals may predate fields added to the current readiness metadata.
const sealedPredictionMetaSchema = DdrPredictionMetaSchema.partial().extend({
  readiness: DdrForecastReadinessSchema.partial().nullable().optional(),
  backstop: DdrForecastReadinessBackstopSchema.partial().nullable().optional(),
});
export type DdrPublicPredictionLockTiming = "on_time" | "late_confirmation" | "late_freeze" | "deferred";

export interface DdrSealMetadata {
  incidentKey: string;
  eventId: number;
  methodologyVersion: string;
  methodologyVersionLabel: string;
  resolutionRubricVersion: string;
  durationModelVersion: string;
  incidentGroupingVersion: string;
  supportRulesVersion: string;
  predictionPolicyVersion: string;
  policyDelaySec: number;
  eligibleAt: number;
  lockedAt: number;
  eventAgeAtLockSec: number;
  lockTiming: DdrPublicPredictionLockTiming;
  lockTrigger?: DdrLockTrigger | null;
  forecastReadinessScore?: number | null;
  forecastReadinessVersion?: string | null;
  readinessThreshold?: number | null;
  backstopAt?: number | null;
  backstopDelaySec?: number | null;
}

export interface DdrPublicAssessmentSealInput extends DdrSealMetadata {
  stablecoinId: string;
  symbol: string;
  name: string;
  pegCurrency: string;
  governance: string;
  direction: DdrIncidentDirection;
  startedAt: number;
  assessedAt: number;
  eventAgeSec: number;
  resolutionTier: string;
  durationSuppressed: boolean;
  durationSuppressedReason?: string | null;
  medianRemainingSec?: number | null;
  iqrLowRemainingSec?: number | null;
  iqrHighRemainingSec?: number | null;
  stratum?: string | null;
  horizons?: unknown[];
  factors?: unknown[];
  sealedPayload: unknown;
  rowHash: string;
  createdAt: number;
  runId?: string | null;
  healthStatus?: DdrLockHealthStatus;
}

type DdrSealedPayloadBase = Omit<DdrV2PredictionRow, "kind" | "prediction" | "frozen"> & {
  prediction: Partial<DdrPredictionMeta>;
};
export type DdrSealedPayload = DdrSealedPayloadBase & (
  | { kind: "prediction"; frozen: DdrV2PredictionRow["frozen"] }
  | { kind: "no_call"; noCall: Extract<DdrV2ResponseRow, { kind: "no_call" }>["noCall"]; frozen: null }
);

interface DdrSealedPublicPredictionMetadata {
  id: number;
  incidentKey: string;
  eventId: number;
  assessmentId: number;
  predictionPolicyVersion: string;
  predictionMethodologyVersion: string;
  predictionMethodologyVersionLabel: string;
  resolutionRubricVersion: string;
  durationModelVersion: string;
  incidentGroupingVersion: string;
  supportRulesVersion: string;
  policyDelaySec: number;
  eligibleAt: number;
  lockedAt: number;
  eventAgeAtLockSec: number;
  lockTiming: DdrPublicPredictionLockTiming;
  lockTrigger: DdrLockTrigger | null;
  forecastReadinessScore: number | null;
  forecastReadinessVersion: string | null;
  readinessThreshold: number | null;
  backstopAt: number | null;
  backstopDelaySec: number | null;
  sealedPayloadJson: string;
  rowHash: string;
  createdAt: number;
}

export type DdrSealedPublicPrediction = DdrSealedPublicPredictionMetadata & (
  | { outcomeKind: "prediction"; sealedPayload: Extract<DdrSealedPayload, { kind: "prediction" }> }
  | { outcomeKind: "no_call"; sealedPayload: Extract<DdrSealedPayload, { kind: "no_call" }> }
);

export interface LoadSealedPublicPredictionsFilters {
  publicPredictionIds?: number[];
  incidentKeys?: string[];
  eventIds?: number[];
  predictionPolicyVersion?: string;
}

export interface WritePublicationManifestInput {
  snapshotToken?: string;
  snapshotGeneration: number;
  publishedAt: number;
  createdAt?: number;
  validatorVersion?: string;
  basePayload: unknown;
  publicPredictionIds?: number[];
  publicPredictionRowHashes?: Record<string, string> | Record<number, string>;
  basePayloadHash?: string;
  publicPredictionIdsHash?: string;
}

export interface DdrPublicationManifest {
  snapshotToken: string;
  snapshotKind: "ddr_public";
  snapshotSequence: number;
  snapshotGeneration: number;
  publishedAt: number;
  basePayloadHash: string;
  publicPredictionIdsHash: string;
  publicPredictionIds: number[];
  publicPredictionRowHashes: Record<string, string>;
  basePayloadJson: string;
  baseRowCount: number;
  publicPredictionCount: number;
  createdAt: number;
  finalizedAt: number;
  validatorVersion: string;
}

/** Membership can be projected before the store allocates its sequence and finalization clock. */
export interface DdrFirstPublication {
  publicPredictionId: number;
  incidentKey: string;
  snapshotToken: string;
  snapshotGeneration: number;
  publishedAt: number;
}

export interface DdrFirstPublicationMembership extends DdrFirstPublication {
  snapshotSequence: number;
  finalizedAt: number;
}

interface SealedPublicPredictionRow {
  id: number;
  incident_key: string;
  event_id: number;
  assessment_id: number;
  outcome_kind: DdrPublicPredictionOutcomeKind;
  prediction_policy_version: string;
  prediction_methodology_version: string;
  prediction_methodology_version_label: string;
  resolution_rubric_version: string;
  duration_model_version: string;
  incident_grouping_version: string;
  support_rules_version: string;
  policy_delay_sec: number;
  eligible_at: number;
  locked_at: number;
  event_age_at_lock_sec: number;
  lock_timing: DdrPublicPredictionLockTiming;
  lock_trigger: DdrLockTrigger | null;
  forecast_readiness_score: number | null;
  forecast_readiness_version: string | null;
  readiness_threshold: number | null;
  backstop_at: number | null;
  backstop_delay_sec: number | null;
  sealed_payload_json: string;
  row_hash: string;
  created_at: number;
}

interface PublicationManifestRow {
  snapshot_token: string;
  snapshot_kind: "ddr_public";
  snapshot_sequence: number;
  snapshot_generation: number;
  published_at: number;
  base_payload_hash: string;
  public_prediction_ids_hash: string;
  public_prediction_ids_json: string;
  public_prediction_row_hashes_json: string;
  base_payload_json: string;
  base_row_count: number;
  public_prediction_count: number;
  created_at: number;
  finalized_at: number;
  validator_version: string;
}

interface CompressedPublicationManifestRow extends Omit<PublicationManifestRow, "base_payload_json"> {
  base_payload_gzip: ArrayBuffer | Uint8Array;
  base_payload_bytes: number;
  compressed_payload_bytes: number;
}

interface PublicationSnapshotRefRow extends Omit<PublicationManifestRow, "base_payload_json"> {
  payload_snapshot_token: string;
  base_payload_content_hash: string;
  base_payload_clock_json: string;
}

interface FirstPublicationMembershipRow {
  public_prediction_id: number;
  incident_key: string;
  snapshot_token: string;
  snapshot_sequence: number;
  snapshot_generation: number;
  published_at: number;
  finalized_at: number;
}

function jsonString(value: unknown, name: string): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  try {
    JSON.parse(text);
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
  return text;
}

function parseRequiredJson(value: string, name: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
}

function parseRequiredJsonObject(value: string, name: string): Record<string, unknown> {
  const parsed = parseRequiredJson(value, name);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function parsePositiveIntegerArrayJson(value: string, name: string): number[] {
  const parsed = parseRequiredJson(value, name);
  if (!Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON array`);
  }
  return parsed.map((id: unknown) => {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`${name} must contain positive integers`);
    }
    return id;
  });
}

function parseStringRecordJson(value: string, name: string): Record<string, string> {
  const parsed = parseRequiredJsonObject(value, name);
  for (const [key, recordValue] of Object.entries(parsed)) {
    if (typeof recordValue !== "string") {
      throw new Error(`${name}.${key} must be a string`);
    }
  }
  return parsed as Record<string, string>;
}

function admitSealedPayload(payload: Record<string, unknown>, outcomeKind: DdrPublicPredictionOutcomeKind): DdrSealedPayload {
  if (payload.kind !== outcomeKind) throw new Error("sealedPayload kind does not match outcomeKind");
  DdrV2BaseRowSchema.parse(payload);
  sealedPredictionMetaSchema.parse(payload.prediction);
  if (outcomeKind === "prediction") DdrV2FrozenPayloadSchema.parse(payload.frozen);
  else {
    DdrV2NoCallPayloadSchema.parse(payload.noCall);
    if (payload.frozen !== null) throw new Error("sealedPayload no_call must have a null frozen outcome");
  }
  // Validate only: parsed Zod outputs insert defaults and strip historical fields,
  // changing immutable outcome hashes. Keep the admitted object and stored bytes.
  return payload as DdrSealedPayload;
}

function mapSealedPublicPrediction(row: SealedPublicPredictionRow): DdrSealedPublicPrediction {
  const sealedPayload = admitSealedPayload(parseRequiredJsonObject(row.sealed_payload_json, "sealedPayloadJson"), row.outcome_kind);
  const metadata: DdrSealedPublicPredictionMetadata = {
    id: row.id,
    incidentKey: row.incident_key,
    eventId: row.event_id,
    assessmentId: row.assessment_id,
    predictionPolicyVersion: row.prediction_policy_version,
    predictionMethodologyVersion: row.prediction_methodology_version,
    predictionMethodologyVersionLabel: row.prediction_methodology_version_label,
    resolutionRubricVersion: row.resolution_rubric_version,
    durationModelVersion: row.duration_model_version,
    incidentGroupingVersion: row.incident_grouping_version,
    supportRulesVersion: row.support_rules_version,
    policyDelaySec: row.policy_delay_sec,
    eligibleAt: row.eligible_at,
    lockedAt: row.locked_at,
    eventAgeAtLockSec: row.event_age_at_lock_sec,
    lockTiming: row.lock_timing,
    lockTrigger: row.lock_trigger ?? null,
    forecastReadinessScore: row.forecast_readiness_score ?? null,
    forecastReadinessVersion: row.forecast_readiness_version ?? null,
    readinessThreshold: row.readiness_threshold ?? null,
    backstopAt: row.backstop_at ?? null,
    backstopDelaySec: row.backstop_delay_sec ?? null,
    sealedPayloadJson: row.sealed_payload_json,
    rowHash: row.row_hash,
    createdAt: row.created_at,
  };
  return sealedPayload.kind === "prediction"
    ? { ...metadata, outcomeKind: "prediction", sealedPayload }
    : { ...metadata, outcomeKind: "no_call", sealedPayload };
}

function mapPublicationManifest(row: PublicationManifestRow): DdrPublicationManifest {
  return {
    snapshotToken: row.snapshot_token,
    snapshotKind: row.snapshot_kind,
    snapshotSequence: row.snapshot_sequence,
    snapshotGeneration: row.snapshot_generation,
    publishedAt: row.published_at,
    basePayloadHash: row.base_payload_hash,
    publicPredictionIdsHash: row.public_prediction_ids_hash,
    publicPredictionIds: parsePositiveIntegerArrayJson(row.public_prediction_ids_json, "publicPredictionIdsJson"),
    publicPredictionRowHashes: parseStringRecordJson(
      row.public_prediction_row_hashes_json,
      "publicPredictionRowHashesJson",
    ),
    basePayloadJson: row.base_payload_json,
    baseRowCount: row.base_row_count,
    publicPredictionCount: row.public_prediction_count,
    createdAt: row.created_at,
    finalizedAt: row.finalized_at,
    validatorVersion: row.validator_version,
  };
}

function bytesFromBlob(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

async function mapCompressedPublicationManifest(
  row: CompressedPublicationManifestRow,
): Promise<DdrPublicationManifest> {
  const compressed = bytesFromBlob(row.base_payload_gzip);
  if (compressed.byteLength !== row.compressed_payload_bytes) {
    throw new Error(`Compressed publication manifest ${row.snapshot_token} compressed payload length mismatch`);
  }
  const basePayloadJson = await gunzipTextBounded(compressed, {
    label: `Compressed publication manifest ${row.snapshot_token}`,
    maximumCompressedBytes: DDR_PUBLICATION_MAX_COMPRESSED_BYTES,
    maximumUncompressedBytes: DDR_PUBLICATION_MAX_UNCOMPRESSED_BYTES,
    expectedUncompressedBytes: row.base_payload_bytes,
  });
  parseRequiredJsonObject(basePayloadJson, "basePayloadJson");
  return mapPublicationManifest({ ...row, base_payload_json: basePayloadJson });
}

/**
 * The publication clock: the canonical payload fields that advance on every
 * quarter-hour run even when the published content is identical. Splitting them
 * out yields the content identity a run is deduplicated on, and keeps the
 * published payload exactly reconstructible from the payload it references.
 */
interface DdrPublicationPayloadClock {
  methodologyAsOf?: number;
  lineageTrainingWindow?: { start: number; end: number };
}

function splitPublicationPayloadClock(payload: Record<string, unknown>): {
  content: Record<string, unknown>;
  clock: DdrPublicationPayloadClock;
} {
  const clock: DdrPublicationPayloadClock = {};
  const content = { ...payload };
  const methodology = readRecord(content.methodology);
  if (methodology && typeof methodology.asOf === "number") {
    const { asOf, ...stableMethodology } = methodology;
    clock.methodologyAsOf = asOf;
    content.methodology = stableMethodology;
  }
  const meta = readRecord(content._meta);
  const lineage = readRecord(meta?.lineage);
  const trainingWindow = readRecord(lineage?.trainingWindow);
  if (meta && lineage && typeof trainingWindow?.start === "number" && typeof trainingWindow.end === "number") {
    const { trainingWindow: _trainingWindow, ...stableLineage } = lineage;
    clock.lineageTrainingWindow = { start: trainingWindow.start, end: trainingWindow.end };
    content._meta = { ...meta, lineage: stableLineage };
  }
  return { content, clock };
}

function applyPublicationPayloadClock(
  content: Record<string, unknown>,
  clock: DdrPublicationPayloadClock,
): Record<string, unknown> {
  const payload = { ...content };
  const methodology = readRecord(payload.methodology);
  if (methodology && clock.methodologyAsOf != null) {
    payload.methodology = { ...methodology, asOf: clock.methodologyAsOf };
  }
  const meta = readRecord(payload._meta);
  const lineage = readRecord(meta?.lineage);
  if (meta && lineage && clock.lineageTrainingWindow) {
    payload._meta = { ...meta, lineage: { ...lineage, trainingWindow: { ...clock.lineageTrainingWindow } } };
  }
  return payload;
}

function parsePublicationPayloadClock(value: string): DdrPublicationPayloadClock {
  const parsed = parseRequiredJsonObject(value, "basePayloadClockJson");
  const clock: DdrPublicationPayloadClock = {};
  if (typeof parsed.methodologyAsOf === "number") clock.methodologyAsOf = parsed.methodologyAsOf;
  const trainingWindow = readRecord(parsed.lineageTrainingWindow);
  if (typeof trainingWindow?.start === "number" && typeof trainingWindow.end === "number") {
    clock.lineageTrainingWindow = { start: trainingWindow.start, end: trainingWindow.end };
  }
  return clock;
}

function basePayloadObject(input: unknown): Record<string, unknown> {
  const payload = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("basePayload must be a JSON object");
  }
  return payload as Record<string, unknown>;
}

function publicPredictionIdsFromPayload(payload: Record<string, unknown>): number[] {
  const meta = payload._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const ids = (meta as Record<string, unknown>).publicPredictionIds;
  if (!Array.isArray(ids)) return [];
  return ids.map((id: unknown) => {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
      throw new Error("basePayload _meta.publicPredictionIds must be positive integers");
    return id;
  });
}

function rowHashesFromPayload(payload: Record<string, unknown>): Record<string, string> {
  const meta = payload._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const hashes = (meta as Record<string, unknown>).publicPredictionRowHashes;
  if (!hashes || typeof hashes !== "object" || Array.isArray(hashes)) return {};
  return Object.fromEntries(
    Object.entries(hashes as Record<string, unknown>).map(([id, hash]) => {
      if (typeof hash !== "string")
        throw new Error("basePayload _meta.publicPredictionRowHashes values must be hashes");
      assertHash(hash, `publicPredictionRowHashes[${id}]`);
      return [id, hash];
    }),
  );
}

function normalizeIdSet(ids: number[]): number[] {
  const normalized = [...new Set(ids)];
  for (const id of normalized) assertPositiveInteger(id, "publicPredictionId");
  return normalized.sort((left, right) => left - right);
}

function normalizeRowHashes(rowHashes: Record<string, string> | Record<number, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rowHashes)
      .sort(([left], [right]) => Number(left) - Number(right))
      .map(([id, hash]) => {
        assertPositiveInteger(Number(id), "publicPredictionRowHash id");
        assertHash(hash, `publicPredictionRowHashes[${id}]`);
        return [String(Number(id)), hash];
      }),
  );
}

function assertMatchingIdAndHashSets(ids: number[], rowHashes: Record<string, string>): void {
  const hashIds = Object.keys(rowHashes)
    .map(Number)
    .sort((left, right) => left - right);
  if (JSON.stringify(ids) !== JSON.stringify(hashIds)) {
    throw new Error("public prediction id set and row-hash map keys must match");
  }
}


function publicPredictionIdFromPayloadRow(row: unknown): number | null {
  const record = readRecord(row);
  const prediction = readRecord(record?.prediction);
  const id = prediction?.publicPredictionId;
  if (id == null) return null;
  if (typeof id !== "number") throw new Error("basePayload row prediction.publicPredictionId must be a number");
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error("basePayload row prediction.publicPredictionId must be positive integer");
  return id;
}

function publicPredictionRowHashFromPayloadRow(row: unknown): string | null {
  const record = readRecord(row);
  const prediction = readRecord(record?.prediction);
  const rowHash = prediction?.rowHash;
  if (rowHash == null) return null;
  if (typeof rowHash !== "string") throw new Error("basePayload row prediction.rowHash must be a string");
  assertHash(rowHash, "basePayload row prediction.rowHash");
  return rowHash;
}

async function insertPublicPredictionAssessment(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
  payloadJson: string,
): Promise<D1PreparedStatement> {
  const checkpoint: DdrAssessmentCheckpoint = "public_prediction";
  return bindDdrAssessmentInsert(db.prepare(ddrAssessmentInsertSql("INSERT INTO")), {
    eventId: input.eventId,
    stablecoinId: input.stablecoinId,
    symbol: input.symbol,
    name: input.name,
    pegCurrency: input.pegCurrency,
    governance: input.governance,
    direction: input.direction,
    startedAt: input.startedAt,
    assessedAt: input.assessedAt,
    eventAgeSec: input.eventAgeSec,
    checkpoint,
    methodologyVersion: input.methodologyVersion,
    methodologyVersionLabel: input.methodologyVersionLabel,
    resolutionRubricVersion: input.resolutionRubricVersion,
    durationModelVersion: input.durationModelVersion,
    incidentGroupingVersion: input.incidentGroupingVersion,
    supportRulesVersion: input.supportRulesVersion,
    resolutionTier: input.resolutionTier,
    durationSuppressed: input.durationSuppressed ? 1 : 0,
    durationSuppressedReason: input.durationSuppressedReason ?? null,
    medianRemainingSec: input.medianRemainingSec ?? null,
    iqrLowRemainingSec: input.iqrLowRemainingSec ?? null,
    iqrHighRemainingSec: input.iqrHighRemainingSec ?? null,
    stratum: input.stratum ?? null,
    horizonsJson: JSON.stringify(input.horizons ?? []),
    factorsJson: JSON.stringify(input.factors ?? []),
    rowJson: payloadJson,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  });
}

function lockStateStatement(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
  state: "frozen" | "no_call",
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO depeg_resolver_prediction_lock_state
       (${DDR_LOCK_STATE_INSERT_COLUMNS_SQL})
       VALUES (${lockStateInsertValuesSql("0", "NULL", "?")})
       ${lockStateOnConflictUpdateSql({
         incrementDeferralCount: false,
         preserveDeferralReason: true,
         preserveMetadata: false,
         lastStateSql: "excluded.last_state",
       })}`,
    )
    .bind(
      input.incidentKey,
      input.eventId,
      input.predictionPolicyVersion,
      input.eligibleAt,
      input.lockedAt,
      input.lockedAt,
      state,
      input.createdAt,
      input.createdAt,
      ...bindLockMetadata(input),
    );
}

function sealedPredictionStatement(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
  outcomeKind: DdrPublicPredictionOutcomeKind,
  payloadJson: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO depeg_resolver_public_predictions
       (incident_key, event_id, assessment_id, outcome_kind, prediction_policy_version,
        prediction_methodology_version, prediction_methodology_version_label,
        resolution_rubric_version, duration_model_version, incident_grouping_version,
        support_rules_version, policy_delay_sec, eligible_at, locked_at,
        event_age_at_lock_sec, lock_timing, sealed_payload_json, row_hash, created_at,
        ${DDR_LOCK_METADATA_COLUMNS_SQL})
       SELECT ?, a.event_id, a.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${DDR_LOCK_METADATA_PLACEHOLDERS_SQL}
       FROM depeg_resolver_assessments a
       WHERE a.event_id = ?
         AND a.checkpoint = 'public_prediction'
         AND a.methodology_version = ?
         AND a.assessed_at = ?`,
    )
    .bind(
      input.incidentKey,
      outcomeKind,
      input.predictionPolicyVersion,
      input.methodologyVersion,
      input.methodologyVersionLabel,
      input.resolutionRubricVersion,
      input.durationModelVersion,
      input.incidentGroupingVersion,
      input.supportRulesVersion,
      input.policyDelaySec,
      input.eligibleAt,
      input.lockedAt,
      input.eventAgeAtLockSec,
      input.lockTiming,
      payloadJson,
      input.rowHash,
      input.createdAt,
      ...bindLockMetadata(input),
      input.eventId,
      input.methodologyVersion,
      input.assessedAt,
    );
}

function lockAuditStatement(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
  action: "locked_prediction" | "locked_no_call",
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO depeg_resolver_lock_opportunity_audit
       (${DDR_LOCK_AUDIT_INSERT_COLUMNS_SQL})
       VALUES (${lockAuditInsertValuesSql("NULL", "NULL", "NULL")})`,
    )
    .bind(
      input.incidentKey,
      input.eventId,
      input.runId ?? null,
      input.lockedAt,
      input.eligibleAt,
      input.healthStatus ?? "healthy",
      action,
      input.createdAt,
      ...bindLockMetadata(input),
    );
}

async function sealPublicOutcome(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
  outcomeKind: DdrPublicPredictionOutcomeKind,
): Promise<DdrSealedPublicPrediction> {
  assertNonEmpty(input.incidentKey, "incidentKey");
  assertPositiveInteger(input.eventId, "eventId");
  assertPositiveInteger(input.startedAt, "startedAt");
  assertPositiveInteger(input.assessedAt, "assessedAt");
  assertNonNegativeInteger(input.eventAgeSec, "eventAgeSec");
  assertPositiveInteger(input.createdAt, "createdAt");
  assertPositiveInteger(input.policyDelaySec, "policyDelaySec");
  assertPositiveInteger(input.eligibleAt, "eligibleAt");
  assertPositiveInteger(input.lockedAt, "lockedAt");
  assertNonNegativeInteger(input.eventAgeAtLockSec, "eventAgeAtLockSec");
  assertHash(input.rowHash, "rowHash");
  assertLockMetadata(input);

  const existing = await loadSealedPublicPredictions(db, { incidentKeys: [input.incidentKey] });
  if (existing.length > 0) return existing[0];

  const sealedPayload = readRecord(input.sealedPayload);
  if (!sealedPayload) throw new Error("sealedPayload must be a JSON object");
  admitSealedPayload(sealedPayload, outcomeKind);
  const canonicalRowHash = computeDdrPublicRowHash(input.sealedPayload);
  if (canonicalRowHash !== input.rowHash) {
    throw new Error("rowHash does not match canonical sealed public row payload");
  }
  const payloadJson = jsonString(
    attachDdrPublicRowHash(sealedPayload, input.rowHash),
    "sealedPayload",
  );
  const results = await executeAtomicBatch(db, [
    await insertPublicPredictionAssessment(db, input, payloadJson),
    lockStateStatement(db, input, outcomeKind === "prediction" ? "frozen" : "no_call"),
    sealedPredictionStatement(db, input, outcomeKind, payloadJson),
    lockAuditStatement(db, input, outcomeKind === "prediction" ? "locked_prediction" : "locked_no_call"),
  ], { returnResults: true });
  const sealedChanges = Number(results[2]?.meta?.changes ?? 0);
  if (sealedChanges !== 1) {
    throw new Error(`Expected to seal one DDR public ${outcomeKind}; inserted ${sealedChanges}`);
  }

  const [prediction] = await loadSealedPublicPredictions(db, { incidentKeys: [input.incidentKey] });
  if (!prediction) throw new Error(`Sealed DDR public ${outcomeKind} could not be reloaded`);
  return prediction;
}

export function sealPublicPrediction(
  db: D1Database,
  input: DdrPublicAssessmentSealInput,
): Promise<DdrSealedPublicPrediction> {
  return sealPublicOutcome(db, input, "prediction");
}

export function sealPublicNoCall(
  db: D1Database,
  input: Omit<
    DdrPublicAssessmentSealInput,
    | "resolutionTier"
    | "durationSuppressed"
    | "durationSuppressedReason"
    | "medianRemainingSec"
    | "iqrLowRemainingSec"
    | "iqrHighRemainingSec"
    | "stratum"
    | "horizons"
    | "factors"
  > & { resolutionTier?: "insufficient_signal" },
): Promise<DdrSealedPublicPrediction> {
  return sealPublicOutcome(
    db,
    {
      ...input,
      resolutionTier: "insufficient_signal",
      durationSuppressed: true,
      durationSuppressedReason: "insufficient_signal",
      medianRemainingSec: null,
      iqrLowRemainingSec: null,
      iqrHighRemainingSec: null,
      stratum: null,
      horizons: [],
      factors: [],
    },
    "no_call",
  );
}

/**
 * Shared 3-branch filter dispatch for chunked IN reads.
 * Each branch receives a clause-builder callback that turns the IN-clause SQL
 * into the WHERE/AND fragment appropriate for that function's query.
 */
function dispatchFilteredChunkedRead<T>(
  filters: LoadSealedPublicPredictionsFilters,
  clauseBuilders: {
    byPredictionIds: (inClauseSql: string) => string;
    byIncidentKeys: (inClauseSql: string) => string;
    byEventIds: (inClauseSql: string) => string;
  },
  readRows: (filterSql: string, binds: unknown[]) => Promise<T[]>,
): Promise<T[]> {
  if (filters.publicPredictionIds) {
    if (filters.publicPredictionIds.length === 0) return Promise.resolve([]);
    return runChunkedInRead(
      normalizeIdSet(filters.publicPredictionIds),
      clauseBuilders.byPredictionIds,
      readRows,
    );
  }
  if (filters.incidentKeys) {
    if (filters.incidentKeys.length === 0) return Promise.resolve([]);
    return runChunkedInRead(
      [...new Set(filters.incidentKeys)],
      clauseBuilders.byIncidentKeys,
      readRows,
    );
  }
  if (filters.eventIds) {
    if (filters.eventIds.length === 0) return Promise.resolve([]);
    return runChunkedInRead(
      normalizeIdSet(filters.eventIds),
      clauseBuilders.byEventIds,
      readRows,
    );
  }
  return readRows("", []);
}

export async function loadSealedPublicPredictions(
  db: D1Database,
  filters: LoadSealedPublicPredictionsFilters = {},
): Promise<DdrSealedPublicPrediction[]> {
  const readRows = async (whereSql: string, binds: unknown[]) => {
    const policySql = filters.predictionPolicyVersion
      ? `${whereSql ? " AND" : "WHERE"} prediction_policy_version = ?`
      : "";
    const policyBinds = filters.predictionPolicyVersion ? [filters.predictionPolicyVersion] : [];
    const result = await db
      .prepare(
        `SELECT id, incident_key, event_id, assessment_id, outcome_kind, prediction_policy_version,
                prediction_methodology_version, prediction_methodology_version_label, resolution_rubric_version,
                duration_model_version, incident_grouping_version, support_rules_version, policy_delay_sec,
                eligible_at, locked_at, event_age_at_lock_sec, lock_timing, lock_trigger, forecast_readiness_score,
                forecast_readiness_version, readiness_threshold, backstop_at, backstop_delay_sec,
                sealed_payload_json, row_hash, created_at
         FROM depeg_resolver_public_predictions
         ${whereSql} ${policySql}
         ORDER BY locked_at DESC, id DESC`,
      )
      .bind(...binds, ...policyBinds)
      .all<SealedPublicPredictionRow>();
    return (result.results ?? []).map(mapSealedPublicPrediction);
  };

  return dispatchFilteredChunkedRead(
    filters,
    {
      byPredictionIds: (inClauseSql) => `WHERE id IN (${inClauseSql})`,
      byIncidentKeys: (inClauseSql) => `WHERE incident_key IN (${inClauseSql})`,
      byEventIds: (inClauseSql) => `WHERE event_id IN (${inClauseSql})`,
    },
    readRows,
  );
}

async function loadCompressedPublicationRow(
  db: D1Database,
  snapshotToken: string,
): Promise<CompressedPublicationManifestRow | null> {
  return db
    .prepare(
      `SELECT *
       FROM depeg_resolver_publication_snapshots_v2
       WHERE snapshot_token = ?`,
    )
    .bind(snapshotToken)
    .first<CompressedPublicationManifestRow>();
}

/**
 * Rebuilds a publication that stored no payload of its own from the payload it
 * references plus its recorded clock, and refuses the row unless the rebuilt
 * payload hashes to the hash that publication was published under.
 */
async function mapReferencedPublicationManifest(
  db: D1Database,
  row: PublicationSnapshotRefRow,
): Promise<DdrPublicationManifest> {
  const source = await loadCompressedPublicationRow(db, row.payload_snapshot_token);
  if (!source) {
    throw new Error(
      `Publication manifest ${row.snapshot_token} references missing payload ${row.payload_snapshot_token}`,
    );
  }
  const sourceManifest = await mapCompressedPublicationManifest(source);
  const { content } = splitPublicationPayloadClock(parseRequiredJsonObject(sourceManifest.basePayloadJson, "basePayloadJson"));
  const payload = applyPublicationPayloadClock(content, parsePublicationPayloadClock(row.base_payload_clock_json));
  if (stableJsonHashV1(DDR_HASH_DOMAINS.publicationManifest, payload) !== row.base_payload_hash) {
    throw new Error(`Publication manifest ${row.snapshot_token} payload reconstruction does not match its published hash`);
  }
  return mapPublicationManifest({ ...row, base_payload_json: stableJsonStringifyV1(payload) });
}

async function loadPublicationManifestByToken(
  db: D1Database,
  snapshotToken: string,
): Promise<DdrPublicationManifest | null> {
  const compressed = await loadCompressedPublicationRow(db, snapshotToken);
  if (compressed) return mapCompressedPublicationManifest(compressed);

  const reference = await db
    .prepare(
      `SELECT *
       FROM depeg_resolver_publication_snapshot_refs
       WHERE snapshot_token = ?`,
    )
    .bind(snapshotToken)
    .first<PublicationSnapshotRefRow>();
  if (reference) return mapReferencedPublicationManifest(db, reference);

  const row = await db
    .prepare(
      `SELECT s.*, f.finalized_at, f.validator_version
       FROM depeg_resolver_publication_snapshots s
       JOIN depeg_resolver_publication_snapshot_finalizations f
         ON f.snapshot_token = s.snapshot_token
       WHERE s.snapshot_token = ?`,
    )
    .bind(snapshotToken)
    .first<PublicationManifestRow>();
  return row ? mapPublicationManifest(row) : null;
}

interface PublicationRowValues {
  snapshotToken: string;
  snapshotGeneration: number;
  publishedAt: number;
  basePayloadHash: string;
  basePayloadContentHash: string;
  publicPredictionIdsHash: string;
  publicPredictionIdsJson: string;
  publicPredictionRowHashesJson: string;
  baseRowCount: number;
  publicPredictionCount: number;
  createdAt: number;
  validatorVersion: string;
}

const NEXT_PUBLICATION_SEQUENCE_SQL =
  `(SELECT COALESCE(MAX(snapshot_sequence), 0) + 1
      FROM (
        SELECT snapshot_sequence FROM depeg_resolver_publication_snapshots WHERE snapshot_kind = 'ddr_public'
        UNION ALL
        SELECT snapshot_sequence FROM depeg_resolver_publication_snapshots_v2 WHERE snapshot_kind = 'ddr_public'
        UNION ALL
        SELECT snapshot_sequence FROM depeg_resolver_publication_snapshot_refs WHERE snapshot_kind = 'ddr_public'
      ))`;

/**
 * The newest stored payload, when its content identity is the one being
 * published. A quarter-hour run whose content is unchanged cites it instead of
 * compressing and storing the same bytes again.
 */
async function loadReusablePayloadToken(db: D1Database, basePayloadContentHash: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT s.snapshot_token, s.base_payload_content_hash
       FROM depeg_resolver_publication_snapshots_v2 s
       WHERE s.snapshot_kind = 'ddr_public'
         AND NOT EXISTS (
           SELECT 1
           FROM depeg_resolver_publication_snapshot_errata e
           WHERE e.snapshot_token = s.snapshot_token
         )
       ORDER BY s.snapshot_sequence DESC
       LIMIT 1`,
    )
    .first<{ snapshot_token: string; base_payload_content_hash: string | null }>();
  return row && row.base_payload_content_hash === basePayloadContentHash ? row.snapshot_token : null;
}

async function compressedPublicationStatement(
  db: D1Database,
  values: PublicationRowValues,
  basePayloadJson: string,
): Promise<D1PreparedStatement> {
  const compressedPayload = await gzipCanonicalJson(basePayloadJson, {
    label: "DDR public publication manifest",
    maximumCompressedBytes: DDR_PUBLICATION_MAX_COMPRESSED_BYTES,
    maximumUncompressedBytes: DDR_PUBLICATION_MAX_UNCOMPRESSED_BYTES,
  });
  return db
    .prepare(
      `INSERT INTO depeg_resolver_publication_snapshots_v2
       (snapshot_token, snapshot_kind, snapshot_sequence, snapshot_generation, published_at,
        base_payload_hash, base_payload_content_hash, public_prediction_ids_hash,
        public_prediction_ids_json, public_prediction_row_hashes_json, base_payload_gzip,
        base_payload_bytes, compressed_payload_bytes, base_row_count, public_prediction_count,
        created_at, finalized_at, validator_version)
       VALUES (?, 'ddr_public', ${NEXT_PUBLICATION_SEQUENCE_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      values.snapshotToken,
      values.snapshotGeneration,
      values.publishedAt,
      values.basePayloadHash,
      values.basePayloadContentHash,
      values.publicPredictionIdsHash,
      values.publicPredictionIdsJson,
      values.publicPredictionRowHashesJson,
      compressedPayload.compressed,
      compressedPayload.uncompressedBytes,
      compressedPayload.compressed.byteLength,
      values.baseRowCount,
      values.publicPredictionCount,
      values.createdAt,
      values.publishedAt,
      values.validatorVersion,
    );
}

function referencePublicationStatement(
  db: D1Database,
  values: PublicationRowValues,
  reference: { payloadSnapshotToken: string; clock: DdrPublicationPayloadClock },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO depeg_resolver_publication_snapshot_refs
       (snapshot_token, snapshot_kind, snapshot_sequence, snapshot_generation, published_at,
        base_payload_hash, base_payload_content_hash, payload_snapshot_token, base_payload_clock_json,
        public_prediction_ids_hash, public_prediction_ids_json, public_prediction_row_hashes_json,
        base_row_count, public_prediction_count, created_at, finalized_at, validator_version)
       VALUES (?, 'ddr_public', ${NEXT_PUBLICATION_SEQUENCE_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      values.snapshotToken,
      values.snapshotGeneration,
      values.publishedAt,
      values.basePayloadHash,
      values.basePayloadContentHash,
      reference.payloadSnapshotToken,
      JSON.stringify(reference.clock),
      values.publicPredictionIdsHash,
      values.publicPredictionIdsJson,
      values.publicPredictionRowHashesJson,
      values.baseRowCount,
      values.publicPredictionCount,
      values.createdAt,
      values.publishedAt,
      values.validatorVersion,
    );
}

function firstPublicationsStatement(
  db: D1Database,
  snapshotToken: string,
  publicPredictionIdsJson: string,
  snapshotTable: "depeg_resolver_publication_snapshots_v2" | "depeg_resolver_publication_snapshot_refs",
): D1PreparedStatement {
  return db
    // SAFETY: snapshotTable is a closed two-member string-literal union enforced by the compiler; no caller-supplied text reaches the SQL.
    .prepare(
      `INSERT OR IGNORE INTO depeg_resolver_first_publications_v2
       (public_prediction_id, incident_key, snapshot_token, snapshot_sequence,
        snapshot_generation, published_at, finalized_at)
       SELECT p.id, p.incident_key, ?, s.snapshot_sequence,
              s.snapshot_generation, s.published_at, s.finalized_at
       FROM json_each(?) ids
       JOIN depeg_resolver_public_predictions p
         ON p.id = CAST(ids.value AS INTEGER)
       JOIN ${snapshotTable} s
         ON s.snapshot_token = ?
       WHERE NOT EXISTS (
         SELECT 1
         FROM depeg_resolver_publication_snapshot_rows existing
         WHERE existing.public_prediction_id = p.id
           AND existing.first_published = 1
       )
       ORDER BY p.id`,
    )
    .bind(snapshotToken, publicPredictionIdsJson, snapshotToken);
}

export async function writePublicationManifest(
  db: D1Database,
  input: WritePublicationManifestInput,
): Promise<DdrPublicationManifest> {
  assertPositiveInteger(input.snapshotGeneration, "snapshotGeneration");
  assertPositiveInteger(input.publishedAt, "publishedAt");
  const validatorVersion = input.validatorVersion ?? "ddr-publication-store-v2";
  assertNonEmpty(validatorVersion, "validatorVersion");

  const payload = basePayloadObject(input.basePayload);
  const payloadRows = payload.rows;
  if (!Array.isArray(payloadRows)) throw new Error("basePayload.rows must be an array");

  const ids = normalizeIdSet(input.publicPredictionIds ?? publicPredictionIdsFromPayload(payload));
  const rowHashes = normalizeRowHashes(input.publicPredictionRowHashes ?? rowHashesFromPayload(payload));
  assertMatchingIdAndHashSets(ids, rowHashes);

  const sealedRows = ids.length > 0 ? await loadSealedPublicPredictions(db, { publicPredictionIds: ids }) : [];
  const sealedById = new Map(sealedRows.map((row) => [row.id, row]));
  const payloadRowById = new Map<number, unknown>();
  for (const row of payloadRows) {
    const id = publicPredictionIdFromPayloadRow(row);
    if (id == null) continue;
    if (payloadRowById.has(id)) throw new Error(`basePayload contains duplicate public prediction row ${id}`);
    payloadRowById.set(id, row);
  }
  for (const id of ids) {
    const sealed = sealedById.get(id);
    if (!sealed) throw new Error(`Cannot publish missing sealed public prediction ${id}`);
    if (sealed.rowHash !== rowHashes[String(id)]) {
      throw new Error(`Public prediction ${id} row hash does not match sealed row hash`);
    }
    const payloadRow = payloadRowById.get(id);
    if (!payloadRow) throw new Error(`basePayload is missing public prediction row ${id}`);
    const payloadRowHash = publicPredictionRowHashFromPayloadRow(payloadRow);
    if (payloadRowHash !== sealed.rowHash) {
      throw new Error(`basePayload row ${id} does not carry the sealed row hash`);
    }
    const recomputedRowHash = computeDdrPublicRowHash(payloadRow);
    if (recomputedRowHash !== sealed.rowHash) {
      throw new Error(`basePayload row ${id} canonical hash does not match sealed row hash`);
    }
  }

  if (ids.length !== payloadRowById.size) throw new Error("basePayload contains undeclared public prediction rows");

  const basePayloadJson = stableJsonStringifyV1(payload);
  const basePayloadHash = stableJsonHashV1(DDR_HASH_DOMAINS.publicationManifest, payload);
  const publicPredictionIdsHash = stableJsonHashV1(DDR_HASH_DOMAINS.publicPredictionIds, ids);
  if (input.basePayloadHash && input.basePayloadHash !== basePayloadHash) {
    throw new Error("basePayloadHash does not match canonical publication payload hash");
  }
  if (input.publicPredictionIdsHash && input.publicPredictionIdsHash !== publicPredictionIdsHash) {
    throw new Error("publicPredictionIdsHash does not match canonical public prediction id hash");
  }

  const publicPredictionIdsJson = JSON.stringify(ids);
  const publicPredictionRowHashesJson = JSON.stringify(rowHashes);
  const snapshotToken =
    input.snapshotToken ??
    `ddrpub:${input.publishedAt}:${basePayloadHash.slice(0, 16)}:${publicPredictionIdsHash.slice(0, 8)}`;
  const createdAt = input.createdAt ?? input.publishedAt;
  const { content, clock } = splitPublicationPayloadClock(payload);
  const basePayloadContentHash = stableJsonHashV1(DDR_HASH_DOMAINS.publicationManifest, content);
  const reusablePayloadToken = await loadReusablePayloadToken(db, basePayloadContentHash);
  const values: PublicationRowValues = {
    snapshotToken,
    snapshotGeneration: input.snapshotGeneration,
    publishedAt: input.publishedAt,
    basePayloadHash,
    basePayloadContentHash,
    publicPredictionIdsHash,
    publicPredictionIdsJson,
    publicPredictionRowHashesJson,
    baseRowCount: payloadRows.length,
    publicPredictionCount: ids.length,
    createdAt,
    validatorVersion,
  };

  await executeAtomicBatch(db, [
    reusablePayloadToken
      ? referencePublicationStatement(db, values, { payloadSnapshotToken: reusablePayloadToken, clock })
      : await compressedPublicationStatement(db, values, basePayloadJson),
    firstPublicationsStatement(
      db,
      snapshotToken,
      publicPredictionIdsJson,
      reusablePayloadToken ? "depeg_resolver_publication_snapshot_refs" : "depeg_resolver_publication_snapshots_v2",
    ),
  ]);

  const manifest = await loadPublicationManifestByToken(db, snapshotToken);
  if (!manifest) throw new Error(`Publication manifest ${snapshotToken} was not finalized`);
  return manifest;
}

export async function loadLatestPublicationManifest(db: D1Database): Promise<DdrPublicationManifest | null> {
  const [legacyRow, compressedRow, referenceRow] = await Promise.all([
    db
      .prepare(
        `SELECT s.*, f.finalized_at, f.validator_version
         FROM depeg_resolver_publication_snapshots s
         JOIN depeg_resolver_publication_snapshot_finalizations f
           ON f.snapshot_token = s.snapshot_token
         WHERE s.snapshot_kind = 'ddr_public'
           AND NOT EXISTS (
             SELECT 1
             FROM depeg_resolver_publication_snapshot_errata e
             WHERE e.snapshot_token = s.snapshot_token
           )
         ORDER BY s.snapshot_sequence DESC
         LIMIT 1`,
      )
      .first<PublicationManifestRow>(),
    db
      .prepare(
        `SELECT *
         FROM depeg_resolver_publication_snapshots_v2 s
         WHERE s.snapshot_kind = 'ddr_public'
           AND NOT EXISTS (
             SELECT 1
             FROM depeg_resolver_publication_snapshot_errata e
             WHERE e.snapshot_token = s.snapshot_token
           )
         ORDER BY s.published_at DESC, s.snapshot_sequence DESC
         LIMIT 1`,
      )
      .first<CompressedPublicationManifestRow>(),
    db
      .prepare(
        `SELECT *
         FROM depeg_resolver_publication_snapshot_refs s
         WHERE s.snapshot_kind = 'ddr_public'
           AND NOT EXISTS (
             SELECT 1
             FROM depeg_resolver_publication_snapshot_errata e
             WHERE e.snapshot_token = s.snapshot_token
           )
           AND NOT EXISTS (
             SELECT 1
             FROM depeg_resolver_publication_snapshot_errata payload_errata
             WHERE payload_errata.snapshot_token = s.payload_snapshot_token
           )
         ORDER BY s.published_at DESC, s.snapshot_sequence DESC
         LIMIT 1`,
      )
      .first<PublicationSnapshotRefRow>(),
  ]);
  const candidates: Array<{
    publishedAt: number;
    sequence: number;
    load: () => DdrPublicationManifest | Promise<DdrPublicationManifest>;
  }> = [];
  function register<Row extends { published_at: number; snapshot_sequence: number }>(
    row: Row | null,
    decode: (row: Row) => DdrPublicationManifest | Promise<DdrPublicationManifest>,
  ) {
    if (row) candidates.push({ publishedAt: row.published_at, sequence: row.snapshot_sequence, load: () => decode(row) });
  }
  register(legacyRow, mapPublicationManifest);
  register(compressedRow, mapCompressedPublicationManifest);
  register(referenceRow, (row) => mapReferencedPublicationManifest(db, row));
  let latest: (typeof candidates)[number] | null = null;
  for (const candidate of candidates) {
    if (
      latest == null ||
      candidate.publishedAt > latest.publishedAt ||
      (candidate.publishedAt === latest.publishedAt && candidate.sequence > latest.sequence)
    ) {
      latest = candidate;
    }
  }
  return latest ? latest.load() : null;
}

export async function loadFirstPublicationMembership(
  db: D1Database,
  filters: LoadSealedPublicPredictionsFilters = {},
): Promise<DdrFirstPublicationMembership[]> {
  const readRows = async (filterSql: string, binds: unknown[]) => {
    const result = await db
      .prepare(
        `WITH first_publications AS (
           SELECT r.public_prediction_id, r.incident_key, r.snapshot_token,
                  s.snapshot_sequence, s.snapshot_generation, s.published_at,
                  f.finalized_at
             FROM depeg_resolver_publication_snapshot_rows r
             JOIN depeg_resolver_publication_snapshots s ON s.snapshot_token = r.snapshot_token
             JOIN depeg_resolver_publication_snapshot_finalizations f ON f.snapshot_token = r.snapshot_token
            WHERE r.first_published = 1
           UNION
           SELECT public_prediction_id, incident_key, snapshot_token,
                  snapshot_sequence, snapshot_generation, published_at, finalized_at
             FROM depeg_resolver_first_publications_v2
         )
         SELECT r.*
         FROM first_publications r
         JOIN depeg_resolver_public_predictions p ON p.id = r.public_prediction_id
         WHERE 1 = 1
         ${filterSql}
         ${filters.predictionPolicyVersion ? "AND p.prediction_policy_version = ?" : ""}
         ORDER BY r.published_at ASC, r.snapshot_sequence ASC, r.public_prediction_id ASC`,
      )
      .bind(...binds, ...(filters.predictionPolicyVersion ? [filters.predictionPolicyVersion] : []))
      .all<FirstPublicationMembershipRow>();
    // Temporary chronology-import bridge: SQL UNION coalesces only identical
    // immutable tuples. A different tuple for the same prediction is corruption,
    // not a choice of format or a later publication to prefer.
    const seen = new Set<number>();
    for (const row of result.results ?? []) {
      if (seen.has(row.public_prediction_id)) {
        throw new Error(`Conflicting DDR first-publication chronology for prediction ${row.public_prediction_id}`);
      }
      seen.add(row.public_prediction_id);
    }
    return (result.results ?? []).map((row) => ({
      publicPredictionId: row.public_prediction_id,
      incidentKey: row.incident_key,
      snapshotToken: row.snapshot_token,
      snapshotSequence: row.snapshot_sequence,
      snapshotGeneration: row.snapshot_generation,
      publishedAt: row.published_at,
      finalizedAt: row.finalized_at,
    }));
  };

  return dispatchFilteredChunkedRead(
    filters,
    {
      byPredictionIds: (inClauseSql) => `AND r.public_prediction_id IN (${inClauseSql})`,
      byIncidentKeys: (inClauseSql) => `AND r.incident_key IN (${inClauseSql})`,
      byEventIds: (inClauseSql) => `AND p.event_id IN (${inClauseSql})`,
    },
    readRows,
  );
}

interface SealedIncidentFingerprintRow {
  outcome_kind: "prediction" | "no_call";
  lock_time_peak_deviation_bps: unknown;
}

export async function loadSealedIncidentFingerprint(
  db: D1Database,
  incidentKey: string,
): Promise<SealedIncidentFingerprintRow | null> {
  return await db
    .prepare(
      `SELECT outcome_kind,
              CASE
                WHEN typeof(sealed_payload_json) = 'text'
                 AND json_valid(sealed_payload_json)
                 AND json_type(sealed_payload_json, '$.frozen.sourceRow.peakDeviationBps') IN ('integer', 'real')
                THEN json_extract(
                  sealed_payload_json,
                  '$.frozen.sourceRow.peakDeviationBps'
                )
              END AS lock_time_peak_deviation_bps
       FROM depeg_resolver_public_predictions
       WHERE incident_key = ?
       LIMIT 1`,
    )
    .bind(incidentKey)
    .first<SealedIncidentFingerprintRow>();
}

export async function loadUnfinishedPublicationLocks(
  db: D1Database,
  accountingStartAt: number,
  limit: number,
): Promise<(Omit<RecordLockDeferralInput, "runAt"> & { publicPredictionId: number; publishedAt: number })[]> {
  const result = await db.prepare(
    `SELECT ls.incident_key AS incidentKey, ls.event_id AS eventId,
            ls.prediction_policy_version AS predictionPolicyVersion, ls.eligible_at AS eligibleAt,
            ls.lock_trigger AS lockTrigger, ls.forecast_readiness_score AS forecastReadinessScore,
            ls.forecast_readiness_version AS forecastReadinessVersion, ls.readiness_threshold AS readinessThreshold,
            ls.backstop_at AS backstopAt, ls.backstop_delay_sec AS backstopDelaySec,
            p.id AS publicPredictionId, publication.published_at AS publishedAt
     FROM depeg_resolver_prediction_lock_state ls
     JOIN depeg_resolver_public_predictions p ON p.incident_key = ls.incident_key AND p.event_id = ls.event_id
     JOIN (
       SELECT public_prediction_id, incident_key, published_at FROM depeg_resolver_first_publications_v2
       UNION
       SELECT r.public_prediction_id, r.incident_key, s.published_at
       FROM depeg_resolver_publication_snapshot_rows r
       JOIN depeg_resolver_publication_snapshots s ON s.snapshot_token = r.snapshot_token
       JOIN depeg_resolver_publication_snapshot_finalizations f ON f.snapshot_token = r.snapshot_token
       WHERE r.first_published = 1
     ) publication ON publication.public_prediction_id = p.id AND publication.incident_key = ls.incident_key
     WHERE ls.last_state IN ('frozen', 'no_call', 'publication_retry_pending') AND publication.published_at >= ?
     ORDER BY publication.published_at ASC, p.id ASC LIMIT ?`,
  ).bind(accountingStartAt, limit)
    .all<Omit<RecordLockDeferralInput, "runAt"> & { publicPredictionId: number; publishedAt: number }>();
  return result.results ?? [];
}
