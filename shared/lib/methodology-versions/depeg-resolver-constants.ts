import { DDR_METHODOLOGY_VERSION, DDR_METHODOLOGY_VERSION_LABEL } from "./depeg-resolver.generated";

/** Sub-component versions surfaced in the API _meta for reproducibility. */
export const DDR_RESOLUTION_RUBRIC_VERSION = "resolution-rubric-v4";
export const DDR_DURATION_MODEL_VERSION = "duration-landmark-v3";
export const DDR_INCIDENT_GROUPING_VERSION = "incident-group-v3";
export const DDR_SUPPORT_RULES_VERSION = "support-rules-v3";

/** DDRv2 public prediction policy version. */
export const DDR_PREDICTION_POLICY_VERSION = "sticky-24h-v1";

/**
 * Canonical version-stamp object covering all six DDR methodology version
 * constants. Spread into seal inputs and payloads so a version bump in this
 * file propagates to every site atomically.
 */
export const DDR_VERSION_STAMP = {
  methodologyVersion: DDR_METHODOLOGY_VERSION,
  methodologyVersionLabel: DDR_METHODOLOGY_VERSION_LABEL,
  predictionPolicyVersion: DDR_PREDICTION_POLICY_VERSION,
  resolutionRubricVersion: DDR_RESOLUTION_RUBRIC_VERSION,
  durationModelVersion: DDR_DURATION_MODEL_VERSION,
  incidentGroupingVersion: DDR_INCIDENT_GROUPING_VERSION,
  supportRulesVersion: DDR_SUPPORT_RULES_VERSION,
} as const;

/** DDRv3 forecast-readiness contract version. */
export const DDR_FORECAST_READINESS_VERSION = "readiness-72h-v1";

/** Strict early public locks require a forecast-readiness score greater than this threshold. */
export const DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD = 0.75;

/** DDRv3 readiness backstop: a public lock cannot wait beyond 72h under readiness-72h-v1. */
export const DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC = 72 * 3600;

/** Active public-lock backstop delay for pending canonical incidents under DDRv3. */
export const DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC = DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC;

/** Normal quarter-hour cron cadence plus edge jitter for on-time lock labeling. */
export const DDR_LOCK_ON_TIME_GRACE_SEC = 20 * 60;

/** DDRv4 cache/manifest generation values. */
export const DDR_SNAPSHOT_CACHE_GENERATION = 3;
export const DDRR_SNAPSHOT_CACHE_GENERATION = 4;
export const DDRR_REVIEWER_VERSION = "ddr-reviewer-v5";
