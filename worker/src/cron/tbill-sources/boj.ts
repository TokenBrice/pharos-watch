import { z } from "zod";
import { BOJ_CALL_RATE_JSON_BASE_URL } from "./shared";
import { USER_AGENT } from "../../lib/constants";
import { parseJsonObjectWithSchema } from "../../lib/json-parse";
import {
  addDays,
  fetchAndParseBenchmark,
  type BenchmarkResponseDiagnostic,
  isValidBenchmarkRate,
  parseCompactDate,
  parseRate,
} from "./shared";

const BojSeriesElementSchema = z.union([z.number(), z.string(), z.null()]);
const BojCallRateSchema = z.object({
  RESULTSET: z.array(z.object({
    SERIES_CODE: z.unknown().optional(),
    VALUES: z.object({
      SURVEY_DATES: z.array(BojSeriesElementSchema),
      VALUES: z.array(BojSeriesElementSchema),
    }),
  })),
});

export function parseBojCallRateJson(json: string): { recordDate: string; rate: number } | null {
  const parsed = parseJsonObjectWithSchema(json, BojCallRateSchema);
  const series = parsed?.RESULTSET.find((entry) => entry.SERIES_CODE === "STRDCLUCON") ?? parsed?.RESULTSET[0];
  const dates = series?.VALUES.SURVEY_DATES;
  const values = series?.VALUES.VALUES;
  if (!dates || !values) return null;
  for (let i = Math.min(dates.length, values.length) - 1; i >= 0; i--) {
    const recordDate = parseCompactDate(dates[i]);
    const rate = parseRate(values[i]);
    if (!recordDate || !isValidBenchmarkRate(rate)) continue;
    return { recordDate, rate };
  }
  return null;
}

function buildBojCallRateJsonUrl(now = new Date()): string {
  const start = addDays(now, -45);
  const url = new URL(BOJ_CALL_RATE_JSON_BASE_URL);
  url.searchParams.set("format", "json");
  url.searchParams.set("lang", "en");
  url.searchParams.set("db", "FM01");
  url.searchParams.set("code", "STRDCLUCON");
  url.searchParams.set(
    "startDate",
    `${start.getUTCFullYear()}${String(start.getUTCMonth() + 1).padStart(2, "0")}`,
  );
  return url.toString();
}

export async function tryBojCallRate(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  return fetchAndParseBenchmark({
    url: buildBojCallRateJsonUrl(),
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    parse: parseBojCallRateJson,
    warnLabel: "BOJ call-rate JSON",
    signal,
    onDiagnostic,
  });
}
