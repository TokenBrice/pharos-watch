import { z } from "zod";
import { STAGED_POOL_FRESH_HOURS } from "../dex-discovery/types";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import type { NativePoolCandidate } from "./native-scoring-pools";
import type { UniV3ExecutionCandidate } from "../../lib/dex-market-primitives/candidate-types";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { logWorkerEvent } from "../../lib/structured-log";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { isUsdReferenceSymbol, normalizeDexSymbol } from "../../lib/dex-cron-constants";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { subgraphGatewayUrl, fetchSubgraphEntities, mergeDexPriceObservationMap, type SubgraphPriceObservation } from "./subgraph-helpers";
import type {
  DexPriceObs,
  UniswapV4Lookups,
  UniV3Lookups,
} from "./types";
import {
  UNIV3_BASE_POOL_MAX_PAGES,
  UNIV3_MESSARI_SCHEMA_CHAINS,
  UNIV3_POOL_MAX_PAGES,
  UNIV3_POOL_PAGE_SIZE,
  UNIV3_SUBGRAPHS,
  UNISWAP_V4_POOL_MAX_PAGES,
  UNISWAP_V4_POOL_PAGE_SIZE,
  UNISWAP_V4_EXACT_BISECT_MAX_REQUESTS,
  UNISWAP_V4_EXACT_ISOLATED_ID_SAMPLE,
  UNISWAP_V4_SUBGRAPHS,
  UNISWAP_V4_SOURCE_PROVENANCE,
  UNIV3_POOL_MIN_TVL_USD,
  buildUniswapV4PoolQuery,
  buildUniswapV4ExactPoolQuery,
  SUBGRAPH_PER_CHAIN_TIMEOUT_MS,
  buildUniV3MessariPoolQuery,
  buildUniV3PoolQuery,
} from "./constants";
import { buildDexPriceObservationIdentity, buildPoolIdentity } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { resolveTrackedStablecoinId } from "../../lib/dex-liquidity-token-resolution";
import { runSubgraphFamily, type SubgraphFamilyResult } from "./subgraph-family-runner";
import {
  buildUniswapV4ExecutionCandidateKey,
  buildUniV3ExecutionCandidateKey,
} from "../measured-execution/inventory";
import type { UniswapV4ExecutionCandidate } from "../../lib/dex-market-primitives/candidate-types";
import { computeUniswapV4PoolId } from "../measured-execution/uniswap-v4";

type UniV3SubgraphPool = {
  id: string;
  token0: { id: string; symbol: string; decimals: string };
  token1: { id: string; symbol: string; decimals: string };
  feeTier: string;
  totalValueLockedUSD: string;
  totalValueLockedToken0?: string;
  totalValueLockedToken1?: string;
  createdAtTimestamp?: unknown;
  liquidity?: string;
  token0Price: string;
  token1Price: string;
};

const UniV3MessariSubgraphPoolSchema = z.object({
  id: z.string().min(1),
  inputTokens: z.array(z.object({
    id: z.string().min(1),
    symbol: z.string(),
    decimals: z.union([z.number(), z.string()]),
  })).nullable().optional(),
  inputTokenBalances: z.array(z.unknown()).nullable().optional(),
  fees: z.array(z.object({
    feeType: z.string(),
    feePercentage: z.union([z.string(), z.number()]).nullable().optional(),
  })).nullable().optional(),
  totalLiquidity: z.string().optional(),
  createdTimestamp: z.unknown().optional(),
  tick: z.union([z.string(), z.number()]).nullable().optional(),
  totalValueLockedUSD: z.union([z.string(), z.number()]).nullable().optional(),
});

const UniswapV4SubgraphPoolSchema = z.object({
  id: z.string(),
  token0: z.object({ id: z.string(), symbol: z.string(), decimals: z.string() }),
  token1: z.object({ id: z.string(), symbol: z.string(), decimals: z.string() }),
  feeTier: z.union([z.string(), z.number()]),
  tickSpacing: z.union([z.string(), z.number()]),
  hooks: z.string(),
  liquidity: z.string(),
  createdAtTimestamp: z.unknown().optional(),
  totalValueLockedToken0: z.string().optional(),
  totalValueLockedToken1: z.string().optional(),
  totalValueLockedUSD: z.string(),
  token0Price: z.string(),
  token1Price: z.string(),
});
type UniswapV4SubgraphPool = z.infer<typeof UniswapV4SubgraphPoolSchema>;

const UNISWAP_EXECUTION_ONLY_CHAINS = new Set(["bsc"]);
const UNIV3_MAX_ABS_TICK = 887_272;

