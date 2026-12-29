import { forDexPriceCandidateCollection } from "../../../lib/dex-liquidity-price-sanity";
import { logWorkerEventArgs } from "../../../lib/structured-log";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import type { PriceValidationReferences } from "../../../lib/price-validation";
import type { ChainRpcConfig } from "../../../lib/chain-registry";
import { CIRCUIT_SOURCE } from "../../../lib/constants";
import { CG_ONCHAIN_MIN_RESERVE_USD } from "../../../lib/coingecko-onchain";
import {
  recordOutcomeSafe,
  shouldAttemptFetch,
  type CircuitOutcomeRecord,
  type CircuitState,
} from "../../../lib/circuit-breaker";
import type { OverloadRetryOptions } from "../../../lib/d1-overload-retry";
import { abortError, throwIfAborted } from "../../../lib/abort";
import type { DexApiPool, DexApiPricingOnlyInvalidation } from "../../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, convertToGtNewPools, extractPriceObservations, hydrateDirectApiPoolMetadata, isEligibleDirectApiPool, makeDexApiFetchResult, normalizeDexApiPoolsForMerge } from "../../../lib/dex-api-pool-shaping";
import { resolveStablecoinIdForDexApiToken } from "../../../lib/dex-api-token-pricing";
import { fetchFluidPools, FLUID_SUPPORTED_CHAINS } from "../fetch-fluid";
import { fetchRaydiumPools } from "../fetch-raydium";
import { fetchOrcaPools } from "../fetch-orca";
import { fetchMeteoraPools } from "../fetch-meteora";
import { fetchTonDexPools } from "../fetch-ton-dex";
import { fetchPancakeSwapPools, PANCAKESWAP_SUPPORTED_CHAINS } from "../fetch-pancakeswap";
import { fetchSlipstreamPools } from "../fetch-slipstream";
import { AERO_CHAINS, createAeroSugarSweep, fetchAeroBasicPools, fetchAeroSlipstreamPools } from "../fetch-aero";
import { fetchUniswapV3BscShadowPools } from "../fetch-uniswap-v3-bsc";
import { mergeGtPools } from "../fetch-crawlers";
import {
  capDirectApiPoolValues,
  createIndependentTokenPriceMemo,
  flushIndependentTokenPriceMemo,
  type IndependentTokenPriceMemo,
} from "../independent-pool-value";
import { addSecondaryPoolContribution } from "../pool-contribution";
import { recordBelowFloorReserve, type BelowFloorReserveMap } from "../constants";
import { parsePoolSymbols } from "../pool-helpers";
import { normalizeProtocol } from "../../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { buildDirectApiPoolIdentity } from "../../../lib/dex-market-primitives/direct-source-helpers";
import {
  buildPrimaryPoolKey,
  countPoolIdentityKeys,
  partitionByKnownIdentity,
  registerKnownPoolExactStablecoin,
  registerKnownPoolIdentity,
  type KnownPoolIdentityIndex,
} from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import type {
  DexPoolDirectVolumeReading,
  DexPriceObs,
  GtNewPool,
  LiquidityFallbackCounters,
  SourcePoolGraph,
  PoolEntry,
  SymbolLookups,
} from "../types";
import { mergeDexPriceObservationMap } from "../subgraph-helpers";
import { DIRECT_API_FETCH_PHASE_CONCURRENCY, DIRECT_API_PROVIDER_TIMEOUT_MS } from "../direct-api-policy";
import { safeErrorMessage } from "../../../lib/safe-error-message";
import { toErrorMessage } from "@shared/lib/error-utils";
import { mapWithConcurrency } from "../../../lib/concurrency";
import {
  applyRegisteredExecutionTargetOutput,
  buildRegisteredDirectApiExecutionTarget,
  type DirectApiExecutionTargetContext,
} from "../process-pool-execution-capability";

import type { PaginatedDexApiFetchResult } from "../../../lib/dex-market-primitives/source-pagination-state";
/**
 * Whether a provider's response is an exhaustive census of its protocol on the
 * chains it declares, or only a bounded sample of it. Only an exhaustive census
 * may veto an independently staged pool (see
 * `buildAuthoritativeStagedPoolConfirmationIndex`): a sample that misses a pool
 * proves nothing about that pool's existence.
 */
export type DirectApiCensusScope = "exhaustive" | "bounded-sample";

export interface DexPoolSourceAdapter {
  name: string;
  circuitKey: string;
  normalizedProtocol: string;
  /**
   * `DexApiPool.source` family this adapter emits. `acceptedByProtocolChain`
   * keys are `source:chain`, so an adapter whose emitted source differs from
   * `normalizedProtocol` (the slipstream and CLMM slots) declares it here to keep
   * per-chain telemetry aligned with the accepted counts. Defaults to
   * `normalizedProtocol`.
   */
  poolSource?: string;
  /** Multiple `DexApiPool.source` families emitted by one multi-venue adapter (e.g. TON DEX). */
  poolSources?: readonly string[];
  supportedChains: string[];
  /** Explicit maximum census authority; a run may downgrade it, never upgrade it. */
  censusScope: DirectApiCensusScope;
  fn: (signal?: AbortSignal) => Promise<PaginatedDexApiFetchResult>;
}
export interface DirectApiFetcher extends DexPoolSourceAdapter {
  /** Bounds the fetched pools at DefiLlama prices, outside the provider's circuit: a failure there fails the source, not the provider. */
  boundValues?: (pools: DexApiPool[], signal?: AbortSignal, memo?: IndependentTokenPriceMemo) => Promise<Set<DexApiPool>>;
}


export interface DirectApiFetchPhaseEntry {
  name: string;
  circuitKey: string;
  normalizedProtocol: string;
  supportedChains: string[];
  censusScope: DirectApiCensusScope;
  result: PaginatedDexApiFetchResult;
  /** Exact raw-source identities retained without keeping discarded pool objects alive. */
  authoritativeExactPoolKeys?: Set<string>;
  counts: DirectApiPoolCompactionCounts;
  measuredExecutionPools: DexApiPool[];
  confirmedPricingOnlyInvalidations?: DexApiPricingOnlyInvalidation[];
}

