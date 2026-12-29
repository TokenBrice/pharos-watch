import { getStatusSeverity } from "@shared/lib/public-health";
import type { StatusCause } from "@shared/types/status/core";
import type { StatusResponse } from "@shared/types/status/response";
import type { StatusPageActionRisk } from "@shared/lib/api-endpoints/definitions";
import type { DashboardNotice } from "@/lib/status/dashboard-types";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { STATUS_TONE } from "@shared/lib/classification";

export const STATUS_PRIORITY = { healthy: getStatusSeverity("healthy"), degraded: getStatusSeverity("degraded"), stale: getStatusSeverity("stale") } as const;
export const STATUS_PAGE_RISK_LABELS: Record<StatusPageActionRisk, string> = {
  "read-only": "Read only",
  low: "Low risk",
  moderate: "Moderate risk",
  high: "High risk",
};

export const STATUS_PAGE_RISK_CLASSES: Record<StatusPageActionRisk, string> = {
  "read-only": SEVERITY_TONE_CLASS.ok.pill,
  low: SEVERITY_TONE_CLASS.info.pill,
  moderate: SEVERITY_TONE_CLASS.caution.pill,
  high: SEVERITY_TONE_CLASS.danger.pill,
};

export type OperationalTone = "ok" | "warning" | "error" | "unknown";

export const OPERATIONAL_PILL_CLASS: Record<OperationalTone, string> = {
  ok: `bg-state-positive-solid/15 ${SEVERITY_TONE_CLASS.ok.text}`,
  warning: `bg-state-warn-solid/15 ${SEVERITY_TONE_CLASS.caution.text}`,
  error: `bg-state-danger-solid/15 ${SEVERITY_TONE_CLASS.danger.text}`,
  unknown: `bg-muted ${SEVERITY_TONE_CLASS.neutral.text}`,
};

type StatusTimeZoneName = Intl.DateTimeFormatOptions["timeZoneName"];

function formatLocaleTimestampMs(ms: number, timeZoneName?: StatusTimeZoneName): string {
  return timeZoneName
    ? new Date(ms).toLocaleString(undefined, { timeZoneName })
    : new Date(ms).toLocaleString();
}

export function formatTimestampSeconds(
  seconds: number | null | undefined,
  options?: { timeZoneName?: StatusTimeZoneName },
): string {
  if (seconds == null) return "—";
  return formatLocaleTimestampMs(seconds * 1000, options ? options.timeZoneName : "short");
}

export function formatStatusTimestamp(
  epochSeconds: number | null | undefined,
  { fallback = "—", timeZoneName }: { fallback?: string; timeZoneName?: StatusTimeZoneName } = {},
): string {
  if (epochSeconds == null) return fallback;
  return formatTimestampSeconds(epochSeconds, { timeZoneName });
}

export function formatTransitionLabel(transition: StatusResponse["timeline"][number] | null): string {
  if (!transition) return "No transition history";
  return `${transition.from ?? "init"} -> ${transition.to}`;
}

export function getStatusTone(status: StatusResponse["overallStatus"]) {
  return STATUS_TONE[status];
}

export const STATUS_OK_PILL_CLASS = STATUS_TONE.healthy.badgeClassName;

export function getSeverityBadgeClass(severity: StatusCause["severity"]): string {
  if (severity === "critical") return OPERATIONAL_PILL_CLASS.error;
  if (severity === "warning") return OPERATIONAL_PILL_CLASS.warning;
  return OPERATIONAL_PILL_CLASS.unknown;
}

export function getNoticeTone(tone: DashboardNotice["tone"]): string {
  if (tone === "critical") return "border-state-danger bg-state-danger-subtle text-state-danger-bright";
  if (tone === "warning") return "border-state-warn bg-state-warn-subtle text-state-warn-bright";
  return "border-border/60 bg-muted/30 text-muted-foreground";
}
