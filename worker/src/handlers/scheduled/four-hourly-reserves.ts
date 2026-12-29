import { resolveDdrRepairTaskRunnerConfig } from "../../lib/env";
import { logWorkerEventArgs } from "../../lib/structured-log";
/**
 * Four-hourly reserve-sync trigger (11 * / 4 * * *), two chains:
 *   sync-live-reserves (2) → sync-redemption-backstops (3) → cron-sentinel (1)
 *   sync-kinesis-supply (1)
 *
 * Redemption is a cohort tail, never a consumer of a partially drained head.
 * A producer slice yields to a Queue wakeup (minute cron remains the fallback); even
 * the final slice hands off its consumers to a fresh wall/CPU budget.
 *
 * Reserve and redemption phases are serial; redemption resolves three assets at a time.
 * Recovery serializes Kinesis behind the head to retain its separate 3/6 budget.
 * Connection budget: 4/6 peak (3 + 1) across the declared chains.
 */
import { syncKinesisSupply } from "../../cron/sync-kinesis-supply";
import type { ScheduledRuntimeContext } from "./context";
import { runScheduledSlotGroups, type ScheduledSlotTask, type ScheduledSlotTaskChain } from "./slot-groups";
import {
  buildScheduledSlotSummary,
  mergeScheduledSlotSummaries,
  type ScheduledSlotSummary,
} from "./slot-summary";
import { logSkippedCronRun } from "./preflight-skip";
import {
  beginLiveReserveCheckpoint,
  continueLiveReserveCheckpoint,
  finishLiveReserveCheckpoint,
  loadLiveReserveCheckpoint,
  releaseUnstartedLiveReserveRecoveryClaim,
  setLiveReserveCheckpointChildDisposition,
  type ScheduledRecoveryCheckpoint,
} from "../../lib/reserve-checkpoint";
import type { ScheduledCheckpointIdentity } from "../../lib/scheduled-checkpoint-primitives";
import { createLeaseOwner } from "../../lib/cron-lease-primitives";
import { boundedWindowWait } from "../../lib/d1-overload-retry";
import { getReserveProducerPriority } from "../../lib/reserve-producer-priority";
import { LIVE_RESERVE_CONTINUATION_BUDGETS, LIVE_RESERVE_PRODUCER_BUDGETS, resolveLiveReserveSyncBudgetConfig } from "../../lib/live-reserves/sync-budget-config";

const SLOT_LABEL = "four-hourly reserve sync slot";

function checkpointIdentity(checkpoint: ScheduledRecoveryCheckpoint): ScheduledCheckpointIdentity {
  return {
    scheduleKey: checkpoint.scheduleKey,
    slotStartedAt: checkpoint.slotStartedAt,
    job: checkpoint.job,
    attemptNo: checkpoint.attemptNo,
    executionGeneration: checkpoint.executionGeneration,
    invocationId: checkpoint.invocationId,
  };
}

/** Checkpoint writes may wait out a D1 window only inside the slot deadline and this claim's recovery lease. */
function checkpointWindowWait(runtime: ScheduledRuntimeContext, checkpoint?: ScheduledRecoveryCheckpoint) {
  const leaseUntil = checkpoint?.recoveryLeaseUntil;
  return boundedWindowWait(runtime.deadline.platformDeadlineMs, leaseUntil == null ? null : leaseUntil * 1000 - 5_000);
}

function isReserveQueueExhausted(checkpoint: ScheduledRecoveryCheckpoint): boolean {
  return checkpoint.nextItemKey === null && checkpoint.itemsDone === checkpoint.itemsTotal;
}

