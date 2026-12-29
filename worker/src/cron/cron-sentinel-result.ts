import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { z } from "zod";
import { toErrorMessage } from "@shared/lib/error-utils";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { getCaches, setCacheIfNewer } from "../lib/db-cache";
import { rethrowIfAborted, throwIfAborted } from "../lib/abort";
import { stripSensitive } from "../lib/safe-error-message";
import { sanitizeBoundedMetadata } from "../lib/sensitive-metadata";
import { createBudgetedD1Retry, d1First, isRetriableD1OverloadError } from "../lib/d1-overload-retry";
import type { CronResult } from "../lib/cron-logger";
import type { WorkerCanaryMode } from "../lib/worker-canary-mode";
import { parseJsonObjectWithSchema } from "../lib/json-parse";
import {
  CRON_SENTINEL_RULE_IDS,
  type CronSentinelRuleSource,
  type OperatorTelegramCreds,
} from "./cron-sentinel-rules";

/**
 * Run labels published as `metadata.mode`. `daily` is produced only by
 * `runDailyCronSentinel`; every mode still reconciles the retained state of
 * every source, so the full label set lives here beside `CRON_SENTINEL_SOURCES`.
 */
export type CronSentinelMode = "status" | "daily" | "turnover" | "reserve-post-sync";

export interface CronSentinelSourceResult {
  source: CronSentinelRuleSource;
  result: StoredSourceResult;
  observedAt?: number;
  state: "current" | "expired" | "missing" | "disabled";
  maxAgeSec: number;
}

export interface CronSentinelRunnerContext {
  db: D1Database;
  nowSec: number;
  signal?: AbortSignal;
  operatorTelegramCreds?: OperatorTelegramCreds | null;
  workerCanaryMode?: WorkerCanaryMode;
  repairRunnerEnabled?: boolean;
  mintBurnDisabledIds?: readonly string[];
  mintBurnDisabledSymbols?: readonly string[];
}

export interface CronSentinelSourceDescriptor {
  readonly mode: CronSentinelMode;
  readonly intervalSec: number;
  /** Repair executes DDR writes; only observational daily sources may replay in other slots. */
  readonly crossModeRetry: boolean;
  readonly metadataMaxDepth: number;
  /** Lazy-loaded runner for this source; keeps heavy watchdog graphs out of unrelated slots. */
  readonly run: (ctx: CronSentinelRunnerContext) => Promise<CronResult>;
}

type StoredSourceResult = CronResult & {
  attempt?: {
    count: number;
    attemptedAt: number;
    mode: CronSentinelMode;
    status: CronResult["status"] | "incomplete";
  };
};

// `isDexLiquidityPublicationSlot` admits one of the two half-hourly chart
// slots, so the turnover watchdog publishes hourly even though its host slot
// is half-hourly. Retained state must outlive one real publication interval.
const TURNOVER_INTERVAL_SEC = CRON_SCHEDULE_CADENCES.halfHourlyChartsOffset.intervalSec * 2;

/**
 * Single typed descriptor registry for every cron sentinel source: owns mode
 * assignment, cadence, cross-mode retry eligibility, metadata sanitization
 * depth, and lazy-loaded execution.
 */