export interface DirectApiFetchPhaseResult {
  results: DirectApiFetchPhaseEntry[];
  pools: DexApiPool[];
  measuredExecutionPools: DexApiPool[];
  confirmedPricingOnlyInvalidations?: DexApiPricingOnlyInvalidation[];
  counts: DirectApiPoolCompactionCounts;
  failedSources: string[];
  /**
   * Partial failures: sources that completed but lost part of their capture,
   * chain-scoped where the fetcher reports it (`pancakeswap-api:bsc`). Separate
   * from `failedSources` so a degraded chain no longer hides behind `ok: true`.
   */
  degradedSources: string[];
  /**
   * Every configured `poolSource:chain` this phase attempted, including the ones
   * that returned nothing, so run metadata can show explicit zero counts.
   */
  attemptedProtocolChains: string[];
  fallbackSignals: string[];
  sourceWarnings: string[];
  circuitEvents: DirectApiCircuitEvent[];
}

export interface DirectApiPoolCompactionCounts {
  rawPoolCount: number;
  retainedPoolCount: number;
  skippedInvalidUnitCount: number;
  skippedUntrackedCount: number;
}


export interface DirectApiCircuitEvent {
  circuitKey: string;
  from: CircuitState;
  to: CircuitState;
  at: number | null;
}

class DirectApiCircuitOpenError extends Error {}

class DirectApiExecutionError extends Error {
  constructor(
    providerId: string,
    error: unknown,
    readonly circuitOutcome: CircuitOutcomeRecord | null,
  ) {
    super(`Provider ${providerId} failed: ${toErrorMessage(error)}`);
    this.name = "DirectApiExecutionError";
  }
}

async function executeDirectApiProvider(
  db: D1Database,
  fetcher: Pick<DirectApiFetcher, "name" | "circuitKey" | "fn">,
  parentSignal?: AbortSignal,
  retry?: OverloadRetryOptions,
): Promise<{ value: PaginatedDexApiFetchResult; circuitOutcome: CircuitOutcomeRecord | null }> {
  const { name, circuitKey, fn } = fetcher;
  const providerId = `dex-direct-api:${name.toLowerCase().replaceAll(/\s+/g, "-")}`;
  if (!(await shouldAttemptFetch(db, circuitKey, { retry, signal: parentSignal }))) {
    throw new DirectApiCircuitOpenError();
  }
  throwIfAborted(parentSignal);

  const timeout = createTimeoutSignal({
    timeoutMs: DIRECT_API_PROVIDER_TIMEOUT_MS,
    timeoutReason: new DOMException(
      `provider ${providerId} timed out after ${DIRECT_API_PROVIDER_TIMEOUT_MS}ms`,
      "TimeoutError",
    ),
    parentSignal,
  });

  try {
    const value = await fn(timeout.signal);
    if (!timeout.isTimedOut()) throwIfAborted(parentSignal);
    const circuitOutcome = await recordOutcomeSafe(db, circuitKey, value.ok && !timeout.isTimedOut());
    return { value, circuitOutcome };
  } catch (error) {
    const parentAborted = Boolean(parentSignal?.aborted && !timeout.isTimedOut());
    if (parentAborted) throw abortError(parentSignal);
    const circuitOutcome = await recordOutcomeSafe(db, circuitKey, false);
    throw new DirectApiExecutionError(providerId, error, circuitOutcome);
  } finally {
    timeout.dispose();
  }
}

function hasTrackedDirectApiToken(
  pool: DexApiPool,
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
): boolean {
  return pool.tokens.some(
    (token) =>
      resolveStablecoinIdForDexApiToken(pool.chain, token, lookups.chainAddressToId, lookups.symbolToChainScopedIds) !=
      null,
  );
}

export function compactDirectApiProviderEntry(
  entry: Omit<DirectApiFetchPhaseEntry, "counts" | "measuredExecutionPools">,
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
  withheld?: ReadonlySet<DexApiPool>,
): DirectApiFetchPhaseEntry {
  const rawPools = entry.result.pools;
  // Warnings (a handful of malformed rows on one page) do not invalidate the
  // census, but they must not switch the confirmation set over to the compacted
  // `entry.result.pools` either: that list is filtered down to tracked tokens
  // below, so reading it back as "what the provider knows" vetoes every staged
  // pool the compaction dropped. Collect the raw keys whenever the fetch itself
  // succeeded and let the index decide whether the census may enforce.
  const authoritativeExactPoolKeys =
    entry.normalizedProtocol !== "uniswap-v3-shadow" && entry.result.ok && !entry.result.degraded
      ? new Set<string>(entry.result.physicalPoolCensus?.exactPoolKeys)
      : undefined;
  const measuredExecutionPools: DexApiPool[] = [];
  const retainedPools: DexApiPool[] = [];
  let normalizedPoolCount = 0;
  let skippedInvalidUnitCount = 0;

  for (const rawPool of rawPools) {
    if (withheld?.has(rawPool)) continue;
    if (authoritativeExactPoolKeys) {
      // Published TVL admits a pool to the raw census; its capped value decides
      // whether the pool may still confirm a remembered row at or above the floor.
      const exactPoolKey = buildDirectApiPoolIdentity(rawPool).exactPoolKey;
      if (exactPoolKey && rawPool.tvlUsd >= DIRECT_API_POOL_MIN_TVL_USD) authoritativeExactPoolKeys.add(exactPoolKey);
      else if (exactPoolKey) authoritativeExactPoolKeys.delete(exactPoolKey);
    }
    if (
      (rawPool.source === "pancakeswap" ||
        rawPool.source === "uniswap-v3-shadow" ||
        rawPool.source === "aerodrome-slipstream" ||
        rawPool.source === "aero-slipstream" ||
        rawPool.source === "fluid") &&
      hasTrackedDirectApiToken(rawPool, lookups)
    ) {
      measuredExecutionPools.push(
        rawPool.source === "fluid"
          ? { ...rawPool, tokens: rawPool.tokens.map((token) => ({ ...token })) }
          : rawPool,
      );
    }
    // Exact-execution shadow censuses do not alter liquidity scores or price
    // consensus before their separate activation reviews.
    if (rawPool.source === "uniswap-v3-shadow") continue;

    // Normalize one pool at a time so the full raw provider graph never
    // coexists with a second full normalized graph.
    const normalized = normalizeDexApiPoolsForMerge([rawPool]);
    skippedInvalidUnitCount += normalized.skippedInvalidUnitCount;
    const pool = normalized.pools[0];
    if (!pool) continue;
    normalizedPoolCount++;
    if (hasTrackedDirectApiToken(pool, lookups)) {
      retainedPools.push(pool);
    }
  }

  // The fetch result owns this array. Replacing it here drops the raw provider
  // graph before the serialized phase advances to the next provider.
  const confirmedPricingOnlyInvalidations = entry.result.confirmedPricingOnlyInvalidations;
  entry.result.pools = retainedPools;
  return {
    ...entry,
    ...(authoritativeExactPoolKeys ? { authoritativeExactPoolKeys } : {}),
    ...(confirmedPricingOnlyInvalidations?.length ? { confirmedPricingOnlyInvalidations } : {}),
    counts: {
      rawPoolCount: rawPools.length,
      retainedPoolCount: retainedPools.length,
      skippedInvalidUnitCount,
      skippedUntrackedCount: normalizedPoolCount - retainedPools.length,
    },
    measuredExecutionPools,
  };
}