function parseSubgraphInteger(value: unknown): number {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : Number.NaN;
  if (typeof value !== "string") return Number.NaN;
  const normalized = value.trim();
  if (!/^-?[0-9]+$/.test(normalized)) return Number.NaN;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

/** The page's `_meta.block.timestamp` (Unix seconds), or null when absent, invalid, or future-dated. */
function readSubgraphBlockTimestamp(data: unknown, receivedAtSec: number): number | null {
  const meta = (data as { _meta?: { block?: { timestamp?: unknown } | null } | null } | null | undefined)?._meta;
  const timestamp = parseSubgraphInteger(meta?.block?.timestamp);
  return timestamp > 0 && timestamp <= receivedAtSec ? timestamp : null;
}

// A broad page can supply inventory independently of the execution snapshots.
// V4's fork IDs are untrusted until the ordered PoolKey hashes back to the ID.
function nativeUniPool(
  pool: UniV3SubgraphPool | UniswapV4SubgraphPool,
  target: UniV3ExecutionCandidate | UniswapV4ExecutionCandidate,
  indexedAtSec: number | null,
  tracked?: ReadonlyMap<string, string>,
): NativePoolCandidate | null {
  const { chain, tokens, feePips, tvlUsd } = target;
  const [currency0, currency1] = tokens.map((token) => canonicalEvmAddress(token.address));
  const activeLiquidity = pool.liquidity;
  const left = parseStrictFiniteDecimal(pool.totalValueLockedToken0);
  const right = parseStrictFiniteDecimal(pool.totalValueLockedToken1);
  if (!currency0 || !currency1 || currency0 >= currency1 || !indexedAtSec ||
      UNISWAP_EXECUTION_ONLY_CHAINS.has(chain) ||
      Date.now() / 1000 - indexedAtSec > STAGED_POOL_FRESH_HOURS * 3600 ||
      (tracked && !tracked.has(`${chain}:${currency0}`) && !tracked.has(`${chain}:${currency1}`)) ||
      typeof activeLiquidity !== "string" || !/^\d{1,39}$/.test(activeLiquidity) ||
      BigInt(activeLiquidity) <= 0n || BigInt(activeLiquidity) >= (1n << 128n) ||
      left == null || left < 0 || right == null || right < 0 || left + right <= 0 ||
      tvlUsd < UNIV3_POOL_MIN_TVL_USD || target.carriedFromSnapshot) return null;
  const created = parseSubgraphInteger(pool.createdAtTimestamp);
  const common = {
    chain, tokens, balances: [left, right], tvlUsd, activeLiquidity, feePips, indexedAtSec,
    creationTs: created > 0 && created <= indexedAtSec ? created : null,
  };
  if ("poolId" in target) {
    if (computeUniswapV4PoolId({
      currency0: currency0 as `0x${string}`, currency1: currency1 as `0x${string}`, feePips,
      tickSpacing: target.tickSpacing, hookAddress: target.hookAddress,
    }) !== target.poolId) return null;
    return { ...common, physicalId: target.poolId, protocol: "uniswap-v4", target };
  }
  const physicalId = canonicalEvmAddress(target.poolAddress, { allowZero: false });
  return physicalId && feePips > 0 && feePips < 1_000_000
    ? { ...common, physicalId, protocol: "uniswap-v3", target } : null;
}

function parseRawTokenAmount(raw: unknown, decimals: number): number {
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw.trim())) return Number.NaN;
  return Number(raw.trim()) / Math.pow(10, decimals);
}

/**
 * Maps one Messari-standard Uniswap V3 pool to the native pool shape, or null
 * when the row cannot be read unambiguously or sits below
 * `UNIV3_POOL_MIN_TVL_USD`. `inputTokens` must be the canonical
 * `[token0, token1]` pair (strictly ascending addresses), the fee tier is the
 * `FIXED_TRADING_FEE` percentage in pips, and both spot prices come from
 * `tick`: token1 per token0 = 1.0001^tick * 10^(decimals0 - decimals1). The
 * tick is the floor of the log spot price, so the derived spot sits within
 * 1 bp below the pool's sqrtPrice spot.
 *
 * The deployment's own USD valuations are unreliable (USD₮ ~$4.84, USDC $0 on
 * Celo, 2026-09-28), so a pool with a USD-reference side is valued from
 * `inputTokenBalances` in reference units at the tick spot; that TVL gates and
 * weights the price observations, which only exist for such pools. A pool
 * without a USD-reference side keeps the deployment's `totalValueLockedUSD`,
 * which then only gates fee enrichment and the execution candidate (Uni V3
 * targets never read the candidate TVL magnitude).
 */
