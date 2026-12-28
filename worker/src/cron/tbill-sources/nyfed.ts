import { z } from "zod";
import { NYFED_EFFR_JSON_URL } from "./shared";
import { USER_AGENT } from "../../lib/constants";
import { parseJsonObjectWithSchema } from "../../lib/json-parse";
import {
  fetchAndParseBenchmark,
  type BenchmarkResponseDiagnostic,
  isValidBenchmarkRateForKey,
  parseRate,
} from "./shared";
import type { BenchmarkFetchResult, BenchmarkRecordRejection } from "./shared";
import { YIELD_BENCHMARK_RECORD_MAX_AGE_SEC, benchmarkRecordAgeSeconds } from "@shared/lib/yield-benchmark-freshness";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const NyFedRefRateSchema = z.object({
  effectiveDate: z.unknown().optional(),
  type: z.unknown().optional(),
  percentRate: z.unknown().optional(),
});
const NyFedEffrSchema = z.object({ refRates: z.array(NyFedRefRateSchema) });

export function parseNyFedEffrJson(json: string): BenchmarkFetchResult | null {
  const observations = parseJsonObjectWithSchema(json, NyFedEffrSchema)?.refRates;
  if (!observations || observations.length === 0) return null;

  const effrObservations = observations.filter((entry) => {
    const type = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
    return type === "" || type === "EFFR";
  });

  for (let i = effrObservations.length - 1; i >= 0; i--) {
    const entry = effrObservations[i];
    const recordDate = typeof entry.effectiveDate === "string" && ISO_DATE_RE.test(entry.effectiveDate)
      ? entry.effectiveDate
      : null;
    const rate = parseRate(entry.percentRate as string | number | null | undefined);
    if (!recordDate || !isValidBenchmarkRateForKey("USD_EFFR", rate)) continue;
    return { recordDate, rate, source: "nyfed-effr" };
  }
  return null;
}

/** A fixing outside the USD_EFFR record bound must fall through to the FRED DFF feed. */
function classifyNyFedEffrObservation({ recordDate }: { recordDate: string }): BenchmarkRecordRejection | null {
  const recordAgeSec = benchmarkRecordAgeSeconds(recordDate, Math.floor(Date.now() / 1000));
  if (recordAgeSec != null && recordAgeSec < 0) return "future-record";
  return recordAgeSec != null && recordAgeSec <= YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.USD_EFFR ? null : "stale-record";
}

export async function tryNyFedEffr(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<BenchmarkFetchResult | null> {
  return fetchAndParseBenchmark({
    url: NYFED_EFFR_JSON_URL,
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    parse: parseNyFedEffrJson,
    classify: classifyNyFedEffrObservation,
    warnLabel: "NY Fed EFFR JSON",
    signal,
    onDiagnostic,
  });
}
