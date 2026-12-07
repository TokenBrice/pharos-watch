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
  // ftUSD -> sftUSD (Flying Tulip EpochRewardsVault — delta-neutral carry yield).
  // Reviewed 2026-12-07: DeFiLlama's flying-tulip-ftusd SFTUSD pool lists the
  // stake deposit (ftUSD) as its single underlying, not the sftUSD receipt, so
  // the address corroborates the deposit asset while the exact symbol and chain
  // own the receipt identity.
  "ftusd-flying-tulip": {
    variantSymbol: "sftUSD",
    variantAddress: "0xF7D85EC4E7710f71992752eac2111312e73E9C9C",
    variantChain: "ethereum",
    yieldSource: "Flying Tulip staking (sftUSD)",
    yieldType: "fee-sharing",
  },
};
