import { throwIfAborted } from "../../lib/abort";
import {
  buildPoolIdentity, createConcentratedFeeTierIndex, createKnownPoolIdentityIndex, resolvePairViewPoolId,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { buildSymbolLookups } from "../../cron/dex-liquidity/pool-helpers";
import { fetchCurveCensus, buildCurveLookups } from "../../cron/dex-liquidity/fetch-primary";
import { fetchUniV3Data, fetchUniswapV4Data } from "../../cron/dex-liquidity/subgraph-source-families";
import {
  accumulateNativeScoringPools, prepareNativeScoringPools,
} from "../../cron/dex-liquidity/native-scoring-pools";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import type { FluidSwapStatus } from "@shared/types/dex-liquidity";
import { STAGED_POOL_CONFIDENCE_HORIZON_HOURS } from "../../cron/dex-discovery/types";
import { createIndependentTokenPriceMemo } from "../../cron/dex-liquidity/independent-pool-value";
import {
  buildDexDirectApiFetchers, compactDirectApiProviderEntry, integrateDirectApiLiquidityPhase,
} from "../../cron/dex-liquidity/orchestrator-phases/direct-api";
import {
  isPoolBelowReserveFloor,
  type BelowFloorReserveMap,
  type ReadonlyBelowFloorReserveMap,
} from "../../cron/dex-liquidity/constants";
import type { PoolEntry, SourcePoolGraph } from "../../cron/dex-liquidity/types";
import type { FullDirectReplayInjector } from "./dex-without-dl-replay";

function exactKey(pool: PoolEntry) {
  return buildPoolIdentity({
    chain: pool.chain, protocol: pool.project, poolAddressOrId: pool.poolId, tokenAddresses: [],
  }).exactPoolKey;
}

/** A live pause check postdates the pinned scoring clock. Recover the original
 * exact-address observation even when it was attached to a removed Yields row. */
export function restoreReplayFluidStatuses(
  stage: ReadonlyMap<string, SourcePoolGraph>, incoming: ReadonlyMap<string, SourcePoolGraph>,
): number {
  const statuses = new Map<string, FluidSwapStatus | null>();
  for (const graph of stage.values()) for (const pool of graph.pools) {
    const status = pool.extra?.fluidSwapStatus;
    if (pool.project !== "fluid" || !status?.poolAddress) continue;
    const key = exactKey(pool);
    if (!key || key !== canonicalExitRouteAssetKey(pool.chain, status.poolAddress)) continue;
    const prior = statuses.get(key);
    statuses.set(key, prior === undefined || (prior?.status === status.status && prior.checkedAtSec === status.checkedAtSec)
      ? status : null);
  }
  const recovered = new Set<string>();
  for (const graph of incoming.values()) for (const pool of graph.pools) {
    if (pool.project !== "fluid") continue;
    const key = exactKey(pool);
    const status = key && statuses.get(key);
    pool.extra ??= {};
    if (key && status) {
      pool.extra.fluidSwapStatus = status;
      recovered.add(key);
    } else {
      delete pool.extra.fluidSwapStatus;
    }
  }
  return recovered.size;
}

/** Resolve pre-decay registry TVL for decayed stage pools whose physical key is in `belowFloorKeys`. */
async function loadReplayPreDecayTvlByPool(
  db: D1Database,
  syncStartSec: number,
  registryEvaluatedAtSec: number,
  belowFloorKeys: ReadonlyBelowFloorReserveMap,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!belowFloorKeys.size) return result;
  const rows = await db
    .prepare(
      `SELECT stablecoin_id, source, pool_id, chain, protocol, base_token, quote_token, tvl_usd
       FROM dex_pool_registry
       WHERE refreshed_at >= ? AND refreshed_at <= ?`,
    )
    .bind(syncStartSec - STAGED_POOL_CONFIDENCE_HORIZON_HOURS * 3600 - 60, registryEvaluatedAtSec)
    .all<{
      stablecoin_id: string;
      source: string;
      pool_id: string;
      chain: string;
      protocol: string;
      base_token: string | null;
      quote_token: string | null;
      tvl_usd: number | null;
    }>();
  for (const row of rows.results ?? []) {
    if (row.tvl_usd == null || !Number.isFinite(row.tvl_usd)) continue;
    let physicalKey: string | null = belowFloorKeys.has(row.pool_id) ? row.pool_id : null;
    if (!physicalKey) {
      const pairOf = resolvePairViewPoolId(row.chain, row.pool_id, row.base_token, row.quote_token);
      if (pairOf) {
        const scoped = canonicalExitRouteScopedKey(row.chain, pairOf);
        if (belowFloorKeys.has(scoped)) physicalKey = scoped;
      }
    }
    if (!physicalKey && canonicalExitRouteChain(row.chain) === "ton") {
      const { exactPoolKey } = buildPoolIdentity({
        chain: row.chain, protocol: row.protocol, poolAddressOrId: row.pool_id, tokenAddresses: [],
      });
      if (exactPoolKey && belowFloorKeys.has(exactPoolKey)) physicalKey = exactPoolKey;
    }
    if (!physicalKey) continue;
    const mapKey = `${row.stablecoin_id}\u0000${row.source}\u0000${physicalKey}`;
    const existing = result.get(mapKey);
    result.set(mapKey, existing == null ? row.tvl_usd : Math.max(existing, row.tvl_usd));
  }
  return result;
}

