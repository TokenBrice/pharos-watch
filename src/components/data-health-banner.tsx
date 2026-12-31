"use client";

import Link from "next/link";
import {
  formatDataHealthTimestamp,
  summarizePublicHealth,
  mergeHealthStates,
  type DataHealthInfo,
} from "@/lib/data-health";
import { DATA_HEALTH_COLORS } from "@shared/lib/classification";
import { useHydrated } from "@/hooks/use-hydrated";

interface DataHealthBannerProps {
  entries: DataHealthInfo[];
  showFreshTimestamp?: boolean;
  onRetry?: () => void;
  /** A supplemental lane: its failure is a caution, never the page's red alarm. */
  secondary?: boolean;
}

/** Public notice for material data problems only; see `isPublicWarning`. */
export function DataHealthBanner({
  entries,
  showFreshTimestamp = false,
  onRetry,
  secondary = false,
}: DataHealthBannerProps) {
  const hydrated = useHydrated();
  const formatTimestamp = (timestamp: number) =>
    formatDataHealthTimestamp(timestamp, hydrated ? undefined : "en-US", hydrated ? undefined : "UTC");
  const summary = summarizePublicHealth(entries);
  if (!summary) {
    const latestUpdatedAt = mergeHealthStates(entries).latestUpdatedAt;
    if (!showFreshTimestamp || !latestUpdatedAt) return null;
    return <p className="text-xs text-muted-foreground text-center">Last updated: {formatTimestamp(latestUpdatedAt)}</p>;
  }

  const { state, title, messages, lastSuccessfulAt } = summary;
  const lastSuccessfulText = lastSuccessfulAt != null ? `Last successful update: ${formatTimestamp(lastSuccessfulAt)}` : null;

  return (
    <div
      data-nosnippet=""
      role="status"
      aria-live="polite"
      data-health-state={state}
      className={`rounded-xl border px-4 py-3 text-sm leading-relaxed ${DATA_HEALTH_COLORS[secondary && state === "error" ? "stale" : state]}`}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium">{title}</p>
        {onRetry ? (
          <button type="button" onClick={onRetry} className="pharos-focus-ring shrink-0 rounded-md border border-current/20 px-2.5 py-1 text-xs font-medium">
            Retry
          </button>
        ) : null}
      </div>
      <p className="mt-1">{messages.join(" ")}</p>
      <p className="mt-1.5 text-xs opacity-85">
        {lastSuccessfulText ? `${lastSuccessfulText}. ` : null}
        <Link href="/status/" prefetch={false} className="underline underline-offset-2">Full breakdown on the status page</Link>
      </p>
    </div>
  );
}
