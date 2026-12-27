import {
  GLOBAL_CEX_ANCHORS,
  GLOBAL_CEX_ANCHOR_MIN_VOLUME_24H_USD,
  GLOBAL_CEX_ENDPOINTS,
  GLOBAL_CEX_FIAT_CROSSES,
  GLOBAL_CEX_MARKETS,
  GLOBAL_CEX_MIN_VOLUME_24H_USD,
  GLOBAL_CEX_USDT_ANCHOR_ORDER,
  GLOBAL_CEX_VENUES,
  isReviewedCoingeckoMirror,
  type GlobalCexVenueKey,
} from "@shared/lib/pricing-provider-config";
import { CEX_MAX_BID_ASK_SPREAD_BPS, CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC } from "@shared/lib/pricing-source-policy";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isRecord, readRecord } from "@shared/lib/type-guards";
import { throwIfAborted } from "./abort";
import { parseCexPrice } from "./cex-tickers";
import { USER_AGENT } from "./constants";
import type { CurveAnchorMark } from "./curve-onchain";
import { fetchTextWithRetry } from "./fetch-retry";
import type { NativePegQuote } from "./native-peg-quotes";
import { anchorBooksDisagree } from "./price-divergence";
import {
  endpointLabel,
  errorClassFor,
  type PricingProviderAttemptDiagnostic,
  type PricingProviderRejectionReason,
} from "./pricing-provider-diagnostics";
import { validatePricingSourceFreshness } from "./pricing-source-freshness";

export interface GlobalCexQuote {
  source: GlobalCexVenueKey;
  price: number;
  observedAt: number;
  observedAtMode: "upstream" | "local_fetch";
  upstreamKeys: readonly string[];
  maxAgeSec?: number;
  isCoingeckoMirror?: boolean;
}

export interface GlobalCexVenueOutcome {
  kind: "ok" | "no-data" | "skipped" | "blocked" | "rate-limited" | "upstream-error";
  status: number | null;
}

export interface GlobalCexOptions {
  signal?: AbortSignal;
  nowSec?: number;
  fxRates?: Readonly<Record<string, number>>;
  allowedVenues?: ReadonlySet<GlobalCexVenueKey>;
  /** Caller-admitted direct USD marks, before any stablecoin conversions. */
  externalAnchors?: { usdcUsd?: CurveAnchorMark | null; usdtUsd?: readonly CurveAnchorMark[] };
  vetoedQuoteAssetIds?: ReadonlySet<string>;
}

export interface GlobalCexBatch {
  vetoedQuoteAssetIds: ReadonlySet<string>;
  quotesByCoinId: Map<string, GlobalCexQuote[]>;
  nativePegQuotes: Map<string, NativePegQuote>;
  venueOutcomes: Record<GlobalCexVenueKey, GlobalCexVenueOutcome>;
  diagnostics: PricingProviderAttemptDiagnostic[];
}

interface Book {
  price: number;
  observedAt: number;
  quoteVolume: number;
}

type Anchor = CurveAnchorMark & { venueKey: string };

// All volume fields are denominated in the quote currency, including OKX SPOT.
const fields = {
  okx: ["instId", "bidPx", "askPx", "volCcy24h"],
  bitget: ["symbol", "bidPr", "askPr", "quoteVolume"],
  bitvavo: ["market", "bid", "ask", "volumeQuote"],
  gate: ["currency_pair", "highest_bid", "lowest_ask", "quote_volume"],
  kucoin: ["symbol", "buy", "sell", "volValue"],
} as const;

function tickerRows(venue: GlobalCexVenueKey, payload: unknown): unknown[] | null {
  let rows = payload;
  if (isRecord(payload)) {
    if (venue === "okx" && payload.code === "0") rows = payload.data;
    if (venue === "bitget" && payload.code === "00000") rows = payload.data;
    if (venue === "kucoin" && payload.code === "200000") rows = readRecord(payload.data)?.ticker;
  } else if (venue !== "gate" && venue !== "bitvavo") return null;
  if (!Array.isArray(rows)) return null;
  return !rows.length || rows.some((row) => isRecord(row) && typeof row[fields[venue][0]] === "string") ? rows : null;
}