/** The accepted stage already contains other direct and discovery pools. A
 * current physical observation replaces a registry copy once, per credited coin. */
export function mergeReplayInventory(
  metrics: Map<string, SourcePoolGraph>, incoming: Map<string, SourcePoolGraph>,
  belowFloorKeys?: ReadonlyBelowFloorReserveMap,
  preDecayTvlByPool?: ReadonlyMap<string, number>,
): number {
  if (belowFloorKeys?.size) {
    for (const [coin, graph] of metrics) {
      graph.pools = graph.pools.filter((pool) => {
        const key = exactKey(pool);
        if (!key) return true;
        const measured = belowFloorKeys.get(key);
        if (measured === undefined) return true;
        const claimTvl = pool.extra?.measurement?.decayed === true
          ? (preDecayTvlByPool?.get(`${coin}\u0000${pool.source}\u0000${key}`) ?? null)
          : pool.tvlUsd;
        return !isPoolBelowReserveFloor(claimTvl, measured);
      });
    }
  }
  let additions = 0;
  for (const [coin, graph] of incoming) {
    const retained = metrics.get(coin) ?? { stablecoinId: coin, symbol: graph.symbol, pools: [] };
    const current = new Map(retained.pools.map((pool, index) => [exactKey(pool), index]));
    for (const pool of graph.pools) {
      const key = exactKey(pool);
      if (!key || isPoolBelowReserveFloor(pool.tvlUsd, belowFloorKeys?.get(key)) || pool.source !== "direct_api") continue;
      const index = current.get(key);
      if (index !== undefined) {
        const prior = retained.pools[index]!;
        if (prior.source === "direct_api" && prior.liveDirectApi === true) continue;
        retained.pools[index] = pool;
      } else {
        current.set(key, retained.pools.length);
        retained.pools.push(pool);
      }
      additions++;
    }
    metrics.set(coin, retained);
  }
  return additions;
}

