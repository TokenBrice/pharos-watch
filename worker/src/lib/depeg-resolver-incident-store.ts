import {
  DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1,
} from "@shared/lib/depeg-operational-config";
import { loadSealedIncidentFingerprint } from "./depeg-resolver-publication-store";
import { toErrorMessage } from "@shared/lib/error-utils";
import { DDR_INELIGIBLE_AUDIT_VERDICTS } from "@shared/types/depeg-audit";
import { getPegTaxonomyByCurrency } from "@shared/lib/peg-taxonomy";
import { auditVerdictNotInSql } from "./depeg-audit";
import { DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import { DDR_V2_EFFECTIVE_AT } from "@shared/lib/methodology-versions/windows.generated";
import { stableJsonStringifyV1 } from "@shared/lib/depeg-resolver/hash";
import { executeAtomicBatch, runChunkedInRead } from "./db";
import {
  authorizeEventRepair,
  consumeEventRepairAuthorization,
  prepareRepairAuthorization,
  prepareRepairAuthorizationConsumption,
  repairAuthorizationIdentityBinds,
  repairAuthorizationConsumedPredicate,
  repairAuthorizationIdSubquery,
  type RepairAuthorizationIdentity,
} from "./depeg-resolver-repair-store";
import {
  assertHash,
  assertNonEmpty,
  assertPositiveInteger,
} from "./depeg-resolver-store-validators";
import type { DdrLockState } from "./depeg-resolver-lock-opportunity-store";
import type { DdrLockTrigger } from "@shared/types/depeg-resolver";
import { sha256Hex } from "./hash";

export { recordLockDeferral, recordLockOpportunity } from "./depeg-resolver-lock-opportunity-store";
export type { DdrLockHealthStatus, DdrLockState } from "./depeg-resolver-lock-opportunity-store";

export type DdrIncidentDirection = "above" | "below";
export type DdrIncidentRelation = "observed" | "superseded" | "merged" | "split_from" | "repair_replacement";
type DdrStoredIncidentState = "active" | "merged" | "superseded" | "split_source";
export type DdrIncidentState = DdrStoredIncidentState | "closed_pre_lock";
export type DdrPolicyUniverseReason =
  | "post_effective_public_tracked"
  | "rollout_active_public_tracked"
  | "psi_shadow_excluded"
  | "not_public_tracked";
// Unix ts for 2100-01-01T00:00:00Z; far-future sentinel = effectively non-expiring.
const REPAIR_AUTHORIZATION_LONG_EXPIRY_AT = 4_102_444_800;
export {
  DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1,
};
export const DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1 = 20 * 60;
export const DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1 = 30;
export const DDR_FLAP_TOLERANT_MAX_INCIDENT_SPAN_SEC_V1 = 21 * 24 * 3600;
const AUTOMATED_SEALED_TAIL_REPAIR_CREATED_BY = "ddr-worker:auto-sealed-tail";
const AUTOMATED_SEALED_TAIL_LINK_NOTE = "sealed incident live tail linked through automated repair authorization";
const AUTOMATED_SEALED_TAIL_CURRENT_REASON = "sealed incident live tail adopted as current source event";
const AUTOMATED_REGIME_SPLIT_CREATED_BY = "ddr-worker:auto-regime-split";
const DDR_INCIDENT_MEMBERSHIP_LOCK_PROJECTION = `
                m.incident_key AS membership_incident_key,
                m.stablecoin_id AS membership_stablecoin_id,
                m.prediction_policy_version,
                m.public_tracked_at_first_seen,
                m.psi_shadow_at_first_seen,
                m.rollout_active_at_enablement,
                m.policy_universe_included,
                m.policy_universe_reason,
                m.registry_snapshot_json,
                m.created_at AS membership_created_at,
                ls.eligible_at AS lock_eligible_at,
                ls.deferral_count,
                ls.last_deferral_reason,
                ls.last_state,
                ls.lock_trigger,
                ls.forecast_readiness_score,
                ls.forecast_readiness_version,
                ls.readiness_threshold,
                ls.backstop_at,
                ls.backstop_delay_sec`;
const DDR_INCIDENT_MEMBERSHIP_LOCK_JOINS = `
         LEFT JOIN depeg_resolver_incident_policy_membership m ON m.incident_key = i.incident_key
         LEFT JOIN depeg_resolver_prediction_lock_state ls ON ls.incident_key = i.incident_key`;
// The nearby-incident ORDER BY tie-break must rank exactly the rows its WHERE
// arm admits, so both spell the recovered-current window through this fragment.
const DDR_INCIDENT_RECOVERED_CURRENT_IN_WINDOW = `current_event.ended_at IS NOT NULL
             AND ? >= current_event.ended_at
             AND ? - current_event.ended_at <= ?`;

export interface DdrCanonicalIncidentEventInput {
  eventId: number;
  stablecoinId: string;
  pegCurrency: string;
  direction: DdrIncidentDirection;
  startedAt: number;
  peakDeviationBps: number;
  endedAt?: number | null;
  source?: string | null;
  sourceFingerprint?: string | null;
  publicTrackedAtFirstSeen?: boolean;
  psiOffCatalogAtFirstSeen?: boolean;
  registrySnapshot?: unknown;
}

export interface EnsureCanonicalIncidentsOptions {
  nowSec?: number;
  runAt?: number;
  runId?: string;
  predictionPolicyVersion: string;
  ddrV2EffectiveAt?: number;
  policyEffectiveAt?: number;
  policyDelaySec?: number;
  createdBy?: string;
  /**
   * Called when an event needs an explicit repair migration (ambiguous
   * overlap with a canonical incident, or an unlinked event whose key maps to
   * an existing incident). When provided, the event is quarantined — skipped
   * for this run — instead of failing the whole run; the repair requirement
   * itself is unchanged. Without the callback the historical throw remains.
   */
  onRepairRequired?: (eventId: number, reason: string) => void;
}

/** Raised when an event cannot be linked without an explicit repair migration. */
class DdrIncidentRepairRequiredError extends Error {
  readonly eventId: number;

  constructor(eventId: number, message: string) {
    super(message);
    this.name = "DdrIncidentRepairRequiredError";
    this.eventId = eventId;
  }
}

/** An unresolved source event has identity and eligibility before any durable lock or audit state. */
interface DdrIncidentIdentity {
  incidentKey: string;
  stablecoinId: string;
  pegCurrency: string;
  direction: DdrIncidentDirection;
  currentEventId: number;
  eventId: number;
  startedAt: number;
  eligibleAt: number;
  policyUniverseIncluded: boolean;
}

interface DdrIncidentStatus {
  incidentState: DdrIncidentState;
  closedPreLockAt: number | null;
  supersededByIncidentKey: string | null;
  rolloutActiveAtEnablement: boolean;
  confirmedAt: number | null;
  lockState: {
    eligibleAt: number;
    deferralCount: number;
    lastDeferralReason: string | null;
    lastState: DdrLockState;
    lockTrigger: DdrLockTrigger | null;
    forecastReadinessScore: number | null;
    forecastReadinessVersion: string | null;
    readinessThreshold: number | null;
    backstopAt: number | null;
    backstopDelaySec: number | null;
  } | null;
}

export type DdrResolverIncident = DdrIncidentIdentity & Partial<DdrIncidentStatus>;

export interface DdrCanonicalIncident extends DdrIncidentIdentity, DdrIncidentStatus {
  firstEventId: number;
  firstStartedAt: number;
  currentStartedAt: number;
  firstObservedPeakBucketBps: number;
  sourceFingerprint: string;
  createdAt: number;
  updatedAt: number;
  relation?: DdrIncidentRelation;
  policyMembership?: DdrIncidentPolicyMembership;
}

export interface DdrIncidentPolicyMembership {
  incidentKey: string;
  stablecoinId: string;
  predictionPolicyVersion: string;
  publicTrackedAtFirstSeen: boolean;
  psiOffCatalogAtFirstSeen: boolean;
  rolloutActiveAtEnablement: boolean;
  policyUniverseIncluded: boolean;
  policyUniverseReason: DdrPolicyUniverseReason;
  registrySnapshotJson: string;
  createdAt: number;
}

export interface LoadCanonicalIncidentsFilters {
  incidentKeys?: string[];
  eventIds?: number[];
  stablecoinIds?: string[];
  predictionPolicyVersion?: string;
  policyUniverseIncluded?: boolean;
  includeSuperseded?: boolean;
  policyDelaySec?: number;
  limit?: number;
}

interface IncidentRow {
  incident_key: string;
  stablecoin_id: string;
  peg_currency: string;
  direction: DdrIncidentDirection;
  first_event_id: number;
  current_event_id: number;
  first_started_at: number;
  current_started_at: number;
  first_observed_peak_bucket_bps: number;
  incident_state: DdrStoredIncidentState;
  closed_pre_lock_at?: number | null;
  current_event_ended_at?: number | null;
  incident_link_count?: number;
  superseded_by_incident_key: string | null;
  source_fingerprint: string;
  created_at: number;
  updated_at: number;
  event_id?: number;
  relation?: DdrIncidentRelation;
  membership_incident_key?: string | null;
  membership_stablecoin_id?: string | null;
  prediction_policy_version?: string | null;
  public_tracked_at_first_seen?: number | null;
  psi_shadow_at_first_seen?: number | null;
  rollout_active_at_enablement?: number | null;
  policy_universe_included?: number | null;
  policy_universe_reason?: DdrPolicyUniverseReason | null;
  registry_snapshot_json?: string | null;
  membership_created_at?: number | null;
  lock_eligible_at?: number | null;
  deferral_count?: number | null;
  last_deferral_reason?: string | null;
  last_state?: DdrLockState | null;
  lock_trigger?: DdrLockTrigger | null;
  forecast_readiness_score?: number | null;
  forecast_readiness_version?: string | null;
  readiness_threshold?: number | null;
  backstop_at?: number | null;
  backstop_delay_sec?: number | null;
}


interface RegimeEscalationSplit {
  splitFromIncidentKey: string;
}

function optionNowSec(options: EnsureCanonicalIncidentsOptions): number {
  const nowSec = options.nowSec ?? options.runAt;
  if (nowSec == null) throw new Error("nowSec or runAt is required");
  return nowSec;
}

function optionEffectiveAt(options: EnsureCanonicalIncidentsOptions): number {
  return options.ddrV2EffectiveAt ?? options.policyEffectiveAt ?? DDR_V2_EFFECTIVE_AT;
}

function optionPolicyDelaySec(options?: { policyDelaySec?: number }): number {
  return options?.policyDelaySec ?? DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC;
}

function optionLimit(options?: { limit?: number }): number | null {
  if (options?.limit == null) return null;
  assertPositiveInteger(options.limit, "limit");
  return options.limit;
}

export async function closeRecoveredPreLockIncidents(
  db: D1Database,
  nowSec: number,
): Promise<number> {
  assertPositiveInteger(nowSec, "nowSec");
  // Detector persistence only sets depeg_events.ended_at when closing an open
  // event; a later depeg creates a new row and never clears that timestamp.
  // Keep the ended_at check in this UPDATE so the close decision is still
  // re-verified atomically with the derived-state transition.
  const result = await db
    .prepare(
      `UPDATE depeg_resolver_incidents AS incident
       SET closed_pre_lock_at = ?,
           updated_at = ?
       WHERE incident.incident_state = 'active'
         AND incident.closed_pre_lock_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM depeg_resolver_public_predictions sealed
           WHERE sealed.incident_key = incident.incident_key
         )
         AND EXISTS (
           SELECT 1
           FROM depeg_events current_event
           WHERE current_event.id = incident.current_event_id
             AND current_event.ended_at IS NOT NULL
             AND (
               current_event.close_reason IN ('recovered-primary', 'recovered-dex', 'recovered-native')
               OR (current_event.close_reason IS NULL AND current_event.recovery_price IS NOT NULL)
             )
             AND current_event.ended_at + ? + ? <= ?
         )`,
    )
    .bind(
      nowSec,
      nowSec,
      DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
      DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1,
      nowSec,
    )
    .run();
  return Number(result.meta?.changes ?? 0);
}

async function sourceFingerprintForEvent(event: DdrCanonicalIncidentEventInput): Promise<string> {
  if (event.sourceFingerprint != null) {
    const fingerprint = event.sourceFingerprint.trim().toLowerCase();
    assertHash(fingerprint, `sourceFingerprint for event ${event.eventId}`);
    return fingerprint;
  }

  return sha256Hex(
    stableJsonStringifyV1({
      direction: event.direction,
      firstObservedPeakBucketBps: peakBucketBps(event.peakDeviationBps),
      firstStartedAt: event.startedAt,
      pegCurrency: event.pegCurrency,
      source: event.source ?? "unknown",
      stablecoinId: event.stablecoinId,
    }),
  );
}

function peakBucketBps(peakDeviationBps: number): number {
  if (!Number.isFinite(peakDeviationBps)) throw new Error("peakDeviationBps must be finite");
  return Math.floor(Math.abs(Math.round(peakDeviationBps)) / 25) * 25;
}

async function incidentKeyForEvent(event: DdrCanonicalIncidentEventInput, sourceFingerprint: string): Promise<string> {
  const canonicalIdentityJson = stableJsonStringifyV1({
    direction: event.direction,
    firstObservedPeakBucketBps: peakBucketBps(event.peakDeviationBps),
    firstStartedAt: event.startedAt,
    pegCurrency: event.pegCurrency,
    sourceFingerprint,
    stablecoinId: event.stablecoinId,
  });
  const hash = await sha256Hex(canonicalIdentityJson);
  return `ddr2:${hash.slice(0, 32)}`;
}

function policyMembershipForEvent(
  event: DdrCanonicalIncidentEventInput,
  incidentKey: string,
  options: EnsureCanonicalIncidentsOptions,
): DdrIncidentPolicyMembership {
  const effectiveAt = optionEffectiveAt(options);
  const nowSec = optionNowSec(options);
  const publicTracked = event.publicTrackedAtFirstSeen ?? true;
  const psiOffCatalog = event.psiOffCatalogAtFirstSeen ?? false;
  const rolloutActive = event.startedAt < effectiveAt && (event.endedAt == null || event.endedAt >= effectiveAt);
  const postEffective = event.startedAt >= effectiveAt;

  let policyUniverseReason: DdrPolicyUniverseReason = "not_public_tracked";
  let policyUniverseIncluded = false;
  if (psiOffCatalog) {
    policyUniverseReason = "psi_shadow_excluded";
  } else if (publicTracked && postEffective) {
    policyUniverseReason = "post_effective_public_tracked";
    policyUniverseIncluded = true;
  } else if (publicTracked && rolloutActive) {
    policyUniverseReason = "rollout_active_public_tracked";
    policyUniverseIncluded = true;
  }

  return {
    incidentKey,
    stablecoinId: event.stablecoinId,
    predictionPolicyVersion: options.predictionPolicyVersion,
    publicTrackedAtFirstSeen: publicTracked,
    psiOffCatalogAtFirstSeen: psiOffCatalog,
    rolloutActiveAtEnablement: rolloutActive,
    policyUniverseIncluded,
    policyUniverseReason,
    registrySnapshotJson: JSON.stringify(event.registrySnapshot ?? {}),
    createdAt: nowSec,
  };
}

function buildFreshIncident(args: {
  incidentKey: string;
  event: DdrCanonicalIncidentEventInput;
  sourceFingerprint: string;
  policyMembership: DdrIncidentPolicyMembership;
  nowSec: number;
  policyDelaySec: number;
}): DdrCanonicalIncident {
  const { incidentKey, event, sourceFingerprint, policyMembership, nowSec, policyDelaySec } = args;
  return {
    incidentKey,
    stablecoinId: event.stablecoinId,
    pegCurrency: event.pegCurrency,
    direction: event.direction,
    firstEventId: event.eventId,
    currentEventId: event.eventId,
    firstStartedAt: event.startedAt,
    currentStartedAt: event.startedAt,
    firstObservedPeakBucketBps: peakBucketBps(event.peakDeviationBps),
    incidentState: "active",
    closedPreLockAt: null,
    supersededByIncidentKey: null,
    sourceFingerprint,
    createdAt: nowSec,
    updatedAt: nowSec,
    eventId: event.eventId,
    relation: "observed",
    policyMembership,
    startedAt: event.startedAt,
    eligibleAt: event.startedAt + policyDelaySec,
    policyUniverseIncluded: policyMembership.policyUniverseIncluded,
    rolloutActiveAtEnablement: policyMembership.rolloutActiveAtEnablement,
    confirmedAt: null,
    lockState: null,
  };
}

function mapIncidentRow(
  row: IncidentRow,
  policyDelaySec = DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC,
  superseding?: DdrCanonicalIncident,
): DdrCanonicalIncident {
  const policyMembership =
    row.membership_incident_key == null
      ? undefined
      : {
          incidentKey: row.membership_incident_key,
          stablecoinId: row.membership_stablecoin_id ?? row.stablecoin_id,
          predictionPolicyVersion: row.prediction_policy_version ?? "",
          publicTrackedAtFirstSeen: row.public_tracked_at_first_seen === 1,
          psiOffCatalogAtFirstSeen: row.psi_shadow_at_first_seen === 1,
          rolloutActiveAtEnablement: row.rollout_active_at_enablement === 1,
          policyUniverseIncluded: row.policy_universe_included === 1,
          policyUniverseReason: row.policy_universe_reason ?? "not_public_tracked",
          registrySnapshotJson: row.registry_snapshot_json ?? "{}",
          createdAt: row.membership_created_at ?? row.created_at,
        };

  const incident: DdrCanonicalIncident = {
    incidentKey: row.incident_key,
    stablecoinId: row.stablecoin_id,
    pegCurrency: row.peg_currency,
    direction: row.direction,
    firstEventId: row.first_event_id,
    currentEventId: row.current_event_id,
    firstStartedAt: row.first_started_at,
    currentStartedAt: row.current_started_at,
    firstObservedPeakBucketBps: row.first_observed_peak_bucket_bps,
    incidentState: row.closed_pre_lock_at == null ? row.incident_state : "closed_pre_lock",
    closedPreLockAt: row.closed_pre_lock_at ?? null,
    supersededByIncidentKey: row.superseded_by_incident_key,
    sourceFingerprint: row.source_fingerprint,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    eventId: row.event_id ?? row.current_event_id,
    relation: row.relation,
    policyMembership,
    startedAt: row.current_started_at,
    eligibleAt: row.current_started_at + policyDelaySec,
    policyUniverseIncluded: policyMembership?.policyUniverseIncluded ?? (row.policy_universe_included === 1),
    rolloutActiveAtEnablement: policyMembership?.rolloutActiveAtEnablement ?? (row.rollout_active_at_enablement === 1),
    confirmedAt: null,
    lockState:
      row.lock_eligible_at == null || row.last_state == null
        ? null
        : {
            eligibleAt: row.lock_eligible_at,
            deferralCount: row.deferral_count ?? 0,
            lastDeferralReason: row.last_deferral_reason ?? null,
            lastState: row.last_state,
            lockTrigger: row.lock_trigger ?? null,
            forecastReadinessScore: row.forecast_readiness_score ?? null,
            forecastReadinessVersion: row.forecast_readiness_version ?? null,
            readinessThreshold: row.readiness_threshold ?? null,
            backstopAt: row.backstop_at ?? null,
            backstopDelaySec: row.backstop_delay_sec ?? null,
          },
  };

  if (superseding == null || row.incident_state !== "superseded") return incident;
  return {
    ...superseding,
    eventId: incident.eventId,
    relation: incident.relation,
    currentEventId: incident.currentEventId,
    currentStartedAt: incident.currentStartedAt,
    startedAt: superseding.firstStartedAt,
    eligibleAt: superseding.firstStartedAt + policyDelaySec,
  };
}

async function loadIncidentsByEventIds(
  db: D1Database,
  eventIds: number[],
  policyDelaySec = DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC,
): Promise<Map<number, DdrCanonicalIncident>> {
  const linked = new Map<number, DdrCanonicalIncident>();
  const rows = await runChunkedInRead(
    [...new Set(eventIds)],
    (inClauseSql) => `WHERE l.event_id IN (${inClauseSql})`,
    async (whereSql, binds) => {
      const result = await db
        .prepare(
          `SELECT i.*,
                l.event_id,
                l.relation,
${DDR_INCIDENT_MEMBERSHIP_LOCK_PROJECTION}
         FROM depeg_resolver_incident_event_links l
         JOIN depeg_resolver_incidents i ON i.incident_key = l.incident_key
${DDR_INCIDENT_MEMBERSHIP_LOCK_JOINS}
         ${whereSql}`,
        )
        .bind(...binds)
        .all<IncidentRow>();

      return result.results ?? [];
    },
  );

  const supersededRows = rows.filter((row) =>
    row.event_id != null &&
    row.incident_state === "superseded" &&
    row.superseded_by_incident_key != null,
  );
  const supersedingByKey = supersededRows.length > 0
    ? new Map(
        (await loadCanonicalIncidents(db, {
          incidentKeys: supersededRows.map((row) => row.superseded_by_incident_key!),
          policyDelaySec,
        })).map((incident) => [incident.incidentKey, incident]),
      )
    : new Map<string, DdrCanonicalIncident>();

  for (const row of rows) {
    if (row.event_id == null) continue;
    linked.set(
      row.event_id,
      mapIncidentRow(
        row,
        policyDelaySec,
        row.superseded_by_incident_key ? supersedingByKey.get(row.superseded_by_incident_key) : undefined,
      ),
    );
  }
  return linked;
}

async function insertNewIncident(
  db: D1Database,
  event: DdrCanonicalIncidentEventInput,
  incidentKey: string,
  sourceFingerprint: string,
  policyMembership: DdrIncidentPolicyMembership,
  options: EnsureCanonicalIncidentsOptions,
  splitFromIncidentKey: string | null = null,
): Promise<void> {
  const nowSec = optionNowSec(options);
  const bucket = peakBucketBps(event.peakDeviationBps);
  const createdBy =
    splitFromIncidentKey == null
      ? options.createdBy ?? "ddr-v2"
      : AUTOMATED_REGIME_SPLIT_CREATED_BY;
  const splitAuthorization =
    splitFromIncidentKey == null
      ? null
      : await authorizeEventRepair(db, {
          eventId: event.eventId,
          incidentKey,
          operation: "incident_link",
          columns: ["event_id", "incident_key", "relation"],
          reason: `Regime-escalated live tail split from sealed incident ${splitFromIncidentKey}`,
          createdAt: nowSec,
          expiresAt: REPAIR_AUTHORIZATION_LONG_EXPIRY_AT,
          createdBy,
        });
  if (splitAuthorization != null) {
    await consumeEventRepairAuthorization(db, {
      authorizationId: splitAuthorization.id,
      eventId: event.eventId,
      incidentKey,
      operation: "incident_link",
      consumedAt: nowSec,
      consumer: createdBy,
    });
  }
  const linkNote =
    splitFromIncidentKey == null
      ? "initial canonical incident link"
      : `regime escalation split from sealed incident ${splitFromIncidentKey}`;
  const statements = [
    db
      .prepare(
        `INSERT INTO depeg_resolver_incident_event_links
         (incident_key, event_id, relation, repair_authorization_id, linked_at, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        incidentKey,
        event.eventId,
        "observed",
        splitAuthorization?.id ?? null,
        nowSec,
        linkNote,
      ),
    db
      .prepare(
        `INSERT INTO depeg_resolver_incidents
         (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id,
          first_started_at, current_started_at, first_observed_peak_bucket_bps, incident_state,
          superseded_by_incident_key, source_fingerprint, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)`,
      )
      .bind(
        incidentKey,
        event.stablecoinId,
        event.pegCurrency,
        event.direction,
        event.eventId,
        event.eventId,
        event.startedAt,
        event.startedAt,
        bucket,
        sourceFingerprint,
        nowSec,
        nowSec,
      ),
    db
      .prepare(
        `INSERT INTO depeg_resolver_incident_revisions
         (incident_key, previous_event_id, current_event_id, reason, repair_authorization_id, erratum_id, created_at, created_by)
         VALUES (?, NULL, ?, ?, NULL, NULL, ?, ?)`,
      )
      .bind(
        incidentKey,
        event.eventId,
        splitFromIncidentKey == null
          ? "initial canonical incident"
          : `initial canonical incident split from ${splitFromIncidentKey}`,
        nowSec,
        createdBy,
      ),
    db
      .prepare(
        `INSERT INTO depeg_resolver_incident_policy_membership
         (incident_key, stablecoin_id, prediction_policy_version, public_tracked_at_first_seen,
          psi_shadow_at_first_seen, rollout_active_at_enablement, policy_universe_included,
          policy_universe_reason, registry_snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        policyMembership.incidentKey,
        policyMembership.stablecoinId,
        policyMembership.predictionPolicyVersion,
        policyMembership.publicTrackedAtFirstSeen ? 1 : 0,
        policyMembership.psiOffCatalogAtFirstSeen ? 1 : 0,
        policyMembership.rolloutActiveAtEnablement ? 1 : 0,
        policyMembership.policyUniverseIncluded ? 1 : 0,
        policyMembership.policyUniverseReason,
        policyMembership.registrySnapshotJson,
        policyMembership.createdAt,
      ),
  ];
  if (splitFromIncidentKey != null && splitAuthorization != null) {
    statements.push(
      db
        .prepare(
          `INSERT INTO depeg_resolver_incident_lineage
           (from_incident_key, to_incident_key, relation, repair_authorization_id, erratum_id, created_at, created_by)
           VALUES (?, ?, 'split_from', ?, NULL, ?, ?)`,
        )
        .bind(
          incidentKey,
          splitFromIncidentKey,
          splitAuthorization.id,
          nowSec,
          createdBy,
        ),
      db
        .prepare(
          `INSERT INTO depeg_resolver_event_repair_authorization_uses
           (authorization_id, event_id, incident_key, operation, used_at, target_table, target_key)
           VALUES (?, ?, ?, 'incident_link', ?, 'depeg_resolver_incident_event_links', ?)`,
        )
        .bind(
          splitAuthorization.id,
          event.eventId,
          incidentKey,
          nowSec,
          `${incidentKey}:${event.eventId}`,
        ),
    );
  }
  await executeAtomicBatch(db, statements);
}

type IncidentAdoptionOperation = "incident_link" | "incident_current_update";
const INCIDENT_ADOPTION_OPERATIONS: IncidentAdoptionOperation[] = ["incident_link", "incident_current_update"];
const SEALED_TAIL_AUTHORIZATION_GRANTS: Record<IncidentAdoptionOperation, { columns: string[]; reason: string }> = {
  incident_link: { columns: ["event_id", "incident_key"], reason: "Live source event reopened inside DDR sealed incident merge window" },
  incident_current_update: { columns: ["current_event_id", "current_started_at"], reason: "Live source event is the current source event for the sealed canonical incident" },
};

/**
 * The link + revision + current-pointer write triple both adoption paths share.
 * A sealed incident additionally needs repair authorizations, and their creation,
 * consumption and dependent writes share this one atomic batch so that no partial
 * state survives an isolate death.
 */
function buildIncidentAdoptionStatements(
  db: D1Database,
  row: IncidentRow,
  event: DdrCanonicalIncidentEventInput,
  nowSec: number,
  adoption: { note: string; reason: string; createdBy: string; authorization: Omit<RepairAuthorizationIdentity, "operation"> | null },
): D1PreparedStatement[] {
  const { note, reason, createdBy, authorization } = adoption;
  const authorized = (operation: IncidentAdoptionOperation) =>
    authorization == null
      ? { id: "NULL", idBinds: [] as unknown[], at: "?", atBinds: [nowSec] as unknown[] }
      : {
          id: repairAuthorizationIdSubquery(),
          idBinds: repairAuthorizationIdentityBinds({ ...authorization, operation }),
          at: `CASE WHEN ${repairAuthorizationConsumedPredicate()} THEN ? ELSE 0 END`,
          atBinds: [...repairAuthorizationIdentityBinds({ ...authorization, operation }), nowSec],
        };
  const link = authorized("incident_link");
  const current = authorized("incident_current_update");
  return [
    ...(authorization == null ? [] : INCIDENT_ADOPTION_OPERATIONS.flatMap((operation) => [
      prepareRepairAuthorization(db, { ...authorization, operation, ...SEALED_TAIL_AUTHORIZATION_GRANTS[operation] }),
      prepareRepairAuthorizationConsumption(db, { ...authorization, operation }, nowSec, authorization.createdBy),
    ])),
    db
      .prepare(
        `INSERT INTO depeg_resolver_incident_event_links
         (incident_key, event_id, relation, repair_authorization_id, linked_at, note)
         VALUES (?, ?, 'repair_replacement', ${link.id}, ${link.at}, ?)`,
      )
      .bind(row.incident_key, event.eventId, ...link.idBinds, ...link.atBinds, note),
    db
      .prepare(
        `INSERT INTO depeg_resolver_incident_revisions
         (incident_key, previous_event_id, current_event_id, reason, repair_authorization_id, erratum_id, created_at, created_by)
         VALUES (?, ?, ?, ?, ${current.id}, NULL, ${current.at}, ?)`,
      )
      .bind(row.incident_key, row.current_event_id, event.eventId, reason, ...current.idBinds, ...current.atBinds, createdBy),
    db
      .prepare(
        // Adoption reopens the incident, so the close marker clears
        // unconditionally: a closer that raced this batch after the candidate
        // SELECT must not leave its concurrently written marker behind.
        `UPDATE depeg_resolver_incidents
         SET current_event_id = ?,
             current_started_at = ?,
             closed_pre_lock_at = NULL,
             updated_at = ?
         WHERE incident_key = ?`,
      )
      .bind(event.eventId, event.startedAt, nowSec, row.incident_key),
  ];
}

function mapAdoptedIncidentRow(row: IncidentRow, event: DdrCanonicalIncidentEventInput, nowSec: number, policyDelaySec: number): DdrCanonicalIncident {
  return mapIncidentRow(
    { ...row, current_event_id: event.eventId, current_started_at: event.startedAt, closed_pre_lock_at: null, updated_at: nowSec, event_id: event.eventId, relation: "repair_replacement" },
    policyDelaySec,
  );
}

async function linkUnsealedNearbyIncident(
  db: D1Database,
  event: DdrCanonicalIncidentEventInput,
  options: EnsureCanonicalIncidentsOptions,
  policyDelaySec: number,
): Promise<DdrCanonicalIncident | RegimeEscalationSplit | null> {
  const nowSec = optionNowSec(options);
  const createdBy = options.createdBy ?? "ddr-v2";
  const row = await db
    .prepare(
      `SELECT i.*,
              current_event.ended_at AS current_event_ended_at,
              (
                SELECT COUNT(*)
                FROM depeg_resolver_incident_event_links incident_link
                WHERE incident_link.incident_key = i.incident_key
              ) AS incident_link_count,
${DDR_INCIDENT_MEMBERSHIP_LOCK_PROJECTION}
       FROM depeg_resolver_incidents i
       LEFT JOIN depeg_events current_event ON current_event.id = i.current_event_id
${DDR_INCIDENT_MEMBERSHIP_LOCK_JOINS}
       WHERE i.stablecoin_id = ?
         AND i.peg_currency = ?
         AND i.direction = ?
         AND i.incident_state = 'active'
         AND ? > i.current_started_at
         AND (
           (
             i.closed_pre_lock_at IS NULL
             AND ? - i.current_started_at <= ?
           )
           OR (
             ${DDR_INCIDENT_RECOVERED_CURRENT_IN_WINDOW}
           )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM depeg_resolver_incident_event_links l
           WHERE l.incident_key = i.incident_key
             AND l.event_id = ?
         )
       ORDER BY
         CASE
           WHEN i.closed_pre_lock_at IS NOT NULL THEN 0
           WHEN ${DDR_INCIDENT_RECOVERED_CURRENT_IN_WINDOW}
             THEN 0
           ELSE 1
         END ASC,
         CASE WHEN i.closed_pre_lock_at IS NOT NULL THEN current_event.ended_at END DESC,
         CASE WHEN i.closed_pre_lock_at IS NOT NULL THEN i.current_started_at END DESC,
         ABS(i.current_started_at - ?) ASC,
         i.created_at ASC
       LIMIT 1`,
    )
    .bind(
      event.stablecoinId,
      event.pegCurrency,
      event.direction,
      event.startedAt,
      event.startedAt,
      policyDelaySec,
      event.startedAt,
      event.startedAt,
      DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
      event.eventId,
      event.startedAt,
      event.startedAt,
      DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
      event.startedAt,
    )
    .first<IncidentRow>();
  if (!row) {
    const outOfOrderOverlap = await db
      .prepare(
        `SELECT i.incident_key
         FROM depeg_resolver_incidents i
         WHERE i.stablecoin_id = ?
           AND i.peg_currency = ?
           AND i.direction = ?
           AND i.incident_state = 'active'
           AND i.closed_pre_lock_at IS NULL
           AND ? <= i.current_started_at
           AND i.current_started_at - ? <= ?
           AND NOT EXISTS (
             SELECT 1
             FROM depeg_resolver_incident_event_links l
             WHERE l.incident_key = i.incident_key
               AND l.event_id = ?
           )
         ORDER BY i.current_started_at ASC, i.created_at ASC
         LIMIT 1`,
      )
      .bind(
        event.stablecoinId,
        event.pegCurrency,
        event.direction,
        event.startedAt,
        event.startedAt,
        policyDelaySec,
        event.eventId,
      )
      .first<{ incident_key: string }>();
    if (outOfOrderOverlap) {
      throw new DdrIncidentRepairRequiredError(
        event.eventId,
        `Unlinked depeg event ${event.eventId} overlaps nearby canonical incident ${outOfOrderOverlap.incident_key} without strict successor ordering; explicit repair required`,
      );
    }
    return null;
  }

  if (await isIncidentSealed(db, row.incident_key)) {
    return linkSealedNearbyIncidentTail(db, event, row, options, policyDelaySec);
  }

  const resurrecting = row.closed_pre_lock_at != null;
  if (!canAutoRepairUnsealedTail(event, row, policyDelaySec)) {
    throw new DdrIncidentRepairRequiredError(
      event.eventId,
      `Unlinked depeg event ${event.eventId} overlaps nearby canonical incident ${row.incident_key}; explicit repair required`,
    );
  }
  await assertCanonicalLiveEventProvenance(db, event);

  const adoptionReason = resurrecting
    ? "pre-lock closed incident resurrected with nearby event"
    : "pre-lock nearby event adopted as current incident source";
  try {
    await executeAtomicBatch(db, buildIncidentAdoptionStatements(db, row, event, nowSec, { note: adoptionReason, reason: adoptionReason, createdBy, authorization: null }));
  } catch (error) {
    if (
      !isSealedIncidentRepairGuardAbort(error) ||
      !(await isIncidentSealed(db, row.incident_key))
    ) {
      throw error;
    }
    return linkSealedNearbyIncidentTail(db, event, row, options, policyDelaySec);
  }

  return mapAdoptedIncidentRow(row, event, nowSec, policyDelaySec);
}

async function assertCanonicalLiveEventProvenance(
  db: D1Database,
  event: DdrCanonicalIncidentEventInput,
): Promise<void> {
  const auditEligible = auditVerdictNotInSql("provenance_audit_verdict", DDR_INELIGIBLE_AUDIT_VERDICTS);
  const persisted = await db
    .prepare(
      `SELECT 1 AS matched
       FROM depeg_events_with_provenance
       WHERE id = ?
         AND stablecoin_id = ?
         AND CASE
           WHEN peg_type = 'peggedREAL' THEN 'BRL'
           WHEN peg_type LIKE 'pegged%' THEN substr(peg_type, 7)
           ELSE 'USD'
         END = ?
         AND direction = ?
         AND started_at = ?
         AND source = 'live'
         AND ${auditEligible.sql}
       LIMIT 1`,
    )
    .bind(
      event.eventId,
      event.stablecoinId,
      getPegTaxonomyByCurrency(event.pegCurrency)?.currency ?? event.pegCurrency,
      event.direction,
      event.startedAt,
      ...auditEligible.binds,
    )
    .first<{ matched: number }>();
  if (!persisted) {
    throw new DdrIncidentRepairRequiredError(
      event.eventId,
      `Unlinked depeg event ${event.eventId} lacks matching canonical live provenance; explicit repair required`,
    );
  }
}

async function isIncidentSealed(db: D1Database, incidentKey: string): Promise<boolean> {
  const sealed = await db
    .prepare(
      `SELECT 1 AS sealed
       FROM depeg_resolver_public_predictions
       WHERE incident_key = ?
       LIMIT 1`,
    )
    .bind(incidentKey)
    .first<{ sealed: number }>();
  return sealed != null;
}

function isSealedIncidentRepairGuardAbort(error: unknown): boolean {
  const message = toErrorMessage(error);
  return (
    message.includes("sealed incident links require consumed repair authorization") ||
    message.includes("sealed incident current pointers/state require authorized revision")
  );
}

function canAutoRepairUnsealedTail(
  event: DdrCanonicalIncidentEventInput,
  row: IncidentRow,
  policyDelaySec: number,
): boolean {
  const currentEventEndedAt = row.current_event_ended_at;
  const followsRecoveredCurrent =
    currentEventEndedAt != null &&
    event.startedAt >= currentEventEndedAt &&
    event.startedAt - currentEventEndedAt <= DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC;
  const withinCurrentRecency =
    event.startedAt > row.current_started_at &&
    event.startedAt - row.current_started_at <= policyDelaySec;
  const incidentLinkCount = row.incident_link_count;
  return (
    isLiveSuccessorOfCurrent(event, row) &&
    (row.closed_pre_lock_at == null || followsRecoveredCurrent) &&
    (withinCurrentRecency || followsRecoveredCurrent) &&
    Number.isInteger(incidentLinkCount) &&
    incidentLinkCount != null &&
    incidentLinkCount >= 1 &&
    incidentLinkCount < DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1 &&
    event.startedAt - row.first_started_at <= DDR_FLAP_TOLERANT_MAX_INCIDENT_SPAN_SEC_V1
  );
}

/** Identity and strict-successor conjuncts every automatic tail adoption requires. */
function isLiveSuccessorOfCurrent(event: DdrCanonicalIncidentEventInput, row: IncidentRow): boolean {
  return (
    row.incident_state === "active" &&
    event.source === "live" &&
    event.stablecoinId === row.stablecoin_id &&
    event.pegCurrency === row.peg_currency &&
    event.direction === row.direction &&
    event.startedAt > row.current_started_at
  );
}

async function sealedTailEscalatesRegime(
  db: D1Database,
  event: DdrCanonicalIncidentEventInput,
  incidentKey: string,
): Promise<boolean> {
  const fingerprint = await loadSealedIncidentFingerprint(db, incidentKey);
  if (fingerprint == null) {
    throw new Error(`Sealed incident ${incidentKey} lost its immutable public prediction`);
  }
  if (fingerprint.outcome_kind === "no_call") return false;

  const lockTimePeakDeviationBps = fingerprint.lock_time_peak_deviation_bps;
  if (
    typeof lockTimePeakDeviationBps !== "number" ||
    !Number.isFinite(lockTimePeakDeviationBps)
  ) {
    throw new DdrIncidentRepairRequiredError(
      event.eventId,
      `Sealed incident ${incidentKey} prediction is missing numeric frozen.sourceRow.peakDeviationBps; explicit repair required`,
    );
  }

  const newPeakBps = Math.abs(event.peakDeviationBps);
  const sealedLockTimePeakBps = Math.abs(lockTimePeakDeviationBps);
  return (
    newPeakBps >= DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1 &&
    newPeakBps >=
      DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1 *
        sealedLockTimePeakBps
  );
}

async function linkSealedNearbyIncidentTail(
  db: D1Database,
  event: DdrCanonicalIncidentEventInput,
  row: IncidentRow,
  options: EnsureCanonicalIncidentsOptions,
  policyDelaySec: number,
): Promise<DdrCanonicalIncident | RegimeEscalationSplit> {
  if (!isLiveSuccessorOfCurrent(event, row) || row.closed_pre_lock_at != null) {
    throw new DdrIncidentRepairRequiredError(
      event.eventId,
      `Unlinked depeg event ${event.eventId} overlaps nearby canonical incident ${row.incident_key}; explicit repair required`,
    );
  }
  await assertCanonicalLiveEventProvenance(db, event);
  if (await sealedTailEscalatesRegime(db, event, row.incident_key)) {
    return { splitFromIncidentKey: row.incident_key };
  }

  const nowSec = optionNowSec(options);
  const authorization = { eventId: event.eventId, incidentKey: row.incident_key, createdAt: nowSec, expiresAt: REPAIR_AUTHORIZATION_LONG_EXPIRY_AT, createdBy: AUTOMATED_SEALED_TAIL_REPAIR_CREATED_BY };
  await executeAtomicBatch(db, buildIncidentAdoptionStatements(db, row, event, nowSec, { note: AUTOMATED_SEALED_TAIL_LINK_NOTE, reason: AUTOMATED_SEALED_TAIL_CURRENT_REASON, createdBy: AUTOMATED_SEALED_TAIL_REPAIR_CREATED_BY, authorization }));

  return mapAdoptedIncidentRow(row, event, nowSec, policyDelaySec);
}

export async function ensureCanonicalIncidents(
  db: D1Database,
  events: DdrCanonicalIncidentEventInput[],
  options: EnsureCanonicalIncidentsOptions,
): Promise<DdrCanonicalIncident[]> {
  if (events.length === 0) return [];
  const nowSec = optionNowSec(options);
  const policyDelaySec = optionPolicyDelaySec(options);
  assertPositiveInteger(nowSec, "nowSec");
  assertNonEmpty(options.predictionPolicyVersion, "predictionPolicyVersion");

  const eventIds = events.map((event) => {
    assertPositiveInteger(event.eventId, "eventId");
    assertPositiveInteger(event.startedAt, "startedAt");
    assertNonEmpty(event.stablecoinId, "stablecoinId");
    assertNonEmpty(event.pegCurrency, "pegCurrency");
    return event.eventId;
  });
  const linkedByEventId = await loadIncidentsByEventIds(db, eventIds, policyDelaySec);
  const ensured = new Map<number, DdrCanonicalIncident>();

  // Compute canonical keys for every unlinked event up front (pure crypto, no
  // I/O) so the key-collision check can be a single batched IN (...) query
  // instead of one sequential D1 round-trip per event. [audit S-142]
  const unlinkedEvents = events.filter((event) => !linkedByEventId.has(event.eventId));
  const identityByEventId = new Map<number, { sourceFingerprint: string; incidentKey: string }>();
  await Promise.all(
    unlinkedEvents.map(async (event) => {
      const sourceFingerprint = await sourceFingerprintForEvent(event);
      const incidentKey = await incidentKeyForEvent(event, sourceFingerprint);
      identityByEventId.set(event.eventId, { sourceFingerprint, incidentKey });
    }),
  );
  // The PK is incident_key regardless of state, so a closed-pre-lock or
  // superseded row collides just as hard as an active one (V03-B01).
  const collidingKeys = new Set(
    (await loadCanonicalIncidents(db, {
      incidentKeys: [...identityByEventId.values()].map((identity) => identity.incidentKey),
      includeSuperseded: true,
    })).map((incident) => incident.incidentKey),
  );

  for (const event of events) {
    const existing = linkedByEventId.get(event.eventId);
    if (existing) {
      ensured.set(event.eventId, existing);
      continue;
    }

    const { sourceFingerprint, incidentKey } = identityByEventId.get(event.eventId)!;
    if (collidingKeys.has(incidentKey)) {
      const keyConflict = new DdrIncidentRepairRequiredError(
        event.eventId,
        `Unlinked depeg event ${event.eventId} maps to existing incident ${incidentKey}`,
      );
      if (options.onRepairRequired) {
        options.onRepairRequired(event.eventId, keyConflict.message);
        continue;
      }
      throw keyConflict;
    }
    let splitFromIncidentKey: string | null = null;
    try {
      const nearby = await linkUnsealedNearbyIncident(db, event, options, policyDelaySec);
      if (nearby) {
        if ("splitFromIncidentKey" in nearby) {
          splitFromIncidentKey = nearby.splitFromIncidentKey;
        } else {
          ensured.set(event.eventId, nearby);
          continue;
        }
      }
    } catch (error) {
      if (error instanceof DdrIncidentRepairRequiredError && options.onRepairRequired) {
        options.onRepairRequired(event.eventId, error.message);
        continue;
      }
      throw error;
    }

    const policyMembership = policyMembershipForEvent(event, incidentKey, options);
    await insertNewIncident(
      db,
      event,
      incidentKey,
      sourceFingerprint,
      policyMembership,
      options,
      splitFromIncidentKey,
    );
    // Record the freshly inserted key so a within-batch duplicate is still
    // reported as a repair conflict (matching the prior per-event check that
    // re-queried after each insert). [audit S-142]
    collidingKeys.add(incidentKey);
    ensured.set(
      event.eventId,
      buildFreshIncident({
        incidentKey,
        event,
        sourceFingerprint,
        policyMembership,
        nowSec,
        policyDelaySec,
      }),
    );
  }

  return events
    .map((event) => ensured.get(event.eventId))
    .filter((incident): incident is DdrCanonicalIncident => !!incident);
}

export async function loadCanonicalIncidents(
  db: D1Database,
  filters: LoadCanonicalIncidentsFilters = {},
): Promise<DdrCanonicalIncident[]> {
  const policyDelaySec = optionPolicyDelaySec(filters);
  if (filters.eventIds) {
    return [...(await loadIncidentsByEventIds(db, filters.eventIds, policyDelaySec)).values()];
  }

  const readRows = async (whereSql: string, binds: unknown[], limit: number | null = null) => {
    const result = await db
      .prepare(
        `SELECT i.*,
${DDR_INCIDENT_MEMBERSHIP_LOCK_PROJECTION}
         FROM depeg_resolver_incidents i
${DDR_INCIDENT_MEMBERSHIP_LOCK_JOINS}
         ${whereSql}
         ORDER BY i.first_started_at DESC, i.incident_key
         ${limit == null ? "" : "LIMIT ?"}`,
      )
      .bind(...binds, ...(limit == null ? [] : [limit]))
      .all<IncidentRow>();
    return (result.results ?? []).map((row) => mapIncidentRow(row, policyDelaySec));
  };
  const scopedConditions = (filterCondition?: string) => {
    const conditions = filterCondition ? [filterCondition] : [];
    if (filters.policyUniverseIncluded != null) conditions.push("m.policy_universe_included = ?");
    if (filters.predictionPolicyVersion) conditions.push("m.prediction_policy_version = ?");
    if (!filters.includeSuperseded) {
      conditions.push("i.incident_state = 'active'");
      conditions.push("i.closed_pre_lock_at IS NULL");
    }
    return conditions;
  };
  const scopedBinds = () => [
    ...(filters.policyUniverseIncluded == null ? [] : [filters.policyUniverseIncluded ? 1 : 0]),
    ...(filters.predictionPolicyVersion ? [filters.predictionPolicyVersion] : []),
  ];

  const chunkedFilter = filters.incidentKeys
    ? { column: "i.incident_key", values: filters.incidentKeys }
    : filters.stablecoinIds
      ? { column: "i.stablecoin_id", values: filters.stablecoinIds }
      : null;
  if (chunkedFilter) {
    if (chunkedFilter.values.length === 0) return [];
    const extraBinds = scopedBinds();
    return runChunkedInRead(
      [...new Set(chunkedFilter.values)],
      (inClauseSql) => `WHERE ${scopedConditions(`${chunkedFilter.column} IN (${inClauseSql})`).join(" AND ")}`,
      (whereSql, binds) => readRows(whereSql, [...binds, ...extraBinds]),
    );
  }

  const conditions = scopedConditions();
  return readRows(conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "", scopedBinds(), optionLimit(filters));
}
