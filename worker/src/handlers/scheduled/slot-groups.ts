import type { ScheduledChildDeadline, ScheduledRuntimeContext } from "./context";
import {
  flattenScheduledSlotPlanJobs,
  SCHEDULED_SLOT_PLANS,
  type ScheduledSlotPlanInputs,
  type ScheduledWorkerRole,
} from "@shared/lib/scheduled-runner-registry";
import type { CronScheduleKey } from "@shared/lib/cron-jobs";
import {
  runBestEffortScheduledJobWithOutcome,
  type BestEffortScheduledJobOutcome,
} from "./run-best-effort-job";
import {
  buildScheduledSlotSummary,
  summarizeCronResult,
  summarizeSkippedScheduledJob,
  type ScheduledSlotJobSummary,
  type ScheduledSlotSummary,
} from "./slot-summary";
import { logSkippedCronRun } from "./preflight-skip";

export type JobsForSlot<K extends CronScheduleKey> = ScheduledSlotPlanInputs[K]["jobChains"][number][number];
export type SlotsForRole<Role extends ScheduledWorkerRole> = {
  [K in CronScheduleKey]: ScheduledSlotPlanInputs[K]["worker"] extends Role ? K : never;
}[CronScheduleKey];

export type SingleJobBinding = {
  [K in CronScheduleKey]: ScheduledSlotPlanInputs[K]["jobChains"] extends readonly [readonly [string]]
    ? { scheduleKey: K; job: JobsForSlot<K> } : never;
}[CronScheduleKey];

type Admission = { skip: ScheduledSlotJobSummary } | { bounded?: ScheduledChildDeadline } | undefined;
type Admit<Job extends string> = (
  job: Job,
  prior: ReadonlyMap<string, BestEffortScheduledJobOutcome>,
) => Promise<Admission>;

export interface ScheduledSlotTask {
  job: string;
  errorMessage?: string;
  admit?: (prior: ReadonlyMap<string, BestEffortScheduledJobOutcome>) => Promise<Admission>;
  run: Parameters<ScheduledRuntimeContext["runLeasedCron"]>[1];
}

interface ChainOptions {
  stopOnFailure?: boolean;
  stopOnNonNeutralSkip?: boolean;
}

export interface ScheduledSlotTaskChain extends ChainOptions {
  label: string;
  tasks: readonly ScheduledSlotTask[];
}

interface ScheduledSlotPlanBindingOptions<K extends CronScheduleKey> extends ChainOptions {
  implementations: Readonly<Record<JobsForSlot<K>, ScheduledSlotTask["run"]>>;
  admit?: Admit<JobsForSlot<K>>;
  chainLabels?: readonly string[];
}

export function bindScheduledSlotPlan<K extends CronScheduleKey>(
  scheduleKey: K,
  options: ScheduledSlotPlanBindingOptions<NoInfer<K>>,
): ScheduledSlotTaskChain[][] {
  const plan = SCHEDULED_SLOT_PLANS[scheduleKey];
  const { admit } = options;
  const chains = plan.jobChains.map((jobs, chainIndex) => ({
    label: options.chainLabels?.[chainIndex] ?? jobs.join(" → "),
    tasks: jobs.map((name): ScheduledSlotTask => {
      // The runtime projection preserves the input chains but widens their names to string.
      const job = name as JobsForSlot<K>;
      const run = options.implementations[job];
      if (!run) throw new Error(`Missing scheduled implementation for ${scheduleKey}/${job}`);
      return { job, run, admit: admit && ((prior) => admit(job, prior)) };
    }),
    stopOnFailure: options.stopOnFailure,
    stopOnNonNeutralSkip: options.stopOnNonNeutralSkip,
  }));

  return [chains];
}

