import type { EndpointProbeResult, HealthResponse } from "@shared/types/status/public-health";
import type { StatusResponse } from "@shared/types/status/response";
import { formatElapsedSeconds } from "@shared/lib/format";
import { OPERATOR_VERDICT_TONE, type OperatorVerdict } from "@shared/lib/classification";
import { getCacheFreshnessRatio, getCacheImpactStatus } from "@shared/lib/cache-health";
import { buildCommsWorkbenchModel, type CommsWorkbenchModel } from "@/lib/comms-workbench-model";
import { deriveStatusActionRecommendations } from "@/lib/status/action-recommendations";
import { STATUS_PRIORITY, getStatusTone } from "@/lib/status/dashboard-presentation";
import { getBlacklistGapStatus } from "@shared/lib/status-thresholds";
import { getPublicHealthWarningPresentation, getPublicMintBurnStatus, resolvePublicProjection } from "@/lib/status/public-status";
import {
  STATUS_DASHBOARD_FRESHNESS_POLICY,
  buildCanaryTriageCauses,
  buildDashboardDecision,
  buildDashboardEvidence,
  buildPublicHealthStatusCauses,
  buildQuerySync,
  groupDashboardIssues,
  isCanaryCause,
  normalizeStatusIssues,
  summarizeCanaryTriage,
  type CanaryTriageOptions,
  type CanaryTriageSummary,
} from "@/lib/status/issue-evidence-model";
import {
  buildBrowserProbeSummary,
  buildDashboardCronGroups,
  countRunningDashboardCrons,
} from "@/lib/status/probe-model";
import type {
  BrowserProbeSummary,
  DashboardCronGroup,
  DashboardEvidence,
  DashboardIssueGroups,
  DashboardNotice,
  DashboardSection,
} from "@/lib/status/dashboard-types";

