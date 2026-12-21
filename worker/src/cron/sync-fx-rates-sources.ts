import { logWorkerEventArgs } from "../lib/structured-log";
import { validatePayloadWithSchema } from "../lib/api-schema";
import { USER_AGENT } from "../lib/constants";
import { fetchJsonWithRetry } from "../lib/fetch-retry";
import { isValidFxRate, SECONDARY_FX_CURRENCY_TO_PEG } from "../lib/fx-config";
import { getFxSourceStatus, isAdmissibleFxSourceDate } from "../lib/fx-rate-state";
import type {
  ExchangeRateApiPayload,
  SecondaryCurrencyCandidate,
  SecondaryCurrencyEndpoint,
} from "./sync-fx-rates-helpers";
import { z } from "zod";

const SECONDARY_FX_PRIMARY_URL = "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json";
const SECONDARY_FX_FALLBACK_URL = "https://latest.currency-api.pages.dev/v1/currencies/usd.min.json";
const TERTIARY_FX_URL = "https://open.er-api.com/v6/latest/USD";

function createFxSourceDateSchema(nowSec: number) {
  return z.string().refine(
    (date) => isAdmissibleFxSourceDate(date, nowSec),
    "Expected a real ISO source date no later than today",
  );
}

function createFrankfurterResponseSchema(nowSec: number) {
  return z.object({
    // `applyFrankfurterRates` inverts every quote as USD-per-unit. A payload that
    // reports another base (or drops the field) is invalid evidence, never a
    // silently shifted 8% reference: fail closed and let the fallback path run.
    base: z.literal("USD"),
    date: createFxSourceDateSchema(nowSec),
    rates: z.record(z.string(), z.number()),
  });
}

function createSecondaryCurrencyResponseSchema(nowSec: number) {
  return z.object({
    date: createFxSourceDateSchema(nowSec).optional(),
    usd: z.record(z.string(), z.number()),
  });
}

const ExchangeRateApiResponseSchema = z.object({
  result: z.string().optional(),
  time_last_update_unix: z.number().int().positive().optional(),
  time_last_update_utc: z.string().optional(),
  rates: z.record(z.string(), z.number()),
});

export interface FrankfurterPayload {
  date: string;
  rates: Record<string, number>;
}

export type FrankfurterLoadResult =
  | { ok: true; data: FrankfurterPayload }
  | { ok: false; kind: "unavailable"; statusCode: number | null }
  | { ok: false; kind: "invalid-payload"; issues: string };

function formatSecondaryFxVersion(date: Date): string {
  return `${date.getUTCFullYear()}.${date.getUTCMonth() + 1}.${date.getUTCDate()}`;
}

function buildSecondaryFxDatedPackageUrl(now = new Date()): string {
  const version = formatSecondaryFxVersion(now);
  return `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${version}/v1/currencies/usd.min.json`;
}

