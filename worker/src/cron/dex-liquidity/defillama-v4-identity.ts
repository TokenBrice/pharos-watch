import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteChain, canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { suiObjectId } from "../../lib/dex-liquidity-pool-identity/sui-identity";
import type { LlamaPool } from "./types";

/** Single-pool `poolsEnriched?pool=<uuid>` responses measure ~1 KiB; 64 KiB leaves wide headroom while bounding isolate memory. */
export const DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFILLAMA_POOL_IDENTITIES_TIMEOUT_MS = 10_000;
const DEFILLAMA_POOL_IDENTITIES_MAX_ROWS = 8_000;

export function defiLlamaPoolEnrichedUrl(poolUuid: string): string {
  return `https://yields.llama.fi/poolsEnriched?pool=${encodeURIComponent(poolUuid)}`;
}

/** Projects/chains whose DeFiLlama rows intentionally keep their provider UUID (e.g. farm-staked subset rows). */
export function isDefiLlamaPoolIdentityExcluded(project: string, chain: string): boolean {
  return project === "pancakeswap-amm" && canonicalExitRouteChain(chain) === "bsc";
}

type DefiLlamaEnrichedPoolParseResult =
  | { ok: true; row: StructurallyCompleteDefiLlamaEnrichedRow }
  | { ok: false };

export interface StructurallyCompleteDefiLlamaEnrichedRow extends Record<string, unknown> {
  pool: string;
  project: string;
  chain: string;
  pool_old: string;
  underlyingTokens: string[];
}

/** True when a `poolsEnriched` row carries non-empty identity fields rather than a partial/truncated stub. */
export function isStructurallyCompleteDefiLlamaEnrichedRow(
  row: unknown,
): row is StructurallyCompleteDefiLlamaEnrichedRow {
  return (
    isRecord(row) &&
    typeof row.pool === "string" &&
    row.pool.trim().length > 0 &&
    typeof row.project === "string" &&
    row.project.trim().length > 0 &&
    typeof row.chain === "string" &&
    row.chain.trim().length > 0 &&
    typeof row.pool_old === "string" &&
    row.pool_old.trim().length > 0 &&
    Array.isArray(row.underlyingTokens) &&
    row.underlyingTokens.length > 0 &&
    row.underlyingTokens.every((token) => typeof token === "string" && token.trim().length > 0)
  );
}

/** Validate a single-pool `poolsEnriched?pool=<uuid>` envelope. Empty `data: []` or incomplete rows are failed reads. */
export function parseDefiLlamaEnrichedPoolPayload(
  payload: unknown,
  expectedUuid: string,
): DefiLlamaEnrichedPoolParseResult {
  if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length !== 1) {
    return { ok: false };
  }
  const row: unknown = payload.data[0];
  if (!isStructurallyCompleteDefiLlamaEnrichedRow(row) || row.pool !== expectedUuid) return { ok: false };
  return { ok: true, row };
}

/** `0:<account hash>` to the bounceable friendly form every other source publishes. */
function tonFriendlyAddress(accountHash: string): string {
  const bytes = [0x11, 0, ...accountHash.match(/../g)!.map((byte) => parseInt(byte, 16))];
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return btoa(String.fromCharCode(...bytes, crc >> 8, crc & 0xff)).replaceAll("+", "-").replaceAll("/", "_");
}

const FLUID_NATIVE_TOKEN = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const LLAMA_NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";

