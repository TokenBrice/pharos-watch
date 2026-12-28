import { budgetExhausted, createBudget, type SubrequestBudget } from "../evm-logs";

export interface BlacklistRunBudget {
  subrequestBudget: SubrequestBudget;
  deadlineMs: number;
  minimumConfigWindowMs: number;
  /** Planned stop between pages in a queue-allocated config, before the hard scan deadline. */
  catchUpDeadlineMs?: number;
  /** Latest instant a D1 resource-window wait in this phase may end, so it cannot use up the next phase's time. */
  windowWaitLimitMs?: number;
}

export function createBlacklistRunBudget(options: {
  subrequestLimit: number;
  runtimeBudgetMs: number;
  minimumConfigWindowMs?: number;
}): BlacklistRunBudget {
  return {
    subrequestBudget: createBudget(options.subrequestLimit),
    deadlineMs: Date.now() + options.runtimeBudgetMs,
    minimumConfigWindowMs: options.minimumConfigWindowMs ?? 0,
  };
}

/**
 * Create a phase-scoped subrequest view sharing `parent.count` while enforcing
 * a lower ceiling `limit` so earlier phases cannot starve reserved tail work.
 */
export function createCappedBlacklistSubrequestBudget(
  parent: SubrequestBudget,
  limit: number,
): SubrequestBudget {
  const effectiveLimit = Math.max(0, Math.min(parent.limit, Math.floor(limit)));
  return {
    get count() {
      return parent.count;
    },
    set count(value: number) {
      parent.count = value;
    },
    limit: effectiveLimit,
  };
}

export function blacklistRuntimeBudgetReached(runBudget: Pick<BlacklistRunBudget, "deadlineMs">): boolean {
  return Date.now() >= runBudget.deadlineMs;
}

export function blacklistSubrequestBudgetReached(
  runBudget: Pick<BlacklistRunBudget, "subrequestBudget">,
): boolean {
  return budgetExhausted(runBudget.subrequestBudget);
}

/** Real exhaustion of the run, as opposed to a planned catch-up cap or reserve stop. */
export type BlacklistBudgetStop = "runtime-budget" | "subrequest-budget-exhausted";

export function blacklistBudgetStop(
  runBudget: Pick<BlacklistRunBudget, "deadlineMs" | "subrequestBudget">,
): BlacklistBudgetStop | null {
  if (blacklistRuntimeBudgetReached(runBudget)) return "runtime-budget";
  return blacklistSubrequestBudgetReached(runBudget) ? "subrequest-budget-exhausted" : null;
}

export function blacklistShouldStopBeforeNextConfig(
  runBudget: Pick<BlacklistRunBudget, "deadlineMs" | "minimumConfigWindowMs">,
): boolean {
  return Date.now() + runBudget.minimumConfigWindowMs >= runBudget.deadlineMs;
}

export const RPC_CATCH_UP_BASE_CALLS = 100;
/** A caught-up config reads its head and a few log pages. */
const ESTABLISHED_CONFIG_RESERVE_CALLS = 10;
const ONBOARDING_CONFIG_RESERVE_CALLS = RPC_CATCH_UP_BASE_CALLS + 1;

/** Configs still waiting behind the current one. */
export interface BlacklistConfigQueue {
  established: number;
  onboarding: number;
}

/** Established configs run first and may spend whatever the queue behind them does not need, never
 * less than an equal share when capacity is scarce. Onboarding configs split the rest evenly.
 * Recompute after every attempt so unused requests and paging time flow to the tail. The parent
 * already excludes maintenance. */
export function createBlacklistConfigBudget(
  scan: BlacklistRunBudget,
  queued: BlacklistConfigQueue,
  onboarding: boolean,
): BlacklistRunBudget {
  const remainingConfigs = queued.established + queued.onboarding + 1;
  const { count, limit } = scan.subrequestBudget;
  const remaining = limit - count;
  const share = Math.max(1, Math.floor(remaining / remainingConfigs));
  const queueReserve = queued.established * ESTABLISHED_CONFIG_RESERVE_CALLS
    + queued.onboarding * ONBOARDING_CONFIG_RESERVE_CALLS;
  const allowance = onboarding ? share : Math.max(share, remaining - queueReserve);
  const now = Date.now();
  return {
    ...scan,
    subrequestBudget: createCappedBlacklistSubrequestBudget(scan.subrequestBudget, count + allowance),
    catchUpDeadlineMs: onboarding
      ? now + Math.floor((scan.deadlineMs - scan.minimumConfigWindowMs - now) / remainingConfigs)
      : scan.deadlineMs - CATCH_UP_RUNTIME_RESERVE_MS,
  };
}

/** Subrequests and runtime kept for configs still queued behind one config's extended catch-up. */
const CATCH_UP_SUBREQUEST_RESERVE = 150;
const CATCH_UP_RUNTIME_RESERVE_MS = 240_000;

export function blacklistCatchUpReserveReached(runBudget: BlacklistRunBudget): boolean {
  const { count, limit } = runBudget.subrequestBudget;
  // The queue is already protected by each config's cap. Leave room for a boundary header
  // and block dating instead of subtracting the whole queue reserve from every share.
  if (runBudget.catchUpDeadlineMs != null) return limit - count <= 2 || Date.now() >= runBudget.catchUpDeadlineMs;
  return limit - count <= CATCH_UP_SUBREQUEST_RESERVE || Date.now() + CATCH_UP_RUNTIME_RESERVE_MS >= runBudget.deadlineMs;
}
