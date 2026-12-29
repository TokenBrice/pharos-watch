import { isActiveStablecoinMeta } from "./stablecoins/status";
import type { StablecoinStatus } from "../types/stablecoin-taxonomy";

/**
 * Retired DeFiLlama auto-discovery overrides (emptied under Yield v9.0).
 * Kept empty for compatibility with legacy callers; expected yield coverage
 * is governed solely by active `flags.yieldBearing`.
 */
export const AUTO_LENDING_OVERRIDES: Readonly<
  Record<string, { poolId: string; bypassSafety: boolean }>
> = {};

export const AUTO_LENDING_POOL_MAP: Readonly<Record<string, string>> = {};

export interface ExpectedYieldCoverageCoin {
  id: string;
  status?: StablecoinStatus;
  flags: {
    yieldBearing?: boolean;
  };
}

export function hasExpectedYieldCoverage(coin: ExpectedYieldCoverageCoin): boolean {
  return isActiveStablecoinMeta(coin) && coin.flags.yieldBearing === true;
}
