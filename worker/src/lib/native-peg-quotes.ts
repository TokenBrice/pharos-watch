import { GLOBAL_CEX_MARKETS } from "@shared/lib/pricing-provider-config";
import { CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC } from "@shared/lib/pricing-source-policy";
import { validatePricingSourceFreshness } from "./pricing-source-freshness";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import type { PersistedNativePegQuote, QuoteDerivation } from "@shared/types/native-peg-quote";
import { throwIfAborted } from "./abort";
import type { PricingProviderAttemptDiagnostic } from "./pricing-provider-diagnostics";

/**
 * Maps each supported non-USD fiat pegCurrency (uppercase ISO code matching
 * stablecoin registry `pegCurrency` values) to the query currency codes used
 * by native-peg quote adapters. CNH is omitted because offshore CNH is not
 * listed as a direct quote currency.
 */
const SUPPORTED_COINGECKO_NATIVE_PEG_CURRENCIES = new Map<string, string[]>([
  "AED", "AUD", "ARS", "BRL", "CAD", "CHF", "CLP", "CNY", "CZK", "EUR", "GBP", "HKD", "IDR", "INR",
  "JPY", "KRW", "MXN", "MYR", "NGN", "NZD", "PHP", "PLN", "RUB", "SGD", "TRY", "VND", "ZAR",
].map((code) => [code, [code.toLowerCase()]]));

export interface NativePegQuoteRequest {
  stablecoinId: string;
  geckoId?: string | null;
  pegCurrency?: string | null;
}

export interface NativePegQuote {
  /** Legacy quotes without a source came from CoinGecko. */
  source?: PersistedNativePegQuote["source"];
  stablecoinId: string;
  geckoId: string;
  pegCurrency: string;
  vsCurrency?: string;
  price: number;
  updatedAt: number;
  derivation?: QuoteDerivation;
}

export interface NativePegQuoteFetchOptions {
  diagnostics?: PricingProviderAttemptDiagnostic[];
  stage?: PricingProviderAttemptDiagnostic["stage"];
}

interface NativePegBatchOutcome {
  status: number | null;
  ok: boolean;
  payload?: unknown;
  snippet?: string;
}

interface NativePegSessionEntry {
  geckoIds: Set<string>;
  outcome: Promise<NativePegBatchOutcome>;
}

/**
 * Per-run memo session for native-peg quote producers.
 * Kept intact so traded-pair CEX producers can share per-run fetches across
 * depeg detection hydration and pending-depeg confirmation.
 */
export interface NativePegQuoteSession {
  batches: Map<string, NativePegSessionEntry[]>;
  tradedPairQuotes?: Map<string, NativePegQuote>;
  disableConversionFallback?: boolean;
}

export function createNativePegQuoteSession(
  options: Omit<NativePegQuoteSession, "batches"> = {},
): NativePegQuoteSession {
  return { batches: new Map(), ...options };
}

export function normalizeSupportedPegCurrency(pegCurrency: string | null | undefined): string | null {
  if (!pegCurrency) return null;
  const normalized = pegCurrency.trim().toUpperCase();
  return SUPPORTED_COINGECKO_NATIVE_PEG_CURRENCIES.has(normalized) ? normalized : null;
}

export function getNativePegQueryCurrencies(pegCurrency: string | null | undefined): string[] {
  const normalized = normalizeSupportedPegCurrency(pegCurrency);
  if (!normalized) return [];
  return SUPPORTED_COINGECKO_NATIVE_PEG_CURRENCIES.get(normalized) ?? [];
}

/**
 * CoinGecko `simple/price` conversion quotes (`derivation.kind === "conversion"`)
 * are non-admissible under Stage 1/2 depeg rules (which strictly require
 * `derivation.kind === "traded-pair"`). This entrypoint intentionally executes
 * zero CoinGecko conversion fetches while preserving the `NativePegQuote`
 * contract for real traded-pair producers.
 */
export async function fetchCurrentNativePegQuotes(
  requests: NativePegQuoteRequest[],
  signal?: AbortSignal,
  _coingeckoApiKey?: string | null,
  options?: NativePegQuoteFetchOptions,
  session?: NativePegQuoteSession,
): Promise<Map<string, NativePegQuote>> {
  throwIfAborted(signal);
  const quotes = new Map<string, NativePegQuote>();
  if (!session?.tradedPairQuotes && !(session?.disableConversionFallback && options?.diagnostics)) return quotes;
  const nowSec = Math.floor(Date.now() / 1000);
  const requested = new Map<string, string>();
  for (const { stablecoinId, pegCurrency } of requests) {
    const currency = normalizeSupportedPegCurrency(pegCurrency);
    if (currency) requested.set(stablecoinId, currency);
  }
  const rejectionReasonCounts: Record<string, number> = {};
  for (const [stablecoinId, currency] of requested) {
    const quote = session?.tradedPairQuotes?.get(stablecoinId);
    const supported = GLOBAL_CEX_MARKETS.bitvavo.some(m => m.stablecoinId === stablecoinId && m.nativePegCurrency === currency);
    const fresh = quote && Number.isSafeInteger(quote.updatedAt) && (supported
      ? validatePricingSourceFreshness({ source: "bitvavo", observedAt: quote.updatedAt, nowSec,
          maxFutureSkewSec: CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC }).accepted
      : quote.updatedAt >= nowSec - DEPEG_PRIMARY_PRICE_MAX_AGE_SEC && quote.updatedAt <= nowSec + 300);
    if (quote?.stablecoinId === stablecoinId && quote.pegCurrency === currency &&
        quote.derivation?.kind === "traded-pair" && Number.isFinite(quote.price) && quote.price > 0 && fresh) {
      quotes.set(stablecoinId, quote);
      continue;
    }
    const reason = !supported ? "unsupported-derivation" : quote && !fresh ? "stale" : "missing-quote";
    rejectionReasonCounts[reason] = (rejectionReasonCounts[reason] ?? 0) + 1;
  }
  if (session?.disableConversionFallback && options?.diagnostics && requested.size > quotes.size) {
    options.diagnostics.push({
      source: "native-peg", stage: options.stage ?? "depeg-confirmation", endpoint: "traded-pair",
      status: null, ok: true, success: true, candidateCount: requested.size, resolvedCount: quotes.size, rejectionReasonCounts,
    });
  }
  return quotes;
}
