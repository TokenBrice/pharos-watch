import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { CHAIN_META, normalizeChainId } from "@shared/types/chain-identity";

// ADR-2: the family registry moved into worker/src/lib; cron callers keep this path.
export * from "../../lib/yield-config/family-registry";

/** Provider identifiers (including Move types and bank denoms) can be case sensitive. */
export function canonicalSupplementalAddress(chain: string, address: string): string {
  const trimmed = address.trim();
  return CHAIN_META[normalizeChainId(chain) ?? ""]?.type === "evm"
    ? canonicalEvmAddress(trimmed) ?? trimmed
    : trimmed;
}

// Reviewed non-USD V2 selectors bound the incremental requests in the existing
// Morpho budget. Directory membership and tracked deposit identity are rechecked.
export const MORPHO_V2_VAULTS: ReadonlyMap<string, string> = new Map([
  ["8453:0x08cc279532f159bdb450ebc0baf6562f585ded58", "mxnb-juno"],
  ["1:0x7873f890a3eec30909bdb2cf65c4fa70db905aac", "wbrl-ripio"],
  ["42161:0x7bfde3a7bd346da92521d384563f89bb45de1f60", "eure-monerium"],
  ["8453:0xbeef00a299ae1784fb7740d2d469f60a1e015fe9", "xsgd-straitsx"],
  ["1:0xbeeffabcd0db09589dd21854aa760c52ab4bf04f", "tgbp-tokenised"],
]);
