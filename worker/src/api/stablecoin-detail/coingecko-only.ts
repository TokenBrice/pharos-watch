import { z } from "zod";
import { isCoinGeckoHistoryAllowed } from "../../lib/solomon-usdv-identity";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { USER_AGENT } from "../../lib/constants";
import { cgHeaders, cgUrl } from "../../lib/coingecko";
import { recordOutcomeSafe, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEventArgs } from "../../lib/structured-log";
import {
  buildPriceMapByDate,
  buildTokenRowsFromMarketCaps,
  type DetailResponseHelpers,
  DETAIL_UPSTREAM_MAX_RETRIES,
  DETAIL_UPSTREAM_TIMEOUT_MS,
  logUpstreamException,
  logUpstreamFailure,
} from "./shared";
import { handleCacheBackedDetail } from "./cache-fallback";

const CoinGeckoOnlyMarketChartSchema = z.object({
  market_caps: z.array(z.unknown()).nullable().optional(),
  prices: z.array(z.unknown()).nullable().optional(),
});

function extractFinitePairs(rows: unknown[] | null | undefined): [number, number][] {
  if (!rows) return [];
  const pairs: [number, number][] = [];
  for (const row of rows) {
    if (
      Array.isArray(row) &&
      row.length >= 2 &&
      typeof row[0] === "number" &&
      Number.isFinite(row[0]) &&
      typeof row[1] === "number" &&
      Number.isFinite(row[1])
    ) {
      pairs.push([row[0], row[1]]);
    }
  }
  return pairs;
}

async function fetchCoinGeckoOnlyTokens(config: {
  stablecoinId: string;
  geckoId: string;
  pegType: string;
  coingeckoApiKey?: string | null;
}): Promise<{ tokens: Record<string, unknown>[]; upstreamOk: boolean }> {
  const apiKey = config.coingeckoApiKey ?? null;
  const cgResult = await fetchJsonWithRetry<unknown>(
    cgUrl(`/coins/${config.geckoId}/market_chart?vs_currency=usd&days=max`, apiKey),
    { headers: cgHeaders({ "User-Agent": USER_AGENT }, apiKey) },
    DETAIL_UPSTREAM_MAX_RETRIES,
    { timeoutMs: DETAIL_UPSTREAM_TIMEOUT_MS },
  );

  if (!cgResult?.response.ok) {
    logUpstreamFailure(
      "coingecko-market-chart",
      config.stablecoinId,
      cgResult?.response.status ?? "no-response",
    );
    return { tokens: [], upstreamOk: false };
  }

  const cgPayload = CoinGeckoOnlyMarketChartSchema.safeParse(cgResult.body);
  if (!cgPayload.success) {
    const issue = cgPayload.error.issues[0];
    logWorkerEventArgs(
      "api",
      "warn",
      `[detail] upstream failure source=coingecko-market-chart stablecoin=${config.stablecoinId} schema-invalid ${issue?.path.join(".") || "root"}: ${issue?.message}`,
    );
    return { tokens: [], upstreamOk: false };
  }

  const cgData = cgPayload.data;

  const priceMap = buildPriceMapByDate(extractFinitePairs(cgData.prices));
  return {
    tokens: buildTokenRowsFromMarketCaps(
      extractFinitePairs(cgData.market_caps),
      config.pegType,
      priceMap,
    ),
    upstreamOk: true,
  };
}

export async function handleCoinGeckoOnlyDetail(
  config: {
    db: D1Database;
    stablecoinId: string;
    geckoId: string;
    pegType: string;
    coingeckoApiKey?: string | null;
  },
  detail: DetailResponseHelpers,
): Promise<Response> {
  if (!isCoinGeckoHistoryAllowed(config.geckoId)) {
    return handleCacheBackedDetail(config, detail);
  }
  const cgDetailAllowed = await shouldAttemptFetch(config.db, CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS);
  if (!cgDetailAllowed) {
    const fallback = await detail.trySupplyHistoryFallback("coingecko-circuit-open");
    if (fallback) return fallback;
    return detail.staleCacheOrError(503, "CoinGecko detail circuit open");
  }

  let upstreamTokens: Record<string, unknown>[];
  let upstreamOk: boolean;
  try {
    ({ tokens: upstreamTokens, upstreamOk } = await fetchCoinGeckoOnlyTokens(config));
  } catch (err) {
    await recordOutcomeSafe(config.db, CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS, false);
    logUpstreamException("coingecko-detail", config.stablecoinId, err);
    try {
      const fallback = await detail.trySupplyHistoryFallback("coingecko-upstream-failure");
      if (fallback) return fallback;
    } catch (fallbackErr) {
      logWorkerEventArgs(
        "api",
        "error",
        `[detail] local fallback failed after upstream error source=coingecko-detail stablecoin=${config.stablecoinId}:`,
        fallbackErr,
      );
    }
    return detail.staleCacheOrError(502, "Failed to fetch CoinGecko data");
  }

  await recordOutcomeSafe(
    config.db,
    CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS,
    upstreamOk,
  );

  try {
    const tokens = await detail.resolveTokensWithSupplyHistoryFallback(upstreamTokens, {
      tokensSource: "coingecko-market-cap",
      emptyReason: "coingecko-history-empty",
      staleReason: "coingecko-history-stale",
    });
    if (tokens.tokens.length === 0) {
      return await handleCacheBackedDetail(
        {
          db: config.db,
          stablecoinId: config.stablecoinId,
          pegType: config.pegType,
        },
        detail,
      );
    }

    return detail.createResponseFromResolvedTokens(tokens);
  } catch (err) {
    logWorkerEventArgs(
      "api",
      "error",
      `[detail] local history resolution failed source=coingecko-detail stablecoin=${config.stablecoinId}:`,
      err,
    );
    return detail.staleCacheOrError(503, "Failed to resolve stablecoin detail history");
  }
}
