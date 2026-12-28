import { logWorkerEventArgs } from "../../lib/structured-log";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
/**
 * Quarter-hourly trigger (every 15 min):
 *   sync-fx-rates (3) -> sync-stablecoins (4) -> due Aave supplemental (3)
 *   -> snapshots / supply snapshots (0)
 *
 * All jobs run sequentially in-slot to avoid cross-job connection spikes.
 * Run FX first so Chainlink gets a clean RPC window before the heavier
 * stablecoin pricing pipeline consumes the slot's shared fetch budget.
 * Private V9 attribution, DDR, and V9 compilation use fenced follow-up lanes.
 * DDR intentionally runs after the heavy core slot so the quarter-hour trigger
 * does not spend its remaining wall-clock budget on D1-only resolver work.
 * The V9 fixed input (report-cards snapshot + peg-analytics publish) is
 * prepared on the half-hourly 16,46 chart slot (`prepare-safety-score-v9-input`,
 * after DEX publication), not in this quarter-hourly slot.
 */
import { syncStablecoins } from "../../cron/sync-stablecoins";
import { syncFxRates } from "../../cron/sync-fx-rates";
import { syncYieldSupplemental } from "../../cron/sync-yield-supplemental";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { snapshotSupply } from "../../cron/snapshot-supply";
import { snapshotChainSupply } from "../../cron/snapshot-chain-supply";
import { snapshotPsiDaily } from "../../cron/snapshot-psi";
import { snapshotPublicDataset } from "../../cron/snapshot-public-dataset";
import { createNeutralSkippedCronResult } from "../../lib/cron-result";
import type { CronResult } from "../../lib/cron-logger";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { parseStablecoinsCapabilities, type ScheduledRuntimeContext } from "./context";
import { runBestEffortScheduledJobWithOutcome } from "./run-best-effort-job";
import {
  buildScheduledSlotSummary,
  summarizeCronResult,
  summarizeSkippedScheduledJob,
  type ScheduledSlotJobSummary,
} from "./slot-summary";
import { logSkippedCronRun } from "./preflight-skip";
import { createSlotDeadline } from "../../lib/cron-timeouts";

export const AAVE_TAIL_TOTAL_BUDGET_MS = 45_000;
export const QUARTER_HOURLY_SNAPSHOT_RESERVE_MS = 60_000;
export const AAVE_TAIL_DEFERRED_REASON = "aave-refresh-deferred-deadline";

const SAME_DAY_CATCH_UP_REASON = "same_day_catch_up";
const BEFORE_DAILY_SLOT_REASON = "before_daily_slot";

function currentUtcDay(slotStartedAt: number) {
  const todayMidnight = bucketUnixSecondsToUtcDay(slotStartedAt);
  return {
    todayMidnight,
    snapshotDate: new Date(todayMidnight * 1000).toISOString().slice(0, 10),
    // The preferred 08:00 attempt owns the day until it has had its turn; a
    // catch-up before that would claim the write-once public snapshot with a
    // midnight cache and bypass the daily0800Utc freshness gate.
    dailySlotStartedAt: todayMidnight + CRON_SCHEDULE_CADENCES.daily0800Utc.offsetSec,
  };
}

async function hasPsiDailySnapshot(db: D1Database, computedAt: number): Promise<boolean> {
  // Same-day precheck read. Idempotent SELECT: a transient D1 overload here
  // must be retried, not recorded as the job's error run (a failed read
  // proves nothing about the period either way — R2).
  const row = await runWithOverloadRetry(() =>
    db
      .prepare("SELECT 1 AS present FROM stability_index WHERE computed_at = ? LIMIT 1")
      .bind(computedAt)
      .first<{ present: number }>(),
  );
  return row?.present === 1;
}

