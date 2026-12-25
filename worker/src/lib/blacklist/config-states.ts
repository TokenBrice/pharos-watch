import { CONTRACT_CONFIGS } from "../blacklist-contracts";
import { includeActiveTrackedIds } from "../exclude-frozen";
import { normalizeBlacklistSyncStateKey } from "../blacklist-cache-keys";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { inferBlacklistCursorKind, type BlacklistConfigState } from "./state";

export interface LoadBlacklistConfigStatesOptions {
  maxRetries?: number;
  waitOutResourceWindow?: boolean;
}

export async function loadBlacklistConfigStates(
  db: D1Database,
  signal?: AbortSignal,
  options?: LoadBlacklistConfigStatesOptions,
): Promise<{ configStates: BlacklistConfigState[]; zeroCursorConfigs: string[] }> {
  const eligibleConfigs = includeActiveTrackedIds(CONTRACT_CONFIGS, (c) => c.stablecoinId);

  // Single bulk fetch replaces per-config cursor round trips. Each config's
  // last_block is the max over rows matching either its raw config_key or its
  // normalized form, defaulting to 0.
  const rows = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT
           config_key,
           last_block,
           cursor_value,
           attempt_generation,
           last_attempted_at,
           last_succeeded_at,
           last_skipped_at,
           last_failed_at,
           consecutive_skips,
           consecutive_failures,
           last_outcome
         FROM blacklist_sync_state`,
        )
        .all<{
          config_key: string;
          last_block: number;
          cursor_value: number | null;
          attempt_generation: number | null;
          last_attempted_at: number | null;
          last_succeeded_at: number | null;
          last_skipped_at: number | null;
          last_failed_at: number | null;
          consecutive_skips: number | null;
          consecutive_failures: number | null;
          last_outcome: string | null;
        }>(),
    options?.maxRetries ?? 3,
    signal,
    { waitOutResourceWindow: options?.waitOutResourceWindow ?? true },
  );
  type LoadedStateRow = NonNullable<typeof rows.results>[number];
  const stateByKey = new Map<string, LoadedStateRow>();
  for (const row of rows.results ?? []) {
    stateByKey.set(row.config_key, row);
  }

  const configStates = eligibleConfigs.map((config) => {
    const configKey = config.configKey;
    const keyCandidates = [...new Set([configKey, normalizeBlacklistSyncStateKey(configKey)])];
    const matchingRows = keyCandidates
      .map((key) => stateByKey.get(key))
      .filter((row): row is LoadedStateRow => row != null);
    const cursorValue = Math.max(0, ...matchingRows.flatMap((row) => [row.last_block ?? 0, row.cursor_value ?? 0]));
    const newestState = matchingRows.sort((a, b) => (b.attempt_generation ?? 0) - (a.attempt_generation ?? 0))[0];
    return {
      config,
      configKey,
      cursorKind: inferBlacklistCursorKind(config),
      cursorValue,
      attemptGeneration: newestState?.attempt_generation ?? 0,
      lastAttemptedAt: newestState?.last_attempted_at ?? null,
      lastSucceededAt: newestState?.last_succeeded_at ?? null,
      lastSkippedAt: newestState?.last_skipped_at ?? null,
      lastFailedAt: newestState?.last_failed_at ?? null,
      consecutiveSkips: newestState?.consecutive_skips ?? 0,
      consecutiveFailures: newestState?.consecutive_failures ?? 0,
      lastOutcome: newestState?.last_outcome ?? null,
    } satisfies BlacklistConfigState;
  });

  return {
    configStates,
    zeroCursorConfigs: configStates.filter((state) => state.cursorValue === 0).map((state) => state.configKey),
  };
}
