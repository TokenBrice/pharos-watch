"use client";

import { useCallback, useEffect, useState } from "react";
import { useReleaseMetadata } from "@/hooks/use-release-metadata";
import {
  useAdminActionLog,
  useApiKeyAuditLog,
  useStatus,
  useStatusHistory,
  type StatusHistoryWindow,
} from "@/hooks/admin-api-hooks";
import { refetchQueryGroup } from "@/lib/query-refetch-group";
import {
  DEFAULT_INCIDENT_HISTORY_QUERY,
  buildHistoryEvidence,
  buildIncidentHistoryUrl,
  parseIncidentHistoryQuery,
  type IncidentHistoryFilters,
  type IncidentHistoryQuery,
} from "@/lib/incident-history-view-model";
import { HistorySection } from "../sections/history-section";
import { WorkspaceStatusBoundary } from "../workspace-status-boundary";

export default function HistoryClient() {
  const statusQuery = useStatus();
  const [historyState, setHistoryState] = useState<IncidentHistoryQuery>(DEFAULT_INCIDENT_HISTORY_QUERY);
  const historyQuery = useStatusHistory(historyState.window);
  const releaseMetadataState = useReleaseMetadata();
  const adminActionLogQuery = useAdminActionLog();
  const credentialAuditQuery = useApiKeyAuditLog("global");

  useEffect(() => {
    const syncFromUrl = () => setHistoryState(parseIncidentHistoryQuery(window.location.search));
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);

  const updateHistoryState = useCallback((patch: Partial<IncidentHistoryQuery>) => {
    setHistoryState((current) => {
      const next = { ...current, ...patch };
      window.history.replaceState(window.history.state, "", buildIncidentHistoryUrl(window.location, next));
      return next;
    });
  }, []);

  const setHistoryWindow = useCallback(
    (window: StatusHistoryWindow) => updateHistoryState({ window }),
    [updateHistoryState],
  );
  const setHistoryFilters = useCallback(
    (patch: Partial<IncidentHistoryFilters>) => updateHistoryState(patch),
    [updateHistoryState],
  );
  const handleRefresh = () => {
    void refetchQueryGroup(
      [statusQuery.refetch, historyQuery.refetch, adminActionLogQuery.refetch, credentialAuditQuery.refetch],
      {
        warnLabel: "[refetch] Some incident-history queries failed to refresh",
      },
    );
  };

  return (
    <WorkspaceStatusBoundary
      data={statusQuery.data}
      error={statusQuery.error instanceof Error ? statusQuery.error : null}
      isLoading={statusQuery.isLoading}
      onRetry={handleRefresh}
    >
      {(data) => {
        const hasHistoryData = historyQuery.data != null;
        const historyObservedAt = hasHistoryData ? historyQuery.data.timestamp : null;
        const historyError = historyQuery.error instanceof Error ? historyQuery.error : null;
        const allTransitions = hasHistoryData ? historyQuery.data.transitions : data.timeline;
        const historyEvidence = buildHistoryEvidence({
          historyData: historyQuery.data,
          historyError,
        });
        return (
          <HistorySection
            allTransitions={allTransitions}
            latestTransition={allTransitions[0] ?? null}
            reserveComposition={data.reserveComposition}
            releaseMetadataState={releaseMetadataState}
            workerVersions={data.workerVersions}
            adminActionLog={{
              entries: adminActionLogQuery.data?.entries ?? [],
              error: adminActionLogQuery.error,
              isLoading: adminActionLogQuery.isLoading,
              isFetching: adminActionLogQuery.isFetching,
              onRetry: () => void adminActionLogQuery.refetch(),
            }}
            credentialAudit={{
              entries: credentialAuditQuery.data?.entries ?? [],
              error: credentialAuditQuery.error,
              isLoading: credentialAuditQuery.isLoading,
              isFetching: credentialAuditQuery.isFetching,
              onRetry: () => void credentialAuditQuery.refetch(),
            }}
            nowSeconds={data.timestamp}
            transitionsLast24h={data.summary.transitionsLast24h}
            historyWindow={historyState.window}
            historyFilters={historyState}
            setHistoryWindow={setHistoryWindow}
            setHistoryFilters={setHistoryFilters}
            historyLoading={historyQuery.isLoading}
            onRetryHistory={() => void historyQuery.refetch()}
            historyRetrying={historyQuery.isFetching}
            historyObservedAt={historyObservedAt}
            historyEvidence={historyEvidence}
          />
        );
      }}
    </WorkspaceStatusBoundary>
  );
}
