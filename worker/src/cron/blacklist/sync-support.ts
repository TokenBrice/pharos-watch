import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import type { BlacklistScanResult } from "../../lib/blacklist/shared";
import { stripSensitive } from "../../lib/safe-error-message";
import { BLACKLIST_API_ERROR_CONFIG_LIMIT } from "../../lib/cron-metadata-persistence";

export { loadBlacklistConfigStates } from "../../lib/blacklist/config-states";

type ProcessedRows = {
  insertedRows: number;
  enrichCounters: {
    attempted: number;
    succeeded: number;
    failed: number;
  };
  currentBalanceCacheCounters: {
    updated: number;
    failed: number;
    skippedDueBudget: number;
    budgetExhausted: boolean;
    deferredToDebt: number;
  };
};

type SyncBlacklistStatus = "ok" | "degraded" | "error";

type SyncBlacklistRuntimeBudgetContext = {
  contractsSkipped?: number;
  totalConfigs?: number;
  incompleteRuntimeConfigs?: number;
  subrequestBudgetHit?: boolean;
};

export type SyncBlacklistApiErrorConfig = {
  configKey: string;
  stablecoin: string;
  chainId: string;
  reason: string;
  errorMessage?: string;
  stackHead?: string;
  errorClass?: string;
  previousCursor?: number;
  frontier?: number | null;
  safeHead?: number | null;
  usedRpcLogs?: boolean;
  providerCalls?: number;
  maxSplitDepth?: number;
  topicCount?: number;
  coveredTopicCount?: number;
  failureSamples?: string[];
};

type SyncBlacklistCounters = {
  totalInsertedRows: number;
  enrichCounters: {
    attempted: number;
    succeeded: number;
    failed: number;
  };
  currentBalanceCacheCounters: {
    updated: number;
    failed: number;
    skippedDueBudget: number;
    budgetExhausted: boolean;
    deferredToDebt: number;
  };
};

export function recordProcessedRows(counters: SyncBlacklistCounters, processed: ProcessedRows): void {
  counters.enrichCounters.attempted += processed.enrichCounters.attempted;
  counters.enrichCounters.succeeded += processed.enrichCounters.succeeded;
  counters.enrichCounters.failed += processed.enrichCounters.failed;
  counters.currentBalanceCacheCounters.updated += processed.currentBalanceCacheCounters.updated;
  counters.currentBalanceCacheCounters.failed += processed.currentBalanceCacheCounters.failed;
  counters.currentBalanceCacheCounters.skippedDueBudget += processed.currentBalanceCacheCounters.skippedDueBudget;
  counters.currentBalanceCacheCounters.deferredToDebt += processed.currentBalanceCacheCounters.deferredToDebt;
  counters.currentBalanceCacheCounters.budgetExhausted ||= processed.currentBalanceCacheCounters.budgetExhausted;
  counters.totalInsertedRows += processed.insertedRows;
}

export function recordApiErrorConfig(
  apiErrorConfigs: SyncBlacklistApiErrorConfig[],
  configKey: string,
  stablecoin: string,
  chainId: string,
  reason: string,
  error?: unknown,
  scan?: { result: BlacklistScanResult; previousCursor: number },
): void {
  if (apiErrorConfigs.length >= BLACKLIST_API_ERROR_CONFIG_LIMIT) return;

  const entry: SyncBlacklistApiErrorConfig = { configKey, stablecoin, chainId, reason };
  if (scan) {
    const { result, previousCursor } = scan;
    Object.assign(entry, {
      errorClass: stripSensitive(result.failureSamples[0] ?? reason).slice(0, 120),
      previousCursor, frontier: result.scannedToCursor, safeHead: result.safeHead,
      usedRpcLogs: result.usedRpcLogs, providerCalls: result.providerCalls, maxSplitDepth: result.maxSplitDepth,
      topicCount: result.topicCount, coveredTopicCount: result.coveredTopicCount,
      failureSamples: result.failureSamples.slice(0, 4).map((sample) => stripSensitive(sample).slice(0, 120)),
    });
  }
  if (error instanceof Error) {
    entry.errorClass = error.name;
    entry.errorMessage = error.message.slice(0, 200);
    if (error.stack) {
      entry.stackHead = error.stack.split("\n").slice(0, 3).join(" | ").slice(0, 240);
    }
  }
  apiErrorConfigs.push(entry);
}


export function deriveSyncBlacklistStatus(
  apiErrors: number,
  runtimeBudgetHit: boolean,
  runtimeBudgetContext: SyncBlacklistRuntimeBudgetContext = {},
): SyncBlacklistStatus {
  const errorThreshold = Math.ceil((runtimeBudgetContext.totalConfigs ?? CONTRACT_CONFIGS.length) / 2);
  if (apiErrors > errorThreshold) return "error";
  if (apiErrors > 0 || runtimeBudgetHit) return "degraded";
  return "ok";
}
