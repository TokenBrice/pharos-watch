"use client";

import { useCallback, useMemo, useState } from "react";
import { useHealth } from "@/hooks/api-hooks";
import { useBoundaryClock } from "@/hooks/use-freshness-boundary";
import { useQuerySlice } from "@/hooks/use-query-slice";
import { useEndpointProbes } from "@/hooks/use-endpoint-probes";
import { useStatus } from "@/hooks/admin-api-hooks";
import { refetchQueryGroup } from "@/lib/query-refetch-group";
import { buildStatusDashboardData } from "@/lib/status/dashboard-composition";
import { STATUS_DASHBOARD_FRESHNESS_POLICY } from "@/lib/status/issue-evidence-model";

const staleAtOffsetMs = (Math.floor(STATUS_DASHBOARD_FRESHNESS_POLICY.staleAfterMs / 1000) + 1) * 1000;

export function useCriticalOpsModel() {
  const statusQuery = useStatus();
  const healthQuery = useHealth();
  const probesQuery = useEndpointProbes({ mode: "critical" });
  const status = useQuerySlice(statusQuery);
  const health = useQuerySlice(healthQuery);
  const probes = useQuerySlice(probesQuery);
  const requiredUpdatedAt = [status.dataUpdatedAt, health.dataUpdatedAt, probes.dataUpdatedAt];
  const [initialNowMs] = useState(Date.now);
  const nowMs = useBoundaryClock(requiredUpdatedAt.filter((ms) => ms > 0).map((ms) => ms + staleAtOffsetMs)) ?? initialNowMs;

  const handleRefresh = useCallback(() => {
    void refetchQueryGroup([statusQuery.refetch, healthQuery.refetch, probesQuery.refetch], {
      warnLabel: "[refetch] Some critical operator evidence failed to refresh",
    });
  }, [healthQuery.refetch, probesQuery.refetch, statusQuery.refetch]);

  const hasCompleteRequiredEvidence =
    status.data != null &&
    health.data != null &&
    probes.data !== undefined &&
    requiredUpdatedAt.every((value) => value > 0);
  const lastUpdated = hasCompleteRequiredEvidence ? Math.min(...requiredUpdatedAt) : 0;
  const initialLoadError = status.data == null && status.error instanceof Error ? status.error : null;
  const backgroundStatusError = status.data != null && status.error instanceof Error ? status.error : null;
  const healthError = health.error instanceof Error ? health.error : null;
  const probesError = probes.error instanceof Error ? probes.error : null;

  const model = useMemo(
    () =>
      status.data
        ? buildStatusDashboardData({
            data: status.data,
            healthData: health.data,
            probes: probes.data,
            probeLabel: "Critical browser probes",
            querySyncs: {
              statusUpdatedAt: status.dataUpdatedAt,
              healthUpdatedAt: health.dataUpdatedAt,
              probesUpdatedAt: probes.dataUpdatedAt,
              historyUpdatedAt: 0,
              requestSourceUpdatedAt: 0,
            },
            nowMs,
            statusError: backgroundStatusError,
            healthError,
            probesError,
            historyError: null,
            requestSourceError: null,
            historyTransitions: undefined,
          })
        : null,
    [backgroundStatusError, health, healthError, nowMs, probes, probesError, status],
  );

  return {
    backgroundStatusError,
    data: status.data,
    handleRefresh,
    healthData: health.data,
    initialLoadError,
    isLoading: status.isLoading,
    lastUpdated,
    model,
    probes: probes.data,
    probesLoading: probes.isLoading,
  };
}
