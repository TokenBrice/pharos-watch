import type { PriceObservedAtMode } from "@shared/types/price";

export function pickConservativeObservedAt(
  sourceKeys: string[] | undefined,
  observedAtBySource: Record<string, number | null> | undefined,
): number | null {
  if (!sourceKeys || sourceKeys.length === 0 || !observedAtBySource) return null;
  let oldest = Infinity;
  for (const source of sourceKeys) {
    const value = observedAtBySource[source];
    // Fail closed: an undated contributor means the composite clock is unknown.
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    oldest = Math.min(oldest, value);
  }
  return oldest === Infinity ? null : oldest;
}

export function buildObservedAtRecord(
  entries: Array<{ source: string; observedAt?: number | null }>,
): Record<string, number | null> {
  const record: Record<string, number | null> = {};
  for (const entry of entries) {
    record[entry.source] =
      typeof entry.observedAt === "number" && Number.isFinite(entry.observedAt)
        ? entry.observedAt
        : null;
  }
  return record;
}

export function buildObservedAtModeRecord(
  entries: Array<{ source: string; observedAtMode?: PriceObservedAtMode | null }>,
): Record<string, PriceObservedAtMode | null> {
  const record: Record<string, PriceObservedAtMode | null> = {};
  for (const entry of entries) {
    record[entry.source] = entry.observedAtMode ?? null;
  }
  return record;
}

const OBSERVED_AT_MODE_PRIORITY: Record<PriceObservedAtMode, number> = {
  upstream: 0,
  local_fetch: 1,
  unknown: 2,
  nominal_reference: 3,
  unsupported: 4,
};

export function pickConservativeObservedAtMode(
  sourceKeys: string[] | undefined,
  observedAtModeBySource: Record<string, PriceObservedAtMode | null> | undefined,
): PriceObservedAtMode | null {
  if (!sourceKeys || sourceKeys.length === 0 || !observedAtModeBySource) return null;

  let selected: PriceObservedAtMode | null = null;
  for (const sourceKey of sourceKeys) {
    const mode = observedAtModeBySource[sourceKey];
    if (!mode) continue;
    if (!selected || OBSERVED_AT_MODE_PRIORITY[mode] > OBSERVED_AT_MODE_PRIORITY[selected]) {
      selected = mode;
    }
  }
  return selected;
}