export interface DirectApiIntegrationResult {
  directApiDedupSkippedByAddress: number;
  directApiDedupSkippedByDerivedIdentity: number;
  directApiDedupSkippedByOptionalWildcardIdentity: number;
  directApiSkippedUntracked: number;
  directApiSkippedInvalidUnits: number;
  directApiSkippedBelowTvlThreshold: number;
  directApiSkippedAboveTvlSanityCap: number;
  acceptedByProtocolChain: Record<string, number>;
  excludedByReason: Record<string, number>;
}

export function buildDexDirectApiFetchers(params: {
  mode?: import("../../../lib/dex-market-primitives/pool-volume-sanity").PoolVolumeMode;
  db: D1Database;
  graphApiKey: string | null;
  chainAddressToId: SymbolLookups["chainAddressToId"];
  symbolToChainScopedIds: SymbolLookups["symbolToChainScopedIds"];
  stablecoinPriceById: Map<string, number>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  fallbackCounters?: LiquidityFallbackCounters;
}): DirectApiFetcher[] {
  const aeroSweep = createAeroSugarSweep({
    chainAddressToId: params.chainAddressToId,
    trackedStablecoinPrices: params.stablecoinPriceById,
    chainRpcs: params.chainRpcs,
  });
  const adapters: DexPoolSourceAdapter[] = [
    {
      name: "Fluid",
      circuitKey: CIRCUIT_SOURCE.FLUID_DEX_API,
      normalizedProtocol: "fluid",
      supportedChains: [...FLUID_SUPPORTED_CHAINS],
      // Emits only pools whose tokens resolve to a tracked stablecoin, so an
      // absent pool means "not resolved here", not "does not exist".
      censusScope: "bounded-sample",
      fn: (signal) => fetchFluidPools(signal, params.chainRpcs, params.fallbackCounters, params.mode),
    },
    {
      name: "PancakeSwap",
      circuitKey: CIRCUIT_SOURCE.PANCAKESWAP_API,
      normalizedProtocol: "pancakeswap",
      // Derived from PANCAKESWAP_V3_SUBGRAPHS (no `bsc`: see fetch-pancakeswap.ts).
      supportedChains: [...PANCAKESWAP_SUPPORTED_CHAINS],
      // A chain that finishes its `TVL > $10,000` query on page 1 without
      // truncation or errors is an exhaustive census for that chain; any chain
      // spanning multiple pages or failing is listed in `incompleteChains`, and
      // runs with no single-page exhaustive chain downgrade to `bounded-sample`.
      censusScope: "exhaustive",
      fn: (signal) => fetchPancakeSwapPools(params.graphApiKey, signal, params.db),
    },
    {
      name: "Meteora",
      circuitKey: CIRCUIT_SOURCE.METEORA_API,
      normalizedProtocol: "meteora",
      supportedChains: ["solana"],
      // `dlmm.datapi.meteora.ag/pools` honours `page_size` (the `limit` spelling
      // it ignores produced 10-row pages) and reports `pages`/`current_page`,
      // but the inventory is ~126k pools: the fetcher reads a bounded head of
      // the volume-ordered list, so this provider still cannot speak for the
      // pools it never saw.
      censusScope: "bounded-sample",
      fn: fetchMeteoraPools,
    },
    {
      name: "Raydium",
      circuitKey: CIRCUIT_SOURCE.RAYDIUM_API,
      normalizedProtocol: "raydium",
      poolSource: "raydium",
      supportedChains: ["solana"],
      censusScope: "exhaustive",
      fn: fetchRaydiumPools,
    },
    {
      name: "Orca",
      circuitKey: CIRCUIT_SOURCE.ORCA_API,
      normalizedProtocol: "orca",
      poolSource: "orca",
      supportedChains: ["solana"],
      censusScope: "exhaustive",
      fn: (signal) => fetchOrcaPools(signal, params.db),
    },
    {
      name: "Aerodrome Slipstream",
      circuitKey: CIRCUIT_SOURCE.AERODROME_SLIPSTREAM_API,
      normalizedProtocol: "aerodrome",
      poolSource: "aerodrome-slipstream",
      supportedChains: ["base"],
      // Other live Aerodrome factories exist beside the one Sugar enumerates.
      // `fetchSugarPools` keeps only pools holding a tracked token, and
      // `fetchSlipstreamPools` then drops any pool with a one-sided reserve or
      // an underivable USD price. A tick-spacing-1 CL pool sitting entirely on
      // one side of its range is normal, so an omission is a coverage hole in
      // this extract rather than evidence that the pool does not exist.
      censusScope: "bounded-sample",
      fn: (signal) =>
        fetchSlipstreamPools(
          "aerodrome-slipstream",
          params.chainAddressToId,
          params.symbolToChainScopedIds,
          params.stablecoinPriceById,
          signal,
          params.chainRpcs,
          params.db,
        ),
    },
    {
      name: "Uniswap V3 BSC shadow",
      circuitKey: CIRCUIT_SOURCE.UNISWAP_V3_BSC_SHADOW,
      normalizedProtocol: "uniswap-v3-shadow",
      supportedChains: ["bsc"],
      censusScope: "bounded-sample",
      fn: (signal) => fetchUniswapV3BscShadowPools({
        db: params.db,
        chainAddressToId: params.chainAddressToId,
        trackedStablecoinPrices: params.stablecoinPriceById,
        signal,
        chainRpcs: params.chainRpcs,
      }),
    },
    {
      name: "Aero Slipstream",
      circuitKey: CIRCUIT_SOURCE.AERO_SLIPSTREAM_API,
      normalizedProtocol: "aero",
      poolSource: "aero-slipstream",
      supportedChains: [...AERO_CHAINS],
      // The Sugar census is complete, but pools without a tracked token, a
      // positive balance or a derivable USD price are dropped, as for Aerodrome.
      censusScope: "bounded-sample",
      fn: (signal) => fetchAeroSlipstreamPools(aeroSweep, signal),
    },
    {
      name: "Aero Basic",
      circuitKey: CIRCUIT_SOURCE.AERO_BASIC_API,
      normalizedProtocol: "aero",
      poolSource: "aero-basic",
      supportedChains: [...AERO_CHAINS],
      // Pools without a tracked token, positive reserves for derivation or a
      // priced side are dropped, so omissions are not absence.
      censusScope: "bounded-sample",
      fn: (signal) => fetchAeroBasicPools(aeroSweep, signal),
    },
    {
      name: "TON DEX",
      circuitKey: CIRCUIT_SOURCE.TON_DEX_API,
      normalizedProtocol: "ton-dex",
      poolSources: ["stonfi", "dedust"],
      supportedChains: ["ton"],
      // Queries STON.fi per tracked stablecoin and streams DeDust filtered by
      // tracked TON jettons; omissions are not chain-wide absence.
      censusScope: "bounded-sample",
      fn: (signal) =>
        fetchTonDexPools({
          signal,
          stablecoinPriceById: params.stablecoinPriceById,
        }),
    },
  ];
  return adapters.map((adapter) => ({
    ...adapter,
    // Shadow pools never publish a TVL.
    ...(adapter.normalizedProtocol === "uniswap-v3-shadow" ? {} : {
      boundValues: (pools: DexApiPool[], signal?: AbortSignal, memo?: IndependentTokenPriceMemo) =>
        capDirectApiPoolValues(params.db, pools, params, params.stablecoinPriceById, signal, memo),
    }),
  }));
}

