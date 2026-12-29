import type { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { projectCemeteryEntries } from "./cemetery";
import { projectDepegOpened, projectDepegPeakWorsened, projectDepegResolved } from "./depeg";
import { projectDewsBandTransitions } from "./dews";
import { projectFreezeBlocked, projectFreezeDestroyed, projectFreezeUnblocked } from "./freeze";
import { projectLifecycleFrozen } from "./lifecycle";
import { projectMethodologyBumps } from "./methodology";
import { projectMintBurnLargeFlows } from "./mint-burn";
import { projectPsiBandShifts } from "./psi";
import {
  projectScoreDowngraded,
  projectScoreGradeTransitions,
  projectScoreUpgraded,
} from "./score";
import type { Projector } from "./types";
import { projectYieldPysDropped, projectYieldWarningEmitted } from "./yield";

export type TapeCanarySourceClock =
  | "psi"
  | "dews"
  | "score"
  | "yield_history"
  | "yield_decisions";

export interface TapeCanarySourceSpec {
  readonly eventClass: string;
  readonly sourceCron: keyof typeof CRON_INTERVALS;
  readonly clock: TapeCanarySourceClock;
}

export interface TapeBackfillVariant {
  readonly name: string;
  readonly run: Projector;
  readonly perClassKeys?: readonly string[];
}

export interface ProjectTapeJob {
  readonly name: string;
  readonly run: Projector;
  /**
   * Only guarded upserts and first-observation catalogs are replay-safe after
   * partial success. Score, PSI, DEWS and yield can INSERT OR REPLACE a
   * committed event before the watermark lands, changing its ingestion id and
   * created_at.
   */
  readonly replaySafe: boolean;
  /**
   * When a single fused job projects multiple `perClass` keys, list them here
   * so scheduled metadata and failure diagnostics retain each class key.
   */
  readonly perClassKeys?: readonly string[];
  /** Single-variant entrypoints exposed to operator backfill `--class` selection. */
  readonly backfillVariants?: readonly TapeBackfillVariant[];
  /** Snapshot/transition classes checked by `checkTapeClassLiveness`. */
  readonly canarySources?: readonly TapeCanarySourceSpec[];
}

/** Canonical ordered projector registry shared by scheduled, backfill, and canary delivery. */
export const TAPE_PROJECTOR_JOBS: readonly ProjectTapeJob[] = [
  { name: "depeg.opened", run: projectDepegOpened, replaySafe: true },
  { name: "depeg.resolved", run: projectDepegResolved, replaySafe: true },
  { name: "depeg.peak_worsened", run: projectDepegPeakWorsened, replaySafe: true },
  { name: "freeze.blocked", run: projectFreezeBlocked, replaySafe: true },
  { name: "freeze.unblocked", run: projectFreezeUnblocked, replaySafe: true },
  { name: "freeze.destroyed", run: projectFreezeDestroyed, replaySafe: true },
  {
    name: "psi.band_changed",
    run: projectPsiBandShifts,
    replaySafe: false,
    canarySources: [
      { eventClass: "psi.band_changed", sourceCron: "stability-index", clock: "psi" },
    ],
  },
  {
    name: "dews.band_transitions",
    run: projectDewsBandTransitions,
    replaySafe: false,
    canarySources: [
      { eventClass: "dews.escalated", sourceCron: "compute-dews", clock: "dews" },
      { eventClass: "dews.deescalated", sourceCron: "compute-dews", clock: "dews" },
    ],
  },
  {
    name: "score.grade_transitions",
    run: projectScoreGradeTransitions,
    replaySafe: false,
    perClassKeys: ["score.upgraded", "score.downgraded"],
    backfillVariants: [
      { name: "score.upgraded", run: projectScoreUpgraded },
      { name: "score.downgraded", run: projectScoreDowngraded },
    ],
    canarySources: [
      { eventClass: "score.upgraded", sourceCron: "snapshot-safety-grade-history", clock: "score" },
      { eventClass: "score.downgraded", sourceCron: "snapshot-safety-grade-history", clock: "score" },
    ],
  },
  { name: "mint_burn.large_flow", run: projectMintBurnLargeFlows, replaySafe: true },
  {
    name: "yield.warning_emitted",
    run: projectYieldWarningEmitted,
    replaySafe: false,
    canarySources: [
      { eventClass: "yield.warning_emitted", sourceCron: "sync-yield-data", clock: "yield_history" },
    ],
  },
  {
    name: "yield.pys_dropped",
    run: projectYieldPysDropped,
    replaySafe: false,
    canarySources: [
      { eventClass: "yield.pys_dropped", sourceCron: "sync-yield-data", clock: "yield_decisions" },
    ],
  },
  { name: "methodology.bumped", run: projectMethodologyBumps, replaySafe: true },
  { name: "cemetery.entry.added", run: projectCemeteryEntries, replaySafe: true },
  { name: "lifecycle.tracked.frozen", run: projectLifecycleFrozen, replaySafe: true },
];

/** Resolve requested backfill class names against `TAPE_PROJECTOR_JOBS` and their single-class variants. */
export function resolveTapeBackfillJobs(
  requestedClasses: readonly string[],
): { jobs: readonly TapeBackfillVariant[]; unknown: string[] } {
  if (requestedClasses.length === 0) {
    return { jobs: TAPE_PROJECTOR_JOBS, unknown: [] };
  }
  const byName = new Map<string, TapeBackfillVariant>();
  for (const job of TAPE_PROJECTOR_JOBS) {
    byName.set(job.name, job);
    for (const variant of job.backfillVariants ?? []) {
      byName.set(variant.name, variant);
    }
  }
  const unknown = requestedClasses.filter((name) => !byName.has(name));
  if (unknown.length > 0) return { jobs: [], unknown };
  const requestedSet = new Set(requestedClasses);
  const selected: TapeBackfillVariant[] = [];
  for (const job of TAPE_PROJECTOR_JOBS) {
    if (requestedSet.has(job.name)) {
      selected.push(job);
      continue;
    }
    for (const variant of job.backfillVariants ?? []) {
      if (requestedSet.has(variant.name)) selected.push(variant);
    }
  }
  return { jobs: selected, unknown: [] };
}
