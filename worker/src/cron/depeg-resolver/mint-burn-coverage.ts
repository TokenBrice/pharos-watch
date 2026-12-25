import { isMintBurnBridgeSpoke } from "../../lib/mint-burn-canonical-chain";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";

/** A coin whose only legs are disabled candidates or bridge spokes must retain DDR's supply-history fallback. */
export const MINT_BURN_COVERED_COIN_IDS = new Set(MINT_BURN_CONFIGS
  .filter((config) => config.enabled !== false && !isMintBurnBridgeSpoke(config.stablecoinId, config.chain.chainId))
  .map((config) => config.stablecoinId));
