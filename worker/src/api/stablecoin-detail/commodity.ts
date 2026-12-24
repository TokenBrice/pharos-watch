import { z } from "zod";
import { DEFILLAMA_API, DEFILLAMA_COINS } from "../../lib/constants";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixMillisecondsToUtcDay, bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { findAsOfSnapshot } from "@shared/lib/rate-series";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { isDedicatedSingleTokenGoldProtocolSlug } from "@shared/lib/commodity-protocols";
import { fetchCoinGeckoMarketHistory } from "../../lib/coingecko-market-history";
import { fetchJsonWithRetry, fetchJsonWithSchema } from "../../lib/fetch-retry";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { screenDailyPriceOutliers } from "../../lib/historical-market-prices";
import type { DetailTokensSource } from "@shared/types/supply";
import {
  buildNativeSupplyBuckets,
  buildPriceMapByDate,
  buildTokenRowsFromMarketCaps,
  type DetailResponseHelpers,
  DETAIL_UPSTREAM_MAX_RETRIES,
  DETAIL_UPSTREAM_TIMEOUT_MS,
  extractDefiLlamaCoinChartPrices,
  logUpstreamFailure,
  logUpstreamException,
} from "./shared";

export interface CommodityDetailConfig {
  stablecoinId: string;
  geckoId: string;
  protocolSlug: string;
  pegType: string;
  coingeckoApiKey?: string | null;
}

const DefiLlamaProtocolTvlPointSchema = z.object({
  date: z.number(),
  totalLiquidityUSD: z.number(),
});

const DefiLlamaProtocolSchema = z.object({
  tvl: z.array(z.unknown()).nullable().optional(),
});

/**
 * Builds chart-compatible commodity tokens from DefiLlama protocol TVL + prices,
 * with CoinGecko market_chart fallback.
 */
