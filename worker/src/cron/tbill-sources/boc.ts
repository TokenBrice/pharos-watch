import { z } from "zod";
import { BOC_BANK_RATE_URL } from "./shared";
import { USER_AGENT } from "../../lib/constants";
import { parseJsonObjectWithSchema } from "../../lib/json-parse";
import { type BenchmarkResponseDiagnostic, fetchAndParseBenchmark, isValidBenchmarkRate, parseRate } from "./shared";

const BocValetSeriesSchema = z.object({ observations: z.array(z.record(z.string(), z.unknown())) });

/**
 * Parse a Bank of Canada Valet observations response. Shape:
 *   { observations: [{ d: "YYYY-MM-DD", V39078: { v: "4.75" } }] }
 */
export function parseBocValetSeries(
  json: string,
  seriesCode: string,
): { recordDate: string; rate: number } | null {
  const observations = parseJsonObjectWithSchema(json, BocValetSeriesSchema)?.observations;
  if (!observations || observations.length === 0) return null;
  for (let i = observations.length - 1; i >= 0; i--) {
    const obs = observations[i];
    const d = typeof obs?.d === "string" ? obs.d : null;
    const cell = obs?.[seriesCode] as { v?: unknown } | undefined;
    const rate = parseRate(typeof cell?.v === "string" ? cell.v : null);
    if (!d || !isValidBenchmarkRate(rate)) continue;
    return { rate, recordDate: d };
  }
  return null;
}

/** Bank Rate, not CORRA; the failure id `boc-corra-failed` keeps its old name so stored records stay comparable. */
export async function tryBocBankRate(
  signal?: AbortSignal,
  onDiagnostic?: (diagnostic: BenchmarkResponseDiagnostic) => void,
): Promise<{ rate: number; recordDate: string } | null> {
  return fetchAndParseBenchmark({
    url: BOC_BANK_RATE_URL,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
    parse: (body) => parseBocValetSeries(body, "V39078"),
    warnLabel: "BoC Valet Bank Rate",
    signal,
    onDiagnostic,
  });
}
