import { fetchTextWithRetry } from "../fetch-retry";
import { rethrowIfAborted } from "../abort";
import { logWorkerEvent } from "../structured-log";
import type { YieldBenchmarkKey } from "@shared/types/yield";

const BENCHMARK_FETCH_TIMEOUT_MS = 15_000;
const BENCHMARK_FETCH_MAX_RETRIES = 2;

export interface BenchmarkResponseDiagnostic {
  status: number | null;
  contentType: string | null;
  bodyBytes: number;
  parsed: boolean;
  recordDate: string | null;
  failure: "transport-failed" | "http-status" | "empty-body" | "parse-failed" | "upstream-error"
    | "html-body" | "stale-record" | "future-record" | "relay-missing" | null;
  upstreamStatus?: number;
  /** Relay-only provenance: the SGS series and the relay's own fetch/run identity. */
  upstreamSeries?: string;
  relayFetchedAt?: number;
  relayWorkflowRunId?: string;
}
/** Why a well-formed observation is inadmissible: its own date, not the response, is the problem. */
export type BenchmarkRecordRejection = Extract<BenchmarkResponseDiagnostic["failure"], "stale-record" | "future-record">;

export function isValidBenchmarkRateForKey(key: YieldBenchmarkKey, rate: number): boolean {
  const maxRate = key === "TRY" || key === "RUB" ? 100 : 20;
  return Number.isFinite(rate) && rate >= -10 && rate <= maxRate;
}

export function isValidBenchmarkRate(rate: number): boolean {
  return isValidBenchmarkRateForKey("USD", rate);
}

export function parseIsoDateMs(recordDate: string): number {
  const parsed = Date.parse(`${recordDate}T00:00:00Z`);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function parseSlashDmyToIso(dateRaw: string): string | null {
  const match = dateRaw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return null;
  return `${match[3]}-${match[2]}-${match[1]}`;
}

export async function fetchAndParseBenchmark<T>({
  url,
  headers,
  method = "GET",
  body,
  retries = BENCHMARK_FETCH_MAX_RETRIES,
  maxResponseBytes,
  parse,
  classify,
  warnLabel,
  signal,
  onDiagnostic,
  returnFinalResponse = false,
}: {
  url: string;
  headers: Record<string, string>;
  method?: string;
  body?: BodyInit | null;
  retries?: number;
  maxResponseBytes?: number;
  parse: (body: string, contentType: string | null) => T | null;
  /** Reject a parsed observation on its date. The result is null, but the diagnostic keeps its record date. */
  classify?: (parsed: T) => BenchmarkRecordRejection | null;
  warnLabel: string;
  signal?: AbortSignal;
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void;
  /** Preserve the terminal-body behavior of the pre-existing GBP/BRL readers. */
  returnFinalResponse?: boolean;
}): Promise<T | null> {
  const responseEvidence: { status: number | null; contentType: string | null } = { status: null, contentType: null };
  try {
    const result = await fetchTextWithRetry(url, {
      method,
      headers,
      body: body ?? undefined,
      signal,
    }, retries, {
      timeoutMs: BENCHMARK_FETCH_TIMEOUT_MS,
      maxResponseBytes,
      returnFinalResponse,
      // New diagnostic readers observe headers; legacy callers retain their body policy.
      beforeRequest: returnFinalResponse ? undefined : () => {
        responseEvidence.status = null;
        responseEvidence.contentType = null;
        return true;
      },
      onResponse: returnFinalResponse ? undefined : (response) => {
        responseEvidence.status = response.status;
        responseEvidence.contentType = response.headers.get("Content-Type")?.split(";")[0].trim().slice(0, 100) ?? null;
      },
    });

    if (!result) {
      onDiagnostic?.({
        ...responseEvidence,
        bodyBytes: 0,
        parsed: false,
        recordDate: null,
        failure: responseEvidence.status != null && (responseEvidence.status < 200 || responseEvidence.status >= 300)
          ? "http-status" : "transport-failed",
      });
      return null;
    }

    const bodyBytes = new TextEncoder().encode(result.body).length;
    const contentType = result.response.headers.get("Content-Type")?.split(";")[0].trim().slice(0, 100) ?? null;
    if (!result.response.ok) {
      onDiagnostic?.({
        status: result.response.status,
        contentType,
        bodyBytes,
        parsed: false,
        recordDate: null,
        failure: "http-status",
      });
      return null;
    }

    if (bodyBytes === 0) {
      onDiagnostic?.({
        status: result.response.status,
        contentType,
        bodyBytes,
        parsed: false,
        recordDate: null,
        failure: "empty-body",
      });
      return null;
    }

    let parsed: T | null;
    try {
      parsed = parse(result.body, result.response.headers.get("Content-Type"));
    } catch (error) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "benchmark_parse_failed",
        message: `${warnLabel} parse failed`,
        error,
      });
      onDiagnostic?.({
        status: result.response.status,
        contentType,
        bodyBytes,
        parsed: false,
        recordDate: null,
        failure: "parse-failed",
      });
      return null;
    }
    const recordDate = parsed != null && typeof parsed === "object" && "recordDate" in parsed
      && typeof parsed.recordDate === "string"
      ? parsed.recordDate
      : null;
    const rejection = parsed == null ? null : classify?.(parsed) ?? null;
    onDiagnostic?.({
      status: result.response.status,
      contentType,
      bodyBytes,
      parsed: parsed != null,
      recordDate,
      failure: parsed == null ? "parse-failed" : rejection,
    });
    return rejection ? null : parsed;
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      job: "fetch-tbill-rate",
      event: "benchmark_fetch_failed",
      message: `${warnLabel} failed`,
      error: err,
    });
    onDiagnostic?.({
      ...responseEvidence,
      bodyBytes: 0,
      parsed: false,
      recordDate: null,
      failure: "transport-failed",
    });
    return null;
  }
}
