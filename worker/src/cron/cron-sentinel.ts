import type { DailyCronSentinelOptions } from "./cron-sentinel-daily";
import type { CronResult } from "../lib/cron-logger";
import type { WorkerCanaryMode } from "../lib/worker-canary-mode";
import {
  CRON_SENTINEL_SOURCES,
  getCronSentinelSourcesForMode,
  runCronSentinelSources,
  type CronSentinelMode,
  type CronSentinelRunnerContext,
} from "./cron-sentinel-result";

/** `daily` is reached only through `runDailyCronSentinel`, never dispatched here. */
export type CronSentinelDispatchMode = Exclude<CronSentinelMode, "daily">;

export interface CronSentinelOptions extends Omit<DailyCronSentinelOptions, "nowSec"> {
  mode: CronSentinelDispatchMode;
  nowSec?: number;
  /** Active canary cohort read by the status-mode freshness watchdog. */
  workerCanaryMode?: WorkerCanaryMode;
}

export async function runCronSentinel(
  db: D1Database,
  options: CronSentinelOptions,
): Promise<CronResult> {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1_000);
  const ctx: CronSentinelRunnerContext = {
    db,
    nowSec,
    signal: options.signal,
    operatorTelegramCreds: options.operatorTelegramCreds ?? null,
    workerCanaryMode: options.workerCanaryMode,
    repairRunnerEnabled: options.repairRunnerEnabled,
    mintBurnDisabledIds: options.mintBurnDisabledIds,
    mintBurnDisabledSymbols: options.mintBurnDisabledSymbols,
  };
  const sources = getCronSentinelSourcesForMode(options.mode, ctx);

  return runCronSentinelSources(
    db,
    options.mode,
    sources,
    nowSec,
    options.signal,
    (source) => CRON_SENTINEL_SOURCES[source].run(ctx),
  );
}