function buildDashboardNotices({
  evidence,
  hasRetainedProbes,
  statusError,
  healthError,
  probesError,
  historyError,
  requestSourceError,
  publicHealthNeedsCallout,
  healthDiffersFromStatus,
  healthData,
  status,
  timestamp,
  publicationHealth,
  scheduledSlotRunningQueryFailed,
  scheduledSlotEventMarkerQueryFailed,
}: {
  evidence: DashboardEvidence;
  hasRetainedProbes: boolean;
  statusError: Error | null;
  healthError: Error | null;
  probesError: Error | null;
  historyError: Error | null;
  requestSourceError: Error | null;
  publicHealthNeedsCallout: boolean;
  healthDiffersFromStatus: boolean;
  healthData: HealthResponse | null | undefined;
  status: StatusResponse["overallStatus"];
  timestamp: number;
  publicationHealth: StatusResponse["publicationHealth"];
  scheduledSlotRunningQueryFailed: boolean | undefined;
  scheduledSlotEventMarkerQueryFailed: boolean | undefined;
}): DashboardNotice[] {
  const notices: DashboardNotice[] = [];
  if (evidence.state === "stale") {
    const staleLabels = evidence.staleLabels.join(", ");
    const staleAfterSec = STATUS_DASHBOARD_FRESHNESS_POLICY.staleAfterMs / 1000;
    notices.push({
      id: "client-stale",
      title: "Client view is lagging",
      detail: `${staleLabels} are older than the ${staleAfterSec}s polling and jitter budget in this browser. Refresh before treating the dashboard as current.`,
      tone: "warning",
    });
  } else if (evidence.state === "partial" || evidence.state === "unavailable") {
    const affectedLabels = [...new Set([...evidence.missingLabels, ...evidence.refreshErrorLabels])];
    notices.push({
      id: "client-partial",
      title: evidence.state === "unavailable" ? "Dashboard evidence is unavailable" : "Dashboard evidence is incomplete",
      detail: `${affectedLabels.join(", ") || "Required evidence"} ${affectedLabels.length === 1 ? "is" : "are"} unavailable or failed to refresh. Refresh evidence before acting.`,
      tone: "warning",
    });
  }
  if (statusError) notices.push({ id: "status-error", title: "Operator status endpoint failed to refresh", detail: statusError.message, tone: "critical" });
  if (healthError) {
    const hasRetainedHealth = !evidence.missingLabels.includes("Public health");
    notices.push({
      id: "health-error",
      title: hasRetainedHealth ? "Public health refresh failed" : "Public health endpoint unavailable",
      detail: hasRetainedHealth ? `Using the last successful response. ${healthError.message}` : healthError.message,
      tone: "warning",
    });
  }
  if (probesError) {
    notices.push({
      id: "probe-error",
      title: hasRetainedProbes ? "Browser probe refresh failed" : "Browser probe loop unavailable",
      detail: hasRetainedProbes ? `Using the last successful response. ${probesError.message}` : probesError.message,
      tone: "warning",
    });
  }
  if (historyError) notices.push({ id: "history-error", title: "Status history unavailable", detail: historyError.message, tone: "warning" });
  if (requestSourceError) notices.push({ id: "request-source-error", title: "API attribution unavailable", detail: requestSourceError.message, tone: "warning" });
  if (publicHealthNeedsCallout && healthData) {
    const divergence = healthDiffersFromStatus ? `Public /api/health differs from /api/status (${status}). ` : "";
    const reasons = healthData.warnings.map((warning) => getPublicHealthWarningPresentation(warning, healthData).detail);
    const sync = healthData.mintBurn.sync;
    if (getPublicMintBurnStatus(sync, timestamp) !== "healthy" || sync.warning != null || (healthData.mintBurn.majorStaleCount != null && healthData.mintBurn.majorStaleCount > 0)) {
      if (sync.warning) reasons.push(sync.warning);
      if (sync.lastSuccessfulSyncAt != null) reasons.push(`Last successful mint/burn sync ${formatElapsedSeconds(Math.max(0, timestamp - sync.lastSuccessfulSyncAt))} ago.`);
      if (healthData.mintBurn.majorStaleCount != null && healthData.mintBurn.majorStaleCount > 0 && healthData.mintBurn.staleMajorSymbols != null) reasons.push(`Impacted majors: ${healthData.mintBurn.staleMajorSymbols.join(", ")}.`);
    }
    const blacklistComponent = healthData.components?.find((component) => component.id === "blacklist");
    if (healthData.blacklist.missingRatio == null || (blacklistComponent ? blacklistComponent.state !== "operational"
      : getBlacklistGapStatus({ missingRatio: healthData.blacklist.missingRatio }) !== "healthy")) {
      reasons.push(healthData.blacklist.missingAmounts == null ? "Blacklist gap evidence unavailable."
        : `Blacklist gaps tracked by /api/health: ${healthData.blacklist.missingAmounts}.`);
    }
    if (reasons.length === 0) {
      reasons.push(...resolvePublicProjection(healthData).components
        .filter((component) => component.state !== "operational")
        .map((component) => component.summary));
    }
    notices.push({
      id: "public-health",
      title: `Public /api/health reports ${healthData.status}`,
      detail: `${divergence}${[...new Set(reasons)].join(" ") || "The health endpoint did not provide a detailed reason."}`,
      tone: healthData.status === "stale" ? "critical" : healthData.status === "degraded" ? "warning" : "neutral",
    });
  }
  publicationHealth?.failedSurfaces?.forEach((failure, index) => {
    const label = publicationHealth.surfaces[failure.surface]?.label;
    const surfaceLabel = label && label !== failure.surface ? `${label} (${failure.surface})` : failure.surface;
    notices.push({
      id: `publication-failed-${failure.surface}-${failure.code}-${index}`,
      title: `Publication surface failed: ${surfaceLabel}`,
      detail: `${failure.surface} reported ${failure.code}: ${failure.message}`,
      tone: "neutral",
    });
  });
  if (scheduledSlotRunningQueryFailed === true) notices.push({
    id: "scheduled-slot-running-query-failed",
    title: "Scheduled-slot running query failed",
    detail: "Status could not inspect running scheduled slots; stale-slot detection may be incomplete.",
    tone: "neutral",
  });
  if (scheduledSlotEventMarkerQueryFailed === true) notices.push({
    id: "scheduled-slot-event-marker-query-failed",
    title: "Scheduled-slot event-marker query failed",
    detail: "Status could not inspect scheduled-slot event markers; slot-abandonment diagnostics may be incomplete.",
    tone: "neutral",
  });
  return notices;
}

