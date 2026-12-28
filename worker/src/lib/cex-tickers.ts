/**
 * Direct CEX ticker clients for Binance, Kraken, Bitstamp, and Coinbase.
 * All use free, unauthenticated public APIs.
 */

import {
  BINANCE_MARKETS,
  BITSTAMP_MARKETS,
  CEX_PROVIDER_AUDIT_CONFIG,
  COINBASE_PRODUCTS,
  KRAKEN_MARKETS,
} from "@shared/lib/pricing-provider-config";
import { isUnsignedDecimalLiteral } from "@shared/lib/decimal-literal";
import { CEX_MAX_BID_ASK_SPREAD_BPS, CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC } from "@shared/lib/pricing-source-policy";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { isRecord } from "@shared/lib/type-guards";
import { sleepWithSignal, throwIfAborted } from "./abort";
import { USER_AGENT } from "./constants";
import { fetchJsonWithRetry, fetchTextWithRetry, resolveRateLimitDelayMs } from "./fetch-retry";
import { mapWithConcurrency } from "./concurrency";
import {
  endpointLabel,
  errorClassFor,
  errorMessageFor,
  responseSnippet,
  type PricingProviderAttemptDiagnostic,
  type PricingProviderRejectionReason,
} from "./pricing-provider-diagnostics";
import type { FetcherOutcome } from "./fetcher-result";
import {
  isEnvironmentBlockHttpStatus,
  readProviderAvailability,
  recordProviderEnvironmentAvailable,
  recordProviderEnvironmentBlocked,
} from "./pricing-provider-runtime-state";
import { logWorkerEvent } from "./structured-log";
import { validatePricingSourceFreshness } from "./pricing-source-freshness";

const CEX_REQUEST_TIMEOUT_MS = 10_000;
const CEX_REQUEST_RETRIES = 1;
const COINBASE_PRODUCT_FETCH_CONCURRENCY = 1;
// Coinbase public REST enforces 10 req/s per IP (15 burst, lazy-fill token bucket)
// across shared Worker egress; 1000ms serial spacing caps our rate at <= 1 req/s
// (at most one Pharos request per 1s refill window).
const COINBASE_REQUEST_INTERVAL_MS = 1_000;
const COINBASE_RATE_LIMIT_COOLDOWN_MS = 3_000;
const COINBASE_MAX_RETRY_DELAY_MS = 10_000;
const KRAKEN_TICKER_ENDPOINT = "api.kraken.com/0/public/Ticker";
const KRAKEN_DEPTH_ENDPOINT = "api.kraken.com/0/public/Depth";
// Kraken `/0/public/Depth` rejects multi-pair queries and rate-limits by IP;
// 250ms serial spacing caps the configured depth sweep at <= 4 req/s on 1 connection.
const KRAKEN_DEPTH_REQUEST_INTERVAL_MS = 250;
const KRAKEN_DEPTH_RATE_LIMIT_COOLDOWN_MS = 2_000;
const BITSTAMP_TICKER_ENDPOINT = "www.bitstamp.net/api/v2/ticker/";
const COINBASE_TICKER_ENDPOINT = "api.exchange.coinbase.com/products/{product}/ticker";
const COINBASE_BOOK_ENDPOINT = "api.exchange.coinbase.com/products/{product}/book";
const COINBASE_V3_BOOK_BASE_URL = "https://api.coinbase.com/api/v3/brokerage/market/product_book";
const COINBASE_V3_BOOK_ENDPOINT = "api.coinbase.com/api/v3/brokerage/market/product_book";
const COINBASE_ROTATION_BUCKET_SEC = 900;
const KRAKEN_INVALID_PAIR_RE = /(?:unknown|invalid) asset pair/i;
const BINANCE_TICKER_URLS = [
  "https://data-api.binance.vision/api/v3/ticker/price",
  "https://api.binance.com/api/v3/ticker/price",
] as const;

export interface BinancePriceBatch {
  prices: Map<string, number>;
  diagnostics: PricingProviderAttemptDiagnostic[];
}

export type BinancePriceOutcome = FetcherOutcome<BinancePriceBatch>;

export interface BinanceFetchSession {
  outcome?: Promise<BinancePriceOutcome>;
}

export function createBinanceFetchSession(): BinanceFetchSession {
  return {};
}
export function parseCexPrice(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!isUnsignedDecimalLiteral(trimmed)) return null;

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

const BINANCE_PAIR_TO_MARKET = new Map<string, (typeof BINANCE_MARKETS)[number]>(
  BINANCE_MARKETS.map((market) => [market.pair, market]),
);
const KRAKEN_RESPONSE_KEY_TO_SYMBOL = new Map<string, string>(
  KRAKEN_MARKETS.flatMap((market) => market.responseKeys.map((key) => [key, market.symbol] as const)),
);
const BITSTAMP_PAIR_TO_MARKET = new Map<string, (typeof BITSTAMP_MARKETS)[number]>(
  BITSTAMP_MARKETS.map((market) => [market.pair, market]),
);

export const BINANCE_KNOWN_SYMBOLS: readonly string[] = [
  ...new Set(BINANCE_MARKETS.map((market) => market.symbol)),
].sort();
export const KRAKEN_KNOWN_SYMBOLS: readonly string[] = [
  ...new Set(KRAKEN_MARKETS.map((market) => market.symbol)),
].sort();
export const BITSTAMP_KNOWN_SYMBOLS: readonly string[] = [
  ...new Set(BITSTAMP_MARKETS.map((market) => market.symbol)),
].sort();
export const COINBASE_KNOWN_SYMBOLS: readonly string[] = [
  ...new Set(COINBASE_PRODUCTS.map((product) => product.symbol)),
].sort();

function isBinanceProviderBlocked(diagnostics: readonly PricingProviderAttemptDiagnostic[]): boolean {
  return diagnostics.length > 0 && diagnostics.every((diagnostic) => isEnvironmentBlockHttpStatus(diagnostic.status));
}

/** A book's top bid and ask as published, before any binary rounding. */
export type CexBidAsk = readonly [bid: string, ask: string];