function normalizeMessariUniV3Pool(raw: unknown): UniV3SubgraphPool | null {
  const parsed = UniV3MessariSubgraphPoolSchema.safeParse(raw);
  if (!parsed.success) return null;
  const pool = parsed.data;
  const inputTokens = pool.inputTokens;
  if (!inputTokens || inputTokens.length !== 2) return null;
  const [token0, token1] = inputTokens;
  if (token0.id.toLowerCase() >= token1.id.toLowerCase()) return null;

  const tradingFee = pool.fees?.find((fee) => fee.feeType === "FIXED_TRADING_FEE");
  const feePips = Math.round(Number(tradingFee?.feePercentage) * 10_000);
  if (!Number.isSafeInteger(feePips) || feePips <= 0) return null;

  const tick = pool.tick == null ? Number.NaN : parseSubgraphInteger(pool.tick);
  if (!Number.isInteger(tick) || Math.abs(tick) > UNIV3_MAX_ABS_TICK) return null;

  const token0Decimals = parseSubgraphInteger(String(token0.decimals));
  const token1Decimals = parseSubgraphInteger(String(token1.decimals));
  if (
    !Number.isInteger(token0Decimals) || token0Decimals < 0 || token0Decimals > 255 ||
    !Number.isInteger(token1Decimals) || token1Decimals < 0 || token1Decimals > 255
  ) return null;
  const token1PerToken0 = Math.pow(1.0001, tick) * Math.pow(10, token0Decimals - token1Decimals);
  if (!Number.isFinite(token1PerToken0) || token1PerToken0 <= 0) return null;

  let tvl: number;
  if (isUsdReferenceSymbol(token0.symbol) || isUsdReferenceSymbol(token1.symbol)) {
    const balance0 = parseRawTokenAmount(pool.inputTokenBalances?.[0], token0Decimals);
    const balance1 = parseRawTokenAmount(pool.inputTokenBalances?.[1], token1Decimals);
    tvl = isUsdReferenceSymbol(token0.symbol)
      ? balance0 + balance1 / token1PerToken0
      : balance1 + balance0 * token1PerToken0;
  } else {
    tvl = pool.totalValueLockedUSD == null ? Number.NaN : Number(pool.totalValueLockedUSD);
  }
  if (!Number.isFinite(tvl) || tvl < UNIV3_POOL_MIN_TVL_USD) return null;

  return {
    id: pool.id,
    token0: { id: token0.id, symbol: token0.symbol, decimals: String(token0Decimals) },
    token1: { id: token1.id, symbol: token1.symbol, decimals: String(token1Decimals) },
    feeTier: String(feePips),
    totalValueLockedUSD: String(tvl),
    totalValueLockedToken0: String(parseRawTokenAmount(pool.inputTokenBalances?.[0], token0Decimals)),
    totalValueLockedToken1: String(parseRawTokenAmount(pool.inputTokenBalances?.[1], token1Decimals)),
    liquidity: pool.totalLiquidity,
    createdAtTimestamp: pool.createdTimestamp,
    token0Price: String(1 / token1PerToken0),
    token1Price: String(token1PerToken0),
  };
}

