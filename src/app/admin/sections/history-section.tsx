import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { formatElapsedSeconds } from "@shared/lib/format";
import type { StatusResponse } from "@shared/types/status/response";
import { OperationalActivity, type OperationalActivityProps } from "@/components/status/operational-activity";
import { TransitionTimeline } from "@/components/status/transition-timeline";
import { StatusSection, SummaryBadge } from "@/components/status/page-primitives";
import type { ReleaseMetadataState } from "@/hooks/use-release-metadata";
import type { StatusHistoryWindow } from "@/hooks/admin-api-hooks";
import {
  findFirstDegradationAfter,
  type IncidentHistoryFilters,
} from "@/lib/incident-history-view-model";
import { formatTimestampSeconds, formatTransitionLabel } from "@/lib/status-dashboard-model";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";

export interface HistorySectionProps {
  allTransitions: StatusResponse["timeline"];
  latestTransition: StatusResponse["timeline"][number] | null;
  reserveComposition: StatusResponse["reserveComposition"];
  releaseMetadataState: ReleaseMetadataState;
  workerVersions: StatusResponse["workerVersions"];
  adminActionLog: OperationalActivityProps["adminActions"];
  credentialAudit: OperationalActivityProps["credentialAudit"];
  nowSeconds: number;
  transitionsLast24h: number | null;
  historyWindow: StatusHistoryWindow;
  historyFilters: IncidentHistoryFilters;
  setHistoryWindow: (window: StatusHistoryWindow) => void;
  setHistoryFilters: (patch: Partial<IncidentHistoryFilters>) => void;
  historyLoading: boolean;
  onRetryHistory?: () => void;
  historyRetrying?: boolean;
  /** The retained history response's own timestamp; used as the timeline clock only while the read is stale. */
  historyObservedAt?: number | null;
  historyEvidence: {
    source: "history" | "status-fallback";
    state: "loading" | "ready" | "stale" | "error";
    completeness: "complete" | "truncated" | "unknown";
    message: string;
  };
}

