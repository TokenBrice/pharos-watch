"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { assessFreshnessTimestampMs } from "@shared/lib/api-freshness-age";
import { formatWholeUnitDurationSeconds } from "@shared/lib/relative-time";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import { getPublicStaleBudgetMs, isPublicWarning, type DataHealthInfo } from "@/lib/data-health";

interface FreshnessIndicatorProps {
  updatedAtMs: number;
  staleAfterMs: number;
  labelPrefix?: string;
  className?: string;
  compact?: boolean;
  /**
   * Public health verdict (ADR-42) for a content consumer. When supplied it owns the
   * displayed generation, warning state and tooltip budget; the age timer only ticks the label.
   */
  health?: DataHealthInfo;
}

type FreshnessState = "current" | "retained" | "stale" | "unavailable";

/**
 * Content-surface headroom on the staleness threshold.
 *
 * The compact chip in a module header is handed its endpoint's revalidation
 * budget (`API_FRESHNESS_MAX_AGE_SEC`), which is the producer's own cadence — so
 * with no headroom the chip turned amber the instant one normal cycle elapsed,
 * and a routine refresh read as a warning (amber at 15m, neutral at 14m). The
 * compact chips use the public stale band (`FRESHNESS_RATIOS.DEGRADED`), so amber
 * means the data is several producer cycles late, the same bar as the page banner.
 *
 * The operations surfaces (status dashboard, public status hero) render the
 * non-compact variant and pass their own deliberate UI thresholds; those stay
 * exact.
 */
const CONTENT_STALE_GRACE_FACTOR = FRESHNESS_RATIOS.DEGRADED;

function formatAge(ageMs: number): string {
  if (ageMs < 5000) return "just now";
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1000)}s ago`;
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)}m ago`;
  return `${Math.floor(ageMs / 3_600_000)}h ago`;
}

/** A producer clock beyond the tolerated future skew never reads as a fresh "0s ago": it is labelled and treated as stale. */
function measureIndicatorAge(updatedAtMs: number, staleAfterMs: number) {
  if (updatedAtMs <= 0) return { ageMs: null, label: "not loaded", stale: false, skewed: false };
  const assessment = assessFreshnessTimestampMs(Date.now(), updatedAtMs);
  if (assessment.ageMs == null) return { ageMs: null, label: "clock skewed", stale: true, skewed: true };
  return { ageMs: assessment.ageMs, label: formatAge(assessment.ageMs), stale: assessment.ageMs > staleAfterMs, skewed: false };
}

function nextFreshnessUpdateDelay(ageMs: number, staleAfterMs: number): number {
  const labelStepMs = ageMs < 60_000 ? 1_000 : ageMs < 3_600_000 ? 60_000 : 3_600_000;
  const nextLabelBoundaryMs = labelStepMs - (ageMs % labelStepMs);
  const nextStaleBoundaryMs = ageMs <= staleAfterMs ? staleAfterMs - ageMs + 1 : Number.POSITIVE_INFINITY;
  return Math.max(1_000, Math.min(nextLabelBoundaryMs, nextStaleBoundaryMs, 3_600_000));
}

