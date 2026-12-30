import { abortReason, sleepWithSignal } from "./abort";

/**
 * Resets Cloudflare documents as retryable. Whether the statement committed is
 * unknown, so they stay unclassified except for callers that verify before
 * replay or only read. Memory and CPU limit resets fail again and stay out.
 */
const DOCUMENTED_RESET_ERRORS = [
  "D1 DB reset because its code was updated",
  "Internal error while starting up D1 DB storage caused object to be reset",
  "Internal error in D1 DB storage caused object to be reset",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue on remote node",
] as const;

/** Only a refusal before execution is safe to retry for a non-idempotent write. */
export function d1RetryDisposition(
  err: unknown,
  options?: Pick<OverloadRetryOptions, "allowDocumentedResetErrors">,
): "rejected" | "ambiguous" | null {
  const msg = String(err);
  if (
    msg.includes("D1 DB storage operation exceeded timeout") ||
    msg.includes("D1_ERROR: internal error; reference") ||
    msg.includes("Network connection lost") ||
    (options?.allowDocumentedResetErrors === true && DOCUMENTED_RESET_ERRORS.some((reset) => msg.includes(reset)))
  ) return "ambiguous";
  if (
    msg.includes("D1 DB is overloaded") ||
    msg.includes("Requests queued for too long") ||
    isD1ResourceWindowError(err) ||
    isD1LongRunningImportError(err)
  ) return "rejected";
  return null;
}

const D1_DEADLINE_EXPIRED_MESSAGE = "D1 deadline expired";

export function isD1DeadlineExpiredError(err: unknown): boolean {
  return err instanceof Error && err.message === D1_DEADLINE_EXPIRED_MESSAGE;
}

export function isRetriableD1OverloadError(
  err: unknown,
  options?: Pick<OverloadRetryOptions, "allowDocumentedResetErrors">,
): boolean {
  return d1RetryDisposition(err, options) != null;
}

const d1AbortReason = (signal: AbortSignal): unknown => abortReason(signal, () => new Error("aborted"));

/**
 * D1 rejects a database whose resources over a rolling 10 s window are spent.
 * The sub-second backoff below retries inside that same window, so it cannot
 * succeed against this error.
 */
export const D1_RESOURCE_WINDOW_MS = 10_000;

/**
 * Idle time after a heavy D1 statement, as a multiple of SQL execution time
 * when available. Fall back to wall time after retries or missing timings.
 * D1 rejects a database that consumes too many resources within a 10 s window, and
 * back-to-back yield history reads alone filled one on 2026-11-04 (about 12 s of
 * query time in the minute the loader ran, failing the run and every concurrent
 * producer). A ratio of 3 holds these statements to about a quarter of any
 * window and leaves the rest to other traffic; a ratio of 2 still tripped the
 * window on the 18:55Z run.
 */
export const D1_HEAVY_STATEMENT_IDLE_RATIO = 3;

export function isD1ResourceWindowError(err: unknown): boolean {
  return String(err).includes("consumed within a 10 second window");
}

function isD1LongRunningImportError(err: unknown): boolean {
  return String(err).includes("Currently processing a long-running import");
}

export interface OverloadRetryOptions {
  /**
   * Wait out one full resource window (once per call) before the next attempt.
   * For writes whose loss would misreport completed work, such as cron terminal
   * accounting; request paths keep the short backoff.
   */
  waitOutResourceWindow?: boolean;
  /** Latest instant a window wait may end. Unlike `deadlineMs`, it never refuses an attempt or a short backoff. */
  windowWaitLimitMs?: number;
  deadlineMs?: number;
  /** Only for reads and for writes verified before replay; never a blanket default. */
  allowDocumentedResetErrors?: true;
  onRetryWait?: (delayMs: number, info: { attempt: number; waitedOutWindow: boolean; reason: string }) => void;
}

/** Wait out a window only if it ends before the earliest limit; with no limit, keep the short backoff. */
export function boundedWindowWait(...limitsMs: Array<number | null | undefined>): OverloadRetryOptions {
  const windowWaitLimitMs = Math.min(...limitsMs.filter((limit): limit is number => limit != null));
  return Number.isFinite(windowWaitLimitMs) ? { waitOutResourceWindow: true, windowWaitLimitMs } : {};
}

