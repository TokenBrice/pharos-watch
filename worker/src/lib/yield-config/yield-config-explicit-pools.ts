import type { YieldType } from "@shared/types/yield-vocabulary";

export interface ExplicitYieldPoolConfig {
  poolId: string;
  yieldSource: string;
  yieldType: YieldType;
  dataSource?: "defillama" | "defillama-auto";
  expectedProject?: string;
  expectedSymbol?: string;
  expectedChain?: string;
  requireSafetyScore?: true;
  minApy?: number;
  minTvlUsd?: number;
}

const SAFETY_GATED_EXPLICIT_YIELD_POOLS = {
  "usdrif-rif": [{
    poolId: "d86e11df-150e-5266-9a31-28512b0fada9",
    // The LayerBank adapter reports liquidityRate / 1e27 as a simple annual
    // rate. Preserve its base/reward split without additional compounding.
    yieldSource: "LayerBank V3 (Rootstock) - APR",
    yieldType: "lending-opportunity",
    expectedProject: "layerbank",
    expectedSymbol: "USDRIF",
    expectedChain: "rootstock",
    requireSafetyScore: true,
  }],
} satisfies Record<string, ExplicitYieldPoolConfig[]>;

/**
 * Exact-pool curated yield venues for tracked assets that should stay outside
 * the generic stablecoin auto-discovery universe.
 */
// K3 sBOLD's raw Liquity Stability Pool pin is permanently excluded (2026-09-27):
// holder exchange-rate APY diverged at 7d (9.82% vs 4.11%) and 30d (4.86% vs 2.92%).
// See yield-opportunity-exclusions.ts for the reviewed sBOLD hold.
export const EXPLICIT_YIELD_SOURCE_POOL_MAP: Record<string, ExplicitYieldPoolConfig[]> = {
  ...SAFETY_GATED_EXPLICIT_YIELD_POOLS,
  "usdp-parallel": [
    {
      poolId: "ca014c85-aeac-58df-8652-ec90e8bccf00",
      yieldSource: "Parallel Savings (sUSDp)",
      yieldType: "lending-opportunity",
      expectedProject: "parallel-protocol-v3",
      expectedSymbol: "SUSDP",
      expectedChain: "ethereum",
    },
  ],
  "invusd-inverse-finance": [
    {
      poolId: "991373f8-624f-4490-a8b4-7c772bd4a184",
      yieldSource: "Monolith Market (sinvUSD)",
      yieldType: "lending-opportunity",
      expectedProject: "monolith-market",
      expectedSymbol: "SINVUSD",
      expectedChain: "ethereum",
    },
  ],
  "usdm-monetrix": [
    {
      poolId: "7bc0e89a-cec0-50e9-b371-e6cb66a80098",
      yieldSource: "Monetrix staking (sUSDM)",
      yieldType: "lending-opportunity",
      expectedProject: "monetrix-usdm",
      expectedSymbol: "SUSDM",
      expectedChain: "hyperevm",
    },
  ],
  // Kept until PR 4 DL pin retirement (identity-ownership.test.ts exercises this
  // explicit Ethereum pin label alongside Gnosis; svzchf-frankencoin linked-variant
  // projection already covers ZCHF with reviewed "frankencoin" venue attribution).
  "zchf-frankencoin": [
    {
      poolId: "8b427366-7bfb-4c61-88be-8dc004fdc3da",
      yieldSource: "Frankencoin Savings",
      yieldType: "lending-opportunity",
      expectedProject: "frankencoin",
      expectedChain: "ethereum",
    },
  ],
  "ftusd-flying-tulip": [
    {
      // Flying Tulip staked ftUSD (sftUSD) EpochRewardsVault on Ethereum.
      // Verified live 2026-12-29: convertToAssets(1e6)===1000000 (1:1 non-compounding;
      // yield is paid in external FT token rewards, not share appreciation), so
      // stakingVault conversion does not apply; ftUSD stays non-yield-bearing.
      poolId: "2b01f4a8-bd84-457f-ace5-02ca502c141d",
      yieldSource: "Flying Tulip staking (sftUSD)",
      yieldType: "lending-opportunity",
      expectedProject: "flying-tulip-ftusd",
      expectedSymbol: "SFTUSD",
      expectedChain: "ethereum",
    },
  ],
  "xaut-tether": [
    {
      // XAUT - Yo Protocol isolated lending market on Ethereum
      poolId: "653c3979-83bc-40c9-aba0-f01a5ba0d118",
      yieldSource: "Yo Protocol",
      yieldType: "lending-opportunity",
      dataSource: "defillama",
      expectedProject: "yo-protocol",
      expectedSymbol: "XAUT",
      expectedChain: "ethereum",
    },
    {
      // XAUT - lista-lending BSC alt venue
      poolId: "b89d44a1-052a-4ec8-8dba-7802340fee27",
      yieldSource: "Lista Lending (XAUT)",
      yieldType: "lending-opportunity",
      dataSource: "defillama-auto",
      expectedProject: "lista-lending",
      expectedSymbol: "XAUT",
      expectedChain: "bsc",
    },
  ],
  "paxg-paxos": [
    {
      // PAXG - Hydration omnipool single-side LP on Polkadot
      poolId: "d4a6ef0e-dbcb-4dbf-bdfc-b766808f402e",
      yieldSource: "Hydration Omnipool (PAXG)",
      yieldType: "lending-opportunity",
      dataSource: "defillama",
      expectedProject: "hydration-dex",
      expectedSymbol: "PAXG",
      expectedChain: "polkadot",
    },
  ],
};