function midpointFromBidAsk(
  bid: unknown,
  ask: unknown,
): { midpoint: number; wideSpread: boolean; bidAsk: CexBidAsk } | null {
  const parsedBid = parseCexPrice(bid);
  const parsedAsk = parseCexPrice(ask);
  if (parsedBid == null || parsedAsk == null) {
    return null;
  }
  const midpoint = (parsedBid + parsedAsk) / 2;
  return {
    midpoint,
    bidAsk: [String(bid).trim(), String(ask).trim()],
    // A crossed book (ask below bid) is as unusable as a wide one.
    wideSpread: parsedAsk < parsedBid || ((parsedAsk - parsedBid) / midpoint) * 10_000 > CEX_MAX_BID_ASK_SPREAD_BPS,
  };
}

function incrementRejectionReason(
  counts: Partial<Record<PricingProviderRejectionReason, number>> | undefined,
  reason: PricingProviderRejectionReason,
): void {
  if (!counts) return;
  counts[reason] = (counts[reason] ?? 0) + 1;
}

interface TickerRowOptions<T> {
  quoteBasisBySymbol?: Map<string, "bid-ask-midpoint" | "last-trade">;
  observedAtBySymbol?: Map<string, number>;
  getObservedAt?: (row: T) => number | null;
  rejectionReasonCounts?: Partial<Record<PricingProviderRejectionReason, number>>;
  onWideSpread?: (symbol: string) => void;
}

function applyTickerRows<T>(
  rows: Iterable<T>,
  results: Map<string, number>,
  resolveSymbol: (row: T) => string | undefined,
  getBid: (row: T) => unknown,
  getAsk: (row: T) => unknown,
  getLastTrade: (row: T) => unknown,
  options: TickerRowOptions<T> = {},
): void {
  for (const row of rows) {
    const symbol = resolveSymbol(row);
    if (!symbol) continue;

    const quote = midpointFromBidAsk(getBid(row), getAsk(row));
    if (quote?.wideSpread) {
      incrementRejectionReason(options.rejectionReasonCounts, "wide-spread");
      options.onWideSpread?.(symbol);
      continue;
    }
    const lastTrade = parseCexPrice(getLastTrade(row));
    const price = quote?.midpoint ?? lastTrade;
    if (price != null) {
      results.set(symbol, price);
      options.quoteBasisBySymbol?.set(symbol, quote ? "bid-ask-midpoint" : "last-trade");
      const { observedAtBySymbol, getObservedAt } = options;
      if (observedAtBySymbol && getObservedAt) {
        const observedAt = getObservedAt(row);
        if (observedAt != null) {
          observedAtBySymbol.set(symbol, observedAt);
        } else {
          observedAtBySymbol.delete(symbol);
        }
      }
    }
  }
}

function wideSpreadDiagnostic(
  source: "kraken" | "bitstamp" | "coinbase",
  endpoint: string,
  rejectionCount: number,
  success: boolean,
  status: number | null,
): PricingProviderAttemptDiagnostic {
  return {
    source,
    stage: "primary",
    endpoint,
    status,
    ok: true,
    success,
    rejectionReasonCounts: { "wide-spread": rejectionCount },
  };
}

