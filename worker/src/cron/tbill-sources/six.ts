import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { rethrowIfAborted } from "../../lib/abort";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  SIX_BROWSER_USER_AGENT,
  SIX_REPORT_DOWNLOAD_URL,
  SIX_SARON_3M_CSV_URL,
  SIX_SARON_COMPOUND_RATES_REFERER_URL,
  BENCHMARK_FETCH_TIMEOUT_MS,
  BENCHMARK_FETCH_MAX_RETRIES,
  type BenchmarkResponseDiagnostic,
} from "./shared";
import { isValidBenchmarkRate, parseEuropeanDate, parseRate } from "./shared";

export function parseSixSar3mcCsv(csv: string): { recordDate: string; rate: number } | null {
  const lines = csv
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return null;

  const headers = lines[0]?.split(";").map((value) => value.trim().toLowerCase()) ?? [];
  const dateIndex = headers.indexOf("date");
  const rateIndex = headers.indexOf("value");
  const symbolIndex = headers.indexOf("symbol");
  if (dateIndex === -1 || rateIndex === -1) return null;

  for (let i = 1; i < lines.length; i++) {
    const columns = lines[i]?.split(";").map((value) => value.trim()) ?? [];
    const symbol = symbolIndex === -1 ? null : columns[symbolIndex];
    if (symbolIndex !== -1 && symbol !== "SAR3MC") continue;

    const recordDate = parseEuropeanDate(columns[dateIndex] ?? "");
    const rate = parseRate(columns[rateIndex] ?? "");
    if (!recordDate || !isValidBenchmarkRate(rate)) continue;

    return { recordDate, rate };
  }

  return null;
}

function buildSixReportHeaders(): Record<string, string> {
  return {
    Accept: "application/json, text/plain, */*",
    Origin: "https://indexdata.six-group.com",
    Referer: SIX_SARON_COMPOUND_RATES_REFERER_URL,
    "User-Agent": SIX_BROWSER_USER_AGENT,
    "Content-Type": "application/json;charset=UTF-8",
  };
}

export async function trySixSar3mcCsv(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  // SIX retired unauthenticated client_credentials on /pro/oauth/token (HTTP 401);
  // public delayed SARON CSVs are served directly by /pro/api/report-download without Authorization.
  const responseEvidence: { status: number | null; contentType: string | null } = { status: null, contentType: null };
  try {
    const result = await fetchTextWithRetry(SIX_REPORT_DOWNLOAD_URL, {
      method: "POST",
      headers: buildSixReportHeaders(),
      body: JSON.stringify({ furl: SIX_SARON_3M_CSV_URL }),
      signal,
    }, BENCHMARK_FETCH_MAX_RETRIES, {
      timeoutMs: BENCHMARK_FETCH_TIMEOUT_MS,
      beforeRequest: () => {
        responseEvidence.status = null;
        responseEvidence.contentType = null;
        return true;
      },
      onResponse: (response) => {
        responseEvidence.status = response.status;
        responseEvidence.contentType = response.headers.get("Content-Type")?.split(";")[0].trim().slice(0, 100) ?? null;
      },
    });

    const contentType = result?.response.headers.get("Content-Type") ?? null;
    const parsed = result?.response.ok && !contentType?.toLowerCase().includes("application/json")
      ? parseSixSar3mcCsv(result.body) : null;
    onDiagnostic?.({
      status: result?.response.status ?? responseEvidence.status,
      contentType: contentType?.split(";")[0].trim().slice(0, 100) ?? responseEvidence.contentType,
      bodyBytes: result ? new TextEncoder().encode(result.body).length : 0,
      parsed: parsed != null,
      recordDate: parsed?.recordDate ?? null,
      failure: !result ? responseEvidence.status != null && (responseEvidence.status < 200 || responseEvidence.status >= 300)
        ? "http-status" : "transport-failed" : !result.response.ok ? "http-status"
        : result.body.length === 0 ? "empty-body" : parsed == null ? "parse-failed" : null,
    });
    return parsed;
  } catch (err) {
    rethrowIfAborted(err, signal);
    onDiagnostic?.({ ...responseEvidence, bodyBytes: 0, parsed: false, recordDate: null, failure: "transport-failed" });
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      job: "fetch-tbill-rate",
      event: "benchmark_fetch_failed",
      source: "six_sar3mc",
      message: "SIX SAR3MC fetch failed",
      error: err,
    });
    return null;
  }
}
