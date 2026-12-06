import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "./status-thresholds";

export const API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC = STATUS_ALLOWED_FUTURE_SKEW_SEC;
export const API_FRESHNESS_ALLOWED_FUTURE_SKEW_MS = STATUS_ALLOWED_FUTURE_SKEW_SEC * 1_000;

export interface FreshnessAge {
  ageSeconds: number;
  futureSkewSeconds: number;
}

/**
 * Measure a producer timestamp without allowing clock skew to become a
 * negative public age. Callers decide how excessive future skew affects their
 * availability/status contract.
 */
export function measureFreshnessAge(
  nowSec: number,
  updatedAtSec: number,
  allowedFutureSkewSec: number,
): FreshnessAge {
  if (!Number.isFinite(nowSec) || !Number.isFinite(updatedAtSec)) {
    throw new TypeError("Freshness timestamps must be finite");
  }
  if (!Number.isFinite(allowedFutureSkewSec) || allowedFutureSkewSec < 0) {
    throw new RangeError("Allowed freshness future skew must be finite and nonnegative");
  }
  const rawAgeSeconds = Math.floor(nowSec) - Math.floor(updatedAtSec);
  return {
    ageSeconds: Math.max(0, rawAgeSeconds),
    futureSkewSeconds: Math.max(0, -rawAgeSeconds),
  };
}

export type FreshnessTimestampReason = "missing-timestamp" | "invalid-timestamp" | "future-timestamp";

/** Timestamp admission is separate from each consumer's age/retention budget. */
export function assessFreshnessTimestamp(
  nowSec: number,
  updatedAtSec: number | null | undefined,
  allowedFutureSkewSec = API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC,
): { ageSeconds: number; reason: null } | { ageSeconds: null; reason: FreshnessTimestampReason } {
  if (updatedAtSec == null) return { ageSeconds: null, reason: "missing-timestamp" };
  if (!Number.isFinite(nowSec) || !Number.isFinite(updatedAtSec)) {
    return { ageSeconds: null, reason: "invalid-timestamp" };
  }
  const age = measureFreshnessAge(nowSec, updatedAtSec, allowedFutureSkewSec);
  return age.futureSkewSeconds > allowedFutureSkewSec
    ? { ageSeconds: null, reason: "future-timestamp" }
    : { ageSeconds: age.ageSeconds, reason: null };
}

/** Millisecond-precision sibling of `assessFreshnessTimestamp` for UI freshness clocks. */
export function assessFreshnessTimestampMs(
  nowMs: number,
  updatedAtMs: number | null | undefined,
  allowedFutureSkewMs = API_FRESHNESS_ALLOWED_FUTURE_SKEW_MS,
): { ageMs: number; reason: null } | { ageMs: null; reason: FreshnessTimestampReason } {
  if (updatedAtMs == null) return { ageMs: null, reason: "missing-timestamp" };
  if (!Number.isFinite(nowMs) || !Number.isFinite(updatedAtMs)) {
    return { ageMs: null, reason: "invalid-timestamp" };
  }
  if (!Number.isFinite(allowedFutureSkewMs) || allowedFutureSkewMs < 0) {
    throw new RangeError("Allowed freshness future skew must be finite and nonnegative");
  }
  const rawAgeMs = nowMs - updatedAtMs;
  if (-rawAgeMs > allowedFutureSkewMs) {
    return { ageMs: null, reason: "future-timestamp" };
  }
  return { ageMs: Math.max(0, rawAgeMs), reason: null };
}