export const CRON_SENTINEL_SOURCES: Record<CronSentinelRuleSource, CronSentinelSourceDescriptor> = {
  freshness: {
    mode: "status",
    intervalSec: CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec,
    crossModeRetry: false,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("./cron-staleness-watchdog")).runCronStalenessWatchdog(
      ctx.db,
      ctx.signal,
      {
        operatorTelegramCreds: ctx.operatorTelegramCreds ?? null,
        ...(ctx.workerCanaryMode !== undefined ? { workerCanaryMode: ctx.workerCanaryMode } : {}),
      },
    ),
  },
  "digest-publication": {
    mode: "status",
    intervalSec: CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec,
    crossModeRetry: false,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("./digest-publication-watchdog")).runDigestPublicationWatchdog(
      ctx.db,
      ctx.nowSec,
      { operatorTelegramCreds: ctx.operatorTelegramCreds ?? null },
      ctx.signal,
    ),
  },
  "supply-reconciliation": {
    mode: "daily",
    intervalSec: CRON_SCHEDULE_CADENCES.daily0300Utc.intervalSec,
    crossModeRetry: true,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("./mint-burn-reconciliation-watchdog")).runMintBurnReconciliationWatchdog(
      ctx.db,
      {
        nowSec: ctx.nowSec,
        operatorTelegramCreds: ctx.operatorTelegramCreds ?? null,
        signal: ctx.signal,
      },
    ),
  },
  growth: {
    mode: "daily",
    intervalSec: CRON_SCHEDULE_CADENCES.daily0300Utc.intervalSec,
    crossModeRetry: true,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("./mint-burn-growth-watchdog")).runMintBurnGrowthWatchdog(
      ctx.db,
      ctx.signal,
      {
        disabledIds: ctx.mintBurnDisabledIds,
        disabledSymbols: ctx.mintBurnDisabledSymbols,
      },
    ),
  },
  duration: {
    mode: "daily",
    intervalSec: CRON_SCHEDULE_CADENCES.daily0300Utc.intervalSec,
    crossModeRetry: true,
    // Publishes cap-hit diagnostics as metadata.durationDiagnostics[].{stageBreakdown,samples}[].
    metadataMaxDepth: 6,
    run: async (ctx) => (await import("./cron-duration-watchdog")).runCronDurationWatchdog(
      ctx.db,
      ctx.signal,
    ),
  },
  "repair-debt": {
    mode: "daily",
    intervalSec: CRON_SCHEDULE_CADENCES.daily0300Utc.intervalSec,
    crossModeRetry: false,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("../lib/repair-tasks")).runWorkerRepairTaskRunner(
      ctx.db,
      {
        nowSec: ctx.nowSec,
        signal: ctx.signal,
        enabled: ctx.repairRunnerEnabled,
      },
    ),
  },
  turnover: {
    mode: "turnover",
    intervalSec: TURNOVER_INTERVAL_SEC,
    crossModeRetry: false,
    metadataMaxDepth: 4,
    run: async (ctx) => (await import("./dex-exit-route-turnover-watchdog")).runDexExitRouteTurnoverWatchdog(
      ctx.db,
      ctx.signal,
      { operatorTelegramCreds: ctx.operatorTelegramCreds ?? null },
    ),
  },
  "reserve-post-sync": {
    mode: "reserve-post-sync",
    intervalSec: CRON_SCHEDULE_CADENCES.fourHourlyReserveSync.intervalSec,
    crossModeRetry: false,
    // Census findings need their added/removed identity arrays for diagnosis.
    metadataMaxDepth: 5,
    run: async (ctx) => (await import("./reserve-post-sync-watchdog")).runReservePostSyncWatchdog(
      ctx.db,
      ctx.signal,
    ),
  },
};

const ALL_SENTINEL_SOURCES = Object.keys(CRON_SENTINEL_SOURCES) as readonly CronSentinelRuleSource[];
const VALID_SENTINEL_MODES = new Set<CronSentinelMode>(
  ALL_SENTINEL_SOURCES.map((source) => CRON_SENTINEL_SOURCES[source].mode),
);
const CROSS_MODE_RETRY_SOURCES: readonly CronSentinelRuleSource[] = ALL_SENTINEL_SOURCES.filter(
  (source) => CRON_SENTINEL_SOURCES[source].crossModeRetry,
);

const SOURCE_ERROR_BACKOFF_SEC = CRON_SCHEDULE_CADENCES.statusSelfCheckOffset.intervalSec;
const SOURCE_ERROR_MAX_ATTEMPTS = 4; // Native daily evaluation plus three cross-mode retries.
const SOURCE_STATE_MAX_AGE_SEC = 48 * 60 * 60;
const SOURCE_STATE_INTERVAL_MULTIPLIER = 2;

