import type { HealthResponse } from "@shared/types/status/public-health";
import type { StatusCause } from "@shared/types/status/core";
import type { StatusResponse } from "@shared/types/status/response";
import { getPollingWindow } from "@/lib/api-query-polling";
import { CRON_1MIN } from "@/lib/cron-intervals";
import { deriveStatusActionRecommendations } from "@/lib/status/action-recommendations";
import { STATUS_CAUSE_SEVERITY_RANK } from "@/lib/status/cause-severity";
import { getAcknowledgedPriceGapNotice, getActivePriceCoverageImpactDetail, getPublicHealthWarningPresentation } from "@/lib/status/public-status";
import { transitionHasPublicImpact } from "@shared/lib/status-public-impact";
import { STATUS_PRIORITY } from "@/lib/status/dashboard-presentation";
import { STATUS_TONE } from "@shared/lib/classification";
import { assessFreshnessTimestampMs } from "@shared/lib/api-freshness-age";
import type {
  DashboardDecision,
  DashboardEvidence,
  DashboardEvidenceState,
  DashboardIssue,
  DashboardIssueGroups,
  DashboardIssueKind,
  DashboardOperatorNextStep,
  DashboardQueryEvidenceState,
  DashboardQuerySync,
} from "@/lib/status/dashboard-types";

const DASHBOARD_POLLING_WINDOW = getPollingWindow(CRON_1MIN);

export const STATUS_DASHBOARD_FRESHNESS_POLICY = Object.freeze({
  producerIntervalMs: CRON_1MIN,
  refetchIntervalMs: DASHBOARD_POLLING_WINDOW.refetchInterval,
  jitterToleranceMs: CRON_1MIN,
  staleAfterMs: DASHBOARD_POLLING_WINDOW.refetchInterval + CRON_1MIN,
});

const ISSUE_KIND_RANK: Record<DashboardIssueKind, number> = {
  impacting: 0,
  warning: 1,
  maintenance: 2,
  watch: 3,
};
const MAINTENANCE_CAUSE_CODES = new Set(["ddr_repair_debt_present", "reserve_sync_history_write_gap"]);
/**
 * By-design informational causes: the condition they describe is reviewed and
 * expected, so they are standing notices rather than triage findings. They stay
 * in `/api/status` causes (and every raw cause history), but never become a
 * dashboard issue, so they neither count as Watch items nor appear in Triage.
 * `active_price_coverage_incomplete` joins them only at info severity with
 * positive health evidence that every missing price is acknowledged or calendar-covered.
 */
const STANDING_NOTICE_CAUSE_CODES = new Set([
  "active_price_coverage_nominal_reference", "reserve_feed_reviews_acknowledged",
  "supply_carry_reviews_acknowledged", "depeg_blind_event_reviews_acknowledged",
]);
const PUBLICATION_CAUSE_CODES = new Set(["stablecoin_publication_incomplete", "stablecoin_publication_unknown"]);
const ACTIVE_PRICE_COVERAGE_CAUSE_CODE = "active_price_coverage_incomplete";
const ACTIVE_PRICE_COVERAGE_CAUSE_CODES = new Set([ACTIVE_PRICE_COVERAGE_CAUSE_CODE, "active_price_coverage_unknown"]);
const MULTI_INSTANCE_CAUSE_CODES = new Set(["cache_warning"]);
const CANARY_CAUSE_CODE_PREFIX = "canary_";

/** Admin-only invariant-canary finding built by `buildCanaryTriageCauses`; never a public-impact code. */
export function isCanaryCause(cause: Pick<StatusCause, "code">): boolean {
  return cause.code.startsWith(CANARY_CAUSE_CODE_PREFIX);
}

export function buildQuerySync({
  key,
  label,
  required,
  hasData,
  updatedAtMs,
  nowMs,
  error,
}: {
  key: DashboardQuerySync["key"];
  label: DashboardQuerySync["label"];
  required: boolean;
  hasData: boolean;
  updatedAtMs: number;
  nowMs: number;
  error: Error | null;
}): DashboardQuerySync {
  const safeUpdatedAtMs = Number.isFinite(updatedAtMs) ? updatedAtMs : 0;
  const ageMs = safeUpdatedAtMs > 0 ? assessFreshnessTimestampMs(nowMs, safeUpdatedAtMs).ageMs : null;
  const ageSec = ageMs == null ? null : Math.floor(ageMs / 1000);
  const isStale = hasData && ageSec != null && ageSec * 1000 > STATUS_DASHBOARD_FRESHNESS_POLICY.staleAfterMs;
  const state: DashboardQueryEvidenceState = !hasData
    ? "unavailable"
    : isStale
      ? "stale"
      : error != null || ageSec == null
        ? "partial"
        : "current";
  return {
    key,
    label,
    required,
    hasData,
    updatedAtMs: safeUpdatedAtMs,
    updatedAtSec: safeUpdatedAtMs > 0 ? Math.floor(safeUpdatedAtMs / 1000) : null,
    ageSec,
    errorMessage: error?.message ?? null,
    state,
    stale: state === "stale",
  };
}

