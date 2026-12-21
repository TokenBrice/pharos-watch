"use client";

import { useState } from "react";
import { useBoundaryClock } from "./use-freshness-boundary";
import { useQuery } from "@tanstack/react-query";
import { DEPENDENCY_SCENARIOS_INTERVAL_MS, DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC, DependencyScenariosResponseSchema, type DependencyScenariosResponse } from "@shared/types/dependency-scenarios";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { createApiPollingQueryOptions } from "./use-api-query";

export function useDependencyScenarios(enabled = true) {
  const query = useQuery(createApiPollingQueryOptions<DependencyScenariosResponse>(
    ["dependency-scenarios", "v2"],
    API_PATHS.dependencyScenarios(),
    DEPENDENCY_SCENARIOS_INTERVAL_MS,
    { schema: DependencyScenariosResponseSchema, enabled },
  ));
  const computedAtSec = query.data?.artifact?.computedAtSec;
  const [initialNowMs] = useState(Date.now);
  const clock = useBoundaryClock(enabled && computedAtSec !== undefined ? [
    computedAtSec * 1000,
    (computedAtSec + DEPENDENCY_SCENARIOS_FRESHNESS_BUDGET_SEC) * 1000 + 1,
  ] : []);
  return { ...query, nowSec: Math.max(clock ?? initialNowMs, query.dataUpdatedAt) / 1000 };
}
