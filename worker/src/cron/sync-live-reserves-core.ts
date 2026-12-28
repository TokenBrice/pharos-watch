import { LIVE_RESERVE_FRESHNESS_SEC } from "../lib/live-reserve-policy";
import { logWorkerEventArgs } from "../lib/structured-log";
import { raceWithTimeout } from "@shared/lib/timeout-signal";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError, RedemptionReadUnavailableError, type AdapterResult, type ReserveAdapterDefinition } from "./reserve-adapters/types";
import { shouldAttemptFetch } from "../lib/circuit-breaker";
import { hasDegradingWarnings, hasFatalWarnings, validateAdapterOutput } from "./reserve-adapters/validate";
import { toErrorMessage } from "@shared/lib/error-utils";
import { throwIfAborted } from "../lib/abort";
import type { ScheduledCheckpointIdentity } from "../lib/scheduled-checkpoint-primitives";
import {
  buildReserveSyncStateRecord,
  breakerKeyForConfig,
  classifyFailure,
  isReserveAdapterAttemptChainError,
  type ConfiguredCoin,
  type LiveReserveConfig,
  type ReserveAttemptFailureSummary,
  type LiveReservePhaseTimings,
} from "./sync-live-reserves-shared";
import {
  beginReserveSyncAttempt,
  buildReserveSnapshotMetadataRecord,
  createReserveSyncAttemptId,
  didReserveSyncSuccessBecomeAuthoritative,
  finalizeReserveSyncAttempt,
  finalizeReserveSyncSuccess,
  getReserveCompositionRow,
  type ReserveCompositionRecord,
  type ReserveSyncStateRecord,
  SCORING_NEUTRAL_DEGRADED_WARNING_CODES,
  selectScoringDegradedWarnings,
} from "../lib/live-reserves/store";
import { parseReserveCompositionRow } from "../lib/live-reserves/store-row-decoding";
import { evaluateLiveReserveAdmission } from "../lib/live-reserves/store-snapshot-state";
import type { ReserveSyncAttemptStartRecord } from "../lib/live-reserves/store-shared";

import { PRIMARY_FALLBACK_USED_WARNING_CODE } from "./reserve-adapter-runner";
/** A score-ineligible fallback read was not persisted because the stored snapshot is still admissible. */
export const FALLBACK_WITHHELD_WARNING_CODE = "fallback-withheld-score-grade-retained";

const TRACKED_STABLECOIN_IDS = new Set(WORKER_TRACKED_META_BY_ID.keys());
export const ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 20_000,
] as const;
export const ADAPTER_LATENCY_MAX_GROUPS = 128;
// Leaves 24 KiB of the scheduled metadata envelope for the reserve lane's
// existing outcome, checkpoint resume-pointer, breaker, and lease diagnostics.
export const ADAPTER_LATENCY_MAX_BYTES = 36 * 1_024;

export type AdapterLatencyStage = "primary" | "fallback";

interface AdapterLatencyHistogram {
  count: number;
  sumMs: number;
  buckets: number[];
  p50UpperBoundMs: number | null;
  p95UpperBoundMs: number | null;
}

export interface AdapterLatencyGroup {
  adapterKey: string;
  chain: string;
  stage: AdapterLatencyStage;
  cacheHit: boolean;
  attemptCount: number;
  ioCallCount: number;
  ioActivityBurstCount: number;
  errorCount: number;
  elapsedMs: AdapterLatencyHistogram;
}

export interface AdapterLatencySummary {
  schemaVersion: 1;
  bucketUpperBoundsMs: number[];
  groups: AdapterLatencyGroup[];
  total: {
    attemptCount: number;
    ioCallCount: number;
    ioActivityBurstCount: number;
    errorCount: number;
    elapsedMs: AdapterLatencyHistogram;
  };
  requestCacheHits: number;
  requestCacheMisses: number;
  omittedGroups: number;
  omittedAttempts: number;
  overflow: boolean;
}

export interface AdapterTelemetryProgress {
  attemptCount: number;
  ioCallCount: number;
  ioActivityBurstCount: number;
  requestCacheHits: number;
  requestCacheMisses: number;
  elapsedTotalMs: number;
  groupCount: number;
  overflow: boolean;
}

