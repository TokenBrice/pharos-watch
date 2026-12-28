import { logWorkerEventArgs } from "../../lib/structured-log";
import { stripSensitive } from "../../lib/safe-error-message";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { shouldAttemptFetch, recordOutcomeSafe } from "../../lib/circuit-breaker";
import { type RateLimitedFetch, getEvmBlockNumber } from "../../lib/evm-logs";
import { type ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import type { CronProgressReporter } from "../../lib/cron-logger";
import { reportCronProgress } from "../../lib/cron-progress";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import {
  fetchEvmEventsIncremental,
  shouldPreferRpcLogScan,
  type FetchEvmEventsIncrementalResult,
} from "./evm-source";
import { fetchTronEventsIncremental, type FetchTronEventsIncrementalResult } from "./tron-source";
import { TronJsonRpcReader } from "../../lib/tron-jsonrpc";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import { fetchTronEventsWithRpc } from "./tron-rpc-source";
import type { BlacklistScanResult, TronScanTelemetry } from "../../lib/blacklist/shared";
import { isRereadBlacklistRow, processFetchedBlacklistRows } from "./post-fetch";
import {
  blacklistBudgetStop,
  blacklistShouldStopBeforeNextConfig,
  blacklistSubrequestBudgetReached,
  createBlacklistConfigBudget,
  type BlacklistRunBudget,
} from "../../lib/blacklist/run-budget";
import { loadBlacklistConfigStates } from "../../lib/blacklist/config-states";
import {
  recordApiErrorConfig,
  recordProcessedRows,
  type SyncBlacklistApiErrorConfig,
  type SyncBlacklistCounters,
} from "./sync-support";
import {
  claimBlacklistConfigAttempt,
  finalizeBlacklistConfigAttempt,
  isBlacklistConfigOnboarding,
  recordBlacklistConfigSkips,
  type BlacklistConfigAttempt,
  type BlacklistConfigState,
} from "../../lib/blacklist/state";
import { selectBlacklistShardStates, type BlacklistShardSelection } from "../../lib/blacklist/sharding";
import { BLACKLIST_COVERAGE_FAILURE_CONFIG_LIMIT } from "../../lib/cron-metadata-persistence";

// MB-3 observed otherwise-complete scans ending 2-52 blocks below safe head.
// Tolerance changes the run verdict only, never the full-coverage success clock.
export const BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS = 64;
type BlacklistCoverageVerdict = "covered" | "lagging-within-tolerance" | "failed";

function blacklistCoverageVerdict(
  result: BlacklistScanResult,
  cursorKind: BlacklistConfigState["cursorKind"],
): BlacklistCoverageVerdict {
  const frontier = result.scannedToCursor;
  const safeHead = result.safeHead;
  const measured = frontier != null && safeHead != null
    && Number.isSafeInteger(frontier) && Number.isSafeInteger(safeHead)
    && frontier >= 0 && safeHead >= 0;
  const allTopics = result.topicCount > 0 && result.coveredTopicCount === result.topicCount;
  if (!result.apiError && !result.incomplete && allTopics && measured && frontier >= safeHead
    && (result.coverageOutcome === "complete" || result.coverageOutcome === "quiet")) return "covered";
  if (cursorKind === "evm_block" && !result.apiError && result.incomplete && allTopics && measured
    && result.coverageOutcome === "incomplete" && frontier < safeHead
    && safeHead - frontier <= BLACKLIST_COVERAGE_LAG_TOLERANCE_BLOCKS
    && result.failureSamples.length === 1 && result.failureSamples[0] === "behind-safe-head") {
    return "lagging-within-tolerance";
  }
  return "failed";
}

export type BlacklistCommittedScan = { fromCursor: number; toCursor: number };

type ScanState = {
  committedScans: Record<string, BlacklistCommittedScan>;
  totalFetchedEvents: number;
  contractsSkipped: number;
  apiErrors: number;
  rpcLogConfigs: number;
  runtimeBudgetHit: boolean;
  providerCircuitSkips: number;
  etherscanCircuitSkips: number;
  tronGridCircuitSkips: number;
  incompleteRuntimeConfigs: number;
  counters: SyncBlacklistCounters;
  apiErrorClasses: Record<string, number>;
  apiErrorConfigs: SyncBlacklistApiErrorConfig[];
  configsAttempted: number;
  configsSucceeded: number;
  stateConflicts: number;
  blacklistProviderCalls: number;
  maxProviderSplitDepth: number;
  coverageOutcomeCounts: Record<string, number>;
  configLag: Record<string, { cursorKind: string; frontier: number | null; safeHead: number | null; lag: number | null }>;
  coverageVerdicts: Record<string, BlacklistCoverageVerdict>;
  tronRpc: Record<string, TronScanTelemetry>;
  coverageFailureConfigs: Array<{
    configKey: string;
    outcome: BlacklistScanResult["coverageOutcome"] | "budget_skipped";
    cursorKind: string;
    frontier: number | null;
    safeHead: number | null;
    lag: number | null;
    samples: string[];
  }>;
};

export type BlacklistConfigScanSummary = ScanState & {
  configStates: BlacklistConfigState[];
  shardConfigStates: BlacklistConfigState[];
  shardSelection: BlacklistShardSelection;
  zeroCursorConfigs: string[];
  etherscanCircuitAllowed: boolean;
};

type ScanBlacklistConfigsArgs = {
  db: D1Database;
  etherscanApiKey: string | null;
  trongridApiKey: string | null;
  drpcApiKey: string | null;
  etherscanLimiter: RateLimitedFetch;
  tronLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  signal?: AbortSignal;
  onProgress?: CronProgressReporter;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  shardCount?: number;
};

// Destroy receipts can be requested without a key. Deny those at the limiter too.
export const blockedEtherscanFetch: RateLimitedFetch = async () => {
  throw new Error("Etherscan circuit open");
};

type EvmRunState = {
  explorerAllowed: boolean;
  chainHeads: Map<number, number>;
  rpcHeads: Map<string, number>;
};

type ScanSingleConfigArgs = ScanBlacklistConfigsArgs & {
  state: ScanState;
  scanBudget: BlacklistRunBudget;
  configState: BlacklistConfigState;
  attempt: BlacklistConfigAttempt;
  evm: EvmRunState;
  tronReader?: TronJsonRpcReader;
  tronGridAllowed: boolean;
  getChainTimestampCache: (chainId: string) => Map<string, number>;
};

function buildTronScanResult(result: FetchTronEventsIncrementalResult, lastCursor: number): BlacklistScanResult {
  const nextCursor = result.scannedToTimestamp != null ? Math.max(lastCursor, result.scannedToTimestamp) : lastCursor;
  // Without a provider error an unfinished scan is a local stop; "partial" is reserved for provider gaps.
  const coverageOutcome = result.coverageOutcome ?? (result.apiError
    ? result.usedRpcLogs && result.incomplete && result.scannedToTimestamp != null
      ? "partial"
      : result.coveredTopicCount > 0
        ? "missing_topic"
        : "provider_error"
    : result.incomplete
      ? "incomplete"
      : result.rows.length > 0
        ? "complete"
        : "quiet");

  return {
    rows: result.rows,
    latestCursor: result.maxBlock,
    nextCursor: nextCursor > lastCursor ? nextCursor : null,
    apiError: result.apiError,
    incomplete: result.incomplete,
    localBudgetStop: result.localBudgetStop,
    usedRpcLogs: result.usedRpcLogs ?? false,
    scannedToCursor: result.scannedToTimestamp,
    safeHead: result.safeHead,
    coverageOutcome,
    topicCount: result.topicCount,
    coveredTopicCount: result.coveredTopicCount,
    providerCalls: result.providerCalls,
    maxSplitDepth: result.maxSplitDepth ?? 0,
    failureSamples: result.failureSamples ?? (result.apiError || result.incomplete ? ["trongrid-incomplete"] : []),
    tronRpc: result.tronRpc,
  };
}

function buildEvmScanResult(args: {
  result: FetchEvmEventsIncrementalResult;
  lastCursor: number;
}): BlacklistScanResult {
  const { result } = args;
  const nextCursor =
    result.coveredTopicCount === result.topicCount && result.scannedToBlock != null
      ? Math.max(args.lastCursor, result.scannedToBlock)
      : args.lastCursor;

  return {
    rows: result.rows,
    latestCursor: result.maxBlock,
    nextCursor: nextCursor !== args.lastCursor ? nextCursor : null,
    apiError: result.apiError,
    incomplete: result.incomplete,
    usedRpcLogs: result.usedRpcLogs,
    scannedToCursor: result.scannedToBlock,
    safeHead: result.safeHead,
    coverageOutcome: result.coverageOutcome,
    topicCount: result.topicCount,
    coveredTopicCount: result.coveredTopicCount,
    providerCalls: result.providerCalls,
    maxSplitDepth: result.maxSplitDepth,
    failureSamples: result.failureSamples,
  };
}

async function scanBlacklistConfig(args: {
  db: D1Database;
  config: (typeof CONTRACT_CONFIGS)[number];
  lastBlock: number;
  runBudget: BlacklistRunBudget;
  etherscanApiKey: string | null;
  evm: EvmRunState;
  trongridApiKey: string | null;
  etherscanLimiter: RateLimitedFetch;
  tronLimiter: RateLimitedFetch;
  signal?: AbortSignal;
  tronReader?: TronJsonRpcReader;
  tronGridAllowed: boolean;
  chainRpcs?: Map<string, ChainRpcConfig>;
  getChainTimestampCache: (chainId: string) => Map<string, number>;
  /** Never fully covered: cover history through the widest log windows. */
  onboarding: boolean;
}): Promise<BlacklistScanResult> {
  if (args.config.chain.type === "tron") {
    if (!args.tronReader && args.config.tronRpcBootstrap) {
      return {
        rows: [], latestCursor: args.lastBlock, nextCursor: null, scannedToCursor: null, safeHead: null,
        apiError: true, incomplete: true, usedRpcLogs: false, coverageOutcome: "provider_error",
        topicCount: args.config.events.length, coveredTopicCount: 0, providerCalls: 0, maxSplitDepth: 0,
        failureSamples: ["tron-rpc-reader-unavailable"],
      };
    }
    const result = args.tronReader ? await fetchTronEventsWithRpc({
      config: args.config, apiKey: args.trongridApiKey, lastTimestampMs: args.lastBlock,
      runBudget: args.runBudget, rateLimit: args.tronLimiter, signal: args.signal, db: args.db,
      reader: args.tronReader, eventApiAllowed: args.tronGridAllowed && !args.config.tronRpcBootstrap,
    }) : await fetchTronEventsIncremental(
      args.config,
      args.trongridApiKey,
      args.lastBlock,
      args.runBudget,
      args.tronLimiter,
      args.signal,
      args.db,
    );
    return buildTronScanResult(result, args.lastBlock);
  }

  const evmChainId = args.config.chain.evmChainId!;
  const configuredStartBlock =
    typeof args.config.startBlock === "number" && Number.isFinite(args.config.startBlock) && args.config.startBlock > 0
      ? Math.floor(args.config.startBlock)
      : 0;
  const fromBlock = args.lastBlock > 0 ? args.lastBlock + 1 : configuredStartBlock;
  if (fromBlock === 0) {
    return {
      rows: [], latestCursor: args.lastBlock, nextCursor: null, scannedToCursor: null, safeHead: null,
      apiError: false, incomplete: true, usedRpcLogs: false, coverageOutcome: "incomplete",
      topicCount: args.config.events.length, coveredTopicCount: 0, providerCalls: 0, maxSplitDepth: 0,
      failureSamples: ["missing-bootstrap-block"],
    };
  }
  let knownChainHead = args.evm.chainHeads.get(evmChainId) ?? null;
  let headFailed = false;
  if (knownChainHead == null && args.evm.explorerAllowed && !shouldPreferRpcLogScan(args.config.chain.chainId)) {
    knownChainHead = await getEvmBlockNumber(
      evmChainId,
      args.etherscanApiKey,
      args.etherscanLimiter,
      args.runBudget.subrequestBudget,
      args.signal,
      args.runBudget.deadlineMs,
    );
    headFailed = knownChainHead == null && !blacklistBudgetStop(args.runBudget);
  }

  const result = await fetchEvmEventsIncremental(
    args.db,
    args.config,
    args.etherscanApiKey,
    fromBlock,
    args.getChainTimestampCache(args.config.chain.chainId),
    args.runBudget,
    args.etherscanLimiter,
    args.signal,
    args.chainRpcs,
    knownChainHead,
    args.onboarding,
    { explorerAllowed: args.evm.explorerAllowed && !headFailed, rpcHeads: args.evm.rpcHeads },
  );

  const explorerOutcome = headFailed ? false : result.explorerOutcome;
  if (args.evm.explorerAllowed && explorerOutcome != null) {
    const recorded = await recordOutcomeSafe(args.db, CIRCUIT_SOURCE.ETHERSCAN, explorerOutcome);
    if (recorded?.after.state === "open") args.evm.explorerAllowed = false;
  }
  if (result.chainHead != null) args.evm.chainHeads.set(evmChainId, result.chainHead);

  return buildEvmScanResult({ result, lastCursor: args.lastBlock });
}

function recordProviderTelemetry(state: ScanState, result: BlacklistScanResult): void {
  state.blacklistProviderCalls += result.providerCalls;
  state.maxProviderSplitDepth = Math.max(state.maxProviderSplitDepth, result.maxSplitDepth);
  state.coverageOutcomeCounts[result.coverageOutcome] = (state.coverageOutcomeCounts[result.coverageOutcome] ?? 0) + 1;
}

async function finalizeSuccessfulConfigScan(
  db: D1Database,
  configState: BlacklistConfigState,
  attempt: BlacklistConfigAttempt,
  result: BlacklistScanResult,
  state: ScanState,
  signal?: AbortSignal,
  windowWaitLimitMs?: number,
): Promise<void> {
  const completedAt = Math.floor(Date.now() / 1000);
  const finalized = await finalizeBlacklistConfigAttempt(
    db,
    attempt,
    {
      outcome: result.coverageOutcome,
      nextCursor: result.nextCursor,
      observedSafeHead: result.safeHead,
      completedAt,
    },
    signal,
    windowWaitLimitMs,
  );
  if (!finalized) {
    state.stateConflicts++;
    state.apiErrors++;
    state.coverageVerdicts[configState.configKey] = "failed";
    recordApiErrorConfig(
      state.apiErrorConfigs,
      configState.configKey,
      configState.config.stablecoin,
      configState.config.chain.chainId,
      "state-finalize-conflict",
    );
    return;
  }

  if (attempt.expectedCursor > 0 && result.nextCursor != null && result.nextCursor > attempt.expectedCursor &&
    state.coverageVerdicts[configState.configKey] === "covered") {
    state.committedScans[configState.configKey] = { fromCursor: attempt.expectedCursor, toCursor: result.nextCursor };
  }
  configState.cursorValue = Math.max(configState.cursorValue, result.nextCursor ?? configState.cursorValue);
  configState.lastOutcome = result.coverageOutcome;
  configState.consecutiveSkips = 0;
  if (result.coverageOutcome === "complete" || result.coverageOutcome === "quiet") {
    state.configsSucceeded++;
    configState.lastSucceededAt = completedAt;
    configState.consecutiveFailures = 0;
  } else {
    configState.lastFailedAt = completedAt;
    configState.consecutiveFailures++;
  }
}

function recordIncompleteConfigScan(
  configState: BlacklistConfigState,
  result: BlacklistScanResult,
  state: ScanState,
): void {
  // A planned per-config window stop is backlog. Sources name real exhaustion with its own reason instead.
  const plannedStop = result.failureSamples.includes("config-subrequest-limit")
    || result.failureSamples.includes("behind-safe-head")
    || result.failureSamples.includes("tron-rpc-range-budget");
  state.runtimeBudgetHit ||= !result.apiError && !plannedStop;
  if (!result.apiError && !plannedStop) state.incompleteRuntimeConfigs++;
  if (configState.config.chain.type === "evm" && result.apiError) {
    state.apiErrors++;
    recordApiErrorConfig(
      state.apiErrorConfigs,
      configState.configKey,
      configState.config.stablecoin,
      configState.config.chain.chainId,
      "incomplete-coverage",
      undefined, { result, previousCursor: configState.cursorValue },
    );
  }
  const cursorLabel = configState.config.chain.type === "tron" ? "ts" : "block";
  logWorkerEventArgs("handler", "warn",
    `[sync-blacklist] Incomplete scan for ${configState.config.stablecoin} on ${configState.config.chain.chainName}, keeping sync at ${cursorLabel} ${configState.cursorValue}`,
  );
}

function recordEvmApiError(configState: BlacklistConfigState, result: BlacklistScanResult, state: ScanState): void {
  if (result.incomplete || !result.apiError) return;

  state.apiErrors++;
  const errorClass = stripSensitive(result.failureSamples[0] ?? (result.nextCursor != null ? "partial-coverage" : "no-coverage")).slice(0, 120);
  state.apiErrorClasses[errorClass] = (state.apiErrorClasses[errorClass] ?? 0) + 1;
  recordApiErrorConfig(
    state.apiErrorConfigs,
    configState.configKey,
    configState.config.stablecoin,
    configState.config.chain.chainId,
    result.nextCursor != null ? "partial-coverage" : "no-coverage",
    undefined, { result, previousCursor: configState.cursorValue },
  );
  const message =
    result.nextCursor != null
      ? `[sync-blacklist] Partial coverage scanning ${configState.config.stablecoin} on ${configState.config.chain.chainName}, advancing sync from ${configState.cursorValue} to ${result.nextCursor}`
      : `[sync-blacklist] API error scanning ${configState.config.stablecoin} on ${configState.config.chain.chainName}, keeping sync at block ${configState.cursorValue}`;
  logWorkerEventArgs("handler", "warn", message);
}

async function processConfigScan(args: ScanSingleConfigArgs): Promise<void> {
  const { configState, state } = args;
  const { config, configKey, cursorValue: lastBlock } = configState;
  try {
    if (config.chain.type === "evm" && !args.evm.explorerAllowed && !shouldPreferRpcLogScan(config.chain.chainId)) {
      state.etherscanCircuitSkips++;
    }
    const result = await scanBlacklistConfig({
      db: args.db,
      config,
      lastBlock,
      runBudget: args.runBudget,
      etherscanApiKey: args.etherscanApiKey,
      evm: args.evm,
      trongridApiKey: args.trongridApiKey,
      etherscanLimiter: args.etherscanLimiter,
      tronLimiter: args.tronLimiter,
      signal: args.signal,
      tronReader: args.tronReader,
      tronGridAllowed: args.tronGridAllowed,
      chainRpcs: args.chainRpcs,
      getChainTimestampCache: args.getChainTimestampCache,
      onboarding: isBlacklistConfigOnboarding(configState),
    });

    const { subrequestBudget: configRequests } = args.runBudget;
    const tronBudgetStop = result.failureSamples.includes("tron-rpc-budget-exhausted");
    // Tron reads keep one request back to date their boundary, and a cached or absent boundary leaves it unspent.
    const configCapReached = blacklistSubrequestBudgetReached(args.runBudget) || (tronBudgetStop
      && configRequests.limit < args.scanBudget.subrequestBudget.limit && configRequests.count === configRequests.limit - 1);
    if (result.incomplete && !result.apiError && configCapReached
      && !blacklistBudgetStop(args.scanBudget)
      && (result.localBudgetStop || tronBudgetStop || result.failureSamples.includes("subrequest-budget-exhausted"))) {
      result.failureSamples.splice(3, Infinity, "config-subrequest-limit");
    }

    if (config.chain.type === "tron") {
      if (result.tronRpc) state.tronRpc[configKey] = result.tronRpc;
      if ((!result.tronRpc || result.tronRpc.trongridRpcCalls > 0 || result.tronRpc.eventApiCalls > 0)
        && !result.localBudgetStop) {
        // Local admission stopped the scan before provider evidence; circuit
        // health stays neutral instead of recording an unobserved success.
        await recordOutcomeSafe(args.db, CIRCUIT_SOURCE.TRONGRID,
          result.tronRpc ? result.tronRpc.trongridFailureReason == null : !result.apiError);
      }
      if (result.usedRpcLogs) state.rpcLogConfigs++;
      if (result.apiError) {
        state.apiErrors++;
        recordApiErrorConfig(state.apiErrorConfigs, configKey, config.stablecoin, config.chain.chainId, result.tronRpc ? "tron-rpc-failed" : "trongrid-failed");
      }
    } else {
      if (result.usedRpcLogs) state.rpcLogConfigs++;
    }

    const processed = await processFetchedBlacklistRows({
      db: args.db,
      config,
      rows: result.rows,
      chainLabel: config.chain.type === "tron" ? "tron" : "evm",
      etherscanApiKey: args.evm.explorerAllowed ? args.etherscanApiKey : null,
      drpcApiKey: args.drpcApiKey,
      trongridApiKey: args.trongridApiKey,
      etherscanLimiter: args.evm.explorerAllowed ? args.etherscanLimiter : blockedEtherscanFetch,
      tronLimiter: args.tronLimiter,
      runBudget: args.runBudget,
      scanBudget: args.scanBudget,
      signal: args.signal,
      chainRpcs: args.chainRpcs,
      previousCursor: lastBlock,
      explorerAllowed: args.evm.explorerAllowed,
    });
    recordProcessedRows(state.counters, processed);

    if (result.incomplete) recordIncompleteConfigScan(configState, result, state);
    if (config.chain.type === "evm") recordEvmApiError(configState, result, state);

    recordProviderTelemetry(state, result);
    const configLag = {
      cursorKind: configState.cursorKind,
      frontier: result.scannedToCursor,
      safeHead: result.safeHead,
      lag: result.safeHead == null || result.scannedToCursor == null
        ? null : Math.max(0, result.safeHead - result.scannedToCursor),
    };
    state.configLag[configKey] = configLag;
    state.coverageVerdicts[configKey] = blacklistCoverageVerdict(result, configState.cursorKind);
    if (
      result.coverageOutcome !== "complete"
      && result.coverageOutcome !== "quiet"
      && state.coverageFailureConfigs.length < BLACKLIST_COVERAGE_FAILURE_CONFIG_LIMIT
    ) {
      state.coverageFailureConfigs.push({
        configKey,
        outcome: result.coverageOutcome,
        ...configLag,
        samples: result.failureSamples,
      });
    }
    await finalizeSuccessfulConfigScan(args.db, configState, args.attempt, result, state, args.signal,
      args.runBudget.windowWaitLimitMs);
    const newEventCount = result.rows.filter((row) => !isRereadBlacklistRow(row, lastBlock)).length;
    state.totalFetchedEvents += newEventCount;
    const syncLabel = config.chain.type === "tron" ? "ts" : "block";
    logWorkerEventArgs("handler", "info",
      `[sync-blacklist] ${config.stablecoin} on ${config.chain.chainName}: ${newEventCount} new events, ${syncLabel} ${result.latestCursor}`,
    );
  } catch (err) {
    await recordConfigScanException(args, err);
  }
}

async function recordConfigScanException(args: ScanSingleConfigArgs, err: unknown): Promise<void> {
  const { configState, state } = args;
  const { config, configKey } = configState;
  state.apiErrors++;
  const errorClass = err instanceof Error ? err.name : "UnknownError";
  state.apiErrorClasses[errorClass] = (state.apiErrorClasses[errorClass] ?? 0) + 1;
  recordApiErrorConfig(state.apiErrorConfigs, configKey, config.stablecoin, config.chain.chainId, `exception:${errorClass}`, err);
  const completedAt = Math.floor(Date.now() / 1000);
  const finalized = await finalizeBlacklistConfigAttempt(
    args.db,
    args.attempt,
    { outcome: "exception", completedAt },
    args.signal,
    args.runBudget.windowWaitLimitMs,
  ).catch(() => false);
  if (!finalized) state.stateConflicts++;
  configState.lastFailedAt = completedAt;
  configState.consecutiveFailures++;
  configState.consecutiveSkips = 0;
  configState.lastOutcome = "exception";
  state.coverageOutcomeCounts.exception = (state.coverageOutcomeCounts.exception ?? 0) + 1;
  state.coverageVerdicts[configKey] = "failed";
  logWorkerEventArgs("handler", "warn", `[sync-blacklist] Failed ${config.stablecoin} on ${config.chain.chainName}:`, err);
}

async function skipTronGridCircuitConfig(args: ScanSingleConfigArgs): Promise<boolean> {
  const { configState, state } = args;
  const { config, configKey } = configState;
  if (config.chain.type !== "tron" || args.tronReader || args.tronGridAllowed) return false;

  logWorkerEventArgs("handler", "info", `[sync-blacklist] TronGrid circuit open, skipping ${configKey}`);
  state.contractsSkipped++;
  state.providerCircuitSkips++;
  state.tronGridCircuitSkips++;
  state.coverageOutcomeCounts.provider_skipped = (state.coverageOutcomeCounts.provider_skipped ?? 0) + 1;
  state.coverageVerdicts[configKey] = "failed";
  recordApiErrorConfig(state.apiErrorConfigs, configKey, config.stablecoin, config.chain.chainId, "trongrid-circuit-open");
  const completedAt = Math.floor(Date.now() / 1000);
  const finalized = await finalizeBlacklistConfigAttempt(
    args.db,
    args.attempt,
    { outcome: "provider_skipped", completedAt },
    args.signal,
    args.runBudget.windowWaitLimitMs,
  );
  if (!finalized) state.stateConflicts++;
  configState.lastSkippedAt = completedAt;
  configState.consecutiveSkips++;
  configState.lastOutcome = "provider_skipped";
  return true;
}

export async function scanBlacklistConfigs(args: ScanBlacklistConfigsArgs): Promise<BlacklistConfigScanSummary> {
  const state: ScanState = {
    totalFetchedEvents: 0,
    contractsSkipped: 0,
    apiErrors: 0,
    rpcLogConfigs: 0,
    runtimeBudgetHit: false,
    providerCircuitSkips: 0,
    etherscanCircuitSkips: 0,
    tronGridCircuitSkips: 0,
    incompleteRuntimeConfigs: 0,
    counters: {
      totalInsertedRows: 0,
      enrichCounters: { attempted: 0, succeeded: 0, failed: 0 },
      currentBalanceCacheCounters: {
        updated: 0,
        failed: 0,
        skippedDueBudget: 0,
        budgetExhausted: false,
        deferredToDebt: 0,
      },
    },
    apiErrorClasses: Object.create(null) as Record<string, number>,
    apiErrorConfigs: [],
    configsAttempted: 0,
    configsSucceeded: 0,
    stateConflicts: 0,
    blacklistProviderCalls: 0,
    maxProviderSplitDepth: 0,
    coverageOutcomeCounts: {},
    configLag: {},
    coverageVerdicts: {},
    committedScans: {},
    tronRpc: {},
    coverageFailureConfigs: [],
  };
  const chainTimestampCaches = new Map<string, Map<string, number>>();
  const getChainTimestampCache = (chainId: string): Map<string, number> => {
    let cache = chainTimestampCaches.get(chainId);
    if (!cache) {
      cache = new Map<string, number>();
      chainTimestampCaches.set(chainId, cache);
    }
    return cache;
  };
  const { configStates, zeroCursorConfigs } = await loadBlacklistConfigStates(args.db, args.signal);
  const shardSelection = selectBlacklistShardStates(configStates, {
    shardCount: args.shardCount,
    nowSec: Math.floor(Date.now() / 1000),
  });
  const orderedConfigStates = shardSelection.selectedStates;
  const evm: EvmRunState = {
    explorerAllowed: await shouldAttemptFetch(args.db, CIRCUIT_SOURCE.ETHERSCAN),
    chainHeads: new Map(),
    rpcHeads: new Map(),
  };
  await reportCronProgress(
    args.onProgress,
    {
      stage: "scan-configs",
      itemsDone: 0,
      itemsTotal: orderedConfigStates.length,
      message: `Scanning ${orderedConfigStates.length} blacklist config(s) before maintenance`,
    },
    args.runBudget.subrequestBudget,
  );
  let tronReader = args.dwellirNative && args.dwellirNative.isNetworkEnabled?.("tron") !== false ? new TronJsonRpcReader({
    dwellirNative: args.dwellirNative, trongridApiKey: args.trongridApiKey, trongridAllowed: false,
    budget: args.runBudget.subrequestBudget, deadlineMs: args.runBudget.deadlineMs,
    rateLimit: args.tronLimiter, signal: args.signal ?? new AbortController().signal,
  }) : undefined;

  for (let ci = 0; ci < orderedConfigStates.length; ci++) {
    throwIfAborted(args.signal);
    if (blacklistShouldStopBeforeNextConfig(args.runBudget) || blacklistSubrequestBudgetReached(args.runBudget)) {
      state.runtimeBudgetHit = true;
      const skippedStates = orderedConfigStates.slice(ci);
      state.contractsSkipped += skippedStates.length;
      await recordBlacklistConfigSkips(args.db, skippedStates, Math.floor(Date.now() / 1000), args.signal,
        args.runBudget.windowWaitLimitMs);
      const stop = blacklistSubrequestBudgetReached(args.runBudget) ? "subrequest-budget-exhausted" : "runtime-budget";
      for (const skippedState of skippedStates) {
        if (state.coverageFailureConfigs.length < BLACKLIST_COVERAGE_FAILURE_CONFIG_LIMIT) {
          state.coverageFailureConfigs.push({
            configKey: skippedState.configKey, outcome: "budget_skipped", cursorKind: skippedState.cursorKind,
            frontier: null, safeHead: null, lag: null, samples: [stop],
          });
        }
        skippedState.lastSkippedAt = Math.floor(Date.now() / 1000);
        skippedState.consecutiveSkips++;
        skippedState.lastOutcome = "budget_skipped";
        state.coverageVerdicts[skippedState.configKey] = "failed";
      }
      logWorkerEventArgs("handler", "warn", `[sync-blacklist] Runtime budget reached, skipping ${state.contractsSkipped} remaining contracts`);
      break;
    }

    const configState = orderedConfigStates[ci]!;
    const { config, configKey } = configState;
    await reportCronProgress(
      args.onProgress,
      {
        stage: "scan-config",
        itemsDone: ci,
        itemsTotal: orderedConfigStates.length,
        message: `Scanning ${config.stablecoin} on ${config.chain.chainName}`,
        metadata: { configKey, stablecoin: config.stablecoin, chainId: config.chain.chainId },
      },
      args.runBudget.subrequestBudget,
    );
    const attemptedAt = Math.floor(Date.now() / 1000);
    const attempt = await claimBlacklistConfigAttempt(args.db, configState, attemptedAt, args.signal);
    if (!attempt) {
      state.stateConflicts++;
      state.contractsSkipped++;
      state.coverageVerdicts[configKey] = "failed";
      recordApiErrorConfig(state.apiErrorConfigs, configKey, config.stablecoin, config.chain.chainId, "state-claim-conflict");
      continue;
    }
    state.configsAttempted++;
    configState.attemptGeneration = attempt.generation;
    configState.lastAttemptedAt = attemptedAt;
    configState.lastOutcome = "running";

    const tronGridAllowed = config.chain.type === "tron" && await shouldAttemptFetch(args.db, CIRCUIT_SOURCE.TRONGRID);
    const queuedStates = orderedConfigStates.slice(ci + 1);
    const queuedOnboarding = queuedStates.filter(isBlacklistConfigOnboarding).length;
    const runBudget = shardSelection.onboardingSelectedCount > 0
      ? createBlacklistConfigBudget(args.runBudget,
        { established: queuedStates.length - queuedOnboarding, onboarding: queuedOnboarding },
        isBlacklistConfigOnboarding(configState))
      : args.runBudget;
    if (config.chain.type === "tron" && tronReader) {
      // Carry the verified head and header cache forward when rebinding the request cap.
      if (runBudget !== args.runBudget) tronReader = tronReader.withBudget(runBudget.subrequestBudget);
      tronReader.setTronGridAllowed(tronGridAllowed);
    }
    const singleConfigArgs: ScanSingleConfigArgs = {
      ...args,
      runBudget,
      scanBudget: args.runBudget,
      state,
      configState,
      attempt,
      evm,
      tronReader,
      tronGridAllowed,
      getChainTimestampCache,
    };
    if (await skipTronGridCircuitConfig(singleConfigArgs)) continue;
    await processConfigScan(singleConfigArgs);
  }

  return {
    ...state,
    configStates,
    shardConfigStates: orderedConfigStates,
    shardSelection,
    zeroCursorConfigs,
    etherscanCircuitAllowed: evm.explorerAllowed,
  };
}
