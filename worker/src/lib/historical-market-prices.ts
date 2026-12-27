import { z } from "zod";
import { isCoinGeckoHistoryAllowed } from "./solomon-usdv-identity";
import { logWorkerEventArgs } from "./structured-log";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import type { QuoteDerivation } from "@shared/types/native-peg-quote";
import { FxReferenceSourceSchema } from "@shared/types/fx-reference";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { DEFILLAMA_COINS, USER_AGENT } from "./constants";
import { cgHeaders, cgUrl } from "./coingecko";
import { CoinGeckoMarketChartSchema } from "./external-api-schemas";
import { fetchJsonWithRetry } from "./fetch-retry";
import { getNativePegQueryCurrencies } from "./native-peg-quotes";
import { RATE_LIMITS } from "./rate-limit";
import { rethrowIfAborted, sleepWithSignal } from "./abort";

export interface PricePoint {
  timestamp: number;
  price: number;
  source?: HistoricalMarketSource;
  sourceFamily?: string;
  nativeQuote?: { currency: string; derivation: QuoteDerivation };
}

export function isAdmittedHistoricalNativeQuote(point: PricePoint, currency: string): boolean {
  const quote = point.nativeQuote;
  if (quote?.currency.toUpperCase() !== currency.toUpperCase()) return false;
  const { kind, lineage } = quote.derivation;
  if (kind === "traded-pair") return Boolean(lineage.venue?.trim() && lineage.pair?.trim());
  const clock = lineage.fxObservedAtSec;
  return kind === "conversion" && FxReferenceSourceSchema.safeParse(lineage.fxSource).success
    && clock != null && Number.isSafeInteger(clock) && clock > 0
    && clock <= point.timestamp && point.timestamp - clock <= 2 * HOUR_SECONDS;
}

export type HistoricalMarketSource = "coingecko" | "coingecko-native" | "defillama";
export type HistoricalMarketBackfillGranularity = "daily" | "hourly";
export interface HistoricalMarketBackfillRange {
  startSec?: number | null;
  endSec?: number | null;
}
export type HistoricalMarketMergeReason =
  | "coingecko-empty"
  | "coingecko-unavailable"
  | "coingecko-tail-stale"
  | "coingecko-recent-sparse"
  | "coingecko-span-sparse";

export interface HistoricalMarketSeriesStats {
  source: HistoricalMarketSource;
  points: number;
  startTimestamp: number | null;
  endTimestamp: number | null;
}

export interface HistoricalMarketPolicyAdjustment {
  source: HistoricalMarketSource;
  adjustment: "above-peg-clamp";
  removedPoints: number;
}

export interface HistoricalMarketFailedRange {
  source: "defillama" | "coingecko" | "coingecko-native";
  start: number;
  end: number;
  reason: string;
}

export interface HistoricalMarketSourceDiagnostics {
  granularity: HistoricalMarketBackfillGranularity;
  sourcesUsed: HistoricalMarketSource[];
  quoteMode: "usd" | "native-peg";
  quoteCurrency: string;
  mergeReasons: HistoricalMarketMergeReason[];
  perSourceStats: HistoricalMarketSeriesStats[];
  policyAdjustments: HistoricalMarketPolicyAdjustment[];
  failedRanges?: HistoricalMarketFailedRange[];
  finalPointCount: number;
}

export interface HistoricalMarketPriceSeriesResult {
  prices: PricePoint[] | null;
  diagnostics: HistoricalMarketSourceDiagnostics;
}

interface HistoricalMarketQuoteOptions {
  pegCurrency?: string | null;
  useNativePegQuote?: boolean;
  requireExactUnit?: boolean;
}

interface HistoricalSourcePolicy {
  coinGecko?: {
    abovePegExclusions?: Array<{
      from: number;
      to: number;
      maxPrice: number;
    }>;
  };
}