export async function runDirectApiFetchPhase(
  db: D1Database,
  fetchers: DirectApiFetcher[],
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds" | "contractMetaByChainAddress">,
  signal?: AbortSignal,
  /** Bounds the circuit reads' overload wait; provider reads keep their own timeouts. */
  retry?: OverloadRetryOptions,
): Promise<DirectApiFetchPhaseResult> {
  const independentPriceMemo = createIndependentTokenPriceMemo();
  const entries = await mapWithConcurrency(
    fetchers,
    DIRECT_API_FETCH_PHASE_CONCURRENCY,
    async ({ name, circuitKey, normalizedProtocol, supportedChains, censusScope, fn, boundValues }) => {
      const failedSources: string[] = [];
      const degradedSources: string[] = [];
      const fallbackSignals: string[] = [];
      const sourceWarnings: string[] = [];
      const circuitEvents: DirectApiCircuitEvent[] = [];
      const finish = (result: PaginatedDexApiFetchResult, scope: DirectApiCensusScope, withheld?: ReadonlySet<DexApiPool>) => ({
        failedSources,
        degradedSources,
        fallbackSignals,
        sourceWarnings,
        circuitEvents,
        entry: compactDirectApiProviderEntry({
          name, circuitKey, normalizedProtocol, supportedChains, censusScope: scope, result,
        }, lookups, withheld),
      });

      let fetchedInvalidations: DexApiPricingOnlyInvalidation[] | undefined;
      try {
        const execution = await executeDirectApiProvider(db, {
          name, circuitKey,
          fn: async (providerSignal) => {
            const readStartedAtSec = Math.floor(Date.now() / 1000);
            const fetched = await fn(providerSignal);
            for (const pool of fetched.pools) {
              pool.readStartedAtSec = readStartedAtSec;
            }
            return fetched;
          },
        }, signal, retry);
        const result = execution.value;
        fetchedInvalidations = result.confirmedPricingOnlyInvalidations;
        const event = directApiCircuitEventFromOutcome(circuitKey, execution.circuitOutcome);
        if (event) circuitEvents.push(event);
        const wasDegraded = result.degraded;
        const valueTimeout = AbortSignal.timeout(DIRECT_API_PROVIDER_TIMEOUT_MS);
        const withheld = await boundValues?.(result.pools, signal ? AbortSignal.any([signal, valueTimeout]) : valueTimeout, independentPriceMemo);
        if (withheld?.size) {
          // A valuation gap cannot establish that a remembered pool disappeared.
          result.degraded = true;
          result.errors.push(`independent-token-prices-unavailable: ${withheld.size} pools`);
          // Scope valuation-only gaps and already chain-scoped partials to affected chains;
          // keep genuinely unscoped provider degradations source-wide.
          if (!wasDegraded || result.degradedChains?.length) {
            result.degradedChains = [...new Set([...(result.degradedChains ?? []), ...[...withheld].map((pool) => pool.chain)])];
          }
        }
        sourceWarnings.push(...(result.warnings ?? []).map((warning) => `${circuitKey}: ${warning}`));
        if (result.degraded) {
          sourceWarnings.push(...result.errors.map((error) => `${circuitKey}: ${error}`));
        }
        if (!result.ok) {
          failedSources.push(circuitKey);
        }
        if (!result.ok) {
          fallbackSignals.push(`${circuitKey}-unavailable`);
        } else if (result.degraded) {
          fallbackSignals.push(`${circuitKey}-partial`);
        }
        // Partial failures are first-class telemetry: a chain that failed inside
        // an otherwise usable source names itself here instead of only appearing
        // as free text. A degraded source with no chain detail is reported at
        // source level; whole-source failures stay solely in `failedSources`.
        if (result.ok && result.degraded) {
          const degradedChains = result.degradedChains ?? [];
          degradedSources.push(...(degradedChains.length > 0
            ? degradedChains.map((chain) => `${circuitKey}:${chain}`)
            : [circuitKey]));
        }
        return finish(result, censusScope === "exhaustive" && result.censusScope !== "bounded-sample"
          ? "exhaustive" : "bounded-sample", withheld);
      } catch (err) {
        if (err instanceof DirectApiCircuitOpenError) {
          logWorkerEventArgs("handler", "info", `[dex-liquidity] ${name} API circuit open, skipping`);
          failedSources.push(circuitKey);
          fallbackSignals.push(`${circuitKey}-circuit-open`);
          return finish(makeDexApiFetchResult([], {
            ok: false, degraded: true, errors: ["circuit open"],
          }), "bounded-sample");
        }
        if (signal?.aborted) throw err;
        logWorkerEventArgs("handler", "warn", `[dex-liquidity] ${name} API failed (non-fatal):`, err);
        const executionError = err instanceof DirectApiExecutionError ? err : null;
        const event = directApiCircuitEventFromOutcome(circuitKey, executionError?.circuitOutcome ?? null);
        if (event) circuitEvents.push(event);
        failedSources.push(circuitKey);
        fallbackSignals.push(`${circuitKey}-exception`);
        const reason = safeErrorMessage(toErrorMessage(err));
        sourceWarnings.push(`${circuitKey}: ${reason}`);
        return finish(makeDexApiFetchResult([], {
          ok: false, degraded: true, errors: [reason],
          ...(fetchedInvalidations?.length ? { confirmedPricingOnlyInvalidations: fetchedInvalidations } : {}),
        }), "bounded-sample");
      }
    },
  );

  try {
    await flushIndependentTokenPriceMemo(db, independentPriceMemo, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    logWorkerEventArgs("handler", "warn", "[dex-liquidity] Failed to flush independent token prices cache (non-fatal):", error);
  }

  const pools: DexApiPool[] = [];
  const measuredExecutionPools: DexApiPool[] = [];
  const confirmedPricingOnlyInvalidations: DexApiPricingOnlyInvalidation[] = [];
  const counts: DirectApiPoolCompactionCounts = {
    rawPoolCount: 0, retainedPoolCount: 0, skippedInvalidUnitCount: 0, skippedUntrackedCount: 0,
  };
  for (const { entry } of entries) {
    counts.rawPoolCount += entry.counts.rawPoolCount;
    counts.retainedPoolCount += entry.counts.retainedPoolCount;
    counts.skippedInvalidUnitCount += entry.counts.skippedInvalidUnitCount;
    counts.skippedUntrackedCount += entry.counts.skippedUntrackedCount;
    pools.push(...entry.result.pools);
    measuredExecutionPools.push(...entry.measuredExecutionPools);
    if (entry.confirmedPricingOnlyInvalidations?.length) {
      confirmedPricingOnlyInvalidations.push(...entry.confirmedPricingOnlyInvalidations);
    }
  }
  // Target-only copies bypass scoring normalization and need their own metadata.
  hydrateDirectApiPoolMetadata(measuredExecutionPools, lookups.contractMetaByChainAddress);

  return {
    results: entries.map((entry) => entry.entry),
    pools,
    measuredExecutionPools,
    ...(confirmedPricingOnlyInvalidations.length > 0 ? { confirmedPricingOnlyInvalidations } : {}),
    counts,
    failedSources: entries.flatMap((entry) => entry.failedSources),
    degradedSources: entries.flatMap((entry) => entry.degradedSources),
    attemptedProtocolChains: buildAttemptedProtocolChains(fetchers),
    fallbackSignals: entries.flatMap((entry) => entry.fallbackSignals),
    sourceWarnings: entries.flatMap((entry) => entry.sourceWarnings),
    circuitEvents: entries.flatMap((entry) => entry.circuitEvents),
  };
}

/**
 * `poolSource:chain` keys the phase attempted. Configured coverage is declared by
 * the adapters, not by their results, so a protocol:chain that silently returned
 * nothing (failed chain, open circuit) can still reach run metadata as an
 * explicit zero. The key matches the `DexApiPool.source` family
 * `acceptedByProtocolChain` counts under.
 *
 * @internal Exported for focused direct-api telemetry tests.
 */
export function buildAttemptedProtocolChains(
  fetchers: readonly Pick<DexPoolSourceAdapter, "normalizedProtocol" | "poolSource" | "poolSources" | "supportedChains">[],
): string[] {
  return [
    ...new Set(
      fetchers.flatMap((fetcher) => {
        const sources = fetcher.poolSources?.length
          ? fetcher.poolSources
          : [fetcher.poolSource ?? fetcher.normalizedProtocol];
        return fetcher.supportedChains.flatMap((chain) => sources.map((source) => `${source}:${chain}`));
      }),
    ),
  ];
}

function directApiCircuitEventFromOutcome(
  circuitKey: string,
  outcome: CircuitOutcomeRecord | null,
): DirectApiCircuitEvent | null {
  if (!outcome) return null;
  const { before, after } = outcome;

  if (before.state === after.state) return null;
  return {
    circuitKey,
    from: before.state,
    to: after.state,
    at: after.state === "closed" ? after.lastSuccessAt : (after.openedAt ?? after.lastFailureAt),
  };
}

export async function integrateDirectApiLiquidityPhase(params: {
  db?: D1Database;
  directApiPools: DexApiPool[];
  belowFloorKeys?: BelowFloorReserveMap;
  knownPoolIndex: KnownPoolIdentityIndex;
  contractMetaByChainAddress: SymbolLookups["contractMetaByChainAddress"];
  metrics: Map<string, SourcePoolGraph>;
  priceObservations: Map<string, DexPriceObs[]>;
  chainAddressToId: SymbolLookups["chainAddressToId"];
  symbolToChainScopedIds: SymbolLookups["symbolToChainScopedIds"];
  symbolToIds: SymbolLookups["symbolToIds"];
  validationReferences: PriceValidationReferences;
  stablecoinPriceById: Map<string, number>;
  executionTargetContext?: DirectApiExecutionTargetContext;
  preprocessedPoolCounts: DirectApiPoolCompactionCounts;
  /** `poolSource:chain` keys the fetch phase attempted; see `runDirectApiFetchPhase`. */
  attemptedProtocolChains?: readonly string[];
  fallbackCounters?: LiquidityFallbackCounters;
  /** Live fetch clock of the direct pools' volume readings (DEC-19). */
  volumeObservedAtSec?: number;
}): Promise<DirectApiIntegrationResult> {
  if (
    params.preprocessedPoolCounts.retainedPoolCount !== params.directApiPools.length
  ) {
    throw new Error("dex-liquidity: compacted direct API retained count does not match the integration input");
  }

  let directApiDedupSkippedByAddress = 0;
  let directApiDedupSkippedByDerivedIdentity = 0;
  let directApiDedupSkippedByOptionalWildcardIdentity = 0;
  const directApiSkippedUntracked = params.preprocessedPoolCounts.skippedUntrackedCount;
  let directApiSkippedBelowTvlThreshold = 0;
  let directApiSkippedAboveTvlSanityCap = 0;
  const acceptedByProtocolChain: Record<string, number> = {};
  // Every configured protocol:chain gets an explicit entry before integration, so
  // a chain that contributed nothing (`pancakeswap:bsc: 0`) is visible in run
  // metadata instead of silently missing from the map.
  for (const key of params.attemptedProtocolChains ?? []) {
    acceptedByProtocolChain[key] ??= 0;
  }
  const excludedByReason: Record<string, number> = {};
  const directApiSkippedInvalidUnits = params.preprocessedPoolCounts.skippedInvalidUnitCount;
  const trackedDirectApiPools = params.directApiPools;
  if (directApiSkippedInvalidUnits > 0) {
    incrementReason(excludedByReason, "invalid_units", directApiSkippedInvalidUnits);
  }
  if (directApiSkippedUntracked > 0) {
    incrementReason(excludedByReason, "untracked_token", directApiSkippedUntracked);
  }

  const fetchedPoolCount = params.preprocessedPoolCounts.rawPoolCount;
  logWorkerEventArgs("handler", "info", `[dex-liquidity] Fetched ${fetchedPoolCount} direct API pools total`);
  if (directApiSkippedUntracked > 0) {
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Retained ${trackedDirectApiPools.length} direct API pools with tracked tokens ` +
        `(skipped ${directApiSkippedUntracked} untracked pools before identity processing)`,
    );
  }

  hydrateDirectApiPoolMetadata(trackedDirectApiPools, params.contractMetaByChainAddress);

  const trackedDirectApiPoolEntries = trackedDirectApiPools.map((pool) => ({
    pool,
    identity: buildDirectApiPoolIdentity(pool, params.chainAddressToId),
  }));
  const eligibleDirectApiPoolEntries = trackedDirectApiPoolEntries.filter(({ pool, identity }) => {
    const eligible = isEligibleDirectApiPool(pool);
    if (eligible) return true;
    if (pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD) {
      const measuredReserveUsd = pool.conclusiveReserveUsd ?? pool.tvlUsd;
      if (
        pool.reservesConclusivelyValued &&
        measuredReserveUsd < DIRECT_API_POOL_MIN_TVL_USD &&
        identity.exactPoolKey
      ) {
        recordBelowFloorReserve(params.belowFloorKeys, identity.exactPoolKey, measuredReserveUsd);
      }
      directApiSkippedBelowTvlThreshold++;
      incrementReason(excludedByReason, "below_tvl_threshold");
    } else {
      directApiSkippedAboveTvlSanityCap++;
      incrementReason(excludedByReason, "above_tvl_sanity_cap");
    }
    return false;
  });
  const eligibleDirectApiIdentities = eligibleDirectApiPoolEntries.map((entry) => entry.identity);
  const directApiIdentityCounts = countPoolIdentityKeys(eligibleDirectApiIdentities);

  const exactDuplicatePoolsForEvidence: DexApiPool[] = [];
  const retainedDirectApiPoolEntries = partitionByKnownIdentity(
    eligibleDirectApiPoolEntries,
    (entry) => entry.identity,
    params.knownPoolIndex,
    directApiIdentityCounts,
    {
      exact: ({ pool }) => {
        directApiDedupSkippedByAddress++;
        incrementReason(excludedByReason, "duplicate_exact_identity");
        exactDuplicatePoolsForEvidence.push(pool);
      },
      derived_unique: () => {
        directApiDedupSkippedByDerivedIdentity++;
        incrementReason(excludedByReason, "duplicate_unique_derived_identity");
      },
      derived_optional_wildcard: () => {
        directApiDedupSkippedByOptionalWildcardIdentity++;
        incrementReason(excludedByReason, "duplicate_optional_wildcard_identity");
      },
    },
    { allowOptionalWildcard: true },
  );
  const retainedDirectApiPools: DexApiPool[] = [];
  for (const { pool, identity } of retainedDirectApiPoolEntries) {
    registerKnownPoolIdentity(params.knownPoolIndex, identity);
    retainedDirectApiPools.push(pool);
    const key = `${pool.source}:${pool.chain}`;
    acceptedByProtocolChain[key] = (acceptedByProtocolChain[key] ?? 0) + 1;
  }

  // Staged discovery sources can return the same physical pool with wildly
  // different TVL semantics. Keep every authoritative direct-API exact pool id
  // reserved for later exact-address dedupe, even if the direct row itself is
  // too small to contribute to scoring.
  for (const { pool, identity } of trackedDirectApiPoolEntries) {
    // Otherwise exact deduplication would veto registry recovery even without a below-floor key.
    if (pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD && pool.valueBounded && !pool.reservesConclusivelyValued) continue;
    // Conclusive reserves >= $1K sit above the staged floor; let belowFloorKeys veto >=$10K
    // claims while leaving honest <$10K fallback rows eligible for staging merge.
    if (
      pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD &&
      pool.reservesConclusivelyValued &&
      (pool.conclusiveReserveUsd ?? pool.tvlUsd) >= CG_ONCHAIN_MIN_RESERVE_USD
    ) {
      continue;
    }
    if (identity.exactPoolKey) {
      params.knownPoolIndex.exactKeys.add(identity.exactPoolKey);
      for (const token of pool.tokens) {
        const stablecoinId = resolveStablecoinIdForDexApiToken(
          pool.chain,
          token,
          params.chainAddressToId,
          params.symbolToChainScopedIds,
        );
        if (stablecoinId) {
          registerKnownPoolExactStablecoin(params.knownPoolIndex, identity, stablecoinId);
        }
      }
    }
  }

  if (
    directApiDedupSkippedByAddress > 0 ||
    directApiDedupSkippedByDerivedIdentity > 0 ||
    directApiDedupSkippedByOptionalWildcardIdentity > 0
  ) {
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Skipped ${directApiDedupSkippedByAddress} exact, ` +
        `${directApiDedupSkippedByDerivedIdentity} unique derived, and ` +
        `${directApiDedupSkippedByOptionalWildcardIdentity} optional wildcard direct API duplicates`,
    );
  }

  const priceAssessedAtSec = Math.floor(Date.now() / 1000);
  let directApiGtPools = new Map<string, GtNewPool[]>();
  if (retainedDirectApiPools.length > 0) {
    directApiGtPools = convertToGtNewPools(
      retainedDirectApiPools,
      params.chainAddressToId,
      params.symbolToChainScopedIds,
      params.validationReferences,
      params.stablecoinPriceById,
      params.fallbackCounters,
      params.volumeObservedAtSec,
      priceAssessedAtSec,
    );
    const pancakeVolumeWindowEnds = new Map<string, number>();
    for (const pool of retainedDirectApiPools) {
      if (
        pool.source === "pancakeswap" &&
        "volumeWindowEndSec" in pool &&
        typeof pool.volumeWindowEndSec === "number"
      ) {
        pancakeVolumeWindowEnds.set(canonicalExitRouteAssetKey(pool.chain, pool.poolAddress), pool.volumeWindowEndSec);
      }
    }
    for (const pools of directApiGtPools.values()) {
      for (const pool of pools) {
        if (pool.dexId !== "pancakeswap") continue;
        pool.volumeObservedAtSec = pool.volume24hUsd == null
          ? null
          : pancakeVolumeWindowEnds.get(canonicalExitRouteAssetKey(pool.chain, pool.address)) ?? null;
      }
    }
    if (directApiGtPools.size > 0) {
      await mergeGtPools(params.metrics, directApiGtPools, params.db, params.fallbackCounters);
    }
  }

  let exactDuplicateGtPools = new Map<string, GtNewPool[]>();
  let matchedExactDuplicateRatios = new Map<string, Set<string>>();
  if (exactDuplicatePoolsForEvidence.length > 0) {
    exactDuplicateGtPools = convertToGtNewPools(
      exactDuplicatePoolsForEvidence,
      params.chainAddressToId,
      params.symbolToChainScopedIds,
      params.validationReferences,
      params.stablecoinPriceById,
      undefined,
      params.volumeObservedAtSec,
      priceAssessedAtSec,
    );
    const uncreditedGtPools = selectUncreditedDuplicates(params.metrics, exactDuplicateGtPools);
    if (uncreditedGtPools.size > 0) {
      await mergeGtPools(params.metrics, uncreditedGtPools, params.db, params.fallbackCounters);
    }
    matchedExactDuplicateRatios = retainExactDuplicatePoolEvidence(params.metrics, exactDuplicateGtPools);
  }

  if (params.executionTargetContext) {
    const executionTargetContext = params.executionTargetContext;
    attachRegisteredDirectApiExecutionTargets(
      params,
      executionTargetContext,
      retainedDirectApiPools,
      directApiGtPools,
    );
    attachRegisteredDirectApiExecutionTargets(
      params,
      executionTargetContext,
      exactDuplicatePoolsForEvidence,
      exactDuplicateGtPools,
    );
  }

  if (retainedDirectApiPools.length > 0) {
    const directApiPriceObs = extractPriceObservations(
      retainedDirectApiPools,
      params.chainAddressToId,
      params.symbolToChainScopedIds,
      forDexPriceCandidateCollection(params.validationReferences),
      params.stablecoinPriceById,
      priceAssessedAtSec,
    );
    mergeDexPriceObservationMap(params.priceObservations, directApiPriceObs);
  }
  if (exactDuplicatePoolsForEvidence.length > 0) {
    const duplicatePriceObservations = extractPriceObservations(
      exactDuplicatePoolsForEvidence,
      params.chainAddressToId,
      params.symbolToChainScopedIds,
      forDexPriceCandidateCollection(params.validationReferences),
      params.stablecoinPriceById,
      priceAssessedAtSec,
    );
    for (const [stablecoinId, observations] of duplicatePriceObservations) {
      const matchedPoolIds = matchedExactDuplicateRatios.get(stablecoinId);
      const admitted = observations.filter((observation) =>
        !observation.counterpartyPrice || (observation.poolKey && matchedPoolIds?.has(observation.poolKey)),
      );
      if (admitted.length === 0) duplicatePriceObservations.delete(stablecoinId);
      else duplicatePriceObservations.set(stablecoinId, admitted);
    }
    mergeDexPriceObservationMap(params.priceObservations, duplicatePriceObservations);
  }

  return {
    directApiDedupSkippedByAddress,
    directApiDedupSkippedByDerivedIdentity,
    directApiDedupSkippedByOptionalWildcardIdentity,
    directApiSkippedUntracked,
    directApiSkippedInvalidUnits,
    directApiSkippedBelowTvlThreshold,
    directApiSkippedAboveTvlSanityCap,
    acceptedByProtocolChain,
    excludedByReason,
  };
}

