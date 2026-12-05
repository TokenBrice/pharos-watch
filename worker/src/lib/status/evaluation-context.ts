import type {
  DataQuality,
  StatusResponse,
} from "@shared/types/status";
import { unavailableReserveComposition } from "@shared/lib/status-reserve-composition";
import { computeReserveCompositionOverview } from "../live-reserves/store";
import { resolveScheduledSlotPolicy } from "../scheduled-slot-policy";
import type { PublicHealthAssessment } from "../public-health-assessment";
import type { CronHealthSnapshot } from "./cron-health";
import {
  emptyReserveComposition,
  getDatasetFreshness,
} from "./derived-data";
import { getTelegramBotStats } from "./telegram-bot-stats";
import { evaluateReserveCompositionStatus } from "./evaluation-rules";
import {
  assessOnchainDataQuality,
  type OnchainDataQualityAssessment,
} from "./onchain-data-quality";
import { getStatusSectionMessage } from "./section-errors";
import { logWorkerEvent } from "../structured-log";
import { isD1ResourceWindowError, isRetriableD1OverloadError } from "../d1-overload-retry";

/**
 * Closed vocabulary for a failed reserve overview read. Operators can attribute
 * `reserve_composition_query_failed` from cron metadata; raw error text stays
 * in Worker logs and never reaches a public payload.
 */
export type ReserveCompositionQueryErrorClass =
  | "d1-resource-window"
  | "d1-overloaded"
  | "d1-error"
  | "invalid-evidence"
  | "unknown";

export function classifyReserveCompositionQueryError(error: unknown): ReserveCompositionQueryErrorClass {
  if (isD1ResourceWindowError(error)) return "d1-resource-window";
  if (isRetriableD1OverloadError(error)) return "d1-overloaded";
  if (String(error).includes("D1_ERROR")) return "d1-error";
  const name = error instanceof Error ? error.name : null;
  return name === "ZodError" || name === "SyntaxError" ? "invalid-evidence" : "unknown";
}

export interface SupplementalStatusSections {
  sectionErrors: StatusResponse["sectionErrors"];
  telegramBot: StatusResponse["telegramBot"];
  datasetFreshness: StatusResponse["datasetFreshness"];
  reserveComposition: StatusResponse["reserveComposition"];
  reserveCompositionQueryFailed: boolean;
  /** Set only with `reserveCompositionQueryFailed`; self-check metadata only. */
  reserveCompositionQueryErrorClass: ReserveCompositionQueryErrorClass | null;
}

export async function loadSupplementalStatusSections(
  db: D1Database,
  now: number,
): Promise<SupplementalStatusSections> {
  const sectionErrors: StatusResponse["sectionErrors"] = {};
  let telegramBot: StatusResponse["telegramBot"] = null;
  try {
    telegramBot = await getTelegramBotStats(db, now);
  } catch (err) {
    logWorkerEvent({
      scope: "status",
      level: "warn",
      event: "telegram_bot_stats_unavailable",
      route: "status",
      source: "telegram",
      message: "Telegram bot stats unavailable",
      error: err,
    });
    sectionErrors.telegramBot = {
      code: "telegram_bot_stats_query_failed",
      message: getStatusSectionMessage("telegramBot"),
    };
  }

  const datasetFreshness = await getDatasetFreshness(db);
  let reserveComposition: StatusResponse["reserveComposition"] = emptyReserveComposition();
  let reserveCompositionQueryFailed = false;
  let reserveCompositionQueryErrorClass: ReserveCompositionQueryErrorClass | null = null;
  try {
    const reserveOverviewData = await computeReserveCompositionOverview(db, now, resolveScheduledSlotPolicy("fourHourlyReserveSync"));
    const reserveAssessment = evaluateReserveCompositionStatus({
      ...emptyReserveComposition(),
      ...reserveOverviewData,
    });
    reserveComposition = {
      ...reserveOverviewData,
      status: reserveAssessment.status,
      freshCoverageRatio: reserveAssessment.freshCoverageRatio,
      authoritativeFreshCoverageRatio: reserveAssessment.authoritativeFreshCoverageRatio,
    };
  } catch (err) {
    reserveCompositionQueryFailed = true;
    reserveCompositionQueryErrorClass = classifyReserveCompositionQueryError(err);
    reserveComposition = unavailableReserveComposition();
    logWorkerEvent({
      scope: "status",
      level: "warn",
      event: "reserve_composition_overview_unavailable",
      route: "status",
      source: "reserve_composition",
      message: "Reserve composition overview unavailable",
      metadata: { errorClass: reserveCompositionQueryErrorClass },
      error: err,
    });
    sectionErrors.reserveComposition = {
      code: "reserve_composition_query_failed",
      message: getStatusSectionMessage("reserveComposition"),
    };
  }

  return {
    sectionErrors,
    telegramBot,
    datasetFreshness,
    reserveComposition,
    reserveCompositionQueryFailed,
    reserveCompositionQueryErrorClass,
  };
}

export interface StatusAssessmentInputs {
  missingPriceRatio: number;
  blacklistMissingRatio: number;
  blacklistRecentMissing: number;
  hasActiveOnchainMonitor: boolean;
  onchainAssessment: OnchainDataQualityAssessment;
}