const HISTORICAL_SOURCE_POLICIES: Record<string, HistoricalSourcePolicy> = {
  "usdt-tether": {
    coinGecko: {
      abovePegExclusions: [
        { from: 1_531_000_000, to: 1_534_000_000, maxPrice: 1.02 },
      ],
    },
  },
};

function buildSeriesStats(
  source: HistoricalMarketSource,
  prices: PricePoint[],
): HistoricalMarketSeriesStats {
  return {
    source,
    points: prices.length,
    startTimestamp: prices[0]?.timestamp ?? null,
    endTimestamp: prices[prices.length - 1]?.timestamp ?? null,
  };
}

function dedupeAndSortPrices(prices: PricePoint[]): PricePoint[] {
  const byTimestamp = new Map<number, PricePoint>();
  for (const point of prices) {
    if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.price) || point.price <= 0) continue;
    byTimestamp.set(point.timestamp, point);
  }
  return [...byTimestamp.values()].sort((left, right) => left.timestamp - right.timestamp);
}

/**
 * Withhold a daily price point when it is outside this factor of the median of
 * its neighbouring week: a 10^-6 scaling defect or a one-day venue wick cannot
 * be allowed to value native supply. The depeg replay keeps the raw series and
 * its own confirmation rules; supply valuation fails closed instead.
 */
const DAILY_PRICE_OUTLIER_MAX_RATIO = 2;
const DAILY_PRICE_OUTLIER_WINDOW = 3;

export function screenDailyPriceOutliers(prices: readonly PricePoint[]): {
  prices: PricePoint[];
  removed: PricePoint[];
} {
  if (prices.length < 3) return { prices: [...prices], removed: [] };
  const kept: PricePoint[] = [];
  const removed: PricePoint[] = [];
  for (let index = 0; index < prices.length; index++) {
    const point = prices[index]!;
    const neighbours: number[] = [];
    for (let offset = 1; offset <= DAILY_PRICE_OUTLIER_WINDOW; offset++) {
      const before = prices[index - offset];
      const after = prices[index + offset];
      if (before) neighbours.push(before.price);
      if (after) neighbours.push(after.price);
    }
    if (neighbours.length < 2) {
      kept.push(point);
      continue;
    }
    const sorted = neighbours.slice().sort((left, right) => left - right);
    const middle = sorted.length / 2;
    const median = sorted.length % 2 === 1
      ? sorted[Math.floor(middle)]!
      : (sorted[middle - 1]! + sorted[middle]!) / 2;
    const ratio = point.price / median;
    if (ratio > DAILY_PRICE_OUTLIER_MAX_RATIO || ratio < 1 / DAILY_PRICE_OUTLIER_MAX_RATIO) {
      removed.push(point);
      continue;
    }
    kept.push(point);
  }
  return { prices: kept, removed };
}

function appendUniqueSources(
  target: HistoricalMarketSource[],
  source: HistoricalMarketSource,
): void {
  if (!target.includes(source)) {
    target.push(source);
  }
}

function appendUniqueMergeReason(
  target: HistoricalMarketMergeReason[],
  reason: HistoricalMarketMergeReason,
): void {
  if (!target.includes(reason)) {
    target.push(reason);
  }
}

function applyHistoricalPolicyAdjustments(
  stablecoinId: string,
  prices: PricePoint[],
  source: HistoricalMarketSource = "coingecko",
): { prices: PricePoint[]; adjustments: HistoricalMarketPolicyAdjustment[] } {
  const policy = HISTORICAL_SOURCE_POLICIES[stablecoinId];
  if (!policy?.coinGecko?.abovePegExclusions?.length) {
    return { prices, adjustments: [] };
  }

  let filtered = prices;
  const adjustments: HistoricalMarketPolicyAdjustment[] = [];

  for (const exclusion of policy.coinGecko.abovePegExclusions) {
    const before = filtered.length;
    filtered = filtered.filter((point) => !(
      point.timestamp >= exclusion.from &&
      point.timestamp <= exclusion.to &&
      point.price > exclusion.maxPrice
    ));
    const removedPoints = before - filtered.length;
    if (removedPoints > 0) {
      adjustments.push({
        source,
        adjustment: "above-peg-clamp",
        removedPoints,
      });
    }
  }

  return { prices: filtered, adjustments };
}

