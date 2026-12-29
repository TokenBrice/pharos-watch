import {
  CRON_CONNECTION_BUDGET_ENTRIES,
  CRON_SCHEDULE_DEFINITIONS,
  CRON_SCHEDULES,
  CRON_TRIGGER_SCHEDULES,
  getCronSlotStartedAtForTrigger,
  SCHEDULED_SLOT_PLANS,
  SHARED_SCHEDULED_JOB_IDENTITIES,
  type CronScheduleExpression,
  type CronScheduleKey,
} from "./cron-jobs";
import { isDexLiquidityPublicationSlot } from "./cron-cadences";
import {
  DEFAULT_CRON_TIMEOUT_MS,
  SCHEDULED_SLOT_PLAN_INPUTS,
  type ScheduledSlotPlan,
  type ScheduledSlotPlanInput,
  type ScheduledTaskDuePolicy,
  type ScheduledTaskLeaseOptions,
  type ScheduledWorkerRole,
} from "./scheduled-runner-registry/slot-plans";

export {
  DEFAULT_CRON_TIMEOUT_MS,
  LONG_RUNNING_LEASE_OPTIONS,
  type ScheduledSlotJobChain,
  type ScheduledSlotPlan,
  type ScheduledTaskDuePolicy,
  type ScheduledTaskLeaseOptions,
  type ScheduledWorkerRole,
} from "./scheduled-runner-registry/slot-plans";
export { SCHEDULED_SLOT_PLANS, SHARED_SCHEDULED_JOB_IDENTITIES };

/** Reviewed graph-risk candidates; only same-Worker graphs share an isolate. */
const RESERVE_RECOVERY_GRAPH_SLOT_KEYS = [
  "fourHourlyReserveSync",
  "halfHourlyChartsOffset",
  "v9PublicationOffset",
] as const satisfies readonly CronScheduleKey[];

/** Preserve the literal job chains and placement for Worker bindings without exposing mutable plans. */
export type ScheduledSlotPlanInputs = typeof SCHEDULED_SLOT_PLAN_INPUTS;

type QueueCatchUpScheduleKey = {
  [Key in CronScheduleKey]: (typeof SCHEDULED_SLOT_PLAN_INPUTS)[Key] extends { catchUpQueueOrder: number } ? Key : never;
}[CronScheduleKey];

export function getScheduledQueueCatchUpSlotKeys(): readonly QueueCatchUpScheduleKey[] {
  return (Object.keys(SCHEDULED_SLOT_PLAN_INPUTS) as CronScheduleKey[])
    .filter((key): key is QueueCatchUpScheduleKey => "catchUpQueueOrder" in SCHEDULED_SLOT_PLAN_INPUTS[key])
    .sort((left, right) => (
      SCHEDULED_SLOT_PLAN_INPUTS[left].catchUpQueueOrder - SCHEDULED_SLOT_PLAN_INPUTS[right].catchUpQueueOrder
    ));
}

export function getReserveRecoveryConflictSlotKeys(
  plans: Readonly<Record<CronScheduleKey, Pick<ScheduledSlotPlan, "worker">>> = SCHEDULED_SLOT_PLANS,
): readonly CronScheduleKey[] {
  return RESERVE_RECOVERY_GRAPH_SLOT_KEYS.filter((key) =>
    plans[key].worker === plans.fiveMinuteReserveRecovery.worker);
}

export const RESERVE_RECOVERY_CONFLICT_SLOT_KEYS = getReserveRecoveryConflictSlotKeys();

/**
 * One trigger expression dispatches exactly one slot plan. Two plans claiming
 * the same expression used to collapse silently into whichever one was
 * enumerated first, so half the topology stopped running with no gate failing.
 */
function indexScheduledSlotPlansByTriggerSchedule(
  plans: Readonly<Record<string, ScheduledSlotPlan>>,
): Record<string, ScheduledSlotPlan> {
  const byTriggerSchedule: Record<string, ScheduledSlotPlan> = {};
  for (const plan of Object.values(plans)) {
    for (const triggerSchedule of plan.triggerSchedules) {
      const claimed = byTriggerSchedule[triggerSchedule];
      if (claimed) {
        throw new Error(
          `Duplicate scheduled trigger "${triggerSchedule}" claimed by ${claimed.scheduleKey} and ${plan.scheduleKey}`,
        );
      }
      byTriggerSchedule[triggerSchedule] = plan;
    }
  }
  return byTriggerSchedule;
}

export const SCHEDULED_SLOT_PLANS_BY_SCHEDULE: Readonly<Record<string, ScheduledSlotPlan>> = Object.freeze(
  indexScheduledSlotPlansByTriggerSchedule(SCHEDULED_SLOT_PLANS),
);

