"use client";

import { DataHealthBanner } from "@/components/data-health-banner";
import { useStaleQueryHealth } from "@/hooks/use-stale-query-health";
import type { StaleQuery } from "@/lib/stale-query";

export type { StaleQuery } from "@/lib/stale-query";

export function StaleDataBanner({
  queries,
  onRetry,
  secondary,
}: {
  queries: readonly StaleQuery[];
  onRetry?: () => void;
  /** Supplemental lanes render their failure as a caution (see `DataHealthBanner`). */
  secondary?: boolean;
}) {
  const health = useStaleQueryHealth(queries);
  return <DataHealthBanner entries={health} onRetry={queries.some((query) => query.error) ? onRetry : undefined} secondary={secondary} />;
}