function readBook(venue: GlobalCexVenueKey, row: Record<string, unknown>, nowSec: number): Book | PricingProviderRejectionReason {
  const [, bidKey, askKey, volumeKey] = fields[venue];
  const bid = parseCexPrice(row[bidKey]);
  const ask = parseCexPrice(row[askKey]);
  if (!bid || !ask || ask < bid) return "price-rejected";
  const price = (bid + ask) / 2;
  if (!Number.isFinite(price) || (ask - bid) / price * 10_000 > CEX_MAX_BID_ASK_SPREAD_BPS) return "wide-spread";
  const quoteVolume = parseCexPrice(row[volumeKey]);
  if (!quoteVolume) return "missing-liquidity";
  // Batch snapshot clocks say nothing about the age of a specific instrument.
  const observedAt = venue === "bitvavo" ? Math.floor((parseCexPrice(row.closeTimestamp) ?? NaN) / 1000) : nowSec;
  if (!validatePricingSourceFreshness({
    source: venue, observedAt, nowSec, maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
  }).accepted) return "stale";
  return { price, observedAt, quoteVolume };
}

function validAnchor(mark: CurveAnchorMark | null | undefined, venue: string, nowSec: number): mark is Anchor {
  return !!mark?.venueKey && Number.isFinite(mark.price) && mark.price > 0 &&
    validatePricingSourceFreshness({
      source: venue, observedAt: mark.observedAt, nowSec, requireObservedAt: true, maxAgeSec: mark.maxAgeSec,
      maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC,
    }).accepted;
}

function fiatAnchor(book: Book | undefined, anchor: Anchor | undefined): Anchor | undefined {
  if (!book || !anchor) return;
  const price = anchor.price / book.price;
  if (!Number.isFinite(price) || book.quoteVolume * price < GLOBAL_CEX_ANCHOR_MIN_VOLUME_24H_USD) return;
  return { ...anchor, price, observedAt: Math.min(anchor.observedAt, book.observedAt) };
}

function readVenue(
  venue: GlobalCexVenueKey,
  rows: unknown[],
  nowSec: number,
  usdtMarks: Map<string, Anchor>,
  diagnostic: PricingProviderAttemptDiagnostic,
) {
  const venueKey = `venue:${venue}`;
  const markets = GLOBAL_CEX_MARKETS[venue];
  const self = venue === "okx" || venue === "bitget" ? GLOBAL_CEX_ANCHORS[venue] : undefined;
  const wanted = new Set(markets.map((market) => market.pair));
  if (self) wanted.add(self.anchorPair);
  if (venue === "bitvavo" || venue === "okx") wanted.add(GLOBAL_CEX_FIAT_CROSSES[venue]);

  const reasons: Partial<Record<PricingProviderRejectionReason, number>> = {};
  const reject = (reason: PricingProviderRejectionReason) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  const books = new Map<string, Book>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const pair = row[fields[venue][0]];
    if (typeof pair !== "string" || !wanted.delete(pair)) continue;
    const book = readBook(venue, row, nowSec);
    if (typeof book === "string") reject(book);
    else books.set(pair, book);
  }
  diagnostic.responseRowCount = rows.length;
  diagnostic.matchedCount = markets.filter(({ pair }) => !wanted.has(pair)).length;
  if (wanted.size) reasons["missing-quote"] = wanted.size;
  const direct = self && books.get(self.anchorPair);
  if (direct) {
    if (direct.quoteVolume >= GLOBAL_CEX_ANCHOR_MIN_VOLUME_24H_USD) usdtMarks.set(venueKey, { ...direct, venueKey });
    else reject("missing-liquidity");
  }

  diagnostic.success = true;
  diagnostic.rejectionReasonCounts = reasons;
  return { venue, venueKey, markets, books, reject, diagnostic };
}

