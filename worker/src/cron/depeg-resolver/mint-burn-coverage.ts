import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";

/** A disabled-only conservation candidate must retain DDR's supply-history fallback. */
export const MINT_BURN_COVERED_COIN_IDS = new Set(MINT_BURN_CONFIGS
  .filter((config) => config.enabled !== false).map((config) => config.stablecoinId));
