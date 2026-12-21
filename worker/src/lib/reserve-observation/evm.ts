import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import { normalizeEvmAddress } from "../evm-selectors";
export { normalizeEvmAddress };

export function requireEvmAddress(value: string, errorMessage: string): `0x${string}` {
  const address = normalizeEvmAddress(value);
  if (!address) throw new Error(errorMessage);
  return address;
}

/**
 * Resolve the coin's configured contract address on `chainId`. Returns `null`
 * when the coin declares no contract for that chain.
 */
export function resolveCoinContractAddress(
  coin: Pick<ReserveAdapterCoin, "contracts">,
  chainId: string,
): string | null {
  const contract = coin.contracts?.find((entry) => entry.chain === chainId);
  return contract?.address ?? null;
}
