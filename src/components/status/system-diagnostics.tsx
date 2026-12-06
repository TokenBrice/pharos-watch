import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import { formatElapsedSeconds } from "@shared/lib/format";
import type { StatusDiscrepancyReason } from "@shared/types/status/core";
import type { StatusResponse, StatusSectionError } from "@shared/types/status/response";
import type { BrowserProbeSummary } from "@/lib/status-dashboard-model";
import { describeSelfCheck } from "@/lib/status/triage-inbox";

function discrepancyReasonLabel(reason: StatusDiscrepancyReason): string {
  switch (reason) {
    case "in-sync":
      return "in sync";
    case "probe-stale":
      return "probe stale";
    case "probe-disagrees":
      return "probe disagrees";
    case "probe-missing":
      return "probe missing";
    case "probe-unreadable":
      return "probe unreadable";
    case "probe-invalid-timestamp":
      return "probe timestamp invalid";
    case "status-missing":
      return "status authority missing";
    case "status-unreadable":
      return "status authority unreadable";
  }
}

/** A producer clock beyond the tolerated future skew reads as skewed, never as a fresh "0s ago". */
function formatAgeSince(ageSeconds: number | null): string {
  return ageSeconds == null ? "clock skewed" : `${formatElapsedSeconds(ageSeconds)} ago`;
}

interface SystemDiagnosticsProps {
  state: StatusResponse["state"];
  staleness: StatusResponse["staleness"];
  probe: StatusResponse["probe"];
  /** Slowest path from the latest self-check run, used to name a latency-only degradation. */
  slowestProbePath?: string | null;
  discrepancy: StatusResponse["discrepancy"];
  browserProbe?: BrowserProbeSummary | null;
  browserProbeLabel?: string;
  error?: StatusSectionError;
  nowSeconds: number;
}

export function SystemDiagnostics({
  state,
  staleness,
  probe,
  slowestProbePath = null,
  discrepancy,
  browserProbe,
  browserProbeLabel = "Browser probe loop",
  error,
  nowSeconds,
}: SystemDiagnosticsProps) {
  const evalAge = state != null && state.lastEvaluatedAt > 0 ? Math.max(0, nowSeconds - state.lastEvaluatedAt) : null;
  const changedAge = state != null && state.lastChangedAt > 0 ? Math.max(0, nowSeconds - state.lastChangedAt) : null;
  const browserProbeAgeSeconds = browserProbe?.updatedAt != null
    ? assessFreshnessTimestamp(nowSeconds, browserProbe.updatedAt).ageSeconds
    : null;
  const probeAgeSeconds = probe.timestamp
    ? assessFreshnessTimestamp(nowSeconds, probe.timestamp).ageSeconds
    : null;

  return (
    // Flat diagnostic bands (not nested cards): this grid renders inside the
    // Triage section shell, so each cell is a section band with divider rules.
    <div className="grid gap-x-4 gap-y-3 md:grid-cols-2 xl:grid-cols-5">
      <div className="min-w-0 border-y border-border/60 py-2">
        <div className="text-xs text-muted-foreground">State machine</div>
        <div className="font-mono text-sm">
          {state != null ? `${state.currentStatus} (raw: ${state.rawStatus})` : "unavailable"}
        </div>
        <div className="text-xs text-muted-foreground">
          evaluated {evalAge != null ? `${formatElapsedSeconds(evalAge)} ago` : "never"}
        </div>
        <div className="text-xs text-muted-foreground">
          changed {changedAge != null ? `${formatElapsedSeconds(changedAge)} ago` : "never"}
        </div>
        {state != null && (
          <div className="mt-1 text-xs text-muted-foreground">
            raw streak h/d/s {state.consecutiveRaw.healthy}/{state.consecutiveRaw.degraded}/{state.consecutiveRaw.stale}
          </div>
        )}
        {error && (
          <div className="mt-2 text-xs text-state-warn">
            {error.code}: {error.message}
          </div>
        )}
      </div>
      <div className="min-w-0 border-y border-border/60 py-2">
        <div className="text-xs text-muted-foreground">Status freshness</div>
        <div
          className={`font-mono text-sm ${staleness.isStale ? "text-state-danger" : "text-foreground"}`}
        >
          {staleness.isStale ? "stale" : "fresh"}
        </div>
        <div className="text-xs text-muted-foreground">
          age {formatElapsedSeconds(staleness.ageSeconds)} / max {formatElapsedSeconds(staleness.maxAgeSec)}
        </div>
      </div>
      <div className="min-w-0 border-y border-border/60 py-2">
        <div className="text-xs text-muted-foreground">Worker self-check</div>
        <div className="text-sm text-foreground">{describeSelfCheck(probe, slowestProbePath)}</div>
        <div className="text-xs text-muted-foreground">
          p95 {probe.p95LatencyMs != null ? `${probe.p95LatencyMs}ms` : "—"}
        </div>
        <div className="text-xs text-muted-foreground">
          {probe.timestamp ? formatAgeSince(probeAgeSeconds) : "no probe yet"}
        </div>
        {probe.bootstrapMissCount != null && probe.bootstrapMissCount > 0 && (
          <div className="text-xs text-muted-foreground">bootstrap misses {probe.bootstrapMissCount}</div>
        )}
      </div>
      <div className="min-w-0 border-y border-border/60 py-2">
        <div className="text-xs text-muted-foreground">{browserProbeLabel}</div>
        <div className="font-mono text-sm">
          {browserProbe ? `${browserProbe.passCount}/${browserProbe.sampleCount} (${browserProbe.status ?? "—"})` : "—"}
        </div>
        <div className="text-xs text-muted-foreground">
          p95 {browserProbe?.p95LatencyMs != null ? `${browserProbe.p95LatencyMs}ms` : "—"}
        </div>
        <div className="text-xs text-muted-foreground">
          {browserProbe?.updatedAt != null ? formatAgeSince(browserProbeAgeSeconds) : "not sampled yet"}
        </div>
        {browserProbe && browserProbe.failCount > 0 && (
          <div className="text-xs text-muted-foreground">
            unhealthy {browserProbe.failCount}
            {browserProbe.degradedCount != null || browserProbe.staleCount != null
              ? ` (${browserProbe.degradedCount ?? 0} degraded, ${browserProbe.staleCount ?? 0} stale)`
              : ""}
          </div>
        )}
      </div>
      <div className="min-w-0 border-y border-border/60 py-2">
        <div className="text-xs text-muted-foreground">Divergence</div>
        <div
          className={`font-mono text-sm ${
            discrepancy.statusSeverity == null ? "text-muted-foreground" : discrepancy.hasDivergence ? "text-state-warn" : "text-foreground"
          }`}
        >
          {discrepancy.statusSeverity == null ? "unavailable" : discrepancy.hasDivergence ? "detected" : "none"}
        </div>
        <div className="text-xs text-muted-foreground">
          reason: {discrepancyReasonLabel(discrepancy.discrepancyReason)}
        </div>
        <div className="text-xs text-muted-foreground">streak: {discrepancy.consecutiveDivergent ?? "unavailable"}</div>
        <div className="text-xs text-muted-foreground">
          delta {discrepancy.severityDelta ?? "unavailable"} • probe age{" "}
          {discrepancy.probeAgeSeconds != null ? formatElapsedSeconds(discrepancy.probeAgeSeconds) : "—"}
        </div>
        {discrepancy.details && <div className="text-xs text-muted-foreground">{discrepancy.details}</div>}
      </div>
    </div>
  );
}