export async function fetchUniV3Data(
  graphApiKey: string | null,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  chainAddressToId: Map<string, string>,
  signal?: AbortSignal,
  references?: PriceValidationReferences,
): Promise<SubgraphFamilyResult<UniV3Lookups>> {
  // Restrict the existing bounded pages to the tracked deployment surface.
  // Unrelated high-TVL markets must not evict a small tracked pool before its
  // exact address/currencies/fee can reach the target resolver.
  const trackedCurrenciesByChain = new Map<string, string[]>();
  for (const chainAddress of chainAddressToId.keys()) {
    const separator = chainAddress.indexOf(":");
    const chain = chainAddress.slice(0, separator);
    const address = canonicalEvmAddress(chainAddress.slice(separator + 1));
    if (separator < 0 || !address || !UNIV3_SUBGRAPHS[chain]) continue;
    const currencies = trackedCurrenciesByChain.get(chain) ?? [];
    currencies.push(address);
    trackedCurrenciesByChain.set(chain, currencies);
  }
  const nativeCandidates: NativePoolCandidate[] = [];
  const family = await runSubgraphFamily<UniV3SubgraphPool | null, UniV3Lookups>({
    graphApiKey,
    signal,
    subgraphs: UNIV3_SUBGRAPHS,
    missingApiKeyMessage: "[dex-liquidity] No GRAPH_API_KEY, skipping Uni V3 subgraph enrichment",
    familyLabel: "Uni V3 subgraph",
    createLookups: () => ({
      uniV3PoolFees: new Map<string, number>(),
      uniV3SymbolFees: new Map<string, number>(),
      uniV3PriceObs: new Map<string, DexPriceObs[]>(),
      uniV3ExecutionCandidates: new Map(),
    }),
    buildConfig: (chain, subgraphUrl, combinedSignal, lookups) => {
      const messariSchema = UNIV3_MESSARI_SCHEMA_CHAINS[chain] === true;
      const trackedCurrencies = trackedCurrenciesByChain.get(chain);
      // Each page is read at its own indexed block; set before that page's rows map.
      let pageObservedAt: number | null = null;
      return {
        subgraphUrl,
        sourceLabel: "Uni V3 subgraph",
        chain,
        buildQuery: (skip) => (messariSchema
          ? buildUniV3MessariPoolQuery(skip, trackedCurrencies)
          : buildUniV3PoolQuery(skip, trackedCurrencies)),
        pageSize: UNIV3_POOL_PAGE_SIZE,
        maxPages: chain === "base" ? UNIV3_BASE_POOL_MAX_PAGES : UNIV3_POOL_MAX_PAGES,
        signal: combinedSignal,
        // Messari rows normalize 1:1 (null when unreadable) so the page length
        // still drives pagination.
        extractEntities: (data) => {
          pageObservedAt = readSubgraphBlockTimestamp(data, Math.floor(Date.now() / 1000));
          if (!messariSchema) return (data as { pools?: UniV3SubgraphPool[] } | undefined)?.pools;
          const pools = (data as { liquidityPools?: unknown } | undefined)?.liquidityPools;
          return Array.isArray(pools) ? pools.map((pool: unknown) => normalizeMessariUniV3Pool(pool)) : undefined;
        },
        mapEntity: (pool) => {
          if (!pool || typeof pool.id !== "string" || typeof pool.token0?.id !== "string" ||
              typeof pool.token1?.id !== "string" || typeof pool.token0.symbol !== "string" ||
              typeof pool.token1.symbol !== "string") return [];
          const feeTier = parseSubgraphInteger(pool.feeTier);
          if (isNaN(feeTier)) return [];
          const tvl = parseStrictFiniteDecimal(pool.totalValueLockedUSD) ?? Number.NaN;
          const executionOnly = UNISWAP_EXECUTION_ONLY_CHAINS.has(chain);
          let nativeRow: NativePoolCandidate | null = null;

          if (!executionOnly) {
            lookups.uniV3PoolFees.set(`${chain}:${pool.id.toLowerCase()}`, feeTier);

            const syms = [normalizeDexSymbol(pool.token0.symbol), normalizeDexSymbol(pool.token1.symbol)].sort().join(":");
            const symKey = `${chain}:${syms}`;
            const existing = lookups.uniV3SymbolFees.get(symKey);
            if (existing == null || feeTier < existing) {
              lookups.uniV3SymbolFees.set(symKey, feeTier);
            }
          }

          const token0Decimals = parseSubgraphInteger(pool.token0.decimals);
          const token1Decimals = parseSubgraphInteger(pool.token1.decimals);
          const token0Price = parseStrictFiniteDecimal(pool.token0Price) ?? Number.NaN;
          const token1Price = parseStrictFiniteDecimal(pool.token1Price) ?? Number.NaN;
          const executionKey = buildUniV3ExecutionCandidateKey(chain, [pool.token0.id, pool.token1.id], feeTier);
          if (
            executionKey &&
            Number.isFinite(tvl) &&
            tvl > 0 &&
            Number.isInteger(token0Decimals) &&
            token0Decimals >= 0 &&
            token0Decimals <= 255 &&
            Number.isInteger(token1Decimals) &&
            token1Decimals >= 0 &&
            token1Decimals <= 255 &&
            Number.isFinite(token0Price) &&
            token0Price > 0 &&
            Number.isFinite(token1Price) &&
            token1Price > 0
          ) {
            const candidates = lookups.uniV3ExecutionCandidates.get(executionKey) ?? [];
            const target: UniV3ExecutionCandidate = {
              chain,
              poolAddress: pool.id,
              feePips: feeTier,
              tvlUsd: tvl,
              token0Price,
              token1Price,
              tokens: [
                { address: pool.token0.id, symbol: pool.token0.symbol, decimals: token0Decimals },
                { address: pool.token1.id, symbol: pool.token1.symbol, decimals: token1Decimals },
              ],
            };
            candidates.push(target);
            if (!executionOnly) {
              nativeRow = nativeUniPool(pool, target, pageObservedAt, chainAddressToId);
              if (nativeRow) nativeCandidates.push(nativeRow);
            }
            lookups.uniV3ExecutionCandidates.set(executionKey, candidates);
          }

          // BSC is a permanent execution-only input of its measured cohort.
          // Measured admission never grants these rows fee-quality enrichment
          // or DEX price-consensus authority; local candidate marks remain.
          if (executionOnly) return [];

          if (isNaN(tvl) || tvl < DEX_PRICE_OBSERVATION_MIN_TVL_USD) return [];

          if (isNaN(token0Price) || isNaN(token1Price) || token0Price <= 0 || token1Price <= 0) return [];

          const sym0 = normalizeDexSymbol(pool.token0.symbol);
          const sym1 = normalizeDexSymbol(pool.token1.symbol);
          const isRef0 = isUsdReferenceSymbol(pool.token0.symbol);
          const isRef1 = isUsdReferenceSymbol(pool.token1.symbol);
          if (!isRef0 && !isRef1) return [];

          const pricedTokens: { symbol: string; address: string; usdPrice: number }[] = [];
          if (isRef1) {
            pricedTokens.push({ symbol: sym0, address: pool.token0.id, usdPrice: token1Price });
          }
          if (isRef0) {
            pricedTokens.push({ symbol: sym1, address: pool.token1.id, usdPrice: token0Price });
          }

          const identity = buildPoolIdentity({
            chain,
            protocol: "uniswap-v3",
            poolAddressOrId: pool.id,
            tokenAddresses: [pool.token0.id, pool.token1.id],
            feeTierBps: feeTier / 100,
          });
          const mapped: SubgraphPriceObservation[] = [];
          for (const { symbol, address, usdPrice } of pricedTokens) {
            const resolved = resolveTrackedStablecoinId(
              { chain, address, symbol },
              { chainAddressToId, symbolToChainScopedIds },
            );
            if (resolved.status !== "matched" || !resolved.stablecoinId) continue;
            if (!isPlausibleDexObservationPrice(resolved.stablecoinId, usdPrice, references)) continue;
            if (nativeRow) (nativeRow.pricesById ??= {})[resolved.stablecoinId] = usdPrice;
            mapped.push({
              stablecoinId: resolved.stablecoinId,
              obs: {
                price: usdPrice,
                // The page's indexed block clock, never the local fetch time: a
                // lagging subgraph must age out, and a missing clock stays null (R6).
                observedAt: pageObservedAt,
                tvl,
                chain,
                protocol: "uniswap-v3",
                ...buildDexPriceObservationIdentity(identity),
                sourceFamily: "direct_api",
              },
            });
          }
          return mapped;
        },
      };
    },
    handleResult: (lookups, _chain, result) => {
      mergeDexPriceObservationMap(lookups.uniV3PriceObs, result.observations);
    },
    buildChainSummary: (chain, result) =>
      `[dex-liquidity] Indexed ${result.entityCount} Uni V3 pools from ${chain} subgraph (${result.observationCount} price obs)`,
    buildFinalSummary: (lookups) =>
      `[dex-liquidity] Collected ${lookups.uniV3PriceObs.size} coins with Uni V3 price observations`,
  });
  family.nativeCandidates = nativeCandidates.filter(({ chain }) => !family.failedChains.includes(chain));
  return family;
}

