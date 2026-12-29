import { adapterFailureCategory, isTransportFailure, type ReserveFailureCategory } from "./reserve-adapters/errors";
export { classifyFailure, type ReserveFailureCategory } from "./reserve-adapters/errors";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError, RedemptionReadUnavailableError, type ReserveAdapterDefinition } from "./reserve-adapters/types";
import { mergeRedemptionHoldLimits } from "../lib/redemption-backstop/reserve-reading";
import type { ReserveSyncStateRecord } from "../lib/live-reserves/store";
import { toErrorMessage } from "@shared/lib/error-utils";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  CONFIGURED_COINS,
  LIVE_RESERVE_QUEUE_HASH,
  SYNC_ORDERED_CONFIGURED_COINS,
  type ConfiguredCoin,
  type LiveReserveConfig,
} from "../lib/live-reserves/sync-queue-roster";

export { CONFIGURED_COINS, LIVE_RESERVE_QUEUE_HASH, SYNC_ORDERED_CONFIGURED_COINS };
export type { ConfiguredCoin, LiveReserveConfig };

export const LIVE_RESERVE_ARTIFACT_KEEP_COIN_IDS = CONFIGURED_COINS.map((coin) => coin.id);
export const CONFIGURED_LIVE_RESERVE_BREAKER_KEYS = new Set(
  CONFIGURED_COINS.map((coin) => breakerKeyForConfig(coin.liveReservesConfig!)),
);
export interface ReserveAttemptFailureSummary {
  source: "primary" | "fallback";
  label: string;
  category: ReserveFailureCategory;
  message: string;
}

export interface ReserveAdapterAttemptChainError extends Error {
  category: ReserveFailureCategory;
  attemptSummaries: ReserveAttemptFailureSummary[];
}


export interface LiveReserveDeferredTailOutcome {
  nextCursorStablecoinId: string | null;
  cursorRecordedAt: number | null;
  runBudgetTruncationCount: number;
}

export interface LiveReserveQueueCounts {
  synced: number;
  latestPublishedAt?: number;
  failed: number;
  persistenceFailed: number;
  skipped: number;
  circuitSkipped: number;
  deferredSkipped: number;
  deferredCoins: number;
  attemptedCoins: number;
}

/** Private checkpoint evidence; counts exclude matched feed acknowledgements. */
export interface LiveReserveCohortGrading {
  itemsDone: number;
  complete: boolean;
  synced: number;
  failed: number;
  persistenceFailed: number;
  circuitSkipped: number;
  attemptedCoins: number;
}

export function mergeBreakerOutcome(outcomes: Map<string, boolean>, key: string, outcome: boolean | undefined) {
  if (outcome !== undefined && outcomes.get(key) !== false) outcomes.set(key, outcome);
}

export interface LiveReserveBreakerOutcome {
  breakerKeys: ReadonlySet<string>;
  breakerOutcomes: ReadonlyMap<string, boolean>;
}

export interface LiveReservePhaseTimings {
  setup: number;
  queue: number;
  adapter: number;
  d1CoinPersistence: number;
  stages?: Record<"checkpoint" | "breakerRead" | "beginWrite" | "failureWrite" | "authoritativeWrite" | "progress", number>;
}

export function breakerKeyForConfig(config: LiveReserveConfig): string {
  return `live-reserves:${config.breakerScope ?? config.adapter}`;
}

export function buildSharedSourceCacheKey(
  config: LiveReserveConfig,
  adapter: Pick<ReserveAdapterDefinition, "sharedSourceMode">,
): string | null {
  if (adapter.sharedSourceMode !== "source-invariant") {
    return null;
  }

  const primary = config.inputs.primary;
  if (primary.kind !== "http-json" && primary.kind !== "http-html") {
    return null;
  }

  return stableJsonStringifyV1({
    adapter: config.adapter,
    version: config.version,
    semantics: config.semantics,
    inputs: {
      primary,
      fallbacks: config.inputs.fallbacks ?? null,
    },
    params: config.params ?? null,
  });
}

