import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import { CURVE_API_CHAIN_PATHS } from "./constants";
import type { LlamaPool } from "./types";

export const DEFILLAMA_CURVE_IDENTITIES_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFILLAMA_CURVE_IDENTITIES_TIMEOUT_MS = 10_000;
const DEFILLAMA_CURVE_IDENTITIES_MAX_ROWS = 2_000;

export interface CurveCachedIdentity {
  poolAddress: string;
  chain: string;
  tokens: string;
}

interface CurveIdentityAttachmentOptions {
  cleanEmptyUuids?: ReadonlySet<string>;
  cachedByUuid?: Readonly<Record<string, CurveCachedIdentity>>;
  out?: {
    freshValidByUuid: Map<string, CurveCachedIdentity>;
    evictedUuids: Set<string>;
  };
}

export function curveTokenSet(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > 8) return null;
  const tokens = value.map((token) => canonicalEvmAddress(token));
  if (tokens.some((token) => token === null)) return null;
  const normalized = tokens as string[];
  normalized.sort();
  return new Set(normalized).size === normalized.length ? normalized.join(":") : null;
}

/**
 * Enrich Curve pool identity from `poolsEnriched` rows (optionally combined
 * with verified cached identities under unified cross-UUID physical-address
 * injectivity). The Yields list endpoint remains the authority for all pool
 * measurements.
 */
export function attachDefiLlamaCurvePoolIdentities(
  pools: LlamaPool[],
  payload: unknown,
  options?: CurveIdentityAttachmentOptions,
): number {
  const cleanEmptyUuids = options?.cleanEmptyUuids ?? new Set<string>();
  const cachedByUuid = options?.cachedByUuid ?? {};
  const freshValidByUuid = options?.out?.freshValidByUuid;
  const evictedUuids = options?.out?.evictedUuids;
  if (!payload || typeof payload !== "object" || !("data" in payload)) return 0;
  const fetchedRows = payload.data;
  if (!Array.isArray(fetchedRows) || fetchedRows.length > DEFILLAMA_CURVE_IDENTITIES_MAX_ROWS) {
    return 0;
  }

  const freshByUuid = new Map<string, CurveCachedIdentity | null>();
  const uuidsByPhysicalKey = new Map<string, Set<string>>();

  for (const row of fetchedRows) {
    if (!isRecord(row) || typeof row.pool !== "string" || row.pool.trim().length === 0) {
      continue;
    }
    const uuid = row.pool;
    const rawChain = typeof row.chain === "string" ? row.chain.trim() : "";
    const canonicalChain = rawChain.length > 0 ? canonicalExitRouteChain(rawChain) : "";
    const match = typeof row.pool_old === "string"
      ? /^(0x[0-9a-f]{40})-([a-z0-9_-]+)$/i.exec(row.pool_old)
      : null;
    const expectedSuffix = canonicalChain.length > 0
      ? (CURVE_API_CHAIN_PATHS[canonicalChain] ?? canonicalChain)
      : "";
    const poolAddress = match ? match[1]!.toLowerCase() : null;
    const chainSuffixMatches =
      canonicalChain.length > 0 && match != null && match[2]!.toLowerCase() === expectedSuffix;

    if (row.project === "curve-dex" && poolAddress != null && chainSuffixMatches) {
      const physicalKey = `${canonicalChain}:${poolAddress}`;
      const claimants = uuidsByPhysicalKey.get(physicalKey) ?? new Set<string>();
      claimants.add(uuid);
      uuidsByPhysicalKey.set(physicalKey, claimants);
    }

    if (freshByUuid.has(uuid)) {
      freshByUuid.set(uuid, null);
      continue;
    }

    const poolTokenAddressOk =
      typeof row.poolTokenAddress !== "string" ||
      row.poolTokenAddress.trim().length === 0 ||
      canonicalEvmAddress(row.poolTokenAddress) === poolAddress;
    const tokens = curveTokenSet(row.underlyingTokens);

    freshByUuid.set(
      uuid,
      row.project === "curve-dex" &&
        poolAddress != null &&
        chainSuffixMatches &&
        poolTokenAddressOk &&
        tokens != null
        ? { poolAddress, tokens, chain: canonicalChain }
        : null,
    );
  }

  const candidates = new Map<string, CurveCachedIdentity | null>();
  for (const [uuid, entry] of freshByUuid) {
    candidates.set(uuid, entry);
    if (entry === null) evictedUuids?.add(uuid);
  }
  for (const uuid of cleanEmptyUuids) {
    candidates.set(uuid, null);
    evictedUuids?.add(uuid);
  }

  for (const pool of pools) {
    if (pool.project !== "curve-dex" || candidates.has(pool.pool)) continue;
    const chain = canonicalExitRouteChain(pool.chain);
    const tokens = curveTokenSet(pool.underlyingTokens);
    if (!tokens) continue;
    const cached = cachedByUuid[pool.pool];
    if (
      !cached ||
      canonicalEvmAddress(cached.poolAddress) !== cached.poolAddress ||
      cached.chain !== chain ||
      cached.tokens !== tokens
    ) {
      continue;
    }
    candidates.set(pool.pool, cached);
    const physicalKey = `${cached.chain}:${cached.poolAddress}`;
    const claimants = uuidsByPhysicalKey.get(physicalKey) ?? new Set<string>();
    claimants.add(pool.pool);
    uuidsByPhysicalKey.set(physicalKey, claimants);
  }

  for (const claimants of uuidsByPhysicalKey.values()) {
    if (claimants.size > 1) {
      for (const uuid of claimants) {
        candidates.set(uuid, null);
        if (freshByUuid.has(uuid)) freshByUuid.set(uuid, null);
      }
    }
  }

  let attached = 0;
  for (const pool of pools) {
    if (pool.project !== "curve-dex") continue;
    const identity = candidates.get(pool.pool);
    if (
      !identity ||
      identity.chain !== canonicalExitRouteChain(pool.chain) ||
      identity.tokens !== curveTokenSet(pool.underlyingTokens)
    ) {
      continue;
    }
    pool.pool = identity.poolAddress;
    attached++;
  }

  if (freshValidByUuid) {
    for (const [uuid, entry] of freshByUuid) {
      if (entry != null && candidates.get(uuid) != null) {
        freshValidByUuid.set(uuid, entry);
      }
    }
  }

  return attached;
}