interface DashboardSectionPriority {
  active: boolean;
  severity: number;
  publicImpact: number;
  evidenceRisk: number;
  persistence: number | null;
  count: number | null;
}

function buildSectionPriority({ data, healthData, browserProbeSummary, canaryTriage, issueGroups, evidence, commsModel }: {
  data: StatusResponse;
  canaryTriage: CanaryTriageSummary;
  healthData: HealthResponse | null | undefined;
  browserProbeSummary: BrowserProbeSummary | null;
  issueGroups: DashboardIssueGroups;
  evidence: DashboardEvidence;
  commsModel: CommsWorkbenchModel;
}): Record<DashboardSection["id"], DashboardSectionPriority> {
  const evidencePriority = evidence.state === "stale" || evidence.state === "unavailable" ? 2 : evidence.state === "partial" ? 1 : 0;
  let cachePriority = 0;
  let cacheEvidenceRisk = 0;
  let cacheIssueCount = 0;
  for (const [key, cache] of Object.entries(data.caches)) {
    if (getCacheFreshnessRatio(cache) == null) {
      cacheEvidenceRisk = 1;
      cacheIssueCount += 1;
    } else {
      const priority = STATUS_PRIORITY[getCacheImpactStatus(cache, key)];
      cachePriority = Math.max(cachePriority, priority);
      if (priority > 0) cacheIssueCount += 1;
    }
  }
  const reliabilityStatus = Math.max(
    STATUS_PRIORITY[data.availabilityStatus],
    healthData ? STATUS_PRIORITY[healthData.status] : 0,
    browserProbeSummary && browserProbeSummary.failCount > 0 ? 1 : 0,
    cachePriority,
    canaryTriage.criticalCount > 0 ? STATUS_PRIORITY.stale : canaryTriage.findingCount > 0 ? STATUS_PRIORITY.degraded : 0,
  );
  const { availabilityImpactingConsecutiveCronErrors, availabilityImpactingCronErrors, availabilityImpactingUnhealthyCrons, degradedCrons, watchUnhealthyCrons } = data.summary;
  const cronEvidenceUnavailable = availabilityImpactingConsecutiveCronErrors == null || availabilityImpactingCronErrors == null
    || availabilityImpactingUnhealthyCrons == null || degradedCrons == null || watchUnhealthyCrons == null;
  const cronStatus = availabilityImpactingConsecutiveCronErrors != null && availabilityImpactingConsecutiveCronErrors > 0 ? 2
    : (availabilityImpactingCronErrors != null && availabilityImpactingCronErrors > 0) || (availabilityImpactingUnhealthyCrons != null && availabilityImpactingUnhealthyCrons > 0) ? 1
      : (degradedCrons != null && degradedCrons > 0) || (watchUnhealthyCrons != null && watchUnhealthyCrons > 0) ? 1 : 0;
  const commsStatus = commsModel.delivery.health === "failed" ? 2 : commsModel.delivery.health === "degraded" ? 1 : 0;
  // Canary findings are data-quality causes owned by the Reliability card.
  const pipelineIssues = [...issueGroups.impacting, ...issueGroups.warnings, ...issueGroups.maintenance]
    .filter((issue) => issue.layer === "data-quality" && !isCanaryCause(issue));
  const quality = data.dataQuality;
  const pipelineEvidenceUnavailable = quality == null || quality.stablecoinsCacheStatus === "error"
    || quality.blacklistGapStatus === "failed" || quality.onchainSupplyQueryStatus !== "ok"
    || quality.onchainSupplyMonitoring !== "active";
  return {
    pipeline: {
      active: STATUS_PRIORITY[data.dataQualityStatus] > 0 || pipelineIssues.length > 0 || pipelineEvidenceUnavailable,
      severity: STATUS_PRIORITY[data.dataQualityStatus],
      publicImpact: pipelineIssues.some((issue) => issue.publicImpacting) ? 1 : 0,
      evidenceRisk: pipelineEvidenceUnavailable ? 1 : 0,
      persistence: 0,
      count: pipelineIssues.length,
    },
    crons: {
      active: cronStatus > 0 || cronEvidenceUnavailable,
      severity: cronStatus,
      publicImpact: (availabilityImpactingUnhealthyCrons != null && availabilityImpactingUnhealthyCrons > 0) || (availabilityImpactingCronErrors != null && availabilityImpactingCronErrors > 0) ? 1 : 0,
      evidenceRisk: cronEvidenceUnavailable ? 1 : 0,
      persistence: availabilityImpactingConsecutiveCronErrors,
      count: availabilityImpactingUnhealthyCrons == null || availabilityImpactingCronErrors == null || degradedCrons == null || watchUnhealthyCrons == null
        ? null : availabilityImpactingUnhealthyCrons + availabilityImpactingCronErrors + degradedCrons + watchUnhealthyCrons,
    },
    reliability: {
      active: reliabilityStatus > 0 || evidencePriority > 0 || cacheEvidenceRisk > 0,
      severity: reliabilityStatus,
      publicImpact: cachePriority > 0 || data.availabilityStatus !== "healthy" || (healthData != null && healthData.status !== "healthy") || (browserProbeSummary?.failCount ?? 0) > 0 ? 1 : 0,
      evidenceRisk: Math.max(evidencePriority, cacheEvidenceRisk),
      persistence: 0,
      count: availabilityImpactingCronErrors == null ? null : cacheIssueCount + (browserProbeSummary?.failCount ?? 0) + availabilityImpactingCronErrors + canaryTriage.findingCount,
    },
    comms: {
      active: commsModel.delivery.health !== "healthy",
      severity: commsStatus,
      publicImpact: commsModel.delivery.health === "failed" ? 1 : 0,
      evidenceRisk: commsModel.delivery.health === "unknown" ? 2 : 0,
      persistence: commsModel.delivery.oldestBacklogAgeSec ?? 0,
      count: commsModel.delivery.pendingDeliveries ?? 0,
    },
  };
}