function isTailStale(
  prices: PricePoint[],
  granularity: HistoricalMarketBackfillGranularity,
): boolean {
  if (prices.length === 0) return true;
  const latestTimestamp = prices[prices.length - 1]!.timestamp;
  const maxAgeSec = granularity === "hourly" ? 3 * DAY_SECONDS : 14 * DAY_SECONDS;
  return Math.floor(Date.now() / 1000) - latestTimestamp > maxAgeSec;
}

function isRecentCoverageSparse(
  prices: PricePoint[],
  granularity: HistoricalMarketBackfillGranularity,
): boolean {
  if (prices.length === 0) return true;
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = granularity === "hourly" ? 7 * DAY_SECONDS : 60 * DAY_SECONDS;
  const threshold = granularity === "hourly" ? 24 : 14;
  const recentPoints = prices.filter((point) => nowSec - point.timestamp <= windowSec);
  return recentPoints.length > 0 && recentPoints.length < threshold;
}

function isSpanCoverageSparse(
  prices: PricePoint[],
  granularity: HistoricalMarketBackfillGranularity,
): boolean {
  if (prices.length < 2) return prices.length === 0;
  const spanSec = prices[prices.length - 1]!.timestamp - prices[0]!.timestamp;
  if (spanSec <= 0) return false;
  const spanDays = spanSec / DAY_SECONDS;
  const density = prices.length / Math.max(spanDays, 1);
  return granularity === "hourly" ? density < 2 : density < 0.2;
}

export function collapsePricesToDailyTimestamps(prices: PricePoint[]): number[] {
  const byDay = new Map<string, number>();
  for (const point of prices) {
    const day = new Date(point.timestamp * 1000).toISOString().slice(0, 10);
    if (!byDay.has(day)) {
      byDay.set(day, point.timestamp);
    }
  }
  return Array.from(byDay.values()).sort((a, b) => a - b);
}

type CgChartFetchResult =
  | { ok: true; prices: PricePoint[] }
  | { ok: false; prices: []; reason: string; parseError?: string };

async function fetchCgChartPrices(
  path: string,
  coingeckoApiKey: string | null,
  signal?: AbortSignal,
): Promise<CgChartFetchResult> {
  const result = await fetchJsonWithRetry(
    cgUrl(path, coingeckoApiKey),
    { headers: cgHeaders({ "User-Agent": USER_AGENT }, coingeckoApiKey), signal },
    2,
    { timeoutMs: 30_000 },
  );
  if (!result) return { ok: false, prices: [], reason: "no-response" };
  if (result.response && !result.response.ok) {
    return { ok: false, prices: [], reason: `http-${result.response.status}` };
  }
  const parsed = CoinGeckoMarketChartSchema.safeParse(result.body);
  if (!parsed.success) {
    return { ok: false, prices: [], reason: "invalid-payload", parseError: parsed.error.message };
  }
  return {
    ok: true,
    prices: parsed.data.prices
      .filter(([, price]) => price > 0)
      .map(([timestampMs, price]) => ({ timestamp: Math.floor(timestampMs / 1000), price })),
  };
}

