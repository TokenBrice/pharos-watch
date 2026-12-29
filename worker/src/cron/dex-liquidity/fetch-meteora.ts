import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DexApiFetchResult, DexApiPool } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { yieldToEventLoop } from "../../lib/abort";
import { isDexApiRecord } from "../../lib/dex-market-primitives/direct-api-json";
import { runPaginatedDirectApiFetch } from "./direct-api-paginated";

const METEORA_DLMM_API = "https://dlmm.datapi.meteora.ag/pools";
const METEORA_DAMM_V2_API = "https://damm-v2.datapi.meteora.ag/pools";
// Both Meteora endpoints honour `page_size`, `filter_by=tvl>=10000`, and
// `sort_by=tvl:desc` and report `pages`/`current_page`. Total page budget
// stays at 3 (2 DLMM + 1 DAMM v2, net 0 extra requests), executed serially.
const PAGE_SIZE = 500;
const DLMM_MAX_PAGES = 2;
const DAMM_V2_MAX_PAGES = 1;
const METEORA_TVL_FILTER_SORT = `filter_by=tvl>=${DIRECT_API_POOL_MIN_TVL_USD}&sort_by=tvl:desc`;
/**
 * Hard per-page byte cap. Measured 2026-09-23 against the live endpoint (see
 * `docs/worker-and-api-limits.md#response-body-limits`): a `page_size=500` page
 * returned 995 KB, i.e. ~2 KB per pool. 4 MiB is ~4x that page.
 */
const METEORA_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

interface MeteoraToken {
  address: string;
  symbol: string;
  decimals: number;
  price?: number | null;
}

interface MeteoraPool {
  address: string;
  token_x: MeteoraToken;
  token_y: MeteoraToken;
  token_x_amount: number;
  token_y_amount: number;
  current_price?: number | null;
  tvl?: number | null;
  volume?: { "24h"?: number | null } | null;
  pool_config?: {
    base_fee_pct?: number | null;
    concentrated_liquidity?: boolean | null;
  } | null;
  dynamic_fee_pct?: number | null;
  is_blacklisted?: boolean;
}

interface MeteoraResponse {
  data?: unknown;
  pages?: unknown;
  current_page?: unknown;
}

function isMeteoraToken(value: unknown): value is MeteoraToken {
  return isDexApiRecord(value) &&
    typeof value.address === "string" &&
    typeof value.symbol === "string" &&
    typeof value.decimals === "number" &&
    Number.isFinite(value.decimals) &&
    (value.price == null || (typeof value.price === "number" && Number.isFinite(value.price)));
}

function isMeteoraPool(value: unknown): value is MeteoraPool {
  return isDexApiRecord(value) &&
    typeof value.address === "string" &&
    isMeteoraToken(value.token_x) &&
    isMeteoraToken(value.token_y) &&
    typeof value.token_x_amount === "number" &&
    Number.isFinite(value.token_x_amount) &&
    typeof value.token_y_amount === "number" &&
    Number.isFinite(value.token_y_amount);
}

function mapMeteoraRow(
  rawRow: unknown,
  variant: "dlmm" | "damm-v2",
  malformedRowsByPage: Map<number, number>,
  page: number,
): DexApiPool | null {
  if (!isMeteoraPool(rawRow)) {
    malformedRowsByPage.set(page, (malformedRowsByPage.get(page) ?? 0) + 1);
    return null;
  }

  const row = rawRow;
  const tvlUsd = row.tvl ?? null;
  if (!Number.isFinite(tvlUsd) || tvlUsd == null || tvlUsd < DIRECT_API_POOL_MIN_TVL_USD) return null;
  if (row.is_blacklisted) return null;

  const volume24hUsd = row.volume?.["24h"];
  const baseFeePct = row.pool_config?.base_fee_pct;
  const dynamicFeePct = row.dynamic_fee_pct;
  const feePct = [baseFeePct, dynamicFeePct]
    .filter((value): value is number => value != null && Number.isFinite(value) && value > 0)
    .reduce((sum, value) => sum + value, 0);

  const reserve0 = row.token_x_amount;
  const reserve1 = row.token_y_amount;
  // Meteora DLMM and concentrated DAMM v2 are concentrated liquidity — reserve ratio is NOT spot price.
  // `current_price`, token `price`, `tvl`, and `volume["24h"]` are already normalized USD
  // fields from the Meteora API; leave balances[] in native token units for balance consumers.
  const spotPrice =
    row.current_price != null && Number.isFinite(row.current_price) && row.current_price > 0
      ? row.current_price
      : null;

  const poolType = variant === "dlmm" ? "meteora-dlmm" : "meteora-damm-v2";

  return {
    source: "meteora",
    chain: "solana",
    poolAddress: row.address,
    poolType,
    tokens: [
      {
        address: row.token_x.address,
        symbol: row.token_x.symbol,
        decimals: row.token_x.decimals,
        priceUsd: row.token_x.price ?? null,
      },
      {
        address: row.token_y.address,
        symbol: row.token_y.symbol,
        decimals: row.token_y.decimals,
        priceUsd: row.token_y.price ?? null,
      },
    ],
    price: spotPrice,
    tvlUsd,
    volume24hUsd: volume24hUsd != null && Number.isFinite(volume24hUsd) && volume24hUsd >= 0 ? volume24hUsd : null,
    feeRate: feePct > 0 ? feePct / 100 : null,
    balances: Number.isFinite(reserve0) && Number.isFinite(reserve1) ? [reserve0, reserve1] : null,
  };
}

