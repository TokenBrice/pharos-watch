import { freshDepegDeadBandNotices } from "../depeg-ledger-clock";
import {
  STATUS_BLACKLIST_THRESHOLDS,
  getBlacklistGapStatus,
  STATUS_MISSING_PRICE_THRESHOLDS,
  STATUS_RESERVE_COMPOSITION_THRESHOLDS,
  STATUS_RESERVE_COHORT_SLO,
  STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC,
  STATUS_ACTIVE_PRICE_BREADTH_MIN_GENERATIONS,
  countActivePriceBreadthGaps,
  getActiveAssetServiceBreadthThreshold,
  getActivePriceCoverageBreadthStatus,
  getCacheRatioThresholds,
  getStablecoinPublicationImpactStatus,
} from "@shared/lib/status-thresholds";
import { getCacheFreshnessRatio, getCacheFreshnessStatus } from "@shared/lib/cache-health";
import {
  getOverallCacheImpactStatus,
  getPublicProducerGraceBudget,
  PUBLIC_CIRCUIT_IMPACT_QUORUM,
  PUBLIC_PRODUCER_INTERVAL_SEC,
} from "@shared/lib/public-health";
import { classifyUnreadablePublicSections } from "@shared/lib/public-status-components";
import { CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";
import { D1_QUOTA_THRESHOLDS } from "@shared/lib/d1-capacity";
import { formatPercentFromRatio } from "@shared/lib/format";
import type { CanaryStatus, CronRunDetail, DataQuality, D1QuotaAssessment, D1QuotaMetric, StatusCause, StatusResponse } from "@shared/types/status";
import type { StatusHealthValue } from "@shared/types/status/core";
import type { PublicHealthAssessment } from "../public-health-assessment";
import { maxStatus, SEVERITY } from "../status-reliability-shared";
import type { OnchainDataQualityAssessment } from "./onchain-data-quality";
import type { SupplyIntegrityAssessment } from "./supply-integrity-quality";
import { SCHEDULED_DELIVERY_LAG_SIGNAL, type CronFindingJobs, type ScheduledDeliveryLagSummary } from "./cron-health";
import { getSourceFailureMessage } from "./section-errors";
import { expiringReviews } from "./evaluation-causes";
import { SAFETY_PUBLICATION_SIZE_HEADROOM_WARN_RATIO, SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES, type SafetyPublicationSizeObservation } from "./safety-publication-size";
import { resolveDepegBlindEventReviews } from "../canary-checks-depeg";
import {
  STABLECOIN_MARKET_HOURS_CALENDARS,
  STABLECOIN_PRICE_GAP_REVIEWS,
  type StablecoinPriceGapReview,
} from "../stablecoin-publication-reviews";

const REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD = 5;


// Dataset-level publication budget for the DEX liquidity cache (one missed
// four-hour scoring runway). This is the cache's endpoint freshness budget from
// the shared lane descriptor — deliberately distinct from the per-row
// `DEX_FRESHNESS_SEC` admission window that gates individual `dex_prices`
// rows for depeg logic.
const DEX_DATASET_ENDPOINT_MAX_AGE_SEC = CACHE_FRESHNESS_LANES.dexLiquidity.endpointMaxAgeSec;

// The DEX→DEWS dependency cause fires once the DEX liquidity cache is more than this many
// availability budgets behind, with DEWS already outside its own published band.
const DEWS_DOWNSTREAM_DEX_RATIO_GATE = 2;

export interface ReserveCompositionAssessment {
  bootstrap: boolean;
  status: Exclude<StatusResponse["reserveComposition"]["status"], "unavailable">;
  freshCoverageRatio: number;
  authoritativeFreshCoverageRatio: number;
}

export function evaluateReserveCompositionStatus(
  reserveComposition: Exclude<StatusResponse["reserveComposition"], { status: "unavailable" }>,
): ReserveCompositionAssessment {
  const configured = reserveComposition.healthConfiguredCoins ?? reserveComposition.configuredCoins;
  const fresh = reserveComposition.healthFreshCoins ?? reserveComposition.freshCoins;
  const bootstrap = configured > 0 && reserveComposition.lastSuccessAt == null
    && (reserveComposition.acknowledgedFeedIds?.length ?? 0) === 0;
  const authoritativeFreshCoins = reserveComposition.healthAuthoritativeFreshCoins ??
    (reserveComposition.independentFreshEligible
      + reserveComposition.independentFreshUnverified + reserveComposition.staticValidatedFresh);
  const freshCoverageRatio = configured > 0 ? fresh / configured : reserveComposition.configuredCoins > 0 ? 1 : 0;
  const authoritativeFreshCoverageRatio = configured > 0 ? authoritativeFreshCoins / configured : reserveComposition.configuredCoins > 0 ? 1 : 0;
  const hasPersistentlyStaleIndependentFeeds = (reserveComposition.unacknowledgedPersistentlyStaleIndependentCoins
    ?? reserveComposition.persistentlyStaleIndependentCoins).length > 0;
  const hasUncertainWrites = reserveComposition.writeTimeoutUncertain > 0;
  const status: StatusResponse["reserveComposition"]["status"] =
    bootstrap || configured === 0
      ? hasUncertainWrites ? "degraded" : "healthy"
      : fresh === 0
        ? "stale"
        : freshCoverageRatio < STATUS_RESERVE_COMPOSITION_THRESHOLDS.degradedFreshCoverageRatio
            || authoritativeFreshCoverageRatio < STATUS_RESERVE_COMPOSITION_THRESHOLDS.degradedAuthoritativeCoverageRatio
            || hasPersistentlyStaleIndependentFeeds
            || hasUncertainWrites
          ? "degraded"
          : "healthy";

  return { bootstrap, status, freshCoverageRatio, authoritativeFreshCoverageRatio };
}

export interface StatusRuleEvaluation {
  status: StatusHealthValue;
  causes: StatusCause[];
}

export type StatusRule<Input> = (input: Input) => Partial<StatusRuleEvaluation> | null;

function evaluateStatusRuleSet<Input>(
  input: Input,
  rules: readonly StatusRule<Input>[],
  initialStatus: StatusHealthValue = "healthy",
): StatusRuleEvaluation {
  let status = initialStatus;
  const causes: StatusCause[] = [];

  for (const rule of rules) {
    const result = rule(input);
    if (result == null) continue;
    if (result.status != null && SEVERITY[result.status] > SEVERITY[status]) {
      status = result.status;
    }
    if (result.causes != null) causes.push(...result.causes);
  }

  return { status, causes };
}

type CauseDetails = Pick<StatusCause, "metric" | "value" | "threshold" | "subjects">;

/** Append the named jobs to a counted cron cause; counts alone never say what to inspect. */
function withJobs(message: string, jobs: readonly string[] | undefined): { message: string; subjects?: string[] } {
  if (!jobs || jobs.length === 0) return { message };
  const shown = jobs.slice(0, 6);
  const more = jobs.length - shown.length;
  return { message: `${message} Jobs: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`, subjects: [...jobs] };
}

/** A warning or critical cause compiles only with a code from `RUNBOOK_BY_CODE`; an info code may omit one. */
export type CauseCode<Severity extends StatusCause["severity"]> = "info" extends Severity
  ? ([Severity] extends ["info"] ? string : RunbookCode) : RunbookCode;

function makeCause<Severity extends StatusCause["severity"]>(
  layer: StatusCause["layer"],
  code: CauseCode<Severity>,
  severity: Severity,
  message: string,
  details: CauseDetails = {},
): StatusCause {
  return withRunbook({ code, layer, severity, message, ...details });
}

export interface AvailabilityEvaluationInput {
  publicHealth: PublicHealthAssessment;
  availabilityImpactingCronErrors: number;
  availabilityImpactingUnhealthyCrons: number;
  availabilityImpactingConsecutiveCronErrors: number;
  watchUnhealthyCrons: number;
  degradedCronRuns: number;
  cronErrorCount: number;
  cronHistoryQueryFailed: boolean;
  cronProgressQueryFailed: boolean;
  cronLeaseQueryFailed: boolean;
  /** Job ids behind each count; optional so fixtures without them keep count-only messages. */
  cronFindingJobs?: Partial<CronFindingJobs>;
  /** Ops-only platform delivery lag; optional so fixtures without it emit no lag cause. */
  scheduledDeliveryLag?: ScheduledDeliveryLagSummary;
}

/**
 * Latest executed redemption-backstop coverage verdict. Capacity shortfalls
 * stay quality metadata on the producer run (the run publishes every row it
 * could resolve), so the status cause must read that run instead of inferring
 * coverage from the endpoint's renewed freshness clock. A generation without
 * those fields returns null (unknown), never a healthy zero.
 *
 * The floor counts only runtime missing capacity: `structuralMissingCapacity`
 * names the config/capability-derived rows excluded from the floor (reviewed
 * `unquantified` models, diagnostic-only observers, adapters that cannot emit
 * route-capacity telemetry, and deterministic evidence-model rejection
 * reasons). Generations published before that field existed report null for
 * it, and their totals are evaluated as-is rather than reinterpreted.
 */
export interface RedemptionCapacityCoverageEvidence {
  /** Producer run start clock: the generation this verdict applies to. */
  startedAt: number;
  /** Total missing-capacity rows, including structural rows. */
  unresolvedMissingCapacity: number;
  /** Config/capability-derived structural rows; null on legacy generations. */
  structuralMissingCapacity: number | null;
  /** Missing-capacity rows that count toward the floor (total minus structural). */
  runtimeMissingCapacity: number;
  missingCapacityOkThreshold: number;
  activeConfigured: number | null;
  /** Vault exits no RPC provider could read in this run; null on generations that do not report it. */
  exitProviderExhausted: number | null;
}

export function readRedemptionCapacityCoverage(
  runs: readonly Pick<CronRunDetail, "startedAt" | "status" | "metadata">[] | undefined,
): RedemptionCapacityCoverageEvidence | null {
  // The newest executed generation is the one the endpoint serves, even when
  // that run failed: its placeholder rows still carry a coverage verdict.
  const run = runs?.find((entry) =>
    entry.status === "ok" || entry.status === "degraded" || entry.status === "error");
  const metadata = run?.metadata;
  if (!run || !metadata) return null;
  const threshold = metadata.missingCapacityOkThreshold;
  const unresolved = metadata.unresolvedMissingCapacity;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)
    || typeof unresolved !== "number" || !Number.isFinite(unresolved)) return null;
  const structural = metadata.structuralMissingCapacity;
  const structuralMissingCapacity = typeof structural === "number"
    && Number.isFinite(structural) && structural >= 0
      ? structural
      : null;
  const runtimeMissingCapacity = unresolved -
    Math.min(structuralMissingCapacity ?? 0, unresolved);
  const activeConfigured = typeof metadata.activeConfigured === "number"
    && Number.isFinite(metadata.activeConfigured) ? metadata.activeConfigured : null;
  const exhausted = metadata.exitExecutionProviderExhausted;
  return {
    startedAt: run.startedAt,
    unresolvedMissingCapacity: unresolved,
    structuralMissingCapacity,
    runtimeMissingCapacity,
    missingCapacityOkThreshold: threshold,
    activeConfigured,
    exitProviderExhausted: typeof exhausted === "number" && Number.isFinite(exhausted) ? exhausted : null,
  };
}