export function FreshnessIndicator({
  updatedAtMs: updatedAtMsProp,
  staleAfterMs: staleAfterMsProp,
  labelPrefix,
  className,
  compact = false,
  health,
}: FreshnessIndicatorProps) {
  const updatedAtMs = health ? health.dataUpdatedAt : updatedAtMsProp;
  const staleAfterMs = health
    ? getPublicStaleBudgetMs(health)
    : compact ? staleAfterMsProp * CONTENT_STALE_GRACE_FACTOR : staleAfterMsProp;
  const isUnavailable = updatedAtMs <= 0 || health?.state === "unavailable";
  const initialMeasurement = measureIndicatorAge(updatedAtMs, staleAfterMs);
  const [label, setLabel] = useState(() => initialMeasurement.label);
  const [timerStale, setIsStale] = useState(() => initialMeasurement.stale);
  const [skewed, setSkewed] = useState(() => initialMeasurement.skewed);
  const isStale = health ? !isUnavailable && isPublicWarning(health) : timerStale;
  // Retained degradation below the public band is a neutral timestamp, never a fresh claim.
  const isRetained = health != null && !isUnavailable && !isStale && health.state !== "fresh";
  const state: FreshnessState = isUnavailable ? "unavailable" : isStale ? "stale" : isRetained ? "retained" : "current";

  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const recompute = () => {
      const next = measureIndicatorAge(updatedAtMs, staleAfterMs);
      setLabel((prev) => (next.label === prev ? prev : next.label));
      setIsStale(next.stale);
      setSkewed(next.skewed);
      return next;
    };

    const schedule = () => {
      if (document.visibilityState === "hidden") return;
      const next = recompute();
      if (updatedAtMs <= 0) return;
      if (next.skewed) {
        const delayMs = Math.max(1_000, Math.min(updatedAtMs - Date.now() - 60_000 + 1, 60_000));
        timeoutId = setTimeout(schedule, delayMs);
        return;
      }
      if (next.ageMs == null) return;
      timeoutId = setTimeout(schedule, nextFreshnessUpdateDelay(next.ageMs, staleAfterMs));
    };

    schedule();
    const onVisibility = () => {
      if (timeoutId != null) clearTimeout(timeoutId);
      timeoutId = null;
      if (document.visibilityState === "visible") schedule();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timeoutId != null) clearTimeout(timeoutId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [updatedAtMs, staleAfterMs]);

  const absolute = updatedAtMs > 0 ? new Date(updatedAtMs).toLocaleString(undefined, { timeZoneName: "long" }) : null;
  const fullLabel = !absolute
    ? `${labelPrefix ?? "Refresh"} has not loaded`
    : skewed
      ? `${labelPrefix ?? "Refreshed"} timestamp (${absolute}) is ahead of the browser clock; freshness cannot be confirmed`
      : `${labelPrefix ?? "Refreshed"} at ${absolute}. Stale when more than ${formatWholeUnitDurationSeconds(staleAfterMs / 1000)} old`;
  const visibleLabel = compact ? label.replace(/\s+ago$/, "") : labelPrefix ? `${labelPrefix}: ${label}` : label;
  return (
    <TooltipProvider delayDuration={220}>
      <Tooltip>
        <TooltipTrigger asChild>
          <time
            tabIndex={0}
            dateTime={absolute ? new Date(updatedAtMs).toISOString() : undefined}
            data-state={state}
            data-stale={isStale ? "true" : "false"}
            data-stale-after-ms={staleAfterMs}
            className={cn(
              "inline-flex cursor-help items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-medium",
              compact && "min-h-6 rounded-md px-2 py-0 leading-none",
              isStale || isUnavailable
                ? SEVERITY_TONE_CLASS.caution.pill
                : "border-border/60 bg-background/60 text-muted-foreground",
              className,
            )}
          >
            {compact ? (
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
            ) : (
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  isStale || isUnavailable ? "bg-state-warn-solid" : isRetained ? "bg-muted-foreground/60" : "bg-state-positive-solid",
                )}
                aria-hidden="true"
              />
            )}
            {/* The relative age ticks frequently; screen readers get the stable
                absolute label instead, and state transitions are announced
                separately below. `aria-label` is prohibited on the `time` role. */}
            <span aria-hidden="true">{visibleLabel}</span>
            <span className="sr-only">{fullLabel}</span>
          </time>
        </TooltipTrigger>
        <TooltipContent className="text-2xs">{fullLabel}</TooltipContent>
      </Tooltip>
      <FreshnessTransitionAnnouncer labelPrefix={labelPrefix} state={state} />
    </TooltipProvider>
  );
}

/**
 * Announces freshness-state transitions only (current <-> stale), never the
 * ticking relative age. The initial state is not announced; a neutral retained
 * state announces nothing, so leaving stale for it never claims currency.
 */
function FreshnessTransitionAnnouncer({
  labelPrefix,
  state,
}: {
  labelPrefix?: string;
  state: FreshnessState;
}) {
  const regionRef = useRef<HTMLSpanElement>(null);
  const previousStateRef = useRef(state);

  // The live region is an external system: writing its text imperatively
  // announces the transition without rerendering (or cascading renders).
  useEffect(() => {
    const previous = previousStateRef.current;
    previousStateRef.current = state;
    // Leaving "unavailable" is a first load, not a recovery worth announcing.
    if (previous === state || state === "unavailable" || previous === "unavailable" || state === "retained") return;
    if (previous === "retained" && state === "current") return;
    if (regionRef.current) {
      regionRef.current.textContent = `${labelPrefix ?? "Data"} is ${state === "stale" ? "stale" : "current again"}.`;
    }
  }, [labelPrefix, state]);

  return <span ref={regionRef} role="status" aria-live="polite" className="sr-only" />;
}