function attachRegisteredDirectApiExecutionTargets(
  params: Parameters<typeof integrateDirectApiLiquidityPhase>[0],
  executionTargetContext: DirectApiExecutionTargetContext,
  exactPools: readonly DexApiPool[],
  shapedPools: ReadonlyMap<string, readonly GtNewPool[]>,
): void {
  const exactPoolByKey = new Map(
    exactPools.map((pool) => [buildPrimaryPoolKey(pool.chain, pool.poolAddress, pool.source), pool]),
  );
  for (const [stablecoinId, pools] of shapedPools) {
    const metric = params.metrics.get(stablecoinId);
    if (!metric) continue;
    for (const shapedPool of pools) {
      const poolKey = buildPrimaryPoolKey(shapedPool.chain, shapedPool.address, shapedPool.dexId);
      const exactPool = exactPoolByKey.get(poolKey);
      const retainedPool = metric.pools.find(
        (pool) => buildPrimaryPoolKey(pool.chain, pool.poolId, pool.project) === poolKey,
      );
      if (
        !exactPool ||
        !retainedPool ||
        !isCompatibleExactDuplicateEvidence(retainedPool, shapedPool)
      ) continue;
      const output = buildRegisteredDirectApiExecutionTarget({
        pool: exactPool,
        stablecoinId,
        chainAddressToId: params.chainAddressToId,
        symbolToChainScopedIds: params.symbolToChainScopedIds,
        stablecoinPriceById: params.stablecoinPriceById,
        validationReferences: params.validationReferences,
        executionTargetContext,
      });
      if (!output) continue;
      retainedPool.extra ??= {};
      applyRegisteredExecutionTargetOutput(retainedPool.extra, output);
    }
  }
}