function getIssueIdentity(cause: StatusCause): string {
  const discriminator = cause.metric ?? (MULTI_INSTANCE_CAUSE_CODES.has(cause.code) ? cause.message : "");
  return [cause.layer, cause.code, discriminator].filter(Boolean).join(":");
}

function getIssueKind(cause: StatusCause, publicImpacting: boolean): DashboardIssueKind {
  if (cause.severity === "critical" || publicImpacting) {
    return "impacting";
  }
  if (MAINTENANCE_CAUSE_CODES.has(cause.code)) return "maintenance";
  if (cause.severity === "warning") return "warning";
  return "watch";
}

function getAffectedSurface(cause: StatusCause, publicImpacting: boolean): string {
  if (isCanaryCause(cause)) return "Invariant canary";
  if (ACTIVE_PRICE_COVERAGE_CAUSE_CODES.has(cause.code)) return "Stablecoin prices";
  if (publicImpacting) return "Public service";
  if (PUBLICATION_CAUSE_CODES.has(cause.code)) return "Publication";
  if (cause.layer === "data-quality") return "Data pipeline";
  if (cause.layer === "availability") return "Operator reliability";
  return "Status system";
}

function getIssueImpactLabel(kind: DashboardIssueKind): string {
  if (kind === "impacting") return "Impacting";
  if (kind === "warning") return "Warning";
  if (kind === "maintenance") return "Maintenance debt";
  return "Informational watch";
}

export function buildPublicHealthStatusCauses(healthData: HealthResponse | null | undefined): StatusCause[] {
  if (!healthData) return [];
  const coverage = healthData.activePriceCoverage;
  const warning = healthData.warnings.find((item) => item.startsWith("active-price-coverage-incomplete:"));
  const acknowledgement = getAcknowledgedPriceGapNotice(coverage);
  const alertIds = coverage
    ? (coverage.alertEligibleIds ?? []).filter((id) =>
      !(coverage.acknowledgedGapIds ?? []).includes(id)
      && !(coverage.missingActiveAssets ?? []).find((asset) => asset.stablecoinId === id)?.acknowledgedGap,
    )
    : undefined;
  if ((!warning || alertIds?.length === 0) && acknowledgement) {
    return [{
      code: ACTIVE_PRICE_COVERAGE_CAUSE_CODE,
      layer: "data-quality",
      severity: "info",
      message: acknowledgement,
      metric: "missingActivePrices",
      value: coverage?.missingPriceCount ?? undefined,
      threshold: 1,
    }];
  }
  if (!warning || alertIds?.length === 0) return [];
  const message =
    coverage?.status === "incomplete"
      ? getActivePriceCoverageImpactDetail(coverage)
      : getPublicHealthWarningPresentation(warning, healthData).detail;
  return [{
    code: ACTIVE_PRICE_COVERAGE_CAUSE_CODE,
    layer: "data-quality",
    severity: "warning",
    message,
    metric: "missingActivePrices",
    value: coverage?.missingPriceCount ?? undefined,
    threshold: 1,
  }];
}

type CanaryEvidence = NonNullable<StatusResponse["canaries"]>;

export interface CanaryTriageOptions {
  /** Assessment clock for per-check freshness; without it only the served `staleCount` applies. */
  nowSec?: number;
  /** `sectionErrors.canaries` message: tells a failed read from absent evidence. */
  readError?: string | null;
}

/**
 * `off`/`shadow` publish an empty cohort that still names every active check as
 * missing. Older Workers omit `mode`, so their empty cohort is also treated as
 * disabled; an empty cohort in an enabled mode is a missing-check finding.
 */
function isCanaryCohortDisabled({ mode, totalChecks }: CanaryEvidence): boolean {
  return mode === "off" || mode === "shadow" || (mode == null && totalChecks === 0);
}

function isCanaryCheckStale(check: CanaryEvidence["checks"][string], maxAgeSec: number, nowSec: number | undefined): boolean {
  if (nowSec == null || !Number.isFinite(nowSec) || !Number.isFinite(maxAgeSec) || maxAgeSec <= 0) return false;
  return !(check.observedAt <= nowSec && nowSec - check.observedAt <= maxAgeSec);
}

