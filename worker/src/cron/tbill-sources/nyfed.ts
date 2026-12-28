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
import { isValidIsoDateOnly } from "@shared/types/date-primitives";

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
    const rate = parseRate(entry.percentRate as string | number | null | undefined);
    if (!isValidBenchmarkRateForKey("USD_EFFR", rate)) continue;
    // The latest valid rate decides: a date that is not on the calendar must not
    // let an older observation through as the "latest" fixing.
    return isValidIsoDateOnly(entry.effectiveDate)
      ? { recordDate: entry.effectiveDate, rate, source: "nyfed-effr" }
      : null;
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