/** `null` when the history could not be read; an empty list is a completed read without prices. */
async function fetchCgPriceHistoryDaily(
  geckoId: string,
  range?: HistoricalMarketBackfillRange,
  vsCurrency = "usd",
  coingeckoApiKey: string | null = null,
  signal?: AbortSignal,
): Promise<PricePoint[] | null> {
  try {
    const startSec = range?.startSec ?? null;
    const endSec = range?.endSec ?? Math.floor(Date.now() / 1000);
    const path =
      startSec != null
        ? `/coins/${geckoId}/market_chart/range?vs_currency=${vsCurrency}&from=${startSec}&to=${endSec}&precision=full`
        : `/coins/${geckoId}/market_chart?vs_currency=${vsCurrency}&days=max`;
    const result = await fetchCgChartPrices(path, coingeckoApiKey, signal);
    if (!result.ok) {
      if (result.parseError !== undefined) {
        logWorkerEventArgs("api", "warn", "[backfill-pricing] CG market chart validation failed:", result.parseError);
      }
      return null;
    }
    return result.prices;
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEventArgs("api", "error", `[backfill-pricing] Failed to fetch CG daily price history for ${geckoId}/${vsCurrency}:`, err);
    return null;
  }
}

const MAX_INTRADAY_SAMPLE_GAP_SEC = 2 * 3600;

function isIntradayPair(previous: PricePoint, next: PricePoint): boolean {
  return next.timestamp > previous.timestamp && next.timestamp - previous.timestamp <= MAX_INTRADAY_SAMPLE_GAP_SEC;
}

export async function fetchCgPriceHistoryHourly(
  geckoId: string,
  range?: HistoricalMarketBackfillRange,
  vsCurrency = "usd",
  coingeckoApiKey: string | null = null,
  signal?: AbortSignal,
  requireIntraday = false,
  options?: {
    failedRanges?: HistoricalMarketFailedRange[];
    source?: "coingecko" | "coingecko-native";
  },
): Promise<PricePoint[] | null> {
  if (!isCoinGeckoHistoryAllowed(geckoId)) return [];
  const seen = new Map<number, number>();
  const HOURLY_EPOCH = Math.floor(new Date("2018-01-30T00:00:00Z").getTime() / 1000);
  const CHUNK_DAYS = 89;
  const CHUNK_SEC = CHUNK_DAYS * DAY_SECONDS;
  const startSec = Math.max(0, range?.startSec ?? Math.floor(new Date("2014-01-01T00:00:00Z").getTime() / 1000));
  const endSec = range?.endSec ?? Math.floor(Date.now() / 1000);
  const failedSource = options?.source ?? (vsCurrency.toLowerCase() === "usd" ? "coingecko" : "coingecko-native");

  if (startSec >= endSec) {
    return [];
  }

  const phaseOneEnd = Math.min(endSec, HOURLY_EPOCH);
  try {
    if (!requireIntraday && startSec < HOURLY_EPOCH) {
      await sleepWithSignal(RATE_LIMITS.COINGECKO_BACKFILL_MS, signal);
      const phaseOne = await fetchCgChartPrices(
        `/coins/${geckoId}/market_chart/range?vs_currency=${vsCurrency}&from=${startSec}&to=${phaseOneEnd}&precision=full`,
        coingeckoApiKey,
        signal,
      );
      if (!phaseOne.ok) {
        options?.failedRanges?.push({ source: failedSource, start: startSec, end: phaseOneEnd, reason: phaseOne.reason });
      } else {
        for (const { timestamp, price } of phaseOne.prices) {
          seen.set(timestamp, price);
        }
      }
    }
  } catch (err) {
    rethrowIfAborted(err, signal);
    options?.failedRanges?.push({
      source: failedSource,
      start: startSec,
      end: phaseOneEnd,
      reason: err instanceof SyntaxError ? "invalid-payload" : "fetch-error",
    });
    logWorkerEventArgs("api", "error", `[backfill-pricing] CG hourly phase-1 failed for ${geckoId}:`, err);
  }

  for (let chunkFrom = Math.max(HOURLY_EPOCH, startSec); chunkFrom < endSec; chunkFrom += CHUNK_SEC) {
    const chunkTo = Math.min(chunkFrom + CHUNK_SEC, endSec);
    try {
      await sleepWithSignal(RATE_LIMITS.COINGECKO_BACKFILL_MS, signal);
      const result = await fetchCgChartPrices(
        `/coins/${geckoId}/market_chart/range?vs_currency=${vsCurrency}&from=${chunkFrom}&to=${chunkTo}&precision=full`,
        coingeckoApiKey,
        signal,
      );
      if (!result.ok) {
        options?.failedRanges?.push({ source: failedSource, start: chunkFrom, end: chunkTo, reason: result.reason });
      } else {
        for (const { timestamp, price } of result.prices) {
          seen.set(timestamp, price);
        }
      }
    } catch (err) {
      rethrowIfAborted(err, signal);
      options?.failedRanges?.push({
        source: failedSource,
        start: chunkFrom,
        end: chunkTo,
        reason: err instanceof SyntaxError ? "invalid-payload" : "fetch-error",
      });
      logWorkerEventArgs("api", "error", `[backfill-pricing] CG hourly chunk failed for ${geckoId}/${vsCurrency} (${chunkFrom}-${chunkTo}):`, err);
    }
  }

  if (seen.size === 0 && !requireIntraday) {
    return fetchCgPriceHistoryDaily(geckoId, range, vsCurrency, coingeckoApiKey, signal);
  }

  const prices = dedupeAndSortPrices(
    [...seen.entries()].map(([timestamp, price]) => ({ timestamp, price })),
  );
  if (!requireIntraday) return prices;
  return prices.filter((point, index) =>
    (index > 0 && isIntradayPair(prices[index - 1]!, point)) ||
    (index + 1 < prices.length && isIntradayPair(point, prices[index + 1]!)),
  );
}

