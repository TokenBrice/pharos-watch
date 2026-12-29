import { isFiniteNumber, isRecord } from "@shared/lib/type-guards";
import type { YieldSourceInputMeta } from "@shared/types/yield";
import { logWorkerEventArgs } from "./structured-log";
import { isNullableFiniteNumber, summarizeInvalidRows } from "./yield-cache-readers";
import { DETERMINISTIC_APY_SANITY_MAX } from "./yield-config/policy";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP } from "./yield-config/yield-config-explicit-pools";
import { YIELD_POOL_MAP, YIELD_POOL_RESTRICTED_REWARD_IDS } from "./yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "./yield-config/yield-config-variants";
import { findReviewedYieldSourceExclusion } from "./yield-config/yield-opportunity-exclusions";
import { readDefiLlamaBatchTimestamp } from "./yield-ranking-helpers";

export interface DlPool {
  pool: string;
  chain: string;
  project: string;
  symbol: string;
  poolMeta?: string | null;
  tvlUsd: number;
  apy: number;
  apyBase: number | null;
  apyReward: number | null;
  apyMean30d: number;
  stablecoin: boolean;
  exposure: string;
  underlyingTokens: string[] | null;
}

interface DlStablecoinPoolsCachePayload {
  updatedAt: number;
  source: string;
  poolCount: number;
  data: DlPool[];
}

/**
 * B12 — upper envelope for a single-exposure stablecoin pool's APY. Siblings cap at
 * 100/100/20/500/300; this lane accepted any finite value (a 1e9% row passed
 * `isValidDlPool` and a 1000% pool reached the board). Aligns with the scorer's
 * `PYS_APY_SANITY_MAX` so a row that clears this gate cannot be clamped to a
 * perfect PYS downstream.
 */
const DL_POOL_APY_ENVELOPE_PERCENT = DETERMINISTIC_APY_SANITY_MAX;

// UUIDs are case-insensitive. Other provider keys keep their exact spelling.
function canonicalDlPoolId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : id;
}

export function canonicalDlPoolRow<T extends { pool?: unknown }>(row: T): T {
  if (typeof row.pool !== "string") return row;
  const pool = canonicalDlPoolId(row.pool);
  return pool === row.pool ? row : { ...row, pool };
}

/**
 * The cache producer applies this to raw provider rows before validation, so a
 * malformed symbol must not hide a stablecoin or pinned row: it reaches
 * `filterValidDlPools`, which names its id as unavailable rather than letting
 * the pin read as absent (R2/R6).
 */
export function createYieldRelevantDlPoolPredicate(): (
  pool: Pick<DlPool, "pool" | "stablecoin" | "exposure"> & { symbol?: unknown; project?: unknown },
) => boolean {
  const pinnedPoolIds = new Set([
    ...Object.values(YIELD_POOL_MAP),
    ...Object.values(EXPLICIT_YIELD_SOURCE_POOL_MAP).flat().map(({ poolId }) => poolId),
  ]);
  const variantSymbols = new Set(
    Object.values(YIELD_VARIANT_MAP).map(({ variantSymbol }) => variantSymbol.toLowerCase()),
  );
  return (pool) => {
    const id = typeof pool.pool === "string" ? canonicalDlPoolId(pool.pool) : undefined;
    if (findReviewedYieldSourceExclusion({
      project: typeof pool.project === "string" ? pool.project : undefined,
      pool: id,
    })?.disposition === "terminal") return true;
    return pool.exposure === "single" && (
      pool.stablecoin
      || (id != null && pinnedPoolIds.has(id))
      || (typeof pool.symbol === "string" && variantSymbols.has(pool.symbol.toLowerCase()))
    );
  };
}

/**
 * DeFiLlama's `apy` is `apyBase + apyReward`. A pool in `YIELD_POOL_RESTRICTED_REWARD_IDS` pays its reward only
 * to eligible depositors, so every lane reads it as a base-only payload. The envelope bounds that published base; a
 * restricted row without a finite base has no publishable APY and is rejected, never published at its gated total (R2).
 */
function isRestrictedRewardDlPool(row: { pool?: unknown }): boolean {
  return typeof row.pool === "string" && YIELD_POOL_RESTRICTED_REWARD_IDS.has(row.pool);
}

