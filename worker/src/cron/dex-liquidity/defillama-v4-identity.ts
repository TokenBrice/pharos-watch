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
  | { ok: true; row: Record<string, unknown> | null }
  | { ok: false };

/** Validate a single-pool `poolsEnriched?pool=<uuid>` envelope. Distinguishes clean absence (`data: []`) from malformed/mismatched replies. */
export function parseDefiLlamaEnrichedPoolPayload(
  payload: unknown,
  expectedUuid: string,
): DefiLlamaEnrichedPoolParseResult {
  if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length > 1) {
    return { ok: false };
  }
  if (payload.data.length === 0) return { ok: true, row: null };
  const row = payload.data[0];
  if (!isRecord(row) || row.pool !== expectedUuid) return { ok: false };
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

/** The contract, account or pool key inside `pool_old`; null when it names none unambiguously. */
function physicalPoolId(project: string, chain: string, poolOld: string): string | null {
  if (project === "uniswap-v4") {
    const match = /^(0x[0-9a-f]{64})-([a-z0-9]+)-uniswap-v4$/i.exec(poolOld);
    return match && canonicalExitRouteChain(match[2]!) === chain ? match[1]!.toLowerCase() : null;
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

function tokenSet(chain: string, value: unknown): string | null {
  return Array.isArray(value) && value.length > 0 && value.every((token) => typeof token === "string")
    ? value.map((token) => canonicalExitRouteScopedId(chain, token)).sort().join("|")
    : null;
}

/**
 * Replace the opaque provider UUID of one project's rows with the physical pool
 * id. Enriches identity only: the list endpoint remains the authority for all
 * pool measurements. A row keeps its UUID unless provider id, chain and token
 * set agree and no other provider row names the same pool.
 */
export function attachDefiLlamaPoolIdentities(pools: LlamaPool[], project: string, payload: unknown): number {
  if (!payload || typeof payload !== "object" || !("data" in payload)) return 0;
  const rows = payload.data;
  if (!Array.isArray(rows) || rows.length > DEFILLAMA_POOL_IDENTITIES_MAX_ROWS) return 0;
  const byUuid = new Map<string, { poolId: string; tokens: string; chain: string } | null>();
  const claimants = new Map<string, Set<string>>();
  for (const row of rows as unknown[]) {
    if (!isRecord(row) || typeof row.pool !== "string") continue;
    const chain = typeof row.chain === "string" ? canonicalExitRouteChain(row.chain) : "";
    const tokens = tokenSet(chain, row.underlyingTokens);
    const poolId = row.project === project && chain && typeof row.pool_old === "string"
      ? physicalPoolId(project, chain, row.pool_old.trim())
      : null;
    if (poolId) {
      const key = `${chain}:${poolId}`;
      const ids = claimants.get(key) ?? new Set<string>();
      ids.add(row.pool);
      claimants.set(key, ids);
    }
    byUuid.set(row.pool, !byUuid.has(row.pool) && poolId && tokens ? { poolId, tokens, chain } : null);
  }
  for (const ids of claimants.values()) {
    if (ids.size > 1) for (const id of ids) byUuid.set(id, null);
  }
  let attached = 0;
  for (const pool of pools) {
    if (pool.project !== project) continue;
    const identity = byUuid.get(pool.pool);
    if (!identity || identity.chain !== canonicalExitRouteChain(pool.chain) || identity.tokens !== tokenSet(identity.chain, pool.underlyingTokens)) continue;
    pool.pool = identity.poolId;
    attached++;
  }
  return attached;
}
