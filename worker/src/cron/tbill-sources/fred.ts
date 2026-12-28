import {
  ALFRED_SONIA_COMPOUNDED_INDEX_CSV_URL,
  CONTACT_USER_AGENT,
  FRED_SONIA_COMPOUNDED_INDEX_CSV_URL,
} from "./shared";
import {
  fetchAndParseBenchmark,
  type BenchmarkRecordRejection,
  type BenchmarkResponseDiagnostic,
  isValidBenchmarkRate,
  parseIsoDateMs,
  parseRate,
} from "./shared";
import { parseSoniaCompoundedIndexCsv } from "./boe";
import { YIELD_BENCHMARK_RECORD_MAX_AGE_SEC } from "@shared/lib/yield-benchmark-freshness";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";

// The latest mirrored observation is a market print, so it must satisfy the
// same GBP record budget the consumer applies; otherwise a frozen FRED/ALFRED
// mirror suppresses a current BoE observation and the run reports stale GBP
// data as fetched now.
const ST_LOUIS_FED_SONIA_MAX_OBSERVATION_AGE_DAYS =
  YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.GBP / DAY_SECONDS;
const ST_LOUIS_FED_MAX_FUTURE_SKEW_DAYS = 1;
// The graph edge returns HTTP 520 to generic and browser user agents from
// Workers. A contact-bearing product UA is accepted by both FRED and ALFRED.
const ST_LOUIS_FED_USER_AGENT = CONTACT_USER_AGENT;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reject an observation the feed could not have carried as current market data.
 * A frozen or rewound upstream keeps answering HTTP 200 with an old CSV, and a
 * future-dated row means the source or its clock is wrong; either way the caller
 * must fall through to the next provider (or the retained benchmark) instead of
 * stamping a stale observation as a fresh benchmark. Shared by every St. Louis
 * Fed loader: the SONIA Compounded Index mirrors (the shared GBP observation
 * bound) and the DGS3MO/DFF series CSVs (the registry's per-key observation
 * bound).
 */
function classifyFredObservation(recordDate: string, maxObservationAgeDays: number): BenchmarkRecordRejection | null {
  const timestampMs = parseIsoDateMs(recordDate);
  const nowMs = Date.now();
  if (timestampMs > nowMs + ST_LOUIS_FED_MAX_FUTURE_SKEW_DAYS * DAY_MS) return "future-record";
  // An unreadable date (NaN) fails this comparison and stays rejected.
  return timestampMs >= nowMs - maxObservationAgeDays * DAY_MS ? null : "stale-record";
}

export function parseFredLatest(csv: string): { recordDate: string; rate: number } | null {
  const lines = csv.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 1; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const [recordDate, rateRaw] = line.split(",");
    if (!recordDate || !rateRaw) continue;
    const rate = parseRate(rateRaw);
    if (!isValidBenchmarkRate(rate)) continue;
    // The latest valid row decides, not the file: a bad date or an inadmissible
    // tail row must not let an older observation through as the "latest" print.
    // Date.parse rolls 2026-02-30 into March, so check the calendar date itself.
    return isValidIsoDateOnly(recordDate) ? { recordDate, rate } : null;
  }
  return null;
}

export async function tryFredCsv(
  url: string,
  signal: AbortSignal | undefined,
  maxObservationAgeDays: number,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  return fetchAndParseBenchmark({
    url,
    headers: { "User-Agent": ST_LOUIS_FED_USER_AGENT },
    parse: parseFredLatest,
    classify: ({ recordDate }) => classifyFredObservation(recordDate, maxObservationAgeDays),
    warnLabel: "FRED CSV",
    signal,
    onDiagnostic,
  });
}

// The St. Louis Fed graph CSV mirrors for IUDZOS2 expose the BoE SONIA
// Compounded Index with ISO dates (`YYYY-MM-DD,<index>`); the header and
// missing-value (".") rows fail the finite/positive checks and drop out. The
// derived rate is identical to the BoE source because it is the same index
// series and derivation window.
function parseFredSoniaCompoundedIndexCsv(csv: string): { recordDate: string; rate: number } | null {
  return parseSoniaCompoundedIndexCsv(csv, (date) => isValidIsoDateOnly(date) ? date : null);
}

// The St. Louis Fed graph endpoints are unbounded historical CSVs; a stale or
// future latest observation must trigger the next GBP fallback instead of
// being stamped as a fresh market benchmark for this cron run.
function classifyFredSoniaObservation({ recordDate }: { recordDate: string }): BenchmarkRecordRejection | null {
  return classifyFredObservation(recordDate, ST_LOUIS_FED_SONIA_MAX_OBSERVATION_AGE_DAYS);
}

export async function tryFredSoniaCompoundedIndex(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  return fetchAndParseBenchmark({
    url: FRED_SONIA_COMPOUNDED_INDEX_CSV_URL,
    headers: { "User-Agent": ST_LOUIS_FED_USER_AGENT },
    parse: parseFredSoniaCompoundedIndexCsv,
    classify: classifyFredSoniaObservation,
    warnLabel: "FRED SONIA Compounded Index CSV",
    returnFinalResponse: onDiagnostic != null,
    signal,
    onDiagnostic,
  });
}

export async function tryAlfredSoniaCompoundedIndex(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  return fetchAndParseBenchmark({
    url: ALFRED_SONIA_COMPOUNDED_INDEX_CSV_URL,
    headers: { "User-Agent": ST_LOUIS_FED_USER_AGENT },
    parse: parseFredSoniaCompoundedIndexCsv,
    classify: classifyFredSoniaObservation,
    warnLabel: "ALFRED SONIA Compounded Index CSV",
    returnFinalResponse: onDiagnostic != null,
    signal,
    onDiagnostic,
  });
}
