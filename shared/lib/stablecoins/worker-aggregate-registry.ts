import { WORKER_ACTIVE_STABLECOINS, type WorkerRuntimeStablecoinMeta } from "./worker-runtime-registry";
import { filterCoreAggregateStablecoins } from "./aggregate-universe";

// The core monetary aggregate over the Worker runtime catalog. Frontend and
// build tooling read the same filter over the full catalog in `aggregate-registry`.
export const WORKER_CORE_AGGREGATE_ACTIVE_STABLECOINS: readonly WorkerRuntimeStablecoinMeta[] =
  filterCoreAggregateStablecoins(WORKER_ACTIVE_STABLECOINS);

export const WORKER_CORE_AGGREGATE_ACTIVE_IDS: ReadonlySet<string> = new Set(
  WORKER_CORE_AGGREGATE_ACTIVE_STABLECOINS.map((stablecoin) => stablecoin.id),
);

export const WORKER_CORE_AGGREGATE_ACTIVE_META_BY_ID: ReadonlyMap<string, WorkerRuntimeStablecoinMeta> = new Map(
  WORKER_CORE_AGGREGATE_ACTIVE_STABLECOINS.map((stablecoin) => [stablecoin.id, stablecoin]),
);