function parseBitstampTimestamp(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function parseCoinbaseTime(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const sec = Math.floor(ms / 1000);
  return sec > 0 ? sec : null;
}

function createCexRequestPacer(
  intervalMs: number,
  rateLimitCooldownMs: number,
  maxRetryDelayMs: number,
  signal?: AbortSignal,
) {
  let nextRequestAtMs = 0;
  return {
    wait: async () => {
      const waitMs = nextRequestAtMs - Date.now();
      if (waitMs > 0) await sleepWithSignal(waitMs, signal);
      throwIfAborted(signal);
      nextRequestAtMs = Date.now() + intervalMs;
    },
    onResponse: (response: Response) => {
      if (response.status === 429) {
        const cooldownMs = resolveRateLimitDelayMs(response, rateLimitCooldownMs, maxRetryDelayMs);
        nextRequestAtMs = Math.max(nextRequestAtMs, Date.now() + cooldownMs);
      } else if (response.ok) {
        nextRequestAtMs = Date.now() + intervalMs;
      }
    },
  };
}

async function fetchCexJson<T>(
  url: string,
  signal?: AbortSignal,
  options?: {
    onResponse?: (response: Response) => void;
    maxRetryDelayMs?: number;
    retries?: number;
  },
): Promise<{ payload: T | null; transportOk: boolean; status: number | null; retryAfterSec?: number }> {
  let responseStatus: number | null = null;
  let retryAfterSec: number | undefined;
  const result = await fetchJsonWithRetry<T>(
    url,
    {
      signal,
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    },
    options?.retries ?? CEX_REQUEST_RETRIES,
    {
      timeoutMs: CEX_REQUEST_TIMEOUT_MS,
      maxRetryDelayMs: options?.maxRetryDelayMs,
      onResponse: (response) => {
        responseStatus = response.status;
        if (response.status === 429) {
          const parsedRetryAfter = parseRetryAfterSeconds(response.headers?.get?.("Retry-After"), {
            allowNumericPrefix: true,
            numericRounding: "floor",
          });
          retryAfterSec = parsedRetryAfter != null && parsedRetryAfter > 0 ? parsedRetryAfter : undefined;
        } else {
          retryAfterSec = undefined;
        }
        options?.onResponse?.(response);
      },
    },
  );
  if (!result?.response.ok) {
    return {
      payload: null,
      transportOk: false,
      status: result?.response.status ?? responseStatus,
      ...(retryAfterSec != null ? { retryAfterSec } : {}),
    };
  }
  return { payload: result.body, transportOk: true, status: result.response.status };
}

async function fetchBinanceTickerUrl(
  url: string,
  signal?: AbortSignal,
): Promise<{ prices: Map<string, number>; diagnostic: PricingProviderAttemptDiagnostic }> {
  const results = new Map<string, number>();
  const endpoint = endpointLabel(url);
  let diagnostic: PricingProviderAttemptDiagnostic = {
    source: "binance",
    stage: "primary",
    endpoint,
    status: null,
    ok: false,
    success: false,
  };

  // On HTTP failures we do not retry the same host; the caller immediately
  // advances through the Binance host cascade. Only thrown transport failures
  // receive the bounded same-host retry policy.
  try {
    const fetched = await fetchTextWithRetry(
      url,
      {
        signal,
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      },
      CEX_REQUEST_RETRIES,
      {
        timeoutMs: CEX_REQUEST_TIMEOUT_MS,
        maxResponseBytes: 4 * 1024 * 1024,
        returnFinalResponse: true,
        retryMode: "network-only",
        throwOnFinalNetworkError: true,
      },
    );
    if (!fetched) return { prices: results, diagnostic };
    const response = fetched.response;

    diagnostic = {
      source: "binance",
      stage: "primary",
      endpoint,
      status: response.status,
      ok: response.ok,
      success: false,
    };

    if (!response.ok) {
      diagnostic.snippet = responseSnippet(fetched.body);
      return { prices: results, diagnostic };
    }

    const payload = JSON.parse(fetched.body) as unknown;
    if (!Array.isArray(payload)) {
      diagnostic.errorClass = "invalid-shape";
      diagnostic.errorMessage = "Expected Binance ticker response to be an array";
      return { prices: results, diagnostic };
    }

    diagnostic.responseRowCount = payload.length;
    let invalidRows = 0;
    for (const ticker of payload) {
      if (!isRecord(ticker) || typeof ticker.symbol !== "string") {
        invalidRows++;
        continue;
      }
      const market = BINANCE_PAIR_TO_MARKET.get(ticker.symbol);
      const price = parseCexPrice(ticker.price);
      if (price == null) {
        invalidRows++;
        continue;
      }
      if (!market) continue;

      results.set(market.symbol, price);
    }

    if (invalidRows) diagnostic.rejectionReasonCounts = { "invalid-shape": invalidRows };
    diagnostic.matchedCount = results.size;
    diagnostic.success = results.size > 0;
    return { prices: results, diagnostic };
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    diagnostic = {
      source: "binance",
      stage: "primary",
      endpoint,
      status: null,
      ok: false,
      success: false,
      errorClass: errorClassFor(err),
      errorMessage: errorMessageFor(err),
    };
    logWorkerEvent({ scope: "lib", level: "warn", event: "cex_binance_fetch_failed", message: "Binance ticker fetch failed", provider: "binance", error: err, metadata: { endpoint } });
  }

  return { prices: results, diagnostic };
}

export async function fetchBinancePricesDetailed(
  signal?: AbortSignal,
  options?: { hostLimit?: number },
): Promise<BinancePriceOutcome> {
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const urls = options?.hostLimit == null
    ? BINANCE_TICKER_URLS
    : BINANCE_TICKER_URLS.slice(0, Math.max(1, options.hostLimit));
  for (const url of urls) {
    const { prices, diagnostic } = await fetchBinanceTickerUrl(url, signal);
    diagnostics.push(diagnostic);
    if (diagnostic.success) {
      return { kind: "ok", value: { prices, diagnostics } };
    }
  }
  const emptyPrices = new Map<string, number>();
  if (isBinanceProviderBlocked(diagnostics)) {
    return { kind: "blocked", value: { prices: emptyPrices, diagnostics } };
  }
  const allOkTransport = diagnostics.every((d) => d.ok === true);
  if (allOkTransport && diagnostics.length > 0) {
    return { kind: "no-data", value: { prices: emptyPrices, diagnostics } };
  }
  const firstError = diagnostics.find((d) => d.errorMessage) ?? diagnostics.find((d) => !d.ok);
  const reason =
    firstError?.errorMessage ?? (firstError?.status != null ? `HTTP ${firstError.status}` : "all Binance hosts failed");
  return { kind: "upstream-error", value: { prices: emptyPrices, diagnostics }, reason };
}

/**
 * One row per proven block status, so mixed hosts stay distinguishable while probes are deferred.
 * An unproven host set yields a null status. The legacy scalar only informs the message, because
 * downstream reviews read `status` as evidence.
 */
function suppressedBinanceOutcome(decision: {
  blockedStatus: number | null;
  blockedStatuses: number[] | null;
  nextProbeAt: number | null;
}): BinancePriceOutcome {
  const unprovenNote = decision.blockedStatuses == null
    ? ` (host statuses unknown, last recorded ${decision.blockedStatus ?? "none"})`
    : "";
  return {
    kind: "blocked",
    value: {
      prices: new Map(),
      diagnostics: (decision.blockedStatuses ?? [null]).map((status) => ({
        source: "binance",
        stage: "health-probe",
        endpoint: "binance:environment-ttl",
        status,
        ok: false,
        success: false,
        errorClass: "environment-blocked",
        errorMessage: (decision.nextProbeAt == null
          ? "Binance unavailable from this runtime environment"
          : `Binance environment probe deferred until ${decision.nextProbeAt}`) + unprovenNote,
        rejectionReasonCounts: { blocked: 1 },
      })),
    },
  };
}

/**
 * Invocation-scoped Binance access. A shared session prevents the primary
 * consensus and pending-depeg follow-through from issuing the same request
 * twice, while durable environment state suppresses predictable 403/451
 * responses until the next bounded probe.
 */
export function fetchBinancePricesForRun(
  db: D1Database,
  session: BinanceFetchSession,
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<BinancePriceOutcome> {
  if (session.outcome) return session.outcome;

  session.outcome = (async () => {
    const decision = await readProviderAvailability(db, "binance", nowSec);
    if (!decision.shouldFetch) return suppressedBinanceOutcome(decision);

    // Probe all configured hosts during recovery too so a geo-blocked primary
    // host never permanently locks out a healthy secondary host.
    const outcome = await fetchBinancePricesDetailed(signal);
    if (outcome.kind === "blocked") {
      // A blocked outcome means every host answered 403 or 451.
      const statuses = outcome.value.diagnostics.flatMap((diagnostic) => diagnostic.status ?? []);
      await recordProviderEnvironmentBlocked(db, "binance", statuses, nowSec);
    } else if (outcome.kind === "ok" || outcome.kind === "no-data") {
      await recordProviderEnvironmentAvailable(db, "binance", nowSec);
    }
    return outcome;
  })();

  return session.outcome;
}

export interface KrakenDepthTimestamps {
  bidObservedAt: number;
  askObservedAt: number;
  observedAt: number;
}

export type CexSymbolRejectionReason =
  | "stale"
  | "wide-spread"
  | "missing"
  | "invalid-shape"
  | "missing-liquidity"
  | "upstream-error";

export interface CexTickerBatch {
  prices: Map<string, number>;
  /** Decimal sides behind each clocked Kraken or direct-USD Bitstamp midpoint, for exact guards only. */
  bidAskBySymbol?: Map<string, CexBidAsk>;
  quoteBasisBySymbol?: Map<string, "bid-ask-midpoint" | "last-trade">;
  observedAtBySymbol: Map<string, number>;
  depthTimestampsBySymbol?: Map<string, KrakenDepthTimestamps>;
  rejectionReasonBySymbol?: Map<string, CexSymbolRejectionReason>;
  diagnostics: PricingProviderAttemptDiagnostic[];
}

export interface CoinbaseQuoteBatch extends CexTickerBatch {
  quoteAssetBySymbol: Map<string, "USD" | "USDC">;
  clockBySymbol: Map<string, "book" | "trade">;
}

type KrakenDepthValidationResult =
  | { ok: true; price: number; bidAsk: CexBidAsk; observedAt: number; bidObservedAt: number; askObservedAt: number }
  | { ok: false; reason: PricingProviderRejectionReason; bidObservedAt?: number; askObservedAt?: number };

function parseKrakenDepthTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function validateKrakenDepthBook(
  result: unknown,
  responseKeys: readonly string[],
): KrakenDepthValidationResult {
  if (!isRecord(result)) return { ok: false, reason: "invalid-shape" };
  const matchingKey = responseKeys.find((key) => key in result);
  const book = matchingKey ? result[matchingKey] : undefined;
  if (!isRecord(book)) return { ok: false, reason: "missing-quote" };

  const topBid: unknown = Array.isArray(book.bids) ? book.bids[0] : undefined;
  const topAsk: unknown = Array.isArray(book.asks) ? book.asks[0] : undefined;
  if (!Array.isArray(topBid) || !Array.isArray(topAsk)) return { ok: false, reason: "missing-quote" };

  const bidTs = parseKrakenDepthTimestamp(topBid[2]);
  const askTs = parseKrakenDepthTimestamp(topAsk[2]);
  const tsMeta = bidTs != null && askTs != null ? { bidObservedAt: bidTs, askObservedAt: askTs } : {};

  const quote = midpointFromBidAsk(topBid[0], topAsk[0]);
  if (!quote || !Number.isFinite(quote.midpoint)) return { ok: false, reason: "invalid-shape", ...tsMeta };
  if (quote.wideSpread) return { ok: false, reason: "wide-spread", ...tsMeta };

  if (bidTs == null || askTs == null) return { ok: false, reason: "invalid-shape" };

  const observedAt = Math.min(bidTs, askTs);
  const newestAt = Math.max(bidTs, askTs);
  const nowSec = Math.floor(Date.now() / 1000);
  // Reject future skew on either top-of-book side before judging staleness by the older level.
  const newestFreshness = validatePricingSourceFreshness({
    source: "kraken",
    observedAt: newestAt,
    observedAtMode: "upstream",
    nowSec,
    requireObservedAt: true,
    maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
  });
  if (!newestFreshness.accepted) {
    return { ok: false, reason: newestFreshness.reason === "stale_observed_at" ? "stale" : "invalid-shape", ...tsMeta };
  }
  const freshness = validatePricingSourceFreshness({
    source: "kraken",
    observedAt,
    observedAtMode: "upstream",
    nowSec,
    requireObservedAt: true,
    maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
  });
  if (!freshness.accepted || freshness.observedAt == null) {
    return {
      ok: false,
      reason: !freshness.accepted && freshness.reason === "stale_observed_at" ? "stale" : "invalid-shape",
      ...tsMeta,
    };
  }
  return { ok: true, price: quote.midpoint, bidAsk: quote.bidAsk, observedAt: freshness.observedAt, bidObservedAt: bidTs, askObservedAt: askTs };
}

function mapProviderRejectionToSymbolReason(reason: PricingProviderRejectionReason): CexSymbolRejectionReason {
  if (reason === "stale") return "stale";
  if (reason === "wide-spread") return "wide-spread";
  if (reason === "missing-quote") return "missing";
  if (reason === "missing-liquidity") return "missing-liquidity";
  if (reason === "invalid-shape") return "invalid-shape";
  return "upstream-error";
}

function isKrakenInvalidPairError(errors: readonly string[]): boolean {
  return errors.length > 0 && errors.every((entry) => KRAKEN_INVALID_PAIR_RE.test(entry));
}

export async function fetchKrakenPrices(
  symbols: string[],
  signal?: AbortSignal,
): Promise<FetcherOutcome<CexTickerBatch>> {
  const prices = new Map<string, number>();
  const observedAtBySymbol = new Map<string, number>();
  const bidAskBySymbol = new Map<string, CexBidAsk>();
  const depthTimestampsBySymbol = new Map<string, KrakenDepthTimestamps>();
  const rejectionReasonBySymbol = new Map<string, CexSymbolRejectionReason>();
  const tickerRejectionReasons: Partial<Record<PricingProviderRejectionReason, number>> = {};
  // The batch Ticker response has no upstream timestamp (last-trade fallback stays
  // undated). Reviewed `clockedDepth` markets read `/0/public/Depth?count=1`
  // exclusively and never fall back to `/0/public/Ticker` or local fetch time.
  const quoteBasisBySymbol = new Map<string, "bid-ask-midpoint" | "last-trade">();
  const value: CexTickerBatch = {
    prices,
    bidAskBySymbol,
    quoteBasisBySymbol,
    observedAtBySymbol,
    depthTimestampsBySymbol,
    rejectionReasonBySymbol,
    diagnostics: [],
  };
  const requestedMarkets = KRAKEN_MARKETS.filter((market) => symbols.includes(market.symbol));
  if (requestedMarkets.length === 0) return { kind: "no-data", value };

  const depthMarkets = requestedMarkets.filter((market) => "clockedDepth" in market && market.clockedDepth);
  const tickerMarkets = requestedMarkets.filter((market) => !("clockedDepth" in market && market.clockedDepth));

  let transportAttempts = 0;
  let transportFailures = 0;
  let lastFailureReason: string | undefined;

  if (tickerMarkets.length > 0) {
    let lastTickerStatus: number | null = null;
    const fetchTickerChunk = async (chunk: typeof tickerMarkets): Promise<void> => {
      if (chunk.length === 0) return;
      transportAttempts++;
      const requestedPairs = chunk.map((market) => market.requestPair);
      try {
        const { payload, transportOk, status } = await fetchCexJson<{
          error?: string[];
          result?: Record<string, { a?: string[]; b?: string[]; c?: string[] }>;
        }>(`https://api.kraken.com/0/public/Ticker?pair=${requestedPairs.join(",")}`, signal);
        if (status != null) lastTickerStatus = status;
        if (!transportOk || !payload) {
          transportFailures++;
          lastFailureReason ??= "Kraken ticker HTTP error";
          for (const market of chunk) rejectionReasonBySymbol.set(market.symbol, "upstream-error");
          value.diagnostics.push({
            source: "kraken",
            stage: "primary",
            endpoint: KRAKEN_TICKER_ENDPOINT,
            status,
            ok: false,
            success: false,
            candidateCount: chunk.length,
            resolvedCount: 0,
            rejectionReasonCounts: { [status != null ? "non-ok" : "upstream-error"]: 1 },
            errorClass: status != null ? "http_error" : "upstream_error",
          });
          return;
        }
        if (Array.isArray(payload.error) && payload.error.length > 0) {
          if (isKrakenInvalidPairError(payload.error)) {
            if (chunk.length === 1) {
              const badMarket = chunk[0]!;
              rejectionReasonBySymbol.set(badMarket.symbol, "missing");
              incrementRejectionReason(tickerRejectionReasons, "missing-quote");
              logWorkerEvent({
                scope: "lib",
                level: "warn",
                event: "cex_kraken_invalid_pair",
                message: "Kraken ticker pair rejected as unknown/invalid",
                provider: "kraken",
                metadata: { pair: badMarket.requestPair, symbol: badMarket.symbol, errors: payload.error },
              });
              return;
            }
            const mid = Math.floor(chunk.length / 2);
            await fetchTickerChunk(chunk.slice(0, mid));
            await fetchTickerChunk(chunk.slice(mid));
            return;
          }
          transportFailures++;
          lastFailureReason ??= payload.error.join("; ");
          for (const market of chunk) rejectionReasonBySymbol.set(market.symbol, "upstream-error");
          logWorkerEvent({ scope: "lib", level: "warn", event: "cex_kraken_api_error", message: "Kraken ticker API returned an error", provider: "kraken", metadata: { errors: payload.error } });
          value.diagnostics.push({
            source: "kraken",
            stage: "primary",
            endpoint: KRAKEN_TICKER_ENDPOINT,
            status,
            ok: false,
            success: false,
            candidateCount: chunk.length,
            resolvedCount: 0,
            rejectionReasonCounts: { "upstream-error": 1 },
            errorClass: "api_error",
          });
          return;
        }

        const allowedTickerSymbols = new Set<string>(chunk.map((market) => market.symbol));
        applyTickerRows(
          Object.entries(payload.result ?? {}),
          prices,
          ([responseKey]) => {
            const symbol = KRAKEN_RESPONSE_KEY_TO_SYMBOL.get(responseKey);
            return symbol && allowedTickerSymbols.has(symbol) ? symbol : undefined;
          },
          ([, market]) => market.b?.[0],
          ([, market]) => market.a?.[0],
          ([, market]) => market.c?.[0],
          {
            rejectionReasonCounts: tickerRejectionReasons,
            quoteBasisBySymbol,
            onWideSpread: (symbol) => {
              rejectionReasonBySymbol.set(symbol, "wide-spread");
            },
          },
        );
        for (const market of chunk) {
          if (!prices.has(market.symbol) && !rejectionReasonBySymbol.has(market.symbol)) {
            rejectionReasonBySymbol.set(market.symbol, "missing");
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
        transportFailures++;
        lastFailureReason ??= errorMessageFor(err);
        for (const market of chunk) rejectionReasonBySymbol.set(market.symbol, "upstream-error");
        logWorkerEvent({ scope: "lib", level: "warn", event: "cex_kraken_fetch_failed", message: "Kraken ticker fetch failed", provider: "kraken", error: err });
      }
    };

    await fetchTickerChunk(tickerMarkets);

    const wideSpreadCount = tickerRejectionReasons["wide-spread"] ?? 0;
    const missingPairCount = tickerRejectionReasons["missing-quote"] ?? 0;
    if (wideSpreadCount > 0 && missingPairCount === 0) {
      value.diagnostics.push(
        wideSpreadDiagnostic("kraken", KRAKEN_TICKER_ENDPOINT, wideSpreadCount, prices.size > 0, lastTickerStatus),
      );
    } else if (missingPairCount > 0) {
      value.diagnostics.push({
        source: "kraken",
        stage: "primary",
        endpoint: KRAKEN_TICKER_ENDPOINT,
        status: lastTickerStatus,
        ok: true,
        success: prices.size > 0,
        candidateCount: tickerMarkets.length,
        resolvedCount: tickerMarkets.filter((market) => prices.has(market.symbol)).length,
        rejectionReasonCounts: tickerRejectionReasons,
      });
    }
  }

  if (depthMarkets.length > 0) {
    const depthRejectionReasons: Partial<Record<PricingProviderRejectionReason, number>> = {};
    let depthResolved = 0;
    let depthTransportErrors = 0;
    let lastDepthStatus: number | null = null;
    let depthErrorClass: string | undefined;
    const pacer = createCexRequestPacer(
      KRAKEN_DEPTH_REQUEST_INTERVAL_MS,
      KRAKEN_DEPTH_RATE_LIMIT_COOLDOWN_MS,
      COINBASE_MAX_RETRY_DELAY_MS,
      signal,
    );

    for (const market of depthMarkets) {
      await pacer.wait();
      transportAttempts++;

      try {
        const { payload, transportOk, status } = await fetchCexJson<{
          error?: string[];
          result?: Record<string, unknown>;
        }>(`https://api.kraken.com/0/public/Depth?pair=${market.requestPair}&count=1`, signal, {
          onResponse: pacer.onResponse,
          maxRetryDelayMs: COINBASE_MAX_RETRY_DELAY_MS,
        });
        if (status != null) lastDepthStatus = status;

        if (!transportOk || !payload) {
          transportFailures++;
          depthTransportErrors++;
          lastFailureReason ??= status != null ? `Kraken depth HTTP ${status}` : "Kraken depth HTTP error";
          depthErrorClass ??= status != null ? "http_error" : "upstream_error";
          rejectionReasonBySymbol.set(market.symbol, "upstream-error");
          incrementRejectionReason(depthRejectionReasons, status != null ? "non-ok" : "upstream-error");
          continue;
        }
        if (Array.isArray(payload.error) && payload.error.length > 0) {
          transportFailures++;
          depthTransportErrors++;
          lastFailureReason ??= payload.error.join("; ");
          depthErrorClass ??= "api_error";
          rejectionReasonBySymbol.set(market.symbol, "upstream-error");
          incrementRejectionReason(depthRejectionReasons, "upstream-error");
          logWorkerEvent({
            scope: "lib",
            level: "warn",
            event: "cex_kraken_depth_api_error",
            message: "Kraken depth API returned an error",
            provider: "kraken",
            metadata: { pair: market.requestPair, errors: payload.error },
          });
          continue;
        }

        const validated = validateKrakenDepthBook(payload.result, market.responseKeys);
        if (validated.bidObservedAt != null && validated.askObservedAt != null) {
          depthTimestampsBySymbol.set(market.symbol, {
            bidObservedAt: validated.bidObservedAt,
            askObservedAt: validated.askObservedAt,
            observedAt: Math.min(validated.bidObservedAt, validated.askObservedAt),
          });
        }
        if (!validated.ok) {
          rejectionReasonBySymbol.set(market.symbol, mapProviderRejectionToSymbolReason(validated.reason));
          incrementRejectionReason(depthRejectionReasons, validated.reason);
          continue;
        }
        prices.set(market.symbol, validated.price);
        bidAskBySymbol.set(market.symbol, validated.bidAsk);
        observedAtBySymbol.set(market.symbol, validated.observedAt);
        quoteBasisBySymbol.set(market.symbol, "bid-ask-midpoint");
        depthResolved++;
      } catch (err) {
        if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
        transportFailures++;
        depthTransportErrors++;
        lastFailureReason ??= errorMessageFor(err);
        depthErrorClass ??= errorClassFor(err);
        rejectionReasonBySymbol.set(market.symbol, "upstream-error");
        incrementRejectionReason(depthRejectionReasons, "upstream-error");
        logWorkerEvent({
          scope: "lib",
          level: "warn",
          event: "cex_kraken_depth_fetch_failed",
          message: "Kraken depth fetch failed",
          provider: "kraken",
          error: err,
          metadata: { pair: market.requestPair },
        });
      }
    }

    value.diagnostics.push({
      source: "kraken",
      stage: "primary",
      endpoint: KRAKEN_DEPTH_ENDPOINT,
      status: lastDepthStatus,
      ok: depthTransportErrors === 0,
      success: depthResolved > 0,
      candidateCount: depthMarkets.length,
      resolvedCount: depthResolved,
      ...(Object.keys(depthRejectionReasons).length > 0 ? { rejectionReasonCounts: depthRejectionReasons } : {}),
      ...(depthErrorClass ? { errorClass: depthErrorClass } : {}),
    });
  }

  if (transportAttempts > 0 && transportFailures === transportAttempts) {
    return { kind: "upstream-error", value, reason: lastFailureReason ?? "Kraken REST HTTP error" };
  }
  return prices.size > 0 ? { kind: "ok", value } : { kind: "no-data", value };
}

type BitstampRowValidation =
  | { ok: true; price: number; bidAsk: CexBidAsk; observedAt: number }
  | { ok: false; reason: PricingProviderRejectionReason };

function validateBitstampRow(
  ticker: Record<string, unknown>,
  nowSec: number,
): BitstampRowValidation {
  // Enforce positive 24h volume + two-sided bid/ask; never fall back to `last` on dead books.
  if (parseCexPrice(ticker.volume) == null) {
    return { ok: false, reason: "missing-liquidity" };
  }
  const quote = midpointFromBidAsk(ticker.bid, ticker.ask);
  if (!quote) {
    return { ok: false, reason: "missing-quote" };
  }
  if (quote.wideSpread) {
    return { ok: false, reason: "wide-spread" };
  }
  const observedAt = parseBitstampTimestamp(ticker.timestamp);
  const freshness = validatePricingSourceFreshness({
    source: "bitstamp",
    observedAt,
    observedAtMode: "upstream",
    nowSec,
    requireObservedAt: true,
    maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
  });
  if (!freshness.accepted || freshness.observedAt == null) {
    return {
      ok: false,
      reason: !freshness.accepted && freshness.reason === "stale_observed_at" ? "stale" : "invalid-shape",
    };
  }
  return { ok: true, price: quote.midpoint, bidAsk: quote.bidAsk, observedAt: freshness.observedAt };
}

export async function fetchBitstampPrices(signal?: AbortSignal): Promise<FetcherOutcome<CexTickerBatch>> {
  const prices = new Map<string, number>();
  const bidAskBySymbol = new Map<string, CexBidAsk>();
  const observedAtBySymbol = new Map<string, number>();
  const rejectionReasonBySymbol = new Map<string, CexSymbolRejectionReason>();
  const rejectionReasonCounts: Partial<Record<PricingProviderRejectionReason, number>> = {};
  const value: CexTickerBatch = { prices, bidAskBySymbol, observedAtBySymbol, rejectionReasonBySymbol, diagnostics: [] };

  try {
    const { payload: tickers, transportOk, status } = await fetchCexJson<unknown>("https://www.bitstamp.net/api/v2/ticker/", signal);
    if (!transportOk || !Array.isArray(tickers)) {
      return { kind: "upstream-error", value, reason: "Bitstamp ticker HTTP error" };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const rows = tickers.filter(isRecord);
    const eurUsdRow = rows.find((ticker) => (ticker.pair ?? ticker.market) === "EUR/USD");
    const eurUsdValidated = eurUsdRow ? validateBitstampRow(eurUsdRow, nowSec) : null;
    const eurUsd = eurUsdValidated?.ok ? eurUsdValidated : null;

    for (const ticker of rows) {
      const pair = ticker.pair ?? ticker.market;
      const market = typeof pair === "string" ? BITSTAMP_PAIR_TO_MARKET.get(pair) : undefined;
      if (!market) continue;

      const validated = validateBitstampRow(ticker, nowSec);
      if (!validated.ok) {
        incrementRejectionReason(rejectionReasonCounts, validated.reason);
        rejectionReasonBySymbol.set(market.symbol, mapProviderRejectionToSymbolReason(validated.reason));
        continue;
      }

      if (market.quoteAsset === "EUR") {
        if (!eurUsd) {
          incrementRejectionReason(rejectionReasonCounts, "missing-quote");
          rejectionReasonBySymbol.set(market.symbol, "missing");
          continue;
        }
        prices.set(market.symbol, validated.price * eurUsd.price);
        observedAtBySymbol.set(market.symbol, Math.min(validated.observedAt, eurUsd.observedAt));
        continue;
      }

      prices.set(market.symbol, validated.price);
      bidAskBySymbol.set(market.symbol, validated.bidAsk);
      observedAtBySymbol.set(market.symbol, validated.observedAt);
    }

    if (Object.keys(rejectionReasonCounts).length > 0) {
      value.diagnostics.push({
        source: "bitstamp",
        stage: "primary",
        endpoint: BITSTAMP_TICKER_ENDPOINT,
        status,
        ok: true,
        success: prices.size > 0,
        rejectionReasonCounts,
      });
    }
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEvent({ scope: "lib", level: "warn", event: "cex_bitstamp_fetch_failed", message: "Bitstamp ticker fetch failed", provider: "bitstamp", error: err });
    return { kind: "upstream-error", value, reason: errorMessageFor(err) };
  }

  return prices.size > 0 ? { kind: "ok", value } : { kind: "no-data", value };
}

interface CoinbaseV3BookPayload {
  pricebook?: {
    product_id?: string;
    bids?: Array<{ price?: string; size?: string }>;
    asks?: Array<{ price?: string; size?: string }>;
    time?: string;
  };
}

export async function fetchCoinbasePrices(
  symbols: string[],
  signal?: AbortSignal,
): Promise<FetcherOutcome<CoinbaseQuoteBatch>> {
  const prices = new Map<string, number>();
  const observedAtBySymbol = new Map<string, number>();
  const rejectionReasonCounts: Partial<Record<PricingProviderRejectionReason, number>> = {};
  let wideBooks = 0;
  const value: CoinbaseQuoteBatch = {
    prices, observedAtBySymbol, diagnostics: [], quoteAssetBySymbol: new Map(), clockBySymbol: new Map(),
  };
  const requestedProducts = COINBASE_PRODUCTS.filter((product) => symbols.includes(product.symbol));
  // Rotate product fetch order across 15-minute runs so tail FX products aren't chronically starved by 429s.
  const rotationOffset = requestedProducts.length > 1
    ? Math.floor(Date.now() / 1000 / COINBASE_ROTATION_BUCKET_SEC) % requestedProducts.length
    : 0;
  const orderedProducts = rotationOffset > 0
    ? [...requestedProducts.slice(rotationOffset), ...requestedProducts.slice(0, rotationOffset)]
    : requestedProducts;

  let transportFailures = 0;
  let transportAttempts = 0;
  const pacer = createCexRequestPacer(
    COINBASE_REQUEST_INTERVAL_MS,
    COINBASE_RATE_LIMIT_COOLDOWN_MS,
    COINBASE_MAX_RETRY_DELAY_MS,
    signal,
  );

  await mapWithConcurrency(
    orderedProducts,
    COINBASE_PRODUCT_FETCH_CONCURRENCY,
    async (product) => {
      transportAttempts++;
      try {
        const productUrl = `${CEX_PROVIDER_AUDIT_CONFIG.coinbase.metadataUrl}/${product.productId}`;
        const storeQuote = (price: number, observedAt: number, clock: "book" | "trade") => {
          prices.set(product.symbol, price);
          observedAtBySymbol.set(product.symbol, observedAt);
          value.quoteAssetBySymbol.set(product.symbol, product.quoteAsset);
          value.clockBySymbol.set(product.symbol, clock);
        };
        const bookUrl = `${productUrl}/book?level=1`;
        type CoinbaseBookPayload = {
          bids?: [string, string, number][];
          asks?: [string, string, number][];
          time?: string;
          auction_mode?: boolean;
        };
        await pacer.wait();
        let bookResult = await fetchCexJson<CoinbaseBookPayload>(bookUrl, signal, {
          onResponse: pacer.onResponse,
          maxRetryDelayMs: COINBASE_MAX_RETRY_DELAY_MS,
        });
        if (!bookResult.transportOk && bookResult.status === 429) {
          // Shared Cloudflare egress IPs can see multi-second external bursts on
          // Coinbase's per-IP public bucket. Retry `/book?level=1` once after the
          // Retry-After / cooldown window instead of immediately falling back.
          await pacer.wait();
          bookResult = await fetchCexJson<CoinbaseBookPayload>(bookUrl, signal, {
            onResponse: pacer.onResponse,
            maxRetryDelayMs: COINBASE_MAX_RETRY_DELAY_MS,
            retries: 0,
          });
        }
        const {
          payload: book,
          transportOk: bookTransportOk,
          status: bookStatus,
          retryAfterSec: bookRetryAfterSec,
        } = bookResult;
        const bookQuote = midpointFromBidAsk(book?.bids?.[0]?.[0], book?.asks?.[0]?.[0]);
        const bookTime = parseCoinbaseTime(book?.time);
        const bookFreshness = bookTime != null
          ? validatePricingSourceFreshness({
            source: "coinbase", observedAt: bookTime, maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
          })
          : null;
        if (bookQuote && bookFreshness?.accepted && !book?.auction_mode) {
          if (bookQuote.wideSpread) {
            wideBooks++;
            return;
          }
          storeQuote(bookQuote.midpoint, bookTime!, "book");
          return;
        }

        // On repeated Exchange 429s, fall back to the separate unauthenticated
        // Coinbase v3 brokerage product_book host instead of dropping the product.
        if (!bookTransportOk && bookStatus === 429) {
          const v3Url = `${COINBASE_V3_BOOK_BASE_URL}?product_id=${encodeURIComponent(product.productId)}&limit=1`;
          const v3Result = await fetchCexJson<CoinbaseV3BookPayload>(v3Url, signal, { retries: 0 });
          const v3Book = v3Result.payload?.pricebook;
          const v3Quote = midpointFromBidAsk(v3Book?.bids?.[0]?.price, v3Book?.asks?.[0]?.price);
          const v3Time = parseCoinbaseTime(v3Book?.time);
          const v3Freshness = v3Time != null
            ? validatePricingSourceFreshness({
              source: "coinbase", observedAt: v3Time, maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
            })
            : null;
          if (v3Result.transportOk && v3Quote && v3Freshness?.accepted) {
            if (v3Quote.wideSpread) {
              wideBooks++;
              return;
            }
            storeQuote(v3Quote.midpoint, v3Time!, "book");
            return;
          }
          value.diagnostics.push({
            source: "coinbase",
            stage: "primary",
            endpoint: endpointLabel(`${productUrl}/book`),
            status: bookStatus,
            ok: false,
            success: false,
            candidateCount: 1,
            resolvedCount: 0,
            rejectionReasonCounts: { "non-ok": 1 },
            errorClass: "http_error",
            ...(bookRetryAfterSec != null ? { retryAfterSec: bookRetryAfterSec } : {}),
          });
          if (!v3Result.transportOk) {
            value.diagnostics.push({
              source: "coinbase",
              stage: "primary",
              endpoint: COINBASE_V3_BOOK_ENDPOINT,
              status: v3Result.status,
              ok: false,
              success: false,
              candidateCount: 1,
              resolvedCount: 0,
              rejectionReasonCounts: { [v3Result.status != null ? "non-ok" : "upstream-error"]: 1 },
              errorClass: "v3_fallback_http_error",
            });
          }
          transportFailures++;
          return;
        }

        const bookRejectReason: PricingProviderRejectionReason = !bookTransportOk
          ? (bookStatus != null ? "non-ok" : "upstream-error")
          : book?.auction_mode
            ? "price-rejected"
            : !bookQuote
              ? "missing-quote"
              : bookFreshness && !bookFreshness.accepted && bookFreshness.reason === "stale_observed_at"
                ? "stale"
                : "invalid-shape";
        const bookErrorClass = !bookTransportOk
          ? "http_error"
          : book?.auction_mode
            ? "auction_mode"
            : !bookQuote
              ? "missing_book_quote"
              : bookTime == null
                ? "missing_observed_at"
                : bookFreshness && !bookFreshness.accepted
                  ? bookFreshness.reason
                  : "book_unavailable";
        value.diagnostics.push({
          source: "coinbase",
          stage: "primary",
          endpoint: endpointLabel(`${productUrl}/book`),
          status: bookStatus,
          ok: bookTransportOk,
          success: false,
          candidateCount: 1,
          resolvedCount: 0,
          rejectionReasonCounts: { [bookRejectReason]: 1 },
          errorClass: bookErrorClass,
          ...(bookRetryAfterSec != null ? { retryAfterSec: bookRetryAfterSec } : {}),
        });

        await pacer.wait();
        const {
          payload,
          transportOk: tickerTransportOk,
          status: tickerStatus,
          retryAfterSec: tickerRetryAfterSec,
        } = await fetchCexJson<{ bid?: string; ask?: string; price?: string; time?: string }>(
          `${productUrl}/ticker`,
          signal,
          {
            onResponse: pacer.onResponse,
            maxRetryDelayMs: COINBASE_MAX_RETRY_DELAY_MS,
          },
        );
        if (!tickerTransportOk || !payload) {
          transportFailures++;
          value.diagnostics.push({
            source: "coinbase",
            stage: "primary",
            endpoint: COINBASE_TICKER_ENDPOINT,
            status: tickerStatus,
            ok: false,
            success: false,
            ...(tickerRetryAfterSec != null ? { retryAfterSec: tickerRetryAfterSec } : {}),
          });
          return;
        }

        const quote = midpointFromBidAsk(payload.bid, payload.ask);
        if (quote?.wideSpread) {
          incrementRejectionReason(rejectionReasonCounts, "wide-spread");
          return;
        }
        const lastTrade = parseCexPrice(payload.price);
        const observedAt = parseCoinbaseTime(payload.time);
        if (lastTrade != null && observedAt != null && validatePricingSourceFreshness({
          source: "coinbase", observedAt, maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
        }).accepted) {
          storeQuote(lastTrade, observedAt, "trade");
        }
      } catch (err) {
        if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
        logWorkerEvent({ scope: "lib", level: "warn", event: "cex_coinbase_fetch_failed", message: "Coinbase ticker fetch failed", provider: "coinbase", error: err, metadata: { productId: product.productId } });
        transportFailures++;
        value.diagnostics.push({
          source: "coinbase",
          stage: "primary",
          endpoint: COINBASE_TICKER_ENDPOINT,
          status: null,
          ok: false,
          success: false,
          errorClass: errorClassFor(err),
          errorMessage: errorMessageFor(err),
        });
      }
    },
  );

  if (transportAttempts > 0 && transportFailures === transportAttempts) {
    return { kind: "upstream-error", value, reason: "all Coinbase product requests failed" };
  }
  const rejectionCount = rejectionReasonCounts["wide-spread"] ?? 0;
  if (wideBooks > 0) {
    value.diagnostics.push(wideSpreadDiagnostic("coinbase", COINBASE_BOOK_ENDPOINT, wideBooks, prices.size > 0, 200));
  }
  if (rejectionCount > 0) {
    value.diagnostics.push(
      wideSpreadDiagnostic("coinbase", COINBASE_TICKER_ENDPOINT, rejectionCount, prices.size > 0, null),
    );
  }
  if (prices.size === 0) {
    return { kind: "no-data", value };
  }
  return { kind: "ok", value };
}