function compareSectionPriority(left: DashboardSectionPriority, right: DashboardSectionPriority): number {
  const leftTuple = [left.severity, left.publicImpact, left.evidenceRisk, left.persistence, left.count];
  const rightTuple = [right.severity, right.publicImpact, right.evidenceRisk, right.persistence, right.count];
  for (let index = 0; index < leftTuple.length; index += 1) {
    const delta = (rightTuple[index] ?? 0) - (leftTuple[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function buildAttentionSections(sections: readonly DashboardSection[], sectionPriority: Record<DashboardSection["id"], DashboardSectionPriority>): DashboardSection[] {
  const sectionOrder: Array<DashboardSection["id"]> = ["pipeline", "crons", "reliability", "comms"];
  return sections.filter((section) => sectionPriority[section.id].active).sort((a, b) => {
    const priorityDelta = compareSectionPriority(sectionPriority[a.id], sectionPriority[b.id]);
    return priorityDelta !== 0 ? priorityDelta : sectionOrder.indexOf(a.id) - sectionOrder.indexOf(b.id);
  });
}

/** "Workspaces with findings" values speak the operator verdict vocabulary; OK and zero stay muted. */
function verdictValue(verdict: OperatorVerdict, count?: number): Pick<DashboardSection, "value" | "valueClassName"> {
  const tone = OPERATOR_VERDICT_TONE[verdict];
  return { value: count == null ? tone.label : `${count} ${tone.label.toLowerCase()}`, valueClassName: tone.text };
}

const STATUS_VERDICT = { healthy: "ok", degraded: "watch", stale: "act" } as const satisfies Record<StatusResponse["overallStatus"], OperatorVerdict>;

function buildDashboardSections({ data, browserProbeSummary, canaryTriage, cronGroups, runningCrons, commsModel }: {
  data: StatusResponse;
  canaryTriage: CanaryTriageSummary;
  browserProbeSummary: BrowserProbeSummary | null;
  cronGroups: DashboardCronGroup[];
  runningCrons: number;
  commsModel: CommsWorkbenchModel;
}): DashboardSection[] {
  const impactingCrons = data.summary.availabilityImpactingUnhealthyCrons;
  const watchCrons = data.summary.watchUnhealthyCrons;
  const delivery = commsModel.delivery;
  const reliabilityWatchCount = (browserProbeSummary?.failCount ?? 0) + canaryTriage.findingCount;
  const quality = data.dataQuality;
  const pipelineSummary = quality == null ? "Data-quality evidence unavailable" : [
    quality.stablecoinsCacheStatus === "error"
      ? "Price coverage unavailable" : `${quality.missingPrices} missing prices`,
    quality.onchainSupplyQueryStatus !== "ok" || quality.onchainSupplyMonitoring !== "active"
      ? "On-chain feed evidence unavailable" : `${quality.staleOnchainSupply} stale on-chain feeds`,
    quality.blacklistGapStatus === "failed"
      ? "Blacklist gap evidence unavailable" : `${quality.blacklistMissingAmounts} blacklist gaps`,
  ].join(", ");
  return [
    { id: "pipeline", title: "Pipeline", ...verdictValue(STATUS_VERDICT[data.dataQualityStatus]), summary: pipelineSummary },
    {
      id: "reliability", title: "Reliability",
      ...(canaryTriage.criticalCount > 0
        ? verdictValue("act", canaryTriage.criticalCount)
        : reliabilityWatchCount > 0
          ? verdictValue("watch", reliabilityWatchCount)
          : browserProbeSummary == null
            ? verdictValue("unavailable")
            : verdictValue("ok")),
      summary: `${canaryTriage.label ? `Canaries: ${canaryTriage.label}; ` : ""}${data.summary.availabilityImpactingCronErrors ?? "unavailable"} impacting cron errors, ${browserProbeSummary ? `browser probes: ${browserProbeSummary.degradedCount} degraded, ${browserProbeSummary.staleCount} stale` : "browser probe result unknown"}, worst cache ${data.summary.worstCacheRatio == null ? "unavailable" : `${data.summary.worstCacheRatio.toFixed(2)}x`}`,
    },
    {
      id: "crons", title: "Crons",
      ...(impactingCrons == null
        ? verdictValue("unavailable")
        : impactingCrons > 0
          ? verdictValue("act", impactingCrons)
          : watchCrons != null && watchCrons > 0
            ? verdictValue("watch", watchCrons)
            : verdictValue("ok")),
      summary: `${cronGroups.length} groups, ${watchCrons ?? "unavailable"} watch unhealthy, ${data.summary.degradedCrons ?? "unavailable"} degraded jobs, ${runningCrons} running now${data.summary.cronHistoryUnavailableReason ? `; cron history unavailable (${data.summary.cronHistoryUnavailableReason})` : ""}`,
    },
    {
      id: "comms", title: "Comms",
      ...(delivery.health === "unknown"
        ? verdictValue("unavailable")
        : delivery.health === "failed"
          ? verdictValue("act")
          : delivery.health === "degraded"
            ? verdictValue("watch")
            : verdictValue("ok")),
      summary: `${delivery.healthReason} ${commsModel.audience.deliverableChats == null ? "Eligible alert audience unknown." : `Eligible alert audience: ${commsModel.audience.deliverableChats} chats (not a delivery count).`}`,
    },
  ];
}

interface BuildStatusDashboardOptions {
  data: StatusResponse;
  healthData: HealthResponse | null | undefined;
  probes: EndpointProbeResult[] | undefined;
  probeLabel?: string;
  querySyncs: { statusUpdatedAt: number; healthUpdatedAt: number; probesUpdatedAt: number; historyUpdatedAt: number; requestSourceUpdatedAt: number };
  nowMs: number;
  statusError?: Error | null;
  healthError: Error | null;
  probesError: Error | null;
  historyError: Error | null;
  requestSourceError: Error | null;
  historyTransitions: StatusResponse["timeline"] | undefined;
}

export function buildStatusDashboardData({ data, healthData, probes, probeLabel = "Browser probes", querySyncs, nowMs, statusError = null, healthError, probesError, historyError, requestSourceError, historyTransitions }: BuildStatusDashboardOptions) {
  const syncDetails = [
    buildQuerySync({ key: "status", label: "Status API", required: true, hasData: true, updatedAtMs: querySyncs.statusUpdatedAt, nowMs, error: statusError }),
    buildQuerySync({ key: "health", label: "Public health", required: true, hasData: healthData != null, updatedAtMs: querySyncs.healthUpdatedAt, nowMs, error: healthError }),
    buildQuerySync({ key: "probes", label: probeLabel, required: true, hasData: probes !== undefined, updatedAtMs: querySyncs.probesUpdatedAt, nowMs, error: probesError }),
    buildQuerySync({ key: "history", label: "Status history", required: false, hasData: historyTransitions !== undefined || querySyncs.historyUpdatedAt > 0, updatedAtMs: querySyncs.historyUpdatedAt, nowMs, error: historyError }),
    buildQuerySync({ key: "requestSource", label: "API attribution", required: false, hasData: querySyncs.requestSourceUpdatedAt > 0, updatedAtMs: querySyncs.requestSourceUpdatedAt, nowMs, error: requestSourceError }),
  ];
  const evidence = buildDashboardEvidence(syncDetails, nowMs);
  const browserProbeSummary = buildBrowserProbeSummary(probes, querySyncs.probesUpdatedAt);
  const cronGroups = buildDashboardCronGroups(data);
  const runningCrons = countRunningDashboardCrons(data);
  const healthDiffersFromStatus = healthData != null && healthData.status !== data.overallStatus;
  const publicHealthNeedsCallout = healthData != null && (healthData.status !== "healthy" || healthDiffersFromStatus);
  const recommendedActions = deriveStatusActionRecommendations({ causes: data.causes, crons: data.crons });
  const coverage = healthData?.activePriceCoverage;
  const allMissingPricesReviewed = coverage != null && coverage.missingActiveIds.length > 0
    && coverage.missingActiveIds.every((id) => coverage.acknowledgedGapIds?.includes(id) || coverage.scheduledClosureGapIds?.includes(id));
  const canaryReadError = data.sectionErrors?.canaries;
  const canaryOptions: CanaryTriageOptions = {
    nowSec: data.timestamp,
    readError: canaryReadError ? canaryReadError.message.trim() || canaryReadError.code : null,
  };
  const canaryCauses = buildCanaryTriageCauses(data.canaries, canaryOptions);
  const canaryTriage = summarizeCanaryTriage(data.canaries, canaryCauses, canaryOptions);
  const issueGroups = groupDashboardIssues(normalizeStatusIssues(
    data.causes, [...buildPublicHealthStatusCauses(healthData), ...canaryCauses], allMissingPricesReviewed,
  ));
  const decision = buildDashboardDecision({ data, healthData, evidence, issueGroups, recommendedActions });
  const overallTone = decision.systemState === "unknown" ? getStatusTone(data.overallStatus) : getStatusTone(decision.systemState);
  const notices = buildDashboardNotices({
    hasRetainedProbes: !evidence.missingLabels.includes(probeLabel),
    evidence, statusError, healthError, probesError, historyError, requestSourceError, publicHealthNeedsCallout,
    healthDiffersFromStatus, healthData, status: data.overallStatus, timestamp: data.timestamp,
    publicationHealth: data.publicationHealth,
    scheduledSlotRunningQueryFailed: data.summary.scheduledSlotRunningQueryFailed,
    scheduledSlotEventMarkerQueryFailed: data.summary.scheduledSlotEventMarkerQueryFailed,
  });
  const commsModel = buildCommsWorkbenchModel({ telegramBot: data.telegramBot, dispatchCron: data.crons["dispatch-telegram-alerts"], sectionError: data.sectionErrors.telegramBot, nowSeconds: data.timestamp });
  const sectionPriority = buildSectionPriority({ data, healthData, browserProbeSummary, canaryTriage, issueGroups, evidence, commsModel });
  const attentionSections = buildAttentionSections(buildDashboardSections({ data, browserProbeSummary, canaryTriage, cronGroups, runningCrons, commsModel }), sectionPriority);
  return {
    attentionSections,
    browserProbeSummary,
    clientDataStale: evidence.state !== "current",
    decision,
    evidence,
    freshnessFloorMs: evidence.oldestRequiredSuccessAtMs,
    healthDiffersFromStatus,
    latestTransition: (historyTransitions ?? data.timeline)[0] ?? null,
    notices,
    issueGroups,
    overallTone,
    querySyncs: syncDetails,
    recommendedActions,
    statusHoldingAge: data.state == null ? null : Math.max(0, data.timestamp - data.state.lastChangedAt),
  };
}