function collectVenue(
  { venue, venueKey, markets, books, reject, diagnostic }: ReturnType<typeof readVenue>,
  nowSec: number, options: GlobalCexOptions, usdtMarks: ReadonlyMap<string, Anchor>, batch: GlobalCexBatch,
): void {
  // Serial request latency may have aged the fiat cross or the instrument out of budget.
  for (const [pair, book] of books) {
    if (!validatePricingSourceFreshness({ source: venue, observedAt: book.observedAt, nowSec,
      maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC }).accepted) {
      reject("stale");
      books.delete(pair);
    }
  }
  const usdc = options.externalAnchors?.usdcUsd;
  const usdcUsd = !batch.vetoedQuoteAssetIds.has("usdc-circle") && validAnchor(usdc, venue, nowSec) ? usdc : undefined;
  const usdtUsd = venue === "bitvavo" || batch.vetoedQuoteAssetIds.has("usdt-tether") ? undefined :
    GLOBAL_CEX_USDT_ANCHOR_ORDER[venue].map((key) => usdtMarks.get(`venue:${key}`))
      .find((mark) => validAnchor(mark, venue, nowSec));
  const rates = {
    USDC: usdcUsd, USDT: usdtUsd,
    EUR: fiatAnchor(books.get(GLOBAL_CEX_FIAT_CROSSES.bitvavo), usdcUsd),
    BRL: fiatAnchor(books.get(GLOBAL_CEX_FIAT_CROSSES.okx), usdtUsd),
  };

  const eurUsd = rates.EUR?.price ?? options.fxRates?.peggedEUR;
  let resolved = 0;
  for (const { pair, stablecoinId, quoteAsset, nativePegCurrency } of markets) {
    const book = books.get(pair);
    if (!book) continue;
    const meta = WORKER_ACTIVE_META_BY_ID.get(stablecoinId);
    if (!meta || meta.flags.navToken || stablecoinId === "usdt-tether" || stablecoinId === "usdc-circle") {
      reject("unsupported-quote");
      continue;
    }
    // FX can establish turnover without becoming a price-forming leg of the native trade.
    if (venue === "bitvavo" && nativePegCurrency && meta.pegCurrency === nativePegCurrency && meta.geckoId &&
        eurUsd != null && Number.isFinite(eurUsd) && eurUsd > 0 && book.quoteVolume * eurUsd >= GLOBAL_CEX_MIN_VOLUME_24H_USD) {
      batch.nativePegQuotes.set(stablecoinId, {
        stablecoinId, geckoId: meta.geckoId, source: venue, pegCurrency: nativePegCurrency,
        vsCurrency: nativePegCurrency.toLowerCase(), price: book.price, updatedAt: book.observedAt,
        derivation: { kind: "traded-pair", lineage: { venue, pair } },
      });
    }
    const anchor = rates[quoteAsset];
    if (!anchor) {
      reject("unsupported-quote");
      continue;
    }
    if (book.quoteVolume * anchor.price < GLOBAL_CEX_MIN_VOLUME_24H_USD) {
      reject("missing-liquidity");
      continue;
    }
    const price = book.price * anchor.price;
    if (!Number.isFinite(price) || price <= 0) {
      reject("price-rejected");
      continue;
    }
    const quotes = batch.quotesByCoinId.get(stablecoinId) ?? [];
    quotes.push({
      source: venue, price, observedAt: Math.min(book.observedAt, anchor.observedAt),
      observedAtMode: venue === "bitvavo" ? "upstream" : "local_fetch",
      upstreamKeys: anchor.venueKey === venueKey ? [venueKey] : [venueKey, anchor.venueKey],
      ...(anchor.maxAgeSec != null && { maxAgeSec: anchor.maxAgeSec }),
      isCoingeckoMirror: isReviewedCoingeckoMirror(stablecoinId, venue),
    });
    batch.quotesByCoinId.set(stablecoinId, quotes);
    resolved++;
  }
  diagnostic.resolvedCount = resolved;
}