const DefiLlamaCoinChartPointSchema = z.object({
  timestamp: z.number(),
  price: z.number(),
});

const DefiLlamaCoinChartSchema = z.object({
  coins: z.record(z.string(), z.object({
    prices: z.array(z.unknown()),
  })),
});

const DEFILLAMA_CHART_MAX_SPAN_DAYS = 800;

type DlPriceChartPageResult =
  | { ok: true; prices: PricePoint[] }
  | { ok: false; failedRange: HistoricalMarketFailedRange };

async function fetchDlPriceChart(
  coinId: string,
  start: number,
  end?: number | null,
  signal?: AbortSignal,
): Promise<DlPriceChartPageResult> {
  const normalizedEnd = end ?? Math.floor(Date.now() / 1000);
  const spanDays = Math.max(1, Math.min(DEFILLAMA_CHART_MAX_SPAN_DAYS, Math.ceil((normalizedEnd - start) / DAY_SECONDS) + 1));
  const requestedEnd = Math.min(normalizedEnd, start + (spanDays - 1) * DAY_SECONDS);
  let lastHttpStatus: number | null = null;
  try {
    const result = await fetchJsonWithRetry<unknown>(
      `${DEFILLAMA_COINS}/chart/${coinId}?start=${start}&span=${spanDays}&period=1d`,
      { headers: { "User-Agent": USER_AGENT }, signal },
      1,
      {
        timeoutMs: 20_000,
        returnFinalResponse: true,
        throwOnFinalNetworkError: true,
        beforeRequest: () => {
          lastHttpStatus = null;
          return true;
        },
        onResponse: (response) => {
          lastHttpStatus = response.status;
        },
      },
    );
    if (!result?.response.ok) {
      const status = result?.response.status ?? lastHttpStatus;
      return {
        ok: false,
        failedRange: {
          source: "defillama",
          start,
          end: requestedEnd,
          reason: status != null ? `http-${status}` : "no-response",
        },
      };
    }
    const payload = DefiLlamaCoinChartSchema.safeParse(result.body);
    if (!payload.success) {
      const issue = payload.error.issues[0];
      logWorkerEventArgs("api", "warn",
        `[backfill-pricing] DL fallback chart validation failed for ${coinId}:`,
        issue ? `${issue.path.join(".") || "root"}: ${issue.message}` : "invalid payload");
      return {
        ok: false,
        failedRange: { source: "defillama", start, end: requestedEnd, reason: "invalid-payload" },
      };
    }
    const coinEntry = payload.data.coins[coinId];
    if (!coinEntry) {
      return { ok: true, prices: [] };
    }
    const rawPrices = coinEntry.prices;
    const validPrices = rawPrices.flatMap((point) => {
      const parsed = DefiLlamaCoinChartPointSchema.safeParse(point);
      return parsed.success ? [parsed.data] : [];
    });
    const admittedPrices = dedupeAndSortPrices(validPrices);
    if (rawPrices.length > 0 && admittedPrices.length === 0) {
      logWorkerEventArgs("api", "warn",
        `[backfill-pricing] DL fallback chart validation failed for ${coinId}:`,
        `all ${rawPrices.length} price row(s) unadmitted`);
      return {
        ok: false,
        failedRange: { source: "defillama", start, end: requestedEnd, reason: "invalid-payload" },
      };
    }
    return { ok: true, prices: admittedPrices };
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEventArgs("api", "error", `[backfill-pricing] DL fallback failed for ${coinId}:`, err);
    const reason = lastHttpStatus != null && (lastHttpStatus < 200 || lastHttpStatus >= 300)
      ? `http-${lastHttpStatus}`
      : err instanceof SyntaxError
        ? "invalid-payload"
        : "fetch-error";
    return {
      ok: false,
      failedRange: { source: "defillama", start, end: requestedEnd, reason },
    };
  }
}