async function fetchMeteoraEndpoint(options: {
  sourceLabel: string;
  baseUrl: string;
  variant: "dlmm" | "damm-v2";
  maxPages: number;
  signal?: AbortSignal;
}) {
  const { sourceLabel, baseUrl, variant, maxPages, signal } = options;
  const malformedRowsByPage = new Map<number, number>();
  let reportedLastPage = false;

  const result = await runPaginatedDirectApiFetch<DexApiPool>({
    source: sourceLabel,
    buildUrl: (page) => `${baseUrl}?page=${page}&page_size=${PAGE_SIZE}&${METEORA_TVL_FILTER_SORT}`,
    pageSize: PAGE_SIZE,
    maxPages,
    maxResponseBytes: METEORA_MAX_RESPONSE_BYTES,
    signal,
    parsePage: (body, page) => {
      const { data: rows, pages, current_page: currentPage } = body as MeteoraResponse;
      reportedLastPage =
        typeof pages === "number" && Number.isFinite(pages) &&
        typeof currentPage === "number" && Number.isFinite(currentPage) &&
        currentPage >= pages;
      return Array.isArray(rows)
        ? { rows, hasMore: typeof pages === "number" && typeof currentPage === "number" && currentPage < pages }
        : { error: `${sourceLabel} page ${page} returned malformed body` };
    },
    mapRow: (rawRow, { page }) => mapMeteoraRow(rawRow, variant, malformedRowsByPage, page),
    afterPage: ({ warnings, page }) => {
      const malformedRows = malformedRowsByPage.get(page) ?? 0;
      if (malformedRows > 0) {
        warnings.push(`${sourceLabel} page ${page} skipped ${malformedRows} malformed pool rows`);
      }
      if (reportedLastPage) return "stop";
      if (page >= maxPages) return "stop";
    },
  });

  const completed = result.completed || (reportedLastPage && result.errors.length === 0);
  return { result, completed };
}

export async function fetchMeteoraPools(signal?: AbortSignal): Promise<DexApiFetchResult> {
  const dlmm = await fetchMeteoraEndpoint({
    sourceLabel: "meteora",
    baseUrl: METEORA_DLMM_API,
    variant: "dlmm",
    maxPages: DLMM_MAX_PAGES,
    signal,
  });

  await yieldToEventLoop(signal);

  const dammV2 = await fetchMeteoraEndpoint({
    sourceLabel: "meteora-damm-v2",
    baseUrl: METEORA_DAMM_V2_API,
    variant: "damm-v2",
    maxPages: DAMM_V2_MAX_PAGES,
    signal,
  });

  const seenAddresses = new Set<string>();
  const rows: DexApiPool[] = [];
  for (const pool of [...dlmm.result.rows, ...dammV2.result.rows]) {
    if (seenAddresses.has(pool.poolAddress)) continue;
    seenAddresses.add(pool.poolAddress);
    rows.push(pool);
  }

  const errors = [...dlmm.result.errors, ...dammV2.result.errors];
  const warnings = [...dlmm.result.warnings, ...dammV2.result.warnings];
  const successfulPages = dlmm.result.successfulPages + dammV2.result.successfulPages;
  const completed = dlmm.completed && dammV2.completed && errors.length === 0;

  if (rows.length > 0) {
    logWorkerEventArgs(
      "handler",
      "info",
      `[fetch-meteora] Fetched ${rows.length} pools (dlmm=${dlmm.result.rows.length}, dammV2=${dammV2.result.rows.length})`,
    );
  }
  for (const error of errors) {
    logWorkerEventArgs("handler", "warn", "[fetch-meteora]", error);
  }

  return makeDexApiFetchResult(rows, {
    ok: successfulPages > 0,
    degraded: errors.length > 0,
    errors,
    warnings,
    pagination: {
      state: completed ? "complete" : "partial",
      headRefreshed: successfulPages > 0,
      pagesFetched: successfulPages,
      cursor: completed ? null : String(dlmm.completed ? (dammV2.result.nextPage ?? 2) : (dlmm.result.nextPage ?? 3)),
      cycleCompleted: completed,
    },
  });
}
