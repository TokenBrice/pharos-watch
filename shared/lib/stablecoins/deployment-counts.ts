import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";

type ContractCarrier = { contracts?: readonly Pick<NonNullable<StablecoinMeta["contracts"]>[number], "chain">[] | null };

/**
 * Unique chains with a curated contract record, in record order. One chain can
 * carry several contracts of the same coin, so contract rows never count chains.
 */
export function listTrackedChains(coin: ContractCarrier): string[] {
  return [...new Set(coin.contracts?.map((contract) => contract.chain) ?? [])];
}

/** "54 chains (55 contracts)"; no record is unrecorded, not a measured zero (ADR-28). */
export function describeTrackedChains(coin: ContractCarrier): string {
  const chains = listTrackedChains(coin).length;
  const contracts = coin.contracts?.length ?? 0;
  if (chains === 0) return "Not recorded";
  const label = `${chains} chain${chains === 1 ? "" : "s"}`;
  return contracts > chains ? `${label} (${contracts} contracts)` : label;
}