/** The contract, account or pool key inside `pool_old`; null when it names none unambiguously. */
function physicalPoolId(project: string, chain: string, poolOld: string): string | null {
  if (project === "uniswap-v4") {
    const match = /^(0x[0-9a-f]{64})-([a-z0-9]+)-uniswap-v4$/i.exec(poolOld);
    return match && canonicalExitRouteChain(match[2]!) === chain ? match[1]!.toLowerCase() : null;
  }
  if (project === "fluid-dex") {
    const match = /^([a-z0-9_-]+)-(0x[0-9a-f]{40})$/i.exec(poolOld);
    if (!match || canonicalExitRouteChain(match[1]!) !== chain) return null;
    return canonicalEvmAddress(match[2]!, { allowZero: false });
  }
  // BNB Chain rows of this project hold only the farm-staked share of the pool.
  if (project === "pancakeswap-amm" && chain === "bsc") return null;
  if (chain === "solana") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(poolOld) ? poolOld : null;
  if (chain === "sui") return /^0x[0-9a-f]{64}$/i.test(poolOld) ? suiObjectId(poolOld) : null;
  if (chain === "ton") {
    const raw = /^0:([0-9a-f]{64})-ton$/i.exec(poolOld);
    return raw ? tonFriendlyAddress(raw[1]!).toLowerCase() : /^([\w-]{48})-ton$/.exec(poolOld)?.[1] ?? null;
  }
  if (project === "rhea-dex") {
    const match = /^rhea-dex-v2\.ref-finance\.near-(\d+)-near$/.exec(poolOld);
    return match ? `refv1-${match[1]}` : null;
  }
  if (project === "ekubo") {
    // Leading zeros are dropped upstream: Ethereum core address, then pool key hash.
    const match = /^ekubo-0x1-0x([0-9a-f]{1,40})-0x([0-9a-f]{1,64})$/i.exec(poolOld);
    return match ? `0x${match[1]!.padStart(40, "0")}-0x${match[2]!.padStart(64, "0")}`.toLowerCase() : null;
  }
  // A Balancer V2 pool id starts with the pool's own contract address.
  if (project === "balancer-v2" && /^0x[0-9a-f]{64}$/i.test(poolOld)) return poolOld.slice(0, 42).toLowerCase();
  const hexIds = poolOld.match(/0x[0-9a-f]+/gi) ?? [];
  return hexIds.length === 1 ? canonicalEvmAddress(hexIds[0]) : null;
}

export function poolIdentityTokenSet(project: string, chain: string, value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0 || !value.every((token) => typeof token === "string")) {
    return null;
  }
  if (project === "fluid-dex") {
    if (value.length !== 2) return null;
    const [a, b] = value.map((token) => {
      const address = canonicalEvmAddress(token);
      return address === FLUID_NATIVE_TOKEN ? LLAMA_NATIVE_TOKEN : address;
    });
    return a && b && a !== b ? [a, b].sort().join("|") : null;
  }
  return value.map((token) => canonicalExitRouteScopedId(chain, token)).sort().join("|");
}

export interface NonCurveCachedIdentity {
  id: string | null;
  project: string;
  chain: string;
  tokens: string;
  updatedAt: number;
}

interface NonCurveIdentityAttachmentOptions {
  eligibleUuids?: ReadonlySet<string>;
  cachedByUuid?: ReadonlyMap<string, NonCurveCachedIdentity & { id: string }>;
  nowMs?: number;
  out?: {
    freshValidByUuid: Map<string, NonCurveCachedIdentity & { id: string }>;
    cleanNonMatchByUuid: Map<string, NonCurveCachedIdentity>;
    evictedUuids: Set<string>;
    collisions?: Set<string>;
  };
}

interface ResolvedDefiLlamaPoolIdentity {
  poolId: string;
  tokens: string;
  chain: string;
}

function resolveDefiLlamaPoolIdentityRow(
  row: unknown,
  project: string,
): { uuid: string; identity: ResolvedDefiLlamaPoolIdentity | null; claimedKey: string | null } | null {
  if (!isStructurallyCompleteDefiLlamaEnrichedRow(row)) return null;
  const chain = canonicalExitRouteChain(row.chain.trim());
  const tokens = chain ? poolIdentityTokenSet(project, chain, row.underlyingTokens) : null;
  const poolId = row.project === project && chain
    ? physicalPoolId(project, chain, row.pool_old.trim())
    : null;
  const poolTokenAddressOk =
    project !== "fluid-dex" ||
    row.poolTokenAddress === undefined ||
    row.poolTokenAddress === null ||
    (poolId !== null && canonicalEvmAddress(row.poolTokenAddress, { allowZero: false }) === poolId);
  const claimedKey = poolId ? `${chain}:${poolId}` : null;
  return {
    uuid: row.pool,
    claimedKey,
    identity: poolId && tokens && poolTokenAddressOk ? { poolId, tokens, chain } : null,
  };
}

/**
 * Replace the opaque provider UUID of one project's rows with the physical pool
 * id. Enriches identity only: the list endpoint remains the authority for all
 * pool measurements. Combines fresh rows with validated cached fallbacks before
 * running one unified per-project physical-id injectivity pass.
 */
