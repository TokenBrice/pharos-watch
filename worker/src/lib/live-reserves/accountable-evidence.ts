import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { isFiniteNumber } from "@shared/lib/type-guards";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import type { LiveReserveSnapshotMetadata } from "@shared/types/live-reserves";

export const EXPOSURE_SPLIT_TIMELINE_MAX_GAP_SECONDS = 24 * 60 * 60;

// The split has its own UTC instant. Keep the same parser on ingestion and
// readback so a malformed raw clock cannot inherit a normalized dashboard ts.
export function accountableInstant(value: unknown): number | null {
  const raw = typeof value === "number" ? String(value) : value;
  if (typeof raw !== "string") return null;
  if ((raw.length === 10 || raw.length === 13) && /^\d+$/.test(raw)) return Number(raw.slice(0, 10)) || null;
  const iso = raw.replace(/^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/, "$1-$2-$3T$4Z");
  const seconds = iso.includes("T") ? parseIsoDateOrUtcInstantSec(iso) : NaN;
  return seconds > 0 ? Math.floor(seconds) : null;
}

/** Prior adapters only reconciled when the relevant total was present. */
export function hasAccountableBookEvidence(
  metadata: LiveReserveSnapshotMetadata,
  split: boolean,
  fetchedAt: number,
): boolean {
  if (metadata.freshnessMode !== "verified") return false;
  if (!split) return isFiniteNumber(metadata.totalReserves) && metadata.totalReserves > 0;
  const source = accountableInstant(metadata.exposureSplitTimestamp);
  const live = accountableInstant(metadata.dashboardTimestamp);
  const bracket = metadata.exposureSplitTimelineTimestamp;
  const total = metadata.exposureSplitTimelineTotalReserves;
  return source != null && source === metadata.sourceTimestamp && live != null
    && isFiniteNumber(total) && total > 0
    && isFiniteNumber(bracket) && Number.isInteger(bracket) && bracket > 0 && bracket !== live
    && Math.abs(bracket - source) <= EXPOSURE_SPLIT_TIMELINE_MAX_GAP_SECONDS
    && Math.max(source, bracket) <= fetchedAt + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;
}