// A Monday 00:00 UTC reference: every single-minute physical alias maps back
// to its logical slot from here without crossing a day or week boundary.
const DISPATCH_OFFSET_REFERENCE_SEC = Date.UTC(2026, 0, 5) / 1000;

/**
 * Seconds a lane's physical trigger deliberately fires after its logical slot
 * clock (`slot_started_at`), derived from its trigger aliases and the runtime
 * slot mapping. halfHourlyMeasuredExecution keeps :00/:30 slots but fires at
 * :05/:35, so delivery-lag evidence must subtract this before calling a start
 * late. Lanes whose physical expressions are their logical schedule return 0.
 */
function getScheduledDispatchOffsetSec(scheduleKey: CronScheduleKey): number {
  const triggers = CRON_TRIGGER_SCHEDULES[scheduleKey];
  if (triggers.length === 1 && triggers[0] === CRON_SCHEDULES[scheduleKey]) return 0;
  return Math.max(0, ...triggers.map((expression) => {
    const [minute, hour] = expression.split(" ");
    if (!/^\d+$/.test(minute) || !/^(\*|\d+)$/.test(hour)) {
      throw new Error(`Cannot derive dispatch offset for ${scheduleKey} alias "${expression}"`);
    }
    const firedAtSec = DISPATCH_OFFSET_REFERENCE_SEC + (hour === "*" ? 0 : Number(hour)) * 3600 + Number(minute) * 60;
    return firedAtSec - getCronSlotStartedAtForTrigger(scheduleKey, expression, firedAtSec * 1000);
  }));
}

export const SCHEDULED_SLOT_DISPATCH_OFFSET_SEC: Readonly<Record<CronScheduleKey, number>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(SCHEDULED_SLOT_PLANS) as CronScheduleKey[]).map((key) => [key, getScheduledDispatchOffsetSec(key)]),
  ) as Record<CronScheduleKey, number>,
);

export function listScheduledExpressionsForWorker(role: ScheduledWorkerRole): string[] {
  return Object.values(SCHEDULED_SLOT_PLANS)
    .filter((plan) => plan.worker === role)
    .flatMap((plan) => [...plan.triggerSchedules]);
}

export type ScheduledProducerKind = "scheduled-job" | "budget-only";
export type ScheduledCalendarIdentity = "utc-month";

/**
 * Canonical executable identity for one job/path in a scheduled slot. A job
 * may appear more than once only when each occurrence has a distinct path.
 */
export interface ScheduledTaskDescriptor {
  scheduleKey: CronScheduleKey;
  schedule: CronScheduleExpression;
  job: string;
  producerPath: string;
  producerKind: ScheduledProducerKind;
  statusTracked: boolean;
  maxConnections: number;
  connectionGroup: string;
  chainIndex: number | null;
  taskIndex: number;
  calendarIdentity?: ScheduledCalendarIdentity;
  timeoutMs: number;
  leaseOptions: Readonly<ScheduledTaskLeaseOptions>;
  due: ScheduledTaskDuePolicy;
}

function descriptorKey(scheduleKey: CronScheduleKey, job: string): string {
  return `${scheduleKey}\u0000${job}`;
}

/**
 * Whether an unstarted slot member was due by the clock on this occurrence. Unknown
 * slot/job pairs are treated as due so an unregistered member is never
 * silently excused.
 */
export function isScheduledTaskDueAt(
  scheduleKey: CronScheduleKey,
  job: string,
  slotStartedAtSec: number,
): boolean {
  const due = SCHEDULED_TASK_DESCRIPTOR_BY_KEY.get(descriptorKey(scheduleKey, job))?.due ?? "always";
  switch (due) {
    case "conditional-admission": return false;
    case "dex-publication": return isDexLiquidityPublicationSlot(slotStartedAtSec);
    case "monday": return new Date(slotStartedAtSec * 1_000).getUTCDay() === 1;
    case "always": return true;
  }
}