export function attachDefiLlamaPoolIdentities(
  pools: LlamaPool[],
  project: string,
  payload: unknown,
  options?: NonCurveIdentityAttachmentOptions,
): number {
  if (!payload || typeof payload !== "object" || !("data" in payload)) return 0;
  const rows = payload.data;
  if (!Array.isArray(rows) || rows.length > DEFILLAMA_POOL_IDENTITIES_MAX_ROWS) return 0;

  const eligibleUuids = options?.eligibleUuids;
  const cachedByUuid = options?.cachedByUuid;
  const nowMs = options?.nowMs ?? Date.now();
  const freshValidByUuid = options?.out?.freshValidByUuid;
  const cleanNonMatchByUuid = options?.out?.cleanNonMatchByUuid;
  const evictedUuids = options?.out?.evictedUuids;

  const freshByUuid = new Map<string, ResolvedDefiLlamaPoolIdentity | null>();
  const claimants = new Map<string, Set<string>>();
  for (const row of rows as unknown[]) {
    const resolved = resolveDefiLlamaPoolIdentityRow(row, project);
    if (!resolved) continue;
    if (resolved.claimedKey) {
      const ids = claimants.get(resolved.claimedKey) ?? new Set<string>();
      ids.add(resolved.uuid);
      claimants.set(resolved.claimedKey, ids);
    }
    freshByUuid.set(resolved.uuid, !freshByUuid.has(resolved.uuid) && resolved.identity ? resolved.identity : null);
  }

  const candidates = new Map<string, ResolvedDefiLlamaPoolIdentity | null>();
  for (const [uuid, identity] of freshByUuid) {
    candidates.set(uuid, identity);
    if (identity === null) evictedUuids?.add(uuid);
  }

  if (cachedByUuid && cachedByUuid.size > 0) {
    for (const pool of pools) {
      if (pool.project !== project) continue;
      if (isDefiLlamaPoolIdentityExcluded(pool.project, pool.chain)) continue;
      if (eligibleUuids && !eligibleUuids.has(pool.pool)) continue;
      if (candidates.has(pool.pool)) continue;
      const chain = canonicalExitRouteChain(pool.chain);
      const tokens = poolIdentityTokenSet(project, chain, pool.underlyingTokens);
      if (!tokens) continue;
      const cached = cachedByUuid.get(pool.pool);
      if (!cached || cached.project !== project || cached.chain !== chain || cached.tokens !== tokens) continue;
      candidates.set(pool.pool, { poolId: cached.id, chain: cached.chain, tokens: cached.tokens });
      const key = `${cached.chain}:${cached.id}`;
      const ids = claimants.get(key) ?? new Set<string>();
      ids.add(pool.pool);
      claimants.set(key, ids);
    }
  }

  const collidingUuids = new Set<string>();
  for (const ids of claimants.values()) {
    if (ids.size > 1) {
      for (const id of ids) {
        options?.out?.collisions?.add(id);
        collidingUuids.add(id);
        candidates.set(id, null);
        if (freshByUuid.has(id)) freshByUuid.set(id, null);
        evictedUuids?.add(id);
      }
    }
  }

  let attached = 0;
  const attachedFreshUuids = new Set<string>();
  const poolMetaByUuid = new Map<string, { chain: string; tokens: string }>();
  for (const pool of pools) {
    if (pool.project !== project) continue;
    if (isDefiLlamaPoolIdentityExcluded(pool.project, pool.chain)) continue;
    if (eligibleUuids && !eligibleUuids.has(pool.pool)) continue;
    const uuid = pool.pool;
    const chain = canonicalExitRouteChain(pool.chain);
    const tokens = poolIdentityTokenSet(project, chain, pool.underlyingTokens);
    if (tokens && !poolMetaByUuid.has(uuid)) {
      poolMetaByUuid.set(uuid, { chain, tokens });
    }
    const identity = candidates.get(uuid);
    if (!identity || identity.chain !== chain || identity.tokens !== tokens) continue;
    pool.pool = identity.poolId;
    attached++;
    if (freshByUuid.has(uuid)) attachedFreshUuids.add(uuid);
  }

  for (const [uuid, identity] of freshByUuid) {
    if (identity != null && candidates.get(uuid) != null && attachedFreshUuids.has(uuid)) {
      freshValidByUuid?.set(uuid, {
        id: identity.poolId,
        project,
        chain: identity.chain,
        tokens: identity.tokens,
        updatedAt: nowMs,
      });
    } else if (!collidingUuids.has(uuid)) {
      evictedUuids?.add(uuid);
      const meta = poolMetaByUuid.get(uuid);
      if (meta && cleanNonMatchByUuid) {
        cleanNonMatchByUuid.set(uuid, {
          id: null,
          project,
          chain: meta.chain,
          tokens: meta.tokens,
          updatedAt: nowMs,
        });
      }
    }
  }

  return attached;
}
