import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DexApiFetchResult, DexApiPool } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { isDexApiRecord } from "../../lib/dex-market-primitives/direct-api-json";
import { runPaginatedDirectApiFetch } from "./direct-api-paginated";

const RAYDIUM_API = "https://api-v3.raydium.io/pools/info/list";
const PAGE_SIZE = 1000;
/**
 * Hard per-page byte cap. Measured 2026-09-23 against the live endpoint (see
 * `docs/worker-and-api-limits.md#response-body-limits`): a `pageSize=1000` page
 * returned 2.01 MB (concentrated) and 2.14 MB (standard), i.e. ~2 KB per pool.
 * 8 MiB is ~3.9x that page.
 */
const RAYDIUM_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

interface RaydiumPool {
  type: string;
  id: string;
  mintA: { address: string; symbol: string; decimals: number };
  mintB: { address: string; symbol: string; decimals: number };
  price: number;
  tvl: number;
  mintAmountA: number;
  mintAmountB: number;
  feeRate: number;
  day?: { volume?: number | null } | null;
  week?: { volume?: number | null } | null;
}

type RaydiumResponse = {
  success?: boolean;
  msg?: string;
  data?: { data?: unknown };
};

function isRaydiumToken(value: unknown): value is RaydiumPool["mintA"] {
  return isDexApiRecord(value) &&
    typeof value.address === "string" &&
    typeof value.symbol === "string" &&
    typeof value.decimals === "number" &&
    Number.isFinite(value.decimals);
}

function isRaydiumPool(value: unknown): value is RaydiumPool {
  return isDexApiRecord(value) &&
    typeof value.id === "string" &&
    isRaydiumToken(value.mintA) &&
    isRaydiumToken(value.mintB) &&
    typeof value.tvl === "number" &&
    Number.isFinite(value.tvl);
}

function parseRaydiumWindowVolume(window: unknown): number | null {
  if (!isDexApiRecord(window)) return null;
  return typeof window.volume === "number" && Number.isFinite(window.volume) && window.volume >= 0
    ? window.volume
    : null;
}

