import { DEFAULT_DDR_V2_STORE_CONTRACTS } from "./storage-adapters";
import type { ComputeDepegResolverV2Options, NormalizedComputeDepegResolverOptions } from "./types";
import { allocateDdrRunId } from "./utils";

export function normalizeComputeOptions(
  input: D1Database | ComputeDepegResolverV2Options,
  signal?: AbortSignal,
): NormalizedComputeDepegResolverOptions {
  const options: ComputeDepegResolverV2Options = "db" in input ? input : { db: input };
  const runAt = options.runAt ?? Math.floor(Date.now() / 1000);
  const slot = options.slot ?? "quarter-hour";
  return {
    db: options.db,
    signal: options.signal ?? signal,
    ddrRunId: options.ddrRunId ?? allocateDdrRunId(slot, runAt),
    runAt,
    slot,
    stablecoinsCacheSafe: options.stablecoinsCacheSafe ?? true,
    depegPipelineHealthy: options.depegPipelineHealthy ?? true,
    storeContracts: options.storeContracts ?? DEFAULT_DDR_V2_STORE_CONTRACTS,
  };
}