export interface DataQualityEvaluationInput {
  nowSec: number;
  dataQuality: DataQuality;
  repairRunnerAutoRepairCount: number | null;
  reserveCompositionQueryFailed: boolean;
  missingPriceRatio: number;
  blacklistMissingRatio: number;
  blacklistRecentMissing: number;
  onchainAssessment: OnchainDataQualityAssessment;
  reserveCompositionStatus: StatusResponse["reserveComposition"]["status"];
  activePriceCoverageImpactStatus: PublicHealthAssessment["activePriceCoverageImpactStatus"];
  activePriceCoverage: PublicHealthAssessment["activePriceCoverage"];
  onchainAssessmentCauses: StatusCause[];
  reserveComposition: StatusResponse["reserveComposition"];
  /** Value, carry and daily-snapshot integrity; omitted only by legacy fixtures. */
  supplyIntegrityAssessment?: SupplyIntegrityAssessment;
  redemptionCapacityCoverage: RedemptionCapacityCoverageEvidence | null;
  /** Optional registry overrides for deterministic review-expiry tests. */
  priceGapReviews?: readonly StablecoinPriceGapReview[];
  marketHoursCalendars?: readonly { calendarId: string; reviewedAt: number; reviewDeadline: number }[];
}

function ruleResult(status: StatusHealthValue, causes: StatusCause[] = []): Partial<StatusRuleEvaluation> | null {
  return status === "healthy" && causes.length === 0 ? null : { status, causes };
}

function evaluateCacheDiagnostics(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  if (input.publicHealth.cacheFailures.length === 0) return null;
  const cacheTargets = input.publicHealth.cacheFailures
    .map((failure) => {
      const diagnostic = input.publicHealth.cacheDiagnostics.find((entry) => entry.key === failure.key);
      return diagnostic ? `${failure.key} via ${diagnostic.freshnessSource}` : failure.key;
    })
    .join(", ");
  return ruleResult("healthy", [
    makeCause("availability", "cache_freshness_query_failed", "info", `Cache freshness diagnostics were incomplete for: ${cacheTargets}.`),
  ]);
}

function evaluateFxDiagnostics(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const fxCache = input.publicHealth.caches["fx-rates"];
  if (!fxCache) return null;
  const causes: StatusCause[] = [];
  if (fxCache.mode === "cached-fallback") {
    causes.push(
      makeCause(
        "availability",
        "fx_cached_fallback",
        fxCache.consecutiveFallbackRuns != null && fxCache.consecutiveFallbackRuns >= 4 ? "warning" : "info",
        fxCache.warning ?? `FX references are running in cached fallback mode (${fxCache.consecutiveFallbackRuns ?? 0} consecutive runs).`,
        { metric: "fxFallbackRuns", value: fxCache.consecutiveFallbackRuns, threshold: 4 },
      ),
    );
  }
  if (fxCache.sourceStatus === "stale") {
    causes.push(
      makeCause(
        "availability",
        "fx_source_stale",
        "critical",
        fxCache.warning ??
          "Non-USD FX reference source data is stale relative to its expected source cadence even though usable FX rates still exist.",
        { metric: "fxSourceAgeSeconds", value: fxCache.sourceAgeSeconds ?? undefined },
      ),
    );
  } else if (fxCache.sourceStatus === "degraded") {
    causes.push(
      makeCause(
        "availability",
        "fx_source_degraded",
        "warning",
        fxCache.warning ?? "Non-USD FX reference source data is behind its expected update cadence.",
        { metric: "fxSourceAgeSeconds", value: fxCache.sourceAgeSeconds ?? undefined },
      ),
    );
  }
  return ruleResult("healthy", causes);
}

function evaluateCacheWarnings(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  if (input.publicHealth.cacheWarnings.length === 0) return null;
  return ruleResult(
    "healthy",
    input.publicHealth.cacheWarnings.map((message) => makeCause("availability", "cache_warning", "info", message)),
  );
}

function evaluateDexDiagnostics(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const dexLiquidityCache = input.publicHealth.caches["dex-liquidity"];
  const dewsCache = input.publicHealth.caches.dews;
  const causes: StatusCause[] = [];
  if (dexLiquidityCache?.ageSeconds != null && dexLiquidityCache.ageSeconds > DEX_DATASET_ENDPOINT_MAX_AGE_SEC) {
    causes.push(
      makeCause(
        "availability",
        "dex_pricing_bridge_stale",
        "warning",
        "The published DEX liquidity dataset has exceeded its endpoint freshness budget of one missed four-hour scoring runway. Individual DEX price observations use a separate trust window.",
        { metric: "dexLiquidityAgeSeconds", value: dexLiquidityCache.ageSeconds, threshold: DEX_DATASET_ENDPOINT_MAX_AGE_SEC },
      ),
    );
  }
  const dexLiquidityRatio = dexLiquidityCache != null ? getCacheFreshnessRatio(dexLiquidityCache) : null;
  if (
    dexLiquidityCache &&
    dewsCache &&
    !dewsCache.healthy &&
    dexLiquidityRatio != null &&
    dexLiquidityRatio > DEWS_DOWNSTREAM_DEX_RATIO_GATE
  ) {
    causes.push(
      makeCause(
        "availability",
        "dews_downstream_of_dex_liquidity",
        "warning",
        "DEWS freshness is downstream of DEX liquidity; the DEX liquidity dataset is more than twice its availability budget behind and DEWS is unhealthy, so investigate sync-dex-liquidity first.",
        {
          metric: "dexLiquidityAgeSeconds",
          value: dexLiquidityCache.ageSeconds ?? undefined,
          threshold: dexLiquidityCache.maxAge * DEWS_DOWNSTREAM_DEX_RATIO_GATE,
        },
      ),
    );
  }
  return ruleResult("healthy", causes);
}

function evaluateCircuitStatus(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const status = input.publicHealth.circuitQueryError == null ? input.publicHealth.circuitImpactStatus : "degraded";
  const causes: StatusCause[] = [];
  if (input.publicHealth.circuitQueryError) {
    causes.push(makeCause("availability", "circuit_query_failed", "warning", "Circuit breaker diagnostics unavailable (circuits-read-failed); availability cannot be confirmed."));
  } else if (input.publicHealth.openCircuitCount != null && input.publicHealth.openCircuitCount >= PUBLIC_CIRCUIT_IMPACT_QUORUM) {
    causes.push(
      makeCause(
        "availability",
        "open_circuit_groups",
        "warning",
        `${input.publicHealth.openCircuitCount} circuit breaker groups are currently open.`,
        { metric: "openCircuits", value: input.publicHealth.openCircuitCount, threshold: PUBLIC_CIRCUIT_IMPACT_QUORUM },
      ),
    );
  }
  return ruleResult(status, causes);
}

const D1_QUOTA_CAUSE_CODE_PATTERN = /^d1_rows_(?:read|written)_quota_/;

function d1QuotaCause(
  metricKey: "rowsRead" | "rowsWritten",
  metric: D1QuotaMetric,
): StatusCause | null {
  if (metric.thresholdState !== "watch" && metric.thresholdState !== "warning") return null;
  const label = metricKey === "rowsRead" ? "rows read" : "rows written";
  const machineKey = metricKey === "rowsRead" ? "rows_read" : "rows_written";
  return makeCause(
    "availability",
    `d1_${machineKey}_quota_${metric.thresholdState}`,
    metric.thresholdState === "warning" ? "warning" : "info",
    `Projected monthly D1 ${label} (trailing 24h × 30) are ${metric.utilizationPercent}% of the paid included allowance. Ops-only cost signal; public health is unaffected.`,
    {
      metric: metricKey === "rowsRead" ? "d1RowsReadQuotaPercent" : "d1RowsWrittenQuotaPercent",
      value: metric.utilizationPercent ?? undefined,
      threshold: metric.crossedThresholdPercent ?? D1_QUOTA_THRESHOLDS.watchPercent,
    },
  );
}

/**
 * Billing-quota causes are ops-only (owner decision D10): they carry named
 * machine reasons for operators but never contribute an availability status.
 */
export function evaluateD1QuotaCauses(
  quota: D1QuotaAssessment | null | undefined,
): StatusCause[] {
  if (!quota) return [];
  const causes = [
    d1QuotaCause("rowsRead", quota.rowsRead),
    d1QuotaCause("rowsWritten", quota.rowsWritten),
  ];
  return causes.filter((cause): cause is StatusCause => cause != null);
}

/** Recognizes the ops-only quota vocabulary so merged causes are replaced, never duplicated. */
function isD1QuotaCause(cause: StatusCause): boolean {
  return D1_QUOTA_CAUSE_CODE_PATTERN.test(cause.code);
}

/**
 * Merges the current quota state into an existing availability cause list.
 * The caller owns status: this never changes the availability/public verdict.
 */
export function mergeD1QuotaCauses(
  causes: readonly StatusCause[],
  quota: D1QuotaAssessment | null | undefined,
): StatusCause[] {
  return [
    ...causes.filter((cause) => !isD1QuotaCause(cause)),
    ...evaluateD1QuotaCauses(quota),
  ];
}

/**
 * Safety Score publication size headroom is ops-only, like D1 quota: it warns
 * before a write cap rejects the next publication and never changes a status.
 * Transport ratios and absolute raw headroom warn independently.
 */