async function fetchDlPriceChartBoundedRange(
  coinId: string,
  start: number,
  end: number | null,
  signal?: AbortSignal,
): Promise<{ prices: PricePoint[]; failedRanges: HistoricalMarketFailedRange[] }> {
  const normalizedEnd = end ?? Math.floor(Date.now() / 1000);
  const totalDays = Math.max(1, Math.ceil((normalizedEnd - start) / DAY_SECONDS) + 1);
  if (totalDays <= DEFILLAMA_CHART_MAX_SPAN_DAYS) {
    const page = await fetchDlPriceChart(coinId, start, end, signal);
    return page.ok
      ? { prices: page.prices, failedRanges: [] }
      : { prices: [], failedRanges: [page.failedRange] };
  }

  // Page bounded ranges longer than DefiLlama's 800-day chart window serially,
  // overlapping boundary days so dedupe leaves no silent truncation gap.
  const stepSec = (DEFILLAMA_CHART_MAX_SPAN_DAYS - 1) * DAY_SECONDS;
  const collected: PricePoint[] = [];
  const failedRanges: HistoricalMarketFailedRange[] = [];
  for (let chunkStart = start; chunkStart <= normalizedEnd; chunkStart += stepSec) {
    const chunkEnd = Math.min(normalizedEnd, chunkStart + stepSec);
    const page = await fetchDlPriceChart(coinId, chunkStart, chunkEnd, signal);
    if (page.ok) {
      collected.push(...page.prices);
    } else {
      failedRanges.push(page.failedRange);
    }
    if (chunkEnd >= normalizedEnd) break;
  }
  return { prices: dedupeAndSortPrices(collected), failedRanges };
}

