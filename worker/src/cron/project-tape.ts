/**
 * project-tape: read each v1 source since its per-class watermark and project
 * new rows into `tape_events`. Source identities are unique on
 * `(source_table, source_row_id, transition)`, even on reclassification.
 *
 * `TAPE_PROJECTOR_JOBS` in `worker/src/lib/tape-projectors/registry.ts` is the
 * ordered class authority; do not copy its roster into this header. Classes are
 * three shapes: explicit transition tables (depeg_events, blacklist_events,
 * safety_grade_history, mint_burn_events), snapshot tables diffed in JS against
 * the last sample at or before the watermark (stability_index_samples,
 * stress_signals, yield_history and yield_source_decisions), and
 * first-observation static catalogs (methodology `*-version` changelogs,
 * cemetery entries, frozen stablecoins).
 *
 * Runs on the `26,56 * * * *` DEWS/PSI lane. Projection is D1-only;
 * the placed-fetch canary driver separately reserves one service-binding call.
 */
import type { PlacedProjectTapeResult } from "@shared/types/placed-executor";
import { recordCronFailure, type CronProgressReporter } from "../lib/cron-logger";
import { TAPE_PROJECTOR_JOBS, type ProjectTapeJob } from "../lib/tape-projectors/registry";
import { D1_RESOURCE_WINDOW_MS, d1RetryDisposition, isD1ResourceWindowError } from "../lib/d1-overload-retry";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "../lib/abort";
import { getCache, setCache } from "../lib/db-cache";
import { createD1CostTracker } from "../lib/d1-cost";

// Only guarded upserts and first-observation catalogs are replay-safe after
// partial success. Score, PSI, DEWS and yield can INSERT OR REPLACE a committed
// event before the watermark lands, changing its ingestion id and created_at.
const REPLAY_SAFE_CLASSES = new Set([
  "depeg.opened", "depeg.resolved", "depeg.peak_worsened",
  "freeze.blocked", "freeze.unblocked", "freeze.destroyed", "mint_burn.large_flow",
  "methodology.bumped", "cemetery.entry.added", "lifecycle.tracked.frozen",
]);

const FULL_SWEEP_KEY = "tape:last-full-reconcile-at";

async function readLastFullSweep(db: D1Database, signal?: AbortSignal): Promise<number | null> {
  try {
    const last = Number((await getCache(db, FULL_SWEEP_KEY, signal))?.value);
    return Number.isSafeInteger(last) && last > 0 ? last : null;
  } catch (error) {
    rethrowIfAborted(error, signal);
    return null;
  }
}

export async function projectTape(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
): Promise<PlacedProjectTapeResult> {
  const d1Cost = createD1CostTracker(db, ["outer-cron-lifecycle-excluded"]);
  db = d1Cost.db;
  const perClass: Record<string, number> = {};
  const classFailures: Record<string, { name: string; message: string }> = {};
  let total = 0;
  let advancedAny = false;
  const startedMs = Date.now();
  const startedAt = Math.floor(startedMs / 1000);
  const lastSweep = await readLastFullSweep(db, signal);
  const fullSweep = lastSweep == null || lastSweep > startedAt || startedAt - lastSweep >= 86_400;
  const reconciliationWindow = fullSweep ? "90d" : "7d";
  const publishProgress = async (
    stage: string,
    className: string | null,
    index: number,
    projected?: number,
  ): Promise<void> => {
    if (!reportProgress) return;
    await reportProgress({
      stage,
      itemsDone: index,
      itemsTotal: TAPE_PROJECTOR_JOBS.length,
      message: className ? `Projecting tape ${className}` : "Projecting tape",
      metadata: {
        currentClass: className,
        projected,
        totalProjected: total,
        elapsedMs: Date.now() - startedMs,
      },
    });
  };

  let remainingWindowWaits = 2;
  const runProjector = async (job: ProjectTapeJob) => {
    throwIfAborted(signal);
    try {
      return await job.run(db, { fullSweep });
    } catch (err) {
      rethrowIfAborted(err, signal);
      if (remainingWindowWaits === 0 || !REPLAY_SAFE_CLASSES.has(job.name)
        || !isD1ResourceWindowError(err) || d1RetryDisposition(err) !== "rejected") throw err;
      remainingWindowWaits--;
      await sleepWithSignal(D1_RESOURCE_WINDOW_MS + Math.round(Math.random() * 1_000), signal);
      throwIfAborted(signal);
      return job.run(db, { fullSweep });
    }
  };

  // Serialize classes to keep the run cheap on D1 and zero outbound
  // connections; the projector shares the 26,56 lane with compute-dews and
  // stability-index.
  for (let index = 0; index < TAPE_PROJECTOR_JOBS.length; index++) {
    const job = TAPE_PROJECTOR_JOBS[index]!;
    throwIfAborted(signal);
    await publishProgress("projecting-class", job.name, index);
    try {
      const result = await runProjector(job);
      throwIfAborted(signal);
      perClass[job.name] = result.projected;
      total += result.projected;
      if (result.advanced != null) advancedAny = true;
      await publishProgress("projected-class", job.name, index + 1, result.projected);
    } catch (err) {
      // Cancellation is not a per-class failure: stop instead of projecting the rest.
      rethrowIfAborted(err, signal);
      const failure = recordCronFailure("project-tape", err, { metadata: { class: job.name } });
      const diagnostic = { name: failure.errorName.slice(0, 32), message: failure.errorMessage.slice(0, 200) };
      // Leave room in the 8 KiB metadata budget even when every class fails with escaped or multibyte text.
      while (new TextEncoder().encode(JSON.stringify(diagnostic)).length > 320) {
        diagnostic.message = diagnostic.message.slice(0, Math.floor(diagnostic.message.length / 2));
      }
      classFailures[job.name] = diagnostic;
      perClass[job.name] = -1;
      await publishProgress("projected-class-error", job.name, index + 1, -1);
    }
  }

  const hasFailure = Object.values(perClass).some((projected) => projected === -1);
  if (fullSweep && !hasFailure) await setCache(db, FULL_SWEEP_KEY, String(startedAt), signal);
  return {
    status: hasFailure ? "degraded" : "ok",
    itemCount: total,
    // A fully settled pass is a confirmed quiet observation even when no class
    // inserted an event; only a failed class withholds the output clock.
    productivity: {
      productive: !hasFailure,
      reason: hasFailure ? "tape-projector-failed" : "tape-projection-current",
    },
    metadata: JSON.stringify({ reason: hasFailure ? "tape-projector-failed" : "tape-projection-completed", reconciliationWindow, perClass, ...(hasFailure ? { classFailures } : {}), watermarkAdvanced: advancedAny, d1Cost: d1Cost.snapshot() }),
  };
}