export function getCronSentinelSourcesForMode(
  mode: CronSentinelMode,
  ctx: CronSentinelRunnerContext,
): Array<{ source: CronSentinelRuleSource; run: () => Promise<CronResult> }> {
  return ALL_SENTINEL_SOURCES
    .filter((source) => CRON_SENTINEL_SOURCES[source].mode === mode)
    .map((source) => ({
      source,
      run: () => CRON_SENTINEL_SOURCES[source].run(ctx),
    }));
}

function sourceStateMaxAgeSec(source: CronSentinelRuleSource): number {
  return Math.min(
    SOURCE_STATE_MAX_AGE_SEC,
    CRON_SENTINEL_SOURCES[source].intervalSec * SOURCE_STATE_INTERVAL_MULTIPLIER,
  );
}

function isRetriableSourceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  try {
    for (let depth = 0; depth < 5 && error != null && !seen.has(error); depth++) {
      seen.add(error);
      if (isRetriableD1OverloadError(error)) return true;
      error = typeof error === "object" && "cause" in error ? error.cause : null;
    }
  } catch {
    // A cause chain that cannot be read is not evidence of a retriable overload.
  }
  return false;
}

function parseMetadata(metadata: string | undefined): unknown {
  if (!metadata) return null;
  try {
    return JSON.parse(metadata) as unknown;
  } catch {
    return metadata;
  }
}

const HistoricalSourceResultSchema = z.object({
  status: z.enum(["ok", "degraded", "error"]),
  itemCount: z.number().optional(),
  observedAt: z.number().optional(),
  error: z.string().optional(),
  metadata: z.unknown().optional(),
}).passthrough();

const StoredSourceResultSchema = z.object({
  status: z.enum(["ok", "degraded", "error"]),
  itemCount: z.number(),
  attempt: z.object({
    count: z.int().positive(),
    attemptedAt: z.number(),
    mode: z.custom<CronSentinelMode>((mode) => typeof mode === "string"
      && VALID_SENTINEL_MODES.has(mode as CronSentinelMode)),
    // Only the retry-clock fields are load-bearing; the attempt status passes through unvalidated.
    status: z.custom<NonNullable<StoredSourceResult["attempt"]>["status"]>(),
  }).optional(),
}).passthrough();

function parseSourceResult(value: string): StoredSourceResult {
  return parseJsonObjectWithSchema(value, StoredSourceResultSchema)
    ?? { status: "error", itemCount: 0, error: "Invalid persisted sentinel source state" };
}

function lastAttemptAt(result: StoredSourceResult, observedAt: number): number {
  return result.attempt && Number.isFinite(result.attempt.attemptedAt)
    ? Math.max(observedAt, result.attempt.attemptedAt) : observedAt;
}

function sourceRetryExhausted(result: StoredSourceResult): boolean {
  return (result.attempt?.count ?? 1) >= SOURCE_ERROR_MAX_ATTEMPTS;
}

function worstStatus(results: readonly CronResult[]): CronResult["status"] {
  if (results.some((result) => result.status === "error")) return "error";
  if (results.some((result) => result.status === "degraded")) return "degraded";
  if (results.length === 0 || results.every((result) => result.status === "skipped_neutral")) {
    return "skipped_neutral";
  }
  return "ok";
}

/** An explicitly disabled repair runner is not a dead source when its marker ages out. */
function isExplicitlyDisabledSource(source: CronSentinelRuleSource, result: CronResult): boolean {
  if (source !== "repair-debt") return false;
  const metadata = parseMetadata(result.metadata);
  return metadata != null && typeof metadata === "object"
    && "enabled" in metadata && (metadata as { enabled?: unknown }).enabled === false;
}

