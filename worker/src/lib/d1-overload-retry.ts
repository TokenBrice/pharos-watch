import { abortReason, sleepWithSignal } from "./abort";

/** Only a refusal before execution is safe to retry for a non-idempotent write. */
export function d1RetryDisposition(err: unknown): "rejected" | "ambiguous" | null {
  const msg = String(err);
  if (
    msg.includes("D1 DB storage operation exceeded timeout") ||
    msg.includes("D1_ERROR: internal error; reference") ||
    msg.includes("Network connection lost")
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

export function isRetriableD1OverloadError(err: unknown): boolean {
  return d1RetryDisposition(err) != null;
}

const d1AbortReason = (signal: AbortSignal): unknown => abortReason(signal, () => new Error("aborted"));

/**
 * D1 rejects a database whose resources over a rolling 10 s window are spent.
 * The sub-second backoff below retries inside that same window, so it cannot
 * succeed against this error.
 */
export const D1_RESOURCE_WINDOW_MS = 10_000;

/**
 * Idle time after a heavy D1 statement, as a multiple of its wall time. D1
 * rejects a database that consumes too many resources within a 10 s window, and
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
  deadlineMs?: number;
  onRetryWait?: (delayMs: number, info: { attempt: number; waitedOutWindow: boolean; reason: string }) => void;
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
      if (!isRetriableD1OverloadError(err) || attempt >= maxRetries) {
        throw err;
      }
      if (signal?.aborted) throw d1AbortReason(signal);
      const waitOutWindow: boolean =
        options?.waitOutResourceWindow === true
        && !waitedOutWindow
        && (options.deadlineMs == null || options.deadlineMs - Date.now() >= D1_RESOURCE_WINDOW_MS + 1_000)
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