interface MutableAdapterLatencyGroup {
  adapterKey: string;
  chain: string;
  stage: AdapterLatencyStage;
  cacheHit: boolean;
  attemptCount: number;
  ioCallCount: number;
  ioActivityBurstCount: number;
  errorCount: number;
  elapsedCount: number;
  elapsedSumMs: number;
  buckets: number[];
}

export interface AdapterLatencyCollector {
  recordAttempt(input: {
    adapterKey: string;
    chain: string;
    stage: AdapterLatencyStage;
    cacheHit: boolean;
    ioCallCount: number;
    ioActivityBurstCount: number;
    elapsedMs: number;
    error: boolean;
  }): void;
  recordRequestCacheHit(): void;
  recordRequestCacheMiss(): void;
  progress(): AdapterTelemetryProgress;
  finalize(): AdapterLatencySummary;
}

const MAX_TELEMETRY_DIMENSION_CHARS = 80;
const MAX_SAFE_COUNTER = Number.MAX_SAFE_INTEGER;

function saturatingInteger(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_SAFE_COUNTER, Math.floor(value));
}

function saturatingAdd(left: number, right: number): number {
  return Math.min(MAX_SAFE_COUNTER, left + saturatingInteger(right));
}

function boundedDimension(value: string, fallback: string): string {
  const normalized = value.trim().toLowerCase();
  if (!normalized || !/^[a-z0-9._-]+$/.test(normalized)) return fallback;
  return normalized.slice(0, MAX_TELEMETRY_DIMENSION_CHARS);
}

function percentileUpperBound(buckets: readonly number[], count: number, percentile: number): number | null {
  if (count === 0) return null;
  const target = Math.ceil(count * percentile);
  const index = buckets.findIndex((bucketCount) => bucketCount >= target);
  return index < 0 ? null : ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS[index]!;
}

