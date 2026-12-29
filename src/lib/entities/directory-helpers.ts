import type { StablecoinData } from "@shared/types/supply";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  buildSupplyObservationProvenance,
  classifySupplyAmountCoverage,
  type SupplyCoverage,
} from "@shared/lib/supply-provenance";

export interface EntitySupplyObservation {
  readonly amount: number | null;
  readonly coverage: SupplyCoverage;
  readonly complete: boolean;
  readonly isFrozenSnapshot: boolean;
  readonly frozenAt: string | null;
}

/**
 * Shared supply-observation selector for entity directory and detail surfaces.
 * Preserves ADR-28/ADR-33 coverage classification: only `"complete"` finite
 * observations qualify for cross-coin supply aggregation.
 */
export function buildEntitySupplyObservationMap(
  peggedAssets: readonly StablecoinData[] | undefined,
): Map<string, EntitySupplyObservation> {
  const map = new Map<string, EntitySupplyObservation>();
  for (const asset of peggedAssets ?? []) {
    const amount = getCirculatingRawOrNull(asset);
    const coverage = classifySupplyAmountCoverage(buildSupplyObservationProvenance(asset));
    const complete = amount !== null && Number.isFinite(amount) && coverage === "complete";
    map.set(asset.id, {
      amount,
      coverage,
      complete,
      isFrozenSnapshot: asset.frozen === true,
      frozenAt: typeof asset.frozenAt === "string" ? asset.frozenAt : null,
    });
  }
  return map;
}

export interface EntityFacetOption {
  readonly value: string;
  readonly label: string;
  readonly count?: number;
}

export interface BuildEntityFacetOptionsInput<TEntry, TCandidate, TValue extends string> {
  readonly pool: readonly TEntry[];
  readonly candidates: readonly TCandidate[];
  readonly selected: TValue | "all";
  readonly getEntryValues: (entry: TEntry) => Iterable<TValue> | TValue | null | undefined;
  readonly getCandidateValue: (candidate: TCandidate) => TValue;
  readonly getCandidateLabel: (candidate: TCandidate) => string;
  readonly allLabel: string;
}

/**
 * Typed cross-filtered facet counter: counts matching entries in `pool`, omits
 * zero-count candidates unless currently selected, and sorts by count descending
 * then label ascending.
 */
export function buildEntityFacetOptions<TEntry, TCandidate, TValue extends string>({
  pool,
  candidates,
  selected,
  getEntryValues,
  getCandidateValue,
  getCandidateLabel,
  allLabel,
}: BuildEntityFacetOptionsInput<TEntry, TCandidate, TValue>): EntityFacetOption[] {
  const counts = new Map<TValue, number>();
  for (const entry of pool) {
    const raw = getEntryValues(entry);
    if (raw == null) continue;
    if (typeof raw === "string") {
      counts.set(raw, (counts.get(raw) ?? 0) + 1);
    } else {
      for (const value of raw) {
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
    }
  }

  const items = candidates
    .map((candidate) => {
      const value = getCandidateValue(candidate);
      const count = counts.get(value) ?? 0;
      return {
        value,
        count,
        label: `${getCandidateLabel(candidate)} (${count})`,
      };
    })
    .filter((item) => item.count > 0 || item.value === selected)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return [{ value: "all", label: allLabel }, ...items];
}
