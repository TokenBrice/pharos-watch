import {
  actualOutcomeFromSourceEventState,
  classifyActualEpisode,
  hasTerminalEvidence,
  type DdrrActualEventInput,
  type DdrrV2CoverageInput,
} from "@shared/lib/depeg-resolver-review";
import { DDR_V2_EFFECTIVE_AT } from "@shared/lib/methodology-versions/windows.generated";
import { WORKER_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { numberValue, stringValue } from "@shared/lib/type-guards";
import type { DdrrLineage } from "@shared/types/depeg-resolver-review";
import type { DdrResolverIncident } from "../../lib/depeg-resolver-incident-store";
import type { DdrSealedPublicPrediction } from "../../lib/depeg-resolver-publication-store";

function payloadStringValue(value: unknown): string | null {
  return stringValue(value, { trim: false });
}

function baseFieldsForIncident(incident: DdrResolverIncident, payload: Record<string, unknown>) {
  const meta = TRACKED_META_BY_ID.get(incident.stablecoinId);
  return {
    eventId: incident.eventId,
    currentEventId: incident.currentEventId,
    incidentKey: incident.incidentKey,
    stablecoinId: incident.stablecoinId,
    symbol: payloadStringValue(payload.symbol) ?? meta?.symbol ?? incident.stablecoinId,
    name: payloadStringValue(payload.name) ?? meta?.name ?? payloadStringValue(payload.symbol) ?? incident.stablecoinId,
    pegCurrency: payloadStringValue(payload.pegCurrency) ?? incident.pegCurrency,
    governance: payloadStringValue(payload.governance) ?? meta?.flags.governance ?? "unknown",
    direction: incident.direction,
    startedAt: incident.startedAt,
    eligibleAt: incident.eligibleAt,
  };
}

function coverageEligibilityAt(incident: DdrResolverIncident): number {
  if (incident.rolloutActiveAtEnablement === true) {
    return Math.max(incident.eligibleAt, DDR_V2_EFFECTIVE_AT);
  }
  return incident.eligibleAt;
}

function sealedExposureStartedAt(
  sealed: DdrSealedPublicPrediction,
  incident: DdrResolverIncident,
  payload: Record<string, unknown>,
): number {
  const payloadStartedAt = numberValue(payload.startedAt);
  if (
    payloadStartedAt != null &&
    Number.isInteger(payloadStartedAt) &&
    payloadStartedAt >= 0 &&
    payloadStartedAt <= sealed.lockedAt
  ) {
    return payloadStartedAt;
  }

  const inferredStartedAt = sealed.lockedAt - sealed.eventAgeAtLockSec;
  if (Number.isInteger(inferredStartedAt) && inferredStartedAt >= 0 && inferredStartedAt <= sealed.lockedAt) {
    return inferredStartedAt;
  }

  return Math.min(incident.startedAt, sealed.lockedAt);
}

export function baseFieldsForSealedExposure(
  sealed: DdrSealedPublicPrediction,
  incident: DdrResolverIncident,
  payload: Record<string, unknown>,
) {
  return {
    ...baseFieldsForIncident(incident, payload),
    eventId: incident.currentEventId,
    currentEventId: incident.currentEventId,
    startedAt: sealedExposureStartedAt(sealed, incident, payload),
    eligibleAt: sealed.eligibleAt,
  };
}

function sourceOutcome(
  actual: DdrrActualEventInput | null,
): Pick<DdrrV2CoverageInput, "sourceEventState" | "actualOutcome"> {
  const sourceEventState = actual == null ? "missing" : classifyActualEpisode(actual);
  return {
    sourceEventState,
    actualOutcome: actualOutcomeFromSourceEventState(sourceEventState),
  };
}

function terminalEvidenceAtForEligibility(
  actual: DdrrActualEventInput | null,
  eligibleAt: number,
): number | null {
  if (!actual) return null;
  const interval = actual.terminalEvidenceInterval ?? null;
  if (interval) {
    if (interval.end <= eligibleAt) return interval.start;
    if (interval.start >= eligibleAt) return interval.start;
    return null;
  }
  return actual.terminalEvidenceAt ?? null;
}

function hasTerminalBeforeEligibility(actual: DdrrActualEventInput | null, eligibleAt: number): boolean {
  const evidenceAt = terminalEvidenceAtForEligibility(actual, eligibleAt);
  return evidenceAt != null && evidenceAt < eligibleAt;
}

function hasTerminalStatusOrEvidence(actual: DdrrActualEventInput | null): boolean {
  return actual != null && hasTerminalEvidence(actual);
}

function terminalEvidenceSourceDate(actual: DdrrActualEventInput | null): string | null {
  if (!actual || !("terminalEvidenceSourceDate" in actual)) return null;
  const value = actual.terminalEvidenceSourceDate;
  return typeof value === "string" ? value : null;
}

function coverageStateForIncident(
  incident: DdrResolverIncident,
  actual: DdrrActualEventInput | null,
  nowSec: number,
): Pick<DdrrV2CoverageInput, "predictionState" | "coverageCause" | "operationalCoverageCause" | "outcomeQualityState" | "reason"> {
  const reviewEligibleAt = coverageEligibilityAt(incident);
  const episodeState = actual == null ? "missing" : classifyActualEpisode(actual);
  if (actual == null) {
    return {
      predictionState: "data_quality_gap",
      coverageCause: "data_quality_gap",
      operationalCoverageCause: null,
      outcomeQualityState: "data_quality_gap",
      reason: "source_event_missing",
    };
  }
  if (episodeState === "recovered" && actual.endedAt != null && actual.endedAt < reviewEligibleAt) {
    return {
      predictionState: "resolved_before_prediction",
      coverageCause: "pre_lock_recovered",
      operationalCoverageCause: null,
      outcomeQualityState: "classified",
      reason: null,
    };
  }
  if (episodeState === "terminal" && hasTerminalBeforeEligibility(actual, reviewEligibleAt)) {
    return {
      predictionState: "terminal_before_prediction",
      coverageCause: "pre_lock_terminal",
      operationalCoverageCause: null,
      outcomeQualityState: "classified",
      reason: null,
    };
  }
  if (nowSec < reviewEligibleAt) {
    return {
      predictionState: "pending_lock",
      coverageCause: "active_pending_lock",
      operationalCoverageCause: null,
      outcomeQualityState: null,
      reason: null,
    };
  }
  if (episodeState === "recovered") {
    return {
      predictionState: "missed_lock_recovered",
      coverageCause: "lock_missed",
      operationalCoverageCause: "lock_missed",
      outcomeQualityState: "classified",
      reason: "eligible_incident_closed_without_public_prediction",
    };
  }
  if (episodeState === "terminal") {
    return {
      predictionState: "missed_lock_terminal",
      coverageCause: "lock_missed",
      operationalCoverageCause: "lock_missed",
      outcomeQualityState: "classified",
      reason: "eligible_terminal_incident_without_public_prediction",
    };
  }
  if (actual.endedAt != null) {
    return {
      predictionState: "orphan_closed",
      coverageCause: "orphan_closed",
      operationalCoverageCause: null,
      outcomeQualityState: "orphan_closed",
      reason: "closed_without_recovery_or_terminal_evidence",
    };
  }
  if (incident.lockState?.lastState === "lock_deferred") {
    return {
      predictionState: "lock_deferred",
      coverageCause: "active_lock_deferred",
      operationalCoverageCause: "system_deferral",
      outcomeQualityState: null,
      reason: incident.lockState.lastDeferralReason,
    };
  }
  return {
    predictionState: "lock_deferred",
    coverageCause: "cron_gap",
    operationalCoverageCause: "cron_gap",
    outcomeQualityState: null,
    reason: "eligible_active_incident_without_public_prediction",
  };
}

export function coverageRowForIncident(
  incident: DdrResolverIncident,
  actual: DdrrActualEventInput | null,
  nowSec: number,
  lineage?: DdrrLineage,
): DdrrV2CoverageInput {
  const state = coverageStateForIncident(incident, actual, nowSec);
  const terminalEvidenceAt = terminalEvidenceAtForEligibility(actual, coverageEligibilityAt(incident));
  return {
    ...baseFieldsForIncident(incident, {}),
    ...sourceOutcome(actual),
    terminalEvidenceAt,
    terminalEvidenceInterval: actual?.terminalEvidenceInterval ?? null,
    terminalEvidencePrecision: actual?.terminalEvidencePrecision ?? null,
    actualEndedAt: actual?.endedAt ?? null,
    terminalEvidenceSourceDate: terminalEvidenceSourceDate(actual),
    failedPublication: null,
    lineage,
    ...state,
  };
}

export function failedPublicationCoverageRow(
  sealed: DdrSealedPublicPrediction,
  incident: DdrResolverIncident,
  actual: DdrrActualEventInput | null,
  payload: Record<string, unknown>,
  lineage?: DdrrLineage,
): DdrrV2CoverageInput {
  const publicationFailed = actual != null && (
    actual.endedAt != null ||
    hasTerminalStatusOrEvidence(actual)
  );
  const predictionState = publicationFailed ? "publication_failed" : "publication_retry_pending";
  return {
    ...baseFieldsForIncident(incident, payload),
    eligibleAt: sealed.eligibleAt,
    ...sourceOutcome(actual),
    terminalEvidenceAt: actual?.terminalEvidenceAt ?? null,
    terminalEvidenceInterval: actual?.terminalEvidenceInterval ?? null,
    terminalEvidencePrecision: actual?.terminalEvidencePrecision ?? null,
    predictionState,
    actualEndedAt: actual?.endedAt ?? null,
    terminalEvidenceSourceDate: terminalEvidenceSourceDate(actual),
    coverageCause: predictionState,
    operationalCoverageCause: predictionState,
    outcomeQualityState: publicationFailed ? "classified" : null,
    reason: publicationFailed
      ? "sealed_prediction_closed_before_first_publication_manifest"
      : "sealed_prediction_not_in_first_publication_manifest",
    lineage,
    failedPublication: {
      publicPredictionId: sealed.id,
      assessmentId: sealed.assessmentId,
      lockedAt: sealed.lockedAt,
      outcomeKind: sealed.outcomeKind,
      rowHash: sealed.rowHash,
      sealedPayloadRedacted: true,
      lastAttemptedAt: sealed.lockedAt,
    },
  };
}

export function buildEffectiveIncidentByKey(incidents: readonly DdrResolverIncident[]): Map<string, DdrResolverIncident> {
  const byKey = new Map(incidents.map((incident) => [incident.incidentKey, incident]));
  const effective = new Map(byKey);
  // The effective entry only replaces the source event, so re-reading its
  // `startedAt` would compare every later alias against the canonical's own
  // start and let array order pick the tail. Track the selected tail instead,
  // ordered strictly by (currentStartedAt, currentEventId) descending like the
  // public projection's `effectiveAliasIncidentKeySql`.
  const bestByCanonical = new Map<string, { startedAt: number; currentEventId: number }>();

  for (const alias of incidents) {
    if (alias.incidentState !== "superseded" || !alias.supersededByIncidentKey) continue;
    const canonical = byKey.get(alias.supersededByIncidentKey);
    if (!canonical || canonical.incidentState === "superseded") continue;
    const best = bestByCanonical.get(canonical.incidentKey)
      ?? { startedAt: canonical.startedAt, currentEventId: canonical.currentEventId };
    if (alias.startedAt < best.startedAt ||
        (alias.startedAt === best.startedAt && alias.currentEventId <= best.currentEventId)) continue;
    bestByCanonical.set(canonical.incidentKey, {
      startedAt: alias.startedAt,
      currentEventId: alias.currentEventId,
    });
    effective.set(canonical.incidentKey, {
      ...canonical,
      eventId: alias.currentEventId,
      currentEventId: alias.currentEventId,
    });
  }

  return effective;
}
