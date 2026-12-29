/** Stable bot-owned incident identities shared by reconciliation and issue triage. */
interface IncidentDefinition {
  key: string;
  title: string;
  labels: readonly string[];
  runbook: string;
  policy?: "report";
}

export const INCIDENT_REGISTRY: readonly IncidentDefinition[] = [
  { key: "agent-maintenance-candidates", title: "Agent maintenance candidates", labels: [], runbook: "docs/runbooks/workflow-incidents.md", policy: "report" },
  { key: "assurance-report-discovery", title: "Assurance report discovery & freshness watch", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "bcb-selic-relay", title: "BCB SELIC relay failed", labels: [], runbook: "docs/runbooks/yield-benchmark-fallback-stale.md" },
  { key: "codeql-alerts", title: "Open CodeQL security alerts", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "codeql-scan", title: "CodeQL scan did not run", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "cron-liveness", title: "Scheduled delivery incident", labels: [], runbook: "docs/runbooks/cron-delivery-stall.md" },
  { key: "curation-expiry-sweep", title: "Safety Score curation expiry sweep", labels: [], runbook: "docs/runbooks/workflow-incidents.md", policy: "report" },
  { key: "ddr-curation-watch", title: "DDR curation watch failed", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "dead-letter-queue-depth", title: "Messages in a dead-letter queue", labels: [], runbook: "docs/runbooks/cron-slot-abandonment.md" },
  { key: "dependency-scenarios-refresh", title: "Dependency scenarios refresh failed", labels: [], runbook: "docs/runbooks/dependency-network.md" },
  { key: "dex-liquidity-drift", title: "DEX liquidity drops without a review", labels: [], runbook: "docs/runbooks/review-renewal.md" },
  { key: "hypercore-usdc-cross-check", title: "HyperCore USDC cross-check divergence", labels: ["ops:followup"], runbook: "docs/scripts.md" },
  { key: "ops-followups", title: "Ops follow-up reminders failed", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "ops-stale-decisions", title: "Open ops:decision issues older than 2 days", labels: [], runbook: "docs/process/agent-artifacts.md" },
  { key: "post-deploy-first-execution", title: "Post-deploy first-execution failure", labels: ["ops:followup"], runbook: "docs/deployment-process.md" },
  { key: "production-canaries", title: "Production canary incident", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "production-signals-unavailable", title: "Production signals collection unavailable", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "rebuild-pages", title: "Daily Pages rebuild failed", labels: [], runbook: "docs/deployment-process.md" },
  { key: "registry-drift", title: "Registry differs from outside sources", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "safe-browsing-monitor", title: "Safe Browsing monitor incident", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "safe-browsing-unavailable", title: "Safe Browsing monitor unavailable", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "safety-map-refresh", title: "Safety map refresh failed", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "scenario-verification", title: "Failure scenario verification", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
  { key: "shock-coverage-refresh", title: "Shock coverage refresh failed", labels: [], runbook: "docs/process/shock-coverage-refresh.md" },
  { key: "validation-archive-roll", title: "Validation archive day not sealed", labels: [], runbook: "docs/process/pre-cliff-baseline.md" },
  { key: "worker-capacity-headroom", title: "Worker capacity headroom", labels: [], runbook: "docs/runbooks/cron-slot-abandonment.md" },
  { key: "worker-dlq-unavailable", title: "Dead-letter queue monitor unavailable", labels: [], runbook: "docs/runbooks/cron-slot-abandonment.md" },
  { key: "worker-heavy-oom", title: "Worker heavy OOM kill observed", labels: [], runbook: "docs/runbooks/cron-slot-abandonment.md" },
  { key: "worker-memory-collection-unavailable", title: "Worker memory collection unavailable", labels: [], runbook: "docs/runbooks/cron-slot-abandonment.md" },
  { key: "zizmor-scan", title: "Zizmor workflow security audit failed", labels: [], runbook: "docs/runbooks/workflow-incidents.md" },
];

export const INCIDENT_TITLES = new Set(INCIDENT_REGISTRY.map(entry => entry.title));
export const VALIDATION_LABELS = ["ci:nightly-red", "ci:weekly-red"];

export function isMonitorIssue(title: string, labels: string[], body?: string | null): boolean {
  const key = /^<!--\s*pharos-incident:([a-z0-9-]+)\s*-->/.exec(body ?? "")?.[1];
  return labels.some(label => VALIDATION_LABELS.includes(label))
    || INCIDENT_TITLES.has(title.trim())
    || INCIDENT_REGISTRY.some(entry => entry.key === key);
}
