import { normalizeChainId } from "@shared/types/chain-identity";
import {
  canonicalExitRouteAssetKey,
  canonicalExitRouteChain,
} from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { normalizeDexSymbol } from "./dex-cron-constants";

export interface TrackedContractSubject {
  id: string;
  symbol: string;
  contracts?: readonly ContractDeployment[];
  tradedContracts?: readonly ContractDeployment[];
}

export interface TrackedContractEntryMeta {
  stablecoinId: string;
  symbol: string;
  decimals: number | null;
  source: "contract" | "tradedContract";
}

export interface TrackedContractIndex {
  symbolToIds: Map<string, string[]>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  chainAddressToId: Map<string, string>;
  contractMetaByChainAddress: Map<string, TrackedContractEntryMeta>;
  collidingSymbols: Set<string>;
}

export function getTrackedContracts(
  meta: Pick<TrackedContractSubject, "contracts" | "tradedContracts">,
): ContractDeployment[] {
  const result: ContractDeployment[] = [];
  const seen = new Set<string>();
  for (const contract of [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])]) {
    const key = canonicalExitRouteAssetKey(contract.chain, contract.address);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(contract);
  }
  return result;
}

/**
 * Build symbol + chain-address lookup maps over tracked stablecoins while
 * preserving the distinct collision precedence of DEX (`contracts-first`) vs
 * Yield (`last-write` over deduped tracked contracts).
 */
export function buildTrackedContractIndex(
  stablecoins: readonly TrackedContractSubject[],
  options: {
    chainNormalizer: "exit-route" | "chain-id";
    collisionPrecedence: "contracts-first" | "last-write";
    omitEmptyAddresses?: boolean;
    dedupeSymbolIds?: boolean;
  },
): TrackedContractIndex {
  const symbolToIds = new Map<string, string[]>();
  const symbolToChainScopedIds = new Map<string, Map<string, string[]>>();
  const chainAddressToId = new Map<string, string>();
  const contractMetaByChainAddress = new Map<string, TrackedContractEntryMeta>();
  const collidingSymbols = new Set<string>();

  for (const meta of stablecoins) {
    const symbolKey = normalizeDexSymbol(meta.symbol);
    if (symbolKey || options.chainNormalizer === "exit-route") {
      const existing = symbolToIds.get(symbolKey) ?? [];
      if (!options.dedupeSymbolIds || !existing.includes(meta.id)) {
        existing.push(meta.id);
      }
      symbolToIds.set(symbolKey, existing);
      if (existing.length > 1) collidingSymbols.add(symbolKey);
    }

    const trackedContracts = getTrackedContracts(meta);
    for (const contract of trackedContracts) {
      const chain =
        options.chainNormalizer === "chain-id"
          ? normalizeChainId(contract.chain)
          : canonicalExitRouteChain(contract.chain);
      if (!chain || (options.omitEmptyAddresses && !contract.address?.trim())) continue;

      const scopedByChain = symbolToChainScopedIds.get(symbolKey) ?? new Map<string, string[]>();
      const scopedIds = scopedByChain.get(chain) ?? [];
      if (!scopedIds.includes(meta.id)) {
        scopedIds.push(meta.id);
      }
      scopedByChain.set(chain, scopedIds);
      symbolToChainScopedIds.set(symbolKey, scopedByChain);

      if (options.collisionPrecedence === "last-write") {
        const key = canonicalExitRouteAssetKey(chain, contract.address);
        chainAddressToId.set(key, meta.id);
      }
    }

    if (options.collisionPrecedence === "contracts-first") {
      for (const contract of meta.contracts ?? []) {
        const key = canonicalExitRouteAssetKey(contract.chain, contract.address);
        chainAddressToId.set(key, meta.id);
        contractMetaByChainAddress.set(key, {
          stablecoinId: meta.id,
          symbol: meta.symbol,
          decimals:
            typeof contract.decimals === "number" && Number.isFinite(contract.decimals) ? contract.decimals : null,
          source: "contract",
        });
      }
      for (const contract of meta.tradedContracts ?? []) {
        const key = canonicalExitRouteAssetKey(contract.chain, contract.address);
        if (!chainAddressToId.has(key)) chainAddressToId.set(key, meta.id);
        if (!contractMetaByChainAddress.has(key)) {
          contractMetaByChainAddress.set(key, {
            stablecoinId: meta.id,
            symbol: meta.symbol,
            decimals:
              typeof contract.decimals === "number" && Number.isFinite(contract.decimals) ? contract.decimals : null,
            source: "tradedContract",
          });
        }
      }
    }
  }

  return {
    symbolToIds,
    symbolToChainScopedIds,
    chainAddressToId,
    contractMetaByChainAddress,
    collidingSymbols,
  };
}