export async function fetchUniswapV4Data(
  graphApiKey: string | null,
  exactPoolIdsByChain: ReadonlyMap<string, readonly string[]>,
  signal?: AbortSignal,
  tracked?: ReadonlyMap<string, string>,
): Promise<SubgraphFamilyResult<UniswapV4Lookups> & {
  /**
   * Exact pool ids whose batch the subgraph answered this run (present or
   * absent). A last-known-good snapshot never overrides these answers.
   */
  exactAnsweredPoolIdsByChain: Map<string, Set<string>>;
}> {
  const nativeCandidates: NativePoolCandidate[] = [];
  const clocks = new Map<string, number | null>();
  const family = await runSubgraphFamily<UniswapV4SubgraphPool, UniswapV4Lookups>({
    graphApiKey,
    signal,
    subgraphs: UNISWAP_V4_SUBGRAPHS,
    missingApiKeyMessage:
      "[dex-liquidity] No GRAPH_API_KEY, skipping Uniswap V4 execution enrichment",
    familyLabel: "Uniswap V4 subgraph",
    createLookups: () => ({
      uniswapV4ExecutionCandidates: new Map(),
    }),
    buildConfig: (chain, subgraphUrl, combinedSignal, lookups) => ({
      subgraphUrl,
      sourceLabel: "Uniswap V4 subgraph",
      chain,
      buildQuery: (skip) => buildUniswapV4PoolQuery(skip, chain),
      pageSize: UNISWAP_V4_POOL_PAGE_SIZE,
      maxPages: UNISWAP_V4_POOL_MAX_PAGES,
      signal: combinedSignal,
      extractEntities: (data) => {
        clocks.set(chain, readSubgraphBlockTimestamp(data, Math.floor(Date.now() / 1000)));
        return (data as { pools?: UniswapV4SubgraphPool[] } | undefined)?.pools;
      },
      mapEntity: (pool) => {
        const candidate = normalizeExactUniswapV4Pool(chain, pool);
        if (candidate && candidate.tvlUsd > 0) {
          const executionKey = buildUniswapV4ExecutionCandidateKey(
            chain, candidate.tokens.map((token) => token.address), candidate.feePips,
          )!;
          const candidates = lookups.uniswapV4ExecutionCandidates.get(executionKey) ?? [];
          candidates.push(candidate);
          const row = nativeUniPool(pool, candidate, clocks.get(chain) ?? null, tracked);
          if (row) nativeCandidates.push(row);
          lookups.uniswapV4ExecutionCandidates.set(executionKey, candidates);
        }
        // V4 reserve evidence never establishes a price observation.
        return [];
      },
    }),
    handleResult: () => {},
    buildChainSummary: (chain, result) =>
      `[dex-liquidity] Indexed ${result.entityCount} Uniswap V4 pools from ${chain} subgraph`,
    buildFinalSummary: (lookups) =>
      `[dex-liquidity] Collected ${lookups.uniswapV4ExecutionCandidates.size} Uniswap V4 execution candidate keys`,
  });
  family.nativeCandidates = nativeCandidates.filter(({ chain }) => !family.failedChains.includes(chain));
  const result = { ...family, exactAnsweredPoolIdsByChain: new Map<string, Set<string>>() };
  if (!graphApiKey) return result;
  for (const [chain, source] of Object.entries(UNISWAP_V4_SOURCE_PROVENANCE)) {
    logWorkerEvent({
      scope: "handler", level: "info", event: "uniswap-v4-subgraph-source",
      message: "Uniswap V4 identity source read",
      job: "sync-dex-liquidity", source: "uniswap-v4-subgraph",
      metadata: {
        chain, ...source,
        broadScanFailed: result.failedChains.includes(chain),
      },
    });
  }

  // Exact requests start only after the broad family has drained. Every batch
  // uses the existing bounded, body-consuming transport before the next opens.
  let exactBisectRequestsLeft = UNISWAP_V4_EXACT_BISECT_MAX_REQUESTS;
  for (const [chain, subgraphId] of Object.entries(UNISWAP_V4_SUBGRAPHS)) {
    const poolIds = [...new Set(exactPoolIdsByChain.get(chain) ?? [])];
    if (poolIds.length === 0) continue;
    const requested = new Set(poolIds);
    // Current exact evidence is authoritative: missing/invalid rows cannot be
    // rescued by a broad-scan copy of the same physical identity.
    for (const [key, candidates] of result.uniswapV4ExecutionCandidates) {
      const remaining = candidates.filter((candidate) =>
        candidate.chain !== chain || !requested.has(candidate.poolId));
      if (remaining.length) result.uniswapV4ExecutionCandidates.set(key, remaining);
      else result.uniswapV4ExecutionCandidates.delete(key);
    }
    const answered = new Set<string>();
    result.exactAnsweredPoolIdsByChain.set(chain, answered);
    const seen = new Map<string, UniswapV4ExecutionCandidate>();
    const conflicted = new Set<string>();
    const timeout = AbortSignal.timeout(SUBGRAPH_PER_CHAIN_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const fetchExactBatch = async (batch: string[]) => {
      const batchIds = new Set(batch);
      let timedOut = false;
      const fetched = await fetchSubgraphEntities<UniswapV4SubgraphPool>({
        subgraphUrl: subgraphGatewayUrl(graphApiKey, subgraphId),
        sourceLabel: "Uniswap V4 exact subgraph",
        chain,
        signal: combinedSignal,
        buildQuery: () => buildUniswapV4ExactPoolQuery(batch, chain),
        extractEntities: (data) => {
          if (chain !== "polygon") {
            if (!data || typeof data !== "object" || !("pools" in data)) return undefined;
            const parsed = z.array(UniswapV4SubgraphPoolSchema).safeParse(data.pools);
            return parsed.success ? parsed.data : undefined;
          }
          if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
          const aliases = z.record(z.string(), z.unknown()).safeParse(data);
          if (!aliases.success) return undefined;
          const pools: UniswapV4SubgraphPool[] = [];
          for (let index = 0; index < batch.length; index++) {
            const alias = `pool${index}`;
            // An answered null is a missing pool; an omitted alias is not a
            // successful empty read. Never salvage a malformed batch as absent.
            if (!Object.prototype.hasOwnProperty.call(aliases.data, alias)) return undefined;
            const pool = aliases.data[alias];
            if (pool === null) continue;
            const parsed = UniswapV4SubgraphPoolSchema.safeParse(pool);
            if (!parsed.success || parsed.data.id !== batch[index]) return undefined;
            pools.push(parsed.data);
          }
          return pools;
        },
        mapEntity: (pool) => {
          const id = typeof pool?.id === "string" ? pool.id.trim().toLowerCase() : "";
          if (!batchIds.has(id) || conflicted.has(id)) return [];
          const candidate = normalizeExactUniswapV4Pool(chain, pool);
          const prior = seen.get(id);
          if (!candidate || computeUniswapV4PoolId({
            currency0: candidate.tokens[0].address as `0x${string}`,
            currency1: candidate.tokens[1].address as `0x${string}`,
            feePips: candidate.feePips, tickSpacing: candidate.tickSpacing,
            hookAddress: candidate.hookAddress,
          }) !== id || (prior && JSON.stringify(prior) !== JSON.stringify(candidate))) {
            conflicted.add(id);
            seen.delete(id);
          } else {
            seen.set(id, candidate);
          }
          return [];
        },
      }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        timedOut = timeout.aborted || (error instanceof Error && error.name === "TimeoutError");
        return { failed: true, failureReason: "http" as const };
      });
      return { ...fetched, timedOut: timedOut || timeout.aborted };
    };
    type ExactBatchResult = Awaited<ReturnType<typeof fetchExactBatch>>;
    for (let offset = 0; offset < poolIds.length; offset += 100) {
      const batch = poolIds.slice(offset, offset + 100);
      let fetched: ExactBatchResult = await fetchExactBatch(batch);
      // A GraphQL data error (e.g. a pool whose token entity resolves null)
      // voids the whole batch. Bisect it sequentially, one request at a time,
      // to exclude only the pools that still fail alone. Halving bounds the
      // depth at log2(batch size); the per-run request cap and the chain
      // deadline bound the rest. Single-pool failures count as isolated only
      // when another part of the batch answered, so a source-wide error still
      // fails the chain.
      if (fetched.failed && fetched.failureReason === "graphql" && !fetched.timedOut) {
        const isolated: string[] = [];
        const answeredParts: string[][] = [];
        let unresolved = null as ExactBatchResult | null;
        const bisect = async (part: string[]): Promise<void> => {
          if (part.length === 1) { isolated.push(part[0]!); return; }
          const half = Math.ceil(part.length / 2);
          for (const sub of [part.slice(0, half), part.slice(half)]) {
            if (unresolved) return;
            if (exactBisectRequestsLeft <= 0) { unresolved = fetched; return; }
            exactBisectRequestsLeft--;
            const subFetched = await fetchExactBatch(sub);
            if (!subFetched.failed) answeredParts.push(sub);
            else if (subFetched.failureReason !== "graphql" || subFetched.timedOut) unresolved = subFetched;
            else await bisect(sub);
          }
        };
        await bisect(batch);
        for (const part of answeredParts) for (const id of part) answered.add(id);
        const stillFailed = unresolved as ExactBatchResult | null;
        if (stillFailed || answeredParts.length === 0) {
          if (stillFailed) fetched = stillFailed;
        } else {
          result.chainFailures.push({
            chain, phase: "exact", reason: "graphql", timedOut: false,
            isolatedPoolIdCount: isolated.length,
            isolatedPoolIds: isolated.slice(0, UNISWAP_V4_EXACT_ISOLATED_ID_SAMPLE),
          });
          logWorkerEvent({
            scope: "handler", level: "warn", event: "uniswap-v4-exact-pools-isolated",
            message: "Uniswap V4 exact batch bisected; excluded pools that fail alone", job: "sync-dex-liquidity",
            source: "uniswap-v4-subgraph",
            metadata: {
              chain, batchOffset: offset, batchSize: batch.length,
              isolatedPoolIdCount: isolated.length,
              isolatedPoolIds: isolated.slice(0, UNISWAP_V4_EXACT_ISOLATED_ID_SAMPLE),
            },
          });
          continue;
        }
      }
      if (fetched.failed) {
        if (!result.failedChains.includes(chain)) result.failedChains.push(chain);
        result.failedChainReasons[chain] = fetched.failureReason ?? "http";
        result.chainFailures.push({
          chain, phase: "exact", reason: result.failedChainReasons[chain],
          timedOut: fetched.timedOut,
        });
        logWorkerEvent({
          scope: "handler", level: "warn", event: "uniswap-v4-exact-source-failed",
          message: "Uniswap V4 exact identity source failed", job: "sync-dex-liquidity",
          source: "uniswap-v4-subgraph",
          metadata: {
            chain, failureReason: result.failedChainReasons[chain],
            timedOut: fetched.timedOut,
            batchOffset: offset, batchSize: batch.length, requestedPoolCount: poolIds.length,
          },
        });
        break;
      }
      for (const id of batch) answered.add(id);
    }
    for (const candidate of seen.values()) {
      const key = buildUniswapV4ExecutionCandidateKey(
        chain, candidate.tokens.map((token) => token.address), candidate.feePips,
      )!;
      const candidates = result.uniswapV4ExecutionCandidates.get(key) ?? [];
      candidates.push(candidate);
      result.uniswapV4ExecutionCandidates.set(key, candidates);
    }
  }
  // An exact reread can revoke a broad identity, but cannot create inventory.
  const current = new Set([...result.uniswapV4ExecutionCandidates.values()].flat().map((pool) => `${pool.chain}:${pool.poolId}`));
  result.nativeCandidates = result.nativeCandidates?.filter((row) => current.has(`${row.chain}:${row.physicalId}`));
  return result;
}