async function hasPublicDatasetSnapshot(db: D1Database, snapshotDate: string): Promise<boolean> {
  // Same-day precheck read; see hasPsiDailySnapshot.
  const row = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT /* pharos:quarter-hourly:public-dataset-present */ 1 AS present
           FROM (
             SELECT 1 AS present FROM public_snapshots WHERE snapshot_date = ?
             UNION ALL
             SELECT 1 AS present FROM public_snapshot_archive WHERE snapshot_date = ?
           )
          LIMIT 1`,
      )
      .bind(snapshotDate, snapshotDate)
      .first<{ present: number }>(),
  );
  return row?.present === 1;
}

export async function runQuarterHourlySlot(runtime: ScheduledRuntimeContext) {
  const outcomes: ScheduledSlotJobSummary[] = [];
  outcomes.push((await runBestEffortScheduledJobWithOutcome(runtime, "quarter-hour slot", "sync-fx-rates", (signal) =>
    syncFxRates(
      runtime.db,
      signal,
      runtime.env.OPENEXCHANGERATES_API_KEY,
      runtime.chainRpcs,
      runtime.env.DRPC_API_KEY ?? null,
      runtime.env.ETHERSCAN_API_KEY ?? null,
      { scheduledAtSec: runtime.slotStartedAt },
    ),
  )).summary);

  const stablecoinsOutcome = await runBestEffortScheduledJobWithOutcome(
    runtime,
    "quarter-hour slot",
    "sync-stablecoins",
    (signal, reportProgress, deadlineMs) => syncStablecoins(
      runtime.db,
      signal,
      {
        cmcApiKey: runtime.env.CMC_API_KEY,
        coingeckoApiKey: runtime.coingeckoApiKey,
        chainRpcs: runtime.chainRpcs,
        dwellirNative: runtime.dwellirNative,
        reportProgress,
        jupiterApiKey: runtime.env.JUPITER_API_KEY,
        deadlineMs,
      },
    ),
  );
  outcomes.push(stablecoinsOutcome.summary);
  const stablecoinsResult = stablecoinsOutcome.result;
  const stablecoinsCapabilities = parseStablecoinsCapabilities(stablecoinsResult);
  const stablecoinsCacheSafe = stablecoinsCapabilities.stablecoinsCache;
  if (stablecoinsResult && !stablecoinsCacheSafe) {
    logWorkerEventArgs("handler", "warn", "[cron] sync-stablecoins completed without downstream-safe cache write — skipping cache-dependent jobs");
  }

  type ScheduledJobFn = Parameters<typeof runBestEffortScheduledJobWithOutcome>[3];

  // `notDue` answers whether the job has work this slot (not yet due, or the
  // period's write-once output already exists). Only a job with work is gated
  // on the stablecoins cache: recording an unsafe cache as the degraded
  // outcome of an already-completed period would misreport that period.
  const runIfCacheSafe = async (
    job: string,
    fn: ScheduledJobFn,
    notDue?: () => Promise<CronResult | null>,
    bounded?: Parameters<ScheduledRuntimeContext["runLeasedCron"]>[2],
  ): Promise<void> => {
    if (notDue) {
      // A failed due-check read proves nothing about the period: record it as
      // this job's error outcome instead of assuming the output is missing.
      let neutral: CronResult | null = null;
      let checkError: unknown = null;
      try {
        neutral = await notDue();
      } catch (error) {
        checkError = error;
      }
      if (neutral) {
        // Admission-only no-ops belong to the parent slot summary, not a
        // leased child/cron run. In particular, they must not refresh the
        // snapshot producer's last productive publication clock.
        outcomes.push({ ...summarizeCronResult(job, neutral), observedAt: Math.floor(Date.now() / 1000) });
        return;
      }
      if (checkError) {
        outcomes.push((await runBestEffortScheduledJobWithOutcome(runtime, "quarter-hour slot", job, async () => {
          throw checkError;
        })).summary);
        return;
      }
    }
    if (stablecoinsCacheSafe) {
      outcomes.push((await runBestEffortScheduledJobWithOutcome(runtime, "quarter-hour slot", job, fn, { bounded })).summary);
    } else {
      await logSkippedCronRun(runtime, {
        job,
        reason: "stablecoins-cache-unsafe",
        message: `${job} did not start because the stablecoins cache capability was unavailable`,
      });
      outcomes.push(summarizeSkippedScheduledJob(job, "stablecoins-cache-unsafe"));
    }
  };

  // Price evidence is consumed before snapshot work, while the producer's
  // original quote clocks are still within their per-source budgets.
  const aaveStartedAtMs = Date.now();
  const aaveDeadline = createSlotDeadline(runtime.deadline.eventEntryMs, Math.min(
    aaveStartedAtMs + AAVE_TAIL_TOTAL_BUDGET_MS,
    runtime.deadline.latestAdmissionMs(0, QUARTER_HOURLY_SNAPSHOT_RESERVE_MS),
  ));
  await runIfCacheSafe("sync-yield-supplemental", (signal, reportProgress) =>
    syncYieldSupplemental(runtime.db, signal, runtime.chainRpcs, reportProgress, {
      families: ["aaveV3"],
      catchUpMinMarkerAgeSec: CRON_SCHEDULE_CADENCES.fourHourlyYieldSupplemental.intervalSec,
    }),
    async () => aaveDeadline.platformDeadlineMs - aaveStartedAtMs < AAVE_TAIL_TOTAL_BUDGET_MS
      ? createNeutralSkippedCronResult(AAVE_TAIL_DEFERRED_REASON, {
        reservedSnapshotMs: QUARTER_HOURLY_SNAPSHOT_RESERVE_MS,
        remainingSlotMs: runtime.deadline.remainingMs(),
      })
      : null,
    { deadline: aaveDeadline, deferredReason: AAVE_TAIL_DEFERRED_REASON },
  );

  await runIfCacheSafe("snapshot-supply", (signal) => snapshotSupply(runtime.db, signal));
  await runIfCacheSafe("snapshot-chain-supply", (signal) => snapshotChainSupply(runtime.db, signal));
  // One slot-clock day decides both the admission checks and the writers, so a
  // delivery that crosses UTC midnight still repairs the day it admitted.
  const slotDay = currentUtcDay(runtime.slotStartedAt);
  await runIfCacheSafe(
    "snapshot-psi",
    (signal) => snapshotPsiDaily(runtime.db, signal, {
      completionReason: SAME_DAY_CATCH_UP_REASON,
      slotStartedAtSec: runtime.slotStartedAt,
    }),
    async () => {
      const computedAt = slotDay.todayMidnight - DAY_SECONDS;
      if (runtime.slotStartedAt < slotDay.dailySlotStartedAt) {
        return createNeutralSkippedCronResult(BEFORE_DAILY_SLOT_REASON, { computedAt, dailySlotStartedAt: slotDay.dailySlotStartedAt });
      }
      if (await hasPsiDailySnapshot(runtime.db, computedAt)) {
        return createNeutralSkippedCronResult("same_day_snapshot_exists", { computedAt });
      }
      return null;
    },
  );
  await runIfCacheSafe(
    "snapshot-public-dataset",
    (signal) => snapshotPublicDataset(runtime.db, signal, {
      completionReason: SAME_DAY_CATCH_UP_REASON,
      minStablecoinsCacheUpdatedAtSec: slotDay.dailySlotStartedAt,
      freshnessGateLabel: "daily0800Utc",
      slotStartedAtSec: runtime.slotStartedAt,
    }),
    async () => {
      if (runtime.slotStartedAt < slotDay.dailySlotStartedAt) {
        return createNeutralSkippedCronResult(BEFORE_DAILY_SLOT_REASON, {
          snapshotDate: slotDay.snapshotDate, dailySlotStartedAt: slotDay.dailySlotStartedAt,
        });
      }
      if (await hasPublicDatasetSnapshot(runtime.db, slotDay.snapshotDate)) {
        return createNeutralSkippedCronResult("same_day_snapshot_exists", { snapshotDate: slotDay.snapshotDate });
      }
      return null;
    },
  );
  return buildScheduledSlotSummary(outcomes);
}
