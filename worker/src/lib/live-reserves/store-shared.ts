import type { ScheduledCheckpointIdentity } from "../scheduled-checkpoint-primitives";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { WORKER_ACTIVE_STABLECOINS, hasWorkerLiveReserves, type WorkerLiveReserveStablecoinMeta } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { ReserveSlice } from "@shared/types/reserves";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveSnapshotProvenance as SharedSnapshotProvenance } from "@shared/types/safety-score-v9-reserve-scope";
import type {
  LiveReserveEvidenceClass,
  LiveReserveSnapshotMetadata,
  LiveReserveSourceModel,
  LiveReserveWarning,
  ReserveSyncStatus,
} from "@shared/types/live-reserves";
import type { LiveReserveAdmissionResult } from "./store-snapshot-state";
export type { ReserveCompositionOverview } from "@shared/types/live-reserves";

/** History beyond the current attempt closure is operator forensics; the prune never deletes referenced-attempt or frozen-coin rows. */
export const LIVE_RESERVE_HISTORY_RETENTION_SEC = 30 * DAY_SECONDS;
export const PERSISTENTLY_STALE_INDEPENDENT_THRESHOLD_SEC = 14 * DAY_SECONDS;
export const SCORING_LIVE_RESERVE_EVIDENCE_CLASSES: LiveReserveEvidenceClass[] = ["independent"];
const RESERVE_COMPOSITION_COLUMN_NAMES = [
  "stablecoin_id",
  "slices",
  "fetched_at",
  "source",
  "attempt_id",
  "metadata",
  "warning_count",
  "warnings",
  "adapter_source_model",
  "adapter_evidence_class",
  "config_fingerprint",
] as const;

export const RESERVE_COMPOSITION_INSERT_COLUMNS = RESERVE_COMPOSITION_COLUMN_NAMES.map(
  (column) => `         ${column}`,
).join(",\n");
export const RESERVE_COMPOSITION_SELECT_COLUMNS = RESERVE_COMPOSITION_COLUMN_NAMES.join(", ");
export const RESERVE_COMPOSITION_CONFLICT_ASSIGNMENTS = RESERVE_COMPOSITION_COLUMN_NAMES.filter(
  (column) => column !== "stablecoin_id",
)
  .map((column) => `         ${column} = excluded.${column}`)
  .join(",\n");

export interface ReserveCompositionRow {
  stablecoin_id: string;
  slices: string;
  fetched_at: number;
  source: string;
  attempt_id?: string | null;
  metadata?: string | null;
  warning_count?: number | null;
  warnings?: string | null;
  adapter_source_model?: string | null;
  adapter_evidence_class?: string | null;
  config_fingerprint?: string | null;
}

export interface ReserveSyncStateRow {
  stablecoin_id: string;
  adapter_key: string;
  breaker_key: string;
  last_attempted_at: number | null;
  last_success_at: number | null;
  last_status: ReserveSyncStatus;
  warning_count: number;
  warnings: string | null;
  last_error: string | null;
  metadata: string;
  last_attempt_id?: string | null;
  pending_attempt_id?: string | null;
  last_success_attempt_id?: string | null;
  config_fingerprint?: string | null;
}

export interface SnapshotIntegrityIssue {
  code:
    "invalid-json" | "invalid-payload" | "empty-slices" | "invalid-slice" | "invalid-sum" | "unknown-adapter-source" | "invalid-warnings";
  message: string;
}

export interface ReserveCompositionRecord {
  stablecoinId: string;
  slices: ReserveSlice[];
  fetchedAt: number;
  source: string;
  attemptId?: string | null;
  metadata: LiveReserveSnapshotMetadata;
  warningCount: number;
  warnings: LiveReserveWarning[];
  adapterSourceModel: LiveReserveSourceModel;
  adapterEvidenceClass: LiveReserveEvidenceClass;
  configFingerprint?: string | null;
}

export interface ReserveSyncStateRecord {
  stablecoinId: string;
  adapterKey: string;
  breakerKey: string;
  lastAttemptedAt: number | null;
  lastSuccessAt: number | null;
  lastStatus: ReserveSyncStatus;
  warningCount: number;
  warnings: LiveReserveWarning[];
  warningIntegrityIssue?: SnapshotIntegrityIssue | null;
  lastError: string | null;
  metadata: LiveReserveSnapshotMetadata;
  lastAttemptId?: string | null;
  pendingAttemptId?: string | null;
  lastSuccessAttemptId?: string | null;
  configFingerprint?: string | null;
}

export interface ReserveSyncAttemptHistoryRecord {
  stablecoinId: string;
  attemptedAt: number;
  adapterKey: string;
  breakerKey: string;
  status: ReserveSyncStatus;
  warningCount: number;
  warnings: LiveReserveWarning[];
  lastError: string | null;
  metadata: LiveReserveSnapshotMetadata;
  attemptId?: string | null;
}