function PagesReleaseCorrelation({
  transitions,
  releaseMetadataState,
  nowSeconds,
  historyComplete,
  historyCoverage,
}: {
  transitions: StatusResponse["timeline"];
  releaseMetadataState: ReleaseMetadataState;
  nowSeconds: number;
  historyComplete: boolean;
  historyCoverage: "complete" | "truncated" | "unknown" | "status-fallback";
}) {
  const release = releaseMetadataState.metadata;
  const firstDegrade = findFirstDegradationAfter(transitions, release?.createdAtSec ?? null);
  const releaseAgeSeconds = assessFreshnessTimestamp(nowSeconds, release?.createdAtSec).ageSeconds;

  return (
    <section aria-labelledby="pages-deployment-title" className="min-w-0 space-y-3">
      <div>
        <h4 id="pages-deployment-title" className="text-sm font-semibold text-foreground">
          Pages deployment
        </h4>
        <p className="mt-1 text-xs text-muted-foreground">Static UI release marker from `/__pharos_release.json`.</p>
      </div>
      {releaseMetadataState.status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading Pages release marker...</p>
      ) : !release ? (
        <div className="border-l-2 border-border pl-3 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">Pages correlation unavailable</p>
          <p>The release marker is not available in this environment.</p>
        </div>
      ) : (
        <>
          <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-muted-foreground">Commit</dt>
              <dd className="break-all font-mono text-foreground">{release.commit?.slice(0, 12) ?? "Unknown"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">Run</dt>
              <dd className="break-all font-mono text-foreground">{release.runId ?? "Unknown"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">Released</dt>
              <dd className="break-words text-foreground">
                {release.createdAtSec == null
                  ? "Unknown"
                  : releaseAgeSeconds == null
                    ? "clock skewed"
                    : `${formatElapsedSeconds(releaseAgeSeconds)} ago`}
              </dd>
            </div>
          </dl>
          <div className="border-l-2 border-border pl-3 text-sm">
            {release.createdAtSec == null ? (
              <p className="text-muted-foreground">
                Pages transition correlation is Unknown because release time is missing.
              </p>
            ) : firstDegrade ? (
              <p>
                <span className="font-medium text-state-warn-bright">
                  First degradation after release:{" "}
                </span>
                <span className="font-mono text-xs tabular-nums">{formatTransitionLabel(firstDegrade)}</span>{" "}
                <span className="text-muted-foreground">at {formatTimestampSeconds(firstDegrade.at)}</span>
              </p>
            ) : !historyComplete ? (
              <p className="text-muted-foreground">
                {historyCoverage === "status-fallback"
                  ? "Pages transition correlation is Unknown because only recent status fallback transitions are available."
                  : historyCoverage === "truncated"
                    ? "Pages transition correlation is Unknown because the history result reached its row limit and may omit older transitions."
                    : "Pages transition correlation is Unknown because complete coverage of the selected history window is unproven."}
              </p>
            ) : (
              <p className="text-muted-foreground">
                No degradation transition appears after this Pages release in the loaded history window.
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function WorkerReleaseCorrelation({ versions }: { versions: StatusResponse["workerVersions"] }) {
  return (
    <section
      aria-labelledby="worker-deployment-title"
      className="min-w-0 space-y-3 border-t border-border/60 pt-4 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0"
    >
      <div>
        <h4 id="worker-deployment-title" className="text-sm font-semibold text-foreground">
          Worker deployments
        </h4>
        <p className="mt-1 text-xs text-muted-foreground">Verified 100% activations from Cloudflare deployment markers.</p>
      </div>
      {(["public", "heavy"] as const).map((role) => {
        const marker = versions[role];
        return (
          <div key={role} className="space-y-2 text-sm">
            <h5 className="font-medium text-foreground">{role === "public" ? "Public Worker" : "Heavy Worker"}</h5>
            {marker ? (
              <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Script</dt>
                  <dd className="break-all font-mono text-foreground">{marker.scriptName}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Version</dt>
                  <dd className="break-all font-mono text-foreground">{marker.workerVersion}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Activated at</dt>
                  <dd className="break-words text-foreground">{formatTimestampSeconds(marker.activatedAt)}</dd>
                </div>
              </dl>
            ) : (
              <p className="text-muted-foreground">Verified activation unavailable. No deployment is inferred from runtime observations.</p>
            )}
          </div>
        );
      })}
      <p className="text-xs text-muted-foreground">
        Deployment commit and deployment ID are Unknown. Activation does not attribute a transition to either Worker.
      </p>
    </section>
  );
}

function ReleaseCorrelationPanel({
  transitions,
  releaseMetadataState,
  workerVersions,
  nowSeconds,
  historyComplete,
  historyCoverage,
}: {
  transitions: StatusResponse["timeline"];
  releaseMetadataState: ReleaseMetadataState;
  workerVersions: StatusResponse["workerVersions"];
  nowSeconds: number;
  historyComplete: boolean;
  historyCoverage: "complete" | "truncated" | "unknown" | "status-fallback";
}) {
  return (
    <section aria-labelledby="deployment-correlation-title" className="space-y-4 border-y border-border/60 py-4">
      <div>
        <h3 id="deployment-correlation-title" className="text-base font-semibold text-foreground">
          Deployment correlation
        </h3>
        <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">
          Pages has a release marker. Public and heavy Workers have independently verified activation markers.
        </p>
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <PagesReleaseCorrelation
          transitions={transitions}
          releaseMetadataState={releaseMetadataState}
          nowSeconds={nowSeconds}
          historyComplete={historyComplete}
          historyCoverage={historyCoverage}
        />
        <WorkerReleaseCorrelation versions={workerVersions} />
      </div>
    </section>
  );
}

export function HistorySection({
  allTransitions,
  latestTransition,
  reserveComposition,
  releaseMetadataState,
  workerVersions,
  adminActionLog,
  credentialAudit,
  nowSeconds,
  transitionsLast24h,
  historyWindow,
  historyFilters,
  setHistoryWindow,
  setHistoryFilters,
  historyLoading,
  onRetryHistory,
  historyRetrying = false,
  historyObservedAt = null,
  historyEvidence,
}: HistorySectionProps) {
  const historyReadFailed = historyEvidence.state === "error";
  const historyComplete = historyEvidence.source === "history" && historyEvidence.completeness === "complete";
  const historyCoverage =
    historyEvidence.source === "status-fallback" ? "status-fallback" : historyEvidence.completeness;
  const retainedClock = historyEvidence.state === "stale" && historyObservedAt != null;
  const timelineDurationNowSeconds = retainedClock ? historyObservedAt : nowSeconds;

  return (
    <StatusSection
      id="history"
      kicker="Incident log"
      title="History"
      headingLevel="h1"
      variant="workspace"
      description="Status transitions, persisted causes, resolution timing, and deployment evidence."
      summary={
        <>
          <SummaryBadge
            label="Loaded"
            value={historyReadFailed && allTransitions.length === 0 ? "Unavailable" : String(allTransitions.length)}
          />
          <SummaryBadge
            label="Evidence"
            value={
              historyEvidence.source === "status-fallback"
                ? "Recent fallback"
                : historyEvidence.completeness === "truncated"
                  ? "Bounded history"
                  : historyEvidence.completeness === "unknown"
                    ? "Coverage unknown"
                : historyEvidence.state === "stale"
                  ? "Retained history"
                  : "Full history"
            }
            className={
              historyEvidence.state === "error" ||
              historyEvidence.state === "stale" ||
              historyEvidence.completeness !== "complete"
                ? SEVERITY_TONE_CLASS.caution.pill
                : undefined
            }
          />
          <SummaryBadge
            label="Transitions 24h"
            value={transitionsLast24h == null ? "Unavailable" : String(transitionsLast24h)}
          />
          <SummaryBadge label="Latest" value={latestTransition ? formatTransitionLabel(latestTransition) : "Unknown"} />
        </>
      }
    >
      {historyEvidence.state !== "ready" || historyEvidence.completeness !== "complete" ? (
        <div
          role={historyEvidence.state === "error" ? "alert" : "status"}
          className="border-l-2 border-state-warn-solid bg-state-warn-solid/[0.06] px-3 py-2.5 text-xs text-state-warn-ink"
        >
          <p className="font-medium">
            {historyEvidence.source === "status-fallback"
              ? "Partial history evidence"
              : historyReadFailed
                ? "History read failed"
              : historyEvidence.completeness === "truncated"
                ? "Bounded history evidence"
                : historyEvidence.state === "stale"
                  ? "Retained history evidence"
                  : "History completeness unknown"}
          </p>
          <p>{historyEvidence.message}</p>
        </div>
      ) : null}
      <TransitionTimeline
        transitions={allTransitions}
        nowSeconds={nowSeconds}
        durationNowSeconds={timelineDurationNowSeconds}
        transitionsLast24h={transitionsLast24h}
        window={historyWindow}
        filters={historyFilters}
        onWindowChange={setHistoryWindow}
        onFiltersChange={setHistoryFilters}
        isLoading={historyLoading}
        evidenceScope={historyEvidence.source === "history" ? "loaded-window" : "recent-status-fallback"}
        readFailed={historyReadFailed}
        retainedClock={retainedClock}
        onRetry={onRetryHistory}
        isRetrying={historyRetrying}
      />
      <OperationalActivity adminActions={adminActionLog} credentialAudit={credentialAudit} nowSeconds={nowSeconds} />
      <ReleaseCorrelationPanel
        transitions={allTransitions}
        releaseMetadataState={releaseMetadataState}
        workerVersions={workerVersions}
        nowSeconds={nowSeconds}
        historyComplete={historyComplete}
        historyCoverage={historyCoverage}
      />
      {reserveComposition.runBudgetTruncated ? (
        <div className="border-l-2 border-state-warn-solid bg-state-warn-solid/[0.06] px-3 py-2.5 text-xs text-state-warn-ink">
          Live reserve sync last truncated by run budget; resumes at{" "}
          {reserveComposition.nextCursorStablecoinId ?? "next configured coin"}.
        </div>
      ) : null}
    </StatusSection>
  );
}
