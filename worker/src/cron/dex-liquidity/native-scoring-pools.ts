import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { canonicalExitRouteAssetKey, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { throwIfAborted } from "../../lib/abort";
import {
  buildPoolIdentity, registerConcentratedFeeTier, registerKnownPoolExactStablecoin, registerKnownPoolIdentity,
  type ConcentratedFeeTierIndex, type KnownPoolIdentityIndex,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { buildUniV3ExecutionCandidateKey, buildUniswapV4ExecutionCandidateKey } from "../measured-execution/inventory";
import type { UniV3ExecutionCandidate, UniswapV4ExecutionCandidate } from "../../lib/dex-market-primitives/candidate-types";
import {
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
  recordBelowFloorReserve,
  type BelowFloorReserveMap,
} from "./constants";
import {
  capPoolValueUsd, conclusiveReserveValueUsd, createIndependentTokenPriceMemo, independentPriceKey, independentPriceKeys, loadIndependentTokenPrices,
  type PoolValueLeg,
} from "./independent-pool-value";
import { sameCurveReserves } from "./curve-api-balances";
import { classifyPoolType } from "./pool-helpers";
import { populateNativeVolume } from "./native-pool-volume";
import { accumulatePoolMetrics } from "./process-pool-accumulation";
import { buildPoolExecutionCapability } from "./process-pool-execution-capability";
import { enrichPoolProtocol } from "./process-pool-protocol-enrichment";
import type { PoolProcessingContext, ResolvedPoolIdentity } from "./process-pool-types";
import type { CurvePoolEntry, DexPoolVolumeReading, LiquidityFallbackCounters, SourcePoolGraph } from "./types";

type Evidence =
  | { protocol: "curve"; curve: CurvePoolEntry; feePips?: undefined }
  | { protocol: "uniswap-v3"; target: UniV3ExecutionCandidate; feePips: number; activeLiquidity: string }
  | { protocol: "uniswap-v4"; target: UniswapV4ExecutionCandidate; feePips: number; activeLiquidity: string };

/** Only current census pages can produce these. Snapshot reconciliation owns a different collection. */
export type NativePoolCandidate = Evidence & {
  chain: string;
  physicalId: string;
  tokens: readonly { address: string; symbol: string; decimals: number; usdPrice?: number; isBasePoolLpToken?: boolean }[];
  balances: readonly number[];
  tvlUsd: number;
  creationTs: number | null;
  indexedAtSec: number | null;
  pricesById?: Record<string, number>;
};

export type NativeScoringPool = NativePoolCandidate & {
  reserveVerified: true;
  volumeReading: DexPoolVolumeReading;
};

export function nativePoolKey(row: NativePoolCandidate): string {
  return canonicalExitRouteScopedKey(row.chain, row.physicalId);
}

function reserveLegs(
  row: NativePoolCandidate, ids: ReadonlyMap<string, string>, tracked: ReadonlyMap<string, number>,
): PoolValueLeg[] | null {
  if (!Number.isFinite(row.tvlUsd) || row.tvlUsd <= 0 || row.tvlUsd > 1e12 ||
      row.tokens.length < 2 || row.tokens.length !== row.balances.length ||
      (row.protocol !== "curve" && row.target.carriedFromSnapshot)) return null;
  const seen = new Set<string>();
  const legs: PoolValueLeg[] = [];
  let matched = false;
  for (const [index, token] of row.tokens.entries()) {
    const address = canonicalEvmAddress(token.address);
    const amount = row.balances[index]!;
    if (!address || seen.has(address) || !Number.isFinite(amount) || amount < 0 ||
        !Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) return null;
    seen.add(address);
    const id = ids.get(canonicalExitRouteAssetKey(row.chain, address));
    matched ||= !!id;
    const price = id && tracked.get(id);
    legs.push({ chain: row.chain, address, amount,
      trackedPriceUsd: typeof price === "number" && price > 0 && Number.isFinite(price) ? price : null });
  }
  return matched && legs.some((leg) => leg.amount > 0) ? legs : null;
}

/** Withhold only pools requiring an unreadable independent quote. No cache writes during replay. */
export async function boundNativeScoringPools(params: {
  candidates: readonly NativePoolCandidate[];
  /** Exact negative evidence survives filtering, unlike failed or incomplete reads. */
  belowFloorKeys?: BelowFloorReserveMap;
  db: D1Database;
  chainAddressToId: ReadonlyMap<string, string>;
  stablecoinPriceById: ReadonlyMap<string, number>;
  deadlineMs: number;
  signal?: AbortSignal;
}): Promise<NativeScoringPool[]> {
  const pending = new Map<string, { row: NativePoolCandidate; legs: PoolValueLeg[]; required: string[] } | null>();
  const keys = new Set<string>();
  for (const row of params.candidates) {
    const key = nativePoolKey(row);
    const prior = pending.get(key);
    if (prior !== undefined) {
      if (prior) {
        const agrees = prior.row.protocol === "curve" && row.protocol === "curve"
          ? sameCurveReserves(prior.row, row) : JSON.stringify(prior.row) === JSON.stringify(row);
        if (!agrees) pending.set(key, null);
      }
      continue;
    }
    const legs = reserveLegs(row, params.chainAddressToId, params.stablecoinPriceById);
    if (!legs) { pending.set(key, null); continue; }
    const required = independentPriceKeys(row.tvlUsd, legs);
    for (const token of required) keys.add(token);
    pending.set(key, { row, legs, required });
  }
  const prices = await loadIndependentTokenPrices(params.db, keys, params.signal, params.deadlineMs,
    createIndependentTokenPriceMemo(), "discovery").catch(() => new Map<string, number | null>());
  throwIfAborted(params.signal);
  const pools: NativeScoringPool[] = [];
  for (const item of pending.values()) {
    if (!item || item.required.some((key) => !prices.has(key))) continue;
    const { row, legs } = item;
    const tvlUsd = capPoolValueUsd(row.tvlUsd, legs, prices);
    if (!Number.isFinite(tvlUsd)) continue;
    if (tvlUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
      const reserveUsd = conclusiveReserveValueUsd(legs, prices);
      if (reserveUsd != null && reserveUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
        recordBelowFloorReserve(params.belowFloorKeys, nativePoolKey(row), reserveUsd);
      }
      continue;
    }
    let bounded = row;
    if (row.protocol === "curve" && row.curve.curveBasePoolOverlap && tvlUsd < row.curve.tvl) {
      // Reviewed metapools have exactly two legs, with the base LP at index 1.
      // Under the unpriced-side cap only the residual belongs to that LP.
      const [coin, lp] = legs;
      if (!coin || !lp || legs.length !== 2) continue;
      const lpPrice = lp.trackedPriceUsd ?? prices.get(independentPriceKey(lp));
      const coinPrice = coin.trackedPriceUsd ?? prices.get(independentPriceKey(coin));
      const lpLegTvlUsd = lpPrice != null ? Math.min(tvlUsd, lp.amount * lpPrice)
        : Math.max(0, tvlUsd - coin.amount * (coinPrice ?? 0));
      bounded = { ...row, curve: { ...row.curve, tvl: tvlUsd,
        curveBasePoolOverlap: { ...row.curve.curveBasePoolOverlap, lpLegTvlUsd } } };
    }
    pools.push({ ...bounded, tvlUsd, reserveVerified: true,
      volumeReading: { volume24hUsd: null, volume7dUsd: null, observedAtSec: null, volume7dObservedAtSec: null } });
  }
  return pools;
}

/** Both live acquisition and replay use the same bounded provider sequence. */
export async function prepareNativeScoringPools(
  input: Parameters<typeof boundNativeScoringPools>[0] & { graphApiKey: string | null; replayAsOfSec?: number },
): Promise<NativeScoringPool[]> {
  const deadlineMs = Math.min(Date.now() + 30_000, input.deadlineMs);
  const pools = await boundNativeScoringPools({ ...input, deadlineMs: Math.min(Date.now() + 8_000, deadlineMs) });
  await populateNativeVolume(pools, input.graphApiKey, deadlineMs, input.signal, input.replayAsOfSec);
  return pools;
}

/** Reuse primary quality and target factories with only the exact, current pool's evidence. */
export function accumulateNativeScoringPools(input: {
  pools: readonly NativeScoringPool[];
  metrics: Map<string, SourcePoolGraph>;
  known: KnownPoolIdentityIndex;
  fees: ConcentratedFeeTierIndex;
  fallbackCounters?: LiquidityFallbackCounters;
} & Pick<PoolProcessingContext, "chainAddressToId" | "symbolToChainScopedIds" | "stablecoinPriceById" |
  "measuredTargetCapturedAt" | "validationReferences" | "pricingOnly">): Record<string, number> {
  const accepted: Record<string, number> = {};
  const counted = new Set<string>();
  const context: PoolProcessingContext = {
    ...input, pools: [], dexProjects: new Set(), curvePoolMap: new Map(), curvePoolCandidatesByFingerprint: new Map(),
    curveBelowFloorTwinFingerprints: new Set(), uniV3PoolFees: new Map(), uniV3SymbolFees: new Map(),
    uniV3ExecutionCandidates: new Map(), uniswapV4ExecutionCandidates: new Map(),
  };
  for (const row of input.pools) {
    const { chain, physicalId, protocol, feePips, tvlUsd, volumeReading } = row;
    const key = nativePoolKey(row);
    const addresses = row.tokens.map((token) => token.address);
    const poolSymbols = row.tokens.map((token) => token.symbol);
    const matchedIds = new Set(addresses.flatMap((address) => input.chainAddressToId.get(canonicalExitRouteAssetKey(chain, address)) ?? []));
    if (!matchedIds.size || counted.has(key)) continue;
    const poolType = classifyPoolType(protocol);
    const identity: ResolvedPoolIdentity = {
      pool: {
        pool: physicalId, project: protocol, chain, symbol: poolSymbols.join(" / "), underlyingTokens: addresses,
        poolMeta: feePips == null ? null : `${feePips / 10_000}%`, tvlUsd,
        volumeUsd1d: volumeReading.volume24hUsd, volumeUsd7d: volumeReading.volume7dUsd,
        count: 0, apy: null, apyBase: null,
      },
      protocol, matchedIds, poolSymbols, poolType, chainNorm: chain,
      addrCurveKey: key, fpCurveKey: null, symCurveKey: null,
    };
    if (row.protocol === "curve") {
      context.curvePoolMap.set(key, { ...row.curve, tvl: tvlUsd });
    } else if (row.protocol === "uniswap-v3") {
      context.uniV3PoolFees.set(key, row.feePips);
      // The factory caches exact indexes per immutable candidate map.
      context.uniV3ExecutionCandidates = new Map([[buildUniV3ExecutionCandidateKey(chain, addresses, row.feePips)!, [row.target]]]);
    } else {
      context.uniswapV4ExecutionCandidates = new Map([[buildUniswapV4ExecutionCandidateKey(chain, addresses, row.feePips)!, [row.target]]]);
    }
    const enrichment = enrichPoolProtocol(context, identity);
    enrichment.poolMaturityDays = row.creationTs && row.creationTs <= context.measuredTargetCapturedAt
      ? Math.floor((context.measuredTargetCapturedAt - row.creationTs) / DAY_SECONDS) : 0;
    const known = buildPoolIdentity({ chain, protocol, poolAddressOrId: physicalId, tokenAddresses: addresses,
      poolType: enrichment.resolvedPoolType, feeTierBps: feePips == null ? undefined : feePips / 100 });
    registerKnownPoolIdentity(input.known, known);
    for (const id of matchedIds) {
      registerKnownPoolExactStablecoin(input.known, known, id);
      registerConcentratedFeeTier(input.fees, id, { ...identity.pool, feePips });
      const capability = buildPoolExecutionCapability(context, identity, enrichment, id);
      const credited = accumulatePoolMetrics(input.metrics, key, identity, enrichment, capability, id, input.fallbackCounters, row);
      if (credited && !counted.has(key)) {
        counted.add(key);
        const bucket = `${protocol}:${chain}`;
        accepted[bucket] = (accepted[bucket] ?? 0) + 1;
      }
    }
  }
  return accepted;
}