function rankIsoDate(dateText: string | null | undefined): number {
  if (!dateText || !/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(`${dateText}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== dateText) {
    return Number.NEGATIVE_INFINITY;
  }
  return parsed;
}

async function fetchSecondaryCurrencyCandidate(
  endpoint: SecondaryCurrencyEndpoint,
  url: string,
  signal: AbortSignal | undefined,
  nowSec: number,
): Promise<SecondaryCurrencyCandidate | null> {
  const result = await fetchJsonWithRetry(url, {
    headers: { "User-Agent": USER_AGENT },
    signal,
  });
  if (!result || !result.response.ok) {
    return null;
  }

  try {
    const validation = validatePayloadWithSchema(
      createSecondaryCurrencyResponseSchema(nowSec),
      result.body,
      `sync-fx-rates:secondary:${endpoint}`,
    );
    if (!validation.ok) {
      logWorkerEventArgs("handler", "warn", `[sync-fx-rates] Secondary FX payload invalid (${endpoint}): ${validation.issues}`);
      return null;
    }

    if (!Object.values(validation.data.usd).some((rate) => rate > 0)) return null;
    return {
      endpoint,
      payload: validation.data,
    };
  } catch {
    return null;
  }
}

function chooseSecondaryCurrencyCandidate(
  primary: SecondaryCurrencyCandidate | null,
  fallback: SecondaryCurrencyCandidate | null,
): SecondaryCurrencyCandidate | null {
  if (!primary) return fallback;
  if (!fallback) return primary;

  return rankIsoDate(fallback.payload.date) > rankIsoDate(primary.payload.date)
    ? fallback
    : primary;
}

export async function loadFrankfurterPayload(
  primaryCurrencies: readonly string[],
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<FrankfurterLoadResult> {
  const url = `https://api.frankfurter.dev/v1/latest?base=USD&symbols=${primaryCurrencies.join(",")}`;
  const result = await fetchJsonWithRetry(url, {
    headers: { "User-Agent": USER_AGENT },
    signal,
  });
  if (!result || !result.response.ok) {
    return {
      ok: false,
      kind: "unavailable",
      statusCode: result?.response.status ?? null,
    };
  }

  const validation = validatePayloadWithSchema(
    createFrankfurterResponseSchema(nowSec),
    result.body,
    "sync-fx-rates:frankfurter",
  );
  if (!validation.ok) {
    return {
      ok: false,
      kind: "invalid-payload",
      issues: validation.issues,
    };
  }

  return {
    ok: true,
    data: validation.data,
  };
}

export interface SecondaryCurrencyLoadOptions {
  /**
   * Limit requests to mirrors whose source TTL has expired. The default keeps
   * the existing all-mirror behavior for Frankfurter failure recovery.
   */
  endpoints?: readonly SecondaryCurrencyEndpoint[];
  /** Shared decision clock for date admission and freshness evaluation (ADR-31). */
  nowSec?: number;
}

const ALL_SECONDARY_ENDPOINTS: readonly SecondaryCurrencyEndpoint[] = [
  "jsdelivr",
  "pages.dev",
  "jsdelivr-versioned",
];

export type SecondaryCurrencyLoadResult = SecondaryCurrencyCandidate & {
  successfulEndpoints?: readonly SecondaryCurrencyEndpoint[];
};

export async function loadSecondaryCurrencyCandidate(
  signal?: AbortSignal,
  options: SecondaryCurrencyLoadOptions = {},
): Promise<SecondaryCurrencyLoadResult | null> {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const endpoints = options.endpoints ?? ALL_SECONDARY_ENDPOINTS;
  const candidates = await Promise.all(
    endpoints.map((endpoint) => {
      const url = endpoint === "jsdelivr"
        ? SECONDARY_FX_PRIMARY_URL
        : endpoint === "pages.dev"
          ? SECONDARY_FX_FALLBACK_URL
          : buildSecondaryFxDatedPackageUrl(new Date(nowSec * 1000));
      return fetchSecondaryCurrencyCandidate(endpoint, url, signal, nowSec);
    }),
  );
  const successfulEndpoints = candidates
    .filter((candidate): candidate is SecondaryCurrencyCandidate => candidate !== null)
    .filter(({ payload: { date, usd } }) => date != null &&
      getFxSourceStatus(null, "live", nowSec, { cadence: "calendar-daily", sourceDate: date }) === "fresh" &&
      Object.entries(SECONDARY_FX_CURRENCY_TO_PEG).some(([currency, peg]) =>
        usd[currency] > 0 && isValidFxRate(peg, 1 / usd[currency])))
    .map((candidate) => candidate.endpoint);
  const candidateByEndpoint: Partial<Record<SecondaryCurrencyEndpoint, SecondaryCurrencyCandidate>> = {};
  for (const candidate of candidates) {
    if (candidate) candidateByEndpoint[candidate.endpoint] = candidate;
  }
  const secondaryCandidate = chooseSecondaryCurrencyCandidate(
    candidateByEndpoint.jsdelivr ?? null,
    candidateByEndpoint["pages.dev"] ?? null,
  );
  const selected = chooseSecondaryCurrencyCandidate(
    secondaryCandidate,
    candidateByEndpoint["jsdelivr-versioned"] ?? null,
  );
  if (
    selected &&
    candidateByEndpoint.jsdelivr &&
    selected.endpoint !== "jsdelivr"
  ) {
    logWorkerEventArgs("handler", "info",
      `[sync-fx-rates] Using fresher secondary FX mirror (${selected.endpoint} date=${selected.payload.date ?? "unknown"}, ` +
      `jsdelivr=${candidateByEndpoint.jsdelivr.payload.date ?? "unknown"})`,
    );
  }

  return selected
    ? { ...selected, successfulEndpoints }
    : null;
}

export async function loadExchangeRateApiPayload(
  signal?: AbortSignal,
  syncStartSec = Math.floor(Date.now() / 1000),
): Promise<ExchangeRateApiPayload | null> {
  const result = await fetchJsonWithRetry(TERTIARY_FX_URL, {
    headers: { "User-Agent": USER_AGENT },
    signal,
  });
  if (!result || !result.response.ok) {
    return null;
  }

  const validation = validatePayloadWithSchema(
    ExchangeRateApiResponseSchema,
    result.body,
    "sync-fx-rates:exchange-rate-api",
  );
  if (!validation.ok) {
    logWorkerEventArgs("handler", "warn", `[sync-fx-rates] ExchangeRate-API payload invalid: ${validation.issues}`);
    return null;
  }
  const updatedAt = validation.data.time_last_update_unix;
  if (updatedAt != null && updatedAt > syncStartSec) {
    logWorkerEventArgs("handler", "warn", "[sync-fx-rates] ExchangeRate-API snapshot timestamp follows the generation clock");
    return null;
  }
  if (validation.data.result && validation.data.result !== "success") {
    logWorkerEventArgs("handler", "warn", `[sync-fx-rates] ExchangeRate-API returned result=${validation.data.result}`);
    return null;
  }
  return validation.data;
}