export async function fetchMarketBackfillPriceSeries(
  meta: Pick<StablecoinMeta, "id"> & { flags: Pick<StablecoinMeta["flags"], "pegCurrency"> },
  geckoId: string,
  options?: {
    granularity?: HistoricalMarketBackfillGranularity;
    requireIntraday?: boolean;
    requireAdmittedNativeQuote?: boolean;
    seedCoinGeckoPrices?: PricePoint[];
    range?: HistoricalMarketBackfillRange;
    quote?: HistoricalMarketQuoteOptions;
    coingeckoApiKey?: string | null;
    signal?: AbortSignal;
  },
): Promise<HistoricalMarketPriceSeriesResult> {
  const granularity = options?.granularity ?? "hourly";
  const pegCurrency = options?.quote?.pegCurrency ?? meta.flags.pegCurrency;
  // Chart currency codes do not establish whether the CNY or CNH market supplied the conversion.
  const nativeQuoteCurrencies = options?.quote?.useNativePegQuote && pegCurrency.toUpperCase() !== "CNH"
    ? getNativePegQueryCurrencies(pegCurrency).filter((currency) =>
        !options.quote?.requireExactUnit || currency.toUpperCase() === pegCurrency.toUpperCase())
    : [];
  const quoteMode = nativeQuoteCurrencies.length > 0 ? "native-peg" : "usd";
  let quoteCurrency = nativeQuoteCurrencies[0] ?? "usd";
  const primarySource: HistoricalMarketSource = quoteMode === "native-peg" ? "coingecko-native" : "coingecko";
  const diagnostics: HistoricalMarketSourceDiagnostics = {
    granularity,
    quoteMode,
    quoteCurrency,
    sourcesUsed: [],
    mergeReasons: [],
    perSourceStats: [],
    policyAdjustments: [],
    finalPointCount: 0,
  };

  if (!isCoinGeckoHistoryAllowed(geckoId)) return { prices: null, diagnostics };
  let rawCgPrices = options?.seedCoinGeckoPrices ?? null;
  // CoinGecko native-peg charts never carry a dated FX clock or traded-pair
  // lineage, so replay callers that require admitted native quotes short-circuit
  // before issuing 89-day CoinGecko chunks.
  if (quoteMode === "native-peg" && rawCgPrices == null && options?.requireAdmittedNativeQuote) {
    diagnostics.perSourceStats.push(buildSeriesStats(primarySource, []));
    return { prices: null, diagnostics };
  }
  let cgFailedRanges: HistoricalMarketFailedRange[] = [];
  if (rawCgPrices == null) {
    const quoteCurrencyCandidates = quoteMode === "native-peg" ? nativeQuoteCurrencies : ["usd"];
    for (let index = 0; index < quoteCurrencyCandidates.length; index++) {
      const candidateCurrency = quoteCurrencyCandidates[index]!;
      const candidateFailedRanges: HistoricalMarketFailedRange[] = [];
      const candidatePrices = granularity === "daily"
        ? await fetchCgPriceHistoryDaily(geckoId, options?.range, candidateCurrency, options?.coingeckoApiKey ?? null, options?.signal)
        : await fetchCgPriceHistoryHourly(
            geckoId,
            options?.range,
            candidateCurrency,
            options?.coingeckoApiKey ?? null,
            options?.signal,
            options?.requireIntraday,
            { failedRanges: candidateFailedRanges, source: primarySource },
          );
      if (candidatePrices?.length || index === quoteCurrencyCandidates.length - 1) {
        rawCgPrices = candidatePrices;
        cgFailedRanges = candidateFailedRanges;
        quoteCurrency = candidateCurrency;
        diagnostics.quoteCurrency = candidateCurrency;
        break;
      }
    }
  }
  const cgAdjusted = applyHistoricalPolicyAdjustments(meta.id, dedupeAndSortPrices(rawCgPrices ?? []).map((point) => ({
    ...point,
    source: point.source ?? primarySource,
    sourceFamily: point.sourceFamily ?? "coingecko",
    ...(quoteMode === "native-peg" ? {
      nativeQuote: { currency: quoteCurrency.toUpperCase(), derivation: { kind: "conversion" as const, lineage: {} } },
    } : {}),
  })), primarySource);
  const cgPrices = cgAdjusted.prices;
  diagnostics.policyAdjustments.push(...cgAdjusted.adjustments);
  diagnostics.perSourceStats.push(buildSeriesStats(primarySource, cgPrices));

  let mergedPrices = cgPrices;
  let shouldMergeDefiLlama = false;
  if (quoteMode === "usd" && cgPrices.length === 0) {
    appendUniqueMergeReason(diagnostics.mergeReasons, rawCgPrices == null ? "coingecko-unavailable" : "coingecko-empty");
    shouldMergeDefiLlama = true;
  } else if (quoteMode === "usd") {
    if (isTailStale(cgPrices, granularity)) {
      appendUniqueMergeReason(diagnostics.mergeReasons, "coingecko-tail-stale");
      shouldMergeDefiLlama = true;
    }
    if (isRecentCoverageSparse(cgPrices, granularity)) {
      appendUniqueMergeReason(diagnostics.mergeReasons, "coingecko-recent-sparse");
      shouldMergeDefiLlama = true;
    }
    if (isSpanCoverageSparse(cgPrices, granularity)) {
      appendUniqueMergeReason(diagnostics.mergeReasons, "coingecko-span-sparse");
      shouldMergeDefiLlama = true;
    }
  }

  const mergedByTimestamp = new Map<number, { point: PricePoint; source: HistoricalMarketSource }>();
  for (const point of cgPrices) {
    mergedByTimestamp.set(point.timestamp, { point, source: primarySource });
  }

  const dlFailedRanges: HistoricalMarketFailedRange[] = [];
  if (shouldMergeDefiLlama) {
    const coinId = `coingecko:${geckoId}`;
    const twoYearsAgo = Math.floor(Date.now() / 1000) - (2 * 365 * DAY_SECONDS);
    const fourYearsAgo = twoYearsAgo - (2 * 365 * DAY_SECONDS);
    const rangeStart = options?.range?.startSec ?? null;
    const rangeEnd = options?.range?.endSec ?? null;
    const dlRawPrices: PricePoint[] = [];
    if (rangeStart != null || rangeEnd != null) {
      const bounded = await fetchDlPriceChartBoundedRange(coinId, rangeStart ?? fourYearsAgo, rangeEnd, options?.signal);
      dlRawPrices.push(...bounded.prices);
      dlFailedRanges.push(...bounded.failedRanges);
    } else {
      for (const pageStart of [fourYearsAgo, twoYearsAgo]) {
        const page = await fetchDlPriceChart(coinId, pageStart, null, options?.signal);
        if (page.ok) dlRawPrices.push(...page.prices);
        else dlFailedRanges.push(page.failedRange);
      }
    }
    const dlPrices = dedupeAndSortPrices(dlRawPrices);
    // DefiLlama mirrors the same corrupted CoinGecko history, so the policy must
    // hold for the series that is actually returned, not only the CG leg.
    const dlAdjusted = applyHistoricalPolicyAdjustments(meta.id, dlPrices, "defillama");
    diagnostics.perSourceStats.push(buildSeriesStats("defillama", dlAdjusted.prices));
    diagnostics.policyAdjustments.push(...dlAdjusted.adjustments);
    for (const point of dlAdjusted.prices) {
      // Preserve CoinGecko midnight points instead of overwriting them with
      // DefiLlama's coingecko: mirror, and carry the shared sourceFamily so
      // extraction and provenance do not treat the mirror as independent.
      if (!mergedByTimestamp.has(point.timestamp)) {
        mergedByTimestamp.set(point.timestamp, {
          point: { ...point, source: "defillama", sourceFamily: "coingecko" },
          source: "defillama",
        });
      }
    }
  }
  const allFailedRanges = [...cgFailedRanges, ...dlFailedRanges];
  if (allFailedRanges.length > 0) {
    diagnostics.failedRanges = allFailedRanges;
  }

  const mergedEntries = [...mergedByTimestamp.values()].sort(
    (left, right) => left.point.timestamp - right.point.timestamp,
  );
  mergedPrices = mergedEntries.map((entry) => entry.point);
  const survivingSources = new Set(mergedEntries.map((entry) => entry.source));
  if (survivingSources.has("defillama")) {
    appendUniqueSources(diagnostics.sourcesUsed, "defillama");
  }
  if (survivingSources.has(primarySource)) {
    appendUniqueSources(diagnostics.sourcesUsed, primarySource);
  }

  diagnostics.finalPointCount = mergedPrices.length;
  return {
    prices: mergedPrices.length > 0 ? mergedPrices : null,
    diagnostics,
  };
}