function snapshotHistogram(group: Pick<
  MutableAdapterLatencyGroup,
  "elapsedCount" | "elapsedSumMs" | "buckets"
>): AdapterLatencyHistogram {
  return {
    count: group.elapsedCount,
    sumMs: group.elapsedSumMs,
    buckets: [...group.buckets],
    p50UpperBoundMs: percentileUpperBound(group.buckets, group.elapsedCount, 0.5),
    p95UpperBoundMs: percentileUpperBound(group.buckets, group.elapsedCount, 0.95),
  };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function compareDimensions(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createAdapterLatencyCollector(): AdapterLatencyCollector {
  const groups = new Map<string, MutableAdapterLatencyGroup>();
  const total: MutableAdapterLatencyGroup = {
    adapterKey: "total",
    chain: "multi",
    stage: "primary",
    cacheHit: false,
    attemptCount: 0,
    ioCallCount: 0,
    ioActivityBurstCount: 0,
    errorCount: 0,
    elapsedCount: 0,
    elapsedSumMs: 0,
    buckets: ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS.map(() => 0),
  };
  let requestCacheHits = 0;
  let requestCacheMisses = 0;

  const update = (
    group: MutableAdapterLatencyGroup,
    input: Parameters<AdapterLatencyCollector["recordAttempt"]>[0],
  ) => {
    const elapsedMs = saturatingInteger(input.elapsedMs);
    group.attemptCount = saturatingAdd(group.attemptCount, 1);
    group.ioCallCount = saturatingAdd(group.ioCallCount, input.ioCallCount);
    group.ioActivityBurstCount = saturatingAdd(group.ioActivityBurstCount, input.ioActivityBurstCount);
    group.errorCount = saturatingAdd(group.errorCount, input.error ? 1 : 0);
    group.elapsedCount = saturatingAdd(group.elapsedCount, 1);
    group.elapsedSumMs = saturatingAdd(group.elapsedSumMs, elapsedMs);
    for (let index = 0; index < ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS.length; index++) {
      if (elapsedMs <= ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS[index]!) {
        group.buckets[index] = saturatingAdd(group.buckets[index]!, 1);
      }
    }
  };

  const buildSummary = (): AdapterLatencySummary => {
    const snapshots = Array.from(groups.values())
      .sort((left, right) => (
        compareDimensions(left.adapterKey, right.adapterKey)
        || compareDimensions(left.chain, right.chain)
        || compareDimensions(left.stage, right.stage)
        || Number(left.cacheHit) - Number(right.cacheHit)
      ))
      .map((group): AdapterLatencyGroup => ({
        adapterKey: group.adapterKey,
        chain: group.chain,
        stage: group.stage,
        cacheHit: group.cacheHit,
        attemptCount: group.attemptCount,
        ioCallCount: group.ioCallCount,
        ioActivityBurstCount: group.ioActivityBurstCount,
        errorCount: group.errorCount,
        elapsedMs: snapshotHistogram(group),
      }));
    const retained = snapshots.slice(0, ADAPTER_LATENCY_MAX_GROUPS);
    const summary: AdapterLatencySummary = {
      schemaVersion: 1,
      bucketUpperBoundsMs: [...ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS],
      groups: retained,
      total: {
        attemptCount: total.attemptCount,
        ioCallCount: total.ioCallCount,
        ioActivityBurstCount: total.ioActivityBurstCount,
        errorCount: total.errorCount,
        elapsedMs: snapshotHistogram(total),
      },
      requestCacheHits,
      requestCacheMisses,
      omittedGroups: snapshots.length - retained.length,
      omittedAttempts: snapshots.slice(retained.length)
        .reduce((sum, group) => saturatingAdd(sum, group.attemptCount), 0),
      overflow: snapshots.length > retained.length,
    };

    while (utf8Bytes(JSON.stringify(summary)) > ADAPTER_LATENCY_MAX_BYTES && summary.groups.length > 0) {
      const omitted = summary.groups.pop()!;
      summary.omittedGroups = saturatingAdd(summary.omittedGroups, 1);
      summary.omittedAttempts = saturatingAdd(summary.omittedAttempts, omitted.attemptCount);
      summary.overflow = true;
    }
    return summary;
  };

  return {
    recordAttempt(input) {
      const adapterKey = boundedDimension(input.adapterKey, "unknown");
      const chain = boundedDimension(input.chain, "multi");
      const groupKey = JSON.stringify([adapterKey, chain, input.stage, input.cacheHit]);
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          adapterKey,
          chain,
          stage: input.stage,
          cacheHit: input.cacheHit,
          attemptCount: 0,
          ioCallCount: 0,
          ioActivityBurstCount: 0,
          errorCount: 0,
          elapsedCount: 0,
          elapsedSumMs: 0,
          buckets: ADAPTER_LATENCY_BUCKET_UPPER_BOUNDS_MS.map(() => 0),
        };
        groups.set(groupKey, group);
      }
      update(group, input);
      update(total, input);
    },
    recordRequestCacheHit() {
      requestCacheHits = saturatingAdd(requestCacheHits, 1);
    },
    recordRequestCacheMiss() {
      requestCacheMisses = saturatingAdd(requestCacheMisses, 1);
    },
    progress() {
      return {
        attemptCount: total.attemptCount,
        ioCallCount: total.ioCallCount,
        ioActivityBurstCount: total.ioActivityBurstCount,
        requestCacheHits,
        requestCacheMisses,
        elapsedTotalMs: total.elapsedSumMs,
        groupCount: groups.size,
        overflow: groups.size > ADAPTER_LATENCY_MAX_GROUPS,
      };
    },
    finalize: buildSummary,
  };
}

export type ReserveCoinSyncStatus = "synced" | "failed" | "skipped";

export interface ReserveCoinSyncResult {
  breakerKey: string;
  status: ReserveCoinSyncStatus;
  attemptStatus?: ReserveSyncStateRecord["lastStatus"];
  breakerOutcome?: boolean;
  /** Present only after this attempt's canonical composition was confirmed authoritative. */
  publishedAt?: number;
  /** Only an acknowledged durable attempt can qualify for a feed review. */
  persistedFailure?: ReserveSyncStateRecord;
  warningMessages: string[];
  hasWarnings: boolean;
  attemptFailureSummaries?: ReserveAttemptFailureSummary[];
  adapterDurationMs: number;
  d1DurationMs: number;
}

export type ReserveAdapterRunner = (
  coin: ConfiguredCoin,
  config: LiveReserveConfig,
  adapter: ReserveAdapterDefinition,
  deadlineMs?: number,
) => Promise<AdapterResult>;


