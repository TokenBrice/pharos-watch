import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { DEX_EXECUTION_CHECK_SOURCES } from "./dex-measured-venue-profiles";

export const EXECUTION_SOURCES = DEX_EXECUTION_CHECK_SOURCES;

export function matchesExecutionToken(
  id: string, chain: string,
  token: Pick<DexMeasuredExecutionTarget["tokenIn"], "address" | "decimals" | "trackedAssetId">,
): boolean {
  const meta = WORKER_ACTIVE_META_BY_ID.get(id);
  if (!meta || token.trackedAssetId !== id || !canonicalEvmAddress(token.address, { allowZero: false })) return false;
  return [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])].some((contract) =>
    contract.chain === chain && canonicalEvmAddress(contract.address) === token.address &&
    contract.decimals === token.decimals);
}