function isReadableUniswapV4Pool(pool: UniswapV4SubgraphPool): boolean {
  return pool != null &&
    Number.isSafeInteger(parseSubgraphInteger(pool.feeTier)) &&
    Number.isSafeInteger(parseSubgraphInteger(pool.tickSpacing)) &&
    [pool.id, pool.hooks, pool.liquidity,
      pool.totalValueLockedUSD, pool.token0Price, pool.token1Price,
      pool.token0?.id, pool.token0?.symbol, pool.token0?.decimals,
      pool.token1?.id, pool.token1?.symbol, pool.token1?.decimals]
      .every((field) => typeof field === "string" && field.trim().length > 0);
}

function normalizeExactUniswapV4Pool(
  chain: string,
  pool: UniswapV4SubgraphPool,
): UniswapV4ExecutionCandidate | null {
  if (!isReadableUniswapV4Pool(pool)) return null;
  const poolId = pool.id.trim().toLowerCase();
  const hookAddress = canonicalEvmAddress(pool.hooks);
  const feePips = parseSubgraphInteger(pool.feeTier);
  const tickSpacing = parseSubgraphInteger(pool.tickSpacing);
  const tvlUsd = Number(pool.totalValueLockedUSD);
  const token0Price = Number(pool.token0Price);
  const token1Price = Number(pool.token1Price);
  const tokens = [pool.token0, pool.token1].map((token) => ({
    address: canonicalEvmAddress(token.id),
    symbol: token.symbol,
    decimals: parseSubgraphInteger(token.decimals),
  }));
  if (
    !/^0x[a-f0-9]{64}$/.test(poolId) || !hookAddress ||
    !buildUniswapV4ExecutionCandidateKey(chain, tokens.map((token) => token.address ?? ""), feePips) ||
    !Number.isInteger(tickSpacing) || tickSpacing <= 0 || tickSpacing > 32_767 ||
    !/^[0-9]+$/.test(pool.liquidity.trim()) || !Number.isFinite(tvlUsd) ||
    !Number.isFinite(token0Price) || token0Price <= 0 ||
    !Number.isFinite(token1Price) || token1Price <= 0 ||
    tokens.some((token) => !token.address || !Number.isInteger(token.decimals) ||
      token.decimals < 0 || token.decimals > 255)
  ) return null;
  return {
    chain, poolId: poolId as `0x${string}`, hookAddress: hookAddress as `0x${string}`,
    feePips, tickSpacing, activeLiquidity: pool.liquidity.trim(), tvlUsd,
    token0Price, token1Price,
    tokens: tokens as [{ address: string; symbol: string; decimals: number }, { address: string; symbol: string; decimals: number }],
  };
}