/** One bounded, fully consumed GET at a time, including HTTP errors and blocked responses. */
export async function fetchGlobalCexTickers(options: GlobalCexOptions = {}): Promise<GlobalCexBatch> {
  const { signal, allowedVenues } = options;
  throwIfAborted(signal);
  const vetoedQuoteAssetIds = new Set(options.vetoedQuoteAssetIds);
  const batch: GlobalCexBatch = {
    vetoedQuoteAssetIds,
    quotesByCoinId: new Map(), nativePegQuotes: new Map(), diagnostics: [],
    venueOutcomes: {} as GlobalCexBatch["venueOutcomes"],
  };
  const venues: ReturnType<typeof readVenue>[] = [];
  const usdtMarks = new Map<string, Anchor>();
  for (const mark of options.externalAnchors?.usdtUsd ?? []) {
    if (mark.venueKey && ["venue:coinbase", "venue:kraken", "venue:bitstamp"].includes(mark.venueKey)) {
      usdtMarks.set(mark.venueKey, { ...mark, venueKey: mark.venueKey });
    }
  }
  for (const venue of GLOBAL_CEX_VENUES) {
    if (allowedVenues && !allowedVenues.has(venue)) {
      batch.venueOutcomes[venue] = { kind: "skipped", status: null };
      continue;
    }
    throwIfAborted(signal);
    const url = GLOBAL_CEX_ENDPOINTS[venue];
    const diagnostic: PricingProviderAttemptDiagnostic = {
      source: venue, stage: "primary", endpoint: endpointLabel(url),
      status: null, ok: false, success: false, candidateCount: GLOBAL_CEX_MARKETS[venue].length,
    };
    batch.diagnostics.push(diagnostic);
    try {
      const result = await fetchTextWithRetry(url, {
        signal, headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      }, 0, {
        timeoutMs: 8_000, maxResponseBytes: 4 * 1024 * 1024, returnFinalResponse: true,
        passthroughStatuses: [403, 429, 451], waitOnPassthrough429: false, throwOnFinalNetworkError: true,
        onResponse: ({ status }) => { diagnostic.status = status; },
      });
      throwIfAborted(signal);
      diagnostic.status = result?.response.status ?? diagnostic.status;
      if (result?.response.status === 429) {
        const retryAfterSec = parseRetryAfterSeconds(result.response.headers?.get?.("Retry-After"), {
          allowNumericPrefix: true,
          numericRounding: "floor",
        });
        if (retryAfterSec != null) diagnostic.retryAfterSec = retryAfterSec;
      }
      if (result?.response.ok) {
        diagnostic.ok = true;
        const rows = tickerRows(venue, JSON.parse(result.body));
        if (rows) {
          venues.push(readVenue(venue, rows, options.nowSec ?? Math.floor(Date.now() / 1000), usdtMarks, diagnostic));
        } else diagnostic.errorClass = "invalid-shape";
      }
    } catch (error) {
      throwIfAborted(signal);
      diagnostic.errorClass = error instanceof SyntaxError ? "malformed-json" : errorClassFor(error);
    }
    const status = diagnostic.status;
    const blocked = status === 403 || status === 451;
    const rateLimited = status === 429 && !diagnostic.errorClass;
    if (!diagnostic.success) {
      if (blocked) diagnostic.errorClass ??= "environment-blocked";
      else if (rateLimited) diagnostic.errorClass = "rate-limited";
      const reason = diagnostic.errorClass;
      diagnostic.rejectionReasonCounts = blocked ? { blocked: 1 } :
        rateLimited ? { "non-ok": 1 } :
        reason === "invalid-shape" || reason === "malformed-json" ? { [reason]: 1 } : { "upstream-error": 1 };
    }
    batch.venueOutcomes[venue] = {
      status, kind: blocked ? "blocked" : rateLimited ? "rate-limited" : diagnostic.success ? "no-data" : "upstream-error",
    };
  }
  // Retain only reviewed books while fetching. No conversion precedes the last self-anchor.
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  for (const [key, mark] of usdtMarks) {
    if (!validAnchor(mark, key.slice("venue:".length), nowSec)) usdtMarks.delete(key);
  }
  if (anchorBooksDisagree([...usdtMarks.values()].map(mark => mark.price))) {
    vetoedQuoteAssetIds.add("usdt-tether");
  }
  for (const venue of venues) {
    collectVenue(venue, nowSec, options, usdtMarks, batch);
    if (venue.diagnostic.resolvedCount) batch.venueOutcomes[venue.venue].kind = "ok";
  }
  return batch;
}
