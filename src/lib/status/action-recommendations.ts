import { getStatusPageActions } from "@shared/lib/api-endpoints/status";
import type { StatusPageAction } from "@shared/lib/api-endpoints/definitions";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import type { StatusCause } from "@shared/types/status/core";
import type { StatusResponse } from "@shared/types/status/response";
import { STATUS_CAUSE_SEVERITY_RANK } from "@/lib/status/cause-severity";
import { countConsecutiveStatus } from "@/lib/status/cron-run-utils";

const ACTION_BY_PATH = new Map<string, StatusPageAction>(
  getStatusPageActions().map((action) => [action.path, action]),
);

const CAUSE_ACTION_PATHS: Partial<Record<string, readonly string[]>> = {
  blacklist_gaps_degraded: [
    "/api/debug-sync-state",
    "/api/remediate-blacklist-amount-gaps",
  ],
  blacklist_gaps_stale: [
    "/api/debug-sync-state",
    "/api/remediate-blacklist-amount-gaps",
  ],
} as const;

const CRON_ACTION_PATHS: Partial<Record<string, readonly string[]>> = {
  "sync-blacklist": ["/api/reset-blacklist-sync"],
  "compute-dews": ["/api/backfill-dews"],
  "daily-digest": ["/api/trigger-digest"],
} as const;

export interface StatusActionRecommendation {
  action: StatusPageAction;
  reason: string;
  severity: StatusCause["severity"];
  source: "cause" | "cron";
  sourceKey: string;
}

function getAction(path: string): StatusPageAction | null {
  return ACTION_BY_PATH.get(path) ?? null;
}

/** Catalog actions that repair a cron job's output, regardless of its impact tier. */
export function getActionsForCronJob(job: string): StatusPageAction[] {
  return (CRON_ACTION_PATHS[job] ?? [])
    .map((path) => getAction(path))
    .filter((action): action is StatusPageAction => action != null);
}

export function getRecommendedActionsForCause(cause: StatusCause): StatusPageAction[] {
  return (CAUSE_ACTION_PATHS[cause.code] ?? [])
    .map((path) => getAction(path))
    .filter((action): action is StatusPageAction => action != null);
}

function pushRecommendation(
  recommendations: Map<string, StatusActionRecommendation>,
  next: StatusActionRecommendation,
): void {
  const existing = recommendations.get(next.action.path);
  if (!existing || STATUS_CAUSE_SEVERITY_RANK[next.severity] < STATUS_CAUSE_SEVERITY_RANK[existing.severity]) {
    recommendations.set(next.action.path, next);
  }
}

export function deriveStatusActionRecommendations(
  status: Pick<StatusResponse, "causes" | "crons">,
): StatusActionRecommendation[] {
  const recommendations = new Map<string, StatusActionRecommendation>();

  for (const cause of status.causes.overall) {
    if (cause.severity === "info") continue;
    for (const action of getRecommendedActionsForCause(cause)) {
      pushRecommendation(recommendations, {
        action,
        reason: cause.message,
        severity: cause.severity,
        source: "cause",
        sourceKey: cause.code,
      });
    }
  }

  for (const [job, cron] of Object.entries(status.crons)) {
    if (cron.healthy !== false) continue;
    if (getCronJobMeta(job)?.statusImpact !== "critical") continue;

    const actions = CRON_ACTION_PATHS[job] ?? [];
    const jobMeta = getCronJobMeta(job);
    const errorStreak = countConsecutiveStatus(cron.runs, "error");
    const skippedStreak = countConsecutiveStatus(cron.runs, "skipped_locked");
    const reason = errorStreak > 0
      ? `${jobMeta?.label ?? job} has ${errorStreak} consecutive error run(s).`
      : skippedStreak > 0
        ? `${jobMeta?.label ?? job} has ${skippedStreak} consecutive lease-skipped run(s).`
        : `${jobMeta?.label ?? job} is stale or missing recent runs.`;

    for (const path of actions) {
      const action = getAction(path);
      if (!action) continue;
      pushRecommendation(recommendations, {
        action,
        reason,
        severity: errorStreak > 0 ? "critical" : "warning",
        source: "cron",
        sourceKey: job,
      });
    }
  }

  return [...recommendations.values()]
    .sort((a, b) => {
      if (STATUS_CAUSE_SEVERITY_RANK[a.severity] !== STATUS_CAUSE_SEVERITY_RANK[b.severity]) {
        return STATUS_CAUSE_SEVERITY_RANK[a.severity] - STATUS_CAUSE_SEVERITY_RANK[b.severity];
      }
      return a.action.label.localeCompare(b.action.label);
    })
    .slice(0, 6);
}