function buildScheduledTaskDescriptors(): ScheduledTaskDescriptor[] {
  const descriptors: ScheduledTaskDescriptor[] = [];
  const budgets = new Map(CRON_CONNECTION_BUDGET_ENTRIES.map((entry) => [descriptorKey(entry.scheduleKey, entry.job), entry]));
  if (budgets.size !== CRON_CONNECTION_BUDGET_ENTRIES.length) throw new Error("Duplicate scheduled job budget");
  for (const plan of Object.values(SCHEDULED_SLOT_PLANS)) {
    const scheduleDefinition = CRON_SCHEDULE_DEFINITIONS[plan.scheduleKey];
    const calendarIdentity = "calendarIdentity" in scheduleDefinition
      ? { calendarIdentity: scheduleDefinition.calendarIdentity }
      : {};
    const policies = (SCHEDULED_SLOT_PLAN_INPUTS[plan.scheduleKey] as ScheduledSlotPlanInput).taskPolicies ?? {};
    const plannedJobs = new Set(getScheduledSlotPlanBudgetEntries(plan));
    for (const job of Object.keys(policies)) {
      if (!plannedJobs.has(job)) throw new Error(`Scheduled task policy references unplanned job ${plan.scheduleKey}/${job}`);
    }
    const append = (job: string, taskIndex: number, chainIndex: number | null) => {
      const statusTracked = chainIndex != null;
      const key = descriptorKey(plan.scheduleKey, job);
      const definition = budgets.get(key);
      if (definition?.statusTracked !== statusTracked) throw new Error(`Missing cron budget for ${plan.scheduleKey}/${job}`);
      budgets.delete(key);
      const policy = policies[job];
      descriptors.push({
        scheduleKey: plan.scheduleKey,
        schedule: plan.schedule,
        job,
        producerPath: plan.scheduleKey,
        producerKind: statusTracked ? "scheduled-job" : "budget-only",
        statusTracked,
        maxConnections: definition.maxConnections,
        connectionGroup: definition.connectionGroup,
        chainIndex,
        taskIndex,
        ...calendarIdentity,
        timeoutMs: policy?.timeoutMs ?? DEFAULT_CRON_TIMEOUT_MS,
        leaseOptions: policy?.leaseOptions ?? {},
        due: policy?.due ?? "always",
      });
    };
    plan.jobChains.forEach((chain, index) => chain.forEach((job, task) => append(job, task, index)));
    plan.budgetOnlyJobs?.forEach((job, task) => append(job, task, null));
  }
  for (const { scheduleKey, job } of budgets.values()) {
    throw new Error(`Unplanned cron budget for ${scheduleKey}/${job}`);
  }
  return descriptors;
}

export const SCHEDULED_TASK_DESCRIPTORS: readonly ScheduledTaskDescriptor[] = Object.freeze(
  buildScheduledTaskDescriptors(),
);

/** Retry/poll lanes require admission evidence; a slot alone never proves work was due. */
export const CONDITIONALLY_ADMITTED_SCHEDULED_TASKS: readonly { scheduleKey: CronScheduleKey; job: string }[] = SCHEDULED_TASK_DESCRIPTORS
  .filter((descriptor) => descriptor.due === "conditional-admission")
  .map(({ scheduleKey, job }) => ({ scheduleKey, job }));

export function isConditionallyAdmittedScheduledTask(scheduleKey: string | null, job: string): boolean {
  return CONDITIONALLY_ADMITTED_SCHEDULED_TASKS.some((task) => task.scheduleKey === scheduleKey && task.job === job);
}

const SCHEDULED_TASK_DESCRIPTOR_BY_KEY = new Map(
  SCHEDULED_TASK_DESCRIPTORS.map((descriptor) => [
    descriptorKey(descriptor.scheduleKey, descriptor.job),
    descriptor,
  ]),
);

export function getScheduledTaskDescriptor(
  scheduleKey: CronScheduleKey,
  job: string,
): ScheduledTaskDescriptor {
  const descriptor = SCHEDULED_TASK_DESCRIPTOR_BY_KEY.get(descriptorKey(scheduleKey, job));
  if (!descriptor) {
    throw new Error(`Scheduled task ${scheduleKey}/${job} is not in the canonical executable manifest`);
  }
  return descriptor;
}

export function flattenScheduledSlotPlanJobs(plan: ScheduledSlotPlan): string[] {
  return plan.jobChains.flatMap((chain) => chain);
}

/**
 * Jobs that must have completed before each member of a slot may run, derived
 * from the chain each member sits in. Members of different chains have no
 * ordering relationship by construction.
 */
export function getScheduledSlotPlanChainPrerequisites(
  plan: ScheduledSlotPlan,
): Readonly<Record<string, readonly string[]>> {
  const prerequisites: Record<string, readonly string[]> = {};
  for (const chain of plan.jobChains) {
    for (let index = 0; index < chain.length; index += 1) {
      prerequisites[chain[index]!] = chain.slice(0, index);
    }
  }
  return prerequisites;
}

export function getScheduledSlotPlanBudgetEntries(plan: ScheduledSlotPlan): string[] {
  return [
    ...flattenScheduledSlotPlanJobs(plan),
    ...(plan.budgetOnlyJobs ?? []),
  ];
}
