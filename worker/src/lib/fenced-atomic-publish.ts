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
  const retry: OverloadRetryOptions = { ...options, allowDocumentedResetErrors: true };
  const result = await runWithOverloadRetry(async () => {
    let rows: D1Result[];
    try {
      rows = await db.batch(options.buildStatements());
    } catch (error) {
      if (d1RetryDisposition(error, retry) !== "ambiguous" || options.signal?.aborted) throw error;
      const verified = await options.verifyCommitted();
      if (verified == null) throw error;
      return verified;
    }
    return options.committed(rows);
  }, 3, options.signal, retry);
  return result ?? options.verifyCommitted();
}

/**
 * CAS verdict that survives a lost acknowledgement. After an ambiguous attempt
 * the primary is read before any replay, so a committed write is never replayed.
 *
 * `landed` must match this attempt's exact post-image: its owner, generation and
 * bound values, never the destination state alone. Bind every value outside
 * `write` so replays are identical. `false` is a definite loss. A negative
 * readback cannot rule out a late commit, so unresolved ambiguity rethrows the
 * original error and no ownership-dependent effect may follow.
 */
export async function runVerifiedCas(
  write: () => Promise<boolean>,
  landed: () => Promise<boolean>,
  signal?: AbortSignal,
  options?: OverloadRetryOptions,
): Promise<boolean> {
  const retry: OverloadRetryOptions = { ...options, allowDocumentedResetErrors: true };
  let ambiguity: { error: unknown } | undefined;
  try {
    const won = await runWithOverloadRetry(async () => {
      if (ambiguity && await landed()) return true;
      try {
        return await write();
      } catch (error) {
        if (d1RetryDisposition(error, retry) === "ambiguous") ambiguity = { error };
        throw error;
      }
    }, 3, signal, retry);
    if (won) return true;
  } catch (error) {
    if (!ambiguity || signal?.aborted) throw error;
  }
  if (!ambiguity) return false;
  if (await landed().catch(() => false)) return true;
  throw ambiguity.error;
}