function checkpointTask(
  runtime: ScheduledRuntimeContext,
  checkpoint: ScheduledRecoveryCheckpoint,
  task: ScheduledSlotTask,
): ScheduledSlotTask {
  return {
    ...task,
    run: async (signal, reportProgress) => {
      const identity = checkpointIdentity(checkpoint);
      await setLiveReserveCheckpointChildDisposition(runtime.db, identity, task.job, "running",
        undefined, checkpointWindowWait(runtime, checkpoint));
      try {
        const result = await task.run(signal, reportProgress);
        const checkpointAfterTask =
          task.job === "sync-live-reserves" ? await loadLiveReserveCheckpoint(runtime.db, identity) : null;
        if (task.job === "sync-live-reserves" && !checkpointAfterTask) {
          throw new Error("live reserve checkpoint missing after queue execution");
        }
        const childDisposition =
          result?.status === "error" ? "failed"
            : result?.status === "skipped_neutral" || result?.status === "skipped_locked" ? "not_started"
              : checkpointAfterTask != null && !isReserveQueueExhausted(checkpointAfterTask)
                ? checkpointAfterTask.itemsDone > 0 ? "continuation_pending" : "not_started"
                : "completed";
        await setLiveReserveCheckpointChildDisposition(runtime.db, identity, task.job, childDisposition,
          undefined, checkpointWindowWait(runtime, checkpoint));
        return result;
      } catch (error) {
        try {
          await setLiveReserveCheckpointChildDisposition(runtime.db, identity, task.job, "failed",
            undefined, checkpointWindowWait(runtime, checkpoint));
        } catch (checkpointError) {
          logWorkerEventArgs("handler", "warn", `[hourly-live-reserves] Failed to mark ${task.job} checkpoint failed:`, checkpointError);
        }
        throw error;
      }
    },
  };
}

function buildReserveSyncSlotGroups(
  runtime: ScheduledRuntimeContext,
  checkpoint: ScheduledRecoveryCheckpoint,
): ScheduledSlotTaskChain[] {
  const groups: ScheduledSlotTaskChain[] = [
    {
      label: "reserve-adapters",
      stopOnFailure: true,
      stopOnNonNeutralSkip: true,
      tasks: [
        {
          job: "sync-live-reserves",
          errorMessage: "[hourly-live-reserves] Live reserves sync failed:",
          run: async (signal, reportProgress) => {
            // An exhausted recovery checkpoint needs only its consumers, not
            // the complete reserve-adapter graph retained beside their inputs.
            const { syncLiveReserves } = await import("../../cron/sync-live-reserves");
            const slice = resolveLiveReserveSyncBudgetConfig(
              runtime.recoveryCheckpoint ? LIVE_RESERVE_CONTINUATION_BUDGETS : LIVE_RESERVE_PRODUCER_BUDGETS,
            );
            const runBudgetMs = Math.max(1, Math.min(slice.runBudgetMs,
              runtime.deadline.remainingMs() - slice.d1FinalizeTimeoutMs - slice.finalizationMarginMs));
            return syncLiveReserves(
              runtime.db,
              signal,
              {
                etherscanApiKey: runtime.env.ETHERSCAN_API_KEY,
                alchemyApiKey: runtime.env.ALCHEMY_API_KEY,
                trongridApiKey: runtime.env.TRONGRID_API_KEY,
                m0ApiKey: runtime.env.M0_API_KEY,
                chainRpcs: runtime.chainRpcs,
                dwellirNative: runtime.dwellirNative,
                waitUntil: (promise) => runtime.ctx.waitUntil(promise),
              },
              reportProgress,
              { ...slice, runBudgetMs },
              checkpointIdentity(checkpoint),
            );
          },
        },
      ],
    },
    {
      label: "redemption-backstops",
      tasks: [
        {
          job: "sync-redemption-backstops",
          errorMessage: "[hourly-live-reserves] Redemption backstops sync failed:",
          // Static initialization would retain the V9 redemption-policy graph
          // during every reserve adapter attempt, before this consumer is due.
          run: async (signal, reportProgress) => {
            await reportProgress({ stage: "initializing-redemption-backstops" });
            const { syncRedemptionBackstops } = await import("../../cron/sync-redemption-backstops");
            return syncRedemptionBackstops(runtime.db, signal, { chainRpcs: runtime.chainRpcs }, reportProgress);
          },
        },
      ],
    },
    {
      label: "kinesis-supply",
      tasks: [
        {
          job: "sync-kinesis-supply",
          errorMessage: "[hourly-live-reserves] Kinesis supply sync failed:",
          run: (signal) => syncKinesisSupply(runtime.db, signal),
        },
      ],
    },
    {
      label: "reserve-post-sync",
      tasks: [
        {
          job: "cron-sentinel",
          errorMessage: "[hourly-live-reserves] Reserve post-sync watchdog failed:",
          // Keep the multi-mode sentinel graph out of the producer's heap until
          // its generation has finished and this ordered consumer can execute.
          run: async (signal) => {
            const { runCronSentinel } = await import("../../cron/cron-sentinel");
            return runCronSentinel(runtime.db, {
              repairRunnerEnabled: resolveDdrRepairTaskRunnerConfig(runtime.env).enabled,
              mintBurnDisabledIds: runtime.mintBurnDisabledIds,
              mintBurnDisabledSymbols: runtime.mintBurnDisabledSymbols,
              mode: "reserve-post-sync",
              signal,
            });
          },
        },
      ],
    },
  ];
  const shouldRunJobs = new Set<string>();
  for (const group of groups) {
    for (const task of group.tasks) {
      const taskCompleted = checkpoint.childDispositions[task.job] === "completed";
      const durableFrontierCompleted = task.job !== "sync-live-reserves" || isReserveQueueExhausted(checkpoint);
      if (!taskCompleted || !durableFrontierCompleted) shouldRunJobs.add(task.job);
    }
  }
  if (shouldRunJobs.has("sync-live-reserves")) {
    shouldRunJobs.add("sync-redemption-backstops");
    shouldRunJobs.add("cron-sentinel");
  }
  return groups.map((group) => ({
    ...group,
    tasks: group.tasks
      .filter((task) => shouldRunJobs.has(task.job))
      .map((task) => checkpointTask(runtime, checkpoint, task)),
  }));
}