export interface BudgetedD1Retry {
  /**
   * OverloadRetryOptions whose `waitOutResourceWindow` flips false once the
   * budget elapses; safe to pass directly to `getCache`/`getCaches`/`setCache*`.
   */
  readonly options: OverloadRetryOptions;
  retry: <T>(fn: () => Promise<T>, maxRetries?: number) => Promise<T>;
}

/**
 * Cap sequential 10 s D1 resource-window waits inside a caller-owned time
 * budget so sustained refusals still leave headroom for partial results.
 */
export function createBudgetedD1Retry(budgetMs: number, signal?: AbortSignal): BudgetedD1Retry {
  const waitBudgetUntilMs = Date.now() + budgetMs;
  const options: OverloadRetryOptions = {
    get waitOutResourceWindow() {
      return Date.now() < waitBudgetUntilMs;
    },
    windowWaitLimitMs: waitBudgetUntilMs,
  };
  return {
    options,
    retry: <T>(fn: () => Promise<T>, maxRetries = 3) => runWithOverloadRetry(fn, maxRetries, signal, options),
  };
}

export interface D1ReadOptions {
  signal?: AbortSignal;
  retry?: OverloadRetryOptions;
  maxRetries?: number;
}

/**
 * Read-only single-row D1 query with overload retry and abort fencing.
 * Writes stay explicitly fenced via CAS or `executeAtomicBatch` (ADR-6/50).
 */
export async function d1First<T>(
  db: D1Database,
  sql: string,
  binds: readonly unknown[] = [],
  options?: D1ReadOptions,
): Promise<T | null> {
  if (options?.signal?.aborted) throw d1AbortReason(options.signal);
  const row = await runWithOverloadRetry(
    () => {
      const stmt = db.prepare(sql);
      return (binds.length > 0 ? stmt.bind(...binds) : stmt).first<T>();
    },
    options?.maxRetries ?? 3,
    options?.signal,
    options?.retry,
  );
  if (options?.signal?.aborted) throw d1AbortReason(options.signal);
  return row ?? null;
}

/**
 * Read-only multi-row D1 query with overload retry and abort fencing.
 * Writes stay explicitly fenced via CAS or `executeAtomicBatch` (ADR-6/50).
 */
export async function d1All<T>(
  db: D1Database,
  sql: string,
  binds: readonly unknown[] = [],
  options?: D1ReadOptions,
): Promise<T[]> {
  if (options?.signal?.aborted) throw d1AbortReason(options.signal);
  const result = await runWithOverloadRetry(
    () => {
      const stmt = db.prepare(sql);
      return (binds.length > 0 ? stmt.bind(...binds) : stmt).all<T>();
    },
    options?.maxRetries ?? 3,
    options?.signal,
    options?.retry,
  );
  if (options?.signal?.aborted) throw d1AbortReason(options.signal);
  return result.results ?? [];
}

export async function runWithOverloadRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<T> {
  let attempt = 0;
  let waitedOutWindow = false;
  while (true) {
    if (signal?.aborted) throw d1AbortReason(signal);
    if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) throw new Error(D1_DEADLINE_EXPIRED_MESSAGE);
    try {
      return await fn();
    } catch (err) {
      if (!isRetriableD1OverloadError(err, options) || attempt >= maxRetries) {
        throw err;
      }
      if (signal?.aborted) throw d1AbortReason(signal);
      const waitOutWindow: boolean =
        options?.waitOutResourceWindow === true
        && !waitedOutWindow
        && Math.min(options.deadlineMs ?? Infinity, options.windowWaitLimitMs ?? Infinity) - Date.now()
          >= D1_RESOURCE_WINDOW_MS + 1_000
        && (isD1ResourceWindowError(err) || isD1LongRunningImportError(err));
      const delayMs = waitOutWindow
        ? D1_RESOURCE_WINDOW_MS + Math.round(Math.random() * 1_000)
        : Math.round(150 * 2 ** attempt * (0.5 + Math.random() * 0.5));
      if (options?.deadlineMs != null && Date.now() + delayMs >= options.deadlineMs) throw err;
      waitedOutWindow ||= waitOutWindow;
      options?.onRetryWait?.(delayMs, { attempt: attempt + 1, waitedOutWindow: waitOutWindow, reason: String(err) });
      await sleepWithSignal(delayMs, signal);
      attempt++;
    }
  }
}
