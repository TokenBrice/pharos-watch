import { isKinesisWrapperSupplyId } from "@shared/lib/onchain-supply-probe";
import { SUPPLY_SNAPSHOT_MAX_AGE_SEC } from "@shared/lib/supply";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { classifySupplyCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { isAmbiguousSupplyPerimeterDay, isEarlierSupplyPerimeter } from "@shared/lib/supply-perimeter-changes";

export { SUPPLY_SNAPSHOT_MAX_AGE_SEC };

export interface NativeSupplyHistoryRow {
  stablecoin_id: string;
  snapshot_date: number;
  circulating_native?: number | null;
  supply_provenance?: string | null;
}

export function isDailyStockObservation(id: string, day: number, observedAt: number, through: number): boolean {
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= through &&
    observedAt >= day - SUPPLY_SNAPSHOT_MAX_AGE_SEC && observedAt < day + DAY_SECONDS &&
    !isAmbiguousSupplyPerimeterDay(id, day) && isEarlierSupplyPerimeter(id, observedAt) === isEarlierSupplyPerimeter(id, day);
}

/** A missing count or clock selects legacy history. Malformed reported evidence still requires admission. */
export function hasNativeSupplyEvidence(row: NativeSupplyHistoryRow | undefined): boolean {
  // Evidence exists if we have a native count (circulating_native) regardless of whether a
  // stock clock (supplyObservedAt) is present, or if the provenance is malformed/invalid.
  // This restores support for non‑USD coins that provide native‑count checkpoints without
  // a clock, enabling DEWS to compute supply velocity from those anchors.
  if (!row) return false;
  const { provenance, invalid } = parseSupplyObservationProvenance(row.supply_provenance);
  return row.circulating_native != null || invalid || provenance?.supplyObservedAt != null;
}

export function readNativeSupplyCheckpoint(row: NativeSupplyHistoryRow, through: number) {
  const quantity = row.circulating_native;
  const { provenance } = parseSupplyObservationProvenance(row.supply_provenance);
  const observedAt = provenance?.supplyObservedAt;
  if (quantity == null || !Number.isFinite(quantity) || quantity < 0 ||
    observedAt == null || !isDailyStockObservation(row.stablecoin_id, row.snapshot_date, observedAt, through) ||
    classifySupplyCoverage(provenance) !== "complete" || !isComparableNativeSupplySource(row.stablecoin_id, provenance?.supplySource)) return null;
  return { quantity, observedAt };
}

export function isComparableNativeSupplySource(id: string, source: string | null | undefined): boolean {
  if (id === "xaut-tether") return source === "onchain-circulating-supply";
  if (isKinesisWrapperSupplyId(id)) return source === "onchain-total-supply";
  return true;
}

export function hasComparableSupplyPerimeter(stablecoinId: string, current: number, baseline: number): boolean {
  return baseline < current &&
    !isAmbiguousSupplyPerimeterDay(stablecoinId, current) && !isAmbiguousSupplyPerimeterDay(stablecoinId, baseline) &&
    isEarlierSupplyPerimeter(stablecoinId, baseline) === isEarlierSupplyPerimeter(stablecoinId, current);
}

export function isMissingNativeSupplyColumn(error: unknown): boolean {
  return error instanceof Error &&
    /no such column: (?:h\.|supply_history\.)?(circulating_native|valuation_price_usd|valuation_observed_at_sec)\b/i.test(error.message);
}
