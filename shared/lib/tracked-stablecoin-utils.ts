import {
  WORKER_ACTIVE_STABLECOINS,
  WORKER_TRACKED_META_BY_ID,
  WORKER_TRACKED_STABLECOINS,
  type WorkerRuntimeStablecoinMeta,
} from "./stablecoins/worker-runtime-registry";
import { isActiveStablecoinMeta, isPreLaunchStablecoinMeta } from "./stablecoins/status";
import {
  resolveTrackedContractConfigCore,
  type ResolveTrackedContractConfigOptions,
} from "./stablecoins/tracked-contract-selection";

export const YIELD_BEARING_STABLECOINS = WORKER_TRACKED_STABLECOINS.filter(
  (stablecoin) =>
    stablecoin.flags.yieldBearing
    && (isActiveStablecoinMeta(stablecoin) || isPreLaunchStablecoinMeta(stablecoin)),
);

export const ACTIVE_YIELD_BEARING_STABLECOINS = WORKER_ACTIVE_STABLECOINS.filter(
  (stablecoin) => stablecoin.flags.yieldBearing,
);

export interface ResolvedTrackedContractConfig {
  stablecoin: WorkerRuntimeStablecoinMeta;
  contractAddress: string;
  decimals: number;
}

export function resolveTrackedContractConfig(
  stablecoinId: string,
  chainId: string,
  options?: ResolveTrackedContractConfigOptions,
): ResolvedTrackedContractConfig | null {
  const stablecoin = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!stablecoin) return null;

  const resolved = resolveTrackedContractConfigCore(stablecoin, chainId, options);
  return resolved ? { stablecoin, ...resolved } : null;
}
