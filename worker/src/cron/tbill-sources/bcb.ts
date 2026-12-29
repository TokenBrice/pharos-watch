import { throwIfAborted } from "../../lib/abort";
import { getCache } from "../../lib/db-cache";
import { BCB_SELIC_RELAY_CACHE_KEY, BcbSelicRelayPayloadSchema, classifyBcbSelicObservation } from "../../lib/tbill-sources/bcb";
import type { BenchmarkResponseDiagnostic } from "./shared";

export {
  classifyBcbSelicObservation,
  parseBcbSelicAnnualizedSeries,
  parseBcbSelicSeries,
  tryBcbSelic,
  tryBcbSelicAnnualized,
} from "../../lib/tbill-sources/bcb";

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
