import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { UNISWAP_V4_DEPLOYMENT } from "@shared/lib/measured-execution-deployment-policies";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { PriceCheck } from "@shared/types/price";

type ExecutionCheck = Extract<PriceCheck, { kind: "dex-execution" }>;
export const EXECUTION_SOURCES: ReadonlyMap<string, ExecutionCheck["source"]> = new Map([
  ["uniswap-v3-quoter-v2", "uniswap-v3-dex"],
  [UNISWAP_V4_DEPLOYMENT.adapterProfileId, "uniswap-v4-dex"],
  ["pancakeswap-v3-quoter-v2", "pancakeswap-dex"],
  ["aerodrome-slipstream-quoter-v2", "aerodrome-dex"],
  ["aero-slipstream-metaquoter", "aero-dex"],
]);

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