async function recordContinuationTasks(
  runtime: ScheduledRuntimeContext,
  checkpoint: ScheduledCheckpointIdentity,
  tasks: readonly ScheduledSlotTask[],
): Promise<ScheduledSlotSummary> {
  const reason = "reserve-cohort-continuation";
  for (const task of tasks) {
    await setLiveReserveCheckpointChildDisposition(runtime.db, checkpoint, task.job, "not_started",
      undefined, checkpointWindowWait(runtime));
    await logSkippedCronRun(runtime, {
      job: task.job, status: "skipped_neutral", reason,
      message: "Cohort tail waits for a fresh continuation budget after the reserve frontier settles",
      metadata: { childDisposition: "not_started" },
    });
  }
  return buildScheduledSlotSummary(tasks.map((task) => ({
    job: task.job, outcome: "skipped", status: "skipped_neutral", reason, neutral: true,
  })));
}

async function recordPriorityDeferredReserveTasks(
  runtime: ScheduledRuntimeContext,
  jobs: readonly string[],
  reason: string,
  metadata: Record<string, unknown>,
): Promise<ScheduledSlotSummary> {
  for (const job of jobs) await logSkippedCronRun(runtime, {
    job, status: "skipped_neutral", reason, message: "Reserve replay deferred for a protected scheduled slot", metadata,
  });
  return buildScheduledSlotSummary(jobs.map((job) => ({
    job, outcome: "skipped", status: "skipped_neutral", reason, neutral: true,
  })));
}

