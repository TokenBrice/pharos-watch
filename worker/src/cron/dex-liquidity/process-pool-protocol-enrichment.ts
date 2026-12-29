import { getCurveCompositePolicy } from "@shared/lib/curve-composite-policies";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { QUALITY_MULTIPLIERS } from "../../lib/dex-cron-constants";
import {
  classifyCurveStableSwapQuality,
  getQualityMultiplier,
  isCryptoSwap,
} from "./pool-helpers";
import type { CurvePool, CurvePoolEntry } from "./types";
import type {
  PoolProtocolEnrichment,
  ResolvedPoolIdentity,
} from "./process-pool-types";

export interface CurveBasePoolOverlapEvidence {
  curveBasePoolOverlap?: { basePoolKey: string; lpLegTvlUsd: number };
}

export function resolveCurveBasePoolOverlap(
  chain: string,
  pool: Pick<CurvePool, "address" | "basePoolAddress" | "isMetaPool" | "usdTotal">,
  coinBalances: readonly {
    coin: Pick<CurvePool["coins"][number], "address" | "isBasePoolLpToken">;
    decimals: number | null;
    usdBalance: number | null;
  }[],
): CurveBasePoolOverlapEvidence["curveBasePoolOverlap"] {
  if (pool.isMetaPool !== true) return undefined;
  const policy = getCurveCompositePolicy(chain, pool.address);
  if (
    policy?.quoteFunction !== "get_dy_underlying" ||
    canonicalEvmAddress(pool.basePoolAddress) !== policy.metapool.basePoolAddress ||
    coinBalances.length !== policy.poolTokens.length ||
    !coinBalances.every(({ coin, decimals }, index) =>
      canonicalEvmAddress(coin.address) === policy.poolTokens[index]?.address &&
      decimals === policy.poolTokens[index]?.decimals &&
      (coin.isBasePoolLpToken === true) === (index === 1))
  ) return undefined;
  const lpLegTvlUsd = coinBalances[1]?.usdBalance;
  if (
    lpLegTvlUsd == null || !Number.isFinite(lpLegTvlUsd) || lpLegTvlUsd <= 0 ||
    !Number.isFinite(pool.usdTotal) || lpLegTvlUsd > pool.usdTotal
  ) return undefined;
  return { basePoolKey: canonicalExitRouteScopedKey(chain, policy.metapool.basePoolAddress), lpLegTvlUsd };
}

/** Only the exact native row can supply Curve balances or a Uniswap fee tier. */
export function enrichPoolProtocol(
  identity: ResolvedPoolIdentity,
  curveData: CurvePoolEntry | undefined,
  feePips: number | undefined,
): PoolProtocolEnrichment {
  const { pool, poolType } = identity;
  let resolvedPoolType = poolType;
  let qualityMultiplier: number;
  if (curveData) {
    if (isCryptoSwap(curveData.registryId)) {
      resolvedPoolType = "curve-cryptoswap";
      qualityMultiplier = QUALITY_MULTIPLIERS["curve-cryptoswap"]!;
    } else {
      ({ resolvedPoolType, qualityMultiplier } = classifyCurveStableSwapQuality(curveData.A));
    }
  } else {
    if (identity.protocol === "uniswap-v3" && feePips != null) {
      resolvedPoolType = feePips <= 100 ? "uniswap-v3-1bp" : feePips <= 500 ? "uniswap-v3-5bp" : "uniswap-v3-30bp";
    }
    qualityMultiplier = getQualityMultiplier(resolvedPoolType);
  }
  const hasMeasuredBalance = curveData?.balanceRatio != null;
  return {
    curveData,
    curveMeasuredRouteData: curveData,
    curveAddressMatch: curveData != null,
    resolvedPoolType,
    qualityMultiplier,
    feeTierForExtra: identity.protocol === "uniswap-v3" ? feePips : undefined,
    balanceRatio: curveData?.balanceRatio ?? 1,
    hasMeasuredBalance,
    poolMaturityDays: 0,
    organicFraction: 0.5,
    hasMeasuredOrganicFraction: false,
    effectivePoolTvl: pool.tvlUsd,
    rawContribTvl: pool.tvlUsd,
    balanceDetails: hasMeasuredBalance ? curveData.balanceDetails : undefined,
    volumeUsd1d: pool.volumeUsd1d,
    volumeUsd7d: pool.volumeUsd7d,
  };
}
