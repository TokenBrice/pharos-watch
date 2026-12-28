import { toErrorMessage } from "@shared/lib/error-utils";
import { SCHEDULED_SLOT_PLANS, type ScheduledWorkerRole } from "@shared/lib/scheduled-runner-registry";
import { recordBudgetSurfaceTelemetry, type BudgetSurfaceOutcome } from "../lib/budget-surface-telemetry";
import { claimCacheWindow, getCache } from "../lib/db-cache";
import { dispatchGithubWorkflow } from "../lib/github-workflow-dispatch";
import { logWorkerEvent } from "../lib/structured-log";
import {
  getRuntimeProducerIdentity,
  runRuntimeBudgetOnlyTask,
  type ScheduledRuntimeContext,
} from "../handlers/scheduled/context";

/**
 * Four-hourly `workflow_dispatch` kick for the consolidated cron-liveness and
 * post-deploy first-execution monitor.
 *
 * GitHub starts that monitor's own `schedule` hours late, so both Workers ask
 * for one dispatch per 4-hour UTC window from their fastest owned lane: either
 * role stalling leaves the other to start the monitor that reports the stall.
 * The D1 `cache` claim grants one dispatch per window across both roles; it is
 * taken before the request is sent, so a lost response costs at most that
 * window. A full Cloudflare outage silences both kicks and leaves only GitHub's
 * schedule.
 *
 * Public polls every five minutes and would claim every window before heavy's
 * first poll at :08, so a broken heavy kick would stay hidden until public also
 * stalled. Every fourth window (every 16 hours) is therefore heavy's for its
 * first 20 minutes.
 */

const CRON_LIVENESS_KICK_JOB = "cron-liveness-kick";
const WINDOW_SEC = 4 * 3_600;
const CLAIM_KEY = "cron-liveness:kick-claim:v1";
const HEAVY_FIRST_UNTIL_SEC = 20 * 60;

/** Every fourth 4-hour UTC window (every 16h), before :20. */
function isReservedForHeavy(nowSec: number): boolean {
  return Math.floor(nowSec / WINDOW_SEC) % 4 === 3 && nowSec % WINDOW_SEC < HEAVY_FIRST_UNTIL_SEC;
}

type CronLivenessKickAction = "claimed" | "token-missing" | "dispatched" | "dispatch-failed";

interface CronLivenessKickResult {
  action: CronLivenessKickAction;
  /** Null when another poll already owns this window or it is reserved for heavy: nothing to report. */
  outcome: BudgetSurfaceOutcome | null;
  worker: ScheduledWorkerRole;
  hourStart: number;
  error: string | null;
}

async function runCronLivenessKick({
  db,
  nowSec,
  worker,
  githubToken,
  signal,
}: {
  db: D1Database;
  nowSec: number;
  worker: ScheduledWorkerRole;
  githubToken: string | null | undefined;
  signal?: AbortSignal;
}): Promise<CronLivenessKickResult> {
  const hourStart = nowSec - (nowSec % WINDOW_SEC);
  const base = { worker, hourStart, error: null };
  const claimed = { ...base, action: "claimed", outcome: null } as const;
  if (worker === "public" && isReservedForHeavy(nowSec)) return claimed;
  if (((await getCache(db, CLAIM_KEY, signal))?.updatedAt ?? -1) >= hourStart) return claimed;
  // Unclaimed window only: a token-less role reports itself without consuming
  // the claim, so a configured role can still dispatch this window.
  const token = githubToken?.trim();
  if (!token) {
    return { ...base, action: "token-missing", outcome: "degraded", error: "GITHUB_PAT is not configured" };
  }
  const value = JSON.stringify({ worker, hourStart, claimedAt: nowSec });
  if (!await claimCacheWindow(db, CLAIM_KEY, value, { updatedAt: nowSec, windowStartSec: hourStart, signal })) {
    return claimed;
  }
  // Share the 4-hour claim and one connection.
  const failures: string[] = [];
  for (const workflowFile of ["cron-liveness.yml"]) {
    const dispatch = await dispatchGithubWorkflow({
      token, workflowFile, userAgent: `pharos-worker-cron-liveness-kick/1.0 (${worker})`, signal,
    });
    if (!dispatch.ok) failures.push(`${workflowFile}: ${dispatch.reason}`);
  }
  return failures.length
    ? { ...base, action: "dispatch-failed", outcome: "degraded", error: failures.join("; ") }
    : { ...base, action: "dispatched", outcome: "ok" };
}

/** Budget-only side stage; never throws, so a kick failure cannot fail its slot. */
export async function runCronLivenessKickSurface(runtime: ScheduledRuntimeContext): Promise<CronLivenessKickResult | null> {
  const startedMs = Date.now();
  const worker = SCHEDULED_SLOT_PLANS[runtime.scheduleKey].worker;
  const producer = () => getRuntimeProducerIdentity(runtime, CRON_LIVENESS_KICK_JOB);
  try {
    const result = await runRuntimeBudgetOnlyTask(runtime, CRON_LIVENESS_KICK_JOB, (signal) => runCronLivenessKick({
      db: runtime.db,
      nowSec: Math.floor(startedMs / 1_000),
      worker,
      githubToken: runtime.env.GITHUB_PAT,
      signal,
    }));
    if (result.outcome === null) return result;
    await recordBudgetSurfaceTelemetry(runtime.db, {
      surface: CRON_LIVENESS_KICK_JOB,
      durationMs: Date.now() - startedMs,
      dueCount: 1,
      processedCount: result.action === "dispatched" ? 1 : 0,
      outcome: result.outcome,
      error: result.error,
      metadata: { action: result.action, worker, hourStart: result.hourStart },
      producer: producer(),
    });
    return result;
  } catch (error) {
    logWorkerEvent({ scope: "handler", level: "error", event: "cron_liveness_kick_failed",
      message: "Cron liveness kick failed", job: CRON_LIVENESS_KICK_JOB, metadata: { worker }, error });
    try {
      await recordBudgetSurfaceTelemetry(runtime.db, {
        surface: CRON_LIVENESS_KICK_JOB,
        durationMs: Date.now() - startedMs,
        dueCount: 0,
        processedCount: 0,
        outcome: "error",
        error: toErrorMessage(error),
        metadata: { worker },
        producer: producer(),
      });
    } catch {
      // Telemetry is best-effort; the slot's own outcome must not change.
    }
    return null;
  }
}