export function evaluateSafetyPublicationSizeCauses(
  observation: SafetyPublicationSizeObservation | null | undefined,
): StatusCause[] {
  if (!observation || observation.kind === "absent") return [];
  if (observation.kind === "unavailable") {
    return [makeCause(
      "availability", "safety_score_publication_size_unavailable", "info",
      `Safety Score publication size headroom could not be measured (${observation.reason}).`,
    )];
  }
  const stored = observation.storedBytes / observation.storedCapBytes;
  const compressed = observation.compressedBytes / observation.compressedCapBytes;
  const ratio = Math.max(stored, compressed);
  const causes: StatusCause[] = [];
  const storedTighter = stored >= compressed;
  if (ratio > SAFETY_PUBLICATION_SIZE_HEADROOM_WARN_RATIO) causes.push(makeCause(
    "availability", "safety_score_publication_size_headroom_low", "warning",
    `Accepted Safety Score publication uses ${formatPercentFromRatio(stored, 1)} of the ${observation.storedCapBytes}-byte stored cap `
      + `(${observation.storedBytes} bytes) and ${formatPercentFromRatio(compressed, 1)} of the ${observation.compressedCapBytes}-byte `
      + `compressed write cap (${observation.compressedBytes} bytes); warning above ${formatPercentFromRatio(SAFETY_PUBLICATION_SIZE_HEADROOM_WARN_RATIO, 1)}. `
      + "Ops-only capacity signal; public health is unaffected.",
    {
      metric: storedTighter ? "safetyScorePublicationStoredBytes" : "safetyScorePublicationCompressedBytes",
      value: storedTighter ? observation.storedBytes : observation.compressedBytes,
      threshold: Math.floor((storedTighter ? observation.storedCapBytes : observation.compressedCapBytes)
        * SAFETY_PUBLICATION_SIZE_HEADROOM_WARN_RATIO),
      subjects: ["compute-safety-score-v9"],
    },
  ));
  const rawRemaining = observation.uncompressedCapBytes - observation.uncompressedBytes;
  if (rawRemaining < SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES) causes.push(makeCause(
    "availability", "safety_score_publication_size_headroom_low", "warning",
    `Accepted Safety Score publication has ${rawRemaining} bytes remaining below the ${observation.uncompressedCapBytes}-byte raw cap `
      + `(${observation.uncompressedBytes} bytes); warning below ${SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES} bytes remaining. `
      + "Ops-only capacity signal; public health is unaffected.",
    {
      metric: "safetyScorePublicationUncompressedBytes",
      value: observation.uncompressedBytes,
      threshold: observation.uncompressedCapBytes - SAFETY_PUBLICATION_SIZE_RAW_HEADROOM_WARN_BYTES,
      subjects: ["compute-safety-score-v9"],
    },
  ));
  return causes;
}

function evaluateD1Status(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const status = input.publicHealth.d1CapacityImpactStatus;
  const causes: StatusCause[] = [];
  if (input.publicHealth.d1CapacityQueryError) {
    causes.push(makeCause("availability", "d1_capacity_query_failed", "info", "D1 capacity diagnostics are temporarily unavailable."));
  } else {
    const capacity = input.publicHealth.d1Capacity;
    if (capacity && capacity.thresholdState !== "normal") {
      const exhaustion =
        capacity.daysUntilExhaustion == null
          ? "Exhaustion forecast is not yet available."
          : `Projected exhaustion is ${capacity.daysUntilExhaustion} days away.`;
      causes.push(makeCause(
        "availability",
        `d1_capacity_${capacity.thresholdState}`,
        capacity.thresholdState === "critical" ? "critical" : "warning",
        `D1 database utilization is ${capacity.utilizationPercent}% (${capacity.thresholdState}). ${exhaustion}`,
        { metric: "d1CapacityUtilizationPercent", value: capacity.utilizationPercent, threshold: capacity.crossedThresholdPercent ?? 60 },
      ));
    }
  }
  return ruleResult(status, causes);
}

type CronDiagnosticsInput = Pick<
  AvailabilityEvaluationInput,
  "cronHistoryQueryFailed" | "cronProgressQueryFailed" | "cronLeaseQueryFailed"
>;
type WatchCronErrorsInput = Pick<
  AvailabilityEvaluationInput,
  "cronErrorCount" | "availabilityImpactingCronErrors" | "cronFindingJobs"
>;
type WatchTailInput = Pick<
  AvailabilityEvaluationInput,
  "watchUnhealthyCrons" | "degradedCronRuns" | "cronFindingJobs" | "scheduledDeliveryLag"
>;

function evaluateCronDiagnosticQueries(input: CronDiagnosticsInput): Partial<StatusRuleEvaluation> | null {
  const causes: StatusCause[] = [];
  if (input.cronHistoryQueryFailed) causes.push(makeCause("availability", "cron_history_query_failed", "info", "Cron history query failed; cron health is temporarily unknown rather than unhealthy."));
  if (input.cronProgressQueryFailed) causes.push(makeCause("availability", "cron_progress_query_failed", "info", "Cron progress query failed; in-flight cron telemetry is temporarily unavailable."));
  if (input.cronLeaseQueryFailed) causes.push(makeCause("availability", "cron_lease_query_failed", "info", "Cron lease query failed; orphan-progress and expired-lease detection are temporarily unavailable."));
  return ruleResult("healthy", causes);
}

function evaluateWatchCronErrors(input: WatchCronErrorsInput): Partial<StatusRuleEvaluation> | null {
  const watchCronErrors = Math.max(0, input.cronErrorCount - input.availabilityImpactingCronErrors);
  return watchCronErrors > 0
    ? (() => {
      const named = withJobs(`${watchCronErrors} watch-tier cron job(s) currently have last-run status=error.`, input.cronFindingJobs?.watchErrors);
      return ruleResult("healthy", [makeCause("availability", "watch_cron_error_runs", "info", named.message, { metric: "watchCronErrors", value: watchCronErrors, threshold: 1, subjects: named.subjects })]);
    })()
    : null;
}

function evaluateWatchTailDiagnostics(input: WatchTailInput): Partial<StatusRuleEvaluation> | null {
  const causes: StatusCause[] = [];
  if (input.watchUnhealthyCrons > 0) {
    const named = withJobs(`${input.watchUnhealthyCrons} watch-tier cron job(s) are unavailable/stale.`, input.cronFindingJobs?.watchUnhealthy);
    causes.push(makeCause("availability", "watch_unhealthy_crons_present", "info", named.message, { metric: "watchUnhealthyCrons", value: input.watchUnhealthyCrons, threshold: 1, subjects: named.subjects }));
  }
  if (input.degradedCronRuns > 0) {
    const named = withJobs(`${input.degradedCronRuns} cron job(s) have fresh degraded terminal attempts reporting incomplete required work.`, input.cronFindingJobs?.degraded);
    causes.push(makeCause("availability", "degraded_cron_warning", "info", named.message, { metric: "degradedCrons", value: input.degradedCronRuns, threshold: 1, subjects: named.subjects }));
  }
  // Platform delivery lag is an operator signal, never a status or public impact:
  // late starts are already graded by the producers' own freshness budgets.
  const lag = input.scheduledDeliveryLag;
  const { windowSec, lateAfterSec, warnAtLateSlots } = SCHEDULED_DELIVERY_LAG_SIGNAL;
  if (lag?.queryFailed) {
    causes.push(makeCause("availability", "scheduled_delivery_lag_query_failed", "info", "Scheduled slot delivery-lag query failed; late-start counts are unknown, not zero."));
  } else if (lag?.lateSlots != null && lag.lateSlots >= warnAtLateSlots) {
    causes.push(makeCause(
      "availability",
      "scheduled_delivery_lag_elevated",
      "warning",
      `${lag.lateSlots} of ${lag.startedSlots} scheduled slot(s) started in the last ${windowSec / 60} min began more than ${lateAfterSec}s after their slot time `
        + `(warning at ${warnAtLateSlots}; maximum lag ${lag.maxLagSec}s). Platform delivery is late; see the cron delivery runbook.`,
      { metric: "scheduledSlotsStartedLate", value: lag.lateSlots, threshold: warnAtLateSlots },
    ));
  }
  return ruleResult("healthy", causes);
}

/**
 * Informational availability causes whose numbers come straight from the cron
 * health read. `/api/status` rebuilds `crons` and `summary` from a live
 * `loadCronHealth` call while serving the cached raw assessment, so these
 * causes must be re-derived from that same read — otherwise one response can
 * claim "N cron job(s) are in fallback/degraded mode" (cached) next to
 * `summary.degradedCrons` (live) with different values (R5: one authority).
 */
const CRON_DERIVED_AVAILABILITY_CAUSE_CODES = [
  "cron_history_query_failed",
  "cron_progress_query_failed",
  "cron_lease_query_failed",
  "watch_cron_error_runs",
  "watch_unhealthy_crons_present",
  "degraded_cron_warning",
  "scheduled_delivery_lag_query_failed",
  "scheduled_delivery_lag_elevated",
] as const;

export type CronDerivedAvailabilityCauseInputs = CronDiagnosticsInput & WatchCronErrorsInput & WatchTailInput;

export function rebuildCronDerivedAvailabilityCauses(
  availabilityCauses: StatusCause[],
  input: CronDerivedAvailabilityCauseInputs,
): StatusCause[] {
  const cronDerivedCodes: readonly string[] = CRON_DERIVED_AVAILABILITY_CAUSE_CODES;
  const liveCauses = [
    evaluateCronDiagnosticQueries(input),
    evaluateWatchCronErrors(input),
    evaluateWatchTailDiagnostics(input),
  ].flatMap((rule) => rule?.causes ?? []);
  return [
    ...availabilityCauses.filter((cause) => !cronDerivedCodes.includes(cause.code)),
    ...liveCauses,
  ];
}

/**
 * Availability causes owned by the live scheduler-liveness read. `/api/status`
 * replaces, never merges, the cached copies so one response cannot publish
 * stale lane evidence beside the live observation (R5: one authority).
 */
export const SCHEDULER_LIVENESS_AVAILABILITY_CAUSE_CODES = [
  "scheduler_liveness_unavailable",
  "scheduled_delivery_stalled",
  "heavy_scheduler_liveness_unavailable",
  "heavy_scheduled_delivery_stalled",
  "expected_scheduled_lane_unhealthy",
] as const;

