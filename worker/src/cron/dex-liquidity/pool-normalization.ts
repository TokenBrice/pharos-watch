import { GT_DEX_QUALITY, QUALITY_MULTIPLIERS } from "../../lib/dex-cron-constants";
import { canonicalExitRouteChain, canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";

/** Resolve quality multiplier for a GeckoTerminal pool based on DEX ID. */
export function getGtDexQuality(dexId: string): number {
  for (const [prefix, quality] of GT_DEX_QUALITY) {
    if (dexId.startsWith(prefix)) return quality;
  }
  return QUALITY_MULTIPLIERS["generic"]!;
}

/** Candidate token-pair metadata for unique joins; never an exact aggregate key. */
export function buildPoolFingerprint(chain: string, protocol: string, tokenAddresses: string[]): string | null {
  if (tokenAddresses.length < 2) return null;
  const canonicalChain = canonicalExitRouteChain(chain);
  const normalized = tokenAddresses
    .map((token) => canonicalExitRouteScopedId(canonicalChain, token))
    .filter(Boolean)
    .sort();
  if (normalized.length < 2) return null;
  return `fp:${canonicalChain}:${normalizeProtocol(protocol)}:${normalized.join(":")}`;
}