export async function fetchCommodityTokens(
  config: CommodityDetailConfig,
): Promise<{ tokens: Record<string, unknown>[]; tokensSource: DetailTokensSource }> {
  let tokensSource: DetailTokensSource = "defillama-protocol-tvl";
  if (isKinesisWrapperSupplyCutoverActive(config.stablecoinId, Math.floor(Date.now() / 1000))) return { tokens: [], tokensSource };
  const xaut = config.stablecoinId === "xaut-tether";
  const useProtocol = isDedicatedSingleTokenGoldProtocolSlug(config.protocolSlug);
  const twoYearsAgo = Math.floor(Date.now() / 1000) - 2 * 365 * DAY_SECONDS;

  const [priceResult, protocolResult] = await Promise.all([
    useProtocol ? fetchJsonWithRetry(
      `${DEFILLAMA_COINS}/chart/coingecko:${config.geckoId}?start=${twoYearsAgo}&span=730`,
      undefined,
      DETAIL_UPSTREAM_MAX_RETRIES,
      { timeoutMs: DETAIL_UPSTREAM_TIMEOUT_MS },
    ) : Promise.resolve(null),
    useProtocol
      ? fetchJsonWithSchema(
          `${DEFILLAMA_API}/protocol/${config.protocolSlug}`,
          DefiLlamaProtocolSchema,
          undefined,
          DETAIL_UPSTREAM_MAX_RETRIES,
          { timeoutMs: DETAIL_UPSTREAM_TIMEOUT_MS },
        )
      : Promise.resolve(null),
  ]);

  let prices: { timestamp: number; price: number }[] = [];
  if (priceResult?.response.ok) {
    prices = extractDefiLlamaCoinChartPrices(priceResult.body, config.geckoId)
      .filter(({ timestamp, price }) => Number.isSafeInteger(timestamp) && timestamp > 0 && price > 0);
  } else if (useProtocol) {
    logUpstreamFailure(
      "defillama-coins-chart",
      config.stablecoinId,
      priceResult?.response.status ?? "no-response",
    );
  }

  let tvlHistory: { date: number; totalLiquidityUSD: number }[] = [];
  if (!protocolResult || !protocolResult.response.ok) {
    if (useProtocol) {
      logUpstreamFailure(
        "defillama-protocol-detail",
        config.stablecoinId,
        protocolResult?.response.status ?? "no-response",
      );
    }
  } else if (!protocolResult.success) {
    logWorkerEventArgs(
      "api",
      "warn",
      `[detail] upstream failure source=defillama-protocol-detail stablecoin=${config.stablecoinId} schema-invalid: ${protocolResult.failure.message}`,
    );
  } else {
    tvlHistory = (protocolResult.body.tvl ?? []).flatMap((point) => {
      const parsed = DefiLlamaProtocolTvlPointSchema.safeParse(point);
      return parsed.success && Number.isFinite(parsed.data.date) && Number.isFinite(parsed.data.totalLiquidityUSD)
        ? [parsed.data]
        : [];
    });
  }

  // Merge TVL history with price data to produce chart-compatible tokens array.
  let tokens: Record<string, unknown>[] = [];

  if (tvlHistory.length > 0) {
    tokens = tvlHistory.map((point) => {
      const dayStart = bucketUnixSecondsToUtcDay(point.date);
      const quote = findAsOfSnapshot(prices, point.date, (entry) => entry.timestamp, point.date - dayStart);
      const marketCap = point.totalLiquidityUSD;
      return {
        date: point.date,
        ...(xaut ? { supplySource: "defillama", supplyObservedAt: point.date } : {}),
        totalCirculatingUSD: { [config.pegType]: marketCap },
        totalCirculating: buildNativeSupplyBuckets(config.pegType, marketCap, quote?.price),
      };
    });
  }

  // Fallback: no protocol TVL → preserve day-specific CoinGecko market caps.
  if (tokens.length === 0) {
    tokensSource = "coingecko-market-cap";
    const marketHistory = await fetchCoinGeckoMarketHistory(config.geckoId, {
      apiKey: config.coingeckoApiKey ?? null,
      retries: DETAIL_UPSTREAM_MAX_RETRIES,
      timeoutMs: DETAIL_UPSTREAM_TIMEOUT_MS,
      onCoinDetailFailure: (status) => {
        logUpstreamFailure("coingecko-coin-detail", config.stablecoinId, status);
      },
    });

    if (!marketHistory) {
      logUpstreamFailure("coingecko-market-chart", config.stablecoinId, "no-response");
      return { tokens: [], tokensSource };
    }

    // Screen both the timestamp-sorted raw positive quotes (matching backfill)
    // and each UTC day's latest positive quote; withhold every UTC day with any
    // rejected quote because CoinGecko caps scale with bad quotes.
    const validPrices = marketHistory.prices
      .map(([timestamp, price]) => ({ timestamp: new Date(timestamp).getTime(), price }))
      .filter(({ timestamp, price }) => Number.isFinite(timestamp) && Number.isFinite(price))
      .sort((left, right) => left.timestamp - right.timestamp);
    const { removed: rawRemoved } = screenDailyPriceOutliers(validPrices.filter(({ price }) => price > 0));
    const latestByDay = new Map<number, (typeof validPrices)[number]>();
    for (const point of validPrices) {
      latestByDay.set(bucketUnixMillisecondsToUtcDay(point.timestamp), point);
    }
    const dailyPositivePrices = [...latestByDay.entries()]
      .filter(([, point]) => point.price > 0)
      .sort(([left], [right]) => left - right)
      .map(([timestamp, point]) => ({ timestamp, price: point.price }));
    const rejectedDays = new Set<number>([
      ...rawRemoved.map(({ timestamp }) => bucketUnixMillisecondsToUtcDay(timestamp)),
      ...screenDailyPriceOutliers(dailyPositivePrices).removed.map(({ timestamp }) => timestamp),
    ]);
    const screenedPrices: [number, number][] = dailyPositivePrices
      .filter(({ timestamp }) => !rejectedDays.has(timestamp))
      .map(({ timestamp, price }) => [timestamp, price]);
    tokens = buildTokenRowsFromMarketCaps(
      marketHistory.marketCaps
        .filter(([timestamp]) => {
          const ms = new Date(timestamp).getTime();
          return Number.isFinite(ms) && !rejectedDays.has(bucketUnixMillisecondsToUtcDay(ms));
        })
        .sort(([left], [right]) => left - right),
      config.pegType,
      buildPriceMapByDate(screenedPrices),
    );
    if (xaut) {
      tokens = tokens.map((token) => ({ ...token, supplySource: "coingecko", supplyObservedAt: token.date }));
    }
  }

  return { tokens, tokensSource };
}

export async function handleCommodityDetail(
  config: CommodityDetailConfig,
  detail: DetailResponseHelpers,
): Promise<Response> {
  if (isKinesisWrapperSupplyCutoverActive(config.stablecoinId, Math.floor(Date.now() / 1000))) return detail.serveWrapperHistory();
  try {
    const { tokens, tokensSource } = await fetchCommodityTokens(config);
    const history = await detail.resolveTokensWithSupplyHistoryFallback(
      tokens,
      {
        tokensSource,
        emptyReason: "commodity-history-empty",
        staleReason: "commodity-history-stale",
      },
    );
    // An empty resolved history has no admitted provider or D1 observations: serve the
    // retained detail generation or an unavailable error, never a 200 empty body.
    if (history.tokens.length === 0) {
      return detail.staleCacheOrError(502, `Historical detail data unavailable for stablecoin ${config.stablecoinId}`);
    }
    return detail.createResponseFromResolvedTokens(history);
  } catch (err) {
    logUpstreamException("commodity-detail", config.stablecoinId, err);
    const fallback = await detail.trySupplyHistoryFallback("commodity-upstream-failure");
    if (fallback) return fallback;
    return detail.staleCacheOrError(502, "Failed to fetch commodity token data");
  }
}
