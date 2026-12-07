import type { YieldVariant } from "./yield-config-registry";

export const YIELD_VARIANT_MAP: Record<string, YieldVariant> = {
  // USDh -> sUSDh (Hermetica staking wrapper — BTC funding rate yield)
  "usdh-hermetica": {
    variantSymbol: "sUSDh",
    variantChain: "stacks",
    yieldSource: "Hermetica staking (sUSDh)",
    yieldType: "lending-vault",
  },
  // thUSD -> sthUSD (Theo staking ERC-4626 vault — delta-neutral gold carry yield)
  "thusd-theo": {
    variantSymbol: "sthUSD",
    variantAddress: "0xa808bc9775cb41c52c7842f8b50427fe7a770326",
    variantChain: "ethereum",
    yieldSource: "Theo staking (sthUSD)",
    yieldType: "nav-appreciation",
  },
};