/**
 * Active invariant-canary findings as Triage-only causes. They are built in the
 * browser from admin `/api/status.canaries` and never enter `causes`, so they
 * carry no status, score or availability authority.
 */
export function buildCanaryTriageCauses(canaries: StatusResponse["canaries"], options: CanaryTriageOptions = {}): StatusCause[] {
  if (canaries == null) {
    const readError = options.readError?.trim();
    return readError ? [{
      code: "canary_read_failed", layer: "data-quality", severity: "warning",
      message: `Invariant canary evidence failed to load: ${readError}`,
    }] : [];
  }
  if (isCanaryCohortDisabled(canaries)) return [];
  const causes: StatusCause[] = [];
  for (const check of Object.values(canaries.checks)) {
    // A failed, unknown or stale execution measured nothing current; the aggregate below reports it.
    if (check.executionStatus !== "completed" || isCanaryCheckStale(check, canaries.maxAgeSec, options.nowSec)) continue;
    if (check.status === "error") {
      causes.push({
        code: "canary_check_error", layer: "data-quality", severity: "critical", metric: check.checkId,
        message: `${check.label}: ${check.error ?? "failed"}`,
      });
    } else if (check.status === "degraded") {
      causes.push({
        code: "canary_check_degraded", layer: "data-quality", severity: "warning", metric: check.checkId,
        message: `${check.label}: ${check.error ?? "degraded"}`,
      });
    }
  }
  const missingCheckIds = canaries.missingCheckIds ?? [];
  if (canaries.totalChecks === 0) {
    causes.push({
      code: "canary_cohort_missing", layer: "data-quality", severity: "critical",
      message: `No invariant canary has a recorded run${missingCheckIds.length > 0 ? ` (${missingCheckIds.length} expected)` : ""}.`,
    });
  } else if (missingCheckIds.length > 0) {
    causes.push({
      code: "canary_cohort_missing", layer: "data-quality", severity: "critical",
      message: `Invariant canaries with no recorded run: ${missingCheckIds.join(", ")}.`,
    });
  }
  const incomplete = describeIncompleteCanaryExecution(canaries, options.nowSec);
  if (incomplete.length > 0) {
    causes.push({
      code: "canary_execution_incomplete", layer: "data-quality", severity: "warning",
      message: `Invariant canary evidence is incomplete: ${incomplete.join(", ")}.`,
    });
  }
  return causes;
}

function describeIncompleteCanaryExecution(canaries: CanaryEvidence, nowSec: number | undefined): string[] {
  const checks = Object.values(canaries.checks);
  // Older Workers omit the execution counts: derive them so unmeasured checks stay visible.
  const failedCount = canaries.failedCount ?? checks.filter((check) => check.executionStatus === "failed").length;
  const unknownExecutionCount = canaries.unknownExecutionCount ?? checks.filter((check) => check.executionStatus == null).length;
  // Every finding withheld as stale must be counted here, whatever the served count says.
  const staleCount = Math.max(
    canaries.staleCount,
    checks.filter((check) => isCanaryCheckStale(check, canaries.maxAgeSec, nowSec)).length,
  );
  return [
    failedCount > 0 ? `${failedCount} failed to run` : null,
    staleCount > 0 ? `${staleCount} stale` : null,
    unknownExecutionCount > 0 ? `${unknownExecutionCount} with unknown execution` : null,
  ].filter((part): part is string => part != null);
}

export interface CanaryTriageSummary {
  /** Triage rows raised by canaries, so the workspace card and the inbox agree. */
  findingCount: number;
  criticalCount: number;
  /** Compact counts for the Reliability card; null without findings. */
  label: string | null;
}

/** Summarizes `buildCanaryTriageCauses` output; pass the same `options` so counts match the rows. */
export function summarizeCanaryTriage(
  canaries: StatusResponse["canaries"],
  causes: readonly StatusCause[],
  options: CanaryTriageOptions = {},
): CanaryTriageSummary {
  if (causes.length === 0) return { findingCount: 0, criticalCount: 0, label: null };
  const countCode = (code: string) => causes.filter((cause) => cause.code === code).length;
  const errors = countCode("canary_check_error");
  const degraded = countCode("canary_check_degraded");
  const missing = canaries?.missingCheckIds?.length ?? 0;
  return {
    findingCount: causes.length,
    criticalCount: causes.filter((cause) => cause.severity === "critical").length,
    label: canaries == null ? "evidence failed to load" : [
      errors > 0 ? `${errors} error` : null,
      degraded > 0 ? `${degraded} degraded` : null,
      countCode("canary_cohort_missing") > 0 ? `${missing > 0 ? missing : "all"} missing` : null,
      ...describeIncompleteCanaryExecution(canaries, options.nowSec),
    ].filter((part) => part != null).join(", "),
  };
}

