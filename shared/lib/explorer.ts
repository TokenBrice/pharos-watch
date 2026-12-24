import { CHAIN_META } from "../types/chain-identity";
import type { ContractDeployment } from "../types/stablecoin-meta-primitives";

/**
 * Entity type for block-explorer URL construction.
 *
 * Note: `'contract'` is only a distinct path segment on tron, starknet, and iota.
 * On canton, transactions route to `/transactions/`, `::` PartyIds route to `/party/`,
 * and contract IDs route to `/contracts/`. On EVM and Solana chains `'contract'` falls
 * through to the same `/address/` (or `/account/`) URL as `'address'` — this is an
 * intentional graceful fallback, not a defect.
 */
export type ExplorerEntityType = "tx" | "address" | "contract";

interface ExplorerUrlInput {
  chainKey?: string;
  explorerUrl?: string;
  chainType?: "evm" | "tron" | "other";
  deploymentKind?: ContractDeployment["kind"];
  entityType: ExplorerEntityType;
  value: string;
}

function normalizeTronAddress(value: string): string {
  return value.startsWith("0x") ? `41${value.slice(2)}` : value;
}

export function buildExplorerUrl(input: ExplorerUrlInput): string | null {
  // A bank denom is not a contract address on the chain's EVM explorer.
  if (input.deploymentKind === "native-denom") return null;
  const meta = input.chainKey ? CHAIN_META[input.chainKey] : undefined;
  const explorerUrl = input.explorerUrl ?? meta?.explorerUrl;
  const chainType = input.chainType ?? meta?.type;
  if (!explorerUrl || !chainType) return null;

  if (input.chainKey === "canton") {
    const encoded = encodeURIComponent(input.value);
    if (input.entityType === "tx") return `${explorerUrl}/transactions/${encoded}`;
    const segment = input.value.includes("::") ? "party" : "contracts";
    return `${explorerUrl}/${segment}/${encoded}`;
  }

  if (input.entityType === "tx") {
    return chainType === "tron"
      ? `${explorerUrl}/#/transaction/${input.value}`
      : `${explorerUrl}/tx/${input.value}`;
  }

  if (chainType === "tron") {
    const normalized = normalizeTronAddress(input.value);
    return input.entityType === "contract"
      ? `${explorerUrl}/#/contract/${normalized}`
      : `${explorerUrl}/#/address/${normalized}`;
  }

  if (input.chainKey === "solana" || input.chainKey === "aptos" || input.chainKey === "xpr") {
    return `${explorerUrl}/account/${input.value}`;
  }

  if (input.chainKey === "starknet" && input.entityType === "contract") {
    return `${explorerUrl}/contract/${input.value}`;
  }

  if (input.chainKey === "iota" && input.entityType === "contract") {
    return `${explorerUrl}/mainnet/coin/${input.value}`;
  }

  return `${explorerUrl}/address/${input.value}`;
}
