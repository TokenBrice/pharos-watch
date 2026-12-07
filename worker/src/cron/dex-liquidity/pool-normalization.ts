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

/**
 * Fallback DEX ids that belong to a protocol's exhaustive direct-API census but
 * keep their own scoring vocabulary. Beets is Balancer's front end on Sonic,
 * Optimism and Base: the Balancer census reads its pools by address, so a staged
 * Beets row is confirmed or vetoed there even though `normalizeProtocol` keeps
 * "beets-…" as its own protocol label (and its own quality multiplier).
 */
const CENSUS_PROTOCOL_ALIAS_PREFIXES: readonly (readonly [string, string])[] = [["beets", "balancer"]];

/** The protocol whose exhaustive census confirms a staged row's exact pool id. */
export function resolveCensusProtocol(protocol: string): string {
  const id = protocol.toLowerCase();
  const alias = CENSUS_PROTOCOL_ALIAS_PREFIXES.find(([prefix]) => id.startsWith(prefix));
  return alias ? alias[1] : protocol;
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