export function evaluateSchedulerLiveness(scheduler: PublicHealthAssessment["schedulerLiveness"]): StatusRuleEvaluation {
  const causes: StatusCause[] = [];
  let status: StatusHealthValue = "healthy";
  // A rejected slot-start read holds (ADR-42, the classifier's `scheduler`
  // sections): the cause stays at info and the lane adds no status.
  const readFailed = (lane: { readFailed?: true }) => lane.readFailed === true;
  if (scheduler.status !== "healthy") {
    const unavailable = scheduler.status === "unavailable";
    status = readFailed(scheduler) ? "healthy" : scheduler.status === "unavailable" ? "degraded" : scheduler.status;
    causes.push(makeCause(
      "availability", unavailable ? "scheduler_liveness_unavailable" : "scheduled_delivery_stalled",
      readFailed(scheduler) ? "info" : status === "stale" ? "critical" : "warning",
      unavailable ? `Scheduler delivery evidence unavailable (${scheduler.unavailableReason}; warning >${scheduler.warningAfterSec}s; stale >${scheduler.staleAfterSec}s).`
        : `A required five-minute lane has not started for ${scheduler.ageSeconds}s (all three must start; warning >${scheduler.warningAfterSec}s; stale >${scheduler.staleAfterSec}s).`,
      { metric: "schedulerDeliveryAgeSeconds", value: scheduler.ageSeconds ?? undefined, threshold: scheduler.warningAfterSec },
    ));
  }
  const heavy = scheduler.heavy;
  if (heavy.status !== "healthy") {
    const unavailable = heavy.status === "unavailable";
    const heavyStatus: StatusHealthValue = readFailed(heavy) ? "healthy" : heavy.status === "unavailable" ? "degraded" : heavy.status;
    status = maxStatus(status, heavyStatus);
    causes.push(makeCause(
      "availability", unavailable ? "heavy_scheduler_liveness_unavailable" : "heavy_scheduled_delivery_stalled",
      readFailed(heavy) ? "info" : heavyStatus === "stale" ? "critical" : "warning",
      unavailable ? `Heavy scheduler delivery evidence unavailable (${heavy.unavailableReason}; warning >${heavy.warningAfterSec}s; stale >${heavy.staleAfterSec}s).`
        : `Heavy lane ${heavy.scheduleKey} has not started for ${heavy.ageSeconds}s (warning >${heavy.warningAfterSec}s; stale >${heavy.staleAfterSec}s).`,
      { metric: "heavySchedulerDeliveryAgeSeconds", value: heavy.ageSeconds ?? undefined, threshold: heavy.warningAfterSec },
    ));
  }
  // Registry-derived lanes own their own budgets. The aggregate follows the
  // oldest of the three five-minute lane starts (Math.min), so it only names
  // those lanes when it is itself reporting; otherwise a lone stalled lane
  // would leave no cause at all.
  const coveredLanes = new Set([
    ...(scheduler.status === "healthy" ? [] : scheduler.lanes.map((lane) => lane.scheduleKey)),
    ...(heavy.scheduleKey ? [heavy.scheduleKey] : []),
  ]);
  // Unreadable lane evidence is named by the external delivery monitor and by
  // the aggregate unavailable cause; only an aged lane adds a status cause.
  const laneFailures = (scheduler.expectedLanes ?? []).filter((lane) =>
    (lane.status === "degraded" || lane.status === "stale") && !coveredLanes.has(lane.scheduleKey));
  if (laneFailures.length > 0) {
    const evidence = laneFailures.map((lane) =>
      `${lane.scheduleKey} (${lane.status} ${lane.ageSeconds ?? "?"}s; warn >${lane.warningAfterSec}s / stale >${lane.staleAfterSec}s)`,
    ).join(", ");
    causes.push(makeCause(
      "availability", "expected_scheduled_lane_unhealthy", "info",
      `${laneFailures.length} scheduled slot lane(s) lack a start inside their delivery budget: ${evidence}.`,
      { metric: "unhealthyExpectedLanes", value: laneFailures.length, threshold: 1 },
    ));
  }
  return { status, causes };
}

function evaluateSafetyScoreStatus(input: AvailabilityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const status = input.publicHealth.safetyScoreImpactStatus;
  const publication = input.publicHealth.safetyScorePublication;
  const budget = getPublicProducerGraceBudget(PUBLIC_PRODUCER_INTERVAL_SEC.safetyScores);
  if (status === "healthy") {
    // A hold with in-budget accepted scores is an operator notice, not an availability floor.
    if (publication?.status !== "held") return null;
    return ruleResult(status, [makeCause(
      "availability", "safety_score_publication_held", "info",
      `Safety Score publication is held while required inputs recover (${publication.reasons.map((entry) => entry.code).join(", ") || "safety-score-publication-held"}); the accepted generation ${publication.acceptedPublicationGenerationId ?? "unknown"} is inside its public budget (delayed >${budget.delayedAfterSec}s).`,
    )]);
  }
  const unavailableReason = input.publicHealth.safetyScorePublicationUnavailableReason;
  const code = unavailableReason || !publication
    ? "safety_score_publication_unavailable"
    : publication.acceptedAtSec == null
      ? "safety_score_publication_missing"
      : publication.status === "held"
        ? "safety_score_publication_held"
        : "safety_score_publication_stale";
  const reason = unavailableReason || !publication
    ? `Safety Score publication evidence is unavailable (${unavailableReason ?? "safety-score-publication-unavailable"}).`
    : publication.acceptedAtSec == null
      ? "No accepted Safety Score publication is available."
      : publication.status === "held"
        ? `Safety Score publication is held while required inputs recover (${publication.reasons.map((entry) => entry.code).join(", ") || "safety-score-publication-held"}).`
        : "The accepted Safety Score publication is past its public freshness budget.";
  const accepted = publication?.acceptedAtSec == null
    ? ""
    : ` Last accepted generation ${publication.acceptedPublicationGenerationId ?? "unknown"} at ${publication.acceptedAtSec}; public budget delayed >${budget.delayedAfterSec}s, degraded >${budget.degradedAfterSec}s.`;
  return ruleResult(status, [makeCause(
    "availability", code, status === "stale" ? "critical" : "warning", `${reason}${accepted}`,
  )]);
}

/**
 * ADR-42 (T-2): a rule whose own evidence could not be read holds instead of
 * colouring. Its causes stay visible at info, and the self-check holds the
 * operator state on the same proven read failure, so nothing clears either.
 */
function holdOnReadFailure<Input>(unreadable: (input: Input) => boolean, rule: StatusRule<Input>): StatusRule<Input> {
  return (input) => {
    const result = rule(input);
    return result && unreadable(input)
      ? { status: "healthy", causes: (result.causes ?? []).map((cause) => ({ ...cause, severity: "info" as const })) }
      : result;
  };
}

/** The public classifier is the one authority for which section failed to read. */
const sectionUnreadable = (section: string) => (input: AvailabilityEvaluationInput) =>
  classifyUnreadablePublicSections(input.publicHealth).includes(section);

