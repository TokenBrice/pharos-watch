import { ENDPOINT_GROUPS } from "@/hooks/use-endpoint-probes";
import type { EndpointProbeResult } from "@shared/types/status/public-health";
import { DISCLOSURE_SUMMARY_RESET_CLASS, DisclosureChevron } from "@/components/disclosure-panel";
import { Badge } from "@/components/ui/badge";
import { buildBrowserProbeSummary, getProbeDisplayStatus, isProbePassing } from "@/lib/status-dashboard-model";
import { OPERATIONAL_PILL_CLASS } from "@/lib/status/dashboard-presentation";
import { cn } from "@/lib/utils";
import { PublicSignalCard } from "./public-signal-card";

/** Probe words, not raw status-machine words: "Stale" never labels a probe. */
const PROBE_SEMANTIC_LABEL = { healthy: "OK", degraded: "Slow data", stale: "Failed" } as const;

/** One status word per probe; the HTTP code is printed once, beside it. */
function probeBadgeLabel(probe: EndpointProbeResult): string {
  if (probe.status == null) return "Unreachable";
  // An HTTP failure counts as failed in the summary, so the badge says so too.
  if (probe.status >= 400) return "Failed";
  if (probe.semanticStatus) return PROBE_SEMANTIC_LABEL[probe.semanticStatus];
  return probe.status < 300 ? "OK" : "Failed";
}

interface EndpointHealthGridProps {
  probes: EndpointProbeResult[] | undefined;
  isLoading: boolean;
  /** A failed probe run is not "no samples yet" (R2). */
  error?: Error | null;
  description?: string;
  footnote?: string;
}

export function EndpointHealthGrid({
  probes,
  isLoading,
  error = null,
  description,
  footnote,
}: EndpointHealthGridProps) {
  if (isLoading && !probes) {
    return (
      <PublicSignalCard title="Browser endpoint probes" contentClassName="mt-3">
        <p className="text-sm text-muted-foreground">Probing endpoints</p>
      </PublicSignalCard>
    );
  }
  if (error && !probes) {
    return (
      <PublicSignalCard title="Browser endpoint probes" contentClassName="mt-3">
        <p className="text-sm text-muted-foreground">Browser probes could not run: {error.message}</p>
      </PublicSignalCard>
    );
  }

  const probeMap = new Map<string, EndpointProbeResult>();
  if (probes) {
    for (const p of probes) probeMap.set(p.path, p);
  }

  const probeList = probes ?? [];
  const summary = buildBrowserProbeSummary(probeList, 0);
  const passCount = summary?.passCount ?? 0;
  const degradedCount = summary?.degradedCount ?? 0;
  const staleCount = summary?.staleCount ?? 0;
  const summaryText =
    footnote ??
    "Shows public canary coverage only. Admin and manual action routes are intentionally excluded.";

  const paths = [...ENDPOINT_GROUPS.public].sort((a, b) => {
    const pa = probeMap.get(a);
    const pb = probeMap.get(b);
    const aErr = pa ? (isProbePassing(pa) ? 1 : 0) : 1;
    const bErr = pb ? (isProbePassing(pb) ? 1 : 0) : 1;
    if (aErr !== bErr) return aErr - bErr;
    return a.localeCompare(b);
  });

  // Unsampled routes are not failures: group them behind one explicit line instead of N "—" rows.
  const unsampled = paths.filter((path) => !probeMap.has(path));
  const sampled = paths.filter((path) => probeMap.has(path));

  return (
    <PublicSignalCard title="Browser endpoint probes">
      <p className="text-xs text-muted-foreground">
        {description ??
          "Browser-origin probe loop from this session against the public API surface. Freshness Warning headers are interpreted as data-health signals; other 2xx probes are transport checks."}
      </p>
      <p className="text-xs text-muted-foreground">
        {probeList.length > 0
          ? `${passCount} of ${probeList.length} passing${degradedCount > 0 ? `, ${degradedCount} with slow data` : ""}${staleCount > 0 ? `, ${staleCount} failed or unreachable` : ""}.`
          : "No browser probe samples yet."}{" "}
        {summaryText}
      </p>
      <div>
        <div className="space-y-1">
          {sampled.map((path) => {
            const display = path.replace(/^\/api\//, "");
            const probe = probeMap.get(path)!;
            const displayStatus = getProbeDisplayStatus(probe);
            const statusDetail = probe.error ?? probe.semanticDetail ?? null;

            return (
              <div key={path} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-1">
                <div className="min-w-0">
                  <div className="break-all font-mono text-xs">{display}</div>
                  {statusDetail ? (
                    <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {statusDetail}
                    </div>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Badge className={OPERATIONAL_PILL_CLASS[
                    displayStatus === "healthy" ? "ok" : displayStatus === "degraded" ? "warning" : "error"
                  ]}>
                    {probeBadgeLabel(probe)}
                  </Badge>
                  <span className="pharos-numeric text-xs text-muted-foreground">
                    {probe.status != null ? `HTTP ${probe.status}` : "No HTTP"}
                  </span>
                  <span className="pharos-numeric text-xs text-muted-foreground">{probe.latencyMs}ms</span>
                </div>
              </div>
            );
          })}
        </div>
        {unsampled.length > 0 ? (
          <details className="group/disclosure mt-2 text-xs text-muted-foreground">
            <summary
              className={cn(
                DISCLOSURE_SUMMARY_RESET_CLASS,
                "inline-flex min-h-9 w-fit items-center gap-1.5 rounded-sm py-1 transition-colors hover:text-foreground sm:min-h-8",
              )}
            >
              <span>
                {unsampled.length} {unsampled.length === 1 ? "route" : "routes"} not sampled this session
              </span>
              <DisclosureChevron className="h-3.5 w-3.5" />
            </summary>
            <ul className="mt-1 space-y-1">
              {unsampled.map((path) => (
                <li key={path} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="break-all font-mono">{path.replace(/^\/api\//, "")}</span>
                  <span className="shrink-0">Not probed</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </PublicSignalCard>
  );
}