export function assertSingleJobBinding(runtime: ScheduledRuntimeContext, task: SingleJobBinding): void {
  const plannedJobs = flattenScheduledSlotPlanJobs(SCHEDULED_SLOT_PLANS[runtime.scheduleKey]);
  if (runtime.scheduleKey !== task.scheduleKey || plannedJobs.length !== 1 || plannedJobs[0] !== task.job) {
    throw new Error(
      `Scheduled slot ${runtime.scheduleKey} plans [${plannedJobs.join(", ")}] but runs only ${task.job}`,
    );
  }
}

export async function runSingleScheduledJob(
  runtime: ScheduledRuntimeContext,
  slotLabel: string,
  task: ScheduledSlotTask & SingleJobBinding,
): Promise<ScheduledSlotSummary> {
  assertSingleJobBinding(runtime, task);
  return runScheduledSlotGroups(runtime, slotLabel, [[{ label: slotLabel, tasks: [task] }]]);
}

/**
 * Like `runSingleScheduledJob`, but propagates lease/job rejections directly
 * instead of absorbing them into an error summary so the slot fence records
 * `scheduled-slot-failed` and retains the original error cause.
 */
export async function runSinglePropagatingScheduledJob(
  runtime: ScheduledRuntimeContext,
  task: Pick<ScheduledSlotTask, "run"> & SingleJobBinding,
): Promise<ScheduledSlotSummary> {
  assertSingleJobBinding(runtime, task);
  const result = await runtime.runLeasedCron(task.job, task.run);
  return buildScheduledSlotSummary([summarizeCronResult(task.job, result)]);
}

async function runSerialScheduledJobs(
  runtime: ScheduledRuntimeContext,
  slotLabel: string,
  tasks: readonly ScheduledSlotTask[],
  options: ChainOptions,
): Promise<ScheduledSlotJobSummary[]> {
  const outcomes: ScheduledSlotJobSummary[] = [];
  const prior = tasks.some((task) => task.admit) ? new Map<string, BestEffortScheduledJobOutcome>() : null;
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const admission = prior && task.admit ? await task.admit(prior) : undefined;
    const outcome = admission && "skip" in admission
      ? { job: task.job, result: null, summary: admission.skip }
      : await runBestEffortScheduledJobWithOutcome(runtime, slotLabel, task.job, task.run, {
        errorMessage: task.errorMessage,
        bounded: admission?.bounded,
      });
    prior?.set(task.job, outcome);
    const { summary } = outcome;
    outcomes.push(summary);
    const terminalChainFailure = options.stopOnFailure && summary.outcome === "error";
    const terminalChainSkip =
      options.stopOnNonNeutralSkip
      && summary.outcome === "skipped"
      && summary.neutral !== true;
    if (terminalChainFailure || terminalChainSkip) {
      const skippedTasks = tasks.slice(index + 1);
      const reason = terminalChainFailure
        ? `upstream-failure:${task.job}`
        : `upstream-blocked:${task.job}`;
      for (const skippedTask of skippedTasks) {
        await logSkippedCronRun(runtime, {
          job: skippedTask.job,
          reason,
          message: `${skippedTask.job} did not start because ${task.job} did not complete`,
          metadata: { childDisposition: "not_started" },
        });
      }
      outcomes.push(
        ...skippedTasks.map((skippedTask) =>
          summarizeSkippedScheduledJob(skippedTask.job, reason),
        ),
      );
      break;
    }
  }
  return outcomes;
}

/**
 * Stages run in order; each stage runs its serial chains concurrently.
 */
export async function runScheduledSlotGroups(
  runtime: ScheduledRuntimeContext,
  slotLabel: string,
  stages: readonly (readonly ScheduledSlotTaskChain[])[],
): Promise<ScheduledSlotSummary> {
  const outcomes: ScheduledSlotJobSummary[] = [];
  for (const chains of stages) {
    const chainOutcomes = await Promise.all(
      chains.map((chain) =>
        runSerialScheduledJobs(runtime, slotLabel, chain.tasks, chain),
      ),
    );
    outcomes.push(...chainOutcomes.flat());
  }
  return buildScheduledSlotSummary(outcomes);
}
