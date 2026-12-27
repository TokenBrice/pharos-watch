import type { QuoteDerivation } from "@shared/types/native-peg-quote";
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
}

export function createNativePegQuoteSession(): NativePegQuoteSession {
  return { batches: new Map() };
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
  _requests: NativePegQuoteRequest[],
  signal?: AbortSignal,
  _coingeckoApiKey?: string | null,
  _options?: NativePegQuoteFetchOptions,
  _session?: NativePegQuoteSession,
): Promise<Map<string, NativePegQuote>> {
  throwIfAborted(signal);
  return new Map();
}
