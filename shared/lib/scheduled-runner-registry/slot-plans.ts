import type { CronScheduleExpression, CronScheduleKey } from "../cron-jobs";
import { PUBLIC_DATASET_CRON_TIMEOUT_MS } from "../public-dataset-snapshot-budget";

/**
 * Hard application timeout for the Telegram dispatch job.
 *
 * The send loop stops admitting batches at four minutes. Keep a short
 * finalization window after that boundary, but fail before the next five-minute
 * invocation so an unabortable D1 operation cannot renew a lease across
 * several dispatch slots.
 */
const TELEGRAM_DISPATCH_TIMEOUT_MS = 4 * 60_000 + 30_000;

export const DEFAULT_CRON_TIMEOUT_MS = 5 * 60_000;
export type ScheduledTaskDuePolicy = "always" | "conditional-admission" | "dex-publication" | "monday";

export interface ScheduledTaskLeaseOptions {
  heartbeatSec?: number;
  maxRenewFailures?: number;
}

interface ScheduledTaskPolicy {
  timeoutMs?: number;
  leaseOptions?: Readonly<ScheduledTaskLeaseOptions>;
  due?: ScheduledTaskDuePolicy;
}

// Tighter renewal detects lease loss within long-running jobs' own timeout.
// Unspecified options retain runCronWithLease's TTL-derived defaults.
export const LONG_RUNNING_LEASE_OPTIONS = { heartbeatSec: 30, maxRenewFailures: 3 } as const;
const SENTINEL_TASK_POLICY = { timeoutMs: 13 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } as const;
// Eight minutes of RPC work leaves one minute to publish a complete generation.
const MEASURED_EXECUTION_TASK_POLICY = {
  timeoutMs: 9 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS,
} as const;
const YIELD_SUPPLEMENTAL_TASK_POLICY = {
  timeoutMs: 12 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS,
} as const;
const PUBLIC_DATASET_TASK_POLICY = {
  timeoutMs: PUBLIC_DATASET_CRON_TIMEOUT_MS, leaseOptions: LONG_RUNNING_LEASE_OPTIONS,
} as const;
// The 12-minute Anthropic cap leaves two minutes for persistence and delivery,
// still below the platform's 15-minute scheduled-event ceiling.
const DIGEST_TASK_POLICY = {
  timeoutMs: 14 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS,
} as const;

export type ScheduledWorkerRole = "public" | "heavy";

export type ScheduledSlotJobChain = readonly string[];

export interface ScheduledSlotPlanInput {
  worker: ScheduledWorkerRole;
  /** Explicit opt-in and processing order on the public one-shot catch-up Queue. */
  catchUpQueueOrder?: number;
  jobChains: readonly ScheduledSlotJobChain[];
  budgetOnlyJobs?: readonly string[];
  taskPolicies?: Readonly<Record<string, ScheduledTaskPolicy>>;
}

export interface ScheduledSlotPlan extends Omit<ScheduledSlotPlanInput, "taskPolicies" | "catchUpQueueOrder"> {
  scheduleKey: CronScheduleKey;
  schedule: CronScheduleExpression;
  triggerSchedules: readonly string[];
}

