import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { deriveDepegSignal } from "@shared/lib/depeg-signals";

/** Audit-local helpers shared by the audit loop and both repair planners. */
export function getDeviationSignal(price: number | null | undefined, pegReference: number) {
  return price == null ? null : deriveDepegSignal(price, pegReference);
}

export function addAffectedDays(affectedDays: Set<number>, startedAt: number, endedAt: number): void {
  const startDay = bucketUnixSecondsToUtcDay(startedAt);
  const endDay = bucketUnixSecondsToUtcDay(endedAt);
  for (let day = startDay; day <= endDay; day += DAY_SECONDS) {
    affectedDays.add(day);
  }
}
