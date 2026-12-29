import { getCronSentinelSourcesForMode, runCronSentinelSources } from "./cron-sentinel-result";
import type { OperatorTelegramCreds as TelegramCreds } from "./cron-sentinel-rules";

export interface DailyCronSentinelOptions {
  nowSec: number;
  repairRunnerEnabled?: boolean;
  signal?: AbortSignal;
  mintBurnDisabledIds?: readonly string[];
  mintBurnDisabledSymbols?: readonly string[];
  operatorTelegramCreds?: TelegramCreds | null;
}

function getDailyCronSentinelSources(db: D1Database, options: DailyCronSentinelOptions) {
  return getCronSentinelSourcesForMode("daily", {
    db,
    nowSec: options.nowSec,
    signal: options.signal,
    operatorTelegramCreds: options.operatorTelegramCreds ?? null,
    repairRunnerEnabled: options.repairRunnerEnabled,
    mintBurnDisabledIds: options.mintBurnDisabledIds,
    mintBurnDisabledSymbols: options.mintBurnDisabledSymbols,
  });
}

export async function runDailyCronSentinel(db: D1Database, options: DailyCronSentinelOptions) {
  return runCronSentinelSources(db, "daily", getDailyCronSentinelSources(db, options), options.nowSec, options.signal);
}
