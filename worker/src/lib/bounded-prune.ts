import { throwIfAborted } from "./abort";
import { d1RetryDisposition, runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";

interface BoundedPruneOptions {
  batchLimit: number;
  runLimit: number;
  signal?: AbortSignal;
  retry?: OverloadRetryOptions;
  deleteBatch: (limit: number) => Promise<number | undefined>;
}

/**
 * Shared ceiling for the daily high-growth retention passes. D1 gives every
 * statement a 30-second budget, so a batch stays at 10,000 rows; the per-run
 * ceiling bounds a multi-week lapse to 100,000 rows so the daily job still
 * finishes inside its slot. Call sites with a different cost profile keep
 * passing their own limits.
 */
export const RETENTION_DELETE_BATCH_LIMIT = 10_000;
export const RETENTION_DELETE_RUN_LIMIT = 100_000;
export const RETENTION_SMALL_DELETE_BATCH_LIMIT = 5_000;
export const RETENTION_SMALL_DELETE_RUN_LIMIT = 20_000;

export class UnknownPruneOutcomeError extends Error {
  constructor(cause?: unknown) {
    super("retention-batch-outcome-unknown", { cause });
  }
}

export interface BoundedPruneResult {
  deleted: number;
  truncated: boolean;
}

/**
 * Drain independent statements in rounds. Each statement retains its own
 * remaining budget and stops on its first short batch. The caller owns the
 * transaction boundary: dependent statements must be supplied in later groups.
 */
export async function runBoundedPruneGroup(
  entries: readonly { batchLimit: number; runLimit: number }[],
  deleteBatches: (batches: readonly { index: number; limit: number }[]) => Promise<readonly (number | undefined)[]>,
  signal?: AbortSignal,
  retry?: OverloadRetryOptions,
): Promise<BoundedPruneResult[]> {
  const results = entries.map(({ runLimit }) => ({ deleted: 0, truncated: runLimit <= 0 }));
  let active = entries.map((_, index) => index).filter((index) => entries[index].runLimit > 0);
  while (active.length > 0) {
    throwIfAborted(signal);
    const batches = active.map((index) => ({
      index,
      limit: Math.min(entries[index].batchLimit, entries[index].runLimit - results[index].deleted),
    }));
    // A LIMIT subquery selects fresh rows after a commit. Never replay a
    // possibly applied round or spend the remaining budget on an unknown count.
    const round = await runWithOverloadRetry(async () => {
      try {
        return await deleteBatches(batches);
      } catch (cause) {
        if (d1RetryDisposition(cause) === "ambiguous") throw new UnknownPruneOutcomeError(cause);
        throw cause;
      }
    }, 3, signal, retry);
    if (round.length !== batches.length) throw new Error("Retention batch result count mismatch");
    const next: number[] = [];
    for (let offset = 0; offset < batches.length; offset += 1) {
      const { index, limit } = batches[offset];
      const changed = round[offset];
      if (changed == null || !Number.isSafeInteger(changed) || changed < 0 || changed > limit) {
        throw new UnknownPruneOutcomeError();
      }
      results[index].deleted += changed;
      results[index].truncated = results[index].deleted >= entries[index].runLimit;
      if (changed >= limit && !results[index].truncated) next.push(index);
    }
    active = next;
  }
  throwIfAborted(signal);
  return results;
}

export async function runBoundedPrune({
  batchLimit,
  runLimit,
  signal,
  retry,
  deleteBatch,
}: BoundedPruneOptions): Promise<{ deleted: number; truncated: boolean }> {
  const [result] = await runBoundedPruneGroup(
    [{ batchLimit, runLimit }],
    async ([batch]) => [await deleteBatch(batch.limit)],
    signal,
    retry,
  );
  return result;
}
