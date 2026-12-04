import { z } from "zod";
import { benchmarkRecordAgeSeconds, classifyYieldBenchmarkFreshness, YIELD_BENCHMARK_RECORD_MAX_AGE_SEC } from "@shared/lib/yield-benchmark-freshness";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { readRecord } from "@shared/lib/type-guards";
import { throwIfAborted } from "../../lib/abort";
import { getCache } from "../../lib/db-cache";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import { BCB_SELIC_URL, BCB_SELIC_ANNUALIZED_URL, BCB_BROWSER_REQUEST_HEADERS } from "./shared";
import {
  fetchAndParseBenchmark,
  isValidBenchmarkRate,
  parseIsoDateMs,
  parseSlashDmyToIso,
  type BenchmarkResponseDiagnostic,
} from "./shared";

const BCB_SELIC_ANNUALIZATION_BUSINESS_DAYS = 252;
// Allowance for runner/Worker clock skew on the relay's own fetch time.
const BCB_SELIC_RELAY_MAX_CLOCK_SKEW_SEC = 5 * 60;
// /ultimos/1 is one small observation; bound error pages as well as valid JSON.
const BCB_SELIC_MAX_RESPONSE_BYTES = 16 * 1024;

function annualizeDailyPercentageRate(rate: number, businessDays: number): number {
  return ((1 + rate / 100) ** businessDays - 1) * 100;
}

type SelicUnit = "daily-percent" | "annual-percent-base-252";

function parseSelicSeries(
  json: string,
  unit: SelicUnit,
  onUpstreamError?: (status?: number) => void,
): { recordDate: string; rate: number } | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      if (parsed !== null && typeof parsed === "object" && "erro" in parsed) {
        const error = parsed.erro;
        const status = error !== null && typeof error === "object" && "statusCode" in error
          ? error.statusCode : undefined;
        onUpstreamError?.(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
          ? status : undefined);
      }
      return null;
    }
    if (parsed.length === 0) return null;
    for (let i = parsed.length - 1; i >= 0; i--) {
      const row = readRecord(parsed[i]);
      const value = typeof row?.valor === "string" ? row.valor.trim() : "";
      // SGS uses decimal percentages, never fractions, exponents or numeric prefixes.
      let validDecimal = value.length > 0;
      let separatorSeen = false;
      for (let j = 0; j < value.length; j++) {
        const code = value.charCodeAt(j);
        if (code >= 48 && code <= 57) continue;
        if ((code === 46 || code === 44) && !separatorSeen && j > 0 && j < value.length - 1) {
          separatorSeen = true;
          continue;
        }
        validDecimal = false;
        break;
      }
      if (!validDecimal) continue;
      const rate = Number(value.replace(",", "."));
      if (!Number.isFinite(rate) || rate <= 0) continue;
      const dataRaw = typeof row?.data === "string" ? row.data : null;
      const annualizedRate = unit === "daily-percent"
        ? annualizeDailyPercentageRate(rate, BCB_SELIC_ANNUALIZATION_BUSINESS_DAYS)
        : rate;
      if (!dataRaw || !isValidBenchmarkRate(annualizedRate)) continue;
      const recordDate = parseSlashDmyToIso(dataRaw);
      // Date.parse normalizes impossible dates (e.g. February 30); reject those.
      const timestamp = recordDate ? parseIsoDateMs(recordDate) : Number.NaN;
      if (!recordDate || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== recordDate) continue;
      return { rate: annualizedRate, recordDate };
    }
    return null;
  } catch {
    return null;
  }
}

/** SGS11 effective overnight Selic, compounded over 252 business days. */
export function parseBcbSelicSeries(
  json: string,
  onUpstreamError?: (status?: number) => void,
) {
  return parseSelicSeries(json, "daily-percent", onUpstreamError);
}

/** SGS1178 is the same effective Selic, already annualized; never compound twice. */
export function parseBcbSelicAnnualizedSeries(
  json: string,
  onUpstreamError?: (status?: number) => void,
) {
  return parseSelicSeries(json, "annual-percent-base-252", onUpstreamError);
}

async function fetchSelic(
  url: string,
  parse: typeof parseBcbSelicSeries,
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  let upstreamError = false;
  let upstreamStatus: number | undefined;
  let htmlBody = false;
  return fetchAndParseBenchmark({
    url,
    headers: { ...BCB_BROWSER_REQUEST_HEADERS },
    maxResponseBytes: BCB_SELIC_MAX_RESPONSE_BYTES,
    returnFinalResponse: true,
    parse: body => {
      htmlBody = /^\s*</.test(body);
      return parse(body, status => { upstreamError = true; upstreamStatus = status; });
    },
    warnLabel: "BCB SELIC",
    signal,
    onDiagnostic: diagnostic => onDiagnostic?.({
      ...diagnostic,
      ...(htmlBody && diagnostic.failure === "parse-failed" ? { failure: "html-body" as const } : {}),
      ...(upstreamError ? { failure: "upstream-error" as const, ...(upstreamStatus != null ? { upstreamStatus } : {}) } : {}),
    }),
  });
}

export function tryBcbSelic(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
) {
  return fetchSelic(BCB_SELIC_URL, parseBcbSelicSeries, signal, onDiagnostic);
}

export function tryBcbSelicAnnualized(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
) {
  return fetchSelic(BCB_SELIC_ANNUALIZED_URL, parseBcbSelicAnnualizedSeries, signal, onDiagnostic);
}

