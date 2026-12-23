import { QUALITY_MULTIPLIERS } from "../../lib/dex-cron-constants";
import type { CgPool, CgPoolAttributes } from "../../lib/coingecko-onchain";
import { parseCgPoolVolume } from "../../lib/coingecko-onchain";
import type { ParsedPool } from "./crawl-helpers";
import { classifyClPoolType } from "./direct-source-helpers";
import { parseGtShapedPool } from "./geckoterminal-shared";
import { getGtDexQuality } from "./pool-normalization";

export interface CgPoolClassification {
  qualityMultiplier: number;
  poolType: string;
  feePercentage: number | null;
  lockedLiquidityPct: number | null;
  balanceRatio: number | null;
}

function parseOptionalFiniteNumber(value: string | null | undefined): number | null {
  if (value == null) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseCgPool(pool: CgPool, chain: string): ParsedPool | null {
  // Volume and createdAt stay CG-specific: the flat Pro `h24_volume_usd` wins
  // when positive (fallback: nested `volume_usd.h24`); absent created_at → null.
  return parseGtShapedPool(
    pool,
    chain,
    parseCgPoolVolume(pool.attributes),
    pool.attributes.pool_created_at ?? null,
  );
}

/**
 * `/tokens/{address}/pools` omits `pool_fee_percentage` while `/pools/multi`
 * returns it; the pool name ("USD1 / USDT 0.01%") carries the same fee in both,
 * so one pool gets one class whichever endpoint wrote it.
 */
export function classifyCgPool(
  parsed: Pick<ParsedPool, "dexId" | "poolName">,
  rawAttrs: Pick<CgPoolAttributes, "pool_fee_percentage" | "locked_liquidity_percentage">,
): CgPoolClassification {
  const feePercentage = parseOptionalFiniteNumber(rawAttrs.pool_fee_percentage)
    ?? parseOptionalFiniteNumber(/\s([\d.]+)%$/.exec(parsed.poolName)?.[1]);
  const lockedLiquidityPct = parseOptionalFiniteNumber(rawAttrs.locked_liquidity_percentage);

  if (feePercentage != null) {
    const tier = feePercentage <= 0.01
      ? "1bp"
      : feePercentage <= 0.05
        ? "5bp"
        : feePercentage <= 0.3
          ? "30bp"
          : null;
    // Venues with their own fee tiers get the class their direct source gives the same fee.
    const venue = parsed.dexId.startsWith("pancakeswap-v3")
      ? "pancakeswap" as const
      : parsed.dexId.includes("slipstream") ? "aero-slipstream" as const : null;
    const qualityClass = venue ? classifyClPoolType(venue, feePercentage * 100) : `uniswap-v3-${tier}`;
    return {
      qualityMultiplier: QUALITY_MULTIPLIERS[qualityClass] ?? QUALITY_MULTIPLIERS["generic"]!,
      poolType: tier ? `cg-cl-${tier}` : "cg-wide-fee",
      feePercentage,
      lockedLiquidityPct,
      balanceRatio: null,
    };
  }

  return {
    qualityMultiplier: getGtDexQuality(parsed.dexId),
    poolType:
      parsed.dexId.includes("v3") || parsed.dexId.includes("v4")
        ? "cg-concentrated"
        : parsed.dexId.includes("stable")
          ? "cg-stable-amm"
          : "cg-amm",
    feePercentage: null,
    lockedLiquidityPct,
    balanceRatio: null,
  };
}