function isStandingNotice(cause: StatusCause, allMissingPricesReviewed: boolean): boolean {
  // Info also covers new unacknowledged gaps below the persistence threshold.
  return cause.severity === "info" && (STANDING_NOTICE_CAUSE_CODES.has(cause.code)
    || (cause.code === ACTIVE_PRICE_COVERAGE_CAUSE_CODE && allMissingPricesReviewed));
}

export function normalizeStatusIssues(
  causes: StatusResponse["causes"],
  additionalCauses: readonly StatusCause[] = [],
  allMissingPricesReviewed = false,
): DashboardIssue[] {
  const deduped = new Map<string, StatusCause>();
  for (const cause of [...causes.overall, ...causes.availability, ...causes.dataQuality, ...additionalCauses]) {
    const id = getIssueIdentity(cause);
    const existing = deduped.get(id);
    const isRicherActivePriceCause =
      existing != null && cause.code === ACTIVE_PRICE_COVERAGE_CAUSE_CODE && additionalCauses.includes(cause) &&
      STATUS_CAUSE_SEVERITY_RANK[cause.severity] === STATUS_CAUSE_SEVERITY_RANK[existing.severity];
    if (!existing || STATUS_CAUSE_SEVERITY_RANK[cause.severity] < STATUS_CAUSE_SEVERITY_RANK[existing.severity]) {
      deduped.set(id, cause);
    } else if (isRicherActivePriceCause) {
      deduped.set(id, {
        ...existing,
        ...cause,
        metric: cause.metric ?? existing.metric,
        value: cause.value ?? existing.value,
        threshold: cause.threshold ?? existing.threshold,
        runbookUrl: cause.runbookUrl ?? existing.runbookUrl,
      });
    }
  }
  return [...deduped.entries()].flatMap(([id, cause]) => {
    // A standing notice is by-design context, never a triage finding.
    if (isStandingNotice(cause, allMissingPricesReviewed)) return [];
    const publicImpacting = transitionHasPublicImpact([cause]);
    const kind = getIssueKind(cause, publicImpacting);
    return [{ ...cause, id, kind, publicImpacting, affectedSurface: getAffectedSurface(cause, publicImpacting), impactLabel: getIssueImpactLabel(kind) }];
  }).sort((a, b) => {
    const kindDelta = ISSUE_KIND_RANK[a.kind] - ISSUE_KIND_RANK[b.kind];
    if (kindDelta !== 0) return kindDelta;
    const severityDelta = STATUS_CAUSE_SEVERITY_RANK[a.severity] - STATUS_CAUSE_SEVERITY_RANK[b.severity];
    if (severityDelta !== 0) return severityDelta;
    return a.code.localeCompare(b.code);
  });
}

export function groupDashboardIssues(issues: readonly DashboardIssue[]): DashboardIssueGroups {
  return {
    impacting: issues.filter((issue) => issue.kind === "impacting"),
    warnings: issues.filter((issue) => issue.kind === "warning"),
    maintenance: issues.filter((issue) => issue.kind === "maintenance"),
    watches: issues.filter((issue) => issue.kind === "watch"),
  };
}

const EVIDENCE_LABELS: Record<DashboardEvidenceState, string> = {
  current: "Current and complete",
  // A required query that never loaded is a missing source, not a "current"
  // read: the label must not claim currency the state gate cannot prove.
  partial: "Partial evidence",
  stale: "Stale",
  unavailable: "Unavailable",
};

export function buildDashboardEvidence(
  querySyncs: readonly DashboardQuerySync[],
  nowMs: number = Date.now(),
): DashboardEvidence {
  const required = querySyncs.filter((sync) => sync.required);
  const statusSync = required.find((sync) => sync.key === "status");
  const missingLabels = required.filter((sync) => sync.state === "unavailable").map((sync) => sync.label);
  const staleLabels = required.filter((sync) => sync.state === "stale").map((sync) => sync.label);
  const refreshErrorLabels = required.filter((sync) => sync.errorMessage != null).map((sync) => sync.label);
  const allRequiredHaveTimestamps = required.length > 0 && required.every((sync) => sync.updatedAtMs > 0);
  const oldestRequiredSuccessAtMs = allRequiredHaveTimestamps ? Math.min(...required.map((sync) => sync.updatedAtMs)) : null;
  const oldestRequiredAgeSec = oldestRequiredSuccessAtMs == null ? null : Math.max(0, Math.floor((nowMs - oldestRequiredSuccessAtMs) / 1000));
  const state: DashboardEvidenceState =
    statusSync?.state === "unavailable" ? "unavailable" : staleLabels.length > 0 ? "stale" :
      required.some((sync) => sync.state !== "current") ? "partial" : "current";
  return {
    state,
    label: EVIDENCE_LABELS[state],
    requiredQueryCount: required.length,
    currentQueryCount: required.filter((sync) => sync.state === "current").length,
    missingLabels,
    staleLabels,
    refreshErrorLabels,
    oldestRequiredSuccessAtMs,
    oldestRequiredAgeSec,
  };
}