const AVAILABILITY_STATUS_RULES: readonly StatusRule<AvailabilityEvaluationInput>[] = [
  (input) => input.publicHealth.schedulerLiveness ? evaluateSchedulerLiveness(input.publicHealth.schedulerLiveness) : null,
  holdOnReadFailure(sectionUnreadable("safety-score-publication"), evaluateSafetyScoreStatus),
  (input) => {
      const unreadable = classifyUnreadablePublicSections(input.publicHealth);
      const readable = Object.fromEntries(Object.entries(input.publicHealth.caches)
        .filter(([key]) => !unreadable.includes(`cache:${key}`)));
      const status = unreadable.some((section) => section.startsWith("cache:"))
        ? getOverallCacheImpactStatus(readable) : input.publicHealth.cacheImpactStatus;
      const unavailableCauses: StatusCause[] = [];
      let worstCacheBreach:
        | { key: string; ratio: number; thresholds: ReturnType<typeof getCacheRatioThresholds>; tier: "degraded" | "stale" }
        | null = null;
      for (const [key, cache] of Object.entries(input.publicHealth.caches)) {
        const tier = getCacheFreshnessStatus(cache, key);
        if (tier === "healthy") continue;
        const ratio = getCacheFreshnessRatio(cache);
        if (ratio == null) {
          unavailableCauses.push(makeCause(
            "availability", "cache_freshness_unavailable", key in readable ? "critical" : "info",
            `Cache freshness unavailable (${key}: ${cache.timestampReason ?? cache.warning ?? "missing-timestamp"}).`,
          ));
          continue;
        }
        if (
          worstCacheBreach == null
          || (tier === "stale" && worstCacheBreach.tier === "degraded")
          || (tier === worstCacheBreach.tier && ratio > worstCacheBreach.ratio)
        ) {
          worstCacheBreach = { key, ratio, thresholds: getCacheRatioThresholds(key), tier };
        }
      }
      if (status === "healthy" && worstCacheBreach == null && unavailableCauses.length === 0) return null;
      const cause = worstCacheBreach
        ? makeCause(
            "availability",
            worstCacheBreach.tier === "stale" ? "cache_ratio_stale" : "cache_ratio_degraded",
            worstCacheBreach.tier === "stale" ? "critical" : "warning",
            `Cache freshness exceeded ${worstCacheBreach.tier} threshold (${worstCacheBreach.key} at ${worstCacheBreach.ratio.toFixed(2)}x > ` +
              `${worstCacheBreach.thresholds[worstCacheBreach.tier].toFixed(2)}x).`,
            { metric: "worstCacheRatio", value: worstCacheBreach.ratio, threshold: worstCacheBreach.thresholds[worstCacheBreach.tier] },
          )
        : null;
      return ruleResult(status, [...unavailableCauses, ...(cause ? [cause] : [])]);
  },
  evaluateCacheDiagnostics,
  evaluateFxDiagnostics,
  evaluateCacheWarnings,
  evaluateDexDiagnostics,
  holdOnReadFailure(sectionUnreadable("mint-burn"), (input) => {
    const status = input.publicHealth.mintBurnQueryError
      ? "degraded"
      : input.publicHealth.mintBurnBootstrap ? "healthy" : input.publicHealth.mintBurnImpactStatus;
    let cause: StatusCause | null = null;
    if (input.publicHealth.mintBurnQueryError) {
      cause = makeCause(
        "availability",
        "mint_burn_health_query_failed",
        "warning",
        `Mint/burn health query failed (${input.publicHealth.mintBurn.unavailableReason ?? "mint-burn-read-failed"}); diagnostics are temporarily unavailable. ` +
          `Latest critical cron run status: ${input.publicHealth.mintBurnLastRunStatus ?? "unknown"}.`,
      );
    } else if (!input.publicHealth.mintBurnBootstrap && input.publicHealth.mintBurnImpactStatus !== "healthy") {
      cause = makeCause(
        "availability",
        input.publicHealth.mintBurnImpactStatus === "stale" ? "mint_burn_public_stale" : "mint_burn_public_degraded",
        input.publicHealth.mintBurnImpactStatus === "stale" ? "critical" : "warning",
        input.publicHealth.mintBurn.sync.warning ??
          `Mint/burn public freshness is ${input.publicHealth.mintBurnImpactStatus} versus the critical-lane cadence.`,
      );
    } else if (!input.publicHealth.mintBurnBootstrap && input.publicHealth.mintBurn.sync.warning != null) {
      cause = makeCause(
        "availability",
        "mint_burn_public_degraded",
        "info",
        `Critical mint/burn output is inside its public budget. Execution notice: ${input.publicHealth.mintBurn.sync.warning}`,
      );
    }
    return ruleResult(status, cause ? [cause] : []);
  }),
  holdOnReadFailure(sectionUnreadable("circuits"), evaluateCircuitStatus),
  holdOnReadFailure(sectionUnreadable("d1-capacity"), evaluateD1Status),
  evaluateCronDiagnosticQueries,
  (input) => {
      const stale = input.availabilityImpactingConsecutiveCronErrors > 0;
      const degraded = input.availabilityImpactingCronErrors > 0;
      if (!stale && !degraded) return null;
      const named = stale
        ? withJobs(`${input.availabilityImpactingConsecutiveCronErrors} availability-impacting cron job(s) have 2+ consecutive failed runs.`, input.cronFindingJobs?.availabilityImpactingConsecutiveErrors)
        : withJobs(`${input.availabilityImpactingCronErrors} availability-impacting cron job(s) had a single transient failed run.`, input.cronFindingJobs?.availabilityImpactingErrors);
      const cause = makeCause(
        "availability",
        "cron_error_runs",
        stale ? "critical" : "warning",
        named.message,
        { metric: "availabilityImpactingCronErrors", value: input.availabilityImpactingCronErrors, threshold: 1, subjects: named.subjects },
      );
      // One job failing repeatedly is an action item (critical cause), not a
      // stale system: eight such single-job episodes were 85% of the operator
      // red time in 2026-10/11. Two such jobs still turn the status stale.
      return ruleResult(input.availabilityImpactingConsecutiveCronErrors >= 2 ? "stale" : "degraded", [cause]);
  },
  evaluateWatchCronErrors,
  (input) => {
      const status = input.availabilityImpactingUnhealthyCrons >= 2 ? "stale" : input.availabilityImpactingUnhealthyCrons > 0 ? "degraded" : null;
      if (status == null) return null;
      const unhealthyNamed = withJobs(
        input.availabilityImpactingUnhealthyCrons >= 2
          ? `${input.availabilityImpactingUnhealthyCrons} availability-impacting cron jobs are unavailable/stale.`
          : `${input.availabilityImpactingUnhealthyCrons} availability-impacting cron job(s) are unavailable/stale.`,
        input.cronFindingJobs?.availabilityImpactingUnhealthy,
      );
      const cause = makeCause(
        "availability",
        input.availabilityImpactingUnhealthyCrons >= 2 ? "multiple_unhealthy_crons" : "unhealthy_crons_present",
        input.availabilityImpactingUnhealthyCrons >= 2 ? "critical" : "warning",
        unhealthyNamed.message,
        {
          metric: "availabilityImpactingUnhealthyCrons",
          value: input.availabilityImpactingUnhealthyCrons,
          threshold: input.availabilityImpactingUnhealthyCrons >= 2 ? 2 : 1,
          subjects: unhealthyNamed.subjects,
        },
      );
      return ruleResult(status, cause ? [cause] : []);
  },
  evaluateWatchTailDiagnostics,
];

function evaluateDataSourceFailures(input: DataQualityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const causes = input.dataQuality.sourceFailures
    .filter((failure) => failure.source !== "stablecoins-cache")
    .map((failure) =>
      makeCause(
        "data-quality",
        failure.source === "blacklist-gaps"
          ? "blacklist_gap_query_failed"
          : failure.source === "active-depegs"
            ? "active_depeg_query_failed"
            : "onchain_supply_query_failed",
        "info",
        getSourceFailureMessage(failure.source),
      ),
    );
  return ruleResult("healthy", causes);
}

function evaluateReserveQueryFailure(input: DataQualityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  if (!input.reserveCompositionQueryFailed && input.reserveComposition.status !== "unavailable") return null;
  return ruleResult("degraded", [
    makeCause(
      "data-quality",
      "reserve_sync_query_failed",
      "warning",
      "Live reserve composition overview query failed; reserve freshness status may be incomplete.",
    ),
  ]);
}

function evaluateRepairDiagnostics(input: DataQualityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const causes: StatusCause[] = [];
  if (input.repairRunnerAutoRepairCount != null && input.repairRunnerAutoRepairCount > 0) {
    causes.push(
      makeCause(
        "data-quality",
        "ddr_auto_repair_count",
        "info",
        `The most recent DDR repair runner execution auto-repaired ${input.repairRunnerAutoRepairCount} task(s).`,
        { metric: "autoRepairCount", value: input.repairRunnerAutoRepairCount },
      ),
    );
  }
  if (input.dataQuality.ddrRepairDebtStatus === "present" && input.dataQuality.ddrRepairDebtCount > 0) {
    causes.push(
      makeCause(
        "data-quality",
        "ddr_repair_debt_present",
        "warning",
        `${input.dataQuality.ddrRepairDebtCount} DDR source event(s) are quarantined pending explicit repair migration.`,
        { metric: "ddrRepairDebtCount", value: input.dataQuality.ddrRepairDebtCount, threshold: 1 },
      ),
    );
  } else if (input.dataQuality.ddrRepairDebtStatus === "unknown") {
    causes.push(makeCause("data-quality", "ddr_repair_debt_unknown", "info", "DDR repair-debt task data could not be read; repair backlog status is unknown."));
  }
  return ruleResult("healthy", causes);
}

function evaluateReserveOperationalDiagnostics(input: DataQualityEvaluationInput): Partial<StatusRuleEvaluation> | null {
  const reserve = input.reserveComposition;
  if (reserve.status === "unavailable") return null;
  const causes: StatusCause[] = [];
  if (reserve.writeTimeoutUncertain > 0) {
    causes.push(
      makeCause(
        "data-quality",
        "reserve_sync_write_uncertain",
        "warning",
        `${reserve.writeTimeoutUncertain} live reserve coin(s) have uncertain D1 write outcomes; operators should wait for a clean follow-up run or inspect reserve_sync_state.`,
        { metric: "reserveWriteTimeoutUncertain", value: reserve.writeTimeoutUncertain, threshold: 1 },
      ),
    );
  }
  const cohort = reserve.cohort;
  if (cohort) {
    const ageExceeded = cohort.completedAt == null && cohort.ageSec > STATUS_RESERVE_COHORT_SLO.maxAgeSec;
    const recentExceeded = cohort.recentCompletionMaxSec != null
      && cohort.recentCompletionMaxSec > STATUS_RESERVE_COHORT_SLO.maxAgeSec;
    // The verdict window is the trailing recoveryWindowSec of completions. The
    // seven-day p95 is trend detail; it grades only when that window holds no
    // completion evidence, because absent evidence cannot prove recovery.
    const p95Exceeded = cohort.recentCompletionMaxSec == null && cohort.completionP95Sec != null
      && cohort.completionP95Sec > STATUS_RESERVE_COHORT_SLO.maxAgeSec;
    const verdictWindowHours = STATUS_RESERVE_COHORT_SLO.recoveryWindowSec / 3600;
    if (ageExceeded || recentExceeded || p95Exceeded) {
      causes.push(makeCause(
        "data-quality",
        "reserve_cohort_slo_exceeded",
        "warning",
        `Reserve full-cohort completion exceeds the ${STATUS_RESERVE_COHORT_SLO.maxAgeSec}s SLO: `
          + (ageExceeded ? `open cohort age ${cohort.ageSec}s. ` : "")
          + (recentExceeded ? `Completion maximum ${cohort.recentCompletionMaxSec}s in the last ${verdictWindowHours}h. ` : "")
          + (p95Exceeded ? `No completed cohort in the last ${verdictWindowHours}h to show recovery. ` : "")
          + (cohort.completionP95Sec != null
            ? `Seven-day p95 ${cohort.completionP95Sec}s across ${cohort.completedCohorts} completed cohorts (trend).`
            : ""),
        {
          metric: ageExceeded ? "reserveCohortAgeSec"
            : recentExceeded ? "reserveCohortRecentCompletionMaxSec" : "reserveCohortCompletionP95Sec",
          value: ageExceeded ? cohort.ageSec
            : recentExceeded ? cohort.recentCompletionMaxSec! : cohort.completionP95Sec!,
          threshold: STATUS_RESERVE_COHORT_SLO.maxAgeSec,
          subjects: ["sync-live-reserves", "reserve-recovery", "sync-redemption-backstops"],
        },
      ));
    }
  }
  const redemption = input.redemptionCapacityCoverage;
  if (redemption && redemption.runtimeMissingCapacity > redemption.missingCapacityOkThreshold) {
    causes.push(makeCause(
      "data-quality",
      "redemption_capacity_coverage_floor",
      "warning",
      `sync-redemption-backstops run at ${new Date(redemption.startedAt * 1000).toISOString()} published `
        + `${redemption.runtimeMissingCapacity} runtime missing-capacity route(s) above its `
        + `${redemption.missingCapacityOkThreshold} budget`
        + (redemption.activeConfigured != null ? ` across ${redemption.activeConfigured} active configured route(s)` : "")
        + (redemption.structuralMissingCapacity != null && redemption.structuralMissingCapacity > 0
          ? ` (${redemption.structuralMissingCapacity} structural evidence-limit route(s) excluded from the floor)`
          : "")
        + ". Failed routes keep placeholder rows, so the endpoint's renewed freshness clock does not prove coverage.",
      {
        metric: "redemptionRuntimeMissingCapacity",
        value: redemption.runtimeMissingCapacity,
        threshold: redemption.missingCapacityOkThreshold,
        subjects: ["sync-redemption-backstops"],
      },
    ));
  }
  if (redemption?.exitProviderExhausted) {
    causes.push(makeCause(
      "data-quality",
      "redemption_exit_provider_failures",
      "warning",
      `sync-redemption-backstops run at ${new Date(redemption.startedAt * 1000).toISOString()} could not measure `
        + `${redemption.exitProviderExhausted} vault exit(s) because every RPC provider it tried failed. `
        + "A vault's last good reading, if there is one, stays in its score for at most 13 hours from when it was taken; "
        + "exitExecutionProviderFailures in the run metadata names each provider and reason.",
      {
        metric: "redemptionExitProviderExhausted",
        value: redemption.exitProviderExhausted,
        threshold: 1,
        subjects: ["sync-redemption-backstops"],
      },
    ));
  }
  return ruleResult("healthy", causes);
}