export const SCHEDULED_SLOT_PLAN_INPUTS = {
  quarterHourly: {
    worker: "public",
    catchUpQueueOrder: 0,
    jobChains: [[
      "sync-fx-rates",
      "sync-stablecoins",
      "sync-yield-supplemental",
      "snapshot-supply",
      "snapshot-chain-supply",
      "snapshot-psi",
      "snapshot-public-dataset",
    ]],
    taskPolicies: {
      "sync-stablecoins": { timeoutMs: 8 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS },
      "sync-yield-supplemental": { ...YIELD_SUPPLEMENTAL_TASK_POLICY, due: "conditional-admission" },
      "snapshot-psi": { due: "conditional-admission" },
      "snapshot-public-dataset": { ...PUBLIC_DATASET_TASK_POLICY, due: "conditional-admission" },
    },
  },
  v9SupplyAttributionOffset: {
    worker: "heavy",
    jobChains: [["sync-v9-supply-attribution"]],
    budgetOnlyJobs: ["cron-liveness-kick"],
    taskPolicies: { "sync-v9-supply-attribution": { leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  depegResolverOffset: {
    worker: "public",
    jobChains: [["compute-depeg-resolver"]],
  },
  v9PublicationOffset: {
    worker: "heavy",
    jobChains: [["compute-safety-score-v9"]],
  },
  statusSelfCheckOffset: {
    worker: "public",
    // One serial chain: running the observers beside the self-check collided in
    // D1 and tripped its 10-second resource window. The self-check goes last
    // because a platform kill inside it ends the invocation, and stopOnFailure:
    // false cannot start observers queued behind it. The budget-only
    // collection follows the slot groups.
    jobChains: [[
      "data-invariant-canary",
      "cron-sentinel",
      "status-self-check",
    ]],
    budgetOnlyJobs: ["price-corroboration"],
    taskPolicies: { "cron-sentinel": SENTINEL_TASK_POLICY },
  },
  sixHourlyBlacklist: {
    worker: "public",
    jobChains: [["sync-blacklist"]],
    taskPolicies: { "sync-blacklist": { timeoutMs: 12 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  halfHourlyMintBurnCritical: {
    worker: "public",
    catchUpQueueOrder: 1,
    jobChains: [["sync-mint-burn"]],
    taskPolicies: { "sync-mint-burn": { timeoutMs: 10 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  twoHourlyDexDiscovery: {
    worker: "public",
    catchUpQueueOrder: 4,
    jobChains: [["sync-dex-discovery"]],
    taskPolicies: { "sync-dex-discovery": { timeoutMs: 13 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  halfHourlyMintBurnExtended: {
    worker: "public",
    jobChains: [["sync-mint-burn-extended"]],
    taskPolicies: { "sync-mint-burn-extended": { timeoutMs: 10 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  halfHourlyMeasuredExecution: {
    worker: "public",
    jobChains: [["sync-cl-exit-depth"]],
    taskPolicies: { "sync-cl-exit-depth": MEASURED_EXECUTION_TASK_POLICY },
  },
  halfHourlyMeasuredExecutionSupplemental: {
    worker: "public",
    jobChains: [["sync-cl-exit-depth"]],
    taskPolicies: { "sync-cl-exit-depth": MEASURED_EXECUTION_TASK_POLICY },
  },
  halfHourlyOffset: {
    worker: "public",
    jobChains: [["sync-dex-liquidity-stage"]],
    taskPolicies: { "sync-dex-liquidity-stage": { timeoutMs: 13 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  halfHourlyChartsOffset: {
    worker: "heavy",
    jobChains: [[
      "sync-dex-liquidity",
      "cron-sentinel",
      "prepare-safety-score-v9-input",
      "sync-stablecoin-charts",
    ]],
    taskPolicies: {
      "sync-dex-liquidity": { timeoutMs: 13 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS },
      "cron-sentinel": { ...SENTINEL_TASK_POLICY, due: "dex-publication" },
      "prepare-safety-score-v9-input": { due: "dex-publication" },
    },
  },
  dewsPsiOffset: {
    worker: "public",
    catchUpQueueOrder: 2,
    jobChains: [["compute-dews", "stability-index", "project-tape"]],
  },
  fourHourlyReserveSync: {
    worker: "public",
    // Two chains, not one queue. sync-live-reserves is the slot's measured
    // head (p95 458s), and both consumers of the generation it writes stay
    // ordered behind it: the backstop computation and the reserve watchdog.
    // `cron-sentinel` publishes a reserve-drift envelope stamped with the
    // current time, so running it beside the head let it observe and re-publish
    // the previous generation before this slot's rows landed. Kinesis supply
    // reads no reserve output and keeps running beside the head. A head the
    // slot fence abandons delays the watchdog instead of losing it: the
    // five-minute reserve-recovery lane replays the abandoned checkpoint in
    // chain order (chain prerequisites are derived from this plan).
    jobChains: [
      // Consumers require the current cohort's exhaustion and a fresh invocation.
      ["sync-live-reserves", "sync-redemption-backstops", "cron-sentinel"],
      ["sync-kinesis-supply"],
    ],
    taskPolicies: {
      "sync-live-reserves": { timeoutMs: 12 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS },
      "cron-sentinel": SENTINEL_TASK_POLICY,
    },
  },
  hourlyYieldSync: {
    worker: "public",
    catchUpQueueOrder: 3,
    // Serially ordered on purpose: the opportunistic supplemental catch-up and
    // the benchmark-registry retry both publish evidence that sync-yield-data
    // reads in the same slot, so they must land first.
    jobChains: [
      ["sync-yield-supplemental", "fetch-tbill-rate", "sync-yield-data"],
    ],
    taskPolicies: {
      "sync-yield-supplemental": { ...YIELD_SUPPLEMENTAL_TASK_POLICY, due: "conditional-admission" },
      "fetch-tbill-rate": { due: "conditional-admission" },
      "sync-yield-data": { timeoutMs: 10 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS },
    },
  },
  fourHourlyYieldSupplemental: {
    worker: "public",
    jobChains: [["sync-yield-supplemental"]],
    taskPolicies: { "sync-yield-supplemental": YIELD_SUPPLEMENTAL_TASK_POLICY },
  },
  fiveMinuteTelegramAlerts: {
    worker: "public",
    jobChains: [[
      "dispatch-telegram-alerts",
      "telegram-degradation-watchdog",
      "telegram-pulse-snapshot",
    ]],
    budgetOnlyJobs: ["telegram-registration-reconciliation"],
    // Batch admission stops at four minutes; reserve 30 seconds for finalization
    // and terminate before the next five-minute dispatch can lose its lease.
    taskPolicies: {
      "dispatch-telegram-alerts": { timeoutMs: TELEGRAM_DISPATCH_TIMEOUT_MS, leaseOptions: LONG_RUNNING_LEASE_OPTIONS },
    },
  },
  fiveMinuteReserveRecovery: {
    worker: "public",
    jobChains: [["reserve-recovery"]],
    taskPolicies: { "reserve-recovery": { timeoutMs: 13 * 60_000, leaseOptions: LONG_RUNNING_LEASE_OPTIONS } },
  },
  digestTriggerPoll: {
    worker: "public",
    jobChains: [["daily-digest", "weekly-recap"]],
    budgetOnlyJobs: ["telegram-digest-outbox-drain", "safety-map-producer-kick", "cron-liveness-kick", "digest-trigger-poll"],
    taskPolicies: {
      "daily-digest": { ...DIGEST_TASK_POLICY, due: "conditional-admission" },
      "weekly-recap": { ...DIGEST_TASK_POLICY, due: "conditional-admission" },
    },
  },
  daily0300Utc: {
    worker: "public",
    // Retention must finish before an observer can exhaust the invocation.
    // It preserves the sentinel's seven-day history and active repair debt;
    // mint/burn growth reads tables owned by the producer's separate retention.
    jobChains: [[
      "prune-status-probe-runs",
      "prune-cron-history",
      "prune-detail-cache",
      "telegram-inactive-cleanup",
      "telegram-retention-cleanup",
      "cron-sentinel",
    ]],
    taskPolicies: { "cron-sentinel": SENTINEL_TASK_POLICY },
  },
  daily0800Utc: {
    worker: "public",
    jobChains: [
      ["snapshot-supply"],
      ["snapshot-safety-grade-history", "snapshot-psi", "snapshot-public-dataset"],
      ["fetch-tbill-rate", "sync-usds-status"],
    ],
    taskPolicies: { "snapshot-public-dataset": PUBLIC_DATASET_TASK_POLICY },
  },
  daily0805Utc: {
    worker: "public",
    jobChains: [
      ["daily-digest"],
    ],
    taskPolicies: { "daily-digest": DIGEST_TASK_POLICY },
  },
  daily0810Utc: {
    worker: "public",
    jobChains: [["weekly-recap"], ["sync-cl-exit-depth"]],
    taskPolicies: {
      "weekly-recap": { ...DIGEST_TASK_POLICY, due: "monday" },
      "sync-cl-exit-depth": MEASURED_EXECUTION_TASK_POLICY,
    },
  },
  monthlyYieldAudit: {
    worker: "public",
    jobChains: [["yield-coverage-audit"]],
  },
} as const satisfies Record<CronScheduleKey, ScheduledSlotPlanInput>;

// Bind the logical and physical clocks once, before job metadata and task
// descriptors consume the same plans. This layer has no runtime dependency on either.
export function buildScheduledSlotPlans(
  schedules: Readonly<Record<CronScheduleKey, CronScheduleExpression>>,
  triggers: Readonly<Record<CronScheduleKey, readonly string[]>>,
): Readonly<Record<CronScheduleKey, ScheduledSlotPlan>> {
  const plans = {} as Record<CronScheduleKey, ScheduledSlotPlan>;
  for (const scheduleKey of Object.keys(SCHEDULED_SLOT_PLAN_INPUTS) as CronScheduleKey[]) {
    const input: ScheduledSlotPlanInput = SCHEDULED_SLOT_PLAN_INPUTS[scheduleKey];
    plans[scheduleKey] = {
      worker: input.worker,
      scheduleKey,
      schedule: schedules[scheduleKey],
      triggerSchedules: triggers[scheduleKey],
      jobChains: input.jobChains,
      budgetOnlyJobs: input.budgetOnlyJobs ?? [],
    };
  }
  return Object.freeze(plans);
}
