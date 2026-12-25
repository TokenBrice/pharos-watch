import { REVIEWED_ONCHAIN_SUPPLY_PLANS, type OnChainSupplyExclusionConfig } from "@shared/lib/onchain-supply-probe";
import { RELEASE_2026_12_24_CHANGED_AT, RELEASE_2026_12_25_SECOND_CHANGED_AT } from "@shared/lib/supply-perimeter-changes";

export const CURATED_ONCHAIN_SUPPLY_EXCLUSIONS: Record<string, OnChainSupplyExclusionConfig> = Object.fromEntries(
  Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS).flatMap(([id, plan]) =>
    plan.excludedBalances ? [[id, plan.excludedBalances]] : []),
);

export function getOnChainSupplyExclusionConfig(stablecoinId: string): OnChainSupplyExclusionConfig | undefined {
  return CURATED_ONCHAIN_SUPPLY_EXCLUSIONS[stablecoinId];
}

/** Equal to `effectiveAt` of Mint/Burn 6.55 and 6.56. Importing the changelog registry would load every methodology's history into the cron lanes. */
const APXUSD_FLOW_RULE_AT = RELEASE_2026_12_24_CHANGED_AT;
const ISSUER_FLOW_RULE_AT = RELEASE_2026_12_25_SECOND_CHANGED_AT;

/**
 * Wallets on one chain whose own mints and burns are not Mint/Burn flows: stock left out of supply, and `flowOnlyHolders`.
 * A reviewed plan's wallets count only for events from the version that added them, so a repeated scan leaves stored hours as they are.
 */
export function getFlowExcludedHolders(stablecoinId: string, chainId: string, eventAt: number): readonly string[] {
  const exclusion = CURATED_ONCHAIN_SUPPLY_EXCLUSIONS[stablecoinId];
  if (exclusion?.chain === chainId) return exclusion.holderAddresses;
  if (eventAt < (stablecoinId === "apxusd-apyx" ? APXUSD_FLOW_RULE_AT : ISSUER_FLOW_RULE_AT)) return [];
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[stablecoinId]?.aggregateContracts?.flatMap((leg) =>
    leg.chain === chainId ? [...leg.excludedHolders ?? [], ...leg.flowOnlyHolders ?? []] : []) ?? [];
}

export function computeExcludedBalanceAdjustedSupplyRaw(
  totalSupplyRaw: bigint,
  excludedBalancesRaw: readonly bigint[],
): bigint | null {
  if (totalSupplyRaw <= 0n) return null;

  let excludedRaw = 0n;
  for (const balanceRaw of excludedBalancesRaw) {
    if (balanceRaw < 0n) return null;
    excludedRaw += balanceRaw;
  }

  const adjustedRaw = totalSupplyRaw - excludedRaw;
  return adjustedRaw > 0n ? adjustedRaw : null;
}