function buildCronSentinelResult(
  mode: CronSentinelMode,
  sourceResults: readonly CronSentinelSourceResult[],
): CronResult {
  const currentSources = sourceResults.filter(({ state }) => state === "current");
  const results = currentSources.map(({ result }) => result);
  const currentStatus = worstStatus(results);
  // Losing a source's retained evidence past its 2x budget is a producer stop,
  // not a neutral omission: every mode reconciles all sources, so the 15-minute
  // status invocation names it on /status and in run metadata.
  const expiredSources = sourceResults.filter(({ source, state, result }) =>
    state === "expired" && !isExplicitlyDisabledSource(source, result));
  const status = currentStatus === "error" || currentStatus === "degraded"
    ? currentStatus
    : expiredSources.length > 0 ? "degraded" : currentStatus;
  const sourceStatuses = Object.fromEntries(
    sourceResults.map(({ source, result, state }) => [source, state === "current" ? result.status ?? "ok" : state]),
  );
  const qualitySources = currentSources.flatMap(({ source, result }) => {
    const metadata = parseMetadata(result.metadata);
    return metadata && typeof metadata === "object" && "quality" in metadata && metadata.quality
      ? [[source, metadata.quality] as const]
      : [];
  });
  const expiredReasons = expiredSources.map(({ source }) => `source-state-expired:${source}`);
  // One job id multiplexes four watchdog sets, so the row names the mode and
  // the source that produced the worst status instead of collapsing them.
  const attributedSource = status === "ok" || status === undefined
    ? null
    : currentSources.find(({ result }) => (result.status ?? "ok") === status)?.source ?? null;
  return {
    status,
    itemCount: results.reduce((sum, result) => sum + (result.itemCount ?? 0), 0),
    metadata: JSON.stringify({
      mode,
      sourceStatuses,
      ...(attributedSource
        ? { reason: `${mode}:${attributedSource}:${status}` }
        : expiredReasons.length > 0 ? { reason: expiredReasons[0] }
          : status === "skipped_neutral" ? { reason: `${mode}:no-current-source-evidence` } : {}),
      ...(qualitySources.length > 0 || expiredReasons.length > 0
        ? {
            quality: {
              reason: expiredReasons.length > 0 ? "sentinel-source-expired" : "sentinel-source-findings",
              ...(qualitySources.length > 0 ? { sources: Object.fromEntries(qualitySources) } : {}),
              ...(expiredReasons.length > 0 ? { reasons: expiredReasons } : {}),
            },
          }
        : {}),
      ruleIds: Object.fromEntries(
        sourceResults.map(({ source }) => [source, CRON_SENTINEL_RULE_IDS[source]]),
      ),
      firedRuleIds: Object.fromEntries(currentSources.map(({ source, result }) => {
        const metadata = parseMetadata(result.metadata);
        const fired = metadata && typeof metadata === "object" && "firedRuleIds" in metadata
          && Array.isArray(metadata.firedRuleIds) ? metadata.firedRuleIds : [];
        return [source, fired.filter((rule): rule is string =>
          typeof rule === "string" && CRON_SENTINEL_RULE_IDS[source].includes(rule))];
      })),
      sources: Object.fromEntries(sourceResults.map(({ source, result, observedAt, state, maxAgeSec }) => [source, {
        observedAt: observedAt ?? null,
        intervalSec: CRON_SENTINEL_SOURCES[source].intervalSec,
        maxAgeSec,
        status: state === "current" ? result.status ?? "ok" : state,
        ...(state !== "current" ? { reason: `source-state-${state}`, lastStatus: result.status ?? null } : {}),
        ...(result.attempt ? { attempt: result.attempt } : {}),
        ...(result.status === "error" ? {
          ...(CRON_SENTINEL_SOURCES[source].crossModeRetry ? {
            retryBackoffSec: SOURCE_ERROR_BACKOFF_SEC,
            retryAttemptLimit: SOURCE_ERROR_MAX_ATTEMPTS,
            retryExhausted: sourceRetryExhausted(result),
            nextRetryAt: observedAt == null || sourceRetryExhausted(result)
              ? null : lastAttemptAt(result, observedAt) + SOURCE_ERROR_BACKOFF_SEC,
          } : {}),
          ...(state === "current" ? {
            reason: CRON_SENTINEL_SOURCES[source].crossModeRetry && sourceRetryExhausted(result)
              ? "source-retry-exhausted" : "source-evaluation-error",
          } : {}),
        } : {}),
        itemCount: result.itemCount ?? 0,
        metadata: parseMetadata(result.metadata),
        ...(result.error ? { error: result.error } : {}),
      }])),
    }),
  };
}

