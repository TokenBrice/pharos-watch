import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import type { ContractEventConfig } from "../blacklist-contracts";
import { shouldPreferRpcLogScan } from "./shared";
import {
  isBlacklistConfigOnboarding,
  orderBlacklistConfigStatesFairly,
  type BlacklistConfigState,
} from "./state";

/** Default shard count: 3 cohorts on the 2-hour `3 *\/2 * * *` trigger preserve 6h full-cycle freshness. */
export const DEFAULT_BLACKLIST_SHARD_COUNT = 3;
/** Bounded never-synced onboarding slots per sharded run so catch-up cannot starve established configs. */
const DEFAULT_MAX_ONBOARDING_CONFIGS_PER_RUN = 6;

export type BlacklistProviderClass = "tron" | "etherscan" | "rpc-log";

export interface BlacklistProviderClassShardSummary {
  total: number;
  selected: number;
  quota: number;
}

export interface BlacklistShardSelection {
  /** Selected configs ordered fairly across cohorts (established before onboarding) for this run. */
  selectedStates: BlacklistConfigState[];
  /** Number of established configs admitted by per-class oldest-first base quotas. */
  baseQuotaCount: number;
  /** Number of overdue/failing established configs admitted beyond the base quotas. */
  overdueCatchUpCount: number;
  /** Number of never-synced onboarding configs admitted for catch-up in this run. */
  onboardingSelectedCount: number;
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
  maxOnboardingPerRun?: number;
}

/**
 * Stateless oldest-first sharding extending `orderBlacklistConfigStatesFairly`.
 *
 * Established configs (with a prior proven success) receive their full
 * per-provider-class `ceil(classCount / shardCount)` quota plus overdue
 * catch-up first. Never-synced onboarding configs rotate oldest-attempted-first
 * under a bounded per-run cap (`maxOnboardingPerRun`) and run strictly after
 * established configs so roster expansion never degrades live freshness.
 */
export function selectBlacklistShardStates(
  states: readonly BlacklistConfigState[],
  options: SelectBlacklistShardStatesOptions = {},
): BlacklistShardSelection {
  const rawShardCount = options.shardCount ?? DEFAULT_BLACKLIST_SHARD_COUNT;
  const shardCount = Number.isFinite(rawShardCount) && rawShardCount > 1 ? Math.floor(rawShardCount) : 1;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const maxFreshAgeSec = options.maxFreshAgeSec ?? CRON_INTERVALS["sync-blacklist"];
  const rawMaxOnboarding = options.maxOnboardingPerRun ?? DEFAULT_MAX_ONBOARDING_CONFIGS_PER_RUN;
  const maxOnboardingPerRun = Number.isFinite(rawMaxOnboarding) ? Math.max(0, Math.floor(rawMaxOnboarding)) : 0;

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
    const onboardingSelectedCount = ordered.filter(isBlacklistConfigOnboarding).length;
    return {
      selectedStates: ordered,
      baseQuotaCount: ordered.length - onboardingSelectedCount,
      overdueCatchUpCount: 0,
      onboardingSelectedCount,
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

  const selectedEstablished: BlacklistConfigState[] = [];
  const onboardingPool: BlacklistConfigState[] = [];
  let baseQuotaCount = 0;
  let overdueCatchUpCount = 0;
  const byProviderClass: Record<BlacklistProviderClass, BlacklistProviderClassShardSummary> = {
    tron: { total: 0, selected: 0, quota: 0 },
    etherscan: { total: 0, selected: 0, quota: 0 },
    "rpc-log": { total: 0, selected: 0, quota: 0 },
  };

  for (const providerClass of ["tron", "etherscan", "rpc-log"] as const) {
    const classStates = classes[providerClass];
    const established = classStates.filter((state) => !isBlacklistConfigOnboarding(state)).sort(compareOldestFirst);
    const onboarding = classStates.filter(isBlacklistConfigOnboarding);
    onboardingPool.push(...onboarding);
    const quota = established.length === 0 ? 0 : Math.ceil(established.length / shardCount);
    const baseSlice = established.slice(0, quota);
    const overdueTail = established
      .slice(quota)
      .filter((state) => isBlacklistConfigOverdue(state, nowSec, maxFreshAgeSec));
    selectedEstablished.push(...baseSlice, ...overdueTail);
    baseQuotaCount += baseSlice.length;
    overdueCatchUpCount += overdueTail.length;
    byProviderClass[providerClass] = {
      total: classStates.length,
      selected: baseSlice.length + overdueTail.length,
      quota,
    };
  }

  const selectedOnboarding = orderBlacklistConfigStatesFairly(onboardingPool).slice(0, maxOnboardingPerRun);
  for (const state of selectedOnboarding) {
    byProviderClass[classifyBlacklistProvider(state.config)].selected++;
  }

  const ordered = orderBlacklistConfigStatesFairly([...selectedEstablished, ...selectedOnboarding]);
  return {
    selectedStates: ordered,
    baseQuotaCount,
    overdueCatchUpCount,
    onboardingSelectedCount: selectedOnboarding.length,
    totalRosterCount: states.length,
    shardCount,
    selectedKeys: new Set(ordered.map((state) => state.configKey)),
    byProviderClass,
  };
}