export interface ReserveSyncAttemptStartRecord {
  stablecoinId: string;
  adapterKey: string;
  breakerKey: string;
  attemptedAt: number;
  attemptId: string;
  configFingerprint?: string | null;
  deadlineMs?: number;
  checkpoint?: ScheduledCheckpointIdentity;
  /** Scheduled begin batches the exact frontier CAS before exposing pending state. */
  checkpointProgress?: { itemsDone: number; itemsTotal: number; recoveryLeaseUntil?: number };
}

export interface LiveReserveHistoryPruneResult {
  cutoff: number;
  compositionHistoryDeleted: number;
  attemptHistoryDeleted: number;
  truncated: boolean;
}

export interface AuthoritativeReserveSnapshot {
  stablecoinId: string;
  slices: ReserveSlice[];
  fetchedAt: number;
  source: string;
  metadata: LiveReserveSnapshotMetadata;
  warningCount: number;
  warnings: LiveReserveWarning[];
  sourceModel: LiveReserveSourceModel;
  evidenceClass: LiveReserveEvidenceClass;
}

export type LiveReserveSnapshotProvenance = SharedSnapshotProvenance;

export type LenderBookCandidate = Pick<LiveReserveSnapshotProvenance,
  "fetchedAt" | "lenderBookObservation" | "lenderBookLatestAttemptFailure">;

export interface LiveReserveScoringMap extends Map<string, ReserveSlice[]> {
  readonly provenanceById: ReadonlyMap<string, LiveReserveSnapshotProvenance>;
  /** Excluded from composition and its coverage count. Capture checks the book at its fixed clock. */
  readonly lenderBookCandidatesById: ReadonlyMap<string, LenderBookCandidate>;
}

export interface ReserveSnapshotMetadataRecord {
  stablecoinId: string;
  fetchedAt: number;
  source: string;
  metadata: LiveReserveSnapshotMetadata;
  warningCount: number;
  warnings: LiveReserveWarning[];
  sourceModel: LiveReserveSourceModel;
  evidenceClass: LiveReserveEvidenceClass;
  syncStatus: ReserveSyncStatus;
  redemptionReadFailed?: boolean;
  admission?: LiveReserveAdmissionResult;
}

export const RESERVE_SYNC_STATE_SELECT_COLUMNS = [
  "stablecoin_id",
  "adapter_key",
  "breaker_key",
  "last_attempted_at",
  "last_success_at",
  "last_status",
  "warning_count",
  "warnings",
  "last_error",
  "metadata",
  "last_attempt_id",
  "pending_attempt_id",
  "last_success_attempt_id",
  "config_fingerprint",
].join(", ");

export function getConfiguredLiveReserveCoins(): WorkerLiveReserveStablecoinMeta[] {
  return WORKER_ACTIVE_STABLECOINS.filter(hasWorkerLiveReserves);
}

const UNALLOWLISTABLE_DEGRADED_WARNING_CODES = new Set([
  "stale-source-data",
  "material-unknown-exposure",
]);

export const NEWER_UNREVIEWED_REPORT_WARNING_CODE = "newer-unreviewed-report";

/**
 * Degraded warnings excused for scoring by default while still degrading the
 * sync status. A newer unreviewed report leaves the pinned reviewed report's
 * evidence unchanged; its own source-age cap (`stale-source-data`) still applies.
 */
export const SCORING_NEUTRAL_DEGRADED_WARNING_CODES: ReadonlySet<string> = new Set([
  NEWER_UNREVIEWED_REPORT_WARNING_CODE,
]);

/** Fatal evidence is never excused by a coin's degraded-warning policy. */
export function hasFatalReserveWarnings(warnings: readonly LiveReserveWarning[]): boolean {
  return warnings.some((warning) => warning.effect === "fatal");
}

/**
 * Degrading warnings the coin's scoring allowlist does not excuse. A snapshot
 * carrying one is stored and displayed but never enters V9 scoring. Judged on
 * the snapshot's own warnings, not the sync row's latest status: a later
 * attempt that failed wrote no snapshot, so it says nothing about this one.
 */
export function selectScoringDegradedWarnings(
  warnings: readonly LiveReserveWarning[],
  config: StablecoinMeta["liveReservesConfig"] | null | undefined,
): LiveReserveWarning[] {
  const allowed = new Set(config?.scoring?.allowedDegradedWarningCodes ?? []);
  return warnings.filter((warning) => (
    warning.effect === "degraded"
    && !SCORING_NEUTRAL_DEGRADED_WARNING_CODES.has(warning.code)
    && (UNALLOWLISTABLE_DEGRADED_WARNING_CODES.has(warning.code) || !allowed.has(warning.code))
  ));
}

export function createReserveSyncAttemptId(stablecoinId: string): string {
  return `${stablecoinId}:${crypto.randomUUID()}`;
}