/** Calls only provider readers. No breaker, cursor, price-cache or execution snapshot writers. */
export function createFullDirectReplayInjector(graphApiKey: string | null): FullDirectReplayInjector {
  return async ({ db, metrics, stage, signal }) => {
    const lookups = buildSymbolLookups();
    const { stablecoinPriceById, validationReferences } = stage.sourceState;
    const { chainAddressToId, symbolToChainScopedIds, symbolToIds } = lookups;
    const notes = [
      `Live provider reads started at ${new Date().toISOString()}. The replay keeps the historical stage and quote clocks. Newer volume readings are ineligible.`,
    ];
    const census = await fetchCurveCensus(signal);
    const curve = await buildCurveLookups(census, symbolToIds, symbolToChainScopedIds, chainAddressToId, validationReferences);
    notes.push(`Curve census returned ${census.filter(Boolean).length}/${census.length} chains.`);
    census.length = 0;
    const candidates = curve.nativeCandidates ?? [];
    if (graphApiKey) {
      const v3 = await fetchUniV3Data(graphApiKey, symbolToChainScopedIds, chainAddressToId, signal, validationReferences);
      const v4 = await fetchUniswapV4Data(graphApiKey, new Map(), signal, chainAddressToId);
      candidates.push(...v3.nativeCandidates ?? [], ...v4.nativeCandidates ?? []);
      for (const [name, family] of [["V3", v3], ["V4", v4]] as const) {
        if (family.failedChains.length) notes.push(`Uniswap ${name} failed on ${family.failedChains.join(", ")}.`);
      }
    } else {
      notes.push("Partial live comparison. GRAPH_API_KEY unavailable, so fresh Uniswap V3 and V4 inventory is excluded.");
    }
    const belowFloorKeys: BelowFloorReserveMap = curve.belowFloorKeys ?? new Map<string, number>();
    const pools = await prepareNativeScoringPools({
      belowFloorKeys,
      db, candidates, chainAddressToId, stablecoinPriceById, signal, graphApiKey,
      deadlineMs: Infinity, replayAsOfSec: stage.poolState.registryEvaluatedAtSec,
    });
    const incoming = new Map<string, SourcePoolGraph>();
    const known = createKnownPoolIdentityIndex();
    accumulateNativeScoringPools({
      pools, metrics: incoming, known, fees: createConcentratedFeeTierIndex(), chainAddressToId,
      symbolToChainScopedIds, stablecoinPriceById, validationReferences, measuredTargetCapturedAt: stage.syncStartSec,
    });
    for (const protocol of graphApiKey ? ["curve", "uniswap-v3", "uniswap-v4"] : ["curve"]) {
      const rows = pools.filter((pool) => pool.protocol === protocol);
      const days = rows.filter((row) => row.volumeReading.volume24hUsd != null).length;
      const weeks = rows.filter((row) => row.volumeReading.volume7dUsd != null).length;
      notes.push(`${protocol} supplied ${rows.length} bounded pools, ${days} daily readings and ${weeks} complete weeks at the volume cutoff.`);
    }
    const memo = createIndependentTokenPriceMemo();
    for (const adapter of buildDexDirectApiFetchers({ db, graphApiKey, ...lookups, stablecoinPriceById, mode: "replay" })) {
      if (!["fluid", "ton-dex", "meteora"].includes(adapter.normalizedProtocol)) continue;
      const timeout = AbortSignal.timeout(60_000);
      const providerSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const capturedAt = Math.floor(Date.now() / 1000);
      const entry = await (async () => {
        const result = await adapter.fn(providerSignal);
        const withheld = await adapter.boundValues?.(result.pools, providerSignal, memo);
        return compactDirectApiProviderEntry({ ...adapter, result }, lookups, withheld);
      })().catch(() => null);
      throwIfAborted(signal);
      if (!entry) { notes.push(`${adapter.name} live read unavailable.`); continue; }
      const { result, counts } = entry;
      notes.push(`${adapter.name} supplied ${counts.retainedPoolCount} tracked pools${!result.ok || result.degraded ? " (partial)" : ""}.`);
      await integrateDirectApiLiquidityPhase({
        ...lookups, directApiPools: result.pools, belowFloorKeys, knownPoolIndex: known, metrics: incoming,
        priceObservations: new Map(), validationReferences, stablecoinPriceById,
        preprocessedPoolCounts: counts, volumeObservedAtSec: capturedAt,
      });
    }
    // A missing day remains eligible for the same exact registry handoff as
    // a failed live read. Never let a newer provider day block that handoff.
    for (const graph of incoming.values()) for (const pool of graph.pools) {
      const reading = pool.volumeReading;
      if (reading?.observedAtSec != null && reading.observedAtSec > stage.poolState.registryEvaluatedAtSec) {
        if (reading.volume7dObservedAtSec === undefined) reading.volume7dObservedAtSec = reading.observedAtSec;
        reading.volume24hUsd = pool.volumeUsd1d = null;
        reading.observedAtSec = null;
      }
    }
    const preDecayTvlByPool = await loadReplayPreDecayTvlByPool(
      db, stage.syncStartSec, stage.poolState.registryEvaluatedAtSec, belowFloorKeys,
    );
    const added = mergeReplayInventory(metrics, incoming, belowFloorKeys, preDecayTvlByPool);
    notes.push(`Added or refreshed ${added} coin-pool rows after physical deduplication.`);
    return { notes, belowFloorKeys };
  };
}