/**
 * One BRL admission gate for direct SGS reads and the relay: publisher date
 * within the five-day bound (shared skew allowance) and evidence fetched within
 * the benchmark score TTL. Null means admissible.
 */
export function classifyBcbSelicObservation(
  recordDate: string,
  nowSec: number,
  fetchedAtSec = nowSec,
): "stale-record" | "future-record" | null {
  const fetchAge = assessFreshnessTimestamp(nowSec, fetchedAtSec, BCB_SELIC_RELAY_MAX_CLOCK_SKEW_SEC);
  if (fetchAge.ageSeconds == null) return "future-record";
  if (classifyYieldBenchmarkFreshness(
    { ageSeconds: fetchAge.ageSeconds, isFallback: false, fallbackMode: null },
    { recordDate, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.BRL, nowSec },
  ) === "healthy") return null;
  return (benchmarkRecordAgeSeconds(recordDate, nowSec) ?? -1) < 0 ? "future-record" : "stale-record";
}

/**
 * Cloudflare Worker egress receives HTML 403s from api.bcb.gov.br, so the
 * `bcb-selic-relay.yml` GitHub Actions job reads the same official SGS series
 * with the same parsers and writes this row. It is a transport for SGS11/SGS1178
 * evidence only; no other Brazilian rate may be written here.
 */
export const BCB_SELIC_RELAY_CACHE_KEY = "risk_free_rate_relay:bcb_selic";
export const BCB_SELIC_RELAY_ORIGIN = "github-actions-bcb-selic-relay";
const BCB_SELIC_RELAY_UPSTREAM_URLS = {
  "bcb-selic": BCB_SELIC_URL,
  "bcb-selic-1178": BCB_SELIC_ANNUALIZED_URL,
} as const;

export const BcbSelicRelayPayloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Annual percent after the series' own unit handling; never re-annualized by readers. */
  rate: z.number().positive().refine(isValidBenchmarkRate),
  recordDate: z.string().refine(isValidIsoDateOnly),
  upstreamSeries: z.enum(["bcb-selic", "bcb-selic-1178"]),
  upstreamUrl: z.string(),
  fetchedAtSec: z.number().int().positive(),
  relayOrigin: z.literal(BCB_SELIC_RELAY_ORIGIN),
  workflowRunId: z.string().regex(/^[1-9]\d{0,19}$/).optional(),
}).refine(payload => payload.upstreamUrl === BCB_SELIC_RELAY_UPSTREAM_URLS[payload.upstreamSeries], {
  message: "upstreamUrl does not match upstreamSeries",
});
export type BcbSelicRelayPayload = z.infer<typeof BcbSelicRelayPayloadSchema>;

export function buildBcbSelicRelayPayload(params: {
  upstreamSeries: BcbSelicRelayPayload["upstreamSeries"];
  rate: number;
  recordDate: string;
  fetchedAtSec: number;
  workflowRunId?: string;
}): BcbSelicRelayPayload {
  return BcbSelicRelayPayloadSchema.parse({
    schemaVersion: 1,
    rate: params.rate,
    recordDate: params.recordDate,
    upstreamSeries: params.upstreamSeries,
    upstreamUrl: BCB_SELIC_RELAY_UPSTREAM_URLS[params.upstreamSeries],
    fetchedAtSec: params.fetchedAtSec,
    relayOrigin: BCB_SELIC_RELAY_ORIGIN,
    ...(params.workflowRunId ? { workflowRunId: params.workflowRunId } : {}),
  });
}

/**
 * Last BRL lane after both direct SGS reads fail. A missing, unreadable,
 * malformed, stale or future relay row yields no observation, so the caller
 * keeps the retained-fallback path. An admitted row publishes the relay's own
 * fetch time and a `-relay` source naming the upstream series.
 */
export async function tryBcbSelicRelay(
  db: D1Database,
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string; fetchedAt: number; source: string } | null> {
  const empty = { status: null, contentType: null, bodyBytes: 0, parsed: false, recordDate: null } as const;
  let row: { value: string } | null;
  try {
    row = await getCache(db, BCB_SELIC_RELAY_CACHE_KEY, signal);
  } catch {
    throwIfAborted(signal);
    onDiagnostic?.({ ...empty, failure: "transport-failed" });
    return null;
  }
  if (!row) {
    onDiagnostic?.({ ...empty, failure: "relay-missing" });
    return null;
  }
  const bodyBytes = new TextEncoder().encode(row.value).length;
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.value);
  } catch {
    decoded = null;
  }
  const parsed = BcbSelicRelayPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    onDiagnostic?.({ ...empty, bodyBytes, failure: "parse-failed" });
    return null;
  }
  const payload = parsed.data;
  const nowSec = Math.floor(Date.now() / 1000);
  const failure = classifyBcbSelicObservation(payload.recordDate, nowSec, payload.fetchedAtSec);
  onDiagnostic?.({
    ...empty, bodyBytes, parsed: true, recordDate: payload.recordDate, failure,
    upstreamSeries: payload.upstreamSeries, relayFetchedAt: payload.fetchedAtSec,
    ...(payload.workflowRunId ? { relayWorkflowRunId: payload.workflowRunId } : {}),
  });
  if (failure) return null;
  return {
    rate: payload.rate,
    recordDate: payload.recordDate,
    fetchedAt: Math.min(payload.fetchedAtSec, nowSec),
    source: `${payload.upstreamSeries}-relay`,
  };
}
