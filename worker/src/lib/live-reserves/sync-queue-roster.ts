import {
  WORKER_ACTIVE_STABLECOINS,
  hasWorkerLiveReserves,
  type WorkerLiveReserveStablecoinMeta,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapter-descriptors";
import type { LiveReserveEvidenceClass } from "@shared/types/live-reserves";
import { fnv1aHash } from "../hash";

export const CONFIGURED_COINS = WORKER_ACTIVE_STABLECOINS.filter(hasWorkerLiveReserves);
export type ConfiguredCoin = WorkerLiveReserveStablecoinMeta;
export type LiveReserveConfig = NonNullable<ConfiguredCoin["liveReservesConfig"]>;

const EVIDENCE_CLASS_SYNC_PRIORITY: Record<LiveReserveEvidenceClass, number> = {
  "independent": 0,
  "static-validated": 1,
  "weak-live-probe": 2,
};

/**
 * Builds the base sync queue order so run-budget truncation drops the
 * least valuable work first:
 *
 * 1. Evidence class: `independent` adapters (score-grade collateral evidence)
 *    run before `static-validated`, which run before `weak-live-probe`.
 * 2. Source-invariant grouping: coins sharing a `source-invariant` adapter
 *    (one fetch serves every coin) are made contiguous within their
 *    evidence-class segment, anchored at the group's first occurrence, so the
 *    already-paid shared fetch is reused immediately instead of the queue
 *    tail paying full price after the budget is gone.
 * 3. Otherwise the existing deterministic registry order is preserved.
 */
export function orderConfiguredCoinsForSync(
  configuredCoins: readonly ConfiguredCoin[],
): ConfiguredCoin[] {
  const groupAnchorIndexes = new Map<string, number>();
  const entries = configuredCoins.map((coin, index) => {
    const config = coin.liveReservesConfig!;
    const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS[config.adapter];
    const groupKey = definition.sharedSourceMode === "source-invariant"
      ? `adapter:${config.adapter}`
      : `coin:${coin.id}`;
    if (!groupAnchorIndexes.has(groupKey)) {
      groupAnchorIndexes.set(groupKey, index);
    }
    return {
      coin,
      index,
      priority: EVIDENCE_CLASS_SYNC_PRIORITY[definition.evidenceClass],
      groupKey,
    };
  });

  return entries
    .sort((a, b) => (
      a.priority - b.priority
      || groupAnchorIndexes.get(a.groupKey)! - groupAnchorIndexes.get(b.groupKey)!
      || a.index - b.index
    ))
    .map((entry) => entry.coin);
}

export const SYNC_ORDERED_CONFIGURED_COINS = orderConfiguredCoinsForSync(CONFIGURED_COINS);
export const LIVE_RESERVE_QUEUE_HASH = fnv1aHash(JSON.stringify(
  SYNC_ORDERED_CONFIGURED_COINS.map((coin) => ({
    id: coin.id,
    adapter: coin.liveReservesConfig?.adapter ?? null,
    version: coin.liveReservesConfig?.version ?? null,
    breakerScope: coin.liveReservesConfig?.breakerScope ?? null,
  })),
));

export function selectConfiguredCoinRunQueue(
  configuredCoins: readonly ConfiguredCoin[],
  nextStablecoinId: string | null,
): ConfiguredCoin[] {
  if (!nextStablecoinId) return [...configuredCoins];

  const cursorIndex = configuredCoins.findIndex((coin) => coin.id === nextStablecoinId);
  if (cursorIndex < 0) return [...configuredCoins];

  return configuredCoins.slice(cursorIndex);
}

/** Config refresh repairs proven prior bindings only; new bindings use the regular producer. */
export function selectConfigRecoveryTargets(
  previous: ReadonlyMap<string, string | null>,
  current: ReadonlyMap<string, string>,
  hasRegisteredFetcher: (stablecoinId: string) => boolean,
): { targets: string[]; missingFetcherIds: string[] } {
  const targets: string[] = [];
  const missingFetcherIds: string[] = [];
  for (const [id, fingerprint] of current) {
    const retained = previous.get(id);
    if (retained == null || retained === fingerprint) continue;
    if (!hasRegisteredFetcher(id)) {
      missingFetcherIds.push(id);
      continue;
    }
    targets.push(id);
  }
  return { targets, missingFetcherIds };
}