/** The classifier's `stablecoin-coverage` section: one read feeds publication and prices. */
const coverageUnreadable = (input: DataQualityEvaluationInput) =>
  input.activePriceCoverage.unavailableReason === "coverage-read-failed";

const DATA_QUALITY_STATUS_RULES: readonly StatusRule<DataQualityEvaluationInput>[] = [
  // A missing or unparseable cache is a finding; only a failed read holds.
  holdOnReadFailure((input) => input.dataQuality.stablecoinsCacheReason === "cache-read-failed", (input) => {
      const status = input.dataQuality.stablecoinsCacheStatus === "error" ? "stale" : input.dataQuality.stablecoinsCacheStatus === "degraded" ? "degraded" : "healthy";
      if (status === "healthy") return null;
      const cause = makeCause(
        "data-quality",
        status === "stale" ? "stablecoins_cache_unavailable" : "stablecoins_cache_degraded",
        status === "stale" ? "critical" : "warning",
        `Stablecoins cache is ${status === "stale" ? "unavailable" : "degraded"} (${input.dataQuality.stablecoinsCacheReason ?? "unknown"}).`,
      );
      return ruleResult(status, [cause]);
  }),
  holdOnReadFailure(coverageUnreadable, (input) => {
      const publication = input.dataQuality.stablecoinPublication;
      if (publication == null || publication.status === "complete") return null;
      const status = getStablecoinPublicationImpactStatus(publication);
      const cause = publication.status === "incomplete"
        ? (() => {
            const missing = publication.missingActiveIds;
            const examples = missing.slice(0, 12).join(", ");
            return makeCause(
              "data-quality",
              "stablecoin_publication_incomplete",
              status === "healthy" ? "info" : "warning",
              missing.length === 0
                ? `Stablecoin publication counts do not reconcile with the deployed catalog (${publication.presentActiveCount} present + ${publication.waivedActiveCount} waived of ${publication.expectedActiveCount} expected).`
                : `Stablecoin publication is missing ${missing.length} unwaived active ID(s): ${examples}${missing.length > 12 ? ", ..." : ""}.`,
              { metric: "missingActiveStablecoins", value: missing.length, threshold: 1 },
            );
          })()
        : makeCause("data-quality", "stablecoin_publication_unknown", "warning", "Exact stablecoin publication coverage evidence is unavailable.");
      return ruleResult(status, [cause]);
  }),
  holdOnReadFailure(coverageUnreadable, (input) => {
      const coverage = input.activePriceCoverage;
      const causes: StatusCause[] = [];
      if (coverage.nominalReferenceCount != null && coverage.nominalReferenceCount > 0) {
        causes.push(makeCause(
          "data-quality",
          "active_price_coverage_nominal_reference",
          "info",
          `Reviewed nominal references, not observed market prices, cover: ${(coverage.nominalReferenceIds ?? []).join(", ")}. These are not missing-price gaps.`,
          { metric: "nominalReferenceCount", value: coverage.nominalReferenceCount },
        ));
      }
      if (coverage.status === "incomplete") {
        const acknowledgedIds = new Set(coverage.acknowledgedGapIds ?? []);
        const scheduledIds = new Set(coverage.scheduledClosureGapIds ?? []);
        const alertIds = coverage.alertEligibleIds.filter((id) => !acknowledgedIds.has(id) && !scheduledIds.has(id));
        const reviewed = coverage.missingActiveAssets.flatMap((asset) => asset.acknowledgedGap
          ? [`${asset.stablecoinId} until ${new Date(asset.acknowledgedGap.expiresAt * 1000).toISOString().slice(0, 10)}`]
          : []);
        const acknowledgement = reviewed.length > 0
          ? ` ${reviewed.length} acknowledged gap(s) under review: ${reviewed.join("; ")}.`
          : "";
        const closureMessage = scheduledIds.size > 0
          ? ` ${scheduledIds.size} scheduled market closure gap(s) (market-closed): ${[...scheduledIds].join(", ")}.` : "";
        const baseMessage = `Live prices are missing for ${coverage.missingPriceCount ?? "an unknown number of"} active asset(s).${acknowledgement}${closureMessage}`;
        const publicationMissingIds = input.dataQuality.stablecoinPublication?.status === "incomplete"
          ? input.dataQuality.stablecoinPublication.missingActiveIds : [];
        const breadthDegraded = getActivePriceCoverageBreadthStatus(coverage, publicationMissingIds) !== "healthy";
        // With no alert-eligible gap, only unverifiable detail or cohort counts reach breadth.
        const notAlerting = breadthDegraded
          ? " Gaps without verifiable coverage detail count as unreviewed"
          : reviewed.length > 0 || scheduledIds.size > 0
            ? " Every missing gap is under review, within a scheduled market closure, or below the alert-eligible persistence threshold"
            : " No gap has reached the alert-eligible persistence threshold";
        causes.push(makeCause(
          "data-quality",
          "active_price_coverage_incomplete",
          alertIds.length > 0 ? "warning" : "info",
          alertIds.length > 0
            ? `${baseMessage} Alert-eligible (unacknowledged) gaps: ${alertIds.join(", ")}.`
            : `${baseMessage}${notAlerting}; ${breadthDegraded
              ? "public status is degraded by the service-wide breadth threshold."
              : "not degrading public status."}`,
          { metric: "missingActivePrices", value: coverage.missingPriceCount ?? undefined, threshold: 1 },
        ));
        // A breadth-driven degradation opens a public uptime incident, so it
        // gets its own allowlisted cause; the generic incomplete-coverage
        // warning above stays admin-only. Gap duration only names assets.
        if (breadthDegraded) {
          const threshold = getActiveAssetServiceBreadthThreshold(coverage.expectedActiveCount);
          const breadthGapCount = countActivePriceBreadthGaps(coverage, publicationMissingIds);
          // Partition actual detail rows so documented, unknown-streak, and
          // unmatched/detail-less gaps are never double-counted or mislabeled.
          const alertIdSet = new Set(alertIds);
          let persistentAlertCount = 0;
          let unknownStreakCount = 0;
          let detailedReviewedCount = 0;
          let detailedClosedCount = 0;
          let recentCount = 0;
          for (const asset of coverage.missingActiveAssets) {
            if (scheduledIds.has(asset.stablecoinId) || asset.scheduledClosure != null) detailedClosedCount++;
            else if (acknowledgedIds.has(asset.stablecoinId) || asset.acknowledgedGap != null) detailedReviewedCount++;
            else if (alertIdSet.has(asset.stablecoinId) || asset.alertEligible) {
              if (asset.consecutiveMissingGenerations == null) unknownStreakCount++;
              else persistentAlertCount++;
            } else recentCount++;
          }
          const withoutDetail = coverage.missingPriceCount == null
            ? 0
            : Math.max(0, coverage.missingPriceCount - coverage.missingActiveAssets.length);
          const breakdown = coverage.missingPriceCount == null
            || coverage.missingPriceCount < coverage.missingActiveAssets.length
            ? ""
            : ` (${persistentAlertCount} unreviewed persistent, ${detailedReviewedCount} under review, ${detailedClosedCount > 0 ? `${detailedClosedCount} market-closed, ` : ""}${recentCount} recent${unknownStreakCount > 0 ? `, ${unknownStreakCount} unknown streak` : ""}${withoutDetail > 0 ? `, ${withoutDetail} without detail` : ""})`;
          causes.push(makeCause(
            "data-quality",
            "active_price_coverage_breadth_degraded",
            "warning",
            `Live prices are unavailable for ${coverage.missingPriceCount ?? "an unknown number of"} of ${coverage.expectedActiveCount ?? "an unknown number of"} active assets${breakdown}; ${breadthGapCount ?? "an unknown number"} undocumented gap(s) count toward the service-wide breadth threshold${threshold == null ? "" : ` (${threshold})`} (${STATUS_ACTIVE_PRICE_BREADTH_MIN_GENERATIONS}+ generations or unverifiable detail, outside publication gaps).`,
            { metric: "missingActivePrices", value: breadthGapCount ?? undefined, threshold: threshold ?? undefined },
          ));
        }
      } else if (coverage.status === "unknown") {
        causes.push(makeCause("data-quality", "active_price_coverage_unknown", "warning", "Exact active stablecoin live-price coverage evidence is unavailable."));
      }
      const gapReviews = input.priceGapReviews ?? STABLECOIN_PRICE_GAP_REVIEWS;
      const marketHoursCalendars = input.marketHoursCalendars ?? STABLECOIN_MARKET_HOURS_CALENDARS;
      const expiredGapIds = [...new Set([
        ...(coverage.expiredGapReviewIds ?? []),
        ...gapReviews
          .filter((review) => review.reviewedAt <= input.nowSec && review.expiresAt <= input.nowSec)
          .map((review) => review.stablecoinId),
      ])].sort();
      const invalidGapIds = coverage.invalidGapReviewIds ?? [];
      for (const [kind, ids] of [
        ["expired", expiredGapIds],
        ["invalid", invalidGapIds],
      ] as const) {
        if (ids.length > 0) causes.push(makeCause(
          "data-quality",
          `price_gap_reviews_${kind}`,
          kind === "expired" && ids.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "warning" : "info",
          `Ignored ${kind} price-gap review(s): ${ids.join(", ")}. Re-review before renewal; these entries cannot acknowledge a missing price.`,
          { metric: `${kind}GapReviews`, value: ids.length, threshold: 1 },
        ));
      }
      const expiredCalendarIds = [...new Set([
        ...(coverage.expiredMarketHoursCalendarIds ?? []),
        ...marketHoursCalendars
          .filter((calendar) => calendar.reviewedAt <= input.nowSec && calendar.reviewDeadline <= input.nowSec)
          .map((calendar) => calendar.calendarId),
      ])].sort();
      const invalidCalendarIds = coverage.invalidMarketHoursCalendarIds ?? [];
      for (const [kind, ids] of [
        ["expired", expiredCalendarIds],
        ["invalid", invalidCalendarIds],
      ] as const) {
        if (ids.length > 0) causes.push(makeCause(
          "data-quality",
          `price_market_hours_calendars_${kind}`,
          kind === "expired" && ids.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "warning" : "info",
          `Ignored ${kind} market-hours calendar review(s): ${ids.join(", ")}. Revalidate source and lane evidence; these calendars suppress no alerts.`,
          { metric: `${kind}MarketHoursCalendars`, value: ids.length, threshold: 1 },
        ));
      }
      // Scan both active acknowledged gaps AND the full price-gap review registry so
      // intermittently priced coins and batch expiries never escape 48h reminders.
      const expiringGapCandidates = new Map<string, number>();
      for (const asset of coverage.missingActiveAssets) {
        if (asset.acknowledgedGap) {
          expiringGapCandidates.set(asset.stablecoinId, asset.acknowledgedGap.expiresAt);
        }
      }
      for (const review of gapReviews) {
        if (review.reviewedAt > input.nowSec) continue;
        const prev = expiringGapCandidates.get(review.stablecoinId);
        if (prev == null || review.expiresAt < prev) {
          expiringGapCandidates.set(review.stablecoinId, review.expiresAt);
        }
      }
      const expiring = expiringReviews(
        [...expiringGapCandidates.entries()].map(([id, expiresAt]) => ({ id, expiresAt })),
        input.nowSec,
      );
      if (expiring.length > 0) causes.push(makeCause(
        "data-quality",
        "price_gap_reviews_expiring",
        expiring.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "warning" : "info",
        `Price-gap review(s) expire within 48h: ${expiring.map((review) =>
          `${review.id} (expires ${new Date(review.expiresAt * 1000).toISOString()}, ${Math.floor(review.remainingSec / 3600)}h left)`).join(", ")}. Renew with fresh evidence or let the gap re-alert; expiry re-arms alerts automatically.`,
        { metric: "priceGapReviewsExpiringSoonestSec", value: expiring[0].remainingSec, threshold: STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC },
      ));
      const expiringCalendars = expiringReviews(
        marketHoursCalendars
          .filter((calendar) => calendar.reviewedAt <= input.nowSec)
          .map((calendar) => ({ id: calendar.calendarId, expiresAt: calendar.reviewDeadline })),
        input.nowSec,
      );
      if (expiringCalendars.length > 0) causes.push(makeCause(
        "data-quality",
        "price_market_hours_calendars_expiring",
        expiringCalendars.length >= REVIEW_BATCH_EXPIRY_WARNING_THRESHOLD ? "warning" : "info",
        `Market-hours calendar review(s) expire within 48h: ${expiringCalendars.map((review) =>
          `${review.id} (expires ${new Date(review.expiresAt * 1000).toISOString()}, ${Math.floor(review.remainingSec / 3600)}h left)`).join(", ")}. Revalidate source and lane evidence before expiry.`,
        { metric: "priceMarketHoursCalendarsExpiringSoonestSec", value: expiringCalendars[0].remainingSec, threshold: STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC },
      ));
      return ruleResult(input.activePriceCoverageImpactStatus, causes);
  }),
  evaluateDataSourceFailures,
  evaluateReserveQueryFailure,
  evaluateRepairDiagnostics,
  (input) => {
      if (input.missingPriceRatio > STATUS_MISSING_PRICE_THRESHOLDS.ratioStale) {
        return ruleResult("stale", [makeCause(
          "data-quality",
          "missing_prices_stale",
          "critical",
          `Missing price ratio is stale (${formatPercentFromRatio(input.missingPriceRatio)} > ${formatPercentFromRatio(STATUS_MISSING_PRICE_THRESHOLDS.ratioStale)}).`,
          { metric: "missingPriceRatio", value: input.missingPriceRatio, threshold: STATUS_MISSING_PRICE_THRESHOLDS.ratioStale },
        )]);
      }
      // Below the stale band, price breadth is graded by the shared
      // active-asset breadth threshold (`active_price_coverage_breadth_degraded`).
      return null;
  },
  (input) => {
      const detail = `classification ratio=${formatPercentFromRatio(input.blacklistMissingRatio)}, watch=${input.blacklistRecentMissing}`;
      const blacklistStatus = getBlacklistGapStatus({ missingRatio: input.blacklistMissingRatio });
      if (blacklistStatus === "stale") {
        return ruleResult("stale", [makeCause(
          "data-quality",
          "blacklist_gaps_stale",
          "critical",
          `Blacklist amount gaps exceed stale thresholds (${detail}).`,
          { metric: "blacklistMissingRatio", value: input.blacklistMissingRatio, threshold: STATUS_BLACKLIST_THRESHOLDS.missingRatioStale },
        )]);
      }
      if (blacklistStatus === "degraded") {
        return ruleResult("degraded", [makeCause(
          "data-quality",
          "blacklist_gaps_degraded",
          "warning",
          `Elevated blacklist amount gaps detected (${detail}).`,
          { metric: "blacklistMissingRatio", value: input.blacklistMissingRatio, threshold: STATUS_BLACKLIST_THRESHOLDS.missingRatioDegraded },
        )]);
      }
      // A recent burst below the material share is amount recovery in progress,
      // not a degraded data surface: keep it visible without degrading status.
      if (input.blacklistRecentMissing >= STATUS_BLACKLIST_THRESHOLDS.missingRecentWatch) {
        return ruleResult("healthy", [makeCause(
          "data-quality",
          "blacklist_gaps_recent",
          "info",
          `Blacklist gaps or freezes awaiting proof meet the watch threshold (${detail}); below the degrading share.`,
          { metric: "blacklistRecentMissing", value: input.blacklistRecentMissing, threshold: STATUS_BLACKLIST_THRESHOLDS.missingRecentWatch },
        )]);
      }
      return null;
  },
  (input) => {
      const status = input.onchainAssessment.status;
      const causes = input.onchainAssessmentCauses.map(withRunbook);
      return status === "healthy" && causes.length === 0 ? null : { status, causes };
  },
  (input) => {
      const assessment = input.supplyIntegrityAssessment;
      if (!assessment) return null;
      const causes = assessment.causes.map(withRunbook);
      return assessment.status === "healthy" && causes.length === 0
        ? null
        : { status: assessment.status, causes };
  },
  evaluateReserveOperationalDiagnostics,
  (input) => {
    const reserve = input.reserveComposition;
    if (reserve.status === "unavailable") return null;
    const causes: StatusCause[] = [];
    if (reserve.acknowledgedFeeds?.length) causes.push(makeCause(
      "data-quality", "reserve_feed_reviews_acknowledged", "info",
      `Reviewed health exclusions: ${reserve.acknowledgedFeeds.map((review) =>
        `${review.stablecoinId} (expires ${new Date(review.expiresAt * 1000).toISOString()})`).join(", ")}. Raw evidence remains quarantined.`,
    ));
    for (const [ids, code, label] of [
      [reserve.expiredFeedReviewIds, "reserve_feed_reviews_expired", "Expired"],
      [reserve.invalidFeedReviewIds, "reserve_feed_reviews_invalid", "Invalid"],
    ] as const) {
      if (ids?.length) causes.push(makeCause("data-quality", code, "info", `${label} reserve feed reviews: ${ids.join(", ")}; health gates re-armed.`));
    }
    const expiring = expiringReviews((reserve.acknowledgedFeeds ?? []).map((review) => ({
      id: review.stablecoinId, expiresAt: review.expiresAt,
    })), input.nowSec);
    if (expiring.length > 0) causes.push(makeCause(
      "data-quality",
      "reserve_feed_reviews_expiring",
      "info",
      `Reserve-feed review(s) currently acknowledging a stale or erroring feed expire within 48h: ${expiring.map((review) =>
        `${review.id} (expires ${new Date(review.expiresAt * 1000).toISOString()}, ${Math.floor(review.remainingSec / 3600)}h left)`).join(", ")}. Renew with fresh evidence or let the feed re-alert; expiry re-arms health gates automatically.`,
      { metric: "reserveFeedReviewsExpiringSoonestSec", value: expiring[0].remainingSec, threshold: STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC },
    ));
    return ruleResult("healthy", causes);
  },
  (input) => {
      const reserve = input.reserveComposition;
      if (reserve.status === "unavailable") return null; // The failed-read rule supplies the degrading cause.
      const status = reserve.status;
      if (status === "healthy") return null;
      const unacknowledged = reserve.unacknowledgedPersistentlyStaleIndependentCoins
        ?? reserve.persistentlyStaleIndependentCoins;
      const persistent = unacknowledged.length > 0
        ? ` Unacknowledged: ${formatPersistentStaleIndependentFeeds(unacknowledged)}.`
        : "";
      const runTail = reserve.runBudgetTruncated
        ? ` Last run was truncated by budget with ${reserve.deferredCoins} deferred coin(s)${reserve.nextCursorStablecoinId ? `; next cursor ${reserve.nextCursorStablecoinId}` : ""}.`
        : "";
      const uncertain = reserve.writeTimeoutUncertain > 0
        ? ` ${reserve.writeTimeoutUncertain} coin(s) have uncertain D1 write outcomes.`
        : "";
      const message = status === "stale"
        ? "All configured live reserve feeds are missing, stale, or degraded." + persistent + runTail + uncertain
        : `Live reserve coverage is degraded (${formatPercentFromRatio(reserve.freshCoverageRatio)} fresh, ${formatPercentFromRatio(reserve.authoritativeFreshCoverageRatio)} authoritative). ` +
          `${reserve.errorCoins} error, ${reserve.missingCoins} missing, ${reserve.staleCoins} stale, ${reserve.degradedCoins} degraded, ${reserve.corruptCoins} corrupt live reserve feed(s).` +
          persistent + runTail + uncertain;
      return ruleResult(status, [makeCause("data-quality", status === "stale" ? "reserve_sync_stale" : "reserve_sync_degraded", status === "stale" ? "critical" : "warning", message)]);
  },
];

