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

export interface CurveNegativeCachedIdentity {
  poolAddress: null;
  chain: string;
  tokens: string;
  updatedAt: number;
}

export type CurveCacheEntry = CurveCachedIdentity | CurveNegativeCachedIdentity;

interface CurveIdentityAttachmentOptions {
  cachedByUuid?: Readonly<Record<string, CurveCachedIdentity>>;
  nowMs?: number;
  out?: {
    freshValidByUuid: Map<string, CurveCachedIdentity>;
    cleanNonMatchByUuid?: Map<string, CurveNegativeCachedIdentity>;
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
  const cachedByUuid = options?.cachedByUuid ?? {};
  const nowMs = options?.nowMs ?? Date.now();
  const freshValidByUuid = options?.out?.freshValidByUuid;
  const cleanNonMatchByUuid = options?.out?.cleanNonMatchByUuid;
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

  const collidingUuids = new Set<string>();
  for (const claimants of uuidsByPhysicalKey.values()) {
    if (claimants.size > 1) {
      for (const uuid of claimants) {
        collidingUuids.add(uuid);
        candidates.set(uuid, null);
        if (freshByUuid.has(uuid)) freshByUuid.set(uuid, null);
        evictedUuids?.add(uuid);
      }
    }
  }

  let attached = 0;
  const attachedFreshUuids = new Set<string>();
  const poolMetaByUuid = new Map<string, { chain: string; tokens: string }>();
  for (const pool of pools) {
    if (pool.project !== "curve-dex") continue;
    const uuid = pool.pool;
    const chain = canonicalExitRouteChain(pool.chain);
    const tokens = curveTokenSet(pool.underlyingTokens);
    if (tokens && !poolMetaByUuid.has(uuid)) {
      poolMetaByUuid.set(uuid, { chain, tokens });
    }
    const identity = candidates.get(uuid);
    if (!identity || identity.chain !== chain || identity.tokens !== tokens) {
      continue;
    }
    pool.pool = identity.poolAddress;
    attached++;
    if (freshByUuid.has(uuid)) attachedFreshUuids.add(uuid);
  }

  for (const [uuid, entry] of freshByUuid) {
    if (entry != null && candidates.get(uuid) != null && attachedFreshUuids.has(uuid)) {
      freshValidByUuid?.set(uuid, entry);
    } else if (!collidingUuids.has(uuid)) {
      evictedUuids?.add(uuid);
      const meta = poolMetaByUuid.get(uuid);
      if (meta && cleanNonMatchByUuid) {
        cleanNonMatchByUuid.set(uuid, { poolAddress: null, chain: meta.chain, tokens: meta.tokens, updatedAt: nowMs });
      }
    }
  }

  return attached;
}