/** Each independent source clears only its own last evaluated result. */
export async function runCronSentinelSources(
  db: D1Database,
  mode: CronSentinelMode,
  sources: readonly { source: CronSentinelRuleSource; run: () => Promise<CronResult> }[],
  nowSec: number,
  signal?: AbortSignal,
  retryDailySource?: (source: CronSentinelRuleSource) => Promise<CronResult>,
): Promise<CronResult> {
  throwIfAborted(signal);
  const allSources = ALL_SENTINEL_SOURCES;
  const keys = allSources.map((source) => `cron-sentinel:source:${source}`);
  // Cap sequential 10s resource-window waits inside a 120s budget (well under
  // cron-sentinel's 780s timeout) so sustained refusals keep partial results.
  const { options: retry } = createBudgetedD1Retry(120_000, signal);
  let saved = await getCaches(db, keys, signal, retry);
  // Bootstrap from retained source-specific history once; other modes must not
  // clear warnings that were recorded before per-source cache state existed.
  let seeded = false;
  for (const source of allSources) {
    const key = `cron-sentinel:source:${source}`;
    if (saved.has(key)) continue;
    const previous = await d1First<{ source_result: string; started_at: number }>(
      db,
      `
      SELECT source_result, started_at FROM (
        SELECT started_at,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, ?) END AS source_result
        FROM cron_runs WHERE job = 'cron-sentinel'
      )
      WHERE CASE WHEN json_valid(source_result)
        THEN json_extract(source_result, '$.status') IN ('ok', 'degraded', 'error') ELSE 0 END
      ORDER BY started_at DESC LIMIT 1
    `,
      [`$.sources."${source}"`],
      { signal, retry },
    );
    if (!previous) continue;
    const result = parseJsonObjectWithSchema(previous.source_result, HistoricalSourceResultSchema);
    if (!result) continue;
    const observedAt = typeof result.observedAt === "number" && Number.isFinite(result.observedAt)
      ? Math.min(result.observedAt, previous.started_at)
      : previous.started_at;
    await setCacheIfNewer(db, key, JSON.stringify({
      ...result,
      itemCount: result.itemCount ?? 0,
      metadata: JSON.stringify(result.metadata ?? null),
    }), observedAt, signal, retry);
    seeded = true;
  }
  if (seeded) saved = await getCaches(db, keys, signal, retry);
  const evaluations = [...sources];
  // One extra, oldest failed daily source per invocation; producer-adjacent
  // sources retain their native execution points. All modes share the job lease.
  if (retryDailySource) {
    const due = CROSS_MODE_RETRY_SOURCES.filter((source) => {
      const row = saved.get(`cron-sentinel:source:${source}`);
      if (!row || sources.some((entry) => entry.source === source)) return false;
      const result = parseSourceResult(row.value);
      return result.status === "error" && !sourceRetryExhausted(result)
        && nowSec >= lastAttemptAt(result, row.updatedAt) + SOURCE_ERROR_BACKOFF_SEC;
    }).sort((a, b) => {
      const aRow = saved.get(`cron-sentinel:source:${a}`)!;
      const bRow = saved.get(`cron-sentinel:source:${b}`)!;
      return lastAttemptAt(parseSourceResult(aRow.value), aRow.updatedAt) - lastAttemptAt(parseSourceResult(bRow.value), bRow.updatedAt);
    });
    if (due[0]) evaluations.push({ source: due[0], run: () => retryDailySource(due[0]) });
  }
  const failedEvaluations = new Map<CronSentinelRuleSource, StoredSourceResult>();
  for (const { source, run } of evaluations) {
    throwIfAborted(signal);
    const key = `cron-sentinel:source:${source}`;
    const row = saved.get(key);
    const previous = row ? parseSourceResult(row.value) : null;
    const attempt: NonNullable<StoredSourceResult["attempt"]> = {
      count: mode !== "daily" && previous?.status === "error" ? (previous.attempt?.count ?? 1) + 1 : 1,
      attemptedAt: nowSec, mode, status: "incomplete",
    };
    // Persist admission before retry work: cancellation or a neutral/locked
    // result cannot hot-loop, and never renews the failed observation's clock.
    if (previous?.status === "error" && row) {
      await setCacheIfNewer(db, key, JSON.stringify({ ...previous, attempt }), row.updatedAt, signal, retry);
    }
    let result: CronResult;
    let keepPrevious = false;
    try {
      result = await run();
    } catch (error) {
      rethrowIfAborted(error, signal);
      result = { status: "error", error: stripSensitive(toErrorMessage(error)) };
      keepPrevious = isRetriableSourceError(error) && row != null && previous != null
        && previous.status !== "error"
        && (assessFreshnessTimestamp(nowSec, row.updatedAt).ageSeconds ?? Infinity) <= sourceStateMaxAgeSec(source);
    }
    attempt.status = result.aborted ? "incomplete" : result.status ?? "ok";
    if (keepPrevious && previous && row) {
      // A failed evaluation is run evidence, not a new source observation.
      attempt.count = previous.attempt?.status === "error" ? previous.attempt.count + 1 : 1;
      const failure = { ...result, error: result.error?.slice(0, 500), itemCount: 0, attempt };
      failedEvaluations.set(source, failure);
      const notStored = "; attempt metadata not stored";
      let stored = false;
      try {
        stored = (await setCacheIfNewer(db, key, JSON.stringify({ ...previous, attempt }), row.updatedAt, signal, retry)).written;
      } catch (error) {
        rethrowIfAborted(error, signal);
      }
      if (!stored) failure.error = `${(failure.error ?? "").slice(0, 500 - notStored.length)}${notStored}`;
      continue;
    }
    if (result.status === "skipped_neutral" || result.status === "skipped_locked" || result.aborted) {
      if (previous?.status === "error" && row) {
        await setCacheIfNewer(db, key, JSON.stringify({ ...previous, attempt }), row.updatedAt, signal, retry);
      }
      continue;
    }
    const metadata = sanitizeBoundedMetadata(parseMetadata(result.metadata), {
      maxStringChars: 500, maxStackChars: 500, maxKeys: 40, maxArrayItems: 40,
      maxDepth: CRON_SENTINEL_SOURCES[source].metadataMaxDepth,
    });
    await setCacheIfNewer(db, key, JSON.stringify({
      status: result.status ?? "ok", attempt,
      itemCount: result.itemCount ?? 0,
      metadata: JSON.stringify(metadata),
      ...(result.error ? { error: stripSensitive(result.error).slice(0, 500) } : {}),
    }), nowSec, signal, retry);
  }
  saved = await getCaches(db, keys, signal, retry);
  throwIfAborted(signal);
  const results: CronSentinelSourceResult[] = [];
  for (const source of allSources) {
    const row = saved.get(`cron-sentinel:source:${source}`);
    const maxAgeSec = sourceStateMaxAgeSec(source);
    const failure = failedEvaluations.get(source);
    if (failure) {
      results.push({ source, result: failure, observedAt: nowSec, state: "current", maxAgeSec });
      continue;
    }
    if (!row) {
      results.push({ source, result: { status: "skipped_neutral" }, state: "missing", maxAgeSec });
      continue;
    }
    const result = parseSourceResult(row.value);
    const disabled = isExplicitlyDisabledSource(source, result);
    const fresh = (assessFreshnessTimestamp(nowSec, row.updatedAt).ageSeconds ?? Infinity) <= maxAgeSec;
    results.push({
      source, result, observedAt: row.updatedAt, maxAgeSec,
      state: !fresh ? "expired" : disabled ? "disabled" : "current",
    });
  }
  return buildCronSentinelResult(mode, results);
}
