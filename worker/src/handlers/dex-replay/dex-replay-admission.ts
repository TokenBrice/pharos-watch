import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import {
  buildPoolIdentity,
  createConcentratedFeeTierIndex,
  createKnownPoolIdentityIndex,
  getIdentityDedupReason,
  matchConcentratedFeeTier,
  parseTrailingFeePips,
  registerConcentratedFeeTier,
  registerKnownPoolExactStablecoin,
  registerKnownPoolIdentity,
  type KnownPoolIdentityIndex,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import type { ReplayPoolAdmission } from "../../cron/dex-liquidity/staging-merge";
import type { AuthoritativeStagedPoolConfirmationIndex } from "../../cron/dex-liquidity/orchestrator-phases/authoritative";
import type { LoadedDexLiquidityScoringStage } from "../../cron/dex-liquidity/scoring-stage";
import type { PoolEntry, SourcePoolGraph } from "../../cron/dex-liquidity/types";

export type ReplayRawCensusAuthority = "applied" | "unavailable";

export interface ReplayAdmissionOptions {
  /**
   * Authoritative confirmation built from raw provider census keys (`authoritativeExactPoolKeys`).
   * Omit when the stage capture lacks raw provider census keys: post-DL-dedupe `candidateMetrics`
   * must never synthesize `enforcedChainsByProtocol`.
   */
  authoritativeConfirmation?: AuthoritativeStagedPoolConfirmationIndex;
  /**
   * Surviving non-DL exact pool keys (per coin) whose DL-sourced 24h volume was stripped
   * before replay, so a fresh non-DL registry reading may hand off volume without merging a duplicate.
   */
  strippedVolumeKeysByCoin?: ReadonlyMap<string, ReadonlySet<string>>;
}

function tokens(pool: PoolEntry): string[] {
  const model = pool.extra?.ammExecutionModel;
  if (model) return model.tokens.map((token) => token.address);
  const target = pool.extra?.measuredExecutionTarget ?? pool.extra?.measuredExecutionTargets?.[0];
  if (target) return [target.tokenIn.address, target.tokenOut.address];
  const prefix = `fp:${canonicalExitRouteChain(pool.chain)}:${normalizeProtocol(pool.project)}:`;
  return pool.candidateFingerprint?.startsWith(prefix) ? pool.candidateFingerprint.slice(prefix.length).split(":") : [];
}

function validFeePips(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100_000 ? value : null;
}

/**
 * Exact fee pips for concentrated-liquidity tier matching. Never substitute a DL
 * row's `symbol` for DL `poolMeta`: DL rows carry exact fee pips from `poolMeta`
 * admission metadata (`feeTierPips`) or measured execution targets, while non-DL
 * staged rows carry trailing `%` in `symbol` and direct-API rows carry `extra.feeTier`.
 */
function feePipsOf(pool: PoolEntry): number | null {
  const direct = validFeePips(pool.feeTierPips);
  if (direct != null) return direct;
  const targetFee = validFeePips(
    pool.extra?.measuredExecutionTarget?.feePips ?? pool.extra?.measuredExecutionTargets?.[0]?.feePips,
  );
  if (targetFee != null) return targetFee;
  if (pool.source === "dl") return null;
  const fromSymbol = parseTrailingFeePips(pool.symbol);
  if (fromSymbol != null) return fromSymbol;
  const feeTierBps = pool.extra?.feeTier;
  if (pool.source === "direct_api" && typeof feeTierBps === "number" && Number.isFinite(feeTierBps) && feeTierBps > 0) {
    return validFeePips(Math.round(feeTierBps * 100));
  }
  return null;
}

function identityOf(pool: PoolEntry) {
  const feePips = feePipsOf(pool);
  const feeTierBps = feePips != null ? feePips / 100 : pool.extra?.feeTier;
  return buildPoolIdentity({
    chain: pool.chain,
    protocol: pool.project,
    poolAddressOrId: pool.poolId,
    tokenAddresses: tokens(pool),
    poolType: pool.poolType,
    feeTierBps,
  });
}

function include(map: Map<string, Set<string>>, key: string, value: string) {
  map.set(key, (map.get(key) ?? new Set()).add(value));
}

function hasRawAuthoritativeCensus(index: AuthoritativeStagedPoolConfirmationIndex | undefined): boolean {
  if (!index) return false;
  for (const chains of index.enforcedChainsByProtocol.values()) {
    if (chains.size > 0) return true;
  }
  return false;
}

/** A stage is already admitted. Never rerun discovery over an unchanged pool graph. */
export function replayAdmission(
  stage: LoadedDexLiquidityScoringStage,
  metrics: Map<string, SourcePoolGraph>,
  options?: ReplayAdmissionOptions,
) {
  const known = createKnownPoolIdentityIndex();
  const fees = createConcentratedFeeTierIndex();
  const rawCensusAuthority: ReplayRawCensusAuthority = hasRawAuthoritativeCensus(options?.authoritativeConfirmation)
    ? "applied"
    : "unavailable";
  // Only enforce authoritative confirmation when raw provider census keys (`authoritativeExactPoolKeys`)
  // are available. Reconstructing `enforcedChainsByProtocol` from post-DL-dedupe `metrics` vetoes
  // removed DL Orca/PancakeSwap pools and mis-infers Raydium's non-paginated `physicalPoolCensus`.
  const confirmation: AuthoritativeStagedPoolConfirmationIndex = options?.authoritativeConfirmation ?? {
    enforcedChainsByProtocol: new Map(),
    confirmedExactKeysByProtocol: new Map(),
  };
  const removed = new Map<string, KnownPoolIdentityIndex>();
  const removedExactKeysByCoin = new Map<string, Set<string>>();
  const removedFees = createConcentratedFeeTierIndex();
  for (const [coin, graph] of stage.poolState.metrics) {
    for (const pool of graph.pools) {
      if (pool.source !== "dl") continue;
      const identity = identityOf(pool);
      if (identity.exactPoolKey) include(removedExactKeysByCoin, coin, identity.exactPoolKey);
      const key = `${coin}|${normalizeProtocol(pool.project)}`;
      const index = removed.get(key) ?? createKnownPoolIdentityIndex();
      registerKnownPoolIdentity(index, identity);
      removed.set(key, index);
      const feePips = feePipsOf(pool);
      if (feePips != null) {
        registerConcentratedFeeTier(removedFees, coin, {
          chain: pool.chain,
          project: pool.project,
          pool: pool.poolId,
          underlyingTokens: tokens(pool),
          poolMeta: null,
          feePips,
        });
      }
    }
  }
  for (const [coin, graph] of metrics) {
    for (const pool of graph.pools) {
      const identity = identityOf(pool);
      registerKnownPoolIdentity(known, identity);
      registerKnownPoolExactStablecoin(known, identity, coin);
      const feePips = feePipsOf(pool);
      if (feePips != null) {
        registerConcentratedFeeTier(fees, coin, {
          chain: pool.chain,
          project: pool.project,
          pool: pool.poolId,
          underlyingTokens: tokens(pool),
          poolMeta: null,
          feePips,
        });
      }
    }
  }
  const strippedVolumeKeysByCoin = options?.strippedVolumeKeysByCoin;
  const admit: ReplayPoolAdmission = (row, entry, counts) => {
    const { identity, feeTierPairKey, feePips } = entry;
    // Exact physical addresses recover per coin regardless of protocol slug
    // (and allow non-DL volume handoff for surviving direct pools whose DL volume was stripped).
    if (
      identity.exactPoolKey &&
      (removedExactKeysByCoin.get(row.stablecoinId)?.has(identity.exactPoolKey) ||
        strippedVolumeKeysByCoin?.get(row.stablecoinId)?.has(identity.exactPoolKey))
    ) {
      return true;
    }
    const index =
      removed.get(`${row.stablecoinId}|${normalizeProtocol(entry.dexId)}`) ??
      removed.get(`${row.stablecoinId}|${normalizeProtocol(row.protocol)}`);
    if (!index) return false;
    const tier = matchConcentratedFeeTier(removedFees, row.stablecoinId, feeTierPairKey, feePips, identity.exactPoolKey);
    if (tier) return tier === "match" && counts.feeTier.get(`${feeTierPairKey}|${feePips}`) === 1;
    // An opaque id can stand in for just one pool. Never fan out to every pair with the same tokens.
    return getIdentityDedupReason(identity, index, {
      derived: counts.derived.get(identity.derivedMatchKey ?? "") ?? 0,
      wildcard: counts.wildcard.get(identity.optionalWildcardKey ?? "") ?? 0,
    }, { allowOptionalWildcard: true }) != null;
  };
  return { known, fees, confirmation, rawCensusAuthority, admit };
}