function formatPersistentStaleIndependentFeeds(
  coins: NonNullable<StatusResponse["reserveComposition"]["persistentlyStaleIndependentCoins"]>,
): string {
  const examples = coins
    .slice(0, 3)
    .map((coin) => coin.stablecoinId)
    .join(", ");
  const suffix = coins.length > 3 ? `, +${coins.length - 3} more` : "";
  return `${coins.length} persistently stale independent feed(s)${examples ? ` (${examples}${suffix})` : ""}`;
}

export function evaluateDepegBlindReviewCauses(canaries: Pick<CanaryStatus, "checks" | "maxAgeSec"> | null | undefined, nowSec: number): StatusCause[] {
  if (!canaries) return [];
  const check = canaries.checks["depeg-open-coverage"];
  const ids: unknown = check?.metadata?.acknowledgedBlindReviewIds;
  if (!check || check.executionStatus !== "completed" || !["ok", "degraded"].includes(check.status)
    || !Number.isFinite(check.observedAt) || check.observedAt <= 0 || check.observedAt > nowSec
    || !Number.isFinite(canaries.maxAgeSec) || canaries.maxAgeSec <= 0 || nowSec - check.observedAt > canaries.maxAgeSec) return [];
  const notices = freshDepegDeadBandNotices(check.metadata?.unresolvedBlindEvents, nowSec);
  const causes = notices.length > 0 ? [makeCause("data-quality", "depeg_blind_event_dead_band", "info",
    `Unresolved blind open-event coverage with fresh admitted DEX dead-band evidence: ${notices.map((notice) =>
      `${notice.stablecoinId}(${notice.eventId})`).join(", ")}. Recovery remains unconfirmed; raw blindness and trusted-price clocks are unchanged.`)] : [];
  if (!Array.isArray(ids) || !(ids as unknown[]).every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) return causes;
  // Re-resolve at read time: retained canary metadata cannot renew an expired review.
  const active = resolveDepegBlindEventReviews(nowSec);
  const reviews = [...new Set(ids as number[])].flatMap((id) => {
    const review = active.get(id);
    return review ? [review] : [];
  });
  if (reviews.length === 0) return causes;
  causes.push(makeCause("data-quality", "depeg_blind_event_reviews_acknowledged", "info",
    `Reviewed blind open-event coverage: ${reviews.map((review) =>
      `${review.stablecoinId}(${review.eventId}) (expires ${new Date(review.expiresAt * 1000).toISOString()})`).join(", ")}. Raw blindness, events and trusted-price rules are unchanged.`));
  const expiring = expiringReviews(reviews.map((review) => ({ id: `${review.stablecoinId}(${review.eventId})`, expiresAt: review.expiresAt })), nowSec);
  if (expiring.length > 0) causes.push(makeCause("data-quality", "depeg_blind_event_reviews_expiring", "info",
    `Blind-event review(s) currently acknowledging open-event coverage expire within 48h: ${expiring.map((review) =>
      `${review.id} (expires ${new Date(review.expiresAt * 1000).toISOString()}, ${Math.floor(review.remainingSec / 3600)}h left)`).join(", ")}. Renew with fresh evidence or let blind coverage re-alert.`,
    { metric: "depegBlindEventReviewsExpiringSoonestSec", value: expiring[0].remainingSec, threshold: STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC }));
  return causes;
}