export async function syncReserveCoin(args: {
  db: D1Database;
  coin: ConfiguredCoin;
  signal: AbortSignal;
  adapter: ReserveAdapterDefinition | null | undefined;
  runAdapter: ReserveAdapterRunner;
  breakerCanFetch: Map<string, boolean>;
  previousState: ReserveSyncStateRecord | null;
  d1FinalizeTimeoutMs: number;
  deadlineMs?: number;
  checkpoint?: ScheduledCheckpointIdentity;
  checkpointProgress?: ReserveSyncAttemptStartRecord["checkpointProgress"];
  stageTimings?: NonNullable<LiveReservePhaseTimings["stages"]>;
  onAttemptStarted?: (attemptId: string) => Promise<void>;
  onAttemptPending?: (attemptId: string) => Promise<void>;
  onAuthoritativeWrite?: (attemptId: string) => Promise<void>;
}): Promise<ReserveCoinSyncResult> {
  throwIfAborted(args.signal);

  const { db, coin, adapter, runAdapter, breakerCanFetch, previousState } = args;
  const config = coin.liveReservesConfig!;
  const breakerKey = breakerKeyForConfig(config);
  const prevSuccessAt = previousState?.lastSuccessAt ?? null;
  const prevSuccessAttemptId = previousState?.lastSuccessAttemptId ?? null;
  const attemptId = createReserveSyncAttemptId(coin.id);
  const attemptStartedAt = Math.floor(Date.now() / 1000);
  let attemptStarted = false;
  let adapterStartMs: number | null = null;
  let adapterDurationMs = 0;
  let d1DurationMs = 0;
  let persistedFailure: ReserveSyncStateRecord | undefined;
  let failureStage: "adapter-exception" | "storage-exception" = "storage-exception";
  const deadlineMs = args.deadlineMs ?? Number.POSITIVE_INFINITY;
  const timeStage = async <T>(stage: keyof NonNullable<LiveReservePhaseTimings["stages"]> | null, operation: () => Promise<T>): Promise<T> => {
    if (Date.now() >= deadlineMs) throw new Error("run-budget-exhausted");
    const started = Date.now();
    try {
      const pending = operation();
      return stage === "authoritativeWrite" || !Number.isFinite(deadlineMs)
        ? await pending
        : await raceWithTimeout(pending, Math.max(1, deadlineMs - Date.now()), "run-budget-exhausted");
    } finally {
      if (stage && args.stageTimings) args.stageTimings[stage] += Date.now() - started;
    }
  };

  const timedResult = (
    result: Omit<ReserveCoinSyncResult, "adapterDurationMs" | "d1DurationMs">,
  ): ReserveCoinSyncResult => ({
    ...result,
    ...(result.status !== "synced" && persistedFailure ? { persistedFailure } : {}),
    adapterDurationMs, d1DurationMs,
  });

  const recordFailure = async (
    status: ReserveSyncStateRecord["lastStatus"],
    lastError: string | null,
    reason: string,
    warnings: ReserveSyncStateRecord["warnings"] = [],
    metadataExtras?: Record<string, unknown>,
  ) => {
    if (!attemptStarted || Date.now() >= deadlineMs) return { finalized: false };
    const d1StartedMs = Date.now();
    try {
      const state = buildReserveSyncStateRecord({
        stablecoinId: coin.id,
        config,
        breakerKey,
        previousLastSuccessAt: prevSuccessAt,
        previousLastSuccessAttemptId: prevSuccessAttemptId,
        attemptId,
        now: attemptStartedAt,
        status,
        lastError,
        warnings,
        metadata: {
          reason,
          failureCategory: classifyFailure(reason, lastError),
          ...(metadataExtras ?? {}),
        },
      });
      const result = await timeStage("failureWrite", () => finalizeReserveSyncAttempt(db, state, args.deadlineMs));
      if (result.finalized) persistedFailure = state;
      return result;
    } catch (error) {
      if (Date.now() < deadlineMs && toErrorMessage(error) !== "run-budget-exhausted") throw error;
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Failure write exceeded budget for ${coin.id}`, error);
      return { finalized: false };
    } finally {
      d1DurationMs += Date.now() - d1StartedMs;
    }
  };

  // Scheduled begins order checkpoint CAS and domain pending in one transaction.
  // Standalone hooks still precede begin; no adapter runs until durable admission.
  await timeStage("checkpoint", async () => { await args.onAttemptStarted?.(attemptId); });
  const beginStartedMs = Date.now();
  try {
    await timeStage("beginWrite", () => beginReserveSyncAttempt(db, {
      stablecoinId: coin.id,
      adapterKey: config.adapter,
      breakerKey,
      attemptedAt: attemptStartedAt,
      attemptId,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
      deadlineMs: args.deadlineMs,
      checkpoint: args.checkpoint,
      checkpointProgress: args.checkpointProgress,
    }, args.signal));
  } finally {
    d1DurationMs += Date.now() - beginStartedMs;
  }
  attemptStarted = true;
  await timeStage("checkpoint", async () => { await args.onAttemptPending?.(attemptId); });
  // A begin can commit as the job loses its lease; leave it pending for recovery, never read.
  throwIfAborted(args.signal);
  try {
    const canFetch = breakerCanFetch.get(breakerKey)
      ?? await timeStage("breakerRead", () => shouldAttemptFetch(db, breakerKey));
    breakerCanFetch.set(breakerKey, canFetch);
    if (!canFetch) {
      await recordFailure("skipped", null, "circuit-open");
      return timedResult({ breakerKey, status: "skipped", warningMessages: [], hasWarnings: false });
    }

    if (!adapter) {
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Unknown adapter "${config.adapter}" for ${coin.id}`);
      await recordFailure("error", `Unknown adapter: ${config.adapter}`, "unknown-adapter");
      return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
    }

    adapterStartMs = Date.now();
    failureStage = "adapter-exception";
    const result = await runAdapter(coin, config, adapter, args.deadlineMs);
    failureStage = "storage-exception";
    const durationMs = Date.now() - adapterStartMs;
    adapterDurationMs += durationMs;
    const sourceBudget = resolveLiveReserveSourceAgeBudget(
      config.scoring?.maxSourceAgeSec, adapter.validation?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC,
    );
    const validation = validateAdapterOutput(result, {
      adapter,
      now: attemptStartedAt,
      maxSourceAgeSec: sourceBudget.sourceAgeBudgetCap === "fetch-budget" ? undefined : sourceBudget.sourceAgeBudgetSec,
      subjectId: coin.id,
      knownStablecoinIds: TRACKED_STABLECOIN_IDS,
    });
    if (!validation.valid) {
      const warnings = [...(result.warnings ?? []), ...validation.warnings];
      const message = warnings.map((warning) => warning.message).join("; ");
      const staleOnly = validation.warnings.some((warning) => warning.code === "stale-redemption-source-timestamp")
        && validation.warnings.every((warning) => warning.effect !== "fatal" || warning.code === "stale-redemption-source-timestamp")
        && !(result.warnings ?? []).some((warning) => warning.effect === "fatal");
      if (staleOnly) {
        // The source was read successfully, but its evidence cannot be published.
        // Heal transport failure debt without refreshing the retained snapshot.
        const { finalized } = await recordFailure(
          "degraded", `Validation failed: ${message}`, "source-stale", validation.warnings,
          {
            durationMs,
            failureCategory: "validation",
            sourceTimestamp: result.metadata?.sourceTimestamp,
            ...(result.metadata?.freshnessMode !== undefined
              ? { freshnessMode: result.metadata.freshnessMode }
              : {}),
          },
        );
        return timedResult({
          breakerKey, status: "failed", ...(finalized ? { breakerOutcome: true } : {}),
          warningMessages: validation.warnings.map((warning) => `${coin.id}:${warning.code}`), hasWarnings: true,
        });
      }
      logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Adapter output invalid for ${coin.id}: ${message}`);
      await recordFailure("error", `Validation failed: ${message}`, "validation-failed", warnings, {
        durationMs, adapterDiagnostics: result.metadata,
      });
      return timedResult({ breakerKey, status: "failed", warningMessages: warnings.map((warning) => `${coin.id}:${warning.code}`), hasWarnings: true });
    }

    const warnings = [...(result.warnings ?? []), ...validation.warnings];
    if (hasFatalWarnings(warnings)) {
      const message = warnings
        .filter((warning) => warning.effect === "fatal")
        .map((warning) => warning.message)
        .join("; ");
      await recordFailure("error", message || "Fatal reserve adapter warning", "fatal-warning", warnings, { durationMs });
      return timedResult({ breakerKey, status: "failed", warningMessages: warnings.map((warning) => `${coin.id}:${warning.code}`), hasWarnings: true });
    }

    const degradedWarningsOutsideAllowlist = selectScoringDegradedWarnings(warnings, config);

    const snapshotMetadata = {
      ...(result.metadata ?? {}),
      diag: { ...(typeof result.metadata?.diag === "object" && result.metadata.diag !== null ? result.metadata.diag : {}), durationMs },
    };

    const compositionRecord: ReserveCompositionRecord = {
      stablecoinId: coin.id,
      slices: result.slices,
      fetchedAt: attemptStartedAt,
      source: config.adapter,
      attemptId,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
      metadata: snapshotMetadata,
      warningCount: warnings.length,
      warnings,
      adapterSourceModel: adapter.sourceModel,
      adapterEvidenceClass: adapter.evidenceClass,
    };

    const successState = buildReserveSyncStateRecord({
      stablecoinId: coin.id,
      config,
      breakerKey,
      previousLastSuccessAt: prevSuccessAt,
      previousLastSuccessAttemptId: prevSuccessAttemptId,
      attemptId,
      now: attemptStartedAt,
      status: hasDegradingWarnings(degradedWarningsOutsideAllowlist)
        || warnings.some((warning) => warning.effect === "degraded" && SCORING_NEUTRAL_DEGRADED_WARNING_CODES.has(warning.code))
        ? "degraded" : "ok",
      warnings,
      metadata: {
        // The attempt ledger is the post-sync alert's only evidence source, so a
        // successful read keeps the clock it was verified against.
        ...(typeof result.metadata?.sourceTimestamp === "number" && Number.isFinite(result.metadata.sourceTimestamp)
          ? { sourceTimestamp: result.metadata.sourceTimestamp }
          : {}),
        ...(result.metadata?.freshnessMode !== undefined
          ? { freshnessMode: result.metadata.freshnessMode }
          : {}),
        ...(result.redemptionHoldLimits ? { redemptionHoldLimits: result.redemptionHoldLimits } : {}),
        ...(result.redemptionHoldBlocked ? { redemptionHoldBlocked: true } : {}),
        warningEffects: countWarningEffects(warnings),
        durationMs,
      },
      lastSuccessAt: attemptStartedAt,
      lastSuccessAttemptId: attemptId,
    });

    let retained: ReserveCompositionRecord | null | undefined;
    const readRetained = async () => {
      if (retained !== undefined) return retained;
      const started = Date.now();
      try {
        const row = await timeStage(null, () => getReserveCompositionRow(db, coin.id));
        retained = row ? parseReserveCompositionRow(row, previousState).record : null;
        return retained;
      } finally {
        d1DurationMs += Date.now() - started;
      }
    };

    // A fallback read that cannot score must not displace a stored snapshot
    // that still can: a partially successful run would otherwise be worse for
    // scoring than a failed one, which writes nothing. Both snapshots are
    // judged by the scoring admission rule on one clock.
    const primaryFallbackWarning = warnings.find((warning) => warning.code === PRIMARY_FALLBACK_USED_WARNING_CODE);
    if (primaryFallbackWarning) {
      const admissionNow = Math.floor(Date.now() / 1000);
      const fallbackAdmission = evaluateLiveReserveAdmission(
        { ...compositionRecord, configFingerprint: computeLiveReserveConfigFingerprint(config) },
        successState,
        coin,
        admissionNow,
      );
      if (!fallbackAdmission.eligible) {
        const retained = await readRetained();
        if (retained && evaluateLiveReserveAdmission(retained, previousState, coin, admissionNow).eligible) {
          const withheldWarning: LiveReserveWarning = {
            code: FALLBACK_WITHHELD_WARNING_CODE,
            message: `Fallback reserve read withheld (not score-grade: ${fallbackAdmission.reasons.join(", ")}); the score-grade snapshot fetched at ${retained.fetchedAt} stays authoritative until it stops being admissible`,
            severity: "warning",
            effect: "degraded",
          };
          const attemptWarnings = [...warnings, withheldWarning];
          logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${coin.id}: ${withheldWarning.message}`);
          // A degraded attempt can still serve an already held packet. An observed
          // veto or tighter limit must close it even when the old composition stays authoritative.
          let holdBlocked = result.redemptionHoldBlocked === true;
          if (!holdBlocked && result.redemptionHoldLimits && retained.metadata.redemption) {
            const { exceedsRedemptionLimits } = await import("../lib/redemption-backstop/reserve-reading");
            holdBlocked = exceedsRedemptionLimits(retained.metadata.redemption, result.redemptionHoldLimits);
          }
          const attemptStatus = holdBlocked ? "error" : "degraded";
          const { finalized } = await recordFailure(
            attemptStatus,
            primaryFallbackWarning.message,
            FALLBACK_WITHHELD_WARNING_CODE,
            attemptWarnings,
            {
              ...(holdBlocked ? { redemptionHoldBlocked: true } : {}),
              withheldFallback: {
                admissionReasons: fallbackAdmission.reasons,
                retainedSnapshotAttemptId: retained.attemptId ?? null,
                retainedSnapshotFetchedAt: retained.fetchedAt,
              },
              warningEffects: countWarningEffects(attemptWarnings),
              durationMs,
            },
          );
          if (!finalized) {
            return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
          }
          return timedResult({
            breakerKey,
            status: holdBlocked ? "failed" : "synced",
            attemptStatus,
            breakerOutcome: true,
            warningMessages: attemptWarnings.map((warning) => `${coin.id}:${warning.code}`),
            hasWarnings: true,
          });
        }
      }
    }

    if (!result.redemptionHoldBlocked && adapter.redemptionTelemetry?.capacity !== "none" &&
        !config.suspended && (snapshotMetadata.redemption || prevSuccessAttemptId)) {
      const { bindReserveRedemption } = await import("../lib/redemption-backstop/live-metadata");
      const now = Math.floor(Date.now() / 1000);
      const snapshot = (record: ReserveCompositionRecord, state: ReserveSyncStateRecord) =>
        buildReserveSnapshotMetadataRecord(coin.id, record, state, evaluateLiveReserveAdmission(record, state, coin, now));
      const packet = await bindReserveRedemption(snapshot(compositionRecord, successState), now, async () => {
        if (!previousState || !prevSuccessAttemptId) return null;
        try {
          const prior = await readRetained();
          return prior && snapshot(prior, previousState);
        } catch (error) {
          throwIfAborted(args.signal);
          logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Previous redemption unavailable for ${coin.id}`, error);
          return null;
        }
      }, result.redemptionHoldLimits);
      if (packet) {
        compositionRecord.metadata.redemption = packet;
        if (packet.heldReading) successState.metadata.heldRedemption = packet.heldReading;
      }
    }

    let finalizeSucceeded = false;
    let failureAlreadyRecorded = false;
    const finalizeStartedMs = Date.now();
    try {
      throwIfAborted(args.signal);
      const finalizeResult = await timeStage("authoritativeWrite", () => raceWithTimeout(
        finalizeReserveSyncSuccess(
          db,
          compositionRecord,
          successState,
          Math.min(Date.now() + args.d1FinalizeTimeoutMs, deadlineMs),
          args.onAuthoritativeWrite ? () => args.onAuthoritativeWrite!(attemptId) : undefined,
        ),
        Math.max(1, Math.min(args.d1FinalizeTimeoutMs, deadlineMs - Date.now())),
        `D1 write timeout for ${coin.id}`,
      ));
      finalizeSucceeded = finalizeResult.finalized;
    } catch (error) {
      const timeoutMessage = `D1 write timeout for ${coin.id}`;
      if (!(error instanceof Error) || error.message !== timeoutMessage) {
        throw error;
      }

      if (
        await didReserveSyncSuccessBecomeAuthoritative(
          db,
          compositionRecord.stablecoinId,
          compositionRecord.fetchedAt,
          compositionRecord.attemptId,
        )
      ) {
        logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${timeoutMessage}; authoritative success confirmed by readback`);
        finalizeSucceeded = true;
      }

      if (!finalizeSucceeded) {
        logWorkerEventArgs("handler", "warn", `[sync-live-reserves] ${timeoutMessage}; clearing pending attempt authority`);
        await recordFailure("error", timeoutMessage, "storage-write-timeout", warnings, {
          uncertainWrite: true,
          durationMs,
        });
        failureAlreadyRecorded = true;
      }
    } finally {
      d1DurationMs += Date.now() - finalizeStartedMs;
    }

    if (!finalizeSucceeded) {
      if (!failureAlreadyRecorded) {
        await recordFailure(
          "error",
          `Authoritative live reserve finalize rejected for ${coin.id}`,
          "success-finalize-rejected",
          warnings,
          { uncertainWrite: true, durationMs },
        );
      }
      return timedResult({ breakerKey, status: "failed", warningMessages: [], hasWarnings: false });
    }

    const warningMessages = warnings.map((warning) => `${coin.id}:${warning.code}`);

    return timedResult({
      breakerKey,
      status: "synced",
      attemptStatus: successState.lastStatus,
      breakerOutcome: true,
      publishedAt: compositionRecord.fetchedAt,
      warningMessages,
      hasWarnings: warningMessages.length > 0,
    });
  } catch (error) {
    logWorkerEventArgs("handler", "error", `[sync-live-reserves] Failed for ${coin.id}:`, error);
    const extras: Record<string, unknown> = {};
    let attemptFailureSummaries: ReserveAttemptFailureSummary[] | undefined;
    if (isReserveAdapterAttemptChainError(error)) {
      extras.attemptSummaries = error.attemptSummaries;
      attemptFailureSummaries = error.attemptSummaries;
    }
    if (adapterStartMs !== null) {
      const elapsed = Date.now() - adapterStartMs;
      if (adapterDurationMs === 0) adapterDurationMs = elapsed;
      extras.durationMs = elapsed;
    }
    // Never revive an older success across an intervening adverse attempt.
    const measured = isReserveAdapterAttemptChainError(error) ? error.cause : error;
    if (measured instanceof RedemptionHoldBlockedError) {
      extras.redemptionHoldBlocked = true;
    } else if (failureStage === "adapter-exception" && adapter?.redemptionTelemetry?.capacity !== "none" &&
        prevSuccessAttemptId && previousState &&
        (previousState.lastAttemptId === prevSuccessAttemptId || previousState.metadata.redemptionReadFailed === true)) {
      const unavailable = (message: string) => ["network", "upstream-http"].includes(classifyFailure(failureStage, message));
      const readUnavailableLimited = measured instanceof RedemptionHoldLimitedError
        && measured.cause instanceof RedemptionReadUnavailableError;
      if (error instanceof RedemptionReadUnavailableError || readUnavailableLimited || (isReserveAdapterAttemptChainError(error)
        ? error.cause instanceof RedemptionReadUnavailableError ||
          (error.attemptSummaries.length > 0 && error.attemptSummaries.every(({ message }) => unavailable(message)))
        : unavailable(toErrorMessage(error)))) extras.redemptionReadFailed = true;
      if (extras.redemptionReadFailed && measured instanceof RedemptionHoldLimitedError) {
        // The book failed, but its sibling probe may have disproved the packet a hold would keep serving.
        // A packet that cannot be read back cannot be cleared either.
        let disproved = true;
        try {
          const { exceedsRedemptionLimits } = await import("../lib/redemption-backstop/reserve-reading");
          const row = await timeStage(null, () => getReserveCompositionRow(db, coin.id));
          const packet = row && parseReserveCompositionRow(row, previousState).record?.metadata.redemption;
          disproved = !!packet && exceedsRedemptionLimits(packet, measured.limits);
        } catch (readError) {
          logWorkerEventArgs("handler", "warn", `[sync-live-reserves] Previous redemption unavailable for ${coin.id}`, readError);
        }
        if (disproved) {
          delete extras.redemptionReadFailed;
          extras.redemptionHoldBlocked = true;
        }
      }
    }
    await recordFailure(
      "error",
      toErrorMessage(error),
      failureStage,
      [],
      Object.keys(extras).length > 0 ? extras : undefined,
    );
    return timedResult({
      breakerKey,
      status: "failed",
      ...(failureStage === "adapter-exception" && ["network", "upstream-http"].includes(classifyFailure(failureStage, toErrorMessage(error))) ? { breakerOutcome: false } : {}),
      warningMessages: [],
      hasWarnings: false,
      ...(attemptFailureSummaries ? { attemptFailureSummaries } : {}),
    });
  }
}

function countWarningEffects(warnings: LiveReserveWarning[]) {
  const counts = { info: 0, degraded: 0, fatal: 0 };
  for (const { effect } of warnings) if (effect) counts[effect]++;
  return counts;
}