function exceedsDlPoolApyEnvelope(row: Record<string, unknown>): boolean {
  if (isRestrictedRewardDlPool(row)) return !isFiniteNumber(row.apyBase) || row.apyBase > DL_POOL_APY_ENVELOPE_PERCENT;
  return isFiniteNumber(row.apy) && row.apy > DL_POOL_APY_ENVELOPE_PERCENT;
}

function isValidDlPool(value: unknown): value is DlPool {
  if (!isRecord(value)) return false;
  if (typeof value.pool !== "string" || value.pool.trim() === "") return false;
  if (typeof value.chain !== "string" || value.chain.trim() === "") return false;
  if (typeof value.project !== "string" || value.project.trim() === "") return false;
  if (typeof value.symbol !== "string" || value.symbol.trim() === "") return false;
  if (value.poolMeta != null && typeof value.poolMeta !== "string") return false;
  if (!isFiniteNumber(value.tvlUsd) || value.tvlUsd < 0) return false;
  if (!isFiniteNumber(value.apy) || exceedsDlPoolApyEnvelope(value)) return false;
  if (!isNullableFiniteNumber(value.apyBase)) return false;
  if (!isNullableFiniteNumber(value.apyReward)) return false;
  if (value.apyMean30d != null && !isFiniteNumber(value.apyMean30d)) return false;
  if (typeof value.stablecoin !== "boolean") return false;
  if (typeof value.exposure !== "string") return false;
  if (
    value.underlyingTokens != null &&
    (!Array.isArray(value.underlyingTokens) || value.underlyingTokens.some((token) => typeof token !== "string"))
  ) {
    return false;
  }
  return true;
}

/**
 * Cache-producer admission: yield-relevant rows plus every identifiable row the
 * reader's validator rejects (e.g. a pinned row without `exposure`), so the
 * cached path names the same `rejectedPoolIds` as a direct fetch (R2/R6).
 */
export function createDlStablecoinPoolsCacheRowPredicate() {
  const isRelevant = createYieldRelevantDlPoolPredicate();
  let duplicates: Set<string> | undefined;
  return (input: unknown, index?: number, rows?: unknown[]): input is DlPool => {
    // Keep both sides even if only one would survive relevance filtering.
    if (index === 0 && rows) {
      const seen = new Set<string>();
      duplicates = new Set();
      for (const entry of rows) {
        if (!isRecord(entry) || typeof entry.pool !== "string") continue;
        const id = canonicalDlPoolId(entry.pool);
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      }
    }
    if (!isRecord(input)) return false;
    const row = canonicalDlPoolRow(input);
    if (typeof row.pool === "string" && row.pool.trim() !== "" && (duplicates?.has(row.pool) || !isValidDlPool(row))) return true;
    return isRelevant(row as Parameters<typeof isRelevant>[0]);
  };
}

// Compare the fields retained by the DEX cache, independent of provider key order.
function dlPoolEvidence(row: DlPool) {
  return JSON.stringify([
    row.chain, row.project, row.symbol, row.poolMeta, row.tvlUsd, row.apy, row.apyBase, row.apyReward,
    row.apyMean30d ?? row.apy, row.stablecoin, row.exposure, row.underlyingTokens,
  ]);
}

export function indexUniqueDlPools(rows: DlPool[], rejectedIds = new Set<string>()): Map<string, DlPool> {
  const byId = new Map<string, DlPool>();
  for (const input of rows) {
    const row = canonicalDlPoolRow(input);
    if (rejectedIds.has(row.pool)) continue;
    const previous = byId.get(row.pool);
    if (!previous) byId.set(row.pool, row);
    else if (dlPoolEvidence(previous) !== dlPoolEvidence(row)) {
      byId.delete(row.pool);
      rejectedIds.add(row.pool);
    }
  }
  return byId;
}