const DOCS_BASE = "https://github.com/TokenBrice/pharos-watch/blob/main/docs";
const RUNBOOK_BASE = `${DOCS_BASE}/runbooks`;

const RUNBOOK_BY_CODE = {
  fx_cached_fallback: `${DOCS_BASE}/process/worker-infrastructure-appendix.md#fx-and-metals-references`,
  fx_source_stale: `${DOCS_BASE}/process/worker-infrastructure-appendix.md#fx-and-metals-references`,
  fx_source_degraded: `${DOCS_BASE}/process/worker-infrastructure-appendix.md#fx-and-metals-references`,
  dex_pricing_bridge_stale: `${DOCS_BASE}/status-dashboard.md#cron-error-escalation`,
  dews_downstream_of_dex_liquidity: `${DOCS_BASE}/status-dashboard.md#cron-error-escalation`,
  circuit_query_failed: `${RUNBOOK_BASE}/lease-and-breaker-recovery.md#clear-an-open-circuit-breaker`,
  open_circuit_groups: `${RUNBOOK_BASE}/lease-and-breaker-recovery.md#clear-an-open-circuit-breaker`,
  cron_error_runs: `${RUNBOOK_BASE}/cron-slot-abandonment.md#first-checks`,
  unhealthy_crons_present: `${RUNBOOK_BASE}/cron-slot-abandonment.md#first-checks`,
  multiple_unhealthy_crons: `${RUNBOOK_BASE}/cron-slot-abandonment.md#first-checks`,
  cache_freshness_unavailable: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  cache_ratio_stale: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  cache_ratio_degraded: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  safety_score_publication_unavailable: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  safety_score_publication_missing: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  safety_score_publication_held: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  safety_score_publication_stale: `${DOCS_BASE}/status-dashboard.md#proportionate-impact-and-triage-rationale`,
  safety_score_publication_size_headroom_low: `${DOCS_BASE}/status-dashboard.md#backend-contract-get-apistatus`,
  mint_burn_health_query_failed: `${RUNBOOK_BASE}/mint-burn-integrity.md#first-checks`,
  mint_burn_public_stale: `${RUNBOOK_BASE}/mint-burn-integrity.md#first-checks`,
  mint_burn_public_degraded: `${RUNBOOK_BASE}/mint-burn-integrity.md#first-checks`,
  missing_prices_stale: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  ddr_repair_debt_present: `${DOCS_BASE}/depeg-resolver.md#repair-debt-and-the-repair-task-runner`,
  reserve_sync_query_failed: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  reserve_sync_stale: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  reserve_sync_degraded: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  reserve_sync_write_uncertain: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  reserve_cohort_slo_exceeded: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  redemption_capacity_coverage_floor: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  redemption_exit_provider_failures: `${DOCS_BASE}/status-dashboard.md#live-reserve-sync-health`,
  scheduled_delivery_stalled: `${RUNBOOK_BASE}/cron-delivery-stall.md`,
  scheduler_liveness_unavailable: `${RUNBOOK_BASE}/cron-delivery-stall.md`,
  heavy_scheduled_delivery_stalled: `${RUNBOOK_BASE}/cron-delivery-stall.md`,
  heavy_scheduler_liveness_unavailable: `${RUNBOOK_BASE}/cron-delivery-stall.md`,
  scheduled_delivery_lag_elevated: `${RUNBOOK_BASE}/cron-delivery-stall.md`,
  db_unhealthy: `${RUNBOOK_BASE}/db-connectivity.md`,
  data_quality_skipped_db_unhealthy: `${RUNBOOK_BASE}/db-connectivity.md`,
  stablecoins_cache_unavailable: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  stablecoins_cache_degraded: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  stablecoin_publication_incomplete: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  stablecoin_publication_unknown: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  active_price_coverage_incomplete: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  active_price_coverage_breadth_degraded: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  active_price_coverage_unknown: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  price_gap_reviews_expiring: `${RUNBOOK_BASE}/review-renewal.md`,
  depeg_blind_event_reviews_expiring: `${RUNBOOK_BASE}/review-renewal.md`,
  price_gap_reviews_expired: `${RUNBOOK_BASE}/review-renewal.md`,
  price_gap_reviews_invalid: `${RUNBOOK_BASE}/review-renewal.md`,
  price_market_hours_calendars_expiring: `${RUNBOOK_BASE}/review-renewal.md`,
  price_market_hours_calendars_invalid: `${RUNBOOK_BASE}/review-renewal.md`,
  price_market_hours_calendars_expired: `${RUNBOOK_BASE}/review-renewal.md`,
  reserve_feed_reviews_expiring: `${RUNBOOK_BASE}/review-renewal.md`,
  reserve_feed_reviews_expired: `${RUNBOOK_BASE}/review-renewal.md`,
  reserve_feed_reviews_invalid: `${RUNBOOK_BASE}/review-renewal.md`,
  blacklist_gaps_degraded: `${RUNBOOK_BASE}/blacklist-sync.md`,
  blacklist_gaps_recent: `${RUNBOOK_BASE}/blacklist-sync.md`,
  blacklist_gaps_stale: `${RUNBOOK_BASE}/blacklist-sync.md`,
  onchain_integrity_degraded: `${RUNBOOK_BASE}/mint-burn-integrity.md`,
  onchain_integrity_stale: `${RUNBOOK_BASE}/mint-burn-integrity.md`,
  onchain_monitor_unavailable: `${RUNBOOK_BASE}/mint-burn-integrity.md`,
  supply_value_drift: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  supply_carry_stale: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  supply_carry_reviews_expiring: `${RUNBOOK_BASE}/review-renewal.md`,
  supply_carry_reviews_expired: `${RUNBOOK_BASE}/review-renewal.md`,
  supply_availability_degraded: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  supply_snapshot_overdue: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  supply_snapshot_partial: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  supply_integrity_unknown: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  chart_history_truncated: `${RUNBOOK_BASE}/stablecoins-cache.md`,
  chart_bucket_drift_quarantined: `${RUNBOOK_BASE}/review-renewal.md#chart-bucket-re-baselines`,
  d1_capacity_watch: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_capacity_warning: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_capacity_critical: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_capacity_query_failed: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_rows_read_quota_watch: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_rows_read_quota_warning: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_rows_written_quota_watch: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
  d1_rows_written_quota_warning: `${RUNBOOK_BASE}/db-connectivity.md#capacity-signals`,
} as const;
export type RunbookCode = keyof typeof RUNBOOK_BY_CODE;

/**
 * Merges the matching runbook URL into a cause when one is documented.
 * Returns the original cause if no runbook is registered for its code.
 */
export function withRunbook(cause: StatusCause): StatusCause {
  const runbookUrl = (RUNBOOK_BY_CODE as Partial<Record<string, string>>)[cause.code];
  return runbookUrl ? { ...cause, runbookUrl } : cause;
}

export function evaluateAvailabilityStatus(input: AvailabilityEvaluationInput): StatusRuleEvaluation {
  return evaluateStatusRuleSet(input, AVAILABILITY_STATUS_RULES);
}

export function evaluateDataQualityStatus(input: DataQualityEvaluationInput): StatusRuleEvaluation {
  return evaluateStatusRuleSet(input, DATA_QUALITY_STATUS_RULES);
}
