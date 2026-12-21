import {
  SIX_BROWSER_USER_AGENT,
  SIX_REPORT_DOWNLOAD_URL,
  SIX_SARON_3M_CSV_URL,
  SIX_SARON_COMPOUND_RATES_REFERER_URL,
  fetchAndParseBenchmark,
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
  return fetchAndParseBenchmark({
    url: SIX_REPORT_DOWNLOAD_URL, method: "POST", headers: buildSixReportHeaders(),
    body: JSON.stringify({ furl: SIX_SARON_3M_CSV_URL }),
    parse: (csv, contentType) => contentType?.toLowerCase().includes("application/json") ? null : parseSixSar3mcCsv(csv),
    warnLabel: "SIX SAR3MC", signal, onDiagnostic,
  });
}
