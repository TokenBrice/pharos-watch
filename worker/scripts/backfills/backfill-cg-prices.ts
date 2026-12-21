import { isCoinGeckoHistoryAllowed } from "../../src/lib/solomon-usdv-identity";
import { PSI_ELIGIBLE_STABLECOINS } from "@shared/lib/psi-eligible";
import { bucketUnixMillisecondsToUtcDay, bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { cgUrl, cgHeaders } from "../../src/lib/coingecko";
import { USER_AGENT } from "../../src/lib/constants";
import { batchExecute } from "../../src/lib/db";
import { CoinGeckoMarketChartSchema } from "../../src/lib/external-api-schemas";
import { SUPPLY_HISTORY_MARKET_PRICE_SQL, SUPPLY_HISTORY_REPAIR_MARKET_QUOTE_SQL } from "../../src/lib/supply-history-db";
import { fetchJsonWithRetry } from "../../src/lib/fetch-retry";
import { jsonResponse } from "../../src/lib/api-response";
import { RATE_LIMITS } from "../../src/lib/rate-limit";
import { noCoinsInBatchResponse, selectBackfillCoins } from "../../src/lib/backfill-query";
import { isCoinGeckoSupplyAuthority } from "./backfill-supply-history";
import {
  fetchMarketBackfillPriceSeries,
  screenDailyPriceOutliers,
  type HistoricalMarketSourceDiagnostics,
  type PricePoint,
} from "../../src/lib/historical-market-prices";

const DEFAULT_BATCH_SIZE = 10;

interface CoinResult {
  id: string;
  symbol: string;
  pricesFilled: number;
  rowsInserted: number;
  supplyRowsSkipped?: number;
  diagnostics?: HistoricalMarketSourceDiagnostics;
}

export interface BackfillCgPricesRouteContext {
  db: D1Database;
  url: URL;
  coingeckoApiKey?: string | null;
}

async function executeBackfillCgPrices(db: D1Database, url: URL, cgApiKey?: string | null): Promise<Response> {
  const selection = selectBackfillCoins(url, PSI_ELIGIBLE_STABLECOINS, {
    defaultBatchSize: DEFAULT_BATCH_SIZE,
  });
  if ("response" in selection) {
    return selection.response;
  }
  const coins = selection.coins;

  if (coins.length === 0) {
    return noCoinsInBatchResponse();
  }

  const apiKey = cgApiKey ?? null;
  let totalPricesFilled = 0;
  let totalRowsInserted = 0;
  let totalSupplyRowsSkipped = 0;
  const coinDetails: CoinResult[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const meta of coins) {
    if (!meta.geckoId) {
      skipped.push(`${meta.symbol} (no geckoId)`);
      continue;
    }

    if (!isCoinGeckoHistoryAllowed(meta.geckoId)) {
      skipped.push(`${meta.symbol} (recycled CoinGecko identity is current-only)`);
      continue;
    }

    // Rate-limit CoinGecko calls
    if (coinDetails.length > 0 || skipped.length > 0 || errors.length > 0) {
      await new Promise((r) => setTimeout(r, RATE_LIMITS.COINGECKO_BACKFILL_MS));
    }

    try {
      // Fetch historical prices + market caps from CoinGecko
      const cgResult = await fetchJsonWithRetry<unknown>(
        cgUrl(`/coins/${meta.geckoId}/market_chart?vs_currency=usd&days=max`, apiKey),
        { headers: cgHeaders({ "User-Agent": USER_AGENT }, apiKey) },
        2,
        { timeoutMs: 30_000 },
      );

      if (!cgResult) {
        errors.push(`${meta.symbol}: CoinGecko fetch failed (geckoId=${meta.geckoId})`);
        continue;
      }

      const cgData = cgResult.body;
      const parsedChart = CoinGeckoMarketChartSchema.safeParse(cgData);
      if (!parsedChart.success) {
        errors.push(`${meta.symbol}: CoinGecko market chart failed validation (${parsedChart.error.issues[0]?.path.join(".") ?? "body"}: ${parsedChart.error.issues[0]?.message})`);
        continue;
      }

      // ADR-29: only finite positive numbers with valid clocks reach numeric history.
      const cgPrices = parsedChart.data.prices;
      const cgMarketCaps = (parsedChart.data.market_caps ?? [])
        .filter(([ts, mcap]) => Number.isSafeInteger(ts) && ts > 0 && Number.isFinite(mcap) && mcap > 0);
      const seedCoinGeckoPrices: PricePoint[] = cgPrices
        .filter(([ts, price]) => Number.isSafeInteger(ts) && ts > 0 && price > 0)
        .map(([ts, price]) => ({ timestamp: Math.floor(ts / 1000), price }));
      const priceSeries = await fetchMarketBackfillPriceSeries(meta, meta.geckoId, {
        granularity: "daily",
        seedCoinGeckoPrices,
      });
      const mergedPrices = screenDailyPriceOutliers(priceSeries.prices ?? []).prices;

      if (mergedPrices.length === 0) {
        skipped.push(`${meta.symbol} (no historical market price data)`);
        continue;
      }

      // Keep the observation clock separate from the normalized UTC day.
      const priceByDate = new Map<number, PricePoint>();
      for (const point of mergedPrices) {
        const snapshotDate = bucketUnixSecondsToUtcDay(point.timestamp);
        priceByDate.set(snapshotDate, point);
      }

      const mcapByDate = new Map<number, number>();
      for (const [ts, mcap] of cgMarketCaps) {
        const snapshotDate = bucketUnixMillisecondsToUtcDay(ts) / 1000;
        mcapByDate.set(snapshotDate, mcap);
      }

      const existing = await db
        .prepare(`SELECT snapshot_date, ${SUPPLY_HISTORY_MARKET_PRICE_SQL} AS price FROM supply_history WHERE stablecoin_id = ?`)
        .bind(meta.id)
        .all<{ snapshot_date: number; price: number | null }>();

      const existingDates = new Map((existing.results ?? []).map((row) => [row.snapshot_date, row.price]));

      // A CoinGecko market cap is only the coin's supply when CoinGecko is
      // that coin's reviewed supply authority (ADR-8). DefiLlama-authority
      // coins, coins with reviewed on-chain/native supply plans or holds, and
      // cutover/ambiguous perimeter days stay price-only so supply_history
      // remains owned by backfill-supply-history.
      const priceRepairs: D1PreparedStatement[] = [];
      const supplyInserts: D1PreparedStatement[] = [];
      let supplyRowsSkipped = 0;

      for (const [date, { price, timestamp }] of priceByDate) {
        const existingPrice = existingDates.get(date);

        if (existingPrice !== undefined) {
          if (existingPrice === null) {
            priceRepairs.push(db.prepare(SUPPLY_HISTORY_REPAIR_MARKET_QUOTE_SQL)
              .bind(price, timestamp > 0 ? timestamp : null, 0, meta.id, date));
          }
          // Existing row with price -> skip (preserve DL data)
        } else {
          // No existing row -> insert with market cap only for an admitted CoinGecko-supply coin/day
          const mcap = mcapByDate.get(date);
          if (mcap !== undefined && !isCoinGeckoSupplyAuthority(meta, date)) {
            supplyRowsSkipped++;
          } else if (mcap !== undefined) {
            supplyInserts.push(
              db
                .prepare(
                  "INSERT OR IGNORE INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price) VALUES (?, ?, ?, ?)",
                )
                .bind(meta.id, date, mcap, price),
            );
          }
        }
      }

      const pricesFilled = await batchExecute(db, priceRepairs);
      const rowsInserted = await batchExecute(db, supplyInserts);

      totalPricesFilled += pricesFilled;
      totalRowsInserted += rowsInserted;
      totalSupplyRowsSkipped += supplyRowsSkipped;
      coinDetails.push({
        id: meta.id,
        symbol: meta.symbol,
        pricesFilled,
        rowsInserted,
        ...(supplyRowsSkipped > 0 ? { supplyRowsSkipped } : {}),
        diagnostics: priceSeries.diagnostics,
      });
    } catch (err) {
      errors.push(`${meta.symbol}: ${err}`);
    }
  }

  return jsonResponse({
    coinsProcessed: coinDetails.length,
    totalPricesFilled,
    totalRowsInserted,
    totalSupplyRowsSkipped: totalSupplyRowsSkipped > 0 ? totalSupplyRowsSkipped : undefined,
    coinDetails: coinDetails.length > 0 ? coinDetails : undefined,
    skipped: skipped.length > 0 ? skipped : undefined,
    errors: errors.length > 0 ? errors : undefined,
  });
}

export function handleBackfillCgPricesTrusted({
  db,
  url,
  coingeckoApiKey,
}: BackfillCgPricesRouteContext): Promise<Response> {
  return executeBackfillCgPrices(db, url, coingeckoApiKey);
}
