import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import type { LiveReserveAdapterKey } from "@shared/types/live-reserve-core";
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
// These adapters can publish an otherwise healthy composition, silently or with
// only an informational warning, when the separate redemption read fails.
// evm-branch-balances also owns the evm-branch-redemptions probes.
export const REDEMPTION_INFO_ADAPTERS = new Set<LiveReserveAdapterKey>([
  "cap-vault", "monolith-lender", "dola-inverse", "reservoir", "infinifi", "erc4626-single-asset", "yamato", "river-protocol-info", "makina-strategy",
  "re-metrics", "krwq-custodian", "usdxl-facilitators", "curated-validated", "evm-branch-balances",
  "sky-makercore", "fx", "ethena", "reserve-protocol-dtf",
]);

export interface ReserveAttemptFailureSummary {
  source: "primary" | "fallback";
  label: string;
  message: string;
}

export interface ReserveAdapterAttemptChainError extends Error {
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

export type ReserveFailureCategory =
  | "adapter-config"
  | "circuit-open"
  | "network"
  | "upstream-http"
  | "parser-drift"
  | "parse-failure"
  | "geo-restricted-egress"
  | "validation"
  | "storage-write"
  | "corroboration-mismatch"
  | "schema-shape"
  | "run-budget-exhausted"
  | "unknown";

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

const GEO_RESTRICTED_FINAL_URL_PATTERN = /final url https?:\/\/[^\s/)]+\/restricted(?=[\s)?#;:]|$)/;

export function classifyFailure(reason: string, lastError: string | null): ReserveFailureCategory {
  if (reason === "unknown-adapter") return "adapter-config";
  if (reason === "circuit-open") return "circuit-open";
  if (reason === "storage-write-timeout" || reason === "success-finalize-rejected") return "storage-write";
  if (reason === "storage-exception") return "storage-write";
  if (reason === "run-budget-exhausted") return "run-budget-exhausted";
  if (reason === "validation-failed" || reason === "fatal-warning") return "validation";

  const message = (lastError ?? "").toLowerCase();
  // Upstream IP geo-gates (e.g. MegaUSD) answer HTTP 200 by redirecting to a
  // `/restricted` page; that is a Worker egress block, not upstream payload drift.
  if (GEO_RESTRICTED_FINAL_URL_PATTERN.test(message)) return "geo-restricted-egress";
  if (message.includes("d1_error")) return "storage-write";
  if (message.includes("run-budget-exhausted")) return "run-budget-exhausted";
  if (message.includes("disagree") || message.includes("corroboration") || message.includes("does not match")) return "corroboration-mismatch";
  if (message.includes("adapter params invalid") || message.includes("adapter requires")) {
    return "adapter-config";
  }
  if (message.includes("invalid") || message.includes("malformed") || message.includes("must be an array")) return "schema-shape";
  if (message.includes("layout-changed")) return "parser-drift";
  if (message.includes("parse-failed") || message.includes("json parse failed")) return "parse-failure";
  // A dated source outside the reviewed age/future bound is an evidence
  // validation failure, not unknown parser drift.
  if (message.includes("source-date-out-of-bounds")) return "validation";
  if (message.includes("d1 write timeout") || message.includes("sqlite") || message.includes("database")) return "storage-write";
  // Adapters render transport statuses as "http-502"; accept the hyphen/slash
  // forms as well as "HTTP 502" so transport outages are not "unknown".
  if (/\bhttp[\s_/-]+[45]\d{2}\b/.test(message)) return "upstream-http";
  if (
    message.includes("fetch failed")
    || message.includes("no-response")
    || message.includes("adapter-timeout")
    || message.includes("timed out")
    || message.includes("aborted")
    || message.includes("network")
  ) {
    return "network";
  }
  return "unknown";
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
      message: toErrorMessage(primaryError),
    },
    ...fallbackAttempts.map((attempt) => ({
      source: "fallback" as const,
      label: describeReserveInput(attempt.input, "fallback", attempt.index),
      message: toErrorMessage(attempt.error),
    })),
  ];

  const error = new Error(
    attemptSummaries.map((attempt) => `${attempt.label}: ${attempt.message}`).join(" | "),
  ) as ReserveAdapterAttemptChainError;
  error.name = "ReserveAdapterAttemptChainError";
  error.attemptSummaries = attemptSummaries;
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