/** A retained row replaces its exact duplicate only for the coins it credits. */
function selectUncreditedDuplicates(
  metrics: ReadonlyMap<string, SourcePoolGraph>,
  exactDuplicateGtPools: ReadonlyMap<string, GtNewPool[]>,
): Map<string, GtNewPool[]> {
  const creditedCoins = new Map<string, Set<string>>();
  for (const [stablecoinId, metric] of metrics) {
    for (const pool of metric.pools) {
      const key = buildPrimaryPoolKey(pool.chain, pool.poolId, pool.project);
      creditedCoins.set(key, (creditedCoins.get(key) ?? new Set()).add(stablecoinId));
    }
  }
  const uncredited = new Map<string, GtNewPool[]>();
  for (const [stablecoinId, pools] of exactDuplicateGtPools) {
    const missing = pools.filter((pool) =>
      creditedCoins.get(buildPrimaryPoolKey(pool.chain, pool.address, pool.dexId))?.has(stablecoinId) === false);
    if (missing.length > 0) uncredited.set(stablecoinId, missing);
  }
  return uncredited;
}

function retainExactDuplicatePoolEvidence(
  metrics: Map<string, SourcePoolGraph>,
  exactDuplicateGtPools: Map<string, GtNewPool[]>,
): Map<string, Set<string>> {
  const matchedRatios = new Map<string, Set<string>>();
  for (const [stablecoinId, pools] of exactDuplicateGtPools) {
    const metric = metrics.get(stablecoinId);
    if (!metric) continue;

    for (const pool of pools) {
      const incomingPoolKey = buildPrimaryPoolKey(pool.chain, pool.address, pool.dexId);
      let existingPool = metric.pools.find(
        (candidate) => buildPrimaryPoolKey(candidate.chain, candidate.poolId, candidate.project) === incomingPoolKey,
      );
      if (!existingPool || !isCompatibleExactDuplicateEvidence(existingPool, pool)) continue;

      const priorSource = existingPool.source;
      const prior = existingPool.volumeReading;
      const replacedDl = existingPool.source === "dl" && pool.reserveVerified === true && !existingPool.reserveVerified;
      let directReading: DexPoolDirectVolumeReading | undefined;
      if (replacedDl) {
        // Use the direct valuation and its derived quality together. A DL notional may be larger.
        // Retain the provider's friendly address on `direct.poolId` for writeback while matching via primary key.
        const replacement = new Map<string, SourcePoolGraph>();
        addSecondaryPoolContribution(replacement, stablecoinId, metric.symbol, pool);
        const direct = replacement.get(stablecoinId)!.pools[0]!;
        direct.candidateFingerprint = existingPool.candidateFingerprint;
        directReading = {
          volume24hUsd: direct.volumeReading?.volume24hUsd ?? null,
          volume7dUsd: direct.volumeReading?.volume7dUsd ?? null,
          observedAtSec: direct.volumeReading?.observedAtSec ?? null,
          ...(direct.volumeReading?.volume7dObservedAtSec !== undefined
            ? { volume7dObservedAtSec: direct.volumeReading.volume7dObservedAtSec } : {}),
        };
        metric.pools[metric.pools.indexOf(existingPool)] = direct;
        existingPool = direct;
      }

      // Only a retained 24h reading owns its clock. The other provider may supply either missing window.
      // Preserve each window's source and the original direct reading so DL volume is never relabeled as direct.
      const takeDay = prior?.volume24hUsd == null && pool.volume24hUsd != null && pool.dexId !== "pancakeswap";
      const takeWeek = prior?.volume7dUsd == null && pool.volume7dUsd != null;
      if (prior || takeDay || takeWeek) {
        const priorDaySource = prior?.volume24hSource ?? priorSource;
        const priorWeekSource = prior?.volume7dSource ?? priorSource;
        const volume24hUsd = takeDay ? pool.volume24hUsd : prior?.volume24hUsd ?? null;
        const volume7dUsd = takeWeek ? pool.volume7dUsd! : prior?.volume7dUsd ?? null;
        const observedAtSec = takeDay
          ? pool.volumeObservedAtSec ?? null
          : volume24hUsd != null
            ? prior?.observedAtSec ?? null
            : replacedDl
              ? directReading?.observedAtSec ?? null
              : prior?.observedAtSec ?? null;
        const weekClock = takeWeek
          ? pool.volume7dObservedAtSec === undefined ? pool.volumeObservedAtSec ?? null : pool.volume7dObservedAtSec
          : prior?.volume7dObservedAtSec === undefined ? prior?.observedAtSec ?? null : prior.volume7dObservedAtSec;
        const volume24hSource = volume24hUsd != null ? (takeDay ? pool.sourceFamily : priorDaySource) : undefined;
        const volume7dSource = volume7dUsd != null ? (takeWeek ? pool.sourceFamily : priorWeekSource) : undefined;
        const carriedDirectReading = directReading ?? prior?.directReading;
        existingPool.volumeReading = {
          volume24hUsd,
          volume7dUsd,
          observedAtSec,
          ...(volume7dUsd != null && weekClock !== observedAtSec ? { volume7dObservedAtSec: weekClock } : {}),
          ...(volume24hSource && volume24hSource !== existingPool.source ? { volume24hSource } : {}),
          ...(volume7dSource && volume7dSource !== existingPool.source ? { volume7dSource } : {}),
          ...(carriedDirectReading && (volume24hSource === "dl" || volume7dSource === "dl")
            ? { directReading: carriedDirectReading }
            : {}),
          ...(!takeDay && prior?.deadPoolSignature && (volume7dUsd ?? 0) <= 0 ? { deadPoolSignature: true as const } : {}),
        };
        existingPool.volumeUsd1d = volume24hUsd;
        existingPool.volumeUsd7d = volume7dUsd;
      }

      if (!(typeof existingPool.price === "number" && existingPool.price > 0)) {
        // An exact private candidate can survive even when the public pool mark is still provisional.
        if (pool.priceCounterparty && pool.priceObservedAt != null) {
          existingPool.price = pool.price;
          existingPool.priceObservedAt = pool.priceObservedAt;
          existingPool.priceCounterparty = pool.priceCounterparty;
          existingPool.priceSource = "direct_api";
          existingPool.priceEvidenceTvlUsd = pool.tvlUsd;
        }
        const matched = matchedRatios.get(stablecoinId) ?? new Set<string>();
        matched.add(incomingPoolKey);
        matchedRatios.set(stablecoinId, matched);
      }

      const existingExtra = existingPool.extra ?? {};
      if (pool.ammExecutionModel && !existingExtra.ammExecutionModel && !existingExtra.executionCapabilityGate) {
        existingPool.extra = {
          ...existingExtra,
          ammExecutionModel: pool.ammExecutionModel,
        };
      } else if (
        pool.executionCapabilityGate &&
        !existingExtra.ammExecutionModel &&
        !existingExtra.executionCapabilityGate
      ) {
        existingPool.extra = {
          ...existingExtra,
          executionCapabilityGate: pool.executionCapabilityGate,
        };
      }
    }
  }
  return matchedRatios;
}

