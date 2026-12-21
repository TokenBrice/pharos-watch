import { readDdrTrackRecord } from "@/lib/stablecoin-detail-ddr-availability";

type DdrReviewData = Parameters<typeof readDdrTrackRecord>[0];

export interface DdrTrackRecordAvailability {
  hasRecord: boolean;
  rejected: boolean;
  summaryUnavailable: boolean;
  unavailable: boolean;
  shouldShow: boolean;
}

/**
 * Single availability predicate shared between `HistoryTabAvailabilityProbe` and
 * `DdrTrackRecordSection` so the Forecast tab never opens a blank panel.
 */
export function evaluateDdrTrackRecordAvailability(
  data: DdrReviewData,
  error: unknown,
  stablecoinId: string,
): DdrTrackRecordAvailability {
  const hasRecord = readDdrTrackRecord(data, stablecoinId) != null;
  const degraded = data?._meta?.degraded === true;
  const summaryUnavailable = data != null && data.summary.byStablecoin == null;
  // A stale-cache snapshot that still carries rows is retained evidence; this coin's absence is a healthy empty.
  const rejected = degraded && (data?._meta?.degradedReason !== "stale-cache" || data.rows.length === 0);
  const unavailable = (error != null && data == null) || rejected || summaryUnavailable;
  return {
    hasRecord,
    rejected,
    summaryUnavailable,
    unavailable,
    shouldShow: hasRecord || unavailable,
  };
}