export async function runFourHourlyReserveSyncSlot(runtime: ScheduledRuntimeContext) {
  if (runtime.recoveryCheckpoint) {
    const checkpoint = runtime.recoveryCheckpoint;
    const releaseClaim = async () => runtime.invocationId === checkpoint.invocationId
      && runtime.invocationId === checkpoint.recoveryOwner
      ? releaseUnstartedLiveReserveRecoveryClaim(runtime.db, checkpoint)
      : { disposition: "not-owned" };
    let priority: Awaited<ReturnType<typeof getReserveProducerPriority>>;
    try {
      priority = await getReserveProducerPriority(
        runtime.db, undefined, checkpointWindowWait(runtime, checkpoint), runtime.slotSignal,
      );
    } catch (error) {
      // Nothing has started, so the next poll may reclaim now instead of after the
      // 15-minute lease. A failed release must not replace the original error.
      try {
        await releaseClaim();
      } catch (releaseError) {
        logWorkerEventArgs("handler", "warn", "[hourly-live-reserves] Failed to release an unstarted recovery claim:", releaseError);
      }
      throw error;
    }
    if (priority) {
      const recoveryClaimRelease = await releaseClaim();
      const jobs = buildReserveSyncSlotGroups(runtime, runtime.recoveryCheckpoint)
        .flatMap((group) => group.tasks.map((task) => task.job));
      return recordPriorityDeferredReserveTasks(runtime, jobs, priority.reason, {
        producerPriority: priority, recoveryClaimRelease,
      });
    }
  }
  const checkpoint =
    runtime.recoveryCheckpoint ??
    (await beginLiveReserveCheckpoint(runtime.db, {
      slotStartedAt: runtime.slotStartedAt,
      invocationId: runtime.invocationId ?? createLeaseOwner("reserve-checkpoint"),
      workerVersion: runtime.workerVersion ?? null,
    }, checkpointWindowWait(runtime)));
  const identity = checkpointIdentity(checkpoint);
  const [reserveAdapterGroup, redemptionGroup, kinesisGroup, postSyncGroup] =
    buildReserveSyncSlotGroups(runtime, checkpoint);
  const syncTask = reserveAdapterGroup?.tasks[0];
  const redemptionTasks = redemptionGroup?.tasks ?? [];
  const kinesisTasks = kinesisGroup?.tasks ?? [];
  const postSyncTasks = postSyncGroup?.tasks ?? [];
  // Kinesis is independent. Consumers run only on an exhausted cohort in a
  // fresh invocation, avoiding repeated redemption behind partial slices.
  const main = syncTask
    ? runScheduledSlotGroups(runtime, SLOT_LABEL, [[{ ...reserveAdapterGroup, tasks: [syncTask] }]])
    : Promise.resolve(buildScheduledSlotSummary([]));
  // The independent five-minute lane declares 3/6, unlike the regular 4/6
  // producer slot. Keep the independent child, but never overlap its fetch.
  if (runtime.recoveryCheckpoint) await main;
  const [mainSummary, kinesisSummary] = await Promise.all([
    main,
    kinesisTasks.length > 0 && kinesisGroup
      ? runScheduledSlotGroups(runtime, SLOT_LABEL, [[kinesisGroup]])
      : buildScheduledSlotSummary([]),
  ]);
  const checkpointAfterMain = await loadLiveReserveCheckpoint(runtime.db, identity);
  if (!checkpointAfterMain) {
    throw new Error("live reserve checkpoint missing after queue stage");
  }
  const mainFailedAfterQueueExhaustion = mainSummary.jobsErrored > 0 && isReserveQueueExhausted(checkpointAfterMain);
  const summaries: ScheduledSlotSummary[] = [mainSummary, kinesisSummary];
  const admissionSkip = [...mainSummary.jobs, ...kinesisSummary.jobs].find((job) =>
    job.reason === "producer-slot-priority" || job.reason === "same-role-slot-co-tenancy");
  if (runtime.recoveryCheckpoint && admissionSkip) {
    summaries.push(await recordPriorityDeferredReserveTasks(runtime,
      [...redemptionTasks, ...postSyncTasks].map((task) => task.job), admissionSkip.reason!, {}));
    return mergeScheduledSlotSummaries(summaries);
  }
  const reserveStageCompleted =
    isReserveQueueExhausted(checkpointAfterMain)
    && mainSummary.jobsErrored === 0
    && mainSummary.jobsSkipped === 0;
  if (!reserveStageCompleted || syncTask) {
    summaries.push(await recordContinuationTasks(runtime, identity, [...redemptionTasks, ...postSyncTasks]));
    let handoff: "ready" | "superseded" | undefined;
    if (mainSummary.jobsErrored === 0 && mainSummary.jobsSkipped === 0) {
      handoff = await continueLiveReserveCheckpoint(runtime.db, identity, null, checkpointWindowWait(runtime, checkpoint));
    } else if (mainFailedAfterQueueExhaustion) {
      const reason = mainSummary.jobs.find((job) => job.job === identity.job)?.reason;
      // One cron-only retry. The producer resumes at the exhausted frontier,
      // carrying its persisted cohort grade without fetching adapters again.
      if ((reason?.startsWith("reserve-seal-overload:") || reason?.startsWith("reserve-seal-deadline:")) && checkpointAfterMain.error == null) {
        await continueLiveReserveCheckpoint(runtime.db, identity, reason, checkpointWindowWait(runtime, checkpoint));
      } else {
        await finishLiveReserveCheckpoint(runtime.db, identity, {
          state: "failed", error: reason?.startsWith("reserve-seal") ? reason
            : "live reserve queue exhausted without a successful result",
        }, checkpointWindowWait(runtime, checkpoint));
      }
    }
    const summary = mergeScheduledSlotSummaries(summaries);
    // Only successful, durably ready producer handoffs may chain immediately.
    // Failed tails below remain cron-recoverable, never a hot Queue retry loop.
    // A superseded handoff already has a successor, so a second wakeup would duplicate it.
    if (mainSummary.jobsErrored === 0 && mainSummary.jobsSkipped === 0 && summary.jobsErrored === 0
      && handoff !== "superseded") {
      summary.reserveContinuation = {
        version: 1, scheduleKey: "fourHourlyReserveSync", slotStartedAt: checkpoint.slotStartedAt,
        attemptNo: checkpoint.attemptNo, executionGeneration: checkpoint.executionGeneration,
        queueHash: checkpoint.queueHash, nextItemKey: checkpointAfterMain.nextItemKey,
        itemsDone: checkpointAfterMain.itemsDone,
        phase: isReserveQueueExhausted(checkpointAfterMain) ? "tail" : "reserve",
        sourceInvocationId: checkpoint.invocationId,
      };
    }
    return summary;
  }
  if (redemptionTasks.length > 0 && redemptionGroup) {
    summaries.push(await runScheduledSlotGroups(runtime, SLOT_LABEL, [[redemptionGroup]]));
    const admissionSkip = summaries[summaries.length - 1]?.jobs.find((job) =>
      job.reason === "producer-slot-priority" || job.reason === "same-role-slot-co-tenancy");
    if (admissionSkip) {
      summaries.push(await recordPriorityDeferredReserveTasks(runtime,
        postSyncTasks.map((task) => task.job), admissionSkip.reason!, {}));
      return mergeScheduledSlotSummaries(summaries);
    }
  }
  if (postSyncTasks.length > 0 && postSyncGroup) {
    summaries.push(await runScheduledSlotGroups(runtime, SLOT_LABEL, [[postSyncGroup]]));
  }
  const summary = mergeScheduledSlotSummaries(summaries);
  const checkpointAfterChildren = await loadLiveReserveCheckpoint(runtime.db, identity);
  if (!checkpointAfterChildren) {
    throw new Error("live reserve checkpoint missing before slot finalization");
  }
  if (
    summary.jobsErrored === 0 &&
    summary.jobsSkipped === 0 &&
    isReserveQueueExhausted(checkpointAfterChildren)
  ) {
    await finishLiveReserveCheckpoint(runtime.db, identity, {
      state: "completed",
      error: null,
    }, checkpointWindowWait(runtime, checkpoint));
    // Only a completed cohort has no child D1 work left: an errored child may
    // be an abandoned one whose publication is still in flight.
    summary.reserveTailSettled = true;
  } else if (isReserveQueueExhausted(checkpointAfterChildren)) {
    // A settled failed consumer is still a real error, but retries need not
    // wait for a synthetic abandonment or the expired 15-minute claim.
    await continueLiveReserveCheckpoint(runtime.db, identity, null, checkpointWindowWait(runtime, checkpoint));
  }
  return summary;
}
