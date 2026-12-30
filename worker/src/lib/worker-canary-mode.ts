import type { CanaryMode } from "@shared/types/status";

export type WorkerCanaryMode = CanaryMode;

export function normalizeWorkerCanaryMode(value: string | undefined): WorkerCanaryMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "shadow" || normalized === "status" || normalized === "alert") return normalized;
  return "off";
}
