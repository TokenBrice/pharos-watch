import { budgetExhausted, createBudget, type SubrequestBudget } from "../evm-logs";

export interface BlacklistRunBudget {
  subrequestBudget: SubrequestBudget;
  deadlineMs: number;
  minimumConfigWindowMs: number;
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

/** Subrequests and runtime kept for configs still queued behind one config's extended catch-up. */
const CATCH_UP_SUBREQUEST_RESERVE = 150;
const CATCH_UP_RUNTIME_RESERVE_MS = 240_000;

export function blacklistCatchUpReserveReached(runBudget: BlacklistRunBudget): boolean {
  const { count, limit } = runBudget.subrequestBudget;
  return limit - count <= CATCH_UP_SUBREQUEST_RESERVE || Date.now() + CATCH_UP_RUNTIME_RESERVE_MS >= runBudget.deadlineMs;
}