export function filterValidDlPools(
  rows: unknown[],
  context: string,
): {
  pools: DlPool[];
  rejectedCount: number;
  rejectedExamples: string[];
  envelopeRejectedCount: number;
  envelopeRejectedPoolIds: string[];
  rejectedPoolIds: string[];
} {
  const valid: DlPool[] = [];
  const rejected: unknown[] = [];
  for (const input of rows) {
    const row = isRecord(input) ? canonicalDlPoolRow(input) : input;
    if (isValidDlPool(row)) valid.push(row);
    else rejected.push(row);
  }
  const envelopeRejected = rejected.filter((row) => isRecord(row) && exceedsDlPoolApyEnvelope(row));
  const identifiablePoolIds = (items: unknown[]) => items.flatMap((row) =>
    isRecord(row) && typeof row.pool === "string" && row.pool.trim() !== "" ? [row.pool] : []);
  const rejectedIds = new Set(identifiablePoolIds(rejected));
  const unique = indexUniqueDlPools(valid, rejectedIds);
  if (rejectedIds.size) {
    for (const row of valid) if (rejectedIds.has(row.pool)) rejected.push(row);
  }
  const pools = Array.from(unique.values(), (row) =>
    isRestrictedRewardDlPool(row) ? { ...row, apy: row.apyBase!, apyReward: null } : row);
  const rejectedExamples = summarizeInvalidRows(rejected, (row, index) => {
    if (isRecord(row) && typeof row.pool === "string") return row.pool;
    return `row-${index}`;
  });
  if (envelopeRejected.length > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Rejected ${envelopeRejected.length} DL pool row(s) above the ${DL_POOL_APY_ENVELOPE_PERCENT}% APY envelope or without a restricted-reward base from ${context}: ${
        summarizeInvalidRows(envelopeRejected, (row, index) => {
          if (isRecord(row) && typeof row.pool === "string") return row.pool;
          return `row-${index}`;
        }).join(", ")
      }`,
    );
  }
  if (rejected.length > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Dropped ${rejected.length} invalid DL pool rows from ${context}: ${rejectedExamples.join(", ")}`,
    );
  }
  return {
    pools,
    rejectedCount: rejected.length,
    rejectedExamples,
    envelopeRejectedCount: envelopeRejected.length,
    // Envelope-rejected rows were read this run but are not publishable
    // evidence. Consumers that treat an absent curated pin as a dead config
    // need their ids to distinguish unavailable from missing (R2/R6).
    envelopeRejectedPoolIds: identifiablePoolIds(envelopeRejected),
    // Every identifiable rejected row (envelope, missing symbol, null TVL, ...)
    // was read this run; a curated pin among them is unavailable, not dead.
    rejectedPoolIds: [...rejectedIds],
  };
}

export function buildDlStablecoinPoolsCache(
  pools: DlPool[],
  updatedAt = Math.floor(Date.now() / 1000),
): string {
  const payload: DlStablecoinPoolsCachePayload = {
    updatedAt,
    source: "sync-dex-liquidity",
    poolCount: pools.length,
    data: pools,
  };
  return JSON.stringify(payload);
}

export function parseDlStablecoinPoolsCache(
  raw: string,
  nowSec = Math.floor(Date.now() / 1000),
): {
  pools: DlPool[];
  meta: YieldSourceInputMeta;
  envelopeRejectedCount: number;
  envelopeRejectedPoolIds: string[];
  rejectedPoolIds: string[];
} | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed) && Array.isArray(parsed.data)) {
      // Legacy compact caches omitted the count. A declared count must describe the whole batch.
      if (parsed.poolCount !== undefined && parsed.poolCount !== parsed.data.length) return null;
      const updatedAt = readDefiLlamaBatchTimestamp(parsed.updatedAt, nowSec);
      if (updatedAt == null) {
        logWorkerEventArgs("handler", "warn", "[yield-sync] Rejected DL pools cache with missing or invalid batch timestamp");
        return null;
      }
      const { pools, envelopeRejectedCount, envelopeRejectedPoolIds, rejectedPoolIds } = filterValidDlPools(
        parsed.data,
        "structured dl-stablecoin-pools cache",
      );
      return {
        pools,
        envelopeRejectedCount,
        envelopeRejectedPoolIds,
        rejectedPoolIds,
        meta: {
          mode: "dex-cache",
          updatedAt,
          ageSeconds: nowSec - updatedAt,
          poolCount: pools.length,
          fallbackMode: null,
        },
      };
    }
  } catch { /* expected: corrupted or unrecognised cache format */
    return null;
  }

  return null;
}