function isCompatibleExactDuplicateEvidence(existingPool: PoolEntry, incomingPool: GtNewPool): boolean {
  if (normalizeProtocol(existingPool.project) !== normalizeProtocol(incomingPool.dexId)) return false;
  return poolSymbolSet(existingPool.symbol) === poolSymbolSet(incomingPool.symbol);
}

function poolSymbolSet(symbol: string): string {
  return parsePoolSymbols(stripTrailingFeeTier(symbol))
    .map((part) => part.toLowerCase())
    .sort()
    .join("/");
}

// Provider display names may append a fee tier ("USDC / USDT 0.01%"); it is
// metadata, not a token. Only a final whitespace-separated numeric percentage
// is removed.
function stripTrailingFeeTier(symbol: string): string {
  const trimmed = symbol.trimEnd();
  const lastSpace = trimmed.search(/\s\S*$/);
  if (lastSpace < 0) return trimmed;
  const tail = trimmed.slice(lastSpace + 1);
  if (!tail.endsWith("%")) return trimmed;
  const value = tail.slice(0, -1);
  if (value === "" || !/^[0-9.]+$/.test(value) || Number.isNaN(Number(value))) return trimmed;
  return trimmed.slice(0, lastSpace);
}

function incrementReason(record: Record<string, number>, reason: string, count = 1): void {
  record[reason] = (record[reason] ?? 0) + count;
}
