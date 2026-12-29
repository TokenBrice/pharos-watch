import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DexApiFetchResult, DexApiPool } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { isDexApiRecord } from "../../lib/dex-market-primitives/direct-api-json";
import { runPaginatedDirectApiFetch } from "./direct-api-paginated";

const METEORA_API = "https://dlmm.datapi.meteora.ag/pools";
// The provider honours `page_size` (an ignored `limit` returned 10-row pages)
// and reports `pages`/`current_page`, so a short page is no longer the only
// stop condition. The inventory is ~126k pools ordered by 24h volume: this run
// keeps a bounded head, which is why the direct-api slot stays
// `censusScope: "bounded-sample"`.
const PAGE_SIZE = 500;
const MAX_PAGES = 3;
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
  pool_config?: { base_fee_pct?: number | null } | null;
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

export async function fetchMeteoraPools(signal?: AbortSignal): Promise<DexApiFetchResult> {
  const malformedRowsByPage = new Map<number, number>();
  let reportedLastPage = false;
  const result = await runPaginatedDirectApiFetch<DexApiPool>({
    source: "meteora",
    buildUrl: (page) => `${METEORA_API}?page=${page}&page_size=${PAGE_SIZE}`,
    pageSize: PAGE_SIZE,
    maxPages: MAX_PAGES,
    maxResponseBytes: METEORA_MAX_RESPONSE_BYTES,
    signal,
    parsePage: (body, page) => {
      const { data: rows, pages, current_page: currentPage } = body as MeteoraResponse;
      reportedLastPage =
        typeof pages === "number" && Number.isFinite(pages) &&
        typeof currentPage === "number" && Number.isFinite(currentPage) &&
        currentPage >= pages;
      return Array.isArray(rows) ? { rows, hasMore: typeof pages === "number" && typeof currentPage === "number" && currentPage < pages } : { error: `page ${page} returned malformed body` };
    },
    mapRow: (rawRow, { page }) => {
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
      // Meteora DLMM is concentrated liquidity — the bin reserve ratio is NOT the spot price.
      // `current_price`, token `price`, `tvl`, and `volume["24h"]` are already normalized USD
      // fields from the Meteora API; leave balances[] in native token units for balance consumers.
      const spotPrice =
        row.current_price != null && Number.isFinite(row.current_price) && row.current_price > 0
          ? row.current_price
          : null;

      return {
        source: "meteora",
        chain: "solana",
        poolAddress: row.address,
        poolType: "meteora-dlmm",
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
    },
    afterPage: ({ warnings, page }) => {
      const malformedRows = malformedRowsByPage.get(page) ?? 0;
      if (malformedRows > 0) {
        warnings.push(`page ${page} skipped ${malformedRows} malformed pool rows`);
      }
      if (reportedLastPage) return "stop";
      if (page >= MAX_PAGES) return "stop";
    },
  });

  if (result.rows.length > 0) {
    logWorkerEventArgs("handler", "info", `[fetch-meteora] Fetched ${result.rows.length} pools`);
  }
  for (const error of result.errors) {
    logWorkerEventArgs("handler", "warn", "[fetch-meteora]", error);
  }

  const completed = result.completed || (reportedLastPage && result.errors.length === 0);
  return makeDexApiFetchResult(result.rows, {
    ok: result.successfulPages > 0,
    degraded: result.errors.length > 0,
    errors: result.errors,
    warnings: result.warnings,
    pagination: {
      state: completed ? "complete" : "partial",
      headRefreshed: result.successfulPages > 0,
      pagesFetched: result.successfulPages,
      cursor: completed ? null : String(result.nextPage),
      cycleCompleted: completed,
    },
  });
}