export function buildReserveSyncStateRecord(args: {
  stablecoinId: string;
  config: LiveReserveConfig;
  breakerKey: string;
  previousLastSuccessAt: number | null;
  previousLastSuccessAttemptId?: string | null;
  attemptId: string;
  now: number;
  status: ReserveSyncStateRecord["lastStatus"];
  warnings?: ReserveSyncStateRecord["warnings"];
  lastError?: string | null;
  metadata?: Record<string, unknown>;
  lastSuccessAt?: number | null;
  lastSuccessAttemptId?: string | null;
}): ReserveSyncStateRecord {
  const warnings = args.warnings ?? [];
  return {
    stablecoinId: args.stablecoinId,
    adapterKey: args.config.adapter,
    breakerKey: args.breakerKey,
    lastAttemptedAt: args.now,
    lastSuccessAt: args.lastSuccessAt ?? args.previousLastSuccessAt,
    lastStatus: args.status,
    warningCount: warnings.length,
    warnings,
    lastError: args.lastError ?? null,
    metadata: args.metadata ?? {},
    lastAttemptId: args.attemptId,
    pendingAttemptId: args.attemptId,
    lastSuccessAttemptId: args.lastSuccessAttemptId ?? args.previousLastSuccessAttemptId ?? null,
    configFingerprint: computeLiveReserveConfigFingerprint(args.config),
  };
}

function describeReserveInput(
  input: LiveReserveConfig["inputs"]["primary"],
  source: ReserveAttemptFailureSummary["source"],
  fallbackIndex?: number,
): string {
  if (source === "fallback") {
    return `fallback#${(fallbackIndex ?? 0) + 1}:${input.kind}`;
  }
  return `primary:${input.kind}`;
}

export function buildReserveAdapterAttemptChainError(
  config: LiveReserveConfig,
  primaryError: unknown,
  fallbackAttempts: Array<{
    input: LiveReserveConfig["inputs"]["primary"];
    error: unknown;
    index: number;
  }>,
): ReserveAdapterAttemptChainError {
  const attemptSummaries: ReserveAttemptFailureSummary[] = [
    {
      source: "primary",
      label: describeReserveInput(config.inputs.primary, "primary"),
      category: adapterFailureCategory(primaryError),
      message: toErrorMessage(primaryError),
    },
    ...fallbackAttempts.map((attempt) => ({
      source: "fallback" as const,
      label: describeReserveInput(attempt.input, "fallback", attempt.index),
      category: adapterFailureCategory(attempt.error),
      message: toErrorMessage(attempt.error),
    })),
  ];

  const error = new Error(
    attemptSummaries.map((attempt) => `${attempt.label}: ${attempt.message}`).join(" | "),
  ) as ReserveAdapterAttemptChainError;
  error.name = "ReserveAdapterAttemptChainError";
  error.attemptSummaries = attemptSummaries;
  // Penalize a shared breaker only if every path failed in transport.
  error.category = (attemptSummaries.find(({ category }) => !isTransportFailure(category)) ?? attemptSummaries[0]!).category;
  const causes = [primaryError, ...fallbackAttempts.map((attempt) => attempt.error)];
  const blocked = causes.find((cause) => cause instanceof RedemptionHoldBlockedError);
  if (blocked) {
    error.cause = blocked;
  } else {
    const limited = causes.filter((cause): cause is RedemptionHoldLimitedError => cause instanceof RedemptionHoldLimitedError);
    if (limited.length > 0) {
      const merged = mergeRedemptionHoldLimits(limited.map((item) => item.limits))!;
      const readUnavailable = causes.every((cause) =>
        cause instanceof RedemptionReadUnavailableError ||
        (cause instanceof RedemptionHoldLimitedError && cause.cause instanceof RedemptionReadUnavailableError));
      const nonOutageCause = limited[0]!.cause instanceof RedemptionReadUnavailableError ? undefined : limited[0]!.cause;
      error.cause = new RedemptionHoldLimitedError(limited[0]!.message, merged, {
        cause: readUnavailable ? new RedemptionReadUnavailableError(error.message) : nonOutageCause,
      });
    } else if (primaryError instanceof RedemptionReadUnavailableError && fallbackAttempts.length === 0) {
      error.cause = primaryError;
    }
  }
  return error;
}

export function isReserveAdapterAttemptChainError(error: unknown): error is ReserveAdapterAttemptChainError {
  return (
    error instanceof Error
    && Array.isArray((error as Partial<ReserveAdapterAttemptChainError>).attemptSummaries)
  );
}
