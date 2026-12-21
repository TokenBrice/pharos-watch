"use client";

import { FreshnessIndicator } from "@/components/status/freshness-indicator";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import { deriveDataHealth, type DataHealthInfo } from "@/lib/data-health";

type ModuleDataHealthInput = Parameters<typeof deriveDataHealth>[0];

/** Shared module health projection aged on its freshness boundary (ADR-42). */
export function useModuleDataHealth(input: ModuleDataHealthInput, enabled = true): DataHealthInfo {
  const nowMs = useFreshnessBoundary([input], enabled);
  return deriveDataHealth(input, nowMs ?? input.dataUpdatedAt);
}

/** Shared compact freshness stamp bound to a module's derived health verdict. */
export function ModuleFreshnessStamp({
  health,
  labelPrefix = "Updated",
}: {
  health: DataHealthInfo;
  labelPrefix?: string;
}) {
  return (
    <FreshnessIndicator
      compact
      updatedAtMs={health.dataUpdatedAt}
      staleAfterMs={health.staleTime}
      health={health}
      labelPrefix={labelPrefix}
    />
  );
}
