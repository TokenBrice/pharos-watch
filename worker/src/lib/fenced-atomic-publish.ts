import { d1RetryDisposition, runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";

/** Only for batches whose SQL fences make replay safe. Verify a lost
 * acknowledgement before replay, including on the last allowed attempt. */
export async function publishFencedAtomicBatch<T>(
  db: D1Database,
  options: OverloadRetryOptions & {
    signal?: AbortSignal;
    buildStatements: () => D1PreparedStatement[];
    committed: (results: D1Result[]) => T | null;
    verifyCommitted: () => Promise<T | null>;
  },
): Promise<T | null> {
  const result = await runWithOverloadRetry(async () => {
    let rows: D1Result[];
    try {
      rows = await db.batch(options.buildStatements());
    } catch (error) {
      if (d1RetryDisposition(error) !== "ambiguous" || options.signal?.aborted) throw error;
      const verified = await options.verifyCommitted();
      if (verified == null) throw error;
      return verified;
    }
    return options.committed(rows);
  }, 3, options.signal, options);
  return result ?? options.verifyCommitted();
}
