import {
  WORKER_CORE_AGGREGATE_ACTIVE_IDS,
  WORKER_CORE_AGGREGATE_ACTIVE_META_BY_ID,
  WORKER_CORE_AGGREGATE_ACTIVE_STABLECOINS,
} from "./stablecoins/worker-aggregate-registry";
import {
  WORKER_ACTIVE_IDS,
  WORKER_ACTIVE_META_BY_ID,
  WORKER_ACTIVE_STABLECOINS,
} from "./stablecoins/worker-runtime-registry";
import { PSI_HISTORICAL_ASSETS, PSI_HISTORICAL_IDS, PSI_HISTORICAL_META_BY_ID } from "./psi-historical-assets";
import type { WorkerStablecoinMetaView } from "./stablecoins/worker-runtime-registry";

export { PSI_HISTORICAL_IDS };

/** Broad monitoring universe used by depeg, DEWS, and per-asset history lanes. */
export const PSI_ELIGIBLE_IDS: ReadonlySet<string> = new Set([...WORKER_ACTIVE_IDS, ...PSI_HISTORICAL_IDS]);
export const PSI_ELIGIBLE_META_BY_ID: ReadonlyMap<string, WorkerStablecoinMetaView> = new Map<string, WorkerStablecoinMetaView>([
  ...WORKER_ACTIVE_META_BY_ID,
  ...PSI_HISTORICAL_META_BY_ID,
]);
export const PSI_ELIGIBLE_STABLECOINS: readonly WorkerStablecoinMetaView[] = [...WORKER_ACTIVE_STABLECOINS, ...PSI_HISTORICAL_ASSETS];

/** DEWS scores the monitoring universe except NAV tokens, which are not pegged. */
export const DEWS_ELIGIBLE_STABLECOINS: readonly WorkerStablecoinMetaView[] =
  PSI_ELIGIBLE_STABLECOINS.filter((coin) => coin.flags?.navToken !== true);
export const DEWS_ELIGIBLE_IDS: ReadonlySet<string> = new Set(DEWS_ELIGIBLE_STABLECOINS.map((coin) => coin.id));

/** Monetary aggregate used only by PSI computation and replay. */
export const CORE_PSI_ELIGIBLE_IDS: ReadonlySet<string> = new Set([...WORKER_CORE_AGGREGATE_ACTIVE_IDS, ...PSI_HISTORICAL_IDS]);
export const CORE_PSI_ELIGIBLE_META_BY_ID: ReadonlyMap<string, WorkerStablecoinMetaView> = new Map<string, WorkerStablecoinMetaView>([
  ...WORKER_CORE_AGGREGATE_ACTIVE_META_BY_ID,
  ...PSI_HISTORICAL_META_BY_ID,
]);
export const CORE_PSI_ELIGIBLE_STABLECOINS: readonly WorkerStablecoinMetaView[] = [
  ...WORKER_CORE_AGGREGATE_ACTIVE_STABLECOINS,
  ...PSI_HISTORICAL_ASSETS,
];
