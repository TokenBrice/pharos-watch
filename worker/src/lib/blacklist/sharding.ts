import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import type { ContractEventConfig } from "../blacklist-contracts";
import { shouldPreferRpcLogScan } from "./shared";
import { orderBlacklistConfigStatesFairly, type BlacklistConfigState } from "./state";

/** Default shard count: 3 cohorts on the 2-hour `3 *\/2 * * *` trigger preserve 6h full-cycle freshness. */
export const DEFAULT_BLACKLIST_SHARD_COUNT = 3;

export type BlacklistProviderClass = "tron" | "etherscan" | "rpc-log";

export interface BlacklistProviderClassShardSummary {
  total: number;
  selected: number;
  quota: number;
}

export interface BlacklistShardSelection {
  /** Selected configs ordered fairly across cohorts for this run. */
  selectedStates: BlacklistConfigState[];
  /** Number of configs admitted by per-class oldest-first base quotas. */
  baseQuotaCount: number;
  /** Number of overdue/failing configs admitted beyond the base quotas. */
  overdueCatchUpCount: number;
  /** Total active roster count before sharding. */
  totalRosterCount: number;
  /** Effective shard count (>= 1). */
  shardCount: number;
  /** Fast membership lookup for selected config keys. */
  selectedKeys: ReadonlySet<string>;
  /** Per-provider-class roster and selection counts. */
  byProviderClass: Record<BlacklistProviderClass, BlacklistProviderClassShardSummary>;
}

function classifyBlacklistProvider(config: Pick<ContractEventConfig, "chain">): BlacklistProviderClass {
  if (config.chain.type === "tron") return "tron";
  return shouldPreferRpcLogScan(config.chain.chainId) ? "rpc-log" : "etherscan";
}

function isBlacklistConfigOverdue(
  state: Pick<BlacklistConfigState, "lastSucceededAt" | "consecutiveFailures">,
  nowSec: number,
  maxFreshAgeSec = CRON_INTERVALS["sync-blacklist"],
): boolean {
  return (
    state.lastSucceededAt == null ||
    nowSec - state.lastSucceededAt > maxFreshAgeSec ||
    state.consecutiveFailures > 0
  );
}

function compareOldestFirst(a: BlacklistConfigState, b: BlacklistConfigState): number {
  return (
    (a.lastAttemptedAt ?? 0) - (b.lastAttemptedAt ?? 0) ||
    (a.lastSucceededAt ?? 0) - (b.lastSucceededAt ?? 0) ||
    a.configKey.localeCompare(b.configKey)
  );
}

export interface SelectBlacklistShardStatesOptions {
  shardCount?: number;
  nowSec?: number;
  maxFreshAgeSec?: number;
}

/**
 * Stateless oldest-first sharding extending `orderBlacklistConfigStatesFairly`.
 *
 * Unlike positional `idx % shardCount` bucketing, roster additions or removals
 * never reshuffle existing configs: each run takes the oldest
 * `ceil(classCount / shardCount)` configs per provider class (`tron`,
 * `etherscan`, `rpc-log`) plus every overdue or failing config, then merges
 * the selected slice with `orderBlacklistConfigStatesFairly`.
 */
export function selectBlacklistShardStates(
  states: readonly BlacklistConfigState[],
  options: SelectBlacklistShardStatesOptions = {},
): BlacklistShardSelection {
  const rawShardCount = options.shardCount ?? DEFAULT_BLACKLIST_SHARD_COUNT;
  const shardCount = Number.isFinite(rawShardCount) && rawShardCount > 1 ? Math.floor(rawShardCount) : 1;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const maxFreshAgeSec = options.maxFreshAgeSec ?? CRON_INTERVALS["sync-blacklist"];

  const classes: Record<BlacklistProviderClass, BlacklistConfigState[]> = {
    tron: [],
    etherscan: [],
    "rpc-log": [],
  };
  for (const state of states) {
    classes[classifyBlacklistProvider(state.config)].push(state);
  }

  if (shardCount === 1) {
    const ordered = orderBlacklistConfigStatesFairly(states);
    return {
      selectedStates: ordered,
      baseQuotaCount: ordered.length,
      overdueCatchUpCount: 0,
      totalRosterCount: states.length,
      shardCount: 1,
      selectedKeys: new Set(ordered.map((state) => state.configKey)),
      byProviderClass: {
        tron: { total: classes.tron.length, selected: classes.tron.length, quota: classes.tron.length },
        etherscan: { total: classes.etherscan.length, selected: classes.etherscan.length, quota: classes.etherscan.length },
        "rpc-log": { total: classes["rpc-log"].length, selected: classes["rpc-log"].length, quota: classes["rpc-log"].length },
      },
    };
  }

  const selected: BlacklistConfigState[] = [];
  let baseQuotaCount = 0;
  let overdueCatchUpCount = 0;
  const byProviderClass: Record<BlacklistProviderClass, BlacklistProviderClassShardSummary> = {
    tron: { total: 0, selected: 0, quota: 0 },
    etherscan: { total: 0, selected: 0, quota: 0 },
    "rpc-log": { total: 0, selected: 0, quota: 0 },
  };

  for (const providerClass of ["tron", "etherscan", "rpc-log"] as const) {
    const sorted = [...classes[providerClass]].sort(compareOldestFirst);
    const quota = sorted.length === 0 ? 0 : Math.ceil(sorted.length / shardCount);
    const baseSlice = sorted.slice(0, quota);
    const overdueTail = sorted
      .slice(quota)
      .filter((state) => isBlacklistConfigOverdue(state, nowSec, maxFreshAgeSec));
    selected.push(...baseSlice, ...overdueTail);
    baseQuotaCount += baseSlice.length;
    overdueCatchUpCount += overdueTail.length;
    byProviderClass[providerClass] = {
      total: sorted.length,
      selected: baseSlice.length + overdueTail.length,
      quota,
    };
  }

  const ordered = orderBlacklistConfigStatesFairly(selected);
  return {
    selectedStates: ordered,
    baseQuotaCount,
    overdueCatchUpCount,
    totalRosterCount: states.length,
    shardCount,
    selectedKeys: new Set(ordered.map((state) => state.configKey)),
    byProviderClass,
  };
}