export function deriveStatusAssessmentInputs(
  dataQuality: DataQuality,
  blacklistMetrics?: PublicHealthAssessment["blacklistMetrics"],
): StatusAssessmentInputs {
  const missingPriceRatio =
    dataQuality.totalStablecoins > 0 ? dataQuality.missingPrices / dataQuality.totalStablecoins : 0;
  const hasActiveOnchainMonitor = dataQuality.onchainSupplyMonitoring === "active";
  const trackedOnchainCoins = hasActiveOnchainMonitor ? dataQuality.onchainSupplyTrackedCoins : 0;
  const onchainAssessment = assessOnchainDataQuality({
    monitoring: dataQuality.onchainSupplyMonitoring,
    trackedCoins: trackedOnchainCoins,
    staleSupply: hasActiveOnchainMonitor ? dataQuality.staleOnchainSupply : 0,
    staleRatio: hasActiveOnchainMonitor ? dataQuality.onchainStaleRatio : 0,
    divergences: hasActiveOnchainMonitor ? dataQuality.onchainSupplyDivergences : 0,
    divergenceRatio: hasActiveOnchainMonitor ? dataQuality.onchainDivergenceRatio : 0,
  });

  return {
    missingPriceRatio,
    blacklistMissingRatio: blacklistMetrics
      ? (blacklistMetrics.totalEvents > 0 ? blacklistMetrics.classificationMissingAmounts / blacklistMetrics.totalEvents : 0)
      : dataQuality.blacklistMissingRatio,
    blacklistRecentMissing: blacklistMetrics?.classificationWatchCount ?? dataQuality.blacklistRecentMissingAmounts,
    hasActiveOnchainMonitor,
    onchainAssessment,
  };
}

function countDiagnosticIssues(input: {
  publicHealth: PublicHealthAssessment;
  dataQuality: DataQuality;
  reserveCompositionQueryFailed: boolean;
  cronHistoryQueryFailed: boolean;
  cronProgressQueryFailed: boolean;
  cronLeaseQueryFailed: boolean;
  scheduledSlotRunningQueryFailed?: boolean;
  scheduledSlotEventMarkerQueryFailed?: boolean;
  cronBudgetSurfaceTelemetryQueryFailed?: boolean;
}): number {
  let count = input.publicHealth.cacheFailures.length;
  if (input.publicHealth.mintBurnQueryError) count += 1;
  if (input.publicHealth.circuitQueryError) count += 1;
  if (input.cronHistoryQueryFailed) count += 1;
  if (input.cronProgressQueryFailed) count += 1;
  if (input.cronLeaseQueryFailed) count += 1;
  if (input.scheduledSlotRunningQueryFailed) count += 1;
  if (input.scheduledSlotEventMarkerQueryFailed) count += 1;
  if (input.cronBudgetSurfaceTelemetryQueryFailed) count += 1;
  if (input.reserveCompositionQueryFailed) count += 1;
  count += input.dataQuality.sourceFailures.filter((failure) => failure.source !== "stablecoins-cache").length;
  return count;
}

export function countStatusDiagnosticIssues(input: {
  publicHealth: PublicHealthAssessment;
  dataQuality: DataQuality;
  reserveCompositionQueryFailed: boolean;
  cronHealth: CronHealthSnapshot;
  cronBudgetSurfaceTelemetryQueryFailed?: boolean;
}): number {
  return countDiagnosticIssues({
    publicHealth: input.publicHealth,
    dataQuality: input.dataQuality,
    reserveCompositionQueryFailed: input.reserveCompositionQueryFailed,
    cronHistoryQueryFailed: input.cronHealth.cronHistoryQueryFailed,
    cronProgressQueryFailed: input.cronHealth.cronProgressQueryFailed,
    cronLeaseQueryFailed: input.cronHealth.cronLeaseQueryFailed,
    scheduledSlotRunningQueryFailed: input.cronHealth.scheduledSlots.queryFailed,
    scheduledSlotEventMarkerQueryFailed: input.cronHealth.scheduledSlotEventMarkerQueryFailed,
    cronBudgetSurfaceTelemetryQueryFailed: input.cronBudgetSurfaceTelemetryQueryFailed,
  });
}

function getScheduledSlotSectionErrorCode(
  cronHealth: CronHealthSnapshot,
): string | null {
  const runningQueryFailed = cronHealth.scheduledSlots.queryFailed;
  const eventMarkerQueryFailed = cronHealth.scheduledSlotEventMarkerQueryFailed;
  if (runningQueryFailed && eventMarkerQueryFailed) return "scheduled_slot_queries_failed";
  if (runningQueryFailed) return "scheduled_slot_running_query_failed";
  if (eventMarkerQueryFailed) return "scheduled_slot_event_marker_query_failed";
  return null;
}

export function applyCronHealthSectionErrors(
  sectionErrors: StatusResponse["sectionErrors"],
  cronHealth: CronHealthSnapshot,
): void {
  if (cronHealth.cronHistoryQueryFailed) {
    sectionErrors.crons = {
      code: "cron-history-read-failed",
      message: getStatusSectionMessage("crons"),
    };
  } else {
    delete sectionErrors.crons;
  }
  const scheduledSlotErrorCode = getScheduledSlotSectionErrorCode(cronHealth);
  if (scheduledSlotErrorCode) {
    sectionErrors.scheduledSlots = {
      code: scheduledSlotErrorCode,
      message: getStatusSectionMessage("scheduledSlots"),
    };
  }
}