async function fetchPoolType(
  poolType: "concentrated" | "standard",
  signal?: AbortSignal,
): Promise<DexApiFetchResult> {
  let consecutiveFullPagesWithoutEligiblePools = 0;
  const pageHasEligiblePool = new Map<number, boolean>();
  const malformedRowsByPage = new Map<number, number>();
  const physicalPoolKeys = new Set<string>();
  let censusIncomplete = false;
  let readToTvlFloor = false;

  const result = await runPaginatedDirectApiFetch<DexApiPool>({
    source: poolType,
    buildUrl: (page) =>
      `${RAYDIUM_API}?poolType=${poolType}&poolSortField=liquidity&sortType=desc&pageSize=${PAGE_SIZE}&page=${page}`,
    pageSize: PAGE_SIZE,
    maxResponseBytes: RAYDIUM_MAX_RESPONSE_BYTES,
    signal,
    parsePage: (body, page) => {
      const json = body as RaydiumResponse;
      if (json.success === false) {
        return { error: `${poolType} page ${page} API error: ${json.msg ?? "unsuccessful response"}` };
      }

      const pools = json.data?.data;
      return Array.isArray(pools) ? pools : { error: `${poolType} page ${page} returned malformed body` };
    },
    mapRow: (rawPool, { page }) => {
      const id = isDexApiRecord(rawPool) && typeof rawPool.id === "string" ? rawPool.id.trim() : "";
      if (!id) censusIncomplete = true;
      // Unknown economics cannot prove this liquidity-sorted page is below the floor.
      if (!isDexApiRecord(rawPool) || typeof rawPool.tvl !== "number" ||
          !Number.isFinite(rawPool.tvl) || rawPool.tvl >= DIRECT_API_POOL_MIN_TVL_USD) {
        pageHasEligiblePool.set(page, true);
        if (id) physicalPoolKeys.add(`solana:${id}`);
      }
      if (!id || !isRaydiumPool(rawPool)) {
        malformedRowsByPage.set(page, (malformedRowsByPage.get(page) ?? 0) + 1);
        return null;
      }

      const pool = rawPool;
      if (!Number.isFinite(pool.tvl) || pool.tvl < DIRECT_API_POOL_MIN_TVL_USD) {
        return null;
      }
      pageHasEligiblePool.set(page, true);

      const isConcentrated = poolType === "concentrated";
      const volume24hUsd = parseRaydiumWindowVolume(pool.day);
      const volume7dUsd = parseRaydiumWindowVolume(pool.week);
      return {
        source: "raydium",
        chain: "solana",
        poolAddress: pool.id,
        poolType: isConcentrated ? "raydium-clmm" : "raydium-amm",
        tokens: [
          { address: pool.mintA.address, symbol: pool.mintA.symbol, decimals: pool.mintA.decimals },
          { address: pool.mintB.address, symbol: pool.mintB.symbol, decimals: pool.mintB.decimals },
        ],
        price: Number.isFinite(pool.price) && pool.price > 0 ? pool.price : null,
        tvlUsd: pool.tvl,
        volume24hUsd,
        volume7dUsd,
        volume7dObservedAtSec: volume7dUsd != null ? Math.floor(Date.now() / 1000) : null,
        feeRate: Number.isFinite(pool.feeRate) ? pool.feeRate : null,
        balances: [pool.mintAmountA, pool.mintAmountB].every(Number.isFinite)
          ? [pool.mintAmountA, pool.mintAmountB]
          : null,
        balancesNormalized: true,
      };
    },
    afterPage: ({ warnings, page, rawRows }) => {
      const malformedRows = malformedRowsByPage.get(page) ?? 0;
      if (malformedRows > 0) {
        warnings.push(`${poolType} page ${page} skipped ${malformedRows} malformed pool rows`);
      }

      if (rawRows.length < PAGE_SIZE) {
        return;
      }
      if (!pageHasEligiblePool.get(page)) {
        consecutiveFullPagesWithoutEligiblePools++;
        if (consecutiveFullPagesWithoutEligiblePools >= 2) {
          logWorkerEventArgs("handler", "info",
            `[fetch-raydium] ${poolType} stopped after ${consecutiveFullPagesWithoutEligiblePools} ` +
              `full page(s) below TVL threshold; resumeFromPage=${page + 1}`,
          );
          readToTvlFloor = true;
          return "stop";
        }
      } else {
        consecutiveFullPagesWithoutEligiblePools = 0;
      }
    },
  });

  for (const error of result.errors) {
    logWorkerEventArgs("handler", "warn", "[fetch-raydium]", error);
  }
  return {
    ...makeDexApiFetchResult(result.rows, {
      ok: result.successfulPages > 0,
      degraded: result.errors.length > 0,
      errors: result.errors,
      warnings: result.warnings,
    }),
    physicalPoolCensus: {
      exactPoolKeys: [...physicalPoolKeys],
      // The list is ranked by liquidity, so a clean read down to the floor lists
      // every pool at or above it. A list without any such pool proves nothing.
      incompleteChains: censusIncomplete || physicalPoolKeys.size === 0 || !(result.completed || readToTvlFloor)
        ? ["solana"] : [],
    },
  };
}

export async function fetchRaydiumPools(signal?: AbortSignal): Promise<DexApiFetchResult> {
  const [concentrated, standard] = await Promise.allSettled([
    fetchPoolType("concentrated", signal),
    fetchPoolType("standard", signal),
  ]);

  const results: DexApiPool[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let ok = false;
  let degraded = false;
  const physicalPoolKeys = new Set<string>();
  let censusIncomplete = false;

  for (const [label, settled] of [
    ["concentrated", concentrated],
    ["standard", standard],
  ] as const) {
    if (settled.status === "fulfilled") {
      results.push(...settled.value.pools);
      ok = ok || settled.value.ok;
      degraded = degraded || settled.value.degraded;
      errors.push(...settled.value.errors);
      warnings.push(...(settled.value.warnings ?? []));
      for (const key of settled.value.physicalPoolCensus?.exactPoolKeys ?? []) physicalPoolKeys.add(key);
      censusIncomplete ||= !settled.value.physicalPoolCensus ||
        settled.value.physicalPoolCensus.incompleteChains.length > 0;
    } else {
      const message = toErrorMessage(settled.reason);
      errors.push(`${label} request failed: ${message}`);
      degraded = true;
      censusIncomplete = true;
    }
  }

  if (results.length > 0) {
    logWorkerEventArgs("handler", "info", `[fetch-raydium] Fetched ${results.length} pools`);
  }
  return {
    ...makeDexApiFetchResult(results, { ok, degraded, errors, warnings }),
    physicalPoolCensus: { exactPoolKeys: [...physicalPoolKeys], incompleteChains: censusIncomplete ? ["solana"] : [] },
  };
}
