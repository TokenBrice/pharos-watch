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
  for (const { stablecoinId, pegCurrency } of requests) {
    const quote = session?.tradedPairQuotes?.get(stablecoinId);
    if (quote?.stablecoinId === stablecoinId && quote.pegCurrency === pegCurrency?.trim().toUpperCase() &&
        quote.derivation?.kind === "traded-pair" && Number.isFinite(quote.price) && quote.price > 0 &&
        Number.isSafeInteger(quote.updatedAt) && quote.updatedAt >= nowSec - DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
        quote.updatedAt <= nowSec + 300) {
      quotes.set(stablecoinId, quote);
    }
  }
  if (session?.disableConversionFallback && options?.diagnostics) {
    const remaining = new Set(requests.map((request) => request.stablecoinId)).size - quotes.size;
    if (remaining > 0) {
      const rejectionReasonCounts: Record<string, number> = { "unsupported-derivation": remaining };
      options.diagnostics.push({
        source: "native-peg", stage: options.stage ?? "depeg-confirmation", endpoint: "traded-pair",
        status: null, ok: true, success: true, candidateCount: remaining, resolvedCount: 0, rejectionReasonCounts,
      });
    }
  }
  return quotes;
}
