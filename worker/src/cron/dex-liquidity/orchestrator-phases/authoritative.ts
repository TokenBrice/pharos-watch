import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import { DIRECT_API_POOL_MIN_TVL_USD } from "../../../lib/dex-api-pool-shaping";
import { buildPoolIdentity } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { normalizeProtocol } from "../../../lib/dex-liquidity-pool-identity/normalize-protocol";
import type { LlamaPool } from "../types";
import type { DirectApiFetchPhaseEntry } from "./direct-api";

export interface AuthoritativeStagedPoolConfirmationIndex {
  enforcedChainsByProtocol: Map<string, Set<string>>;
  confirmedExactKeysByProtocol: Map<string, Set<string>>;
}

export function buildAuthoritativeStagedPoolConfirmationIndex(
  results: Array<Omit<DirectApiFetchPhaseEntry, "counts" | "measuredExecutionPools">>,
): AuthoritativeStagedPoolConfirmationIndex {
  const enforcedChainsByProtocol = new Map<string, Set<string>>();
  const confirmedExactKeysByProtocol = new Map<string, Set<string>>();

  for (const entry of results) {
    const pagination = entry.result.pagination;
    const incompleteChains = entry.result.physicalPoolCensus?.incompleteChains ?? [];
    if (
      // A bounded sample never saw most of its protocol, so a pool missing from
      // it is not evidence that the pool does not exist.
      entry.censusScope !== "exhaustive" ||
      entry.result.censusScope === "bounded-sample" ||
      !entry.result.ok ||
      entry.result.degraded ||
      // A source that names its unfinished chains keeps authority on the others.
      (pagination != null && (!pagination.headRefreshed ||
        ((pagination.state !== "complete" || !pagination.cycleCompleted) && incompleteChains.length === 0)))
    ) {
      continue;
    }

    // Only the raw provider census can confirm a staged pool. `result.pools` has
    // been compacted down to pools holding a tracked token by this point, and
    // enforcing against that subset vetoes real pools the compaction removed.
    // A census that produced no identity at all — a silent empty response, an
    // adapter that resolved nothing — carries no evidence either; enforcing on
    // it rejects every staged pool for the protocol on the strength of nothing.
    // The same holds for each chain on its own.
    const rawExactPoolKeys = entry.authoritativeExactPoolKeys;
    if (!rawExactPoolKeys || rawExactPoolKeys.size === 0) continue;

    const chainsWithKeys = new Set<string>();
    for (const key of rawExactPoolKeys) {
      const separator = key.indexOf(":");
      if (separator > 0 && separator < key.length - 1) chainsWithKeys.add(key.slice(0, separator));
    }
    const completeChains = entry.supportedChains
      .filter((chain) => chainsWithKeys.has(chain) && !incompleteChains.includes(chain));
    if (completeChains.length === 0) continue;
    const enforcedChains = enforcedChainsByProtocol.get(entry.normalizedProtocol) ?? new Set<string>();
    for (const chain of completeChains) enforcedChains.add(chain);
    enforcedChainsByProtocol.set(entry.normalizedProtocol, enforcedChains);

    const confirmedExactKeys = confirmedExactKeysByProtocol.get(entry.normalizedProtocol) ?? new Set<string>();
    for (const exactPoolKey of rawExactPoolKeys) {
      confirmedExactKeys.add(exactPoolKey);
    }
    confirmedExactKeysByProtocol.set(entry.normalizedProtocol, confirmedExactKeys);
  }

  return {
    enforcedChainsByProtocol,
    confirmedExactKeysByProtocol,
  };
}

/**
 * When the same-run Orca Solana direct-API census completed exhaustively, drop
 * live DeFiLlama Orca Solana pools at or above the direct census floor that the
 * census did not confirm, except pools backed by a fresh positive `cg_onchain`
 * reading (protects live pools whose non-USD leg Orca omits from its TVL filter).
 */
export function filterPrimaryPoolsByAuthoritativeOrcaCensus(
  pools: LlamaPool[],
  confirmedOrcaKeys: ReadonlySet<string>,
  freshPositiveCgOnchainPoolKeys: ReadonlySet<string>,
): {
  filteredPools: LlamaPool[];
  skippedCount: number;
} {
  const filteredPools: LlamaPool[] = [];
  let skippedCount = 0;
  for (const pool of pools) {
    if (
      normalizeProtocol(pool.project) === "orca" &&
      canonicalExitRouteChain(pool.chain) === "solana" &&
      Number.isFinite(pool.tvlUsd) &&
      pool.tvlUsd >= DIRECT_API_POOL_MIN_TVL_USD
    ) {
      const { exactPoolKey } = buildPoolIdentity({
        chain: pool.chain,
        protocol: pool.project,
        poolAddressOrId: pool.pool,
        tokenAddresses: [],
      });
      if (
        exactPoolKey != null &&
        !confirmedOrcaKeys.has(exactPoolKey) &&
        !freshPositiveCgOnchainPoolKeys.has(exactPoolKey)
      ) {
        skippedCount++;
        continue;
      }
    }
    filteredPools.push(pool);
  }
  return { filteredPools, skippedCount };
}
