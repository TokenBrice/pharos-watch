import type { LiveReserveAdapterKey, LiveReserveSnapshotMetadata, LiveReservesConfig, LiveReserveWarning } from "@shared/types/live-reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";

/** The read-only part of the Worker's AdapterFn: no database, keys or caches are passed. */
export type ReserveIndexReader = (coin: ReserveAdapterCoin, config: LiveReservesConfig, signal: AbortSignal) =>
  Promise<{ warnings?: LiveReserveWarning[]; metadata?: LiveReserveSnapshotMetadata }>;

export const LIVE_RESERVE_ADAPTER_FETCHERS: Readonly<Record<LiveReserveAdapterKey, ReserveIndexReader>>;
export const LIVE_RESERVE_FRESHNESS_SEC: number;
export const NEWER_UNREVIEWED_REPORT_WARNING_CODE: string;
export const UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE: string;
