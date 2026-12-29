import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import {
  canonicalExitRouteAssetKey,
  canonicalExitRouteChain,
} from "@shared/types/exit-route-identity";
import { isBlockedDexId } from "../../lib/dex-cron-constants";
import { DEX_LIQUIDITY_POOL_MIN_TVL_USD } from "./constants";
import { classifyPoolType } from "./pool-helpers";
import { buildPoolFingerprint } from "../../lib/dex-market-primitives/pool-normalization";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { resolveLlamaPoolStablecoinMatches } from "./pool-match-resolution";
import type { LlamaPool } from "./types";
import {
  ExpectedPoolInputError,
  type PoolProcessingContext,
  type ResolvedPoolIdentity,
} from "./process-pool-types";

/** A missing provider ID or project can still leave enough evidence to rule out tracked coins. */
export function hasPoolMatchInputs(pool: unknown): pool is Pick<LlamaPool, "chain" | "symbol" | "underlyingTokens"> {
  return isRecord(pool) &&
    typeof pool.chain === "string" && pool.chain.trim().length > 0 &&
    typeof pool.symbol === "string" && pool.symbol.trim().length > 0 &&
    (pool.underlyingTokens == null || (Array.isArray(pool.underlyingTokens) &&
      pool.underlyingTokens.every((token) => typeof token === "string")));
}

export function requirePoolIdentity(pool: unknown): asserts pool is LlamaPool {
  if (
    !isRecord(pool) ||
    typeof pool.pool !== "string" || !pool.pool.trim() ||
    typeof pool.project !== "string" || !pool.project.trim() ||
    !hasPoolMatchInputs(pool)
  ) {
    throw new ExpectedPoolInputError("invalid-pool-identity");
  }
}

export function requirePoolValues(pool: LlamaPool): void {
  if (
    typeof pool.tvlUsd !== "number" ||
    !Number.isFinite(pool.tvlUsd) ||
    pool.tvlUsd < 0 ||
    pool.tvlUsd > 1e12
  ) {
    throw new ExpectedPoolInputError("invalid-pool-tvl");
  }
  if (
    (pool.volumeUsd1d != null &&
      (typeof pool.volumeUsd1d !== "number" ||
        !Number.isFinite(pool.volumeUsd1d) ||
        pool.volumeUsd1d < 0)) ||
    (pool.volumeUsd7d != null &&
      (typeof pool.volumeUsd7d !== "number" ||
        !Number.isFinite(pool.volumeUsd7d) ||
        pool.volumeUsd7d < 0))
  ) {
    throw new ExpectedPoolInputError("invalid-pool-volume");
  }
}

export function isDexPoolCandidate(pool: LlamaPool, dexProjects?: ReadonlySet<string>): boolean {
  return pool.tvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD && !isBlockedDexId(pool.project) &&
    pool.exposure !== "single" && (!dexProjects || dexProjects.has(pool.project));
}

export function admitAndResolvePoolIdentity(
  context: PoolProcessingContext,
  pool: LlamaPool,
  enforceDexProjectFilter: boolean,
): ResolvedPoolIdentity<LlamaPool> | null {
  requirePoolIdentity(pool);
  requirePoolValues(pool);
  if (!isDexPoolCandidate(pool, enforceDexProjectFilter ? context.dexProjects : undefined)) return null;

  const { matchedIds, poolSymbols } = resolveLlamaPoolStablecoinMatches(pool, {
    chainAddressToId: context.chainAddressToId,
    symbolToChainScopedIds: context.symbolToChainScopedIds,
  });
  if (matchedIds.size === 0) return null;

  const poolType = classifyPoolType(pool.project, pool.poolMeta);
  const protocol = normalizeProtocol(pool.project);
  const chainNorm = canonicalExitRouteChain(pool.chain);
  const exactCurveAddress = protocol === "curve" ? (canonicalEvmAddress(pool.pool) ?? undefined) : undefined;
  const addrCurveKey = canonicalExitRouteAssetKey(chainNorm, exactCurveAddress ?? pool.pool);
  // A missing exact observation must never enrich an exact ID with its twin's state.
  const requireExactCurveJoin = exactCurveAddress != null || CURVE_LITE_DEPLOYMENTS.has(chainNorm);
  const fpCurveKey =
    protocol === "curve" && !requireExactCurveJoin
      ? buildPoolFingerprint(chainNorm, "curve", pool.underlyingTokens ?? [])
      : null;
  const symCurveKey = requireExactCurveJoin ? null : `${chainNorm}:${poolSymbols
    .map((symbol) => symbol.toUpperCase())
    .sort()
    .join("-")}`;

  return {
    pool,
    matchedIds,
    poolSymbols,
    poolType,
    protocol,
    chainNorm,
    exactCurveAddress,
    addrCurveKey,
    fpCurveKey,
    symCurveKey,
  };
}