type StatusActionRecommendation = ReturnType<typeof deriveStatusActionRecommendations>[number];
const NEXT_STEP_LABELS: Record<DashboardOperatorNextStep, string> = {
  "no-action": "No action",
  "observe-next-run": "Observe next scheduled run",
  investigate: "Investigate",
  "manual-action": "Manual action recommended",
  "refresh-evidence": "Refresh evidence before acting",
  "action-blocked": "Action blocked",
};

function getDecisionSystemState(adminState: StatusResponse["overallStatus"], publicState: StatusResponse["overallStatus"] | "unknown"): DashboardDecision["systemState"] {
  if (publicState === "unknown") return adminState;
  return STATUS_PRIORITY[publicState] > STATUS_PRIORITY[adminState] ? publicState : adminState;
}

function getSystemSummary(adminState: StatusResponse["overallStatus"], publicState: StatusResponse["overallStatus"] | "unknown"): string {
  if (publicState === "unknown") return `Public service state unknown. Admin state ${adminState}.`;
  if (publicState === adminState) return `Public service ${publicState}.`;
  return `Public service ${publicState}. Admin state ${adminState}.`;
}

export function buildDashboardDecision({ data, healthData, evidence, issueGroups, recommendedActions }: {
  data: StatusResponse;
  healthData: HealthResponse | null | undefined;
  evidence: DashboardEvidence;
  issueGroups: DashboardIssueGroups;
  recommendedActions: readonly StatusActionRecommendation[];
}): DashboardDecision {
  const publicState = healthData?.status ?? "unknown";
  const adminState = data.overallStatus;
  const systemState = getDecisionSystemState(adminState, publicState);
  const recoveryHold = STATUS_PRIORITY[data.overallStatus] > STATUS_PRIORITY[data.rawOverallStatus];
  let nextStep: DashboardOperatorNextStep;
  if (evidence.state === "unavailable") nextStep = "action-blocked";
  else if (evidence.state === "stale" || evidence.state === "partial") nextStep = "refresh-evidence";
  else if (issueGroups.impacting.length > 0 && recommendedActions.length > 0) nextStep = "manual-action";
  else if (issueGroups.impacting.length > 0 || systemState !== "healthy") nextStep = "investigate";
  else if (issueGroups.warnings.length > 0 || recoveryHold) nextStep = "observe-next-run";
  else nextStep = "no-action";
  const systemSummary = getSystemSummary(adminState, publicState);
  const evidenceSummary = `Evidence ${evidence.state === "current" ? "current" : evidence.state}.`;
  let actionSummary = `${NEXT_STEP_LABELS[nextStep]}.`;
  if (nextStep === "refresh-evidence" && evidence.state === "partial") actionSummary = "Refresh missing evidence before deciding.";
  else if (nextStep === "no-action" && issueGroups.maintenance.length > 0) {
    const count = issueGroups.maintenance.length;
    actionSummary = `No immediate action; ${count === 1 ? "one maintenance item is" : `${count} maintenance items are`} queued.`;
  } else if (nextStep === "no-action" && issueGroups.watches.length > 0) {
    actionSummary = `No immediate action; ${issueGroups.watches.length} informational watch${issueGroups.watches.length === 1 ? " remains" : "es remain"}.`;
  } else if (nextStep === "no-action") actionSummary = "No immediate action.";
  return {
    systemState,
    systemLabel: systemState === "unknown" ? "Unknown" : STATUS_TONE[systemState].label,
    publicState,
    adminState,
    evidenceState: evidence.state,
    evidenceLabel: evidence.label,
    nextStep,
    nextStepLabel: NEXT_STEP_LABELS[nextStep],
    summary: `${systemSummary} ${evidenceSummary} ${actionSummary}`,
    hasPublicAdminDivergence: publicState !== "unknown" && publicState !== adminState,
  };
}
