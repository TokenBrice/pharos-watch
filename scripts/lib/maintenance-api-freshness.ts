import { z } from "zod";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { detailSnapshotSourceUpdatedAt, parseDetailSnapshotSourceClock } from "@shared/lib/detail-snapshot-inputs";
import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "@shared/lib/status-thresholds";
import { isFreshnessWarningHeader } from "@shared/lib/warning-headers";

export interface MapTransportFreshness {
  sourceUpdatedAtSec: number | null;
  sourceClock: "x-data-updated-at" | "http-date-age" | null;
  sourceHeaders: Record<"X-Data-Updated-At" | "X-Data-Age" | "Date" | "Age" | "Warning", string | null>;
  reason: string | null;
}

export interface MapSupplyFreshness extends MapTransportFreshness {
  status: "fresh" | "stale" | "future" | "unavailable";
  assessedAtSec: number;
  ageSec: number | null;
  maxAgeSec: number;
}

export function readMapTransportFreshness(headers: Headers): MapTransportFreshness {
  const sourceHeaders = {
    "X-Data-Updated-At": headers.get("X-Data-Updated-At"),
    "X-Data-Age": headers.get("X-Data-Age"),
    Date: headers.get("Date"),
    Age: headers.get("Age"),
    Warning: headers.get("Warning"),
  };
  const unavailable = (reason: string): MapTransportFreshness => ({
    sourceHeaders, sourceUpdatedAtSec: null, sourceClock: null, reason,
  });
  for (const name of ["X-Data-Updated-At", "X-Data-Age", "Age"] as const) {
    const value = sourceHeaders[name];
    if (value !== null && parseDetailSnapshotSourceClock(value) === null) return unavailable(`invalid-${name.toLowerCase()}`);
  }
  const dateMs = Date.parse(sourceHeaders.Date ?? "");
  if (sourceHeaders.Date !== null && (!Number.isFinite(dateMs) || dateMs < 0)) return unavailable("invalid-date");
  const absoluteClock = sourceHeaders["X-Data-Updated-At"];
  let reconstructedSec: number | null = null;
  if (absoluteClock === null) {
    // Date alone describes a response, not the source generation. Missing
    // source provenance must never become a request-time source clock.
    if (sourceHeaders.Date === null || sourceHeaders["X-Data-Age"] === null) return unavailable("missing-source-provenance");
    reconstructedSec = dateMs / 1000 - Number(sourceHeaders.Age ?? 0) - Number(sourceHeaders["X-Data-Age"]);
    if (!Number.isFinite(reconstructedSec) || reconstructedSec < 0) return unavailable("invalid-source-clock");
  }
  let clockHeaders = headers;
  if (absoluteClock === null && sourceHeaders.Age === null) {
    // Preserve the raw absent header while making the map's existing
    // zero-edge-residence policy explicit to the stricter shared helper.
    clockHeaders = new Headers(headers);
    clockHeaders.set("Age", "0");
  }
  const sourceUpdatedAtMs = detailSnapshotSourceUpdatedAt(undefined, clockHeaders);
  // A rejected future Date is still a named clock cause: the shared helper
  // refuses to admit it, but the map must not report it as a malformed clock.
  if (sourceUpdatedAtMs === null && reconstructedSec !== null
      && reconstructedSec * 1000 > Date.now() + STATUS_ALLOWED_FUTURE_SKEW_SEC * 1000) {
    return unavailable("future-source-clock");
  }
  if (sourceUpdatedAtMs === null) return unavailable("invalid-source-clock");
  return {
    sourceHeaders,
    sourceUpdatedAtSec: sourceUpdatedAtMs / 1000,
    sourceClock: absoluteClock === null ? "http-date-age" : "x-data-updated-at",
    reason: null,
  };
}

export function assessMapSupplyFreshness(transport: MapTransportFreshness, assessedAtSec: number): MapSupplyFreshness {
  const ageSec = transport.sourceUpdatedAtSec === null ? null : assessedAtSec - transport.sourceUpdatedAtSec;
  // Producer-cadence admission (2x `sync-stablecoins`), like the PSI gate: the 600s
  // endpoint advisory budget is shorter than the 900s producer interval, so it
  // rejected ordinary between-write ages and any single missed cycle.
  const maxAgeSec = STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC;
  const staleWarning = transport.sourceHeaders.Warning !== null && isFreshnessWarningHeader(transport.sourceHeaders.Warning);
  const status = staleWarning ? "stale"
    : transport.reason === "future-source-clock" ? "future"
    : ageSec === null ? "unavailable" : ageSec < 0 ? "future" : ageSec >= maxAgeSec ? "stale" : "fresh";
  const reason = staleWarning ? "stale-warning"
    : transport.reason ?? (status === "future" ? "future-source-clock" : status === "stale" ? "source-too-old" : null);
  return { ...transport, assessedAtSec, ageSec, maxAgeSec, status, reason };
}

export function fresh(timestamp: number, now: number, maxAge = 7200): boolean {
  return Number.isInteger(timestamp) && timestamp > 0 && timestamp <= now + 60 && now - timestamp <= maxAge;
}

export function socialSourceClock(data: unknown, headers: Headers, path: string, nowSec: number, maxAge: number, historical: boolean) {
  const meta = z.object({ _meta: z.object({ updatedAt: z.number(), status: z.string() }).optional(), updatedAt: z.number().optional(), asOfSec: z.number().optional() }).passthrough().safeParse(data);
  const ageHeader = headers.get("x-data-age");
  const age = ageHeader !== null && /^\d+$/.test(ageHeader) ? Number(ageHeader) : null;
  const edgeAgeHeader = headers.get("age");
  const edgeAge = edgeAgeHeader !== null && /^\d+$/.test(edgeAgeHeader) ? Number(edgeAgeHeader) : 0;
  const candidates = [...(meta.success ? [meta.data.asOfSec, meta.data._meta?.updatedAt, meta.data.updatedAt] : []), ...(age !== null ? [nowSec - age - edgeAge] : [])].filter((value): value is number => value !== undefined);
  const asOf = candidates.length ? Math.min(...candidates) : 0;
  const warning = headers.get("warning") ?? "";
  if (!historical && (!fresh(asOf, nowSec, maxAge) || candidates.some((timestamp) => timestamp > nowSec + 60) || isFreshnessWarningHeader(warning) || /timestamp.*future/i.test(warning)
    || (meta.success && meta.data._meta && meta.data._meta.status !== "fresh"))) throw new Error(`Stale or undated Pharos data: ${path.split("?")[0]}`);
  return asOf;
}
