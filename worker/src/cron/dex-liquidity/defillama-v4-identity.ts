import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import type { LlamaPool } from "./types";

export const DEFILLAMA_V4_IDENTITIES_URL =
  "https://yields.llama.fi/poolsPro?project=uniswap-v4";

function tokenSet(value: unknown): string | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const tokens = value.map((token) => canonicalEvmAddress(token));
  if (tokens.some((token) => token === null)) return null;
  tokens.sort();
  return tokens[0] !== tokens[1] ? tokens.join(":") : null;
}

/** Enrich identity only: the list endpoint remains the authority for all pool measurements. */
export function attachDefiLlamaV4PoolIdentities(pools: LlamaPool[], payload: unknown): number {
  if (!payload || typeof payload !== "object" || !("data" in payload)) return 0;
  const rows = payload.data;
  if (!Array.isArray(rows) || rows.length > 2_000) return 0;
  const byUuid = new Map<string, { poolId: string; tokens: string; chain: string } | null>();
  const claimants = new Map<string, Set<string>>();
  for (const row of rows as unknown[]) {
    if (!isRecord(row) || typeof row.pool !== "string") continue;
    const tokens = tokenSet(row.underlyingTokens);
    const match = typeof row.pool_old === "string"
      ? /^(0x[0-9a-f]{64})-(ethereum|bsc|base|arbitrum|polygon|unichain|tempo)-uniswap-v4$/i.exec(row.pool_old)
      : null;
    if (match && row.project === "uniswap-v4" && typeof row.chain === "string" && row.chain.toLowerCase() === match[2]!.toLowerCase()) {
      const key = match[0].toLowerCase();
      const ids = claimants.get(key) ?? new Set<string>();
      ids.add(row.pool);
      claimants.set(key, ids);
    }
    if (byUuid.has(row.pool)) {
      byUuid.set(row.pool, null);
      continue;
    }
    byUuid.set(row.pool,
      row.project === "uniswap-v4" && typeof row.chain === "string" && match &&
        row.chain.toLowerCase() === match[2]!.toLowerCase() && tokens
        ? { poolId: match[1]!.toLowerCase(), tokens, chain: row.chain.toLowerCase() }
        : null,
    );
  }
  for (const ids of claimants.values()) {
    if (ids.size > 1) for (const id of ids) byUuid.set(id, null);
  }
  let attached = 0;
  for (const pool of pools) {
    if (pool.project !== "uniswap-v4") continue;
    const identity = byUuid.get(pool.pool);
    if (!identity || identity.chain !== pool.chain.toLowerCase() || identity.tokens !== tokenSet(pool.underlyingTokens)) continue;
    pool.pool = identity.poolId;
    attached++;
  }
  return attached;
}
